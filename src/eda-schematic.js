// 原理图在编辑器里的读写。每个许愿工程在程序自己开的窗口里有一个独立的嘉立创工程，
// 记录在 wish/eda.json；不在用户打开的窗口里新建或打开工程。
//
// 画图用画布图元接口（sch_Primitive*.create）在打开的图页上画，再 sch_Document.save() 保存。
// 不用源数据接口（sch_Source*）：全在线模式下工程在云端，源数据接口画的导线、文字关掉窗口就丢（V4.1.126 实测）。
import { basename } from 'node:path'
import { EdaError, closeWindow, dropProgramWindow, invoke, listSessions, programWindow } from './eda.js'
import { FETCH_CODE, FILM_CODE, collectFilm } from './film.js'
import { readJson, writeWish } from './json-file.js'

// 器件库符号：外形包围盒和引脚（坐标相对锚点，旋转 0 时）。
const SYMBOLS_CODE = `const out = {};
const devs = [].concat((await eda.lib_Device.getByLcscIds(ARGS.ids)) || []);
for (const d of devs) {
  const lcsc = (d.otherProperty && d.otherProperty['Supplier Part']) || d.supplierId;
  try {
    const g = await eda.lib_Symbol.getGeometry(d.symbol.uuid, d.symbol.libraryUuid);
    out[lcsc] = {
      deviceName: d.name,
      libraryUuid: d.libraryUuid,
      bbox: g.fullBBox,
      pins: g.pins.map(p => ({ number: String(p.pinNumber), name: p.pinName, x: p.x, y: p.y, side: p.side })),
    };
  } catch (e) {
    out[lcsc] = { error: String((e && e.message) || e) };
  }
}
return out;`

const PROJECT_CODE = `const p = await eda.dmt_Project.getCurrentProjectInfo();
return p ? { uuid: p.uuid } : null;`

/**
 * 给编辑器脚本套一层限时：脚本里每次 eda.xxx.yyy() 调用都限时，超时就报错并让整段脚本停下，
 * 之后的编辑器调用一律不再执行。实测编辑器偶尔会卡在某次编辑上（如删除器件）不返回，
 * 这时同一窗口里别的编辑全部失败；卡住的调用过一阵又会自己接着跑，不停下就会在图上多画一份。
 * 画图脚本开头加上 TURN_CODE：命令被打断后重跑时，窗口里旧的那次还在画，新的一次开始它就停手。
 */
const OP_TIMEOUT_MS = 30000
const SLOW_OP_TIMEOUT_MS = 120000
const SLOW_OPS = ['delete', 'save', 'check', 'waitForAllDocsConsistent', 'getExportDocumentFile', 'getNetlist', 'getByLcscIds', 'openProject', 'waitForReady', 'createProject', 'getProjectFile', 'getProjectFileByProjectUuid', 'importProjectByProjectFile', 'checkDetailed']
export function guarded(code, { op = OP_TIMEOUT_MS, slow = SLOW_OP_TIMEOUT_MS } = {}) {
  return `const __eda = eda;
let __aborted;
let __replaced = () => false;
const __guard = new Proxy(__eda, { get(root, space) {
  const target = root[space];
  if (target === null || typeof target !== 'object') return target;
  return new Proxy(target, { get(obj, name) {
    const member = obj[name];
    if (typeof member !== 'function') return member;
    return (...args) => {
      if (!__aborted && __replaced()) __aborted = '又开始画了新的一次，这一次停下';
      if (__aborted) return Promise.reject(new Error(__aborted));
      const result = member.apply(obj, args);
      if (!result || typeof result.then !== 'function') return result;
      const ms = ${JSON.stringify(SLOW_OPS)}.includes(name) ? ${slow} : ${op};
      let timer;
      return Promise.race([result, new Promise((_, reject) => { timer = setTimeout(() => {
        __aborted = '编辑器 ' + ms / 1000 + ' 秒没有响应（' + String(space) + '.' + String(name) + '），已停止画图；关掉这个编辑器窗口后重新运行';
        reject(new Error(__aborted));
      }, ms); })]).finally(() => clearTimeout(timer));
    };
  } });
} });
{
const eda = __guard;
${code}
}`
}

export const TURN_CODE = `const __turn = {};
globalThis.__wishproofTurn = __turn;
__replaced = () => globalThis.__wishproofTurn !== __turn;
`

