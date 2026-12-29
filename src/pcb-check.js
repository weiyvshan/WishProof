// PCB 的本地检查：器件干涉、走线几何、间距、连通。纯计算，不碰编辑器。
// 做法来自 nxtos-hardware 的 lceda-pcb-design 技能：路径由 Agent 规划，程序在写入编辑器之前逐条预检，
// 写入之后再按读回的图元查一遍。编辑器 DRC 不报断头线、锐角和直角拐弯，这几项只能靠这里。
// 间距这里按一张固定的表粗查（数值不小于编辑器默认规则），最终以编辑器 DRC 为准。
//
// 单位 mil，Y 轴向上，旋转逆时针为正（与编辑器一致，V4.1.126 实测）。铜层：1（顶层）、2（底层），
// 四层板另有 15（内层 1）、16（内层 2）；通孔焊盘的层是 12（每层都有铜）。
// 器件的 layer 是它放在哪一面：1 顶层（省略时）、2 底层。坐标一律按从顶面看；放在底层的封装先上下镜像（y 取反）
// 再旋转（V4.1.140 实测）。位号也一样用 0、90：底层的字由编辑器镜像，从背面看就是正的。
import { isLightBranch } from './pcb-branch.js'
import { checkDecaps } from './pcb-decap.js'
import { LAYER_FACE, SIDE_LAYER } from './sides.js'

export const PCB_RULES = {
  clearance: 6,       // 不同网络的铜之间（编辑器默认：线-线 4，其余 6）
  edge: 12,           // 铜到板边（编辑器默认 11.8）
  slot: 12,           // 走线、过孔、别的器件的焊盘到槽孔（编辑器和铜到板边同一档，11.8；同一封装里的焊盘是 6，选器件时查）
  minWidth: 6,        // 最细走线
  powerWidth: 15,     // 电源网络走线的下限，另按电流用 IPC-2221 核对
  neck: 80,           // 焊盘比电源线窄时，离焊盘中心这么远以内可以收窄到焊盘那么宽
  viaHole: 12,        // 过孔最小孔径
  viaRing: 6,         // 过孔最小环宽（单边），0.15 mm：嘉立创博客给的设计目标，工艺下限更小
  decap: 200,         // 芯片电源脚到同网络去耦电容焊盘的最大距离（中心到中心），约 5 mm
  decapPath: 200,     // 去耦电容放另一面时，引脚经过孔到电容焊盘的长度，板厚不算（自己定的，依据见 pcb-decap.js）
  decapGround: 100,   // 去耦电容放另一面时，电容和芯片的地脚到接地过孔的最大距离（经验值）
  pourNeck: 6,        // 覆铜上连着两大块铜的铜条最窄宽度，和最细走线一样（按 1 mil 的格子量，是约数）
  pourIsland: 2500,   // 小于这个面积（平方 mil）的覆铜碎片不算数，编辑器自己会去掉
  body: 4,            // 相邻器件外框（含丝印）之间，对角按直线距离（编辑器默认 3.937，即 0.1 mm，V4.1.140 实测；V4.1.128 是 0）
  labelSize: 40,      // 丝印文字最小字号，印出来约 0.72 mm，见 printedHeight；不到 labelFull 的照实告诉用户
  labelFull: 60,      // 缺省字号，印出来约 1 mm：嘉立创工艺页写的字符高度下限是 1 mm
  silkWidth: 6,       // 丝印最细线宽，约 0.15 mm（制造文件里核对；下单前以板厂工艺为准）
  labelGap: 4,        // 位号丝印到焊盘、板边的最小距离
  labelFar: 40,       // 位号丝印到自己器件外框的最大距离，约 1 mm
  labelRow: 80,       // 中心对齐的两脚贴片器件，外框相距不超过这么多算同一排，约 2 mm
  batch: 25,          // 每批写入编辑器的线段和过孔数上限
}
export const VIA_DEFAULT = { hole: 12, diameter: 24 }

/** 丝印线宽的下限（毫米）。0.15 mm 和 6 mil（0.1524 mm）在板厂的说明里是同一档，按 0.15 比。 */
export function silkFloorMm(rules = PCB_RULES) {
  const least = rules.silkWidth * 0.0254
  return Math.min(least, Math.floor(least * 100) / 100)
}

/** 摆放定下来就能查的问题（器件、焊盘离板边、去耦电容的距离、位号丝印）；摆放这一步只核对这些。 */
export const PLACEMENT_KINDS = new Set([
  'off_board', 'body_overlap', 'body_gap', 'pad_edge', 'outline_on_pad', 'slot_pad', 'decap_far', 'decap_loop',
  'label_missing', 'label_no_room', 'label_direction', 'label_size', 'label_off_board', 'label_on_pad', 'label_on_body', 'label_far', 'label_overlap', 'label_row_side', 'label_row_align',
  'text_direction', 'text_size', 'text_wrong_pin', 'text_off_board', 'text_on_pad', 'text_on_body', 'text_overlap', 'text_on_hole',
  'hole_body', 'label_on_hole', 'port_facing', 'port_position', 'port_side', 'decap_side', 'side_not_allowed', 'side_zone', 'connector_back',
])

const TOL = 0.15 // 编辑器读出的焊盘坐标只精确到 0.1 mil，判断“接到中心”留这点容差
/** 认一条问题用的名字：去掉走线、过孔的编号（计划里和读回来的编号不一样），留下规则、网络和坐标。 */
export const issueKey = ({ kind, message }) => `${kind}|${message.replace(/(?:tracks|vias)\[\d+\](?: 第 \d+ 段)?|(?:走线|过孔) [^\s（]+(?=（)/gu, '')}`

/** 线段是不是 0°、45°、90° 方向。端点接焊盘的坐标是读出来的，差 0.1 mil 看不出斜，也不影响制造。 */
const straight = (dx, dy) => Math.min(Math.abs(dx), Math.abs(dy), Math.abs(Math.abs(dx) - Math.abs(dy))) <= TOL
/** 线段的方向（度）。算作正的，归到最近的 45° 整数倍：短线段差 0.1 mil 就偏好几度，直接比夹角会认错拐角。 */
const heading = (dx, dy) => { const angle = (Math.atan2(dy, dx) * 180) / Math.PI; return straight(dx, dy) ? Math.round(angle / 45) * 45 : angle }
const round = value => Math.round(value * 1000) / 1000

// ---------- 几何 ----------

export function rotate(x, y, degrees) {
  const turns = ((Math.round(degrees / 90) % 4) + 4) % 4
  if (Math.abs(degrees - Math.round(degrees / 90) * 90) < 1e-9) {
    if (turns === 0) return [x, y]
    if (turns === 1) return [0 - y, x]
    if (turns === 2) return [0 - x, 0 - y]
    return [y, 0 - x]
  }
  const r = (degrees * Math.PI) / 180
  return [x * Math.cos(r) - y * Math.sin(r), x * Math.sin(r) + y * Math.cos(r)]
}

function pointSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax
  const dy = by - ay
  const length = dx * dx + dy * dy
  const t = length === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length))
  return Math.hypot(px - ax - t * dx, py - ay - t * dy)
}

function cross(ax, ay, bx, by, cx, cy) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
}

function intersects(a, b, c, d) {
  const d1 = cross(c[0], c[1], d[0], d[1], a[0], a[1])
  const d2 = cross(c[0], c[1], d[0], d[1], b[0], b[1])
  const d3 = cross(a[0], a[1], b[0], b[1], c[0], c[1])
  const d4 = cross(a[0], a[1], b[0], b[1], d[0], d[1])
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
}

export function segmentSegment(a, b, c, d) {
  if (intersects(a, b, c, d)) return 0
  return Math.min(
    pointSegment(a[0], a[1], c[0], c[1], d[0], d[1]),
    pointSegment(b[0], b[1], c[0], c[1], d[0], d[1]),
    pointSegment(c[0], c[1], a[0], a[1], b[0], b[1]),
    pointSegment(d[0], d[1], a[0], a[1], b[0], b[1]),
  )
}

export function inPolygon(x, y, polygon) {
  let inside = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i]
    const [xj, yj] = polygon[j]
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

function segmentPolygon(a, b, polygon) {
  if (inPolygon(a[0], a[1], polygon) || inPolygon(b[0], b[1], polygon)) return 0
  let best = Infinity
  for (let i = 0; i < polygon.length; i++) best = Math.min(best, segmentSegment(a, b, polygon[i], polygon[(i + 1) % polygon.length]))
  return best
}

// ---------- 异形板框 ----------
// board.region：{outer: 折线, cutouts: [{id, points}]}，只在板框不是矩形或有开槽时才有；没有时按宽高的矩形算。

/** 线段到一圈折线的距离；相交为 0。 */
function toContour(a, b, contour) {
  let best = Infinity
  for (let i = 0; i < contour.length; i++) best = Math.min(best, segmentSegment(a, b, contour[i], contour[(i + 1) % contour.length]))
  return best
}

/** 线段离板边多远；有一头在板外时为 -1，穿过板边时为 0。 */
export function insideGap(outer, a, b) {
  if (!inPolygon(a[0], a[1], outer) || !inPolygon(b[0], b[1], outer)) return -1
  return toContour(a, b, outer)
}

/** 矩形离板边多远；有一部分在板外时不大于 0。edges：只有这几段轮廓在附近时给出，不用和整圈比。 */
export function boxInsideGap(outer, [x0, y0, x1, y1], edges) {
  const corners = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
  if (edges !== undefined) {
    let gap = Infinity
    for (const [a, b] of edges) for (let i = 0; i < 4; i++) gap = Math.min(gap, segmentSegment(corners[i], corners[(i + 1) % 4], a, b))
    return gap > 0 && !inPolygon(x0, y0, outer) ? -1 : gap // 一段都没碰到时，四个角同在里面或同在外面
  }
  return Math.min(...corners.map((corner, i) => insideGap(outer, corner, corners[(i + 1) % 4])))
}

