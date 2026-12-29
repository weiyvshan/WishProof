// PCB 在编辑器里的读写。和原理图用同一个嘉立创工程、同一个程序窗口（见 eda-schematic.js 的 ensureProject）。
// 接口的实测行为见 docs/lceda-pro-pcb.md。坐标单位 mil，Y 轴向上。
//
// 板上的铜（走线、过孔、板框、覆铜）全部由程序按计划画：每次重画先删掉板上已有的这几类图元。
// 器件由“从原理图导入变更”带进来，程序只改它们的位置、朝向和放在哪一面。
import { EdaError, dropProgramWindow, invoke } from './eda.js'
import { FETCH_CODE, FILM_CODE, collectFilm } from './film.js'
import { BOUND_BOARD, LOST_BOARD, PROJECT_FILE_CODE, TURN_CODE, ensureProject, guarded, recover } from './eda-schematic.js'
import { notRectangle, shapeProblem } from './outline.js'
import { flipLayer, placeSlots, rotate } from './pcb-check.js'
import { contourPoints } from './pcb-pour.js'
import { regionOf } from './shape.js'

const FILL_UNIT = 10

// 给读回的器件带上库里封装的焊盘位置和槽孔（library）。单独成段，测试里拿假的 eda 真跑一遍。
export const LIBRARY_CODE = `// 封装里的槽孔（定位孔这类不带铜的挖空）不是焊盘，器件接口读不到，要从库里的封装源码取：多层（12）上的实心区域。
// 焊盘中心一起带回来，本地用它核对库里的封装和板上的是同一个、坐标对得上。读不到时记原因，不影响别的。
async function attachLibrary(components) {
  const ids = [...new Set(components.map(c => c.lcsc).filter(Boolean))];
  const found = {};
  let failed = '';
  try {
    for (const d of [].concat((ids.length && await eda.lib_Device.getByLcscIds(ids)) || [])) {
      const lcsc = (d.otherProperty && d.otherProperty['Supplier Part']) || d.supplierId;
      try {
        const source = await eda.lib_Footprint.getDocumentSource(d.footprint.uuid, d.footprint.libraryUuid);
        if (typeof source !== 'string') throw new Error('读不到封装源码');
        const item = { pads: [], slots: [] };
        for (const line of source.split('\\n')) {
          const cut = line.indexOf('||');
          if (cut < 0) continue;
          let head, body;
          try { head = JSON.parse(line.slice(0, cut)); body = JSON.parse(line.slice(cut + 2).replace(/\\|\\s*$/, '')); } catch (e) { continue; }
          if (head.type === 'PAD') item.pads.push([String(body.num), body.centerX, body.centerY]);
          else if (head.type === 'FILL' && body.layerId === 12) item.slots.push(body.path);
        }
        found[lcsc] = item;
      } catch (e) { if (__aborted) throw e; found[lcsc] = { error: String((e && e.message) || e) }; }
    }
  } catch (e) { if (__aborted) throw e; failed = String((e && e.message) || e); }
  for (const c of components) c.library = found[c.lcsc] || { error: failed || '器件库里没有 ' + (c.lcsc || '这个器件') };
  return components;
}
`

// 公共前缀：核对当前工程，找到板子的 PCB，打开并等它就绪。
export const CONTEXT = `const p = await eda.dmt_Project.getCurrentProjectInfo();
if (!p || p.uuid !== ARGS.projectUuid) throw new Error('当前窗口的工程不是 ' + ARGS.projectUuid);
const boards = p.data.filter(d => d.itemType === 'Board' && d.pcb && d.schematic);
const boardItem = ARGS.bound ? boards.find(${BOUND_BOARD}) : boards[0];
if (!boardItem) throw new Error(ARGS.bound ? ${LOST_BOARD} : '工程里没有带 PCB 的板子');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function settle() {
  let last;
  for (let i = 0; i < 5; i++) {
    try {
      const tab = await eda.dmt_EditorControl.openDocument(boardItem.pcb.uuid);
      if (tab === undefined) throw new Error('openDocument 没有返回标签页');
      if (!(await eda.dmt_EditorControl.waitForDocumentReady(tab, 20000))) throw new Error('PCB 20 秒内没有就绪');
      await eda.pcb_PrimitiveComponent.getAllPrimitiveId();
      return;
    } catch (e) { if (__aborted) throw e; last = e; await sleep(1000); }
  }
  throw new Error('打不开 PCB（常见原因：这个工程同时开在别的窗口里）：' + String((last && last.message) || last));
}
// 读出板上的器件和焊盘（原始数值，本地再换算）。
async function readComponents() {
  const out = [];
  // 位号文字是器件名下的属性图元（Key 为 Designator），画在丝印层；包围盒含笔画宽度。
  let labels;
  try {
    labels = {};
    for (const a of await eda.pcb_PrimitiveAttribute.getAll()) {
      if (a.getState_Key() !== 'Designator') continue;
      labels[a.getState_ParentPrimitiveId()] = { id: a.getState_PrimitiveId(), text: a.getState_Value(), layer: a.getState_Layer(), rotation: a.getState_Rotation() || 0, size: a.getState_FontSize(), width: a.getState_LineWidth(), visible: a.getState_ValueVisible() !== false, bbox: await eda.pcb_Primitive.getPrimitivesBBox([a.getState_PrimitiveId()]).catch(() => undefined) }; // 不显示的可能量不到
    }
  } catch (e) { labels = undefined; }
  for (const c of await eda.pcb_PrimitiveComponent.getAll()) {
    const id = c.getState_PrimitiveId();
    const other = c.getState_OtherProperty() || {};
    const pads = [];
    for (const pad of await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(id)) {
      pads.push({ number: String(pad.getState_PadNumber()), net: pad.getState_Net() || '', layer: pad.getState_Layer(), x: pad.getState_X(), y: pad.getState_Y(), rotation: pad.getState_Rotation() || 0, pad: pad.getState_Pad(), hole: pad.getState_Hole() });
    }
    out.push({ id, ref: c.getState_Designator(), lcsc: other['Supplier Part'] || c.getState_SupplierId() || '', footprint: (c.getState_Footprint() || {}).name || '', layer: c.getState_Layer(), x: c.getState_X(), y: c.getState_Y(), rotation: c.getState_Rotation() || 0, bbox: await eda.pcb_Primitive.getPrimitivesBBox([id]), pads, ...(labels && labels[id] ? { label: labels[id] } : {}) });
  }
  return out;
}
${LIBRARY_CODE}// 读出板上的铜：走线、过孔、板框、覆铜。
async function readCopper() {
  const lines = (await eda.pcb_PrimitiveLine.getAll()).map(l => ({ id: l.getState_PrimitiveId(), net: l.getState_Net() || '', layer: l.getState_Layer(), x1: l.getState_StartX(), y1: l.getState_StartY(), x2: l.getState_EndX(), y2: l.getState_EndY(), width: l.getState_LineWidth() }));
  // 圆弧分开数：板框层（11）上的是板框的边，其余当走线。
  const arcLayers = (await eda.pcb_PrimitiveArc.getAll()).map(a => a.getState_Layer());
  const outlineArcs = arcLayers.filter(layer => layer === 11).length;
  const arcs = arcLayers.length - outlineArcs;
  const vias = (await eda.pcb_PrimitiveVia.getAll()).map(v => ({ id: v.getState_PrimitiveId(), net: v.getState_Net() || '', x: v.getState_X(), y: v.getState_Y(), hole: v.getState_HoleDiameter(), diameter: v.getState_Diameter() }));
  const polylines = [];
  for (const pl of await eda.pcb_PrimitivePolyline.getAll()) polylines.push({ id: pl.getState_PrimitiveId(), layer: pl.getState_Layer(), bbox: await eda.pcb_Primitive.getPrimitivesBBox([pl.getState_PrimitiveId()]), width: pl.getState_LineWidth(), ...(pl.getState_Layer() === 11 ? { source: pl.getState_Polygon().getSource() } : {}) });
  const pours = (await eda.pcb_PrimitivePour.getAll()).map(q => { let shape; try { shape = q.getState_ComplexPolygon().getSource(); } catch (e) {} return { id: q.getState_PrimitiveId(), net: q.getState_Net() || '', layer: q.getState_Layer(), ...(shape ? { shape } : {}) }; });
  // 覆铜重建后的实际填充：fill 为 true 的是铜皮（带洞），其余是热焊盘的辐条。坐标单位是 10 mil。
  let fills;
  try {
    fills = [];
    for (const q of await eda.pcb_PrimitivePoured.getAll()) {
      for (const f of q.getState_PourFills() || []) fills.push({ pour: q.getState_PourPrimitiveId(), layer: q.getState_Layer(), solid: f.fill === true, width: f.lineWidth, source: f.path && f.path.getSource ? f.path.getSource() : f.path });
    }
  } catch (e) { fills = undefined; }
  // 禁止区域：只记层、规则和包围盒。
  let regions;
  try {
    regions = [];
    for (const r of await eda.pcb_PrimitiveRegion.getAll()) regions.push({ id: r.getState_PrimitiveId(), layer: r.getState_Layer(), rules: r.getState_RuleType() || [], name: r.getState_RegionName() || '', bbox: await eda.pcb_Primitive.getPrimitivesBBox([r.getState_PrimitiveId()]) });
  } catch (e) { regions = undefined; }
  // 多层（12）上单独画的实心区域：板内开槽。封装自带的定位槽不在 getAll 里（V4.1.140 实测）。
  const cutouts = (await eda.pcb_PrimitiveFill.getAll()).filter(q => q.getState_Layer() === 12).map(q => q.getState_ComplexPolygon().getSource());
  // 带孔的焊盘，本地再去掉器件自己的（getAll 会一起返回，V4.1.140 实测），剩下的是安装孔。
  const holes = (await eda.pcb_PrimitivePad.getAll()).filter(q => q.getState_Hole()).map(q => { const h = q.getState_Hole(); return { number: String(q.getState_PadNumber()), x: q.getState_X(), y: q.getState_Y(), plated: q.getState_Metallization() !== false, ...(h[0] === 'ROUND' ? { diameter: h[1] } : {}), net: q.getState_Net() || '', shape: q.getState_Pad() }; });
  // 丝印层上单独的文字（位号不在里面）。读不到时不报错，由本地按“没有”处理。
  let texts;
  try {
    texts = [];
    for (const s of await eda.pcb_PrimitiveString.getAll()) if (s.getState_Layer() === 3 || s.getState_Layer() === 4) texts.push({ text: s.getState_Text(), layer: s.getState_Layer(), x: s.getState_X(), y: s.getState_Y(), rotation: s.getState_Rotation() || 0, size: s.getState_FontSize(), bbox: await eda.pcb_Primitive.getPrimitivesBBox([s.getState_PrimitiveId()]) });
  } catch (e) { texts = undefined; }
  return { lines, arcs, outlineArcs, vias, polylines, pours, fills, regions, holes, cutouts, texts };
}
`

