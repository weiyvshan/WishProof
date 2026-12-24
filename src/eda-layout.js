// “只做 Layout”在编辑器里的读写：把用户的工程复制一份，列出副本里的板子。原工程只导出，不打开。
//
// 实测于 V4.1.140：
// - dmt_Project.copyProject 对存在的工程也立刻返回 undefined，用不了。改成按 UUID 导出 epro2，再导入成新工程：
//   器件、网络、走线、覆铜都和原来一致；多页原理图、几块板子、复用模块也都在。
// - 复制出来的文档 UUID 和原件相同，只有工程的 UUID 不同，所以每次操作都要核对工程 UUID。
// - 导出的是最后一次保存的版本，没保存的改动不会带过来，也看不出来有没有。
// - 工程不存在时 getProjectInfo 返回 undefined，导出接口却报“没有下载库权限”，所以先查工程在不在。
import { EdaError, dropProgramWindow, invoke, listSessions, programWindow } from './eda.js'
import { ACCOUNT_CODE, isStuck, runInProgramWindow } from './eda-kicad.js'
import { FOOTPRINT_CODE } from './package-check.js'
import { CONTEXT as PCB_CONTEXT } from './eda-pcb.js'
import { CONTEXT as SCH_CONTEXT, checkBinding, ensureProject, guarded, readRecord } from './eda-schematic.js'

export const COPY_CODE = `${ACCOUNT_CODE}
const say = e => String((e && e.message) || e);
const info = await eda.dmt_Project.getProjectInfo(ARGS.uuid);
if (!info) throw new Error('找不到工程 ' + ARGS.uuid + '：链接或 UUID 不对，或者当前登录的账号看不到它');
if (info.itemType !== 'Project') throw new Error('“' + info.friendlyName + '”是复用模块，不是工程');
let file;
try { file = await eda.sys_FileManager.getProjectFileByProjectUuid(ARGS.uuid, ARGS.name, undefined, 'epro2'); } catch (e) {
  if (__aborted) throw e;
  throw new Error('导不出工程“' + info.friendlyName + '”：' + say(e) + '。要有这个工程的“工程管理 > 下载工程”权限');
}
if (!file) throw new Error('导不出工程“' + info.friendlyName + '”：编辑器没有返回文件');
const copy = await eda.sys_FileManager.importProjectByProjectFile(file, 'JLCEDA Pro', undefined, {
  operation: 'New Project', newProjectOwnerTeamUuid: info.teamUuid, newProjectName: ARGS.name, newProjectFriendlyName: ARGS.name, newProjectDescription: ('复制自 ' + info.friendlyName).slice(0, 200),
});
if (!copy || !copy.uuid) throw new Error('复制“' + info.friendlyName + '”失败：导入接口没有返回新工程');
if (copy.uuid === ARGS.uuid) throw new Error('复制“' + info.friendlyName + '”失败：返回的还是原工程');
return { uuid: copy.uuid, name: copy.friendlyName || ARGS.name, source: { uuid: info.uuid, name: info.friendlyName, team: info.teamUuid } };`

// 工程树是异步更新的，刚打开时可能是空的，等一等再读。
export const BOARDS_CODE = `let p;
for (let i = 0; i < 8; i++) {
  p = await eda.dmt_Project.getCurrentProjectInfo();
  if (!p || p.uuid !== ARGS.projectUuid) throw new Error('当前窗口的工程不是 ' + ARGS.projectUuid);
  if (p.data.some(d => d.itemType === 'Board')) break;
  await new Promise(r => setTimeout(r, 1000));
}
const doc = d => (d ? { type: d.itemType, uuid: d.uuid, name: d.name, ...(d.page ? { pages: d.page.length } : {}) } : null);
return {
  boards: p.data.filter(d => d.itemType === 'Board').map(d => ({ name: d.name, schematic: doc(d.schematic), pcb: doc(d.pcb) })),
  loose: p.data.filter(d => d.itemType === 'Schematic').map(d => d.name),
};`

// 图上放着的器件，不读网表。
export const PLACED_CODE = `${SCH_CONTEXT}
// 一页一页打开了读。getAll 的“所有图页”靠不住：别的板子的器件也混进来，没打开过的图页又读不到（V4.1.140 实测）。
const placed = [];
for (const { uuid } of board.schematic.page) {
  const tab = await eda.dmt_EditorControl.openDocument(uuid);
  if (tab === undefined || !(await eda.dmt_EditorControl.waitForDocumentReady(tab, 20000))) throw new Error('原理图有一页打不开');
  for (const c of await eda.sch_PrimitiveComponent.getAll()) {
    const type = c.getState_ComponentType();
    if (type === 'part' || type === 'block_symbol') placed.push({ type, ref: c.getState_Designator() || '', unit: c.getState_SubPartName() || '', footprint: (c.getState_Footprint() || {}).name || '', pcb: c.getState_AddIntoPcb() !== false });
  }
}
return { placed };`