/** 焊盘铜皮离板边多远。 */
function padInsideGap(outer, pad) {
  if (isRound(pad) && !pad.points) {
    const core = padCore(pad)
    return insideGap(outer, core.a, core.b) - core.r
  }
  const polygon = padPolygon(pad)
  return Math.min(...polygon.map((point, i) => insideGap(outer, point, polygon[(i + 1) % polygon.length])))
}

// ---------- 焊盘 ----------

const isRound = pad => pad.shape === 'OVAL' || pad.shape === 'ELLIPSE'

/** 焊盘铜皮的轮廓（圆、长圆焊盘用外接矩形，只在算包围盒时用）。 */
export function padPolygon(pad) {
  if (pad.points) return pad.points
  const hw = pad.w / 2
  const hh = pad.h / 2
  return [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([x, y]) => {
    const [rx, ry] = rotate(x, y, pad.rot)
    return [pad.x + rx, pad.y + ry]
  })
}

// 圆、长圆焊盘：中心线段和半径。
function padCore(pad) {
  const r = Math.min(pad.w, pad.h) / 2
  const half = (Math.max(pad.w, pad.h) - Math.min(pad.w, pad.h)) / 2
  const [ux, uy] = rotate(1, 0, pad.w >= pad.h ? pad.rot : pad.rot + 90)
  return { a: [pad.x - ux * half, pad.y - uy * half], b: [pad.x + ux * half, pad.y + uy * half], r }
}

/** 线段到焊盘铜皮边缘的距离，相交或在里面为 0 或负数。 */
export function padToSegment(pad, a, b) {
  if (isRound(pad) && !pad.points) {
    const core = padCore(pad)
    return segmentSegment(a, b, core.a, core.b) - core.r
  }
  return segmentPolygon(a, b, padPolygon(pad))
}

const padToPoint = (pad, x, y) => padToSegment(pad, [x, y], [x, y])
export const layerOf = item => item.layer ?? 1 // 器件、位号在哪一面
const padOnLayer = (pad, layer) => pad.layer === 12 || pad.layer === layer
const padAspect = pad => Math.max(pad.w, pad.h) / Math.max(1e-9, Math.min(pad.w, pad.h))
// 长轴方向角（度）。
const padLongAxis = pad => (pad.w >= pad.h ? pad.rot : pad.rot + 90)

export function padBox(pad) {
  const polygon = padPolygon(pad)
  const xs = polygon.map(point => point[0])
  const ys = polygon.map(point => point[1])
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

// ---------- 摆放 ----------

/**
 * 把器件按 (x, y, rotation, layer) 放到板上，返回外框和各焊盘的绝对位置。layer 2 是放在底层：先上下镜像再旋转。
 * part：{ref, bbox:[minX,minY,maxX,maxY], pads:[{number, net, layer, x, y, rot, shape, w, h, points?, hole}]}，
 * 都是相对器件原点、放在顶层、旋转 0 时的数值。
 */
export function placePart(part, { x, y, rotation = 0, layer = 1 }) {
  const turn = turner(rotation, layer)
  const corners = [[part.bbox[0], part.bbox[1]], [part.bbox[2], part.bbox[3]]].map(([cx, cy]) => turn(cx, cy))
  const box = [
    round(x + Math.min(corners[0][0], corners[1][0])), round(y + Math.min(corners[0][1], corners[1][1])),
    round(x + Math.max(corners[0][0], corners[1][0])), round(y + Math.max(corners[0][1], corners[1][1])),
  ]
  const pads = part.pads.map((pad) => {
    const [px, py] = turn(pad.x, pad.y)
    return {
      id: `${part.ref}.${pad.number}`,
      ref: part.ref,
      number: pad.number,
      net: pad.net ?? '',
      layer: flipLayer(pad.layer, layer),
      x: round(x + px),
      y: round(y + py),
      rot: ((rotation + (layer === 2 ? 0 - (pad.rot ?? 0) : pad.rot ?? 0)) % 360 + 360) % 360,
      shape: pad.shape,
      w: pad.w,
      h: pad.h,
      hole: Boolean(pad.hole),
      ...(pad.points ? { points: pad.points.map(([qx, qy]) => { const [rx, ry] = turn(qx, qy); return [round(x + rx), round(y + ry)] }) } : {}),
    }
  })
  return { ref: part.ref, box, pads }
}

/** 封装坐标 → 板上的方向：放在底层时先上下镜像，再旋转。 */
const turner = (rotation, layer) => (px, py) => rotate(px, layer === 2 ? 0 - py : py, rotation)
/** 焊盘所在的层跟着器件换面；通孔焊盘（12）不变。 */
export const flipLayer = (padLayer, layer) => (layer === 2 && (padLayer === 1 || padLayer === 2) ? 3 - padLayer : padLayer)

/** 器件封装里的槽孔换算到板上：圆是 {x, y, r}，其余是 {points}；id 用来在问题里指认。 */
export function placeSlots(part, { x, y, rotation = 0, layer = 1 }) {
  const turn = turner(rotation, layer)
  return (part.slots ?? []).map((slot, index) => {
    const move = (px, py) => { const [rx, ry] = turn(px, py); return [round(x + rx), round(y + ry)] }
    const base = { ref: part.ref, id: `${part.ref} 的槽孔 ${index + 1}` }
    if (slot.points) return { ...base, points: slot.points.map(([px, py]) => move(px, py)) }
    const [cx, cy] = move(slot.x, slot.y)
    return { ...base, x: cx, y: cy, r: slot.r }
  })
}

/** 线段到槽孔边缘的距离；穿过槽孔或在里面时不大于 0。 */
export const slotToSegment = (slot, a, b) => (slot.points ? segmentPolygon(a, b, slot.points) : pointSegment(slot.x, slot.y, a[0], a[1], b[0], b[1]) - slot.r)

/** 焊盘铜皮到槽孔边缘的距离。 */
function slotToPad(slot, pad) {
  if (!slot.points) return padToSegment(pad, [slot.x, slot.y], [slot.x, slot.y]) - slot.r
  let best = Infinity
  for (let i = 0; i < slot.points.length; i++) best = Math.min(best, padToSegment(pad, slot.points[i], slot.points[(i + 1) % slot.points.length]))
  return slotToSegment(slot, [pad.x, pad.y], [pad.x, pad.y]) <= 0 ? 0 : best
}

/** 给 Agent 看的槽孔位置。 */
export const slotText = (slot) => {
  if (!slot.points) return `圆心 (${round(slot.x)}, ${round(slot.y)})、半径 ${round(slot.r)}`
  const xs = slot.points.map(point => point[0])
  const ys = slot.points.map(point => point[1])
  return `x ${round(Math.min(...xs))}～${round(Math.max(...xs))}、y ${round(Math.min(...ys))}～${round(Math.max(...ys))}`
}

/** IPC-2221 外层走线：温升 10 ℃、1 oz 铜，承载 amps 安培需要的线宽（mil）。 */
export function widthForCurrent(amps) {
  const area = (amps / (0.048 * 10 ** 0.44)) ** (1 / 0.725)
  return area / 1.378
}

// ---------- 位号丝印 ----------

export const LABEL_DEFAULT = { size: PCB_RULES.labelFull, stroke: 8 }
/** 字号换成印出来的大写字母高度（毫米），笔画 6 mil。V4.1.140 从 Gerber 里量的：字号 40 高 0.72 mm，45 高 0.79 mm，60 高 1.0 mm。 */
export const printedHeight = size => (size * 0.557 + 6) * 0.0254

/**
 * 位号文字换一个字高之后的长度。measured：{size, length}，在编辑器里量到的字高和长度（含笔画）。
 * 长度 = 字形宽 × 字高 + 一个和笔画有关的常数（V4.1.126 实测：R1 字高 45 时长 41，字高 32 时长 31.4）。
 */
export function labelLength(measured, size) {
  return round(((measured.length - LABEL_DEFAULT.stroke) * size) / measured.size + LABEL_DEFAULT.stroke)
}

// 自己加的丝印文字画之前量不到长度，按每个字的宽估：编辑器默认字体里字母数字约 0.5～0.6 倍字高，下划线和 W、M 更宽（V4.1.148 量过 18 个引脚名）；汉字按一个多字高。
// 画完读回真实的文字框再查一遍。
const textLength = (text, size) => round([...text].reduce((sum, char) => sum + (char.codePointAt(0) >= 0x2000 ? 1.1 : char === '_' ? 0.9 : /[WM]/u.test(char) ? 0.8 : 0.6), 0) * size + LABEL_DEFAULT.stroke)

// 两个矩形 [minX, minY, maxX, maxY] 之间的距离；重叠时为负数（重叠的深度）。
export function boxGap(a, b) {
  const dx = Math.max(a[0] - b[2], b[0] - a[2])
  const dy = Math.max(a[1] - b[3], b[1] - a[3])
  if (dx <= 0 && dy <= 0) return Math.max(dx, dy)
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0))
}

/**
 * 一处丝印文字（位号或自己加的）和板上固定的东西冲不冲突：焊盘、过孔的孔、器件外框、板边、开槽。
 * 画之前核对、读回来核对、程序自己找位置都用这一个。
 * 返回 [{kind, by, message}]：kind 不带 label_/text_ 前缀，by 是挡住它的东西，message 接在“某某丝印 [框] ”后面。
 * boxes：各焊盘的外接框，和 board.pads 一一对应。quick：有一处冲突就返回，算得慢的板框放在最后。
 */