// 清掉旧泪滴，返回清掉的条数。单独成段，测试里拿假的 eda 真跑一遍。
//
// 泪滴没有图元接口，只能改文档源码，而且要赶在按 ID 删线之前：先删线的话，线带的泪滴从这次会话的源码里消失，
// 却还留在文档里跟着保存下去，重开窗口又冒出来。器件没挪时它们和新泪滴重合看不出来，一挪位置 DRC 就报一串
// Safe Spacing（对象类型 TearDrop）。实测见 docs/lceda-pro-pcb.md。
export const TEARDROP_CODE = `async function clearTeardrops() {
  const read = async () => {
    const source = await eda.sys_FileManager.getDocumentSource();
    if (typeof source !== 'string' || source === '') throw new Error('读不到 PCB 的源码，没法确认板上有没有旧泪滴');
    return source.split('\\n');
  };
  const typeOf = line => (/^{"type":"([^"]+)"/.exec(line) || [])[1];
  const lines = await read();
  const count = lines.filter(line => typeOf(line) === 'TEARDROP').length;
  if (count === 0) return 0;
  // 走线、过孔这些反正要删了重画，和泪滴一起去掉：只去泪滴、留着走线，写回时编辑器会按走线重新生成一批（V4.1.140 实测）。
  const drop = new Set(['TEARDROP', 'LINE', 'ARC', 'VIA', 'POLY', 'POUR', 'POURED', 'REGION']);
  // 编辑器自己写出来的“空网络名”规则选择器，写回时它自己又不认，整份拒收（V4.1.140 实测）。去掉它，写回后编辑器会原样补上。
  const unnamed = JSON.stringify(['RULE_SELECTOR', ['NET', '']]);
  const rejected = line => typeOf(line) === 'RULE_SELECTOR' && JSON.parse(line.slice(0, line.indexOf('||'))).id === unnamed;
  // 每行以竖线结尾，只有最后一行没有；原来的末行去掉之后，新的末行要把竖线去掉，否则也是整份拒收。
  const kept = lines.filter(line => !drop.has(typeOf(line)) && !rejected(line)).join('\\n').replace(/[|]\\s*$/, '');
  if (!(await eda.sys_FileManager.setDocumentSource(kept))) throw new Error('板上的旧泪滴清不掉：编辑器不接受去掉泪滴之后的源码');
  await sleep(1500);
  await settle();
  const left = (await read()).filter(line => typeOf(line) === 'TEARDROP').length;
  if (left > 0) throw new Error('板上的旧泪滴没清干净，还剩 ' + left + ' 个');
  return count;
}
`

// 读封装：先从原理图导入变更（只在内存里，不保存），再读每个器件的外框和焊盘。
export const FOOTPRINTS_CODE = `${CONTEXT}
await settle();
if (!(await eda.pcb_Document.importChanges(undefined, true))) throw new Error('从原理图导入变更失败');
return { components: await attachLibrary(await readComponents()) };`

// 只读板子现在的样子，不取库里的封装：画板之前看用户有没有手工改过。
export const STATE_CODE = `${CONTEXT}
await settle();
return { components: await readComponents(), copper: await readCopper() };`

// 读回整块板，再跑一遍编辑器自己的 DRC。不改板子，也不保存。
export const INSPECT_CODE = `${CONTEXT}
await settle();
const ratlines = await eda.pcb_Document.getRatlines({ limit: 500 });
const drc = await eda.pcb_Drc.checkDetailed({ includeGroups: false });
return { components: await attachLibrary(await readComponents()), copper: await readCopper(), ratlines: { total: ratlines.total, items: ratlines.items.slice(0, 50).map(r => ({ net: r.net })) },
  drc: { state: drc.state, totalCount: drc.totalCount, failedItems: drc.failedItems, violations: (drc.violations || []).slice(0, 200).map(v => ({ errorType: v.errorType, ruleName: v.ruleName, position: v.position, explanation: v.explanation, obj1Type: v.obj1Type, obj2Type: v.obj2Type })) } };`

export const READ_CODE = `${CONTEXT}
await settle();
const ratlines = await eda.pcb_Document.getRatlines({ limit: 500 });
return { components: await attachLibrary(await readComponents()), copper: await readCopper(), ratlines: { total: ratlines.total, items: ratlines.items.slice(0, 50).map(r => ({ net: r.net, start: r.start, end: r.end })) } };`

