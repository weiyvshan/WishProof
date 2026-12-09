// 原理图画图计划：按功能块排版，块内直接连线，跨块用网络标签，电源、地用符号。
// 只算坐标，不碰编辑器。坐标单位 10 mil，原点在图页左下角，Y 向上；所有坐标落在 5 的格点上。
//
// 实测于 V4.1.126：
// - 器件旋转（画布图元接口，与编辑器界面显示的角度一致）是顺时针，先旋转再水平镜像（x 取反）。
// - 网络名是导线上的名称文字（createNetLabel 落在导线上）。锚点放在引出线外端，
//   横线 0°、竖线 90°，对齐方式取右下（9）或左下（3），文字就在线的上方（竖线在左侧）、与外端对齐。
// - 电源、地符号的锚点就是它的引脚；0° 时地符号朝下、电源符号朝上，180° 反过来；
//   地符号 90° 朝左、270° 朝右；电源符号 270° 朝左、90° 朝右。
// - 文本的锚点在文字左下。
// - 分开创建的导线即使端点重合也不连通（实测），所以一个网络里连在一起的线段放进同一根导线（导线组），
//   每段单独一条两点折线。连接点圆点由编辑器按端点数自动画：没有引脚时 ≥ 3 个线段端点才画，拐角不画。
import { pageGeometry } from './layout.js'

const GRID = 5
const D = { left: [-1, 0], right: [1, 0], top: [0, 1], bottom: [0, -1] }
const OPPOSITE = { left: 'right', right: 'left', top: 'bottom', bottom: 'top' }
const ROT = { 0: [1, 0, 0, 1], 90: [0, 1, -1, 0], 180: [-1, 0, 0, -1], 270: [0, -1, 1, 0] } // 顺时针
const FLAG_TYPE = { power: 'Power', ground: 'Ground', analog_ground: 'AnalogGround' }
const SIDE_FLAG_ROT = { power: { left: 270, right: 90 }, ground: { left: 90, right: 270 } }
const FLAG_STUB = 20
const FLAG_LEN = 30 // 符号本身加网络名沿出线方向的长度

const snap = value => Math.round(value / GRID) * GRID
const same = (a, b) => a[0] === b[0] && a[1] === b[1]
const add = (p, d, k) => [p[0] + d[0] * k, p[1] + d[1] * k]
const key = p => `${p[0]},${p[1]}`

/** 估算文字宽度：汉字按 8，其他字符按 5。 */
export function textWidth(text) {
  return [...String(text)].reduce((width, char) => width + (char.codePointAt(0) > 0x2e7f ? 8 : 5), 0)
}

/** 旋转、镜像后的坐标。 */
export function transform([x, y], rotation = 0, mirror = false) {
  const [a, b, c, d] = ROT[rotation]
  const X = a * x + b * y
  return [(mirror ? -X : X) + 0, c * x + d * y + 0] // + 0 把 -0 变成 0
}

function sideOf([dx, dy]) {
  if (dx < 0) return 'left'
  if (dx > 0) return 'right'
  return dy > 0 ? 'top' : 'bottom'
}

/** 符号按旋转、镜像摆好后的外形和引脚（相对锚点）。 */
export function placedShape(symbol, rotation = 0, mirror = false) {
  const corners = [[symbol.bbox.minX, symbol.bbox.minY], [symbol.bbox.maxX, symbol.bbox.maxY]].map(p => transform(p, rotation, mirror))
  const bbox = {
    minX: Math.min(corners[0][0], corners[1][0]),
    maxX: Math.max(corners[0][0], corners[1][0]),
    minY: Math.min(corners[0][1], corners[1][1]),
    maxY: Math.max(corners[0][1], corners[1][1]),
  }
  const pins = new Map(symbol.pins.map(pin => [pin.number, {
    number: pin.number,
    name: pin.name,
    at: transform([pin.x, pin.y], rotation, mirror),
    side: sideOf(transform(D[pin.side] ?? [0, 0], rotation, mirror)),
  }]))
  return { bbox, pins }
}

// ---- 几何判断 ----

function between(v, a, b) {
  return v >= Math.min(a, b) && v <= Math.max(a, b)
}

/** 点在线段上（含端点）。线段都是横的或竖的。 */
function onSegment(p, [a, b]) {
  if (a[0] === b[0]) return p[0] === a[0] && between(p[1], a[1], b[1])
  return p[1] === a[1] && between(p[0], a[0], b[0])
}

const inside = (p, seg) => onSegment(p, seg) && !same(p, seg[0]) && !same(p, seg[1])

/** 线段穿过矩形内部或沿着矩形的边走（从边上垂直引出不算）。 */
function crossesRect([a, b], r) {
  if (a[1] === b[1]) return a[1] >= r.minY && a[1] <= r.maxY && Math.max(Math.min(a[0], b[0]), r.minX) < Math.min(Math.max(a[0], b[0]), r.maxX)
  return a[0] >= r.minX && a[0] <= r.maxX && Math.max(Math.min(a[1], b[1]), r.minY) < Math.min(Math.max(a[1], b[1]), r.maxY)
}

const rectsOverlap = (a, b) => a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY

/** 两条线段共线且有重叠的一段。 */
function overlaps([a, b], [c, d]) {
  if (a[1] === b[1] && c[1] === d[1] && a[1] === c[1] && a[0] !== b[0] && c[0] !== d[0]) {
    return Math.max(Math.min(a[0], b[0]), Math.min(c[0], d[0])) < Math.min(Math.max(a[0], b[0]), Math.max(c[0], d[0]))
  }
  if (a[0] === b[0] && c[0] === d[0] && a[0] === c[0] && a[1] !== b[1] && c[1] !== d[1]) {
    return Math.max(Math.min(a[1], b[1]), Math.min(c[1], d[1])) < Math.min(Math.max(a[1], b[1]), Math.max(c[1], d[1]))
  }
  return false
}

/** 一横一竖两条线段在彼此内部相交。 */
function crosses(s, t) {
  const hs = s[0][1] === s[1][1]
  const ht = t[0][1] === t[1][1]
  if (hs === ht) return false
  const [h, v] = hs ? [s, t] : [t, s]
  const p = [v[0][0], h[0][1]]
  return inside(p, h) && inside(p, v)
}

// ---- 一个功能块里的图 ----

class Sheet {
  constructor() {
    this.rects = [] // 器件外形、文字、符号占的地方
    this.pins = [] // {at, net, ref}
    this.segs = [] // {seg: [a, b], net}
    this.labels = []
    this.flags = []
    this.texts = []
    this.attrs = new Map() // 位号 → {designator: [x, y], name: [x, y]}
    this.warnings = []
  }