export function silkFaults(label, board, { rules = PCB_RULES, boxes = board.pads.map(padBox), quick = false } = {}) {
  const faults = []
  const { region } = board
  const [x0, y0, x1, y1] = label.box
  const layer = layerOf(label)
  const { labelGap } = rules
  const pad = board.pads.find((item, index) => padOnLayer(item, layer) && boxGap(label.box, boxes[index]) < labelGap - TOL)
  if (pad) faults.push({ kind: 'on_pad', by: `焊盘 ${pad.id}`, message: `压到焊盘 ${pad.id}（至少离开 ${labelGap} mil）：丝印印不到焊盘上，字会缺` })
  const via = board.vias.find(({ x, y, hole }) => boxGap(label.box, [x - hole / 2, y - hole / 2, x + hole / 2, y + hole / 2]) < -TOL)
  if (via) faults.push({ kind: 'on_via', by: `${at(via.x, via.y)} 的过孔`, message: `压到 ${at(via.x, via.y)} 的过孔的孔，字会缺` })
  for (const comp of board.comps) {
    if (layerOf(comp) !== layer || boxGap(label.box, comp.box) >= -TOL) continue
    faults.push({ kind: 'on_body', by: `${comp.ref} 的外框`, message: comp.ref === label.ref ? '压在自己器件的外框里，贴上器件就看不到了，挪到外框旁边' : `压到 ${comp.ref} 的外框，贴上器件就被盖住` })
  }
  if (quick && faults.length > 0) return faults
  if (region?.outer ? boxInsideGap(region.outer, label.box, region.edges) < labelGap - TOL : x0 < labelGap - TOL || y0 < labelGap - TOL || x1 > board.width - labelGap + TOL || y1 > board.height - labelGap + TOL) faults.push({ kind: 'off_board', by: '板边', message: `离板边不到 ${labelGap} mil 或伸出板外` })
  const onCutout = region?.cutouts.find(cutout => cutout.points.some(([px, py]) => px > x0 && px < x1 && py > y0 && py < y1) || [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].some((corner, i, all) => segmentPolygon(corner, all[(i + 1) % 4], cutout.points) <= 0))
  if (onCutout) faults.push({ kind: 'off_board', by: onCutout.id, message: `压到${onCutout.id}，字会缺` })
  return faults
}

/**
 * 位号离自己的器件太远，或者离别的器件更近。压在自己器件上的不算这一项。返回和 silkFaults 一样的一条，没问题时没有。
 * spare：多留的余量，程序找位置时用：文字框的实际大小和估算的会差一点。
 */
export function labelFar(label, board, { rules = PCB_RULES, spare = 0 } = {}) {
  const own = board.comps.find(comp => comp.ref === label.ref)
  const gap = own === undefined ? -Infinity : boxGap(label.box, own.box)
  if (gap > rules.labelFar + TOL - spare) return { kind: 'far', by: '距离上限', message: `离 ${label.ref} 的外框 ${round(gap)} mil，超过 ${rules.labelFar} mil，看不出是谁的位号` }
  if (gap < -TOL) return undefined
  const nearer = board.comps.find(comp => comp.ref !== label.ref && layerOf(comp) === layerOf(label) && boxGap(label.box, comp.box) + 1 - spare < gap)
  return nearer && { kind: 'far', by: `${nearer.ref}（离它更近）`, message: `离 ${nearer.ref} 比离 ${label.ref} 还近，会被看成 ${nearer.ref} 的位号` }
}

/** 位号在自己器件的哪一侧：above、below、left、right；压在器件上时没有。 */
export function labelSide(label, comp) {
  const dx = Math.max(comp.box[0] - label.box[2], label.box[0] - comp.box[2])
  const dy = Math.max(comp.box[1] - label.box[3], label.box[1] - comp.box[3])
  if (dx < -TOL && dy < -TOL) return undefined
  if (dy >= dx) return label.box[1] >= comp.box[3] - TOL ? 'above' : 'below'
  return label.box[0] >= comp.box[2] - TOL ? 'right' : 'left'
}

/** 沿排的方向看过去，位号在不在一条线上：横排比文字框的下边或中心，竖排比左边、中心或右边。 */
export function labelsAligned(direction, labels) {
  const lines = direction === 'h'
    ? [label => label.box[1], label => (label.box[1] + label.box[3]) / 2]
    : [label => label.box[0], label => (label.box[0] + label.box[2]) / 2, label => label.box[2]]
  return lines.some((line) => {
    const values = labels.map(line)
    return Math.max(...values) - Math.min(...values) <= 1
  })
}

/** 位号的文字框：中心 (x, y)、朝向、字号，measured 见 labelLength。 */
export function labelBox(measured, { x, y, rotation, size }) {
  const length = labelLength(measured, size)
  const [w, h] = rotation % 180 === 0 ? [length, size] : [size, length]
  return [x - w / 2, y - h / 2, x + w / 2, y + h / 2].map(round)
}

/**
 * 找出板上排成一排的器件：两脚贴片器件，中心在同一条水平线（或竖直线）上，相邻外框相距不超过 rules.labelRow。
 * 一个器件只归一排：方阵里横竖都对得上时，归挨得更紧的那个方向。
 * 返回 [{direction: 'h' | 'v', refs: [...]}]，refs 按位置从小到大排。
 */
export function componentRows(board, rules = PCB_RULES) {
  const count = new Map()
  for (const pad of board.pads) count.set(pad.ref, pad.layer !== 12 && !pad.hole ? (count.get(pad.ref) ?? 0) + 1 : NaN)
  const small = board.comps.filter(comp => count.get(comp.ref) === 2)
  const centre = comp => [(comp.box[0] + comp.box[2]) / 2, (comp.box[1] + comp.box[3]) / 2]
  const pairs = []
  for (let i = 0; i < small.length; i++) {
    for (let j = i + 1; j < small.length; j++) {
      if (layerOf(small[i]) !== layerOf(small[j])) continue
      const [ax, ay] = centre(small[i])
      const [bx, by] = centre(small[j])
      const gap = boxGap(small[i].box, small[j].box)
      if (gap > rules.labelRow + TOL) continue
      if (Math.abs(ay - by) <= 1 && Math.abs(ax - bx) > 1) pairs.push({ direction: 'h', gap, a: small[i].ref, b: small[j].ref })
      else if (Math.abs(ax - bx) <= 1 && Math.abs(ay - by) > 1) pairs.push({ direction: 'v', gap, a: small[i].ref, b: small[j].ref })
    }
  }
  pairs.sort((p, q) => p.gap - q.gap)
  const direction = new Map()
  const groups = unionFind()
  for (const pair of pairs) {
    if ((direction.get(pair.a) ?? pair.direction) !== pair.direction || (direction.get(pair.b) ?? pair.direction) !== pair.direction) continue
    direction.set(pair.a, pair.direction)
    direction.set(pair.b, pair.direction)
    groups.join(pair.a, pair.b)
  }
  const rows = new Map()
  for (const comp of small) {
    if (!direction.has(comp.ref)) continue
    const key = groups.find(comp.ref)
    if (!rows.has(key)) rows.set(key, { direction: direction.get(comp.ref), comps: [] })
    rows.get(key).comps.push(comp)
  }
  return [...rows.values()].map(row => ({ direction: row.direction, refs: row.comps.sort((a, b) => (row.direction === 'h' ? a.box[0] - b.box[0] : a.box[1] - b.box[1])).map(comp => comp.ref) }))
}

// ---------- 计划 → 板 ----------

// 用户自己的原理图里位号不一定是字母加数字（如 LED_1），只要求中间一个点。
const PAD_REF = /^[^\s.]+\.[^\s.]+$/u
const finite = value => typeof value === 'number' && Number.isFinite(value)
const at = (x, y) => `(${round(x)}, ${round(y)})`

// currents 的一项：{amps, from}；只写一个数也认（没有出处）。
const ampsOf = entry => {
  const amps = finite(entry) ? entry : entry?.amps
  return finite(amps) && amps > 0 ? amps : undefined
}

/** 计划里各电源网络的最大电流（A）：网络 → 数。 */
export function planCurrents(plan) {
  const out = {}
  for (const [net, entry] of Object.entries(plan?.currents ?? {})) {
    const amps = ampsOf(entry)
    if (amps !== undefined) out[net] = amps
  }
  return out
}

/**
 * 把 Agent 交回的布局布线计划展开成一块板（焊盘绝对坐标、逐段走线），同时查出写法上的问题。
 * parts：编辑器读出的各器件封装（键是位号）。nets：网络名 → {kind}。
 * 返回 {board, problems}；problems 非空时 board 可能不完整，不要再往下检查。
 */
/** 层数对应的铜层编号，从上到下。 */
export const copperLayers = count => (count === 4 ? [1, 15, 16, 2] : [1, 2])
export const LAYER_NAMES = { 1: '顶层', 2: '底层', 15: '内层 1', 16: '内层 2' }

/**
 * 计划里的禁铺区整理成 [{box: [minX, minY, maxX, maxY], id, reason?}]；写得不对的跳过，问题记进 problems。
 * 禁铺区是矩形，贯穿所有铜层：里面不铺铜、不走线、不打过孔、不放焊盘（板载天线的净空区）。
 * 带 pour_only 的只挖覆铜，走线、过孔、焊盘照常（给温度传感器隔热），整理后是 pourOnly: true。
 */