// 新建工程：createProject 自带 Board1（原理图 + PCB），不要再建。
// 窗口刚打开时账户信息还没加载完，createProject 会抛错（实测 V4.1.126），隔一秒重试。
const CREATE_CODE = `let uuid, last;
for (let i = 0; i < 15 && !uuid; i++) {
  try {
    uuid = await eda.dmt_Project.createProject(ARGS.friendly, ARGS.name, undefined, undefined, ARGS.description, undefined, EDMT_ProjectFileFormat.EPRJ3);
  } catch (e) {
    last = e;
    await new Promise(r => setTimeout(r, 1000));
  }
}
if (!uuid) throw new Error('createProject 失败：' + String((last && last.message) || last || '没有返回工程 UUID'));
await eda.dmt_Project.openProject(uuid);
await eda.dmt_Project.waitForReady(uuid);
return uuid;`

// 在程序窗口里切换到这个工程。openProject 会丢掉原工程未保存的改动（文档原话），程序每次画完都保存，所以可以直接切。
// 窗口刚打开时 openProject 也会不生效（实测 V4.1.126），打开后核对，不对就隔一秒重试。
const OPEN_CODE = `for (let i = 0; i < 15; i++) {
  try {
    await eda.dmt_Project.openProject(ARGS.uuid);
    await eda.dmt_Project.waitForReady(ARGS.uuid);
  } catch (e) {}
  const p = await eda.dmt_Project.getCurrentProjectInfo();
  if (p && p.uuid === ARGS.uuid) return p.uuid;
  await new Promise(r => setTimeout(r, 1000));
}
throw new Error('打开工程 ' + ARGS.uuid + ' 失败');`

// 绑定了用户工程里的某块板子时（ARGS.bound，见 layout-bind.js），原理图和 PCB 都只认这一块：两份文档的 UUID 要同时对上。
// 程序自建的工程没有这一项，照旧取第一块。
export const BOUND_BOARD = `d => d.pcb && d.schematic && d.schematic.uuid === ARGS.bound.schematic && d.pcb.uuid === ARGS.bound.pcb`
export const LOST_BOARD = `'绑定的板子“' + ARGS.bound.name + '”在副本里找不到了：它的原理图或 PCB 被删了，或者换了搭配'`

// 公共前缀：核对当前工程，取原理图页的上下文，打开页面（DRC、网表只在打开的页面上可用）。
export const CONTEXT = `const p = await eda.dmt_Project.getCurrentProjectInfo();
if (!p || p.uuid !== ARGS.projectUuid) throw new Error('当前窗口的工程不是 ' + ARGS.projectUuid);
const boards = p.data.filter(d => d.itemType === 'Board' && d.schematic && d.schematic.page && d.schematic.page.length);
const board = ARGS.bound ? boards.find(${BOUND_BOARD}) : boards[0];
if (!board) throw new Error(ARGS.bound ? ${LOST_BOARD} : '工程里没有带原理图的板子');
const page = board.schematic.page[0];
const ctx = { projectId: p.uuid, schematicName: board.schematic.name, pageName: page.name };
const sleep = ms => new Promise(r => setTimeout(r, ms));
// 打开图页并等它就绪。按文档：openDocument 返回标签页 ID（undefined 即失败），之后要 waitForDocumentReady，
// 否则读写会静默失败或让 create 挂起；超时返回 false。
async function settle() {
  let last;
  for (let i = 0; i < 5; i++) {
    try {
      const tab = await eda.dmt_EditorControl.openDocument(page.uuid);
      if (tab === undefined) throw new Error('openDocument 没有返回标签页');
      if (!(await eda.dmt_EditorControl.waitForDocumentReady(tab, 20000))) throw new Error('图页 20 秒内没有就绪');
      await eda.sch_PrimitiveComponent.getAll();
      return;
    } catch (e) { if (__aborted) throw e; last = e; await sleep(1000); }
  }
  throw new Error('打不开原理图页（常见原因：这个工程同时开在别的窗口里，或屏幕锁定时可见窗口不渲染）：' + String((last && last.message) || last));
}
async function readNetlist() {
  const nl = JSON.parse(await eda.sch_Netlist.getNetlist());
  return Object.values(nl.components || {})
    .filter(c => c.props && c.props.Designator)
    .map(c => ({
      ref: c.props.Designator,
      lcsc: c.props['Supplier Part'] || '',
      pins: Object.fromEntries(Object.values(c.pinInfoMap || {}).map(v => [String(v.number), v.net || ''])),
    }));
}
`