  /** 新线段能不能画：不穿器件和文字，不碰别的网络，不和同网络的线重叠或交叉。 */
  free(seg, net) {
    if (same(seg[0], seg[1])) return false
    if (this.rects.some(r => crossesRect(seg, r))) return false
    for (const pin of this.pins) {
      if (pin.net !== net && onSegment(pin.at, seg)) return false
      if (pin.net === net && inside(pin.at, seg)) return false
    }
    for (const other of this.segs) {
      if (overlaps(seg, other.seg)) return false
      if (other.net !== net) {
        if (seg.some(p => onSegment(p, other.seg)) || other.seg.some(p => onSegment(p, seg))) return false
      } else {
        if (other.seg.some(p => inside(p, seg))) return false
        if (crosses(seg, other.seg)) return false
      }
    }
    return true
  }

  boxFree(box) {
    return !this.rects.some(r => rectsOverlap(r, box)) && !this.segs.some(s => crossesRect(s.seg, box))
  }

  /** 画一段线；终点落在同网络线段中间时把那段拆开，让连接点有端点。 */
  wire(seg, net) {
    for (const end of seg) {
      const hit = this.segs.find(other => other.net === net && inside(end, other.seg))
      if (hit !== undefined) {
        this.segs.splice(this.segs.indexOf(hit), 1, { seg: [hit.seg[0], end], net }, { seg: [end, hit.seg[1]], net })
      }
    }
    this.segs.push({ seg, net })
  }

  bounds() {
    const xs = []
    const ys = []
    for (const r of this.rects) { xs.push(r.minX, r.maxX); ys.push(r.minY, r.maxY) }
    for (const s of this.segs) for (const p of s.seg) { xs.push(p[0]); ys.push(p[1]) }
    return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) }
  }
}

const ALIGN = { LEFT_BOTTOM: 3, RIGHT_BOTTOM: 9 }

/** 网络标签：短线从引脚向外引，文字在线的上方（竖线在左侧），与外端对齐。 */
function labelPlan(net, pin) {
  const width = textWidth(net)
  const length = Math.max(30, Math.ceil((width + 20) / 10) * 10)
  const end = add(pin.at, D[pin.side], length)
  const [x, y] = end
  const label = (rotation, align) => ({ net, x, y, rotation, align })
  switch (pin.side) {
    case 'right': return { seg: [pin.at, end], label: label(0, ALIGN.RIGHT_BOTTOM), box: { minX: x - width, maxX: x, minY: y, maxY: y + 10 } }
    case 'left': return { seg: [pin.at, end], label: label(0, ALIGN.LEFT_BOTTOM), box: { minX: x, maxX: x + width, minY: y, maxY: y + 10 } }
    case 'top': return { seg: [pin.at, end], label: label(90, ALIGN.RIGHT_BOTTOM), box: { minX: x - 10, maxX: x, minY: y - width, maxY: y } }
    default: return { seg: [pin.at, end], label: label(90, ALIGN.LEFT_BOTTOM), box: { minX: x - 10, maxX: x, minY: y, maxY: y + width } }
  }
}

function flagBox(at, dir, net) {
  // 横放时网络名顺着线写在符号外侧，只算符号本身的宽度。
  const half = dir === 'left' || dir === 'right' ? 9 : Math.max(12, textWidth(net) / 2 + 2)
  const far = add(at, D[dir], FLAG_LEN)
  return dir === 'left' || dir === 'right'
    ? { minX: Math.min(at[0], far[0]), maxX: Math.max(at[0], far[0]), minY: at[1] - half, maxY: at[1] + half }
    : { minX: at[0] - half, maxX: at[0] + half, minY: Math.min(at[1], far[1]), maxY: Math.max(at[1], far[1]) }
}

/** 符号朝向：地朝下、电源朝上；朝向与默认相反时转 180°，横放时按左右取角度。 */
function flagRotation(kind, dir) {
  const group = kind === 'power' ? 'power' : 'ground'
  const want = group === 'power' ? 'top' : 'bottom'
  if (dir === want) return 0
  if (dir === OPPOSITE[want]) return 180
  return SIDE_FLAG_ROT[group][dir]
}

/** 试几种画法，返回第一种放得下的：{segs, at, dir}。loose 时只要求不碰别的线，不管挤不挤。 */
function tryFlag(sheet, net, options, { loose = false } = {}) {
  for (const option of options) {
    if (option.segs.every(seg => sheet.free(seg, net)) && (loose || sheet.boxFree(flagBox(option.at, option.dir, net)))) return option
  }
  return undefined
}

function commitFlag(sheet, net, kind, option) {
  for (const seg of option.segs) sheet.wire(seg, net)
  sheet.flags.push({ type: FLAG_TYPE[kind], net, x: option.at[0], y: option.at[1], rotation: flagRotation(kind, option.dir) })
  sheet.rects.push(flagBox(option.at, option.dir, net))
}

/**
 * 单个引脚接电源或地符号：顺着引脚出去一段，横向引脚再拐向符号该朝的方向。
 * 拐弯那一侧紧挨着别的引出线时（引脚间距只有 20），拐过去会碰上，这时符号直接横放在线端。
 */
function singleFlag(sheet, net, kind, pin, neighbors) {
  const want = kind === 'power' ? 'top' : 'bottom'
  const d = D[pin.side]
  const straight = []
  for (const k of [FLAG_STUB, FLAG_STUB + 10, FLAG_STUB + 20, FLAG_STUB + 40]) straight.push({ segs: [[pin.at, add(pin.at, d, k)]], at: add(pin.at, d, k), dir: pin.side })
  let options = straight
  if (pin.side !== want && pin.side !== OPPOSITE[want]) {
    const bent = []
    for (const k of [FLAG_STUB, FLAG_STUB + 10, FLAG_STUB + 20]) {
      const a = add(pin.at, d, k)
      const b = add(a, D[want], FLAG_STUB)
      bent.push({ segs: [[pin.at, a], [a, b]], at: b, dir: want })
    }
    const sideways = straight
    const crowded = neighbors.some(other => other.at[0] === pin.at[0] && (other.at[1] - pin.at[1]) * D[want][1] > 0 && Math.abs(other.at[1] - pin.at[1]) <= 30)
    // 挤的时候，最上面的地引脚往上拐、用朝上的地符号，比横放的符号好看；电源符号不倒过来画。
    const away = OPPOSITE[want]
    const outermost = !neighbors.some(other => other.at[0] === pin.at[0] && (other.at[1] - pin.at[1]) * D[away][1] > 0)
    const flipped = []
    if (crowded && outermost && kind !== 'power') {
      for (const k of [FLAG_STUB, FLAG_STUB + 10, FLAG_STUB + 20]) {
        const a = add(pin.at, d, k)
        const b = add(a, D[away], FLAG_STUB / 2)
        flipped.push({ segs: [[pin.at, a], [a, b]], at: b, dir: away })
      }
    }
    options = crowded ? [...flipped, ...sideways, ...bent] : [...bent, ...sideways]
  }
  let chosen = tryFlag(sheet, net, options)
  if (chosen === undefined) {
    chosen = tryFlag(sheet, net, options, { loose: true }) ?? options[0]
    sheet.warnings.push(`${pin.ref}.${pin.number} 的 ${net} 符号和别的东西挤在一起`)
  }
  commitFlag(sheet, net, kind, chosen)
}