export function keepoutBoxes(plan, problems = []) {
  const out = []
  for (const [index, item] of (plan?.keepouts ?? []).entries()) {
    const where = `keepouts[${index}]`
    if (item === null || typeof item !== 'object' || ![item.x1, item.y1, item.x2, item.y2].every(finite)) { problems.push(`${where} 要写成 {"x1", "y1", "x2", "y2", "reason"}：矩形两个对角的坐标（mil）`); continue }
    const box = [Math.min(item.x1, item.x2), Math.min(item.y1, item.y2), Math.max(item.x1, item.x2), Math.max(item.y1, item.y2)]
    if (box[2] - box[0] < 1 || box[3] - box[1] < 1) { problems.push(`${where} 的宽或高不到 1 mil`); continue }
    if (typeof item.reason !== 'string' || item.reason.trim() === '') { problems.push(`${where} 没写 reason：这块为什么不能有铜（如“U3 板载天线净空，手册第几页”）`); continue }
    const W = plan?.board?.width
    const H = plan?.board?.height
    if (finite(W) && finite(H) && (box[2] <= 0 || box[3] <= 0 || box[0] >= W || box[1] >= H)) { problems.push(`${where} 整块在板框外面`); continue }
    if (item.pour_only !== undefined && typeof item.pour_only !== 'boolean') { problems.push(`${where} 的 pour_only 只能写 true 或 false`); continue }
    out.push({ box, id: where, reason: item.reason.trim(), ...(item.pour_only ? { pourOnly: true } : {}) })
  }
  return out
}

/** 线段 a-b 到矩形 box 的距离：进了矩形或穿过矩形时是 0。 */
function segmentToBox(a, b, box) {
  const [x0, y0, x1, y1] = box
  const inside = ([x, y]) => x >= x0 && x <= x1 && y >= y0 && y <= y1
  if (inside(a) || inside(b)) return 0
  const corners = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
  let best = Infinity
  for (let i = 0; i < 4; i++) best = Math.min(best, segmentSegment(a, b, corners[i], corners[(i + 1) % 4]))
  return best
}

// mounts：契约定的镀铜安装孔，当成板上的焊盘（见 fixed.js 的 holePads），走线可以写“WPH1.1”接到它。
export function resolvePlan(plan, parts, nets, { layers = [1, 2], mounts = [] } = {}) {
  const problems = []
  const board = { width: plan?.board?.width, height: plan?.board?.height, comps: [], pads: [], slots: [], slotsUnknown: [], tracks: [], vias: [], pours: [], keepouts: [], currents: {}, currentFrom: {} }
  if (!finite(board.width) || !finite(board.height) || board.width <= 0 || board.height <= 0) {
    problems.push('board 要写板框的宽和高（mil）；板框不是矩形时写外接矩形的宽和高')
    return { board, problems }
  }
  const overhang = new Set(plan.board.overhang ?? [])
  const seen = new Set()
  for (const item of plan.components ?? []) {
    const part = parts[item.ref]
    if (part === undefined) { problems.push(`components 里的 ${item.ref} 不在原理图里`); continue }
    if (seen.has(item.ref)) { problems.push(`${item.ref} 摆了两次`); continue }
    seen.add(item.ref)
    const rotation = item.rotation ?? 0
    if (!finite(item.x) || !finite(item.y)) { problems.push(`${item.ref} 的坐标不是数`); continue }
    if (![0, 90, 180, 270].includes(rotation)) { problems.push(`${item.ref} 的 rotation 只能是 0、90、180、270`); continue }
    if (item.side !== undefined && SIDE_LAYER[item.side] === undefined) { problems.push(`${item.ref} 的 side 只能是 top（顶面）或 bottom（底面）`); continue }
    const layer = SIDE_LAYER[item.side ?? 'top']
    if (layer === 2 && (typeof item.because !== 'string' || item.because.trim() === '')) problems.push(`${item.ref} 放在底面没写 because：契约哪一条要求的，或者为什么不放顶面`)
    const placed = placePart(part, { x: item.x, y: item.y, rotation, layer })
    board.comps.push({ ref: item.ref, x: item.x, y: item.y, rotation, layer, footprint: part.footprint, box: placed.box, overhang: overhang.has(item.ref) })
    board.pads.push(...placed.pads)
    board.slots.push(...placeSlots(part, { x: item.x, y: item.y, rotation, layer }))
    if (part.slotsUnknown !== undefined) board.slotsUnknown.push(item.ref)
    // 位号丝印：x、y 是文字框的中心。没写的由程序找位置（label-place.js），带 auto 的是上次程序放的。
    if (item.label?.auto === true && item.label.hidden === true) (board.labelsHidden ??= new Set()).add(item.ref)
    else if (part.label !== undefined) {
      board.labels ??= []
      const label = item.label
      if (label === undefined || label === null) continue
      if (typeof label !== 'object') { problems.push(`${item.ref} 的 label 要写成 {x, y, rotation}，x、y 是文字框中心；不写就由程序找位置`); continue }
      const turn = label.rotation ?? 0
      const size = label.size ?? LABEL_DEFAULT.size
      if (!finite(label.x) || !finite(label.y)) { problems.push(`${item.ref} 的 label 坐标不是数`); continue }
      if (!finite(turn) || !finite(size) || size <= 0) { problems.push(`${item.ref} 的 label 里 rotation、size 要写数`); continue }
      board.labels.push({ ref: item.ref, layer, x: label.x, y: label.y, rotation: ((turn % 360) + 360) % 360, size, visible: true, box: labelBox(part.label, { x: label.x, y: label.y, rotation: turn, size }), ...(label.auto === true ? { auto: true } : {}) })
    }
  }
  // 自己加的丝印文字（电池正负极、按键名这些），只印在顶面。
  for (const [index, item] of (plan.texts ?? []).entries()) {
    const where = `texts[${index}]`
    if (item === null || typeof item !== 'object' || typeof item.text !== 'string' || item.text.trim() === '' || !finite(item.x) || !finite(item.y)) { problems.push(`${where} 要写成 {"text", "x", "y", "rotation", "size"}：x、y 是文字框中心（mil）`); continue }
    const turn = item.rotation ?? 0
    const size = item.size ?? LABEL_DEFAULT.size
    if (!finite(turn) || !finite(size) || size <= 0) { problems.push(`${where} 的 rotation、size 要写数`); continue }
    const text = item.text.trim()
    if (/[\r\n\t]/u.test(text)) { problems.push(`${where} 只能写一行，多行拆成几条`); continue }
    const length = textLength(text, size)
    const [w, h] = turn % 180 === 0 ? [length, size] : [size, length]
    board.texts ??= []
    board.texts.push({ text, layer: 1, x: item.x, y: item.y, rotation: ((turn % 360) + 360) % 360, size, box: [item.x - w / 2, item.y - h / 2, item.x + w / 2, item.y + h / 2].map(round) })
  }
  for (const ref of Object.keys(parts)) if (!seen.has(ref)) problems.push(`${ref} 没有摆放`)
  for (const ref of overhang) if (!seen.has(ref)) problems.push(`board.overhang 里的 ${ref} 不在 components 里`)

  board.pads.push(...mounts)
  const padById = new Map(board.pads.map(pad => [pad.id, pad]))
  const knownNet = (net, where) => {
    if (typeof net === 'string' && nets[net] !== undefined) return true
    problems.push(`${where} 的网络 ${JSON.stringify(net)} 不在原理图里`)
    return false
  }
  const point = (value, net, where) => {
    if (typeof value === 'string') {
      const pad = PAD_REF.test(value) ? padById.get(value) : undefined
      if (pad === undefined) { problems.push(`${where} 的 ${JSON.stringify(value)} 不是板上的焊盘（写成“位号.焊盘号”）`); return undefined }
      if (pad.net !== net) { problems.push(`${where} 接到 ${value}，它的网络是 ${pad.net || '无'}，不是 ${net}`); return undefined }
      return [pad.x, pad.y]
    }
    if (Array.isArray(value) && value.length === 2 && finite(value[0]) && finite(value[1])) return [value[0], value[1]]
    const got = JSON.stringify(value) ?? String(value)
    const wrapped = Array.isArray(value) && value.length === 1 && typeof value[0] === 'string'
    problems.push(`${where} 的点要写成 [x, y] 或 "位号.焊盘号"，收到的是 ${got.length > 40 ? `${got.slice(0, 40)}…` : got}${wrapped ? `：焊盘直接写字符串 ${JSON.stringify(value[0])}，不要套在数组里` : ''}`)
    return undefined
  }
  for (const [index, track] of (plan.tracks ?? []).entries()) {
    const where = `tracks[${index}]（${track?.net}）`
    if (!knownNet(track?.net, `tracks[${index}]`)) continue
    if (track.layer !== 1 && track.layer !== 2) { problems.push(`${where} 的 layer 只能是 1（顶层）或 2（底层）${layers.length > 2 ? '：四层板的两个内层整层做平面，不走线' : ''}`); continue }
    if (!finite(track.width) || track.width <= 0) { problems.push(`${where} 没写线宽`); continue }
    if (!Array.isArray(track.points) || track.points.length < 2) { problems.push(`${where} 至少要两个点`); continue }
    const points = track.points.map(value => point(value, track.net, where))
    if (points.includes(undefined)) continue
    for (let i = 0; i + 1 < points.length; i++) {
      const [x1, y1] = points[i]
      const [x2, y2] = points[i + 1]
      if (Math.hypot(x2 - x1, y2 - y1) < 0.1) { problems.push(`${where} 第 ${i + 1} 段长度为 0：删掉重复的点`); continue }
      // pinned：这一端写的是焊盘，位置由焊盘定，改不了；改法只能动另一端或加拐点。
      board.tracks.push({ net: track.net, layer: track.layer, width: track.width, x1, y1, x2, y2, id: `tracks[${index}] 第 ${i + 1} 段`, pinned: [typeof track.points[i] === 'string', typeof track.points[i + 1] === 'string'] })
    }
  }
  for (const [index, via] of (plan.vias ?? []).entries()) {
    if (!knownNet(via?.net, `vias[${index}]`)) continue
    if (!finite(via.x) || !finite(via.y)) { problems.push(`vias[${index}] 的坐标不是数`); continue }
    board.vias.push({ net: via.net, x: via.x, y: via.y, hole: via.hole ?? VIA_DEFAULT.hole, diameter: via.diameter ?? VIA_DEFAULT.diameter, id: `vias[${index}]` })
  }
  for (const [index, pour] of (plan.pours ?? []).entries()) {
    if (!knownNet(pour?.net, `pours[${index}]`)) continue
    if (!layers.includes(pour.layer)) { problems.push(`pours[${index}] 的 layer 只能是 ${layers.join('、')}（${layers.map(layer => LAYER_NAMES[layer]).join('、')}）`); continue }
    if (board.pours.some(other => other.layer === pour.layer)) { problems.push(`pours[${index}]：每层只铺一块整板覆铜`); continue }
    board.pours.push({ net: pour.net, layer: pour.layer })
  }
  board.keepouts = keepoutBoxes(plan, problems)
  // 四层板：两个内层各铺一整层平面（一层地、一层电源），外层的线靠过孔接上去。
  if (layers.length > 2 && plan.pours !== undefined) {
    for (const layer of layers.slice(1, -1)) {
      if (!board.pours.some(pour => pour.layer === layer)) problems.push(`四层板的${LAYER_NAMES[layer]}（layer ${layer}）要铺一整层平面：在 pours 里写 {"net": "网络", "layer": ${layer}}，一个内层铺地，另一个铺主电源`)
    }
  }
  for (const [net, entry] of Object.entries(plan.currents ?? {})) {
    const amps = ampsOf(entry)
    if (nets[net] === undefined) problems.push(`currents 里的网络 ${net} 不在原理图里`)
    else if (amps === undefined) problems.push(`currents.${net} 要写成 {"amps": 最大电流（A）, "from": "契约里写着这个电流的约束编号"}`)
    else {
      board.currents[net] = amps
      if (typeof entry?.from === 'string' && entry.from.trim() !== '') board.currentFrom[net] = entry.from.trim()
    }
  }
  return { board, problems }
}