// 板框层（11）上现在有什么：只读。画板会把这一层删掉重画，删之前先看是不是用户自己画的异形板框。
export const OUTLINE_CODE = `${CONTEXT}
await settle();
const lines = (await eda.pcb_PrimitiveLine.getAll()).filter(l => l.getState_Layer() === 11).map(l => ({ layer: 11, x1: l.getState_StartX(), y1: l.getState_StartY(), x2: l.getState_EndX(), y2: l.getState_EndY() }));
const outlineArcs = (await eda.pcb_PrimitiveArc.getAll()).filter(a => a.getState_Layer() === 11).length;
const polylines = (await eda.pcb_PrimitivePolyline.getAll()).filter(q => q.getState_Layer() === 11).map(q => ({ layer: 11, source: q.getState_Polygon().getSource() }));
const cutouts = (await eda.pcb_PrimitiveFill.getAll()).filter(q => q.getState_Layer() === 12).map(q => q.getState_ComplexPolygon().getSource());
return { copper: { lines, outlineArcs, polylines, cutouts } };`

// 导出制造文件：只读，不改板。文件内容按 base64 取回，编码留给本地判断。
// ARGS.want 里列出要哪几样：gerber（ZIP）、bom、pickAndPlace（都是 CSV）。
export const MANUFACTURE_CODE = `${CONTEXT}
await settle();
async function pack(file) {
  if (!file) return { error: '接口没有返回文件' };
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return { name: file.name, size: file.size, base64: btoa(text) };
}
const makers = {
  gerber: () => eda.pcb_ManufactureData.getGerberFile('gerber'),
  bom: () => eda.pcb_ManufactureData.getBomFile('bom', 'csv'),
  pickAndPlace: () => eda.pcb_ManufactureData.getPickAndPlaceFile('pick-and-place', 'csv'),
};
const out = {};
for (const name of ARGS.want) {
  try { out[name] = await pack(await makers[name]()); } catch (e) { if (__aborted) throw e; out[name] = { error: String((e && e.message) || e) }; }
}
return out;`

// 画板：导入变更 → 删掉旧的铜 → 摆器件并核对焊盘位置 → 摆位号文字 → 板框 → 分批写走线和过孔（每批一个命令组，失败整批回滚）
// → 覆铜并重建 → 保存 → DRC、飞线、读回、截图。计划由本地检查过，这里不做判断。
//
// 实测于 V4.1.126（docs/lceda-pro-pcb.md）：
// - 多边形坐标和器件坐标同向，不用取反；板框必须用折线画在第 11 层。
// - 网络名不校验，所以写之前对照板上的网络表。
// - 先画线后打孔时 DRC 不认过孔连通，要原位 modify 一次（nxtos-hardware 在 V4.1.105 实测）。
// - 脚本中途抛错时命令组不会自己关，必须回滚。
// - 截图要等画布重绘。
// 顶面、底面各截一张：只显示这一面的铜、丝印，加上板框和多层。底面那张还是从顶面看的，本地再镜像。
// 实测于 V4.1.140：打开文档后第一次改图层显示，画面一直不刷新，再改一次才生效，所以先空切一次；之后每次约 4 秒才画好，
// 要等画面变了并且连着两张一样。截到的是不是这一面由本地按图层颜色核对。界面上的“翻转板子”没有找到能调用的接口。
export const SIDES_CODE = `async function captureImage(api = eda, tab) {
  const f = await api.dmt_EditorControl.getCurrentRenderedAreaImage(tab);
  const buf = new Uint8Array(await f.arrayBuffer());
  let s = '';
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  return btoa(s);
}
// 收起四周的面板，画布大一圈，截图就清楚一些。收不起来不要紧。
async function widenCanvas(ms = 1500) {
  // 用户的窗口里钉住的面板，用完要还原
  for (const side of ['Left', 'Right', 'Bottom']) { try { if (await __eda.sys_PanelControl['is' + side + 'PanelLocked']()) pinned.add(side); await __eda.sys_PanelControl['close' + side + 'Panel'](); } catch (e) {} }
  await sleep(ms);
}
const pinned = new Set();
async function restorePanels() {
  for (const side of pinned) { try { await __eda.sys_PanelControl['open' + side + 'Panel'](); if (!(await __eda.sys_PanelControl['is' + side + 'PanelLocked']())) await __eda.sys_PanelControl['toggle' + side + 'PanelLockState'](); } catch (e) {} }
  pinned.clear();
}
// views 是 [名字, 当前层, 要显示的层]，返回 {名字: 图, palette: {层: 颜色}}；没刷新出来的那张不带。whole 是动图层之前的截图。
async function captureEach(whole, views) {
  const all = await eda.pcb_Layer.getAllLayers();
  const shown = all.filter(l => l.layerStatus === 1).map(l => l.id);
  const taken = { palette: Object.fromEntries(all.map(l => [l.id, l.color])) };
  const show = async ([, layer, ids]) => { await eda.pcb_Layer.selectLayer(layer); await eda.pcb_Layer.setLayerVisible(ids, true); };
  try {
    await show(views[views.length - 1]);
    await sleep(300);
    let before = whole;
    for (const view of views) {
      await show(view);
      let last;
      for (const start = Date.now(); Date.now() - start < 8000;) {
        await sleep(400);
        const now = await captureImage();
        if (now !== before && now === last) { taken[view[0]] = now; break; }
        last = now;
      }
      before = last;
    }
  } finally {
    await eda.pcb_Layer.setLayerVisible(shown, true);
    await eda.pcb_Layer.selectLayer(1);
  }
  return taken;
}
async function captureSides(whole) {
  const { palette, ...sides } = await captureEach(whole, [['top', 1, [1, 3, 11, 12]], ['bottom', 2, [2, 4, 11, 12]]]);
  return { colors: [palette[1], palette[2]], outline: palette[11], ...sides };
}
`

// 画板过程中的截图。实测于 V4.1.140：脚本里改了板子，画布不会自己刷新，缩放只挪动旧画面，照截会得到上一版的板；
// 改一次图层显示、隔一会再改回来才会画出现在的内容。切的是文档层（13），上面没有东西，截到中间状态也看不出差别。
// 板框画好以前对准全部图元，之后都对准板框，几张的画幅一样。
export const CANVAS_CODE = `async function refreshCanvas(going) {
  const shown = (await __eda.pcb_Layer.getAllLayers()).some(l => l.id === 13 && l.layerStatus === 1);
  going();
  const [off, on] = shown ? ['setLayerInvisible', 'setLayerVisible'] : ['setLayerVisible', 'setLayerInvisible'];
  try {
    await __eda.pcb_Layer[off](13);
    await sleep(600);
  } finally {
    await __eda.pcb_Layer[on](13); // 只动这一层：截图卡住过、恢复得晚时，也不会藏掉后来加的内层
  }
}
let filmed, filmedWhole;
const canvas = whole => async (going) => {
  // 逐步拍的要拍得大。每次都收：从原理图导入时编辑器会把底部面板又弹出来，占掉一半高度。
  if (ARGS.film === 'full') { await widenCanvas(600); going(); }
  if (whole) await __eda.dmt_EditorControl.zoomToAllPrimitives();
  else await __eda.pcb_Document.zoomToBoardOutline();
  await sleep(400);
  going();
  const before = await captureImage(__eda);
  const comparable = whole === filmedWhole; // 画幅一样时，和上一张不同就说明内容更新了
  const keep = png => { filmed = png; filmedWhole = whole; return png; };
  let last;
  // 刷新以后要变了、并且连着两张一样才算画好；一次没反应再来一次。
  for (let round = 0; round < 2; round++) {
    going();
    await refreshCanvas(going);
    for (const start = Date.now(); Date.now() - start < 5000;) {
      await sleep(300);
      going();
      const now = await captureImage(__eda);
      if (now === last && now !== before) return keep(now);
      last = now;
    }
    // 编辑器有时自己先刷新了，再触发也不会变：和上一张不同就是新的。
    if (comparable && last !== filmed) return keep(last);
  }
  if (last === filmed) throw new Error('画面和上一张一样，没有刷新出来');
  return { png: keep(last), doubt: '触发刷新以后画面没有变化，可能是旧画面' };
};
// 逐步拍的：镜头不动，和上一张不同就是新的，不用先拍一张来比。
const still = async (going) => {
  await refreshCanvas(going);
  let last;
  for (const start = Date.now(); Date.now() - start < 6000;) {
    await sleep(300);
    going();
    const now = await captureImage(__eda);
    if (now === last && now !== filmed) return filmed = now;
    last = now;
  }
  throw new Error('画面和上一张一样，没有刷新出来');
};
// 把一层提到最前面拍，拍完换回顶层。只为拍照，出错也只是少一张。
const onLayer = layer => async (going) => {
  try {
    await __eda.pcb_Layer.selectLayer(layer);
    return await still(going);
  } finally {
    await __eda.pcb_Layer.selectLayer(1);
  }
};
`