/**
 * 把当前工程整个导出成 epro2（ZIP 容器，含全部原理图页和 PCB），base64 带回，存到 wish/ 下给宿主里的查看器看。
 * 接口要账号有“工程管理 > 下载工程”权限，没有时直接抛错；导不出不影响闸门，只把原因带回去。
 * 编辑器一次最多带回 8 MB（V4.1.140 实测，超了整个结果都丢），base64 又大三分之一，太大的工程不带。原理图和 PCB 两段画图脚本共用。
 */
export const PROJECT_FILE_LIMIT = 5 * 1024 * 1024
export const PROJECT_FILE_CODE = `async function projectFile() {
  try {
    const f = await eda.sys_FileManager.getProjectFile('wishproof', undefined, 'epro2');
    if (!f) return { epro2Error: '编辑器没有返回工程文件' };
    if (f.size > ${PROJECT_FILE_LIMIT}) return { epro2Error: '工程文件有 ' + Math.round(f.size / 1048576) + ' MB，超过 ${PROJECT_FILE_LIMIT / 1048576} MB，不带回' };
    const buf = new Uint8Array(await f.arrayBuffer());
    let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return { epro2: btoa(s) };
  } catch (e) {
    return { epro2Error: String((e && e.message) || e) };
  }
}
`

// 画图：打开图页，先删掉上一次自己画的图元，再照计划放器件（核对引脚位置与计划一致）、画线、
// 写网络名、放电源和地符号、写说明文字、标不连接，保存后跑 DRC、读网表、导出截图。
// 计划由 src/schematic-plan.js 算好，这里不做判断。中途出错也把已经建出来的图元 ID 带回去，下一次重画时删掉。
//
// 实测于 V4.1.126：
// - createNetLabel 不另建标签，而是在导线上加一条网络名文字（Name 属性），返回 undefined；要按网络名和坐标找到它再改方向、对齐。
// - 编辑器会把同网络的导线合并成一组，导线 ID 会变；所以画完按“画之前没有的导线”记下 ID。
// - 取消或设置引脚“不连接”时要带上原坐标，否则引脚的 Y 会取反。
// - 一点接四段的十字接点，sch_PrimitiveWire.create 一律失败（modify 也不生效）；单独再画一段、端点落在接点上，是连通的。
const DRAW_CODE = `${TURN_CODE}${CONTEXT}
${PROJECT_FILE_CODE}
const created = { components: {}, wires: [], labels: [], flags: [], texts: [], frames: [] };
const remove = ARGS.remove || {};
const attempt = async (f) => { try { return await f(); } catch (e) { return undefined; } };
let before;
let step = '准备';
// 分步计时（毫秒），随结果返回，排查哪一步慢。
const timings = {};
const stats = {};
let phase = '打开图页';
let phaseAt = Date.now();
const enter = name => { timings[phase] = (timings[phase] || 0) + Date.now() - phaseAt; phase = name; phaseAt = Date.now(); };
${FILM_CODE}
// 过程图和最终截图一样用导出：画幅固定是整张图页，几张能逐张叠上。
const pageImage = async () => filmBase64(await __eda.sch_ManufactureData.getExportDocumentFile('schematic', 'PNG', undefined, 'Current Schematic Page'));
const filmResult = () => { if (ARGS.film) timings['采集'] = filmMs; return ARGS.film ? { film, filmId: filmStore.id } : {}; };
// 逐步拍：一样东西画了 every 个、或者这一块画完了，就拍一张。
const stepped = async (kind, index, every, title) => {
  const names = ARGS.steps && ARGS.steps[kind];
  if (!names) return;
  let since = 0;
  while (since < index && names[index - since - 1] === names[index]) since++;
  if ((since + 1) % every === 0 || names[index + 1] !== names[index]) await filmStep(title + (names[index] ? '：' + names[index] : ''), pageImage);
};
// 批量删除：逐个删每个约 0.8 秒（V4.1.126 实测，124 个图元 95 秒），一次传一组快得多。
// 只删当前还在的 ID（失效的 ID 可能让整批失败）；删完核对，没删掉的再逐个补删。
async function wipe(api, ids) {
  const live = new Set(await api.getAllPrimitiveId());
  const todo = [...new Set(ids)].filter(id => live.has(id));
  if (todo.length === 0) return;
  await attempt(() => api.delete(todo));
  const left = new Set(await api.getAllPrimitiveId());
  for (const id of todo) if (left.has(id)) await attempt(() => api.delete(id));
}
const newWires = async () => (await eda.sch_PrimitiveWire.getAll()).map(w => w.getState_PrimitiveId()).filter(id => before && !before.has(id));
try {
  await settle();
  step = '删除上一版图元';
  enter('删除上一版图元');
  await wipe(eda.sch_PrimitiveText, remove.texts || []);
  await wipe(eda.sch_PrimitiveRectangle, remove.frames || []);
  // 用户在图上改过的线 ID 会变，按 ID 删不掉：凡是接在自己上次画的器件引脚上（直接或经别的线）的线和电源、地符号也一并删掉。
  const points = new Set();
  for (const id of remove.components || []) {
    for (const pin of (await attempt(() => eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id))) || []) points.add(pin.getState_X() + ',' + pin.getState_Y());
  }
  const allWires = await eda.sch_PrimitiveWire.getAll();
  const vertices = w => { const l = [].concat(w.getState_Line()).flat(2); const out = []; for (let i = 0; i + 1 < l.length; i += 2) out.push(l[i] + ',' + l[i + 1]); return out; };
  const doomed = new Set(remove.wires || []);
  for (let changed = true; changed;) {
    changed = false;
    for (const w of allWires) {
      const id = w.getState_PrimitiveId();
      const vs = vertices(w);
      if (!doomed.has(id) && vs.some(v => points.has(v))) { doomed.add(id); changed = true; }
      if (doomed.has(id)) for (const v of vs) if (!points.has(v)) { points.add(v); changed = true; }
    }
  }
  const strayFlags = (await eda.sch_PrimitiveComponent.getAll()).filter(c => c.getState_ComponentType() === 'netflag' && points.has(c.getState_X() + ',' + c.getState_Y())).map(c => c.getState_PrimitiveId());
  remove.flags = [...new Set([...(remove.flags || []), ...strayFlags])];
  stats.wiresOnPage = allWires.length;
  stats.wiresToDelete = doomed.size;
  await wipe(eda.sch_PrimitiveWire, [...doomed]);
  await wipe(eda.sch_PrimitiveComponent, [...(remove.flags || []), ...(remove.components || [])]);
  before = new Set((await eda.sch_PrimitiveWire.getAll()).map(w => w.getState_PrimitiveId()));
  stats.wiresAfterDelete = before.size;

  // 图幅：改图框的宽、高（标题栏跟着贴到右下角），尺寸文字一起改。
  step = '设置图幅 ' + ARGS.page.size;
  enter('设置图幅');
  const sheet = (await eda.sch_PrimitiveComponent.getAll()).find(c => c.getState_ComponentType() === 'sheet');
  if (sheet) {
    const want = { Width: String(ARGS.page.width), Height: String(ARGS.page.height), Size: ARGS.page.size, 'Page Size': ARGS.page.size };
    for (const a of await eda.sch_PrimitiveAttribute.getAll()) {
      if (a.getState_ParentPrimitiveId() !== sheet.getState_PrimitiveId()) continue;
      const value = want[a.getState_Key()];
      if (value !== undefined && String(a.getState_Value()) !== value) await eda.sch_PrimitiveAttribute.modify(a.getState_PrimitiveId(), { value });
    }
  }
  await filmStep('空白图纸', pageImage);
  // 功能块的框。
  enter('画框');
  for (const f of ARGS.frames) {
    step = '画框 (' + f.x + ', ' + f.y + ')';
    const rect = await eda.sch_PrimitiveRectangle.create(f.x, f.y, f.width, f.height);
    if (!rect) throw new Error('画框失败');
    created.frames.push(rect.getState_PrimitiveId());
  }
  await filmStep('画好各功能块的框', pageImage);
  // 芯片的位号、型号文字挪到计划的位置（左下角对齐），避开导线。
  const placeText = async (c, attrs) => {
    if (!c.attrs) return;
    step = '摆放 ' + c.ref + ' 的位号、型号文字';
    const mine = attrs.filter(a => a.getState_ParentPrimitiveId() === created.components[c.ref]);
    const designator = mine.find(a => a.getState_Key() === 'Designator');
    const name = mine.find(a => a.getState_Key() === 'Name' && String(a.getState_Value()).startsWith('={'));
    if (designator) await eda.sch_PrimitiveAttribute.modify(designator.getState_PrimitiveId(), { x: c.attrs.designator[0], y: c.attrs.designator[1], alignMode: 3 });
    // 有的芯片在库里让第二行显示 Value，而 Value 填的是“2.4GHz”这类参数：没有取值的器件改为显示它的型号属性。
    // 不能改第二行的值，否则编辑器检查报 ATTRMATCHCODE（属性和料号不匹配）。
    const model = !c.showsValue && name && name.getState_Value() !== '={Manufacturer Part}' && mine.find(a => a.getState_Key() === 'Manufacturer Part');
    if (model) await eda.sch_PrimitiveAttribute.modify(name.getState_PrimitiveId(), { valueVisible: false });
    const second = model || name;
    if (second) await eda.sch_PrimitiveAttribute.modify(second.getState_PrimitiveId(), { x: c.attrs.name[0], y: c.attrs.name[1], alignMode: 3, ...(c.attrs.vertical ? { rotation: 90 } : {}), ...(model ? { valueVisible: true, keyVisible: false } : {}) });
  };
  enter('放置器件');
  const devices = {};
  for (const d of [].concat((await eda.lib_Device.getByLcscIds([...new Set(ARGS.components.map(c => c.lcsc))])) || [])) {
    devices[(d.otherProperty && d.otherProperty['Supplier Part']) || d.supplierId] = d;
  }
  const pinIds = {};
  for (const [index, c] of ARGS.components.entries()) {
    step = '放置 ' + c.ref;
    if (!devices[c.lcsc]) throw new Error('器件库里取不到 ' + c.lcsc);
    const placed = await eda.sch_PrimitiveComponent.create(devices[c.lcsc], c.x, c.y, undefined, c.rotation, c.mirror, true, true);
    if (!placed) throw new Error('放置 ' + c.ref + ' 失败');
    const id = placed.getState_PrimitiveId();
    created.components[c.ref] = id;
    // 预留、不贴：不进 BOM，编辑器把它画成灰色斜线。
    await eda.sch_PrimitiveComponent.modify(id, c.dnp ? { designator: c.ref, addIntoBom: false } : { designator: c.ref });
    pinIds[c.ref] = {};
    for (const pin of await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id)) {
      const number = String(pin.getState_PinNumber());
      const want = c.pins[number];
      const x = pin.getState_X();
      const y = pin.getState_Y();
      if (!want || Math.abs(want[0] - x) > 0.5 || Math.abs(want[1] - y) > 0.5) {
        throw new Error(c.ref + '.' + number + ' 实际在 (' + x + ', ' + y + ')，计划是 ' + JSON.stringify(want) + '；旋转或镜像的换算与编辑器不一致');
      }
      pinIds[c.ref][number] = { id: pin.getState_PrimitiveId(), x, y };
    }
    if (ARGS.steps && c.attrs) await placeText(c, await eda.sch_PrimitiveAttribute.getAll());
    await stepped('component', index, 1, '放置 ' + c.ref);
  }
  // 逐步拍的，每个器件放下时已经摆好了
  enter('摆放位号文字');
  if (!ARGS.steps) {
    const attrs = await eda.sch_PrimitiveAttribute.getAll();
    for (const c of ARGS.components) await placeText(c, attrs);
  }
  await filmShot('placed', pageImage);
  enter('画线');
  // 十字接点（一点接四段）：create 不接受（V4.1.126 实测，界面里手画可以），先画其余各段，再把每个十字处的一段单独画上。
  for (const [index, group] of ARGS.wires.entries()) {
    step = '画线 ' + JSON.stringify(group);
    const count = {};
    for (const s of group) for (const p of [s[0] + ',' + s[1], s[2] + ',' + s[3]]) count[p] = (count[p] || 0) + 1;
    // 拿出来的一段选另一头不再接别的线的（如标签短线、接引脚的一段），剩下的仍连成一片。
    const ends = s => [s[0] + ',' + s[1], s[2] + ',' + s[3]];
    const extra = [];
    for (const p of Object.keys(count).filter(p => count[p] >= 4)) {
      const s = group.find(s => !extra.includes(s) && ends(s).includes(p) && ends(s).some(q => q !== p && count[q] === 1));
      if (s) extra.push(s);
    }
    const main = group.filter(s => !extra.includes(s));
    const w = await eda.sch_PrimitiveWire.create(main);
    if (!w) throw new Error('画线失败：' + JSON.stringify(main));
    for (const s of extra) {
      step = '画十字接点的一段 ' + JSON.stringify(s);
      if (!(await eda.sch_PrimitiveWire.create(s))) throw new Error('画线失败：' + JSON.stringify(s));
    }
    await stepped('wire', index, 4, '连线');
  }
  enter('网络标签');
  for (const [index, l] of ARGS.labels.entries()) {
    step = '网络标签 ' + l.net + ' (' + l.x + ', ' + l.y + ')';
    await eda.sch_PrimitiveAttribute.createNetLabel(l.x, l.y, l.net);
    const name = (await eda.sch_PrimitiveAttribute.getAll()).find(a => a.getState_Key() === 'Name' && a.getState_Value() === l.net && a.getState_X() === l.x && a.getState_Y() === l.y);
    if (!name) throw new Error('网络名 ' + l.net + ' 没写上（' + l.x + ', ' + l.y + '）');
    await eda.sch_PrimitiveAttribute.modify(name.getState_PrimitiveId(), { rotation: l.rotation, alignMode: l.align });
    await stepped('label', index, Infinity, '标网络名');
  }
  enter('电源和地符号');
  for (const [index, f] of ARGS.flags.entries()) {
    step = f.net + ' 符号 (' + f.x + ', ' + f.y + ')';
    const flag = await eda.sch_PrimitiveComponent.createNetFlag(f.type, f.net, f.x, f.y, f.rotation, false);
    if (!flag) throw new Error(f.net + ' 符号放置失败');
    created.flags.push(flag.getState_PrimitiveId());
    await stepped('flag', index, Infinity, '放电源和地符号');
  }
  enter('说明文字');
  for (const t of ARGS.texts) {
    step = '说明文字 ' + t.text;
    const text = await eda.sch_PrimitiveText.create(t.x, t.y, t.text, 0, undefined, undefined, undefined, undefined, undefined, undefined, t.align || 3);
    if (!text) throw new Error('说明文字写入失败');
    created.texts.push(text.getState_PrimitiveId());
  }
  await filmStep('写说明文字', pageImage);
  enter('不连接标记');
  for (const n of ARGS.noConnect) {
    step = '不连接标记 ' + n.ref + '.' + n.pin;
    const pin = pinIds[n.ref] && pinIds[n.ref][n.pin];
    if (!pin) throw new Error('找不到引脚 ' + n.ref + '.' + n.pin);
    await eda.sch_PrimitivePin.modify(pin.id, { x: pin.x, y: pin.y, noConnected: true });
  }
  await filmShot('wired', pageImage);
  await filmSettle();
  step = '保存和检查';
  enter('保存');
  created.wires = await newWires();
  stats.wiresDrawn = created.wires.length;
  const saved = await eda.sch_Document.save();
  // 检查取的是画布重建后的结果。画完当场检查时，刚改的图幅、刚标的不连接还没落到画布上，
  // 会误报“对象在图纸外”“引脚悬空”（V4.1.126 实测：同一份图当场报 39 项，重开后 0 项）。
  // 所以保存后等画布落稳，关掉图页再打开，按保存下来的图检查。
  step = '重开图页';
  enter('重开图页');
  await eda.sch_Document.waitForAllDocsConsistent();
  if (saved) {
    const tab = await eda.dmt_EditorControl.openDocument(page.uuid);
    if (tab !== undefined) await eda.dmt_EditorControl.closeDocument(tab);
  }
  await settle();
  await eda.sch_Document.waitForAllDocsConsistent();
  // 新画的导线 ID 也要等画布落稳再读：删过上一版之后马上读，导线列表还是旧的（V4.1.126 实测读到 0 根）。
  created.wires = await newWires();
  stats.wiresDrawn = created.wires.length;
  step = '保存和检查';
  enter('检查和网表');
  const drc = JSON.parse(JSON.stringify((await eda.sch_Drc.check(true, false, true)) || []));
  const netlist = await readNetlist();
  enter('截图');
  let png;
  try {
    const f = await eda.sch_ManufactureData.getExportDocumentFile('schematic', 'PNG', undefined, 'Current Schematic Page');
    const buf = new Uint8Array(await f.arrayBuffer());
    let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    png = btoa(s);
  } catch (e) {}
  enter('导出工程文件');
  const file = saved ? await projectFile() : {};
  enter('结束');
  return fitResult({ created, saved, drc, netlist, png, ...file, ...filmResult(), timings, stats });
} catch (e) {
  created.wires = (await attempt(newWires)) || created.wires;
  await filmShot('stopped', pageImage);
  enter('结束');
  return fitResult({ created, error: step + '：' + String((e && e.message) || e), ...filmResult(), timings, stats });
}`