// ---------- 检查 ----------

function unionFind() {
  const parent = new Map()
  const find = (key) => {
    if (!parent.has(key)) parent.set(key, key)
    let root = key
    while (parent.get(root) !== root) root = parent.get(root)
    parent.set(key, root)
    return root
  }
  return { find, join: (a, b) => parent.set(find(a), find(b)) }
}

/** 起点不动、把终点挪到最近的 0°、45°、90° 方向上。 */
function snapEnd(ax, ay, bx, by) {
  const dx = bx - ax
  const dy = by - ay
  const options = [[dx, 0], [0, dy], [(dx + dy) / 2, (dx + dy) / 2], [(dx - dy) / 2, (dy - dx) / 2]]
  const [ox, oy] = options.reduce((best, option) => (Math.hypot(option[0] - dx, option[1] - dy) < Math.hypot(best[0] - dx, best[1] - dy) ? option : best))
  return [round(ax + ox), round(ay + oy)]
}

/** 两端都不能动时的拐点：先沿长的方向直走，再 45° 斜到终点。 */
function kneePoint(ax, ay, bx, by) {
  const dx = bx - ax
  const dy = by - ay
  return Math.abs(dx) >= Math.abs(dy) ? [round(bx - Math.sign(dx) * Math.abs(dy)), round(ay)] : [round(ax), round(by - Math.sign(dy) * Math.abs(dx))]
}

/** 不是 0°、45°、90° 的线段怎么改：给出具体坐标，改不改、怎么改由 Agent 定。 */
function directionFix(track) {
  const [pinA, pinB] = track.pinned ?? [false, false]
  if (pinA && pinB) {
    const [kx, ky] = kneePoint(track.x1, track.y1, track.x2, track.y2)
    return `两头都是焊盘，不在同一条水平、竖直或 45° 线上：中间加一个拐点，例如 ${at(kx, ky)}（先直走再 45°），或者挪器件让两个焊盘对齐`
  }
  if (!pinB) {
    const [x, y] = snapEnd(track.x1, track.y1, track.x2, track.y2)
    return `终点改成 ${at(x, y)} 就在 45° 的整数倍方向上（这个点若连着下一段，下一段也跟着变）`
  }
  const [x, y] = snapEnd(track.x2, track.y2, track.x1, track.y1)
  return `起点改成 ${at(x, y)} 就在 45° 的整数倍方向上（这个点若连着上一段，上一段也跟着变）`
}

/** 一条走线（tracks[i]）由好几段组成；同一条线在几段上犯的同一个错只报一次。 */
const lineOf = id => id.replace(/ 第 \d+ 段$/u, '')

/**
 * 合并重复的问题：同一个 group 只留 worst 最小（最严重）的那条，后面注明还有几段一样。
 * 没有 group 的问题原样保留，顺序按第一次出现的位置。
 */
function mergeIssues(issues) {
  const out = []
  const byGroup = new Map()
  for (const issue of issues) {
    if (issue.group === undefined) { out.push(issue); continue }
    const kept = byGroup.get(issue.group)
    if (kept === undefined) {
      const entry = { ...issue, count: 1 }
      byGroup.set(issue.group, entry)
      out.push(entry)
      continue
    }
    kept.count += 1
    if (issue.worst < kept.worst) Object.assign(kept, { message: issue.message, worst: issue.worst })
  }
  return out.map(({ group, worst, count, ...issue }) => (count > 1 ? { ...issue, message: `${issue.message}（这条线另有 ${count - 1} 段同样的问题，上面是最严重的一段）` } : issue))
}

const SOCKET = /^(?:J|CN|P|H|CON|X)[_-]?\d/iu
/**
 * 插座旁边标的网络名，离它最近的脚却是别的网络：照着接线会接错。双排针两排不是同一组信号时最容易标到另一排旁边。
 * 只管文字正好是网络名、附近这个插座上又确实有这个网络的脚的。没问题返回 undefined。
 */
function wrongPin(text, board, nets) {
  const nameOf = net => String(nets[net]?.schematic ?? net).toUpperCase()
  const word = text.text.trim().toUpperCase()
  const pins = board.pads.filter(pad => SOCKET.test(pad.ref) && pad.net !== '').map(pad => ({ pad, gap: boxGap(text.box, padBox(pad)) })).filter(({ gap }) => gap <= 200).sort((a, b) => a.gap - b.gap)
  const [closest] = pins
  if (closest === undefined || nameOf(closest.pad.net) === word) return undefined
  const right = pins.find(({ pad }) => pad.ref === closest.pad.ref && nameOf(pad.net) === word)
  if (right === undefined || right.gap <= closest.gap + 5) return undefined
  return `丝印文字“${text.text}”离 ${closest.pad.id}（${nets[closest.pad.net]?.schematic ?? closest.pad.net}）最近，${right.pad.id} 才是 ${text.text}：照着接线会接错。挪到 ${right.pad.id} 那一排旁边，或者把 ${closest.pad.ref} 转个方向`
}

const sameSpot = (x1, y1, x2, y2) => Math.abs(x1 - x2) <= TOL && Math.abs(y1 - y2) <= TOL

/**
 * 会被编辑器删掉、又因此断线的走线：和一根更宽的同网络走线在同一条直线上，整段铜都在它里面（圆头也算），
 * 一头却伸在它的端点外面。V4.1.148 实测；垂直、斜着接上去的不删，两头都在宽线端点之间的删了也不断。
 * 返回那根宽线和靠近这一头的端点，不会删的返回 undefined。
 */
function swallowed(track, tracks) {
  const length = Math.hypot(track.x2 - track.x1, track.y2 - track.y1)
  for (const wide of tracks) {
    if (wide === track || wide.layer !== track.layer || wide.net !== track.net || wide.width <= track.width) continue
    const span = Math.hypot(wide.x2 - wide.x1, wide.y2 - wide.y1)
    if (length > span + wide.width) continue
    const [ux, uy] = [(wide.x2 - wide.x1) / span, (wide.y2 - wide.y1) / span]
    const ends = [[track.x1, track.y1], [track.x2, track.y2]].map(([x, y]) => ({ along: (x - wide.x1) * ux + (y - wide.y1) * uy, off: Math.abs((x - wide.x1) * uy - (y - wide.y1) * ux) }))
    if (ends.some(({ off }) => off > TOL)) continue
    const [from, to] = [Math.min(ends[0].along, ends[1].along), Math.max(ends[0].along, ends[1].along)]
    const spare = (wide.width - track.width) / 2 + TOL
    if (from < -spare || to > span + spare) continue
    if (from < -TOL) return { track: wide, end: [wide.x1, wide.y1] }
    if (to > span + TOL) return { track: wide, end: [wide.x2, wide.y2] }
  }
  return undefined
}

/**
 * 检查一块板。board：{width, height, region?, comps, pads, slots?, tracks, vias, pours, keepouts?, currents?}（resolvePlan 的结果，或从编辑器读回的图元）。
 * nets：网络名 → {kind}，用来认电源网络；省略时不查电源线宽。
 * waived：契约里用户同意输入电容放另一面的开关电源芯片，{位号: 约束编号}。
 * 返回问题列表 [{kind, message}]，全部要清零。
 */