export const DRAW_CODE = `${TURN_CODE}${CONTEXT}
${SIDES_CODE}
${PROJECT_FILE_CODE}
${TEARDROP_CODE}
${FILM_CODE}
${CANVAS_CODE}
const out = { created: { lines: 0, vias: 0, pours: 0, keepouts: 0, zones: 0, holes: 0, cutouts: 0 }, batches: [], timings: {} };
let step = '打开 PCB';
let phase = step, phaseAt = Date.now();
const enter = name => { out.timings[phase] = (out.timings[phase] || 0) + Date.now() - phaseAt; phase = name; phaseAt = Date.now(); step = name; };
let openGroup = null;
try {
  await settle();
  // 逐步拍时从空板画起：连器件一起清掉再导入，才拍得到器件刚导进来、堆在板外的样子。绑定的是用户工程的副本时不清。
  const full = ARGS.film === 'full' && !ARGS.bound;
  const importParts = async () => {
    enter('从原理图导入变更');
    if (!(await eda.pcb_Document.importChanges(undefined, true))) throw new Error('importChanges 返回 false');
  };
  if (!full) await importParts();

  enter('删除旧的铜');
  out.clearedTeardrops = await clearTeardrops();
  for (const api of [eda.pcb_PrimitiveLine, eda.pcb_PrimitiveArc, eda.pcb_PrimitiveVia, eda.pcb_PrimitivePolyline, eda.pcb_PrimitivePour, eda.pcb_PrimitiveRegion]) {
    const ids = await api.getAllPrimitiveId();
    if (ids.length) await api.delete(ids);
    const left = await api.getAllPrimitiveId();
    if (left.length) throw new Error('旧图元没删干净，还剩 ' + left.length + ' 个');
  }
  // 程序以前画的安装孔：编号 WPH 加数字。getAll 会连器件自己的焊盘一起返回，用这个独有的编号认，别的一概不动。
  const oldHoles = (await eda.pcb_PrimitivePad.getAll()).filter(q => /^WPH[0-9]+$/.test(String(q.getState_PadNumber()))).map(q => q.getState_PrimitiveId());
  if (oldHoles.length) await eda.pcb_PrimitivePad.delete(oldHoles);
  // 旧的开槽：画之前已经核对过，都是程序以前画的（见 outline）。
  const oldCutouts = (await eda.pcb_PrimitiveFill.getAll()).filter(q => q.getState_Layer() === 12).map(q => q.getState_PrimitiveId());
  if (oldCutouts.length) await eda.pcb_PrimitiveFill.delete(oldCutouts);
  // 旧的丝印文字：只删内容和位置跟程序上次画的一样的，用户自己加的不动。
  if ((ARGS.oldTexts || []).length) {
    const drawn = (await eda.pcb_PrimitiveString.getAll()).filter(s => s.getState_Layer() === 3 && ARGS.oldTexts.some(t => t.text === s.getState_Text() && Math.abs(t.x - s.getState_X()) < 0.6 && Math.abs(t.y - s.getState_Y()) < 0.6)).map(s => s.getState_PrimitiveId());
    if (drawn.length) await eda.pcb_PrimitiveString.delete(drawn);
  }
  if (full) {
    const parts = await eda.pcb_PrimitiveComponent.getAllPrimitiveId();
    if (parts.length) await eda.pcb_PrimitiveComponent.delete(parts);
    if ((await eda.pcb_PrimitiveComponent.getAllPrimitiveId()).length) throw new Error('旧器件没删干净');
    await filmStep('空的 PCB', canvas(true));
    await importParts();
  }
  await filmShot('imported', canvas(true));

  // 铜层数：新建的 PCB 是两层；四层板要先加出内层 1（15）、内层 2（16）才能往上铺铜。旧图元已经删掉，层数可以改回两层。
  if (ARGS.layers) {
    enter('设置铜层数');
    const ok = await eda.pcb_Layer.setTheNumberOfCopperLayers(ARGS.layers);
    out.copperLayers = { want: ARGS.layers, ok };
    if (!ok && ARGS.layers > 2) throw new Error('铜层数没能设成 ' + ARGS.layers + ' 层');
    await settle();
  }

  const drawBoard = async () => {
    enter('板框');
    const frame = ARGS.board.outline || [0, 0, 'L', ARGS.board.width, 0, ARGS.board.width, ARGS.board.height, 0, ARGS.board.height, 0, 0];
    if (!(await eda.pcb_PrimitivePolyline.create('', 11, eda.pcb_MathPolygon.createPolygon(frame), 10))) throw new Error('板框没画出来');
    // 板内开槽：多层上的实心区域，不带网络。覆铜重建时自己会让开，导出后在板框层或非金属化钻孔文件里。
    for (const [index, source] of (ARGS.board.cutouts || []).entries()) {
      step = '开槽';
      if (!(await eda.pcb_PrimitiveFill.create(12, eda.pcb_MathPolygon.createPolygon(source), '', 0, 0, false))) throw new Error('第 ' + (index + 1) + ' 个开槽没画出来');
      out.created.cutouts++;
    }
    // 安装孔：不镀铜的是和孔一样大、没有网络的通孔焊盘，导出后在非金属化钻孔文件里；镀铜的带焊盘和网络，在金属化钻孔文件里。
    for (const h of ARGS.holes || []) {
      step = '安装孔';
      const size = h.net ? h.pad : h.diameter;
      const made = await eda.pcb_PrimitivePad.create(12, h.number, h.x, h.y, 0, ['ELLIPSE', size, size], h.net || '', ['ROUND', h.diameter], 0, 0, 0, Boolean(h.net), 0);
      if (!made) throw new Error(h.number + ' 没画出来');
      out.created.holes++;
    }
  };
  if (full) { await drawBoard(); await filmStep('画好板框', canvas(true)); }

  enter('摆放器件');
  const byRef = {};
  for (const c of await eda.pcb_PrimitiveComponent.getAll()) byRef[c.getState_Designator()] = c.getState_PrimitiveId();
  const missing = ARGS.components.filter(c => !byRef[c.ref]).map(c => c.ref);
  const extra = Object.keys(byRef).filter(ref => !ARGS.components.some(c => c.ref === ref));
  if (missing.length || extra.length) throw new Error('板上的器件和计划对不上' + (missing.length ? '，缺 ' + missing.join('、') : '') + (extra.length ? '，多 ' + extra.join('、') : ''));
  for (const c of ARGS.components) {
    await eda.pcb_PrimitiveComponent.modify(byRef[c.ref], { layer: c.layer || 1, x: c.x, y: c.y, rotation: c.rotation });
    await filmStep('摆放 ' + c.ref + (c.block ? '：' + c.block : ''), still);
  }
  // 核对：每个焊盘都落在本地算出的位置上、网络也一致，否则后面的走线全是错的。
  const off = [];
  for (const c of ARGS.components) {
    const pads = await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(byRef[c.ref]);
    for (const want of c.pads) {
      const hit = pads.find(pad => String(pad.getState_PadNumber()) === want.number && Math.abs(pad.getState_X() - want.x) <= 0.6 && Math.abs(pad.getState_Y() - want.y) <= 0.6);
      if (!hit) off.push(c.ref + '.' + want.number + ' 不在 (' + want.x + ', ' + want.y + ')');
      else if ((hit.getState_Net() || '') !== want.net) off.push(c.ref + '.' + want.number + ' 的网络是 ' + (hit.getState_Net() || '无') + '，计划里是 ' + (want.net || '无'));
    }
  }
  if (off.length) throw new Error('摆放后焊盘和计划不一致：' + off.slice(0, 5).join('；') + (off.length > 5 ? ' 等 ' + off.length + ' 处' : ''));
  // 位号文字：改成中心对齐（alignMode 5），x、y 就是文字框的中心；笔画宽度固定 6 mil。
  const labelled = ARGS.components.filter(c => c.label);
  if (labelled.length) {
    step = '摆放位号文字';
    const attrs = {};
    for (const a of await eda.pcb_PrimitiveAttribute.getAll()) if (a.getState_Key() === 'Designator') attrs[a.getState_ParentPrimitiveId()] = a.getState_PrimitiveId();
    for (const c of labelled) {
      if (!attrs[byRef[c.ref]]) throw new Error(c.ref + ' 在板上没有位号文字');
      if (c.label.hidden) { await eda.pcb_PrimitiveAttribute.modify(attrs[byRef[c.ref]], { valueVisible: false }); continue; }
      await eda.pcb_PrimitiveAttribute.modify(attrs[byRef[c.ref]], { x: c.label.x, y: c.label.y, rotation: c.label.rotation, fontSize: c.label.size, lineWidth: 6, alignMode: 5, valueVisible: true });
    }
    out.created.labels = labelled.length;
  }
  // 自己加的丝印文字：和位号一样中心对齐、笔画 6 mil。
  for (const t of ARGS.texts || []) {
    step = '丝印文字';
    if (!(await eda.pcb_PrimitiveString.create(3, t.x, t.y, t.text, 'default', t.size, 6, 5, t.rotation, false, 0, false, false))) throw new Error('文字“' + t.text + '”没画出来');
    out.created.texts = (out.created.texts || 0) + 1;
  }
  const known = new Set(await eda.pcb_Net.getAllNetsName());
  const unknown = [...new Set([...ARGS.batches.flatMap(b => [...b.lines, ...b.vias]), ...ARGS.pours, ...(ARGS.holes || []).filter(h => h.net)].map(x => x.net))].filter(net => !known.has(net));
  if (unknown.length) throw new Error('板上没有这些网络：' + unknown.join('、'));

  if (!full) await drawBoard();
  await filmShot('placed', canvas(false));

  enter('走线和过孔');
  for (const [index, batch] of ARGS.batches.entries()) {
    openGroup = (await eda.pcb_Document.beginCommandGroup('wishproof 第 ' + (index + 1) + ' 批')).groupId;
    for (const l of batch.lines) {
      const made = await eda.pcb_PrimitiveLine.create(l.net, l.layer, l.x1, l.y1, l.x2, l.y2, l.width, false);
      if (!made) throw new Error('第 ' + (index + 1) + ' 批：' + l.id + ' 没画出来');
    }
    const vias = [];
    for (const v of batch.vias) {
      const made = await eda.pcb_PrimitiveVia.create(v.net, v.x, v.y, v.hole, v.diameter);
      if (!made) throw new Error('第 ' + (index + 1) + ' 批：' + v.id + ' 没打出来');
      vias.push([made.getState_PrimitiveId(), v]);
    }
    for (const [id, v] of vias) await eda.pcb_PrimitiveVia.modify(id, { net: v.net, x: v.x, y: v.y });
    if (!(await eda.pcb_Document.commitCommandGroup(openGroup))) throw new Error('第 ' + (index + 1) + ' 批提交失败');
    openGroup = null;
    out.created.lines += batch.lines.length;
    out.created.vias += batch.vias.length;
    out.batches.push({ lines: batch.lines.length, vias: batch.vias.length });
    if (index < ARGS.batches.length - 1) await filmStep('布线 ' + (index + 1) + '/' + ARGS.batches.length + '：' + [...new Set([...batch.lines, ...batch.vias].map(x => x.net))].slice(0, 4).join('、'), still);
  }
  await filmShot('routed', canvas(false));

  enter('覆铜');
  // 覆铜边框一律画成外接矩形往里收：重建时编辑器自己沿板边、缺口、开槽让开。
  const pourOne = async (q) => {
    const inset = ARGS.board.inset;
    const shape = [inset, inset, 'L', ARGS.board.width - inset, inset, ARGS.board.width - inset, ARGS.board.height - inset, inset, ARGS.board.height - inset, inset, inset];
    await eda.pcb_PrimitivePour.create(q.net, q.layer, eda.pcb_MathPolygon.createPolygon(shape), 'solid', false, q.net + ({ 1: '_TOP', 2: '_BOT', 15: '_IN1', 16: '_IN2' }[q.layer] || '_L' + q.layer));
    out.created.pours++;
  };
  if (!full) for (const q of ARGS.pours) await pourOne(q);
  // 禁铺区：多层（12）的禁止区域，禁止布线、填充、覆铜、内电层（规则 5、6、7、8），只挖覆铜的不带 5；要赶在重建覆铜之前画，覆铜重建时按它挖开。
  for (const [index, k] of (ARGS.keepouts || []).entries()) {
    step = '禁铺区';
    const [x0, y0, x1, y1] = k.box;
    const made = await eda.pcb_PrimitiveRegion.create(12, eda.pcb_MathPolygon.createPolygon(k.circle ? ['CIRCLE', k.circle.x, k.circle.y, k.circle.r] : [x0, y0, 'L', x1, y0, x1, y1, x0, y1, x0, y0]), k.pourOnly ? [6, 7, 8] : [5, 6, 7, 8], 'wishproof_keepout_' + (index + 1), 4, false);
    if (!made) throw new Error('第 ' + (index + 1) + ' 个禁铺区没画出来');
    out.created.keepouts++;
  }
  // 契约定的禁放区：只禁止元件（规则 2），画在它管的那一面（两面都管的画在多层）。以后手动挪元件压进去，编辑器 DRC 会报。
  for (const [index, k] of (ARGS.zones || []).entries()) {
    step = '禁放区';
    const [x0, y0, x1, y1] = k.box;
    const made = await eda.pcb_PrimitiveRegion.create(k.layer || 12, eda.pcb_MathPolygon.createPolygon(k.circle ? ['CIRCLE', k.circle.x, k.circle.y, k.circle.r] : [x0, y0, 'L', x1, y0, x1, y1, x0, y1, x0, y0]), [2], 'wishproof_zone_' + (index + 1), 4, false);
    if (!made) throw new Error('第 ' + (index + 1) + ' 个禁放区没画出来');
    out.created.zones++;
  }
  if (full) {
    for (const q of ARGS.pours) {
      step = '覆铜 ' + q.net;
      await pourOne(q);
      await eda.pcb_PrimitivePour.rebuildAllCopperRegions();
      await filmStep('覆铜：' + q.net + ' 铺在' + ({ 1: '顶层', 2: '底层', 15: '内层 1', 16: '内层 2' }[q.layer] || '第 ' + q.layer + ' 层'), onLayer(q.layer));
    }
  }
  if (ARGS.pours.length) {
    await eda.pcb_PrimitivePour.rebuildAllCopperRegions();
    await filmShot('poured', canvas(false));
  }

  await filmSettle();
  if (ARGS.save !== false) {
    enter('保存');
    out.saved = await eda.pcb_Document.save();
  }
  enter('DRC');
  const drc = await eda.pcb_Drc.checkDetailed({ includeGroups: true });
  out.drc = { state: drc.state, totalCount: drc.totalCount, failedItems: drc.failedItems, groups: (drc.groups || []).filter(g => g.count), violations: drc.violations.slice(0, 200).map(v => ({ errorType: v.errorType, ruleName: v.ruleName, layerIds: v.layerIds, position: v.position, obj1: v.obj1, obj1Type: v.obj1Type, obj2: v.obj2, obj2Type: v.obj2Type, explanation: v.explanation, minDistance: v.minDistance, clearance: v.clearance })) };
  enter('读回');
  const ratlines = await eda.pcb_Document.getRatlines({ limit: 500 });
  out.ratlines = { total: ratlines.total, items: ratlines.items.slice(0, 50).map(r => ({ net: r.net, start: r.start, end: r.end })) };
  out.components = await attachLibrary(await readComponents());
  out.copper = await readCopper();
  await filmSettle();
  enter('截图');
  try {
    await widenCanvas(600);
    await eda.pcb_Document.zoomToBoardOutline();
    await sleep(1500);
    out.png = await captureImage();
    out.sides = await captureSides(out.png);
  } catch (e) {}
  await restorePanels();
  enter('导出工程文件');
  if (out.saved) Object.assign(out, await projectFile());
  enter('结束');
  if (ARGS.film) { out.film = film; out.filmId = filmStore.id; out.timings['采集'] = filmMs; }
  return fitResult(out);
} catch (e) {
  out.error = step + '：' + String((e && e.message) || e); // 要赶在 enter 之前：它会改 step
  if (openGroup) { try { await __eda.pcb_Document.rollbackCommandGroup(openGroup); out.rolledBack = true; } catch (x) {} }
  await filmShot('stopped', canvas(true));
  enter('结束');
  if (ARGS.film) { out.film = film; out.filmId = filmStore.id; out.timings['采集'] = filmMs; }
  return fitResult(out);
}`