// 图页上现有图元的 ID（图纸框除外）。画之前记下来，画到一半整段超时时，下次重画据此找出画了一半的图元。
const SNAPSHOT_CODE = `${CONTEXT}
await settle();
return {
  components: (await eda.sch_PrimitiveComponent.getAll()).filter(c => c.getState_ComponentType() !== 'sheet').map(c => c.getState_PrimitiveId()),
  wires: await eda.sch_PrimitiveWire.getAllPrimitiveId(),
  texts: await eda.sch_PrimitiveText.getAllPrimitiveId(),
  frames: await eda.sch_PrimitiveRectangle.getAllPrimitiveId(),
};`

export const NETLIST_CODE = `${CONTEXT}
await settle();
await eda.sch_Document.waitForAllDocsConsistent();
return await readNetlist();`

export function slug(text) {
  const ascii = String(text).toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 30)
  return `wishproof-${ascii || 'board'}-${Date.now().toString(36)}`
}

export const readRecord = projectDir => readJson(projectDir, 'wish/eda.json')
export const writeRecord = (projectDir, record) => writeWish(projectDir, 'eda.json', record)

/**
 * 原理图是用户的（见 layout-bind.js）时，开工程之前先核对记录。
 * 副本里文档的 UUID 和原工程的一样，只有工程的 UUID 能分清：记录要是指着原工程，绝不能往下走。
 */