/** 同一侧相邻的几个引脚接同一个电源或地：线端并成一排，只放一个符号。 */
function runFlag(sheet, net, kind, run) {
  const side = run[0].side
  const d = D[side]
  const want = kind === 'power' ? 'top' : 'bottom'
  // 竖排的引脚：汇流线离引脚越近越好，碰到别的线或符号就往外让。
  const stubs = side === 'left' || side === 'right' ? [20, 25, 30, 35, 40, 45, 50, 55, 60] : [FLAG_STUB]
  const options = stubs.map(stub => {
    const ends = run.map(pin => add(pin.at, d, stub))
    const segs = run.map((pin, i) => [pin.at, ends[i]])
    for (let i = 1; i < ends.length; i++) segs.push([ends[i - 1], ends[i]])
    if (side === 'left' || side === 'right') {
      const extreme = ends.reduce((best, p) => (want === 'top' ? p[1] > best[1] : p[1] < best[1]) ? p : best)
      const tip = add(extreme, D[want], FLAG_STUB)
      return { segs: [...segs, [extreme, tip]], at: tip, dir: want }
    }
    const mid = ends[Math.floor((ends.length - 1) / 2)]
    const tip = add(mid, d, FLAG_STUB)
    return { segs: [...segs, [mid, tip]], at: tip, dir: side }
  })
  const option = tryFlag(sheet, net, options)
  if (option === undefined) return false
  commitFlag(sheet, net, kind, option)
  return true
}

/**
 * 几个器件上朝同一方向的同网络引脚：各自引到同一高度，用一条横线连起来，中间那根再伸出去放一个符号。
 * 放不下返回 false，交给逐个引脚的画法。
 */
function busFlag(sheet, net, kind, cluster, pinCount) {
  const want = kind === 'power' ? 'top' : 'bottom'
  const sign = D[want][1]
  const busY = sign > 0 ? Math.max(...cluster.map(pin => pin.at[1])) + FLAG_STUB : Math.min(...cluster.map(pin => pin.at[1])) - FLAG_STUB
  const xs = cluster.map(pin => pin.at[0])
  const segs = []
  for (const pin of cluster) segs.push([pin.at, [pin.at[0], busY]])
  for (let i = 1; i < xs.length; i++) if (xs[i] !== xs[i - 1]) segs.push([[xs[i - 1], busY], [xs[i], busY]])
  // 符号放在横线靠芯片那一端的引脚正上方，接成 T 形（放在中间引脚上方会成十字交叉，编辑器不让画）。
  const size = pin => pinCount.get(pin.ref) ?? 0
  const first = cluster[0]
  const last = cluster.at(-1)
  const x = size(last) >= size(first) ? last.at[0] : first.at[0]
  const tip = [x, busY + sign * FLAG_STUB]
  const option = { segs: [...segs, [[x, busY], tip]], at: tip, dir: want }
  if (tryFlag(sheet, net, [option]) === undefined) return false
  commitFlag(sheet, net, kind, option)
  return true
}

/** 一个引脚接进同网络已经连好的那部分（tree）：先顺着引脚出去，再至多拐两次。返回线段或 undefined。 */
function route(sheet, net, pin, tree) {
  const d = D[pin.side]
  const targets = []
  for (const member of tree.pins) {
    if (sheet.segs.some(s => s.net === net && s.seg.some(p => same(p, member.at)))) continue
    for (const k of [0, 10, 20, 30, 40]) targets.push({ at: add(member.at, D[member.side], k), tail: k === 0 ? undefined : [add(member.at, D[member.side], k), member.at], into: k === 0 ? member : undefined })
  }
  for (const s of sheet.segs) {
    if (s.net !== net) continue
    const [a, b] = s.seg
    const horizontal = a[1] === b[1]
    const from = horizontal ? Math.min(a[0], b[0]) : Math.min(a[1], b[1])
    const to = horizontal ? Math.max(a[0], b[0]) : Math.max(a[1], b[1])
    for (let v = from; v <= to; v += GRID) {
      const at = horizontal ? [v, a[1]] : [a[0], v]
      if (!sheet.pins.some(p => same(p.at, at))) targets.push({ at })
    }
  }
  // 已经有三根线交汇的点不能再接，否则成十字交叉。
  const usedX = new Set(sheet.segs.filter(s => s.net === net && s.seg[0][0] === s.seg[1][0]).map(s => s.seg[0][0]))
  const usedY = new Set(sheet.segs.filter(s => s.net === net && s.seg[0][1] === s.seg[1][1]).map(s => s.seg[0][1]))
  let best
  for (const target of targets) {
    const t = target.at
    if (degree(sheet, t) >= 3) continue
    const paths = []
    for (const k of [10, 20, 30, 40, 50, 60]) {
      const q = add(pin.at, d, k)
      paths.push([pin.at, q, [t[0], q[1]], t], [pin.at, q, [q[0], t[1]], t])
    }
    // 目标正好在引脚的出线方向上：直接拉过去。
    const dx = t[0] - pin.at[0]
    const dy = t[1] - pin.at[1]
    if ((dx === 0 || dy === 0) && dx * d[0] + dy * d[1] > 0) paths.push([pin.at, t])
    for (const raw of paths) {
      const points = simplify(target.tail ? [...raw, target.tail[1]] : raw)
      if (points === undefined) continue
      const segs = points.slice(1).map((p, i) => [points[i], p])
      const first = segs[0]
      if (sideOf([first[1][0] - first[0][0], first[1][1] - first[0][1]]) !== pin.side) continue
      const into = target.into ?? (target.tail ? tree.pins.find(m => same(m.at, target.tail[1])) : undefined)
      if (into !== undefined) {
        const last = segs.at(-1)
        if (sideOf([last[0][0] - last[1][0], last[0][1] - last[1][1]]) !== into.side) continue
      }
      const length = segs.reduce((sum, [a, b]) => sum + Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]), 0)
      const crossings = segs.reduce((n, seg) => n + sheet.segs.filter(other => other.net !== net && crosses(seg, other.seg)).length, 0)
      // 能顺着同网络已有的线走就不另起一根平行线（例如侧挂电阻那一竖直接当汇流线）。
      const fresh = segs.slice(1).filter(([a, b]) => (a[0] === b[0] ? !usedX.has(a[0]) : !usedY.has(a[1]))).length
      const cost = length + 20 * (segs.length - 1) + 40 * crossings + 25 * fresh
      if (best !== undefined && cost >= best.cost) continue
      if (!segs.every(seg => sheet.free(seg, net))) continue
      // 中途不能碰到同网络已有的线，只有终点可以。
      if (points.slice(0, -1).some(p => sheet.segs.some(s => s.net === net && onSegment(p, s.seg)))) continue
      best = { cost, segs }
    }
  }
  return best?.segs
}