/** 多边形焊盘的轮廓点：只认直线段（数字和 'L'），有圆弧等别的记号时返回 undefined。 */
function polygonPoints(source) {
  const points = []
  const numbers = []
  for (const token of source) {
    if (token === 'L') continue
    if (typeof token !== 'number') return undefined
    numbers.push(token)
  }
  for (let i = 0; i + 1 < numbers.length; i += 2) points.push([numbers[i], numbers[i + 1]])
  if (points.length > 1 && points[0][0] === points.at(-1)[0] && points[0][1] === points.at(-1)[1]) points.pop()
  return points.length >= 3 ? points : undefined
}

const round = value => Math.round(value * 1000) / 1000

/** 位号文字的字高和长度（沿文字方向量，含笔画），本地用它估算换了字高、朝向之后的文字框。读不到时返回 undefined。 */
function labelOf(component) {
  const label = component.label
  if (label === undefined || !label.bbox || !(label.size > 0)) return undefined
  const upright = Math.abs(Math.round(label.rotation / 90)) % 2 === 0
  const length = round(upright ? label.bbox.maxX - label.bbox.minX : label.bbox.maxY - label.bbox.minY)
  return length > 0 ? { text: label.text, size: label.size, length } : undefined
}

/**
 * 库里封装的槽孔：[{x, y, r}（圆）或 {points}（多边形）]，坐标相对器件原点、旋转 0。
 * pads 是板上这个器件的焊盘（同样的坐标），逐个核对和库里的位置一致，对不上就不敢用，返回 {error}。
 */