export function checkBinding(record, { selecting = false } = {}) {
  if (record?.schematic !== 'user') return
  if (!record.projectUuid || !record.source?.uuid || record.projectUuid === record.source.uuid) throw new EdaError('wish/eda.json 里的绑定记录不对：分不清哪个是原工程、哪个是副本。程序不碰原工程，请用 wishproof layout 重新绑定')
  if (!selecting && record.board === undefined) throw new EdaError('还没选好要画哪块板子：用 wishproof layout --board <板名> 选定后再继续')
}

/** 原理图是用户的：程序只读，不画、不改。 */
async function refuseUserSchematic(projectDir) {
  if ((await readRecord(projectDir))?.schematic === 'user') throw new EdaError('这个工程的原理图是用户的，程序不改它。要改就由用户在副本里改')
}

const showing = (sessions, record) => sessions.filter(s => s.status === 'alive' && record?.projectName && String(s.title ?? '').startsWith(`${record.projectName} |`))

/** 用户自己的窗口里正开着这个工程的那个会话；没有时返回 undefined。ask 问一个窗口现在开的是哪个工程。 */
export async function usersWindow(record, sessions, ask = sessionId => invoke(PROJECT_CODE, {}, { session: sessionId })) {
  const mine = showing(sessions, record).filter(s => s.origin === 'user')
  if (mine.length > 1) throw new EdaError(`工程 ${record.projectName} 同时开在你的 ${mine.length} 个编辑器窗口里，分不清哪个是最新的：留一个，别的关掉再运行`)
  if (mine.length === 0) return undefined
  const [{ sessionId }] = mine
  // 标题只有工程名，重名的不算
  const current = await ask(sessionId).catch((error) => { throw new EdaError(`工程 ${record.projectName} 开在你的编辑器窗口里，但那个窗口没有回应（${error.message}）：看看是不是有提示框没关，处理完再运行`) })
  return current?.uuid === record.projectUuid ? sessionId : undefined
}