/** 去掉重复点和共线的中间点；出现折返时返回 undefined。 */
function simplify(points) {
  const out = []
  for (const p of points) if (out.length === 0 || !same(out.at(-1), p)) out.push(p)
  for (let i = 1; i < out.length - 1;) {
    const [a, b, c] = [out[i - 1], out[i], out[i + 1]]
    if ((a[0] === b[0] && b[0] === c[0]) || (a[1] === b[1] && b[1] === c[1])) {
      if ((b[0] - a[0]) * (c[0] - b[0]) < 0 || (b[1] - a[1]) * (c[1] - b[1]) < 0) return undefined
      out.splice(i, 1)
    } else i += 1
  }
  if (out.length < 2) return undefined
  for (let i = 1; i < out.length; i++) if (out[i][0] !== out[i - 1][0] && out[i][1] !== out[i - 1][1]) return undefined
  return out
}

const ATTR_CHAR = 6 // 位号、型号文字每个字符约 6，字高约 8（V4.1.126 默认字号实测）
const ATTR_HEIGHT = 8

/**
 * 位号和型号文字的位置（文字左下角）：位号优先放左上，型号优先放左下；压到线、符号、标签时沿上下两排左右挪，
 * 可以略伸出器件外形 20。返回 {designator: [x, y], name: [x, y]}，放不下返回 undefined。
 */
function placeAttributes(sheet, [x0, y0], bbox, designator, name) {
  const box = { minX: x0 + bbox.minX, maxX: x0 + bbox.maxX, minY: y0 + bbox.minY, maxY: y0 + bbox.maxY }
  const rows = { top: box.maxY + 3, bottom: box.minY - 3 - ATTR_HEIGHT }
  const candidates = (text, preferred) => {
    const width = textWidth(text) / 5 * ATTR_CHAR
    const out = []
    for (const [row, y] of Object.entries(rows)) {
      for (let x = box.minX; x <= box.maxX - width + 20; x += GRID) {
        const rect = { minX: x, maxX: x + width, minY: y, maxY: y + ATTR_HEIGHT }
        if (sheet.boxFree(rect)) out.push({ at: [snap(x), snap(y)], rect, score: (row === preferred ? 0 : 1000) + x - box.minX })
      }
    }
    return out.sort((a, b) => a.score - b.score)
  }
  let best
  for (const d of candidates(designator, 'top')) {
    for (const n of candidates(name, 'bottom')) {
      if (rectsOverlap(d.rect, n.rect)) continue
      if (best === undefined || d.score + n.score < best.score) best = { score: d.score + n.score, d, n }
      break
    }
  }
  if (best === undefined) return undefined
  sheet.rects.push(best.d.rect, best.n.rect)
  return { designator: best.d.at, name: best.n.at }
}

/** 一个点上已经接了几根线：线端算 1，从中间穿过算 2。 */
function degree(sheet, p) {
  return sheet.segs.reduce((n, s) => n + (s.seg.some(q => same(q, p)) ? 1 : inside(p, s.seg) ? 2 : 0), 0)
}

/**
 * 在已经连好的线上找一处引出标签：拐角、线端顺着延长，或线中间垂直引出成 T 形；不从引脚上引，不成十字。
 * directions 按优先顺序；同一方向里先用拐角和线端，再取最靠外的点。返回 labelPlan 的结果或 undefined。
 */
function labelLeg(sheet, net, directions) {
  const candidates = []
  for (const s of sheet.segs) {
    if (s.net !== net) continue
    const [a, b] = s.seg
    const horizontal = a[1] === b[1]
    const from = horizontal ? Math.min(a[0], b[0]) : Math.min(a[1], b[1])
    const to = horizontal ? Math.max(a[0], b[0]) : Math.max(a[1], b[1])
    for (let v = from; v <= to; v += GRID) {
      const at = horizontal ? [v, a[1]] : [a[0], v]
      if (sheet.pins.some(p => same(p.at, at))) continue
      const deg = degree(sheet, at)
      if (deg >= 3) continue
      const end = v === from || v === to
      for (const dir of directions) {
        const d = D[dir]
        // 不能沿着已有的线往回走。
        if (sheet.segs.some(o => o.net === net && (o.seg.some(q => same(q, at)) || inside(at, o.seg)) && onSegment(add(at, d, GRID), o.seg))) continue
        candidates.push({ at, dir, rank: directions.indexOf(dir), corner: end ? 0 : 1 })
      }
    }
  }
  const outward = c => (c.dir === 'left' ? c.at[0] : c.dir === 'right' ? -c.at[0] : c.dir === 'top' ? -c.at[1] : c.at[1])
  candidates.sort((x, y) => x.rank - y.rank || x.corner - y.corner || outward(x) - outward(y))
  for (const c of candidates) {
    const plan = labelPlan(net, { at: c.at, side: c.dir })
    if (sheet.free(plan.seg, net) && sheet.boxFree(plan.box)) return plan
  }
  return undefined
}

/** 单个引脚放网络标签；挤的时候照放并记一条提醒。 */
function labelPin(sheet, net, pin) {
  const plan = labelPlan(net, pin)
  if (!sheet.free(plan.seg, net) || !sheet.boxFree(plan.box)) sheet.warnings.push(`${pin.ref}.${pin.number} 的网络标签 ${net} 和别的东西挤在一起`)
  sheet.wire(plan.seg, net)
  sheet.labels.push(plan.label)
  sheet.rects.push(plan.box)
}

// ---- 引脚的画法和每边要留的空间 ----

function treatment(pinRef, context) {
  const net = context.netOf.get(pinRef)
  if (net === undefined) return { kind: 'nc' }
  if (net.kind !== 'signal') return { kind: 'flag', net }
  const [ref] = pinRef.split('.')
  const here = net.pins.filter(p => context.blockOf.get(p.split('.')[0]) === context.blockOf.get(ref))
  return here.length >= 2 ? { kind: 'wire', net } : { kind: 'label', net }
}

function need(how, side, crowded) {
  // 横向引脚上的符号：拐弯时只占出线那一段；挨着别的引出线时符号横放，要留出整个符号的长度。
  if (how.kind === 'flag') return side === 'left' || side === 'right' ? (crowded ? FLAG_STUB + FLAG_LEN + 5 : FLAG_STUB + 15) : FLAG_STUB + FLAG_LEN
  if (how.kind === 'label') return Math.max(30, Math.ceil((textWidth(how.net.name) + 20) / 10) * 10) + 10
  if (how.kind === 'wire') return 15
  return 5
}