export function slotsOf(library, pads) {
  if (library === undefined) return { error: '没有读封装源码' }
  if (library.error !== undefined) return { error: library.error }
  const slots = []
  // 一个槽孔的 path 有两种写法：一条轮廓，或几条轮廓的数组。
  for (const path of library.slots.flatMap(item => (Array.isArray(item) && Array.isArray(item[0]) ? item : [item]))) {
    if (Array.isArray(path) && path[0] === 'CIRCLE' && path.slice(1, 4).every(Number.isFinite)) { slots.push({ x: path[1], y: path[2], r: path[3] }); continue }
    const points = contourPoints(path)
    if (points === undefined || points.length < 3) return { error: '有槽孔的形状程序读不懂' }
    slots.push({ points })
  }
  // 库里读到了焊盘却和板上的对不上：板上用的不是库里这个封装（用户换过），库里没有槽孔不等于板上没有。
  if (slots.length === 0 && library.pads.length === 0) return { slots }
  const matched = library.pads.length === pads.length && library.pads.every(([number, x, y]) => pads.some(pad => pad.number === number && Math.abs(pad.x - x) <= 0.6 && Math.abs(pad.y - y) <= 0.6))
  return matched ? { slots } : { error: '库里的封装和板上的焊盘位置对不上' }
}

/**
 * 把编辑器读出的器件换算成封装：坐标相对器件原点、放在顶层、旋转 0。放在底层的先转回来，再上下镜像回来。
 * 返回 {ref: {ref, lcsc, footprint, bbox, pads, slots}}；读不懂形状的焊盘带 problems，槽孔读不到时带 slotsUnknown（原因）。
 */
export function toParts(components) {
  // 编辑器读出的角度会带 -90.00000000000001 这样的尾数。
  const turnOf = degrees => (((Math.round(degrees * 1000) / 1000) % 360) + 360) % 360
  const parts = {}
  for (const component of components) {
    const flipped = component.layer === 2
    const back = (x, y) => { const [bx, by] = rotate(x - component.x, y - component.y, -component.rotation); return [bx, flipped ? 0 - by : by].map(round) }
    const corners = [back(component.bbox.minX, component.bbox.minY), back(component.bbox.maxX, component.bbox.maxY)]
    const problems = []
    const pads = component.pads.map((pad) => {
      // 焊盘坐标读出来只有 0.1 mil 的精度，器件坐标是全精度的，相减后带零点几的尾数：取到 0.1。
      const [x, y] = back(pad.x, pad.y).map(value => Math.round(value * 10) / 10)
      const [shape, a, b] = pad.pad ?? []
      const base = { number: pad.number, net: pad.net, layer: flipLayer(pad.layer, component.layer), x, y, rot: turnOf(flipped ? component.rotation - pad.rotation : pad.rotation - component.rotation), hole: Boolean(pad.hole) }
      if (shape === 'POLYGON') {
        const absolute = Array.isArray(a) ? polygonPoints(a) : undefined
        if (absolute === undefined) { problems.push(`${component.ref}.${pad.number} 的焊盘形状读不懂`); return { ...base, shape: 'RECT', w: 1, h: 1 } }
        const points = absolute.map(([px, py]) => back(px, py))
        const xs = points.map(point => point[0])
        const ys = points.map(point => point[1])
        return { ...base, rot: 0, shape, w: round(Math.max(...xs) - Math.min(...xs)), h: round(Math.max(...ys) - Math.min(...ys)), points }
      }
      if (typeof a !== 'number' || typeof b !== 'number') { problems.push(`${component.ref}.${pad.number} 的焊盘形状读不懂`); return { ...base, shape: 'RECT', w: 1, h: 1 } }
      return { ...base, shape, w: a, h: b }
    })
    const { slots, error } = slotsOf(component.library, pads)
    parts[component.ref] = {
      ref: component.ref,
      lcsc: component.lcsc,
      footprint: component.footprint,
      bbox: [Math.min(corners[0][0], corners[1][0]), Math.min(corners[0][1], corners[1][1]), Math.max(corners[0][0], corners[1][0]), Math.max(corners[0][1], corners[1][1])],
      pads,
      ...(slots !== undefined ? { slots } : { slotsUnknown: error }),
      ...(labelOf(component) ? { label: labelOf(component) } : {}),
      ...(problems.length > 0 ? { problems } : {}),
    }
  }
  return parts
}