/**
 * 找到或建好这个许愿工程对应的编辑器工程，返回 {sessionId, projectUuid, projectName, board?, user?}。
 * 用户自己的窗口里正开着它的，直接在那个窗口里接着做（user 为 true）：读到的就是他眼前的，没保存的改动也在内，不用他先关掉。
 * 没有的用程序专用的一个窗口（见 programWindow），换工程在这个窗口里切换，不为每个工程新开窗口。
 * 同一份文档开在两个窗口里时后开的打不开，所以接手之前先关掉程序自己开着它的窗口。
 * own 为 true 的只能用程序自己的窗口（要靠关窗口来还原的操作），用户开着时停下来请他关。
 */
export async function ensureProject(projectDir, { description = '', selecting = false, own = false } = {}) {
  const record = await readRecord(projectDir)
  checkBinding(record, { selecting })
  const user = await usersWindow(record, await listSessions())
  if (user !== undefined && own) throw new EdaError(`工程 ${record.projectName} 开在你自己的编辑器窗口里，这一步要用程序自己的窗口做：请先保存、关掉那个窗口再运行`)
  const sessionId = user ?? await programWindow()
  // 工程名是程序起的（wishproof-…），命令行开的别的窗口还停在这个工程上，只能是程序以前开的：连窗口一起关掉。
  for (const stray of showing(await listSessions(), record).filter(s => s.origin === 'cli' && s.sessionId !== sessionId)) if (!await dropProgramWindow(stray.sessionId)) await closeWindow(stray.sessionId)
  if (user !== undefined) return { ...record, sessionId, user: true }
  let next
  if (record?.projectUuid) {
    const current = await invoke(PROJECT_CODE, {}, { session: sessionId }).catch(() => null)
    if (current?.uuid !== record.projectUuid) await invoke(OPEN_CODE, { uuid: record.projectUuid }, { session: sessionId, timeoutMs: 120000 })
    next = { ...record, sessionId }
  } else {
    const name = slug(basename(projectDir))
    const uuid = await invoke(CREATE_CODE, { friendly: name, name, description: description.slice(0, 200) }, { session: sessionId, timeoutMs: 120000 })
    next = { projectUuid: uuid, projectName: name, sessionId, createdAt: new Date().toISOString() }
  }
  if (next.sessionId !== record?.sessionId || record?.projectUuid === undefined) {
    await writeRecord(projectDir, next)
  }
  return next
}