function sideNeeds(ref, shape, context) {
  const needs = { left: 10, right: 10, top: 10, bottom: 10 }
  const pins = [...shape.pins.values()]
  for (const pin of pins) {
    const how = treatment(`${ref}.${pin.number}`, context)
    let crowded = false
    if (how.kind === 'flag' && (pin.side === 'left' || pin.side === 'right')) {
      const down = how.net.kind === 'power' ? 1 : -1
      crowded = pins.some(other => other !== pin && other.side === pin.side && treatment(`${ref}.${other.number}`, context).kind !== 'nc'
        && (other.at[1] - pin.at[1]) * down > 0 && Math.abs(other.at[1] - pin.at[1]) <= 30
        && context.netOf.get(`${ref}.${other.number}`) !== how.net)
    }
    needs[pin.side] = Math.max(needs[pin.side], need(how, pin.side, crowded))
  }
  return needs
}

/** 两个引脚是不是在同一功能块里用线直接相连的同一网络。 */
function wired(a, b, context) {
  const how = treatment(a, context)
  return how.kind === 'wire' && context.netOf.get(b) === how.net
}

// ---- 功能块 ----

/** 块内按行摆器件：行从上到下，行内从左到右；能对齐的引脚尽量对齐，让连线是直的。返回锚点（块内坐标）。 */
function placeBlock(block, context) {
  const at = new Map()
  const absolute = (ref, pin) => add(at.get(ref), pin.at, 1)
  let top = 0
  for (const row of block.rows) {
    const items = row.map(ref => ({ ref, shape: context.shapes.get(ref), needs: sideNeeds(ref, context.shapes.get(ref), context) }))
    const height = Math.max(...items.map(({ shape, needs }) => needs.top + shape.bbox.maxY - shape.bbox.minY + needs.bottom))
    const center = top - height / 2
    let cursor = 0
    const placedInRow = []
    for (const item of items) {
      const { shape, needs, ref } = item
      let x = snap(cursor + needs.left - shape.bbox.minX)
      let y = snap(center - (shape.bbox.minY + shape.bbox.maxY) / 2)
      // 竖向对齐：本器件顶边的引脚和上面几行器件底边的引脚直接相连时，左右挪到正下方。
      for (const pin of shape.pins.values()) {
        if (pin.side !== 'top') continue
        for (const [other, pos] of at) {
          if (placedInRow.includes(other)) continue
          for (const up of context.shapes.get(other).pins.values()) {
            if (up.side !== 'bottom' || !wired(`${ref}.${pin.number}`, `${other}.${up.number}`, context)) continue
            const aligned = pos[0] + up.at[0] - pin.at[0]
            if (aligned >= x) x = aligned
          }
        }
      }
      // 横向对齐：本器件左边的引脚和同一行前面器件右边的引脚直接相连时，上下挪到同一高度。
      let aligned = false
      for (const pin of shape.pins.values()) {
        if (aligned || pin.side !== 'left') continue
        for (const other of placedInRow) {
          const left = context.shapes.get(other)
          const hit = [...left.pins.values()].find(p => p.side === 'right' && wired(`${ref}.${pin.number}`, `${other}.${p.number}`, context))
          if (hit === undefined) continue
          const candidate = absolute(other, hit)[1] - pin.at[1]
          if (candidate + shape.bbox.maxY + needs.top <= top) { y = candidate; aligned = true }
          break
        }
      }
      at.set(ref, [x, y])
      placedInRow.push(ref)
      cursor = x + shape.bbox.maxX + needs.right
    }
    // 侧挂的竖放器件（上拉、下拉、定时电阻）：顶端引脚接旁边芯片的引脚时挂在那条线下方，底端引脚接时立在那条线上方，
    // 这样芯片引脚水平引出、拐一下就进器件，不绕圈。
    for (const { ref, shape, needs } of items) {
      const pins = [...shape.pins.values()]
      if (pins.length !== 2 || pins.some(pin => pin.side === 'left' || pin.side === 'right')) continue
      const [x] = at.get(ref)
      let best
      for (const pin of pins) {
        for (const other of placedInRow) {
          if (other === ref) continue
          const facing = at.get(other)[0] > x ? 'left' : 'right'
          for (const p of context.shapes.get(other).pins.values()) {
            if (p.side !== facing || !wired(`${ref}.${pin.number}`, `${other}.${p.number}`, context)) continue
            const lineY = absolute(other, p)[1]
            const y = pin.side === 'top' ? lineY - FLAG_STUB - pin.at[1] : lineY + FLAG_STUB - pin.at[1]
            // 挂在下方取最低的那条线，立在上方取最高的那条线，免得线从器件身上穿过。
            if (best === undefined || (pin.side === 'top' ? y < best : y > best)) best = y
          }
        }
      }
      if (best === undefined) continue
      if (top < 0 && best + shape.bbox.maxY + needs.top > top) continue // 上面还有一排，不能顶上去
      at.set(ref, [x, snap(best)])
    }
    top = Math.min(...items.map(({ ref, shape, needs }) => at.get(ref)[1] + shape.bbox.minY - needs.bottom))
  }
  return at
}

