// 器件库里的封装和符号在选型时就能查出来的问题：选定之后才发现，要等到画图或导出制造文件才报错，返工一整轮。
// - 符号上几个引脚用了同一个编号：程序按引脚号画图、对网表，分不清它们，正式画图会失败。
// - 封装丝印的线比板厂下限细：导出 Gerber 后 dfm 过不了，而封装里的丝印在布局布线计划里改不了。
// - 封装里的焊盘离自己的槽孔（定位孔这类不带铜的挖空）太近：摆到板上编辑器 DRC 就报，挪器件、改走线都没用。
// 读数据的脚本在编辑器里跑；判断是纯计算。
import { PCB_RULES, silkFloorMm } from './pcb-check.js'
import { contourPoints } from './pcb-pour.js'

const MM_PER_MIL = 0.0254
const TOL = 0.002 // 毫米，和制造文件核对用的容差一致
const round = value => Math.round(value * 1000) / 1000

// 按 C 编号读符号的引脚号和封装丝印层上画线图元的线宽（mil）。
// 封装源码一行一个图元：{"type":"POLY",...}||{...layerId, width...}|。丝印层是 3（顶）和 4（底）。
// FILL 是实心区域，它的 width 是轮廓线，不算细线；文字和属性不在这里查。
// 另读焊盘（PAD）和多层（layerId 12）上的实心区域：后者是槽孔，编辑器 DRC 里叫 Slot Region。
export const FOOTPRINT_CODE = `function readFootprint(source) {
  if (typeof source !== 'string') throw new Error('读不到封装源码');
  const item = { silk: [] };
  for (const line of source.split('\\n')) {
    const cut = line.indexOf('||');
    if (cut < 0) continue;
    let head, body;
    try { head = JSON.parse(line.slice(0, cut)); body = JSON.parse(line.slice(cut + 2).replace(/\\|\\s*$/, '')); } catch (e) { continue; }
    if (head.type === 'PAD') { (item.pads = item.pads || []).push({ num: String(body.num), x: body.centerX, y: body.centerY, angle: body.padAngle || 0, shape: body.defaultPad }); continue; }
    if (head.type === 'FILL' && body.layerId === 12 && Array.isArray(body.path)) { (item.slots = item.slots || []).push(body.path); continue; }
    if (!['POLY', 'LINE', 'ARC'].includes(head.type)) continue;
    if ((body.layerId !== 3 && body.layerId !== 4) || typeof body.width !== 'number') continue;
    item.silk.push(body.width);
  }
  return item;
}
`

export const PACKAGES_CODE = `${FOOTPRINT_CODE}const out = {};
const devs = [].concat((await eda.lib_Device.getByLcscIds(ARGS.ids)) || []);
for (const d of devs) {
  const lcsc = (d.otherProperty && d.otherProperty['Supplier Part']) || d.supplierId;
  const item = out[lcsc] = {};
  try {
    const g = await eda.lib_Symbol.getGeometry(d.symbol.uuid, d.symbol.libraryUuid);
    item.pins = g.pins.map(p => String(p.pinNumber));
  } catch (e) { item.pinsError = String((e && e.message) || e); }
  try {
    Object.assign(item, readFootprint(await eda.lib_Footprint.getDocumentSource(d.footprint.uuid, d.footprint.libraryUuid)));
  } catch (e) { item.silkError = String((e && e.message) || e); }
}
return out;`

// ---------- 焊盘到槽孔的距离 ----------

const pointToSegment = ([px, py], [ax, ay], [bx, by]) => {
  const dx = bx - ax
  const dy = by - ay
  const length = dx * dx + dy * dy
  const t = length === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length))
  return Math.hypot(px - ax - t * dx, py - ay - t * dy)
}

function inside([px, py], polygon) {
  let hit = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i]
    const [xj, yj] = polygon[j]
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) hit = !hit
  }
  return hit
}

const crosses = (a, b, c, d) => {
  const side = (p, q, r) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]))
  return side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0
}

/** 点到多边形的距离，点在里面时是 0。 */
function pointToPolygon(point, polygon) {
  if (inside(point, polygon)) return 0
  let least = Infinity
  for (let i = 0; i < polygon.length; i++) least = Math.min(least, pointToSegment(point, polygon[i], polygon[(i + 1) % polygon.length]))
  return least
}

/** 两个多边形之间的距离，相交或一个在另一个里面时是 0。 */
function polygonGap(a, b) {
  if (inside(a[0], b) || inside(b[0], a)) return 0
  let least = Infinity
  for (let i = 0; i < a.length; i++) {
    const a1 = a[i]
    const a2 = a[(i + 1) % a.length]
    for (let j = 0; j < b.length; j++) {
      const b1 = b[j]
      const b2 = b[(j + 1) % b.length]
      if (crosses(a1, a2, b1, b2)) return 0
      least = Math.min(least, pointToSegment(a1, b1, b2), pointToSegment(b1, a1, a2))
    }
  }
  return least
}

/**
 * 封装里一个焊盘的铜的外形（多边形，封装自己的坐标，mil）。认不出的形状返回 undefined，不查。
 * 矩形和长圆按外接矩形算：长圆的圆角比矩形小，这样算出来的间距只会偏小不会偏大；偏小到不够时照样退回，
 * 所以长圆焊盘贴着槽孔的封装可能被多退回，换一个型号即可。
 */