/** 板框和开槽是不是 shape 要的样子（省略时应为矩形、没有开槽）。是返回 undefined，不是时返回原因。 */
function outlineProblem(copper, shape, offset) {
  const frames = copper.polylines.filter(polyline => polyline.layer === 11)
  const loose = copper.lines.filter(line => line.layer === 11).length + (copper.outlineArcs ?? 0)
  if (frames.length > 1) return `板框层上有 ${frames.length} 条折线，应当只有一条（板内开槽画在多层上，不画在板框层）`
  if (loose > 0) return `板框层上除了板框折线，还有 ${loose} 段单独的直线或圆弧`
  return shapeProblem(shape, frames[0].source, copper.cutouts ?? [], offset)
}

/**
 * 画板之前板上已有的板框和开槽能不能删掉重画。没有板框、是矩形（一条折线，或几段直线围成）、
 * 或者和 known 里的某个形状一样（程序以前画的，或正是契约要的）返回 undefined；
 * 否则返回原因：那是用户自己画的，不能替用户删。
 */
export function existingOutlineProblem(copper, known = []) {
  const lines = copper.lines.filter(line => line.layer === 11)
  const frame = copper.polylines.find(polyline => polyline.layer === 11)
  if (frame !== undefined) {
    if (known.some(shape => outlineProblem(copper, shape) === undefined)) return undefined
    return outlineProblem(copper)
  }
  if (copper.cutouts?.length > 0) return `板内有 ${copper.cutouts.length} 个开槽，却没有板框`
  if (copper.outlineArcs > 0) return '板框有弧线边'
  if (lines.length === 0) return undefined
  if (lines.length < 4) return `板框层上只有 ${lines.length} 段直线，围不成矩形`
  const problem = notRectangle(lines, { tolerance: 0.5, unit: 'mil' })
  return problem === undefined ? undefined : `板框从 ${problem}`
}

/** 把从编辑器读回的器件和铜整理成 checkBoard 要的板；板框取第 11 层折线的包围盒；和 shape 要的形状（省略时是矩形）不一样时带 outlineProblem，一样时带 region。 */
// 铜层：顶层、底层，四层板另有内层 1、内层 2。
const COPPER = new Set([1, 2, 15, 16])

// texts 是计划里自己加的丝印文字，读回来按内容和位置认，封装自带的、用户加的不管；对不上的记在 textsMissing。
export function toBoard({ components, copper }, { overhang = [], keepouts = [], shape, texts = [] } = {}) {
  const outline = copper.polylines.find(polyline => polyline.layer === 11)
  const half = outline ? (outline.width ?? 0) / 2 : 0
  // 板框不一定画在原点：全部坐标平移到板框左下角。
  const ox = outline ? outline.bbox.minX + half : 0
  const oy = outline ? outline.bbox.minY + half : 0
  const board = {
    origin: [ox, oy],
    width: outline ? round(outline.bbox.maxX - outline.bbox.minX - 2 * half) : undefined,
    height: outline ? round(outline.bbox.maxY - outline.bbox.minY - 2 * half) : undefined,
    comps: [],
    pads: [],
    slots: [],
    slotsUnknown: [],
    tracks: copper.lines.filter(line => COPPER.has(line.layer) && line.net !== '').map(line => ({ ...line, x1: line.x1 - ox, y1: line.y1 - oy, x2: line.x2 - ox, y2: line.y2 - oy, id: `走线 ${line.id}` })),
    vias: copper.vias.map(via => ({ ...via, x: via.x - ox, y: via.y - oy, id: `过孔 ${via.id}` })),
    pours: copper.pours.filter(pour => COPPER.has(pour.layer)).map(pour => ({ net: pour.net, layer: pour.layer })),
    // 禁铺区以计划为准（坐标已经是相对板框左下角的）；编辑器里实际画出的禁止覆铜区域另记在 regions 里，用来对数。
    keepouts,
  }
  const problem = outline ? outlineProblem(copper, shape, [ox, oy]) : undefined
  if (problem !== undefined) board.outlineProblem = problem
  if (shape !== undefined) board.region = regionOf(shape)
  if (copper.holes !== undefined) {
    const own = components.flatMap(component => component.pads)
    const free = copper.holes.filter(hole => !own.some(pad => String(pad.number) === hole.number && Math.abs(pad.x - hole.x) <= 0.2 && Math.abs(pad.y - hole.y) <= 0.2))
    board.holes = free.map(({ shape: copper, ...hole }) => ({ ...hole, x: hole.x - ox, y: hole.y - oy, ...(copper?.[0] === 'ELLIPSE' && Math.abs(copper[1] - copper[2]) < 0.1 ? { pad: copper[1] } : {}) }))
    // 镀铜、挂着网络的也是焊盘：间距、连通和器件的焊盘一起查
    for (const hole of board.holes) if (hole.plated && hole.net && hole.pad) board.pads.push({ id: `${hole.number}.1`, ref: hole.number, number: '1', net: hole.net, layer: 12, x: hole.x, y: hole.y, rot: 0, shape: 'ELLIPSE', w: hole.pad, h: hole.pad, hole: true, mount: true })
  }
  if (Array.isArray(copper.regions)) {
    const place = region => ({ layer: region.layer, box: [region.bbox.minX - ox, region.bbox.minY - oy, region.bbox.maxX - ox, region.bbox.maxY - oy].map(round) })
    board.regions = copper.regions.filter(region => (region.rules || []).includes(7)).map(place)
    board.zones = copper.regions.filter(region => (region.rules || []).includes(2)).map(place) // 禁止元件
  }
  if (Array.isArray(copper.fills)) {
    // 填充的坐标是 10 mil 一个单位（V4.1.126 实测），原点和图元相同。
    const point = ([px, py]) => [px * FILL_UNIT - ox, py * FILL_UNIT - oy]
    board.fills = []
    board.fillProblems = []
    for (const pour of copper.pours) {
      if (!COPPER.has(pour.layer)) continue
      const entry = { layer: pour.layer, net: pour.net, pieces: [], spokes: [] }
      for (const fill of copper.fills) {
        if (fill.pour !== pour.id) continue
        const sources = Array.isArray(fill.source) && Array.isArray(fill.source[0]) ? fill.source : [fill.source]
        const contours = sources.map(contourPoints)
        if (contours.includes(undefined)) { board.fillProblems.push(`第 ${pour.layer} 层覆铜有一块填充的轮廓程序读不懂，孤岛和细颈没法查`); continue }
        if (fill.solid) entry.pieces.push(contours.map(contour => contour.map(point)))
        else {
          for (const contour of contours) {
            for (let i = 0; i + 1 < contour.length; i++) {
              const [x1, y1] = point(contour[i])
              const [x2, y2] = point(contour[i + 1])
              entry.spokes.push({ x1, y1, x2, y2, width: (fill.width ?? 0) * FILL_UNIT })
            }
          }
        }
      }
      board.fills.push(entry)
    }
  }
  if (texts.length > 0) {
    board.texts = []
    board.textsMissing = []
    for (const want of texts) {
      const found = (copper.texts ?? []).find(item => item.layer === 3 && item.text === want.text.trim() && Math.abs(item.x - ox - want.x) < 0.6 && Math.abs(item.y - oy - want.y) < 0.6)
      if (found === undefined) { board.textsMissing.push(want.text.trim()); continue }
      board.texts.push({ text: found.text, layer: 1, x: found.x - ox, y: found.y - oy, rotation: ((Math.round(found.rotation) % 360) + 360) % 360, size: found.size, box: [found.bbox.minX - ox, found.bbox.minY - oy, found.bbox.maxX - ox, found.bbox.maxY - oy].map(round) })
    }
  }
  if (components.some(component => component.label !== undefined)) board.labels = []
  const parts = toParts(components)
  for (const component of components) {
    const part = parts[component.ref]
    if (part.slots !== undefined) board.slots.push(...placeSlots(part, { x: component.x - ox, y: component.y - oy, rotation: component.rotation, layer: component.layer }))
    else board.slotsUnknown.push(component.ref)
    if (board.labels && component.label !== undefined) {
      const label = component.label
      const layer = component.layer === 2 ? 2 : 1
      board.labels.push({
        ref: component.ref,
        layer,
        ...(label.bbox ? { box: [label.bbox.minX - ox, label.bbox.minY - oy, label.bbox.maxX - ox, label.bbox.maxY - oy].map(round) } : {}),
        rotation: ((Math.round(label.rotation) % 360) + 360) % 360,
        size: label.size,
        visible: label.visible !== false && Boolean(label.bbox) && label.layer === layer + 2, // 顶层丝印 3、底层丝印 4
      })
    }
    board.comps.push({
      ref: component.ref,
      x: component.x - ox,
      y: component.y - oy,
      rotation: component.rotation,
      layer: component.layer === 2 ? 2 : 1,
      footprint: component.footprint,
      box: [component.bbox.minX - ox, component.bbox.minY - oy, component.bbox.maxX - ox, component.bbox.maxY - oy].map(round),
      overhang: overhang.includes(component.ref),
    })
    for (const pad of component.pads) {
      const [shape, a, b] = pad.pad ?? []
      const points = shape === 'POLYGON' && Array.isArray(a) ? polygonPoints(a) : undefined
      const moved = points?.map(([px, py]) => [round(px - ox), round(py - oy)])
      board.pads.push({
        id: `${component.ref}.${pad.number}`,
        ref: component.ref,
        number: pad.number,
        net: pad.net,
        layer: pad.layer,
        x: round(pad.x - ox),
        y: round(pad.y - oy),
        rot: pad.rotation,
        shape,
        w: moved ? Math.max(...moved.map(point => point[0])) - Math.min(...moved.map(point => point[0])) : (typeof a === 'number' ? a : 1),
        h: moved ? Math.max(...moved.map(point => point[1])) - Math.min(...moved.map(point => point[1])) : (typeof b === 'number' ? b : 1),
        hole: Boolean(pad.hole),
        ...(moved ? { points: moved, rot: 0 } : {}),
      })
    }
  }
  return board
}