function drawBlock(block, index, context) {
  const sheet = new Sheet()
  const at = placeBlock(block, context)
  const refs = block.rows.flat()
  const pinsOf = new Map()
  for (const ref of refs) {
    const shape = context.shapes.get(ref)
    const [x, y] = at.get(ref)
    sheet.rects.push({ minX: x + shape.bbox.minX, maxX: x + shape.bbox.maxX, minY: y + shape.bbox.minY, maxY: y + shape.bbox.maxY })
    for (const pin of shape.pins.values()) {
      const placed = { ...pin, ref, at: [x + pin.at[0], y + pin.at[1]] }
      pinsOf.set(`${ref}.${pin.number}`, placed)
      sheet.pins.push({ at: placed.at, net: context.netOf.get(`${ref}.${pin.number}`)?.name ?? `nc:${ref}.${pin.number}`, ref })
    }
  }

  // 1. 电源和地：几个器件上朝同一方向（电源朝上、地朝下）、离得近的同网络引脚用一条横线连起来共用一个符号；
  //    同一侧相邻的同网络引脚并成一排；其余每个引脚一个符号。
  const handled = new Set()
  const pinCount = new Map(refs.map(ref => [ref, context.shapes.get(ref).pins.size]))
  for (const net of context.nets) {
    if (net.kind === 'signal') continue
    const want = net.kind === 'power' ? 'top' : 'bottom'
    const facing = net.pins.filter(p => refs.includes(p.split('.')[0])).map(p => pinsOf.get(p)).filter(pin => pin.side === want)
      .sort((a, b) => a.at[0] - b.at[0])
    const clusters = []
    for (const pin of facing) {
      const last = clusters.at(-1)
      if (last !== undefined && pin.at[0] - last.at(-1).at[0] <= 120) last.push(pin)
      else clusters.push([pin])
    }
    for (const cluster of clusters) {
      if (new Set(cluster.map(pin => pin.ref)).size < 2) continue
      if (busFlag(sheet, net.name, net.kind, cluster, pinCount)) for (const pin of cluster) handled.add(`${pin.ref}.${pin.number}`)
    }
  }
  for (const ref of refs) {
    const shape = context.shapes.get(ref)
    for (const side of Object.keys(D)) {
      const along = side === 'left' || side === 'right' ? 1 : 0
      const onSide = [...shape.pins.values()]
        .filter(pin => pin.side === side && treatment(`${ref}.${pin.number}`, context).kind !== 'nc' && !handled.has(`${ref}.${pin.number}`))
        .map(pin => pinsOf.get(`${ref}.${pin.number}`))
        .sort((a, b) => a.at[along] - b.at[along])
      const runs = []
      for (let i = 0; i < onSide.length;) {
        const how = treatment(`${ref}.${onSide[i].number}`, context)
        let j = i + 1
        if (how.kind === 'flag') {
          while (j < onSide.length && context.netOf.get(`${ref}.${onSide[j].number}`) === how.net) j += 1
          runs.push({ net: how.net, pins: onSide.slice(i, j) })
        }
        i = j
      }
      // 单个引脚先放（两端的引脚可能要向外拐），并成一排的再找让得开的位置。
      runs.sort((a, b) => (a.pins.length > 1) - (b.pins.length > 1))
      for (const { net, pins } of runs) {
        if (pins.length < 2 || !runFlag(sheet, net.name, net.kind, pins)) {
          for (const pin of pins) singleFlag(sheet, net.name, net.kind, pin, onSide.filter(other => other !== pin))
        }
      }
    }
  }

  // 2. 块内直接相连的信号网络：跨块的先引出一段带标签的线，其余引脚逐个接进来；接不进去就整组改用标签。
  const groups = []
  for (const net of context.nets) {
    if (net.kind !== 'signal') continue
    const here = net.pins.filter(p => context.blockOf.get(p.split('.')[0]) === index)
    if (here.length >= 2) groups.push({ net, pins: here.map(p => pinsOf.get(p)) })
  }
  groups.sort((a, b) => a.pins.length - b.pins.length)
  const center = sheet.bounds()
  const middle = (center.minX + center.maxX) / 2
  for (const { net, pins } of groups) {
    const spans = net.pins.some(p => context.blockOf.get(p.split('.')[0]) !== index)
    const before = { segs: sheet.segs.length, labels: sheet.labels.length, rects: sheet.rects.length }
    const tree = { pins: [] }
    let rest = [...pins]
    // 从两脚器件（侧挂的电阻、电容）的引脚连起，它那一竖就成了汇流线，芯片引脚水平接进来。
    const twoPin = pin => context.shapes.get(pin.ref).pins.size === 2 ? 0 : 1
    const first = [...rest].sort((a, b) => twoPin(a) - twoPin(b) || Math.abs(a.at[0] - middle) - Math.abs(b.at[0] - middle))[0]
    tree.pins.push(first)
    rest = rest.filter(pin => pin !== first)
    let failed = false
    while (rest.length > 0) {
      const distance = pin => Math.min(...tree.pins.map(m => Math.abs(m.at[0] - pin.at[0]) + Math.abs(m.at[1] - pin.at[1])))
      rest.sort((a, b) => distance(a) - distance(b))
      const pin = rest.shift()
      const segs = route(sheet, net.name, pin, tree)
      if (segs === undefined) { failed = true; break }
      for (const seg of segs) sheet.wire(seg, net.name)
      tree.pins.push(pin)
    }
    if (!failed && spans) {
      // 跨块的网络：连好之后从拐角或 T 点再引出一段线放标签，优先水平、朝其他块所在的方向。
      const others = net.pins.map(p => context.blockOf.get(p.split('.')[0])).filter(b => b !== index)
      const toward = others.some(b => b < index) ? 'left' : 'right'
      const leg = labelLeg(sheet, net.name, [toward, OPPOSITE[toward], 'top', 'bottom'])
      if (leg === undefined) failed = true
      else {
        sheet.wire(leg.seg, net.name)
        sheet.labels.push(leg.label)
        sheet.rects.push(leg.box)
      }
    }
    if (failed) {
      sheet.segs.length = before.segs
      sheet.labels.length = before.labels
      sheet.rects.length = before.rects
      for (const pin of pins) labelPin(sheet, net.name, pin)
      sheet.warnings.push(`${block.name} 里 ${net.name} 连不成直线，改用网络标签`)
    }
  }

  // 3. 块内只有一个引脚的信号网络：网络标签。
  for (const [pinRef, pin] of pinsOf) {
    if (treatment(pinRef, context).kind === 'label') labelPin(sheet, context.netOf.get(pinRef).name, pin)
  }

  // 4. 芯片的位号和型号文字：放在器件上方或下方，避开导线、符号和标签。
  for (const ref of refs) {
    const shape = context.shapes.get(ref)
    if (shape.pins.size <= 2) continue // 两脚器件的文字在侧面，编辑器默认的位置就不挡线
    const placed = placeAttributes(sheet, at.get(ref), shape.bbox, ref, context.names.get(ref))
    if (placed === undefined) sheet.warnings.push(`${ref} 的位号、型号文字找不到不压线的位置`)
    else sheet.attrs.set(ref, placed)
  }

  // 块的主轴：最大那个器件的水平中线。同一排的块按主轴对齐，主信号就在一条水平线上。
  const main = refs.map(ref => ({ ref, box: context.shapes.get(ref).bbox }))
    .sort((a, b) => (b.box.maxX - b.box.minX) * (b.box.maxY - b.box.minY) - (a.box.maxX - a.box.minX) * (a.box.maxY - a.box.minY))[0]
  const axis = at.get(main.ref)[1] + (main.box.minY + main.box.maxY) / 2
  return { sheet, at, axis }
}

// ---- 整页构图 ----

const FRAME_GAP = 10 // 框与框之间的空
const FRAME_PAD = 15 // 框边到里面的器件、文字
const LINE = 15 // 框内文字的行距
const TITLE_GAP = 30 // 最下一行公式和右下角标题之间至少留的空

/** 一个块的框里要放什么、自然大小是多少。 */
function frameShape(block) {
  const { bounds, notes, formulas, title } = block
  const top = notes.length > 0 ? notes.length * LINE + 10 : 0
  const bottom = Math.max(formulas.length, 1) * LINE + 10
  const width = Math.max(
    bounds.maxX - bounds.minX,
    ...notes.map(textWidth),
    ...formulas.slice(1).map(textWidth),
    (formulas.length > 0 ? textWidth(formulas[0]) + TITLE_GAP : 0) + textWidth(title),
  ) + 2 * FRAME_PAD
  const height = bounds.maxY - bounds.minY + top + bottom + 2 * FRAME_PAD
  return { top, bottom, width, height }
}

