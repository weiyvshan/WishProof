// 把 KiCad 工程导入嘉立创EDA，再读回来。
//
// 用的是编辑器自带的导入接口 sys_FileManager.importProjectByProjectFile（beta，4.1.140 实测）：
// - 收 ZIP（.kicad_pro、.kicad_sch、.kicad_pcb），10 秒左右导完并自动打开新工程；型号等自定义字段都带过来。
// - 认不出文件时不报错，只返回 undefined，要自己当失败处理。
// - 层次原理图的子图变成复用模块（CBB Schematic）；顶层原理图的网表已经把每次复用展开，不要再读子图。
import { EdaError, dropProgramWindow, invoke, listSessions, programWindow } from './eda.js'
import { PROJECT_FILE_CODE, guarded } from './eda-schematic.js'

// 窗口刚打开时账号信息还没到，读团队会抛错、打开工程会报“尚未登录”；等它就绪再往下走。
export const ACCOUNT_CODE = `let team;
for (let i = 0; i < 40 && !team; i++) {
  // 个人空间也是一个团队，名叫“个人”；认不出时用第一个。
  try { const teams = await eda.dmt_Team.getAllTeamsInfo(); team = teams.find(t => t.name === '个人') || teams[0]; } catch (e) { if (__aborted) throw e; }
  if (!team) await new Promise(r => setTimeout(r, 500));
}
if (!team) throw new Error('编辑器没有登录（20 秒内读不到账号）：先在嘉立创EDA里登录，再重新运行');
`

const IMPORT_CODE = `${ACCOUNT_CODE}
const raw = atob(ARGS.zip);
const bytes = new Uint8Array(raw.length);
for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
const project = await eda.sys_FileManager.importProjectByProjectFile(new File([bytes], ARGS.name + '.zip'), 'KiCad', undefined, {
  operation: 'New Project', newProjectOwnerTeamUuid: team.uuid, newProjectName: ARGS.name, newProjectFriendlyName: ARGS.name, newProjectDescription: ARGS.description,
});
if (!project || !project.uuid) throw new Error('导入接口没有返回工程：文件没有被认出来');
return { uuid: project.uuid, name: project.friendlyName || ARGS.name, editor: await eda.sys_Environment.getEditorCurrentVersion() };`

const READ_CODE = `${ACCOUNT_CODE}
${PROJECT_FILE_CODE}
const say = e => String((e && e.message) || e);
const sleep = ms => new Promise(r => setTimeout(r, ms));
// 窗口刚打开时 openProject 会不生效，要核对、重试；等工程树就绪再读，否则可能读到空列表。
let p, last;
for (let i = 0; i < 12; i++) {
  try {
    p = await eda.dmt_Project.getCurrentProjectInfo();
    if (!(p && p.uuid === ARGS.uuid)) await eda.dmt_Project.openProject(ARGS.uuid);
    await eda.dmt_Project.waitForReady(ARGS.uuid);
    p = await eda.dmt_Project.getCurrentProjectInfo();
  } catch (e) { if (__aborted) throw e; last = e; }
  if (p && p.uuid === ARGS.uuid) break;
  await sleep(1000);
}
if (!p || p.uuid !== ARGS.uuid) throw new Error('工程打不开' + (last ? '（' + say(last) + '）' : '') + '：' + ARGS.name + '。稍后再试；如果已经把它删了，加 --fresh 重新导入');
// 各个工程里文档的 uuid 会相同，窗口被别的命令切到另一个工程时不报错、读到的却是别人的，所以每读一段都核对。
async function same() {
  const now = await eda.dmt_Project.getCurrentProjectInfo();
  if (!now || now.uuid !== ARGS.uuid) throw new Error('读的过程中程序窗口被切到了别的工程：几个用编辑器的命令不能同时跑，一个完了再跑下一个');
  return now;
}
async function open(uuid) {
  const tab = await eda.dmt_EditorControl.openDocument(uuid);
  if (tab === undefined || !(await eda.dmt_EditorControl.waitForDocumentReady(tab, 25000))) throw new Error('文档 25 秒内没有打开');
}
const base64 = async f => {
  const buf = new Uint8Array(await f.arrayBuffer());
  let s = '';
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  return btoa(s);
};
// 顶层原理图：挂在板子下面的，和没有板子时单独放着的。CBB Schematic 是被复用的子图，不算。
const topPages = info => {
  const found = new Map();
  for (const d of info.data) {
    const sch = d.itemType === 'Board' ? d.schematic : d.itemType === 'Schematic' ? d : undefined;
    if (sch && (sch.page || []).length) found.set(sch.uuid, sch.page[0].uuid);
  }
  return [...found.values()];
};
let pages = topPages(p);
let pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
for (let i = 0; i < 8 && ((ARGS.expect.schematic && !pages.length) || (ARGS.expect.board && !pcbs.length)); i++) {
  await sleep(1000);
  pages = topPages(await same());
  pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
}
if (ARGS.expect.schematic && !pages.length) throw new Error('导入后的工程 ' + ARGS.name + ' 里没有原理图');
if (ARGS.expect.board && !pcbs.length) throw new Error('导入后的工程 ' + ARGS.name + ' 里没有 PCB');

// 先读核对要用的，再做只供参考的检查：检查卡住时，核对照样有结果。
const out = { schematic: [], board: [], erc: [], pcbs: [] };
for (const page of pages) {
  await open(page);
  const nl = JSON.parse(await eda.sch_Netlist.getNetlist());
  for (const c of Object.values(nl.components || {})) {
    if (!c.props || !c.props.Designator) continue;
    out.schematic.push({ props: c.props, pins: Object.values(c.pinInfoMap || {}).map(v => [String(v.number), v.name || '', v.net || '']) });
  }
}
for (const pcb of pcbs) {
  await open(pcb.uuid);
  for (const c of await eda.pcb_PrimitiveComponent.getAll()) {
    out.board.push({ ref: c.getState_Designator() || '', pads: (c.getState_Pads() || []).map(d => [String(d.padNumber || ''), d.net || '']) });
  }
}
await same();
Object.assign(out, await projectFile());
await same();
const attempt = async (key, target, work) => { try { await work(); } catch (e) { target[key] = say(e); } };
for (const pcb of pcbs) {
  const info = { name: pcb.name };
  out.pcbs.push(info);
  await attempt('drcError', info, async () => {
    await open(pcb.uuid);
    const rat = await eda.pcb_Document.getRatlines({ limit: 1 });
    info.unrouted = rat ? rat.total : undefined;
    const drc = await eda.pcb_Drc.checkDetailed({ includeGroups: false });
    // groups[].count 数的是规则或网络，不是违规条数，自己按类型数。
    const types = new Map();
    for (const v of drc.violations || []) types.set(v.errorType, (types.get(v.errorType) || 0) + 1);
    info.drc = { state: drc.state, total: drc.totalCount, types: [...types].map(([name, count]) => ({ name, count })), violations: (drc.violations || []).slice(0, 100).map(v => ({ errorType: v.errorType, ruleName: v.ruleName, position: v.position, explanation: v.explanation })) };
  });
}
for (const page of pages) {
  await attempt('ercError', out, async () => {
    await open(page);
    out.erc.push(...JSON.parse(JSON.stringify((await eda.sch_Drc.check(true, false, true)) || [])));
  });
  if (!out.png) await attempt('pngError', out, async () => { out.png = await base64(await eda.sch_ManufactureData.getExportDocumentFile('schematic', 'PNG', undefined, 'Current Schematic Page')); });
}
return { ...out, stuck: __aborted };`