/** 默认的 PCB 编辑器接入。测试时换成假的。 */
/**
 * 交给编辑器脚本的参数：在这一步自己的参数上补工程和绑定的板子。
 * 计划里的 board 是板框，绑定的板子叫 bound：两个用过同一个名字，板框被盖掉，画什么板都失败。
 */
export function scriptArgs(args, project) {
  const own = { projectUuid: project.projectUuid, bound: project.board }
  const taken = Object.keys(own).filter(key => args[key] !== undefined)
  if (taken.length > 0) throw new EdaError(`编辑器脚本的参数重名：${taken.join('、')}`)
  return { ...args, ...own }
}

export function editorPcb({ session, drawTimeoutMs = 900000 } = {}) {
  let used
  const call = async (projectDir, code, args, timeoutMs, options) => {
    const project = await ensureProject(projectDir, options)
    used = project
    const value = await invoke(guarded(code, { op: 60000, slow: 180000 }), scriptArgs(args, project), { session: session ?? project.sessionId, timeoutMs })
    if (value === null || typeof value !== 'object') throw new EdaError('编辑器脚本没有返回结果')
    return { project, ...value }
  }
  return {
    /** 板上已有的板框和开槽不能删时返回原因（见 existingOutlineProblem），known 是程序画过的形状。只读。 */
    async outline(projectDir, known) {
      const { copper } = await call(projectDir, OUTLINE_CODE, {}, 180000)
      return existingOutlineProblem(copper, known)
    },
    /** 从原理图导入变更（不保存），返回各器件的封装：{ref: {lcsc, footprint, bbox, pads}}。 */
    async footprints(projectDir) {
      const { components } = await call(projectDir, FOOTPRINTS_CODE, {}, 180000)
      return toParts(components)
    },
    /** 按计划画板、保存、跑 DRC，返回 {project, saved, drc, ratlines, components, copper, png?} 或带 error。 */
    async draw(projectDir, plan) {
      let drawn
      try {
        drawn = await call(projectDir, DRAW_CODE, plan, plan.film === 'full' ? 3 * drawTimeoutMs : drawTimeoutMs)
      } catch (error) {
        // 整段超时的，脚本可能还在窗口里接着画：关掉窗口
        if (error instanceof EdaError && used !== undefined) throw new EdaError(await recover(used, error.message), error.detail)
        throw error
      }
      // 图在窗口里，直接取：再走一遍 ensureProject 会把共用的窗口切回这个工程
      return collectFilm(drawn, args => invoke(FETCH_CODE, args, { session: session ?? used.sessionId, timeoutMs: 120000 }))
    },
    /** 读回板上现有的器件、铜和飞线：{components, copper, ratlines}。 */
    async read(projectDir) {
      return call(projectDir, READ_CODE, {}, 180000)
    },
    /** 板子现在的样子：{components, copper}。比 read 快，不取库里的封装。 */
    async state(projectDir) {
      return call(projectDir, STATE_CODE, {}, 180000)
    },
    /** 读回整块板并跑编辑器的 DRC：{components, copper, ratlines, drc}。 */
    async inspect(projectDir) {
      return call(projectDir, INSPECT_CODE, {}, 240000)
    },
    /**
     * 做完了把板子让出来：关掉程序的窗口，下次用时重开。在用户自己的窗口里做的不关，返回 'user'。V4.1.148 实测，两条都要靠它：
     * - 同一块 PCB 开在一个窗口里时，别的窗口打不开（弹的是“不支持打开 eprj 工程文件”），用户没法看板、改板、导出；
     * - 只关标签页不够：程序画过、存过的板再打开时用的是窗口里的缓存，看不到用户在别的窗口里存的改动，重画就会盖掉它。
     */
    async release() {
      const project = used
      used = undefined
      if (project?.user) return 'user'
      if (project !== undefined) await dropProgramWindow(project.sessionId).catch(() => false)
      return undefined
    },
    /** 导出制造文件（只读）。want 取 gerber、bom、pickAndPlace；返回 {名字: {name, size, base64} 或 {error}}。 */
    async manufacture(projectDir, want) {
      return call(projectDir, MANUFACTURE_CODE, { want }, 300000)
    },
    /** 补拍素材的脚本（见 board-film.js）。 */
    async shoot(projectDir, code, args) {
      return call(projectDir, code, args, 240000, { own: true })
    },
    /** 关掉刚用的程序窗口，还在里面跑的脚本跟着停；下次用时重开。关掉了返回 true。 */
    async close() {
      return used !== undefined && dropProgramWindow(used.sessionId)
    },
  }
}