// 读网表和编辑器检查。位号没核对过不能读：编辑器一读网表就自己把 R?、重复的位号改掉，检查也不报（V4.1.140 实测），
// 改过之后再列图上的器件，看到的也是改过的。设成“不转到 PCB”的器件不在网表里；分单元画的器件，网表里已经合成一个。
// 封装按图上器件的编号从工程库读，就是板上要用的那一份，不是库里同一个 C 编号的默认封装。
export const CIRCUIT_CODE = `${SCH_CONTEXT}
${FOOTPRINT_CODE}await settle();
await eda.sch_Document.waitForAllDocsConsistent();
const netlist = JSON.parse(await eda.sch_Netlist.getNetlist());
const components = Object.entries(netlist.components || {}).map(([key, c]) => {
  const q = c.props || {};
  // 用户手填的料号可能是小写、带空格，和核对 BOM 时一样规整。
  const code = String(q['Supplier Part'] || '').trim().toUpperCase();
  return {
    key, ref: q.Designator || '', lcsc: /^C[0-9]+$/.test(code) ? code : '', mpn: q['Manufacturer Part'] || '', value: q.Value || '',
    footprint: q.Footprint ? q.FootprintName || q['Supplier Footprint'] || q.Footprint : '', footprintId: q.Footprint || '', bom: q['Add into BOM'] !== 'no',
    pins: Object.values(c.pinInfoMap || {}).map(v => [String(v.number), v.name || '', v.net || '']),
  };
});
const footprints = {};
let library;
try { library = await eda.lib_LibrariesList.getProjectLibraryUuid(); } catch (e) { if (__aborted) throw e; }
for (const id of new Set(components.map(c => c.footprintId).filter(Boolean))) {
  try { footprints[id] = readFootprint(await eda.lib_Footprint.getDocumentSource(id, library)); } catch (e) { if (__aborted) throw e; footprints[id] = { error: String((e && e.message) || e) }; }
}
return { components, footprints, erc: JSON.parse(JSON.stringify((await eda.sch_Drc.check(true, false, true)) || [])) };`

// 从原理图导入变更（只在内存里，不保存），读回每个焊盘的网络。有器件缺封装时 importChanges 返回 false。
export const IMPORT_CODE = `${PCB_CONTEXT}
await settle();
const imported = (await eda.pcb_Document.importChanges(undefined, true)) === true;
const board = [];
for (const c of await eda.pcb_PrimitiveComponent.getAll()) board.push({ ref: c.getState_Designator() || '', footprint: (c.getState_Footprint() || {}).name || '', pads: (c.getState_Pads() || []).map(d => [String(d.padNumber || ''), d.net || '']) });
return { imported, board };`

/** 默认的编辑器接入，全在程序自己的窗口里做。测试时换成假的。 */
export function editorLayout() {
  // 核对窗口、切到副本要好几秒，一次命令只做一遍：每段脚本开头都会核对当前工程，窗口被切走了会报出来。
  let opened = false
  const open = async (projectDir, options) => {
    if (!opened) {
      const project = await ensureProject(projectDir, options)
      opened = true
      return project
    }
    const record = await readRecord(projectDir)
    checkBinding(record, options)
    return record
  }
  const bound = async (projectDir, code) => {
    const project = await open(projectDir)
    return runInProgramWindow(code, { projectUuid: project.projectUuid, board: project.board }, { timeoutMs: 180000 })
  }
  return {
    /** 把工程 uuid 复制成一个叫 name 的新工程，返回 {uuid, name, source: {uuid, name, team}}。 */
    async copy({ uuid, name }) {
      opened = false
      let copied
      try {
        copied = await runInProgramWindow(COPY_CODE, { uuid, name })
      } catch (error) {
        if (isStuck(error)) throw new EdaError(`${error.message}。编辑器可能还在建副本 ${name}，重新运行会另建一个，用不上的自己删掉`, error.detail)
        throw error
      }
      // 导入完接着在同一个窗口里打开文档，负载高时卡死过一次：换个新窗口再开。
      await dropProgramWindow(await programWindow()).catch(() => false)
      return copied
    },
    /** 副本里的板子（原样）：{boards: [{name, schematic, pcb}], loose: [没挂在板子下的原理图]}。 */
    async boards(projectDir) {
      const project = await open(projectDir, { selecting: true })
      return invoke(guarded(BOARDS_CODE), { projectUuid: project.projectUuid }, { session: project.sessionId, timeoutMs: 120000 })
    },
    /** 副本里选定的那块板子，图上放着哪些器件：[{type, ref, unit, footprint, pcb}]。 */
    async placed(projectDir) {
      return (await bound(projectDir, PLACED_CODE)).placed
    },
    /** 网表、用到的封装和编辑器检查：{components, footprints, erc}。位号核对过才能调，见 CIRCUIT_CODE。 */
    async netlist(projectDir) {
      return bound(projectDir, CIRCUIT_CODE)
    },
    /** 从原理图导进 PCB 的结果：{imported, board: [{ref, footprint, pads}]}。 */
    async board(projectDir) {
      return bound(projectDir, IMPORT_CODE)
    },
    /** 用户自己的窗口里是不是正开着叫这个名字的工程。 */
    async openByUser(name) {
      return (await listSessions()).some(s => s.status === 'alive' && s.origin === 'user' && String(s.title ?? '').startsWith(`${name} |`))
    },
  }
}