/** 编辑器卡住（单次调用超时被 guarded 停下，或整段脚本超时）时关掉程序窗口，下次重开；用户的窗口不关，请他自己关。返回给用户看的说明。 */
const STUCK = /没有响应|timed out/u
export async function recover(project, message) {
  if (!STUCK.test(message)) return message
  const closed = await dropProgramWindow(project.sessionId).catch(() => false)
  return `${message.replace(/；?关掉这个编辑器窗口后重新运行/u, '')}；${closed ? '已关掉卡住的程序窗口，重新运行会开新窗口' : project.user ? '卡在你自己的窗口里，程序不替你关：请关掉那个窗口（没保存的改动会丢）再运行' : '程序窗口关不掉，请手动关掉后重新运行'}`
}

/** 默认的原理图编辑器接入。测试时换成假的。 */
export function editorSchematic({ session, drawTimeoutMs = 600000 } = {}) {
  return {
    /** 按 C 编号取符号的外形和引脚；读不到的编号不出现，取不到几何的带 error。 */
    async symbols(lcscs) {
      if (lcscs.length === 0) return {}
      return invoke(SYMBOLS_CODE, { ids: lcscs }, { session, timeoutMs: 120000 })
    },
    /** 图页上现有图元的 ID：{components（含电源、地符号）, wires, texts, frames}。 */
    async snapshot(projectDir, { description } = {}) {
      await refuseUserSchematic(projectDir)
      const project = await ensureProject(projectDir, { description })
      try {
        return await invoke(guarded(SNAPSHOT_CODE), { projectUuid: project.projectUuid }, { session: project.sessionId, timeoutMs: 120000 })
      } catch (error) {
        if (error instanceof EdaError) throw new EdaError(await recover(project, error.message), error.detail)
        throw error
      }
    },
    /** 按 plan 画图，返回 {project, created, drc, netlist, png?} 或带 error。 */
    async draw(projectDir, plan, { description } = {}) {
      await refuseUserSchematic(projectDir)
      const project = await ensureProject(projectDir, { description })
      let value
      try {
        value = await invoke(guarded(DRAW_CODE), { ...plan, projectUuid: project.projectUuid }, { session: project.sessionId, timeoutMs: plan.film === 'full' ? 3 * drawTimeoutMs : drawTimeoutMs })
      } catch (error) {
        if (error instanceof EdaError) throw new EdaError(await recover(project, error.message), error.detail)
        throw error
      }
      if (value === null || typeof value !== 'object') throw new EdaError('画图脚本没有返回结果')
      await collectFilm(value, args => invoke(FETCH_CODE, args, { session: project.sessionId, timeoutMs: 120000 }))
      if (typeof value.error === 'string') value.error = await recover(project, value.error)
      return { project, ...value }
    },
    /** 读当前原理图的网表：[{ref, lcsc, pins: {引脚号: 网络}}]。 */
    async netlist(projectDir) {
      const record = await readRecord(projectDir)
      if (record?.projectUuid === undefined) throw new EdaError('还没有画过原理图（缺 wish/eda.json）')
      const project = await ensureProject(projectDir)
      try {
        return await invoke(guarded(NETLIST_CODE), { projectUuid: project.projectUuid, bound: project.board }, { session: project.sessionId, timeoutMs: 120000 })
      } catch (error) {
        if (error instanceof EdaError) throw new EdaError(await recover(project, error.message), error.detail)
        throw error
      }
    },
  }
}