function padOutline(pad) {
  const shape = pad?.shape
  if (shape === null || typeof shape !== 'object') return undefined
  if (shape.padType === 'POLYGON') {
    const points = contourPoints(shape.path)
    return points !== undefined && points.length >= 3 ? points : undefined
  }
  if (!['RECT', 'OVAL', 'ELLIPSE'].includes(shape.padType)) return undefined
  if (![pad.x, pad.y, shape.width, shape.height].every(Number.isFinite) || shape.width <= 0 || shape.height <= 0) return undefined
  const turn = ((pad.angle ?? 0) * Math.PI) / 180
  const cos = Math.cos(turn)
  const sin = Math.sin(turn)
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => {
    const x = (sx * shape.width) / 2
    const y = (sy * shape.height) / 2
    return [pad.x + x * cos - y * sin, pad.y + x * sin + y * cos]
  })
}

/** 封装里每个焊盘到每个槽孔的最小间距：[{pad, gap}]，只列间距最小的那个槽孔。读不懂的槽孔和焊盘不算。 */
export function slotGaps(pkg) {
  const gaps = []
  for (const pad of pkg.pads ?? []) {
    const outline = padOutline(pad)
    if (outline === undefined) continue
    let least = Infinity
    // 一个槽孔的 path 有两种写法：一条轮廓（["CIRCLE", x, y, r] 或 [x, y, "L", ...]），或几条轮廓的数组。
    const contours = (pkg.slots ?? []).flatMap(path => (Array.isArray(path) && Array.isArray(path[0]) ? path : [path]))
    for (const slot of contours) {
      if (Array.isArray(slot) && slot[0] === 'CIRCLE' && slot.slice(1, 4).every(Number.isFinite)) {
        least = Math.min(least, Math.max(0, pointToPolygon([slot[1], slot[2]], outline) - slot[3]))
        continue
      }
      const contour = contourPoints(slot)
      if (contour !== undefined && contour.length >= 3) least = Math.min(least, polygonGap(outline, contour))
    }
    if (least !== Infinity) gaps.push({ pad: pad.num, gap: least })
  }
  return gaps
}

/**
 * 封装本身的问题：画完板才报、那时又改不了的两样。返回 [{what, then}]：什么问题，不管它会怎样。
 * pkg 同 packageProblems。
 */
export function footprintFaults(pkg, { rules = PCB_RULES } = {}) {
  const faults = []
  if (Array.isArray(pkg?.silk)) {
    const floor = silkFloorMm(rules)
    const thin = new Map()
    for (const width of pkg.silk) {
      const mm = width * MM_PER_MIL
      if (mm < floor - TOL) thin.set(round(mm), (thin.get(round(mm)) ?? 0) + 1)
    }
    if (thin.size > 0) {
      const listed = [...thin].sort((a, b) => a[0] - b[0]).map(([mm, times]) => `${times} 段 ${mm} mm`).join('、')
      faults.push({ kind: 'silk', thinnest: Math.min(...thin.keys()), listed, what: `封装丝印太细（${listed}，下限 ${round(floor)} mm）`, then: '导出制造文件后 dfm 过不了，封装里的丝印在布局布线时改不了' })
    }
  }
  if (Array.isArray(pkg?.pads) && Array.isArray(pkg?.slots)) {
    const near = slotGaps(pkg).filter(item => item.gap < rules.clearance - 0.01).sort((a, b) => a.gap - b.gap)
    if (near.length > 0) {
      const listed = near.slice(0, 4).map(item => `焊盘 ${item.pad} 离槽孔 ${Math.round(item.gap * 100) / 100} mil`).join('、')
      faults.push({ kind: 'slot', what: `封装自己的焊盘离槽孔太近（${listed}${near.length > 4 ? ` 等 ${near.length} 处` : ''}，要 ${rules.clearance} mil）`, then: '摆到板上编辑器 DRC 会报焊盘和槽孔（Slot Region）间距不足，挪器件、改走线都解决不了' })
    }
  }
  return faults
}

/**
 * 一个器件的封装和符号有没有选型时就该拦下的问题。
 * pkg：{pins?: string[], silk?: number[], pads?: object[], slots?: array[]}（PACKAGES_CODE 的一项）；读不到的那一样不查。
 * 返回问题的文字，没有问题时是空数组。
 */
export function packageProblems(pkg, { rules = PCB_RULES } = {}) {
  const problems = []
  if (pkg === undefined || pkg === null) return problems
  if (Array.isArray(pkg.pins)) {
    const count = new Map()
    for (const number of pkg.pins) count.set(number, (count.get(number) ?? 0) + 1)
    const repeated = [...count].filter(([, times]) => times > 1)
    if (repeated.length > 0) {
      problems.push(`库里的符号有引脚共用编号（${repeated.map(([number, times]) => `${times} 个引脚都叫 ${number}`).join('，')}）：程序按引脚号画图和对网表，分不清它们，正式画图会失败。换一个每个引脚各有编号的型号`)
    }
  }
  const advice = { 封装丝印太细: '换一个封装丝印合格的型号（同一种封装，不同厂家的器件在库里用的封装图可能不一样，逐个用 run 核对）', 封装自己的焊盘离槽孔太近: '换一个封装合格的型号（同一种器件，不同厂家在库里用的封装图可能不一样，逐个用 run 核对）' }
  for (const { what, then } of footprintFaults(pkg, { rules })) problems.push(`库里的${what}：${then}。${advice[what.slice(0, what.indexOf('（'))]}`)
  return problems
}

/**
 * 用器件库把一批 C 编号的封装和符号查一遍。library 没有 packages 方法时（测试里的假库）不查。
 * 返回 Map：C 编号 → 问题数组（没问题的不在里面）。
 */
export async function checkPackages(library, ids, options) {
  const found = new Map()
  if (typeof library?.packages !== 'function' || ids.length === 0) return found
  const packages = await library.packages([...new Set(ids)])
  for (const [lcsc, pkg] of Object.entries(packages ?? {})) {
    const problems = packageProblems(pkg, options)
    if (problems.length > 0) found.set(lcsc, problems)
  }
  return found
}