export function checkBoard(board, { rules = PCB_RULES, nets, waived, light = new Set() } = {}) {
  const issues = []
  const add = (kind, message, group, worst = 0) => issues.push({ kind, message, ...(group !== undefined ? { group, worst } : {}) })
  const { width: W, height: H, region } = board

  // 1. 器件：在板内、互不干涉。
  for (const comp of board.comps) {
    const [x0, y0, x1, y1] = comp.box
    // 外框贴着板边算在板内：往里收一点容差再判断。
    const off = region ? boxInsideGap(region.outer, [x0 + TOL, y0 + TOL, x1 - TOL, y1 - TOL]) <= 0 : x0 < -TOL || y0 < -TOL || x1 > W + TOL || y1 > H + TOL
    if (!comp.overhang && off) {
      add('off_board', `${comp.ref} 的外框 [${comp.box.join(', ')}] 伸出板框（${region ? '异形，见 outline' : `${W} × ${H}`}）；板边连接器确实要伸出去时列进 board.overhang`)
    }
  }
  // 外框只在同一面之间比；另一面的通孔脚在下面按焊盘查。
  for (let i = 0; i < board.comps.length; i++) {
    for (let j = i + 1; j < board.comps.length; j++) {
      if (layerOf(board.comps[i]) !== layerOf(board.comps[j])) continue
      const gap = boxGap(board.comps[i].box, board.comps[j].box)
      const names = `${board.comps[i].ref} 和 ${board.comps[j].ref} 的外框`
      // 外框是全精度的，不用焊盘坐标那么大的容差：编辑器在 3.8 mil 时已经会报。
      if (gap < 0) add('body_overlap', `${names}重叠 ${round(-gap)} mil，外框（含丝印）之间至少留 ${rules.body} mil`)
      else if (gap < rules.body - 0.05) add('body_gap', `${names}只隔 ${round(gap)} mil，外框（含丝印）之间至少留 ${rules.body} mil`)
    }
  }
  const boxes = board.pads.map(padBox)
  for (const [index, pad] of board.pads.entries()) {
    const [x0, y0, x1, y1] = boxes[index]
    if (region ? padInsideGap(region.outer, pad) < rules.edge - TOL : x0 < rules.edge - TOL || y0 < rules.edge - TOL || x1 > W - rules.edge + TOL || y1 > H - rules.edge + TOL) {
      add('pad_edge', `焊盘 ${pad.id} 离板边不到 ${rules.edge} mil`)
    }
    for (const comp of board.comps) {
      // 安装孔的焊盘是圆的、很大，器件离它多远另外按圆算（checkFixed）
      if (comp.ref === pad.ref || pad.mount) continue
      const b = comp.box
      if (Math.min(Math.min(x1, b[2]) - Math.max(x0, b[0]), Math.min(y1, b[3]) - Math.max(y0, b[1])) > TOL && padOnLayer(pad, layerOf(comp))) {
        const through = pad.layer === 12 && board.comps.some(other => other.ref === pad.ref && layerOf(other) !== layerOf(comp))
        add('outline_on_pad', `${comp.ref} 的外框压到 ${pad.id} 的焊盘，把两个器件拉开${through ? `（${pad.ref} 放在另一面，通孔脚会穿过来）` : ''}`)
      }
    }
  }

  // 2. 走线本身：线宽、方向、在板内。
  const power = net => nets?.[net]?.kind === 'power'
  // 只供 1 kΩ 以上电阻的支路（反馈取样、上拉）电流很小，不按整条网络的电流加宽。
  const branch = track => light.size > 0 && isLightBranch(board, board.tracks.indexOf(track), light)
  // 细脚距芯片的电源脚比电源线还窄，照满宽画会碰到旁边的脚：焊盘附近的一段收窄到焊盘的宽度，电流的瓶颈本来就在引脚上。
  const necked = (track, need) => board.pads.some((pad) => {
    const narrow = Math.min(pad.w, pad.h)
    return pad.net === track.net && padOnLayer(pad, track.layer) && narrow < need && track.width >= narrow - 1 && [[track.x1, track.y1], [track.x2, track.y2]].every(([x, y]) => Math.hypot(x - pad.x, y - pad.y) <= rules.neck + TOL)
  })
  for (const track of board.tracks) {
    const dx = Math.abs(track.x2 - track.x1)
    const dy = Math.abs(track.y2 - track.y1)
    if (!straight(dx, dy)) add('direction', `${track.id}（${track.net}）${at(track.x1, track.y1)} → ${at(track.x2, track.y2)} 不是 0°、45°、90° 方向：${directionFix(track)}`)
    if (track.width < rules.minWidth) add('width', `${track.id}（${track.net}）线宽 ${track.width} mil，小于 ${rules.minWidth}`, `width|${lineOf(track.id)}`, track.width)
    const keep = rules.edge + track.width / 2
    if (region ? insideGap(region.outer, [track.x1, track.y1], [track.x2, track.y2]) < keep - TOL : Math.min(track.x1, track.x2) < keep - TOL || Math.min(track.y1, track.y2) < keep - TOL || Math.max(track.x1, track.x2) > W - keep + TOL || Math.max(track.y1, track.y2) > H - keep + TOL) {
      add('track_edge', `${track.id}（${track.net}）离板边不到 ${rules.edge} mil`, `track_edge|${lineOf(track.id)}`)
    }
    if (power(track.net)) {
      const amps = board.currents?.[track.net]
      const need = Math.max(rules.powerWidth, amps ? Math.ceil(widthForCurrent(amps)) : 0)
      if (track.width < need - TOL && !necked(track, need) && !branch(track)) add('power_width', `${track.id}（${track.net}${amps ? `，${amps} A` : ''}）线宽 ${track.width} mil，电源线至少 ${need} mil（引脚比这还窄的，只有离焊盘中心 ${rules.neck} mil 以内可以收窄到焊盘的宽度；末端只接 1 kΩ 以上电阻的支路不受这一条限制）`, `power_width|${lineOf(track.id)}`, track.width)
    } else if (nets?.[track.net]?.kind === 'signal' && board.currents?.[track.net] > 0) {
      // 名字看不出是电源（5V_USB、电机输出），但写明了电流：照电流核对。
      const need = Math.ceil(widthForCurrent(board.currents[track.net]))
      if (track.width < need - TOL && !necked(track, need) && !branch(track)) add('power_width', `${track.id}（${track.net}，${board.currents[track.net]} A）线宽 ${track.width} mil，这个电流至少要 ${need} mil`, `power_width|${lineOf(track.id)}`, track.width)
    }
  }
  for (const track of board.tracks) {
    const wide = swallowed(track, board.tracks)
    if (wide !== undefined) add('swallowed', `${track.id}（${track.net}）${at(track.x1, track.y1)} → ${at(track.x2, track.y2)} 整段落在同一条直线上更宽的走线里（宽 ${wide.track.width} mil，端点 ${at(...wide.end)}），编辑器会把它当成多余的删掉，接在它外面那头的线就断了：去掉这一小段，让前一段直接接到 ${at(...wide.end)}`)
  }
  if (nets !== undefined) {
    const routed = new Set(board.tracks.map(track => track.net))
    for (const net of routed) if (power(net) && board.currents?.[net] === undefined) add('current_unknown', `电源网络 ${net} 没有给最大电流：在 currents 里写上 {"amps", "from"}，线宽才能核对。数值要是契约里写着的，契约里没有就先问用户`)
  }

  // 3. 过孔。
  for (const via of board.vias) {
    if (via.hole < rules.viaHole) add('via_size', `${via.id}（${via.net}）孔径 ${via.hole} mil，小于 ${rules.viaHole}`)
    if ((via.diameter - via.hole) / 2 < rules.viaRing) add('via_size', `${via.id}（${via.net}）环宽 ${round((via.diameter - via.hole) / 2)} mil，小于 ${rules.viaRing}`)
    const keep = rules.edge + via.diameter / 2
    if (region ? insideGap(region.outer, [via.x, via.y], [via.x, via.y]) < keep : via.x < keep || via.y < keep || via.x > W - keep || via.y > H - keep) add('via_edge', `${via.id}（${via.net}）离板边不到 ${rules.edge} mil`)
    for (const pad of board.pads) {
      const gap = padToPoint(pad, via.x, via.y) - via.diameter / 2
      if (pad.net === via.net && pad.net !== '') {
        if (gap < 0 && !pad.hole) add('via_in_pad', `${via.id}（${via.net}）打在焊盘 ${pad.id} 上：不做塞孔时焊料会被孔吸走，打在焊盘外，用短线引回焊盘中心`)
      } else if (gap < rules.clearance - TOL) {
        add('clearance', `${via.id}（${via.net}）到焊盘 ${pad.id}（${pad.net || '无网络'}）间距 ${round(gap)} mil，小于 ${rules.clearance}`)
      }
    }
  }
  for (let i = 0; i < board.vias.length; i++) {
    for (let j = i + 1; j < board.vias.length; j++) {
      const a = board.vias[i]
      const b = board.vias[j]
      const gap = Math.hypot(a.x - b.x, a.y - b.y) - (a.diameter + b.diameter) / 2
      if (a.net !== b.net ? gap < rules.clearance - TOL : gap < 0) add('clearance', `${a.id}（${a.net}）和 ${b.id}（${b.net}）${a.net === b.net ? '重叠' : `间距 ${round(gap)} mil，小于 ${rules.clearance}`}`)
    }
  }

  // 3.5 禁铺区：里面不能有任何铜。覆铜由编辑器按禁止区域挖开，走线、过孔、焊盘在这里查。
  // 只挖覆铜的那种不在这里查。
  for (const keepout of (board.keepouts ?? []).filter(item => !item.pourOnly)) {
    const [kx0, ky0, kx1, ky1] = keepout.box
    const { circle } = keepout
    const name = circle ? `禁铺区 ${keepout.id}（圆心 ${at(circle.x, circle.y)}、半径 ${round(circle.r)}）` : `禁铺区 ${keepout.id} [${keepout.box.map(round).join(', ')}]`
    const apart = (a, b) => (circle ? pointSegment(circle.x, circle.y, a[0], a[1], b[0], b[1]) - circle.r : segmentToBox(a, b, keepout.box))
    for (const track of board.tracks) {
      const gap = apart([track.x1, track.y1], [track.x2, track.y2]) - track.width / 2
      if (gap < -TOL) add('keepout', `${track.id}（${track.net}）进了${name}：禁铺区里不走线，绕开`, `keepout|${keepout.id}|${lineOf(track.id)}`)
    }
    for (const via of board.vias) {
      const gap = apart([via.x, via.y], [via.x, via.y]) - via.diameter / 2
      if (gap < -TOL) add('keepout', `${via.id}（${via.net}）${at(via.x, via.y)} 打在${name}里：挪到外面`)
    }
    for (const [index, pad] of board.pads.entries()) {
      const [x0, y0, x1, y1] = boxes[index]
      if (circle ? padToPoint(pad, circle.x, circle.y) < circle.r - TOL : Math.min(Math.min(x1, kx1) - Math.max(x0, kx0), Math.min(y1, ky1) - Math.max(y0, ky0)) > TOL) add('keepout', `焊盘 ${pad.id} 在${name}里：禁铺区里不能有焊盘，挪器件或者改禁铺区`)
    }
  }

  // 3.6 槽孔：板上挖空的地方，没有网络，任何网络的铜都要让开。封装自己的焊盘改不了，在选器件时查。
  // 板内开槽一样要让开；它是契约定的，动不了。
  for (const slot of [...(board.slots ?? []), ...(region?.cutouts ?? [])]) {
    const name = `${slot.id}（${slotText(slot)}）`
    const gapText = gap => (gap <= 0 ? `压到了 ${name}` : `离 ${name}只有 ${round(gap)} mil`)
    for (const track of board.tracks) {
      const gap = slotToSegment(slot, [track.x1, track.y1], [track.x2, track.y2]) - track.width / 2
      if (gap < rules.slot - TOL) add('slot', `${track.id}（${track.net}）${gapText(gap)}，要 ${rules.slot} mil：槽孔是板上挖空的地方，绕开`, `slot|${slot.id}|${lineOf(track.id)}`, gap)
    }
    for (const via of board.vias) {
      const gap = slotToSegment(slot, [via.x, via.y], [via.x, via.y]) - via.diameter / 2
      if (gap < rules.slot - TOL) add('slot', `${via.id}（${via.net}）${gapText(gap)}，要 ${rules.slot} mil：槽孔是板上挖空的地方，挪开过孔`)
    }
    for (const pad of board.pads) {
      if (pad.ref === slot.ref) continue
      const gap = slotToPad(slot, pad)
      if (gap < rules.slot - TOL) add('slot_pad', `焊盘 ${pad.id} ${gapText(gap)}，要 ${rules.slot} mil：把两个器件拉开`)
    }
  }

  // 4. 走线到别的网络的间距。
  for (const [index, track] of board.tracks.entries()) {
    const a = [track.x1, track.y1]
    const b = [track.x2, track.y2]
    const half = track.width / 2
    for (const other of board.tracks.slice(index + 1)) {
      if (other.layer !== track.layer || other.net === track.net) continue
      const gap = segmentSegment(a, b, [other.x1, other.y1], [other.x2, other.y2]) - half - other.width / 2
      if (gap < rules.clearance - TOL) add('clearance', `${track.id}（${track.net}）和 ${other.id}（${other.net}）在第 ${track.layer} 层间距 ${round(gap)} mil，小于 ${rules.clearance}`, `clearance|${lineOf(track.id)}|${lineOf(other.id)}`, gap)
    }
    for (const pad of board.pads) {
      if (pad.net === track.net || !padOnLayer(pad, track.layer)) continue
      const gap = padToSegment(pad, a, b) - half
      if (gap < rules.clearance - TOL) add('clearance', `${track.id}（${track.net}）到焊盘 ${pad.id}（${pad.net || '无网络'}）间距 ${round(gap)} mil，小于 ${rules.clearance}`, `clearance|${lineOf(track.id)}|${pad.id}`, gap)
    }
    for (const via of board.vias) {
      if (via.net === track.net) continue
      const gap = pointSegment(via.x, via.y, a[0], a[1], b[0], b[1]) - half - via.diameter / 2
      if (gap < rules.clearance - TOL) add('clearance', `${track.id}（${track.net}）到 ${via.id}（${via.net}）间距 ${round(gap)} mil，小于 ${rules.clearance}`, `clearance|${lineOf(track.id)}|${via.id}`, gap)
    }
  }

  // 5. 线头：必须落在同网络的焊盘中心、过孔中心或另一段线上；顺便建连通关系。
  const groups = unionFind()
  const padKey = pad => `pad:${pad.id}`
  const trackKey = index => `track:${index}`
  const viaKey = index => `via:${index}`
  // 另记一份分层的：只算同一层上用铜连着的，不经过孔换层。去耦电容放另一面时，要知道过孔在哪一层真的接到了焊盘。
  const flat = unionFind()
  const link = (index, key, layer) => { groups.join(trackKey(index), key); flat.join(trackKey(index), `${key}@${layer}`) }
  const joints = new Map() // "层|网络|x|y" → {x, y, net, layer, directions: [角度], fixed: 落在焊盘或过孔上}
  const joint = (track, x, y) => {
    const key = `${track.layer}|${track.net}|${Math.round(x * 10)}|${Math.round(y * 10)}`
    if (!joints.has(key)) joints.set(key, { x, y, net: track.net, layer: track.layer, directions: [], fixed: false })
    return joints.get(key)
  }
  const viaLayers = board.vias.map(() => new Set())
  for (const [index, track] of board.tracks.entries()) {
    const ends = [[track.x1, track.y1, track.x2, track.y2], [track.x2, track.y2, track.x1, track.y1]]
    for (const [x, y, ox, oy] of ends) {
      const here = joint(track, x, y)
      const angle = heading(ox - x, oy - y)
      here.directions.push(angle)
      let connected = false
      const inside = board.pads.find(pad => pad.net === track.net && padOnLayer(pad, track.layer) && padToPoint(pad, x, y) <= TOL)
      if (inside !== undefined) {
        if (sameSpot(x, y, inside.x, inside.y)) {
          connected = true
          here.fixed = true
          link(index, padKey(inside), track.layer)
          const relative = (((angle - padLongAxis(inside)) % 180) + 180) % 180
          if (padAspect(inside) > 1.15 && Math.min(relative % 90, 90 - (relative % 90)) > 1) {
            add('oblique_exit', `${track.id}（${track.net}）从细长焊盘 ${inside.id} 斜着出线：先沿焊盘长轴走出焊盘再拐`)
          }
        } else {
          add('off_center', `${track.id}（${track.net}）的端点 ${at(x, y)} 在焊盘 ${inside.id} 里面但不在中心 ${at(inside.x, inside.y)}：线头接焊盘中心，拐点放到焊盘外`)
          connected = true
        }
      }
      for (const [viaIndex, via] of board.vias.entries()) {
        if (via.net === track.net && sameSpot(x, y, via.x, via.y)) {
          connected = true
          here.fixed = true
          viaLayers[viaIndex].add(track.layer)
          link(index, viaKey(viaIndex), track.layer)
        }
      }
      for (const [otherIndex, other] of board.tracks.entries()) {
        if (otherIndex === index || other.net !== track.net || other.layer !== track.layer) continue
        const atEnd = sameSpot(x, y, other.x1, other.y1) || sameSpot(x, y, other.x2, other.y2)
        if (atEnd || pointSegment(x, y, other.x1, other.y1, other.x2, other.y2) <= TOL) {
          connected = true
          groups.join(trackKey(index), trackKey(otherIndex))
          flat.join(trackKey(index), trackKey(otherIndex))
          if (!atEnd) {
            // T 形接头：把被接那段线的两个方向也算进这个接点，用来查锐角。
            const through = heading(other.x2 - other.x1, other.y2 - other.y1)
            if (!here.tee) { here.tee = true; here.directions.push(through, through + 180) }
          }
        }
      }
      if (!connected) add('dangling', `${track.id}（${track.net}）的端点 ${at(x, y)} 没有接到同网络的焊盘中心、过孔或走线上（断头线）`)
    }
  }

  // 5.5 走线从同网络的过孔、焊盘中心穿过去也是接上了。计划里在过孔处断开的两段，编辑器会合成一根直线
  //     （同向、同宽、同层，V4.1.128 实测），读回来过孔就落在线中间：只认线头的话，同一块板预检过、读回不过。
  for (const [index, track] of board.tracks.entries()) {
    const a = [track.x1, track.y1]
    const b = [track.x2, track.y2]
    const through = (x, y) => !sameSpot(x, y, a[0], a[1]) && !sameSpot(x, y, b[0], b[1]) && pointSegment(x, y, a[0], a[1], b[0], b[1]) <= TOL
    for (const [viaIndex, via] of board.vias.entries()) {
      if (via.net !== track.net || !through(via.x, via.y)) continue
      viaLayers[viaIndex].add(track.layer)
      link(index, viaKey(viaIndex), track.layer)
    }
    for (const pad of board.pads) {
      if (pad.net !== track.net || !padOnLayer(pad, track.layer) || !through(pad.x, pad.y)) continue
      link(index, padKey(pad), track.layer)
      const relative = (((heading(b[0] - a[0], b[1] - a[1]) - padLongAxis(pad)) % 180) + 180) % 180
      if (padAspect(pad) > 1.15 && Math.min(relative % 90, 90 - (relative % 90)) > 1) add('oblique_exit', `${track.id}（${track.net}）斜着穿过细长焊盘 ${pad.id}：先沿焊盘长轴走出焊盘再拐`)
    }
  }

  // 6. 拐角：不留锐角；悬空的拐弯用 45° 倒角，不留直角。
  for (const here of joints.values()) {
    const angles = here.directions
    let acute = false
    for (let i = 0; i < angles.length && !acute; i++) {
      for (let j = i + 1; j < angles.length; j++) {
        let between = Math.abs(angles[i] - angles[j]) % 360
        between = Math.min(between, 360 - between)
        if (between > 0.5 && between < 89.5) { acute = true; break }
        if (between <= 0.5 && !here.tee) { acute = true; break } // 两段线原路折回
      }
    }
    if (acute) add('acute_angle', `${here.net} 在第 ${here.layer} 层 ${at(here.x, here.y)} 处两段线夹角小于 90°（锐角藏药水）`)
    else if (angles.length === 2 && !here.fixed && !here.tee) {
      let between = Math.abs(angles[0] - angles[1]) % 360
      between = Math.min(between, 360 - between)
      if (Math.abs(between - 90) <= 0.5) add('right_angle', `${here.net} 在第 ${here.layer} 层 ${at(here.x, here.y)} 处是 90° 直角拐弯，改成两个 45° 的倒角`)
    }
  }

  // 只挖覆铜的禁铺区里没有铜皮：焊盘、过孔、走线在里面就不算接上了覆铜。
  // 几块拼在一起时按合起来的形状算：往四个角各偏一点，都落在某一块里才算在里面。
  const zones = (board.keepouts ?? []).filter(keepout => keepout.pourOnly)
  const bare = (x, y) => zones.length > 0 && [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]].every(([dx, dy]) => zones.some(({ box }) => x + dx > box[0] && x + dx < box[2] && y + dy > box[1] && y + dy < box[3]))

  // 7. 过孔要真的换层：两层各有东西接它（走线或同网络覆铜），否则是多余的。
  for (const [index, via] of board.vias.entries()) {
    const layers = new Set(viaLayers[index])
    if (!bare(via.x, via.y)) for (const pour of board.pours) if (pour.net === via.net) layers.add(pour.layer)
    if (layers.size < 2) add('useless_via', `${via.id}（${via.net}）${at(via.x, via.y)} 只在${layers.size === 0 ? '零' : '一'}层接了东西，没有起到换层的作用`)
  }

  // 8. 连通：每个网络的焊盘都要连成一片（走线、过孔，或同层的同网络覆铜）。
  for (const pour of board.pours) {
    const key = `pour:${pour.layer}`
    const touch = item => { groups.join(key, item); flat.join(`${key}@${pour.layer}`, `${item}@${pour.layer}`) }
    for (const pad of board.pads) if (pad.net === pour.net && padOnLayer(pad, pour.layer) && !bare(pad.x, pad.y)) touch(padKey(pad))
    for (const [index, via] of board.vias.entries()) if (via.net === pour.net && !bare(via.x, via.y)) touch(viaKey(index))
    for (const [index, track] of board.tracks.entries()) if (track.net === pour.net && track.layer === pour.layer && !(bare(track.x1, track.y1) && bare(track.x2, track.y2))) link(index, key, pour.layer)
  }
  const byNet = new Map()
  for (const pad of board.pads) if (pad.net !== '') byNet.set(pad.net, [...(byNet.get(pad.net) ?? []), pad])
  for (const [net, pads] of byNet) {
    if (pads.length < 2) continue
    const islands = new Map()
    for (const pad of pads) {
      const root = groups.find(padKey(pad))
      islands.set(root, [...(islands.get(root) ?? []), pad.id])
    }
    if (islands.size > 1) {
      const parts = [...islands.values()].sort((a, b) => b.length - a.length)
      add('unrouted', `网络 ${net} 没布通，分成 ${parts.length} 片：${parts.map(ids => ids.join('、')).join(' ｜ ')}`)
    }
  }

  // 9. 去耦：芯片接在某个电源网络上，板上又有这个网络对地的电容时，至少一颗要贴着芯片的电源脚（见 pcb-decap.js）。
  if (nets !== undefined) {
    const joined = (pad, { via, pad: other }, layer) => flat.find(`${padKey(pad)}@${layer}`) === flat.find(`${via === undefined ? padKey(other) : viaKey(via)}@${layer}`)
    issues.push(...checkDecaps({ board, nets, rules, padToPoint, joined, waived }))
  }
  // 10. 位号丝印：都显示、朝向一致、不压焊盘和器件、互不重叠、挨着自己的器件。
  //     自己加的文字（texts）除了“挨着器件”，其余一样查，问题的名字以 text_ 开头。
  if (board.labels !== undefined || board.texts !== undefined) {
    const labels = board.labels ?? []
    const labelOfRef = new Map(labels.map(label => [label.ref, label]))
    if (board.labels !== undefined) for (const comp of board.comps) {
      const label = labelOfRef.get(comp.ref)
      if (board.labelsHidden?.has(comp.ref)) {
        if (label !== undefined && label.visible !== false) add('label_shown', `${comp.ref} 的位号定的是不印，编辑器里还显示着`)
        continue
      }
      const stuck = board.labelsUnplaced?.get(comp.ref)
      if (stuck !== undefined) { if (stuck !== '') add('label_no_room', stuck) }
      else if (label === undefined || label.visible === false) add('label_missing', `${comp.ref} 的位号没有显示在${LAYER_FACE[layerOf(comp)].replace('面', '层')}丝印上`)
    }
    const shown = [...labels.filter(label => label.visible !== false), ...(board.texts ?? [])]
    if (nets !== undefined) for (const text of board.texts ?? []) { const wrong = wrongPin(text, board, nets); if (wrong) add('text_wrong_pin', wrong) }
    const nameOf = item => (item.text === undefined ? `${item.ref} 的位号丝印` : `丝印文字“${item.text}”`)
    for (const label of shown) {
      const name = nameOf(label)
      const kind = what => `${label.text === undefined ? 'label' : 'text'}_${what}`
      if (label.rotation !== 0 && label.rotation !== 90) add(kind('direction'), `${name}转了 ${label.rotation}°：只用 0（从下往上看是正的）或 90（从右往左看是正的），整板不出现倒着的字`)
      if (label.size < rules.labelSize - TOL) add(kind('size'), `${name}字号 ${label.size}，小于 ${rules.labelSize}：印出来只有约 ${printedHeight(label.size).toFixed(2)} mm 高，看不清`)
      for (const fault of [...silkFaults(label, board, { rules, boxes }), ...[labelFar(label, board, { rules })].filter(Boolean)]) add(kind(fault.kind), `${name} [${label.box.join(', ')}] ${fault.message}`)
    }
    for (let i = 0; i < shown.length; i++) {
      for (let j = i + 1; j < shown.length; j++) {
        if (layerOf(shown[i]) === layerOf(shown[j]) && boxGap(shown[i].box, shown[j].box) < -TOL) add([shown[i], shown[j]].some(item => item.text !== undefined) ? 'text_overlap' : 'label_overlap', shown[i].text === undefined && shown[j].text === undefined ? `${shown[i].ref} 和 ${shown[j].ref} 的位号丝印叠在一起` : `${nameOf(shown[i])}和${nameOf(shown[j])}叠在一起`)
      }
    }
    // 排成一排的器件：位号在同一侧，并且对齐。
    const SIDE = { above: '上方', below: '下方', left: '左侧', right: '右侧' }
    for (const row of componentRows(board, rules)) {
      const members = row.refs.map(ref => ({ ref, label: labelOfRef.get(ref), comp: board.comps.find(comp => comp.ref === ref) })).filter(member => member.label !== undefined && member.label.visible !== false)
      if (members.length < 2) continue
      const names = row.refs.join('、')
      const sides = members.map(member => labelSide(member.label, member.comp))
      if (sides.includes(undefined)) continue
      if (new Set(sides).size > 1) {
        add('label_row_side', `${names} 排成一排，位号却不在同一侧（${members.map((member, index) => `${member.ref} 在${SIDE[sides[index]]}`).join('，')}）：一排器件的位号放同一侧`)
        continue
      }
      const aligned = labelsAligned(row.direction, members.map(member => member.label))
      if (!aligned) add('label_row_align', `${names} 排成一排，位号没对齐：${row.direction === 'h' ? '横排的位号放在同一条水平线上（文字框下边或中心的 y 相同）' : '竖排的位号左边、中心或右边对齐（x 相同）'}，现在是 ${members.map(member => `${member.ref} ${at((member.label.box[0] + member.label.box[2]) / 2, (member.label.box[1] + member.label.box[3]) / 2)}`).join('，')}`)
    }
  }

  return mergeIssues(issues)
}