const plain = message => message.replace(/，已停止画图；关掉这个编辑器窗口后重新运行/gu, '')

// 单次调用的限时。导入超时后编辑器还会接着建工程，所以放宽些，免得重跑时多建一个。
const SLOW_MS = 240000

/** 跑一段脚本，默认在程序自己的窗口里；project 是 ensureProject 找到的，照它的窗口来。卡住时关掉程序的窗口，下次重开。 */
export async function runInProgramWindow(code, args, { timeoutMs = 600000, project } = {}) {
  const session = project?.sessionId ?? await programWindow()
  const drop = async () => (project?.user ? '卡在你自己的窗口里，程序不替你关：请关掉那个窗口（没保存的改动会丢）再运行' : (await dropProgramWindow(session).catch(() => false)) ? '已关掉卡住的程序窗口，重新运行会开新窗口' : '程序窗口关不掉，请手动关掉后重新运行')
  try {
    const value = await invoke(guarded(code, { slow: SLOW_MS }), args, { session, timeoutMs })
    if (value?.stuck) await drop() // 要核对的都读到了，只是后面的检查卡住：结果照用，窗口不能再用
    return value
  } catch (error) {
    if (isStuck(error)) throw new EdaError(`${plain(error.message)}；${await drop()}`, error.detail)
    throw error
  }
}

/** 编辑器卡住或超时：脚本可能还在编辑器里接着跑。 */
export const isStuck = error => error instanceof EdaError && /没有响应|timed out/u.test(error.message)

/** 默认的编辑器接入，全在程序自己的窗口里做。测试时换成假的。 */
export function editorKicad({ timeoutMs = 600000 } = {}) {
  const run = (code, args) => runInProgramWindow(code, args, { timeoutMs })
  return {
    /** 新建一个工程并导入，返回 {uuid, name, editor}。工程在当前账号的个人空间里。 */
    async import({ zip, name, description = '' }) {
      try {
        return await run(IMPORT_CODE, { zip: zip.toString('base64'), name, description: description.slice(0, 200) })
      } catch (error) {
        if (isStuck(error)) throw new EdaError(`${error.message}。编辑器可能还在建工程 ${name}，重新运行会另建一个，用不上的自己删掉`, error.detail)
        throw error
      }
    },
    /** 读回导入后的原理图网表、PCB 焊盘、检查结果和工程文件。 */
    async read({ uuid, name, expect = {} }) {
      const taken = (await listSessions()).some(s => s.status === 'alive' && s.origin === 'user' && String(s.title ?? '').startsWith(`${name} |`))
      if (taken) throw new EdaError(`工程 ${name} 开在你自己的编辑器窗口里，同一个工程开在两个窗口里时程序读不了：请先关掉那个窗口再运行`)
      const value = await run(READ_CODE, { uuid, name, expect })
      for (const target of [value, ...value.pcbs]) for (const key of ['ercError', 'pngError', 'drcError', 'epro2Error']) if (target[key]) target[key] = plain(target[key])
      return value
    },
  }
}