/** 按顺序把块分成几排，每排的自然宽度不超过 limit（最后一排可以另给 lastLimit）。 */
function groupRows(shapes, limit, lastLimit = limit) {
  const rows = []
  // 最后一排从后往前取，取到放不下为止；其余从前往后排。
  const last = []
  let used = -FRAME_GAP
  for (let i = shapes.length - 1; i >= 0; i--) {
    if (used + FRAME_GAP + shapes[i].width > lastLimit) break
    used += FRAME_GAP + shapes[i].width
    last.unshift(i)
  }
  if (last.length === 0) return undefined
  const rest = shapes.length - last.length
  for (let i = 0; i < rest; i++) {
    const row = rows.at(-1)
    const width = row ? row.reduce((sum, k) => sum + shapes[k].width + FRAME_GAP, 0) + shapes[i].width : Infinity
    if (row && width <= limit) row.push(i)
    else if (shapes[i].width > limit) return undefined
    else rows.push([i])
  }
  rows.push(last)
  return rows
}

/**
 * 整页构图：每个功能块一个框，框按顺序排成几排、连成一片铺满图框；同一排的框等高，宽度按自然宽度的比例拉满。
 * 标题栏在右下角：放得下时框都在标题栏上方；放不下时最后一排让出标题栏，往下铺到底。
 * 框里：说明在左上，公式在左下，标题在右下；器件居中，同一排按主轴对齐。
 * 返回 {offsets: Map(块序号 → [dx, dy]), frames, texts} 或 undefined（这个图幅放不下）。
 */
function composePage(blocks, page) {
  const area = { minX: page.area.minX + FRAME_GAP, maxX: page.area.maxX - FRAME_GAP, minY: page.area.minY + FRAME_GAP, maxY: page.area.maxY - FRAME_GAP }
  const shapes = blocks.map(frameShape)
  const full = area.maxX - area.minX
  const narrow = page.titleBlock.minX - FRAME_GAP - area.minX
  const heightOf = rows => rows.reduce((sum, row) => sum + Math.max(...row.map(i => shapes[i].height)), 0) + FRAME_GAP * (rows.length - 1)
  let layout
  const above = groupRows(shapes, full)
  if (above && heightOf(above) <= area.maxY - (page.titleBlock.maxY + FRAME_GAP)) {
    layout = { rows: above, floor: page.titleBlock.maxY + FRAME_GAP, lastWidth: full }
  } else {
    const beside = groupRows(shapes, full, narrow)
    if (beside && heightOf(beside) <= area.maxY - area.minY) layout = { rows: beside, floor: area.minY, lastWidth: narrow }
  }
  if (layout === undefined) return undefined

  const { rows, floor } = layout
  const natural = rows.map(row => Math.max(...row.map(i => shapes[i].height)))
  const spare = area.maxY - floor - heightOf(rows)
  const total = natural.reduce((a, b) => a + b, 0)
  const offsets = new Map()
  const frames = []
  const texts = []
  let top = area.maxY
  rows.forEach((row, r) => {
    const height = snap(natural[r] + spare * natural[r] / total)
    const bottomEdge = r === rows.length - 1 ? floor : top - height
    const width = r === rows.length - 1 ? layout.lastWidth : full
    const sum = row.reduce((s, i) => s + shapes[i].width, 0)
    const stretch = (width - FRAME_GAP * (row.length - 1) - sum) / row.length
    // 同一排：说明、公式两条带取最高的，器件区按主轴对齐。
    const topBand = Math.max(...row.map(i => shapes[i].top))
    const bottomBand = Math.max(...row.map(i => shapes[i].bottom))
    const up = Math.max(...row.map(i => blocks[i].bounds.maxY - blocks[i].axis))
    const down = Math.max(...row.map(i => blocks[i].axis - blocks[i].bounds.minY))
    const regionTop = top - FRAME_PAD - topBand
    const regionBottom = bottomEdge + FRAME_PAD + bottomBand
    const axisY = regionTop - (regionTop - regionBottom - up - down) / 2 - up
    let left = area.minX
    row.forEach((i, k) => {
      const frame = { index: i, minX: snap(left), maxX: snap(k === row.length - 1 ? area.minX + width : left + shapes[i].width + stretch), minY: snap(bottomEdge), maxY: snap(top) }
      frames.push(frame)
      const block = blocks[i]
      const contentWidth = block.bounds.maxX - block.bounds.minX
      offsets.set(i, [snap((frame.minX + frame.maxX - contentWidth) / 2 - block.bounds.minX), snap(axisY - block.axis)])
      block.notes.forEach((text, n) => texts.push({ text, x: frame.minX + FRAME_PAD, y: snap(frame.maxY - FRAME_PAD - LINE * (n + 1) + 5), align: ALIGN.LEFT_BOTTOM }))
      block.formulas.forEach((text, n) => texts.push({ text, x: frame.minX + FRAME_PAD, y: snap(frame.minY + FRAME_PAD - 5 + LINE * n), align: ALIGN.LEFT_BOTTOM }))
      texts.push({ text: block.title, x: frame.maxX - FRAME_PAD, y: snap(frame.minY + FRAME_PAD - 5), align: ALIGN.RIGHT_BOTTOM })
      left = frame.maxX + FRAME_GAP
    })
    top = bottomEdge - FRAME_GAP
  })
  return { offsets, frames, texts }
}

/** 同一网络里端点相接的线段归成一组，每组画成一根导线：[[x1, y1, x2, y2], ...]。 */
export function wireGroups(segs) {
  const groups = []
  const groupOf = new Map()
  for (const { seg, net } of segs) {
    const hits = [...new Set(seg.map(p => groupOf.get(`${net}|${key(p)}`)).filter(g => g !== undefined))]
    let group = hits[0] ?? []
    if (hits.length === 0) groups.push(group)
    for (const other of hits.slice(1)) {
      group.push(...other)
      groups.splice(groups.indexOf(other), 1)
      for (const [k, g] of groupOf) if (g === other) groupOf.set(k, group)
    }
    group.push([...seg[0], ...seg[1]])
    for (const p of seg) groupOf.set(`${net}|${key(p)}`, group)
  }
  return groups
}

/**
 * 生成画图计划。circuit 来自 checkCircuit：{components, blocks, nets, no_connect}。
 * symbols：{C编号: {bbox, pins, libraryUuid, deviceName}}。
 * 返回 {plan, overflow, warnings, named}；overflow 是一页放不下的功能块名。
 */