/** 把逐段走线和过孔按连通簇分批，每批不超过 limit 个图元；同一簇尽量不拆开。 */
export function batches(board, limit = PCB_RULES.batch) {
  const groups = unionFind()
  const items = [...board.tracks.map((track, index) => ({ kind: 'track', index, track })), ...board.vias.map((via, index) => ({ kind: 'via', index, via }))]
  const key = item => `${item.kind}:${item.index}`
  const spots = new Map()
  const touch = (net, x, y, item) => {
    const spot = `${net}|${Math.round(x * 10)}|${Math.round(y * 10)}`
    if (spots.has(spot)) groups.join(spots.get(spot), key(item))
    else spots.set(spot, key(item))
  }
  for (const item of items) {
    if (item.kind === 'track') { touch(item.track.net, item.track.x1, item.track.y1, item); touch(item.track.net, item.track.x2, item.track.y2, item) } else touch(item.via.net, item.via.x, item.via.y, item)
  }
  const clusters = new Map()
  for (const item of items) clusters.set(groups.find(key(item)), [...(clusters.get(groups.find(key(item))) ?? []), item])
  const out = []
  let current = []
  for (const cluster of clusters.values()) {
    for (let i = 0; i < cluster.length; i += limit) {
      const piece = cluster.slice(i, i + limit)
      if (current.length + piece.length > limit) { out.push(current); current = [] }
      current.push(...piece)
    }
  }
  if (current.length > 0) out.push(current)
  return out.map(batch => ({
    lines: batch.filter(item => item.kind === 'track').map(item => item.track),
    vias: batch.filter(item => item.kind === 'via').map(item => item.via),
  }))
}