export function planSchematic(circuit, symbols) {
  const shapes = new Map(circuit.components.map(c => [c.ref, placedShape(symbols[c.lcsc], c.rotation ?? 0, c.mirror ?? false)]))
  const blockOf = new Map()
  circuit.blocks.forEach((block, index) => block.rows.flat().forEach(ref => blockOf.set(ref, index)))
  const netOf = new Map()
  for (const net of circuit.nets) for (const pin of net.pins) netOf.set(pin, net)
  // 型号文字显示的是器件的型号（器件名去掉 _C 编号后缀）。
  const names = new Map(circuit.components.map(c => [c.ref, String(symbols[c.lcsc].deviceName ?? '').replace(/_C\d+$/u, '')]))
  const context = { shapes, blockOf, netOf, nets: circuit.nets, names }

  const drawn = circuit.blocks.map((block, index) => drawBlock(block, index, context))
  const blocks = drawn.map(({ sheet, axis }, index) => {
    const block = circuit.blocks[index]
    return { bounds: sheet.bounds(), axis, title: block.name, notes: block.notes ?? [], formulas: block.formulas ?? [] }
  })
  // 先试 A4，放不下换 A3；A3 也放不下就把整套退回。
  let page
  let composed
  for (const size of ['A4', 'A3']) {
    page = pageGeometry(size)
    composed = composePage(blocks, page)
    if (composed !== undefined) break
  }
  if (composed === undefined) {
    return { plan: undefined, overflow: circuit.blocks.map(block => block.name), warnings: [], named: [] }
  }
  const offset = composed.offsets

  const plan = {
    page: { size: page.size, width: page.width, height: page.height },
    components: [],
    wires: [],
    labels: [],
    flags: [],
    frames: composed.frames.map(f => ({ x: f.minX, y: f.maxY, width: f.maxX - f.minX, height: f.maxY - f.minY })),
    texts: composed.texts,
    noConnect: [],
  }
  const warnings = []
  const byRef = new Map(circuit.components.map(c => [c.ref, c]))
  drawn.forEach(({ sheet, at }, index) => {
    const shift = offset.get(index)
    if (shift === undefined) return
    const move = p => [p[0] + shift[0], p[1] + shift[1]]
    for (const [ref, local] of at) {
      const component = byRef.get(ref)
      const symbol = symbols[component.lcsc]
      const [x, y] = move(local)
      plan.components.push({
        ref,
        lcsc: component.lcsc,
        libraryUuid: symbol.libraryUuid,
        name: symbol.deviceName,
        x,
        y,
        rotation: component.rotation ?? 0,
        mirror: component.mirror ?? false,
        ...(component.dnp ? { dnp: true } : {}),
        pins: Object.fromEntries([...shapes.get(ref).pins.values()].map(pin => [pin.number, [x + pin.at[0], y + pin.at[1]]])),
        ...(sheet.attrs.has(ref) ? { attrs: { designator: move(sheet.attrs.get(ref).designator), name: move(sheet.attrs.get(ref).name) } } : {}),
      })
    }
    for (const group of wireGroups(sheet.segs)) plan.wires.push(group.map(([x1, y1, x2, y2]) => [...move([x1, y1]), ...move([x2, y2])]))
    for (const label of sheet.labels) plan.labels.push({ ...label, x: label.x + shift[0], y: label.y + shift[1] })
    for (const flag of sheet.flags) plan.flags.push({ ...flag, x: flag.x + shift[0], y: flag.y + shift[1] })
    warnings.push(...sheet.warnings)
  })
  plan.noConnect = circuit.no_connect.map((pin) => {
    const [ref, number] = pin.split('.')
    return { ref, pin: number }
  })
  const named = [...new Set([...plan.labels, ...plan.flags].map(item => item.net))]
  return { plan, overflow: [], warnings, named }
}

/**
 * 按计划算连通关系（与编辑器的规则一致：线段端点相接才连通，标签落在线上、符号落在线端点上即带上网络名）。
 * 返回 {pins: {"U1.8": 网络名或 "$n" 或 ""}, issues: [...]}。测试和画图前的自检都用它。
 */
export function traceNets(plan) {
  const parent = new Map()
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x) } return x }
  const node = (x) => { if (!parent.has(x)) parent.set(x, x); return x }
  const union = (a, b) => parent.set(find(node(a)), find(node(b)))
  const issues = []
  const segs = []
  const wireOf = []
  // plan.wires 的每一项是一根导线：一条折线 [x1, y1, x2, y2, ...]，或几条折线 [[...], [...]]。
  plan.wires.forEach((wire, n) => {
    const lines = Array.isArray(wire[0]) ? wire : [wire]
    for (const w of lines) for (let i = 2; i + 1 < w.length; i += 2) {
      const seg = [[w[i - 2], w[i - 1]], [w[i], w[i + 1]]]
      if (same(seg[0], seg[1])) continue
      if (segs.some(other => (same(other[0], seg[0]) && same(other[1], seg[1])) || (same(other[0], seg[1]) && same(other[1], seg[0])))) continue
      segs.push(seg)
      wireOf.push(n)
    }
  })
  // 同一根导线连通；不同导线之间不连通（计划里同一网络相接的线段都在同一根导线里）。
  segs.forEach((seg, i) => { union(`w${i}`, `wire${wireOf[i]}`) })
  const ends = new Map() // 点 → 以它为端点的线段
  segs.forEach((seg, i) => { for (const p of seg) ends.set(key(p), [...(ends.get(key(p)) ?? []), i]) })
  for (const [point, list] of ends) {
    if (new Set(list.map(i => wireOf[i])).size > 1) issues.push(`不同导线的端点在 ${point} 相接，编辑器里不连通`)
    if (list.length >= 4) issues.push(`${point} 有四根线交成十字，编辑器画不出来`)
  }
  const pinKeys = []
  for (const c of plan.components) {
    for (const [number, at] of Object.entries(c.pins)) {
      const pin = `${c.ref}.${number}`
      pinKeys.push(pin)
      node(pin)
      const touching = segs.findIndex(seg => seg.some(p => same(p, at)))
      if (touching !== -1) union(pin, `w${touching}`)
      else if (segs.some(seg => inside(at, seg))) issues.push(`${pin} 落在线段中间`)
    }
  }
  const names = new Map()
  const name = (root, net) => {
    const had = names.get(root)
    if (had !== undefined && had !== net) issues.push(`网络 ${had} 和 ${net} 连在了一起`)
    names.set(root, net)
  }
  for (const label of plan.labels) {
    const i = segs.findIndex(seg => onSegment([label.x, label.y], seg))
    if (i === -1) { issues.push(`标签 ${label.net} 没落在线上`); continue }
    union(`w${i}`, `net:${label.net}`)
  }
  for (const flag of plan.flags) {
    const at = [flag.x, flag.y]
    if (!segs.some(seg => seg.some(p => same(p, at)))) { issues.push(`符号 ${flag.net} 没接在线端`); continue }
    union(`w${segs.findIndex(seg => seg.some(p => same(p, at)))}`, `net:${flag.net}`)
  }
  for (const x of [...parent.keys()]) if (x.startsWith('net:')) name(find(x), x.slice(4))
  const touched = new Set(pinKeys.filter(pin => find(pin) !== pin || [...parent.keys()].some(x => x !== pin && find(x) === find(pin))))
  const auto = new Map()
  const pins = {}
  for (const pin of pinKeys) {
    if (!touched.has(pin)) { pins[pin] = ''; continue }
    const root = find(pin)
    if (!auto.has(root)) auto.set(root, names.get(root) ?? `$${auto.size + 1}`)
    pins[pin] = auto.get(root)
  }
  return { pins, issues }
}

