// 原理图画法核对：Agent 逐张图编排（图幅、器件坐标和朝向、功能块的框、导线、网络标签、电源和地符号），
// 程序不摆放、不布线，只把画法换算成编辑器的画图计划，并逐条核对连接和画图规范。不符合的退回给 Agent 改。
// 坐标单位 10 mil，原点在图页左下角，Y 向上；所有坐标落在 5 的格点上。
//
// 实测于 V4.1.126：
// - 器件旋转（画布图元接口，与编辑器界面显示的角度一致）是顺时针，先旋转再水平镜像（x 取反）。
// - 网络名是导线上的名称文字（createNetLabel 落在导线上）。锚点放在引出线外端，
//   横线 0°、竖线 90°，对齐方式取右下（9）或左下（3），文字就在线的上方（竖线在左侧）、与外端对齐。
// - 电源、地符号的锚点就是它的引脚；0° 时地符号朝下、电源符号朝上，旋转同样是顺时针
//   （地符号 90° 朝左、180° 朝上、270° 朝右；电源符号 90° 朝右、180° 朝下、270° 朝左）。
// - 文本的锚点在文字左下。
// - 分开创建的导线即使端点重合也不连通（实测；例外是端点落在已有的 T 形接点上，十字接点靠这个画），所以端点相接的线段放进同一根导线（导线组），
//   每段单独一条两点折线。连接点圆点由编辑器按端点数自动画：没有引脚时 ≥ 3 个线段端点才画，拐角不画。
import { pageGeometry } from './layout.js'
import { loadStyle } from './schematic-style.js'

export const GRID = 5
const D = { left: [-1, 0], right: [1, 0], top: [0, 1], bottom: [0, -1] }
const ROT = { 0: [1, 0, 0, 1], 90: [0, 1, -1, 0], 180: [-1, 0, 0, -1], 270: [0, -1, 1, 0] } // 顺时针
const FLAG_TYPE = { power: 'Power', ground: 'Ground', analog_ground: 'AnalogGround' }
const FLAG_LEN = 30 // 符号本身加网络名沿出线方向的长度
const ALIGN = { LEFT_BOTTOM: 3, RIGHT_BOTTOM: 9 }
const ATTR_CHAR = 4.5 // 位号、型号文字每个字符约 4.5（大写和数字，按导出图量），字高按 8 算（V4.1.126 默认字号）
const ATTR_HEIGHT = 8
const TEXT_HEIGHT = 10
const LABEL_HEIGHT = 8

// 功能块的框：标题在右下，说明和公式由 Agent 放在所说明的电路旁。
export const LINE = 15 // 文字的行距
// 框边留白、框多大算太大、标签离里端多远、符号能朝哪些方向等，都是画图风格，见 schematic-style.js。
const GROUND_ROTATION = { bottom: 0, left: 90, top: 180, right: 270 }
const POWER_ROTATION = { top: 0, right: 90, bottom: 180, left: 270 }
const SIDE_CN = { left: '左', right: '右', top: '上', bottom: '下' }

const same = (a, b) => a[0] === b[0] && a[1] === b[1]
const key = p => `${p[0]},${p[1]}`
const fmt = p => `(${p[0]}, ${p[1]})`
const onGrid = p => p[0] % GRID === 0 && p[1] % GRID === 0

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

/** 横线或竖线与矩形在同一方向上重合的长度。 */
function edgeOverlap([a, b], r) {
  if (a[1] === b[1]) return Math.min(Math.max(a[0], b[0]), r.maxX) - Math.max(Math.min(a[0], b[0]), r.minX)
  return Math.min(Math.max(a[1], b[1]), r.maxY) - Math.max(Math.min(a[1], b[1]), r.minY)
}

const rectsOverlap = (a, b) => a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY
const contains = (outer, r) => r.minX >= outer.minX && r.maxX <= outer.maxX && r.minY >= outer.minY && r.maxY <= outer.maxY
const segBox = ([a, b]) => ({ minX: Math.min(a[0], b[0]), maxX: Math.max(a[0], b[0]), minY: Math.min(a[1], b[1]), maxY: Math.max(a[1], b[1]) })
const union = boxes => ({ minX: Math.min(...boxes.map(b => b.minX)), maxX: Math.max(...boxes.map(b => b.maxX)), minY: Math.min(...boxes.map(b => b.minY)), maxY: Math.max(...boxes.map(b => b.maxY)) })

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

/**
 * 网络标签：at 是引出线外端，inner 是这段线的里端，dir 是从里往外的方向。文字在线的上方（竖线在左侧）。
 * 朝右的短线按风格：outer 时文字右端对齐外端，inner 时从离里端 gap 处写起；其余方向从外端往里写。
 */
export function labelAt(net, [x, y], dir, inner, { textAt = 'outer', gap = 10 } = {}) {
  const width = textWidth(net)
  // 网络名的字比框里的说明小，约 8 高，离线 1：相邻引脚（间距 10）各挂一个标签也不压到上面那根线。
  const across = (at, sign) => (sign > 0 ? { min: at + 1, max: at + 1 + LABEL_HEIGHT } : { min: at - 1 - LABEL_HEIGHT, max: at - 1 })
  const above = across(y, 1)
  const leftOf = across(x, -1)
  switch (dir) {
    case 'right': {
      if (textAt === 'outer') return { label: { net, x, y, rotation: 0, align: ALIGN.RIGHT_BOTTOM }, box: { minX: x - width, maxX: x, minY: above.min, maxY: above.max } }
      const start = inner[0] + gap
      return { label: { net, x: start, y, rotation: 0, align: ALIGN.LEFT_BOTTOM }, box: { minX: start, maxX: start + width, minY: above.min, maxY: above.max } }
    }
    case 'left': return { label: { net, x, y, rotation: 0, align: ALIGN.LEFT_BOTTOM }, box: { minX: x, maxX: x + width, minY: above.min, maxY: above.max } }
    case 'top': return { label: { net, x, y, rotation: 90, align: ALIGN.RIGHT_BOTTOM }, box: { minX: leftOf.min, maxX: leftOf.max, minY: y - width, maxY: y } }
    default: return { label: { net, x, y, rotation: 90, align: ALIGN.LEFT_BOTTOM }, box: { minX: leftOf.min, maxX: leftOf.max, minY: y, maxY: y + width } }
  }
}

/** 电源、地符号占的地方：从锚点沿 dir 伸出符号和网络名。 */
export function flagBox([x, y], dir, net, ground) {
  // 网络名的字每个约 4.7（按导出图量），地符号的横杠宽 20，两头挨到别的线看着像短路。
  const half = Math.max(ground ? 10 : 7, textWidth(net) * 0.47)
  switch (dir) {
    case 'top': return { minX: x - half, maxX: x + half, minY: y, maxY: y + FLAG_LEN }
    case 'left': return { minX: x - FLAG_LEN, maxX: x, minY: y - half, maxY: y + half }
    case 'right': return { minX: x, maxX: x + FLAG_LEN, minY: y - half, maxY: y + half }
    default: return { minX: x - half, maxX: x + half, minY: y - FLAG_LEN, maxY: y }
  }
}

/** 功能块的框：标题在右下角；说明、公式在 Agent 给的位置（左下角）。返回各文字的位置和所占地方，以及框里能放东西的区域。 */
export function frameLayout(block, pad = loadStyle().config.frame.pad) {
  const f = block.frame
  const texts = [
    ...block.notes.map(n => ({ text: n.text, x: n.at[0], y: n.at[1], align: ALIGN.LEFT_BOTTOM, kind: '说明' })),
    ...block.formulas.map(n => ({ text: n.text, x: n.at[0], y: n.at[1], align: ALIGN.LEFT_BOTTOM, kind: '公式' })),
    { text: block.name, x: f.maxX - pad, y: f.minY + pad - 5, align: ALIGN.RIGHT_BOTTOM, kind: '标题' },
  ]
  const boxed = texts.map(t => ({ ...t, box: t.align === ALIGN.RIGHT_BOTTOM
    ? { minX: t.x - textWidth(t.text), maxX: t.x, minY: t.y, maxY: t.y + TEXT_HEIGHT }
    : { minX: t.x, maxX: t.x + textWidth(t.text), minY: t.y, maxY: t.y + TEXT_HEIGHT } }))
  const region = { minX: f.minX + pad, maxX: f.maxX - pad, minY: f.minY + pad - 5, maxY: f.maxY - pad }
  return { texts: boxed, region }
}

/**
 * 把 Agent 编排的画法换算成画图计划，并核对。circuit 来自 checkCircuit（格式已核对、网络名已转大写）：
 * {page, components: [{ref, lcsc, x, y, rotation, mirror, dnp, attrs}], blocks: [{name, notes: [{text, at}], formulas: [{text, at}], frame, refs}],
 *  nets, no_connect, wires: [[[x, y], ...]], labels: [{net, at}], flags: [{net, at}]}。
 * symbols：{C编号: {bbox, pins, libraryUuid, deviceName}}。values：{C编号: 取值}，有取值的器件（电阻、电容）第二行显示取值，其余显示型号。
 * style：画图风格（loadStyle()），规范类的核对按它的参数来，退回时标“规范「条目名」：”。
 * 返回 {plan, problems, named, pins, moves}：problems 是退回给 Agent 的问题；moves 是位号、型号文字能挪去的空位；used 是每个框里的东西占了多大；pins 是按图算出的各引脚网络（给网表对照用）。
 */
export function buildPlan(circuit, symbols, values = {}, style = loadStyle()) {
  const problems = []
  const S = style.config
  const R = key => `规范「${S.rules[key]}」：`
  const PAD = S.frame.pad
  const page = pageGeometry(circuit.page)
  const kindOf = new Map(circuit.nets.map(net => [net.name, net.kind]))
  const blockOf = new Map()
  circuit.blocks.forEach((block, index) => block.refs.forEach(ref => blockOf.set(ref, index)))

  // 器件：引脚的绝对坐标和外形。
  const placed = new Map()
  const pinAt = new Map() // "x,y" → "U1.8"
  for (const c of circuit.components) {
    const shape = placedShape(symbols[c.lcsc], c.rotation, c.mirror)
    const at = [c.x, c.y]
    // 有的符号引脚相对原点就不在格点上（比如偏 4）：这时原点没法在格点上，只要求引脚落在格点上。
    const pinsOffGrid = [...shape.pins.values()].some(pin => !onGrid(pin.at))
    if (!pinsOffGrid && !onGrid(at)) problems.push(`${c.ref} 的坐标 ${fmt(at)} 不在 5 的格点上`)
    const pins = new Map()
    for (const pin of shape.pins.values()) {
      const p = [c.x + pin.at[0], c.y + pin.at[1]]
      if (!onGrid(p)) problems.push(`${c.ref}.${pin.number} 落在 ${fmt(p)}，不在 5 的格点上：挪动 ${c.ref}，让引脚落在格点上`)
      const other = pinAt.get(key(p))
      if (other !== undefined) problems.push(`${c.ref}.${pin.number} 和 ${other} 落在同一点 ${fmt(p)}`)
      pinAt.set(key(p), `${c.ref}.${pin.number}`)
      pins.set(pin.number, { ...pin, at: p })
    }
    const body = { minX: c.x + shape.bbox.minX, maxX: c.x + shape.bbox.maxX, minY: c.y + shape.bbox.minY, maxY: c.y + shape.bbox.maxY }
    placed.set(c.ref, { ...c, pins, body })
  }

  // 功能块的框。
  const layouts = circuit.blocks.map(block => frameLayout(block, PAD))
  circuit.blocks.forEach((block, i) => {
    const f = block.frame
    if (![[f.minX, f.minY], [f.maxX, f.maxY]].every(onGrid)) problems.push(`${block.name} 的框 ${JSON.stringify([f.minX, f.minY, f.maxX, f.maxY])} 不在 5 的格点上`)
    if (!contains(page.area, f)) problems.push(`${block.name} 的框超出了 ${page.size} 图框（可画区域 x ${page.area.minX}～${page.area.maxX}，y ${page.area.minY}～${page.area.maxY}）`)
    if (rectsOverlap(f, page.titleBlock)) problems.push(`${block.name} 的框压到了右下角的标题栏（x ${page.titleBlock.minX}～${page.titleBlock.maxX}，y ${page.titleBlock.minY}～${page.titleBlock.maxY}）`)
    for (const other of circuit.blocks.slice(i + 1)) {
      const g = other.frame
      if (rectsOverlap(f, g)) { problems.push(`${block.name} 和 ${other.name} 的框重叠`); continue }
      // 框排成网格：横着并排的是同一排，上下边对齐；竖着叠放的是同一列，左右边对齐。
      if (S.frame.grid && f.minY < g.maxY && g.minY < f.maxY && (f.minY !== g.minY || f.maxY !== g.maxY)) {
        problems.push(`${R('frame')}${block.name} 和 ${other.name} 并排在同一排，上下边要对齐（现在 y ${f.minY}～${f.maxY} 和 ${g.minY}～${g.maxY}）`)
      }
      if (S.frame.grid && f.minX < g.maxX && g.minX < f.maxX && (f.minX !== g.minX || f.maxX !== g.maxX)) {
        problems.push(`${R('frame')}${block.name} 和 ${other.name} 上下叠在同一列，左右边要对齐（现在 x ${f.minX}～${f.maxX} 和 ${g.minX}～${g.maxX}）`)
      }
    }
  })
  const frameAt = p => circuit.blocks.findIndex(block => p[0] >= block.frame.minX && p[0] <= block.frame.maxX && p[1] >= block.frame.minY && p[1] <= block.frame.maxY)

  // 导线：折线拆成线段，只能横竖走。
  let segs = []
  circuit.wires.forEach((line, w) => {
    const name = `wires[${w}]`
    line.forEach((p, i) => { if (!onGrid(p)) problems.push(`${name} 的第 ${i + 1} 点 ${fmt(p)} 不在 5 的格点上`) })
    for (let i = 1; i < line.length; i++) {
      const a = line[i - 1]
      const b = line[i]
      if (same(a, b)) { problems.push(`${name} 的第 ${i} 点和第 ${i + 1} 点重合`); continue }
      if (a[0] !== b[0] && a[1] !== b[1]) { problems.push(`${name} 从 ${fmt(a)} 到 ${fmt(b)} 是斜线，导线只能横竖走`); continue }
      segs.push([a, b])
    }
  })
  segs.forEach((s, i) => {
    for (const t of segs.slice(i + 1)) if (overlaps(s, t)) problems.push(`导线在 ${fmt(s[0])}～${fmt(s[1])} 和 ${fmt(t[0])}～${fmt(t[1])} 重叠了一段`)
  })
  // 一段的端点落在另一段中间（T 形接点）：把那段在接点处拆开，编辑器才连通。
  for (let changed = true; changed;) {
    changed = false
    const ends = segs.flatMap(s => s)
    for (const [i, s] of segs.entries()) {
      const hit = ends.find(e => inside(e, s))
      if (hit !== undefined) { segs.splice(i, 1, [s[0], hit], [hit, s[1]]); changed = true; break }
    }
  }
  for (const [p, pin] of [...pinAt].map(([k, pin]) => [k.split(',').map(Number), pin])) {
    if (segs.some(s => inside(p, s))) problems.push(`${pin}（${fmt(p)}）落在一段导线中间：导线要在引脚处断开，从引脚引出`)
  }
  // 引线：引脚上不做接点、拐角，引线先顺着引脚方向直着伸出一段再拐弯或分叉。
  const minLead = S.pinLead.min
  for (const [k, pin] of pinAt) {
    const list = segs.filter(s => s.some(p => key(p) === k))
    if (list.length > 1 && S.pinLead.noJunctionAtPin) { problems.push(`${R('pinLead')}${pin}（(${k.replace(',', ', ')})）上接了 ${list.length} 段线：引脚上不做接点，先顺着引脚方向引出一段（至少 ${minLead}）再分叉`); continue }
    if (list.length !== 1) continue
    const [a, b] = list[0]
    const p = key(a) === k ? a : b
    const other = p === a ? b : a
    const dir = sideOf([other[0] - p[0], other[1] - p[1]])
    const side = placed.get(pin.split('.')[0]).pins.get(pin.split('.')[1]).side
    if (S.pinLead.alongPin && dir !== side) { problems.push(`${R('pinLead')}${pin}（${fmt(p)}）的引线要顺着引脚方向朝${SIDE_CN[side]}伸出，引脚上不做拐角：先直着引出一段（至少 ${minLead}）再拐`); continue }
    // 直着伸出的长度：顺着同一方向接着走（中间经过 T 形接点也算）。
    let tip = other
    for (let next; (next = segs.find(s => s.some(q => same(q, tip)) && sideOf([(same(s[0], tip) ? s[1] : s[0])[0] - tip[0], (same(s[0], tip) ? s[1] : s[0])[1] - tip[1]]) === dir));) tip = same(next[0], tip) ? next[1] : next[0]
    const run = Math.abs(tip[0] - p[0]) + Math.abs(tip[1] - p[1])
    if (run < minLead) problems.push(`${R('pinLead')}${pin}（${fmt(p)}）的引线直着伸出 ${run} 就拐了，至少要 ${minLead}`)
  }
  // 端点相接的线段归成一根导线。
  const groupOf = segs.map((_, i) => i)
  const find = i => (groupOf[i] === i ? i : (groupOf[i] = find(groupOf[i])))
  const endsAt = new Map()
  segs.forEach((s, i) => { for (const p of s) endsAt.set(key(p), [...(endsAt.get(key(p)) ?? []), i]) })
  for (const list of endsAt.values()) for (const i of list.slice(1)) groupOf[find(i)] = find(list[0])
  const groups = new Map()
  segs.forEach((s, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), i]))
  const pinGroup = new Map()
  for (const [k, pin] of pinAt) if (endsAt.has(k)) pinGroup.set(pin, find(endsAt.get(k)[0]))

  /** 引出线的外端：恰好是一段线的端点、不接引脚和别的线，返回 {seg, dir}。 */
  const freeEnd = (p) => {
    const list = endsAt.get(key(p)) ?? []
    if (list.length !== 1 || pinAt.has(key(p))) return undefined
    const s = segs[list[0]]
    const other = same(s[0], p) ? s[1] : s[0]
    return { index: list[0], dir: sideOf([p[0] - other[0], p[1] - other[1]]) }
  }

  const boxes = [] // {box, what, group?, ref?}
  const plan = {
    page: { size: page.size, width: page.width, height: page.height },
    components: [],
    wires: [...groups.values()].map(list => list.map(i => [...segs[i][0], ...segs[i][1]])),
    labels: [],
    flags: [],
    frames: circuit.blocks.map(({ frame: f }) => ({ x: f.minX, y: f.maxY, width: f.maxX - f.minX, height: f.maxY - f.minY })),
    texts: layouts.flatMap(l => l.texts.map(({ box, kind, ...t }) => t)),
    noConnect: circuit.no_connect.map(pin => ({ ref: pin.split('.')[0], pin: pin.split('.')[1] })),
  }
  layouts.forEach((l, i) => l.texts.forEach(t => boxes.push({ box: t.box, what: `${circuit.blocks[i].name} 的${t.kind}“${t.text}”`, block: i, title: t.kind === '标题' })))

  for (const { net, at } of circuit.labels) {
    const kind = kindOf.get(net)
    if (kind === undefined) { problems.push(`标签 ${net}（${fmt(at)}）不是交回的网络`); continue }
    if (kind !== 'signal') { problems.push(`${R('symbolUse')}${net} 是${kind === 'power' ? '电源' : '地'}网络，用符号，不用网络标签（${fmt(at)}）`); continue }
    const end = freeEnd(at)
    if (end === undefined) { problems.push(`${R('label')}标签 ${net} 要放在引出的一段短线朝外的那一端，${fmt(at)} 要恰好是一段线的端点、不接引脚和别的线`); continue }
    const s = segs[end.index]
    const inner = same(s[0], at) ? s[1] : s[0]
    const length = Math.abs(at[0] - inner[0]) + Math.abs(at[1] - inner[1])
    const need = textWidth(net) + (end.dir === 'right' ? S.label.innerGap : 0)
    if (length < need) problems.push(`${R('label')}标签 ${net}（${fmt(at)}）的短线长 ${length}，文字放不下：${end.dir === 'right' ? (S.label.textAt === 'outer' ? `朝右的短线文字右端贴着外端，离里端至少留 ${S.label.innerGap}，` : `朝右的短线文字从离里端 ${S.label.innerGap} 处写起，`) : ''}短线至少要 ${Math.ceil(need / GRID) * GRID}`)
    const { label, box } = labelAt(net, at, end.dir, inner, { textAt: S.label.textAt, gap: S.label.innerGap })
    plan.labels.push(label)
    boxes.push({ box, what: `标签 ${net}（${fmt(at)}）`, group: find(end.index) })
  }
  for (const { net, at } of circuit.flags) {
    const kind = kindOf.get(net)
    if (kind === undefined) { problems.push(`符号 ${net}（${fmt(at)}）不是交回的网络`); continue }
    if (kind === 'signal') { problems.push(`${R('symbolUse')}${net} 是信号网络，用导线或网络标签，不用电源或地符号（${fmt(at)}）`); continue }
    const end = freeEnd(at)
    if (end === undefined) { problems.push(`${net} 符号要接在一段引线的末端，${fmt(at)} 要恰好是一段线的端点、不接引脚和别的线`); continue }
    // 符号朝向就是引线伸出的方向，按风格允许的方向核对；风格允许时，引线从侧边引脚顺着引脚方向直接伸出的也可以横放。
    const s = segs[end.index]
    const from = pinAt.get(key(same(s[0], at) ? s[1] : s[0]))
    const fromSide = from && placed.get(from.split('.')[0]).pins.get(from.split('.')[1]).side
    const allowed = kind === 'power' ? S.symbols.power : S.symbols.ground
    if (!allowed.includes(end.dir) && !(S.symbols.sidewaysFromPin && end.dir === fromSide)) {
      problems.push(`${R('symbolDirection')}${net} 符号（${fmt(at)}）朝${SIDE_CN[end.dir]}了：${kind === 'power' ? '电源' : '地'}符号只能朝${allowed.map(d => SIDE_CN[d]).join('或')}${S.symbols.sidewaysFromPin ? '，引线从侧边引脚顺着引脚方向直接伸出时可以横放朝外' : ''}`)
      continue
    }
    plan.flags.push({ type: FLAG_TYPE[kind], net, x: at[0], y: at[1], rotation: (kind === 'power' ? POWER_ROTATION : GROUND_ROTATION)[end.dir] })
    boxes.push({ box: flagBox(at, end.dir, net, kind !== 'power'), what: `${net} 符号（${fmt(at)}）`, group: find(end.index) })
  }

  for (const c of placed.values()) {
    const symbol = symbols[c.lcsc]
    const name = values[c.lcsc] ?? String(symbol.deviceName ?? '').replace(/_C\d+$/u, '')
    plan.components.push({
      ref: c.ref,
      lcsc: c.lcsc,
      libraryUuid: symbol.libraryUuid,
      name: symbol.deviceName,
      x: c.x,
      y: c.y,
      rotation: c.rotation,
      mirror: c.mirror,
      ...(c.dnp ? { dnp: true } : {}),
      pins: Object.fromEntries([...c.pins.values()].map(pin => [pin.number, pin.at])),
      ...(c.attrs ? { attrs: c.attrs } : {}),
      ...(values[c.lcsc] !== undefined ? { showsValue: true } : {}),
    })
    if (!c.attrs) problems.push(`${R('attrs')}${c.ref} 要写 attrs，定好位号“${c.ref}”和“${name}”两行文字的位置，不压器件、导线和别的文字`)
    else {
      const length = text => textWidth(text) / 5 * ATTR_CHAR
      const [dx, dy] = c.attrs.designator
      const [nx, ny] = c.attrs.name
      const nameBox = c.attrs.vertical
        ? { minX: nx - ATTR_HEIGHT, maxX: nx, minY: ny, maxY: ny + length(name) }
        : { minX: nx, maxX: nx + length(name), minY: ny, maxY: ny + ATTR_HEIGHT }
      boxes.push({ box: { minX: dx, maxX: dx + length(c.ref), minY: dy, maxY: dy + ATTR_HEIGHT }, what: `${c.ref} 的位号文字`, ref: c.ref, attr: 'designator' })
      boxes.push({ box: nameBox, what: `${c.ref} 的${values[c.lcsc] ? '取值' : '型号'}文字“${name}”`, ref: c.ref, attr: 'name', ...(c.attrs.vertical ? { vertical: true } : {}) })
      if (S.attrs.lineGap > 0 && !c.attrs.vertical && dy - ny < S.attrs.lineGap) problems.push(`${R('attrs')}${c.ref} 的位号和${values[c.lcsc] ? '取值' : '型号'}分两行写，位号在上：位号的 y 要比第二行至少高 ${S.attrs.lineGap}（现在 ${dy} 和 ${ny}）`)
    }
  }

  // 导线的端头要接到东西上：引脚、别的线、标签或符号。
  const marked = new Set([...circuit.labels, ...circuit.flags].map(item => key(item.at)))
  for (const [k, list] of endsAt) {
    if (list.length === 1 && !pinAt.has(k) && !marked.has(k)) problems.push(`导线的一端 (${k.replace(',', ', ')}) 悬空：接到引脚或别的线上，或在这里放标签、符号${nearestPin(k.split(',').map(Number), pinAt, pinGroup)}`)
  }

  // 不连接的引脚不能接线。
  for (const pin of circuit.no_connect) if (pinGroup.has(pin)) problems.push(`${pin} 列在 no_connect 里，却接了线`)

  // ---- 画图规范 ----

  // 连线：块与块之间不拉线，跨块用网络标签；导线不交叉（按风格开关）。
  for (const list of groups.values()) {
    const touched = new Set([...pinGroup].filter(([, g]) => g === find(list[0])).map(([pin]) => blockOf.get(pin.split('.')[0])))
    if (S.wiring.noWiresBetweenBlocks && touched.size > 1) problems.push(`${R('wiring')}${[...touched].map(b => circuit.blocks[b].name).join('、')} 之间拉了导线（${fmt(segs[list[0]][0])} 附近），跨块的连接用网络标签`)
  }
  segs.forEach((s, i) => {
    for (const t of segs.slice(i + 1)) {
      const [h, v] = s[0][1] === s[1][1] ? [s, t] : [t, s]
      if (h[0][1] !== h[1][1] || v[0][0] !== v[1][0]) continue
      const p = [v[0][0], h[0][1]]
      if (S.wiring.noCrossing && inside(p, h) && inside(p, v)) problems.push(`${R('wiring')}导线 ${fmt(s[0])}～${fmt(s[1])} 和 ${fmt(t[0])}～${fmt(t[1])} 在 ${fmt(p)} 交叉：重新摆放让线绕开，或一端改用网络标签`)
    }
  })

  // 器件外形、导线、文字互不相压。
  const bodies = [...placed.values()]
  bodies.forEach((a, i) => {
    for (const b of bodies.slice(i + 1)) if (rectsOverlap(a.body, b.body)) problems.push(`${a.ref} 和 ${b.ref} 的外形重叠`)
  })
  // 线不穿进器件外形，也不贴着外形的边走；在引脚端点从侧面接进来、只擦过边缘的不算。
  const shrink = r => ({ minX: r.minX + 0.5, maxX: r.maxX - 0.5, minY: r.minY + 0.5, maxY: r.maxY - 0.5 })
  // 有的符号把引脚端点画在外形里面（如模组顶上的散热焊盘脚）：从这种引脚直着引出外形的那一段不算穿过。
  const within = (p, r) => p[0] > r.minX && p[0] < r.maxX && p[1] > r.minY && p[1] < r.maxY
  const leavesFromInnerPin = (s, c) => [...c.pins.values()].some(pin => within(pin.at, c.body)
    && s.some((p, i) => same(p, pin.at) && !within(s[1 - i], c.body)))
  for (const s of segs) {
    for (const c of bodies) {
      if (leavesFromInnerPin(s, c)) continue
      if (crossesRect(s, shrink(c.body))) problems.push(`导线 ${fmt(s[0])}～${fmt(s[1])} 穿过了 ${c.ref} 的外形`)
      else if (crossesRect(s, c.body) && !(edgeOverlap(s, c.body) <= 10 && [...c.pins.values()].some(pin => s.some(p => same(p, pin.at))))) problems.push(`导线 ${fmt(s[0])}～${fmt(s[1])} 贴着 ${c.ref} 的外形边走`)
    }
  }
  // 器件旁两行文字压到东西时，在器件周围找一处不压器件、导线和别的文字的空位，一起告诉 Agent。
  const pressed = new Map() // boxes 的下标 → 这段文字的问题
  const press = (i, message) => pressed.set(i, [...(pressed.get(i) ?? []), message])
  const plain = []
  boxes.forEach((item, i) => {
    const report = (message, j) => {
      if (item.attr !== undefined) press(i, message)
      else if (j !== undefined && boxes[j].attr !== undefined) press(j, message)
      else plain.push(message)
    }
    for (const c of bodies) if (rectsOverlap(item.box, c.body)) report(`${item.what}压到了 ${c.ref}`)
    for (const [j, s] of segs.entries()) {
      if (item.group !== undefined && find(j) === item.group) continue
      if (crossesRect(s, item.box)) { report(`${item.what}压到了导线 ${fmt(s[0])}～${fmt(s[1])}`); break }
    }
    boxes.forEach((other, j) => { if (j > i && rectsOverlap(item.box, other.box)) report(`${item.what}和 ${other.what}重叠`, j) })
  })
  problems.push(...plain)
  const moves = [] // 能直接照着改的：{ref, attr, at}
  const moved = new Map() // 已经建议挪走的文字：后面的建议要避开它的新位置
  const free = (box, self) => !bodies.some(c => rectsOverlap(box, c.body)) && !segs.some(s => crossesRect(s, box))
    && !boxes.some((other, j) => j !== self && rectsOverlap(box, moved.get(j) ?? other.box))
  // 先定第二行，再定位号：位号要在第二行上方。
  for (const i of [...pressed.keys()].sort((a, b) => (boxes[a].attr === 'name' ? 0 : 1) - (boxes[b].attr === 'name' ? 0 : 1))) {
    const item = boxes[i]
    const messages = pressed.get(i)
    const body = placed.get(item.ref)?.body
    const region = layouts[blockOf.get(item.ref)]?.region
    const pair = boxes.findIndex(other => other.ref === item.ref && other.attr !== undefined && other !== item)
    // 第二行竖着写时，两行不分上下。
    const stacked = pair !== -1 && !item.vertical && !boxes[pair].vertical
    const spot = body && region ? freeSpot(item, body, region, box => free(box, i), stacked ? (moved.get(pair) ?? boxes[pair].box) : undefined, S.attrs.lineGap) : undefined
    if (spot !== undefined) { moved.set(i, spot.box); moves.push({ ref: item.ref, attr: item.attr, at: spot.at }) }
    problems.push(...messages.map((message, n) => (n === 0 && spot !== undefined ? `${message}：attrs.${item.attr} 可改成 [${spot.at.join(', ')}]，那里不压器件、导线和别的文字` : message)))
  }

  // 框：器件、导线、标签、符号、文字都在自己块的框里；框贴着里面的东西，不大出太多。
  const content = circuit.blocks.map(() => [])
  for (const c of bodies) {
    const b = blockOf.get(c.ref)
    content[b].push(c.body)
    if (!contains(layouts[b].region, c.body)) problems.push(`${R('frame')}${c.ref} 超出了 ${circuit.blocks[b].name} 框里的区域 ${regionText(layouts[b].region)}（框边留 ${PAD}）`)
  }
  for (const s of segs) {
    const b = frameAt(s[0])
    if (b === -1 || !contains(layouts[b].region, segBox(s))) { problems.push(`${R('frame')}导线 ${fmt(s[0])}～${fmt(s[1])} 不在任何功能块的框里（框边留 ${PAD}）`); continue }
    content[b].push(segBox(s))
  }
  for (const item of boxes) {
    const center = [(item.box.minX + item.box.maxX) / 2, (item.box.minY + item.box.maxY) / 2]
    const b = item.block ?? (item.ref !== undefined ? blockOf.get(item.ref) : frameAt(center))
    if (b === -1 || !contains(layouts[b].region, item.box)) { problems.push(`${R('frame')}${item.what}不在${b === -1 ? '功能块' : ` ${circuit.blocks[b].name} `}的框里（框边留 ${PAD}）`); continue }
    if (!item.title) content[b].push(item.box) // 标题贴着框的右下角，不算进“里面的东西”，否则框再宽也量不出空
  }
  circuit.blocks.forEach((block, b) => {
    if (content[b].length === 0) return
    const used = union(content[b])
    const { region } = layouts[b]
    const wide = (region.maxX - region.minX) - Math.max(used.maxX - used.minX, textWidth(block.name))
    const tall = (region.maxY - region.minY) - (used.maxY - used.minY)
    // 为对齐撑大的不算：有别的框和它左右边（上下边）都对齐，或者它在一排（一列）的头尾、外边贴着可画区域的边
    // （网格对齐到可画区域，这一列只有它一个框时也会撑宽）。
    const f = block.frame
    const all = circuit.blocks.map(o => o.frame)
    const others = all.filter((_, j) => j !== b)
    const inRow = others.some(g => g.minY === f.minY && g.maxY === f.maxY)
    const inColumn = others.some(g => g.minX === f.minX && g.maxX === f.maxX)
    const near = (v, edge) => Math.abs(v - edge) <= 10
    const gridEdgeX = (f.minX === Math.min(...all.map(g => g.minX)) && near(f.minX, page.area.minX)) || (f.maxX === Math.max(...all.map(g => g.maxX)) && near(f.maxX, page.area.maxX))
    const gridEdgeY = (f.minY === Math.min(...all.map(g => g.minY)) && near(f.minY, page.area.minY)) || (f.maxY === Math.max(...all.map(g => g.maxY)) && near(f.maxY, page.area.maxY))
    if (wide > S.frame.fitSlack && !inColumn && !(inRow && gridEdgeX)) problems.push(`${R('frame')}${block.name} 的框比里面的东西宽出 ${Math.round(wide)}，框收窄到贴住（电路和文字占 x ${Math.round(used.minX)}～${Math.round(used.maxX)}）`)
    if (tall > S.frame.fitSlack && !inRow && !(inColumn && gridEdgeY)) problems.push(`${R('frame')}${block.name} 的框比里面的东西高出 ${Math.round(tall)}，框收矮到贴住（电路和文字占 y ${Math.round(used.minY)}～${Math.round(used.maxY)}）`)
  })

  const used = content.map((boxes, b) => (boxes.length === 0 ? undefined : { ...union(boxes), region: layouts[b].region }))
  const { pins, issues } = traceNets(plan)
  problems.push(...issues)
  const named = [...new Set([...plan.labels, ...plan.flags].map(item => item.net))]
  return { plan, problems: [...new Set(problems)], named, pins, moves, used }
}

/** 悬空的线头旁边最近的引脚：多半是差了一两格没接上，或者接错了点。 */
function nearestPin(p, pinAt, pinGroup) {
  let best
  for (const [k, pin] of pinAt) {
    const [x, y] = k.split(',').map(Number)
    const d = Math.abs(x - p[0]) + Math.abs(y - p[1])
    if (best === undefined || d < best.d) best = { d, pin, at: [x, y] }
  }
  if (best === undefined || best.d > 60) return ''
  return `。最近的引脚是 ${best.pin}（在 ${fmt(best.at)}，横竖相距 ${best.d}${pinGroup.has(best.pin) ? '，已经接了线' : '，还没接线'}）`
}

/**
 * 给器件旁的一行文字找空位：在器件外形四周 40 以内、块的框里，按 5 的格点找离原位置最近的一处。
 * pair 是同一器件的另一行文字（两行都横着写时才给）：位号要比第二行高出 lineGap。
 */
function freeSpot(item, body, region, isFree, pair, lineGap) {
  const w = item.box.maxX - item.box.minX
  const h = item.box.maxY - item.box.minY
  let best
  for (let x = Math.ceil((body.minX - 40 - w) / GRID) * GRID; x <= body.maxX + 40; x += GRID) {
    for (let y = Math.ceil((body.minY - 40 - h) / GRID) * GRID; y <= body.maxY + 40; y += GRID) {
      const box = { minX: x, maxX: x + w, minY: y, maxY: y + h }
      if (!contains(region, box) || !isFree(box)) continue
      if (pair !== undefined && lineGap > 0 && (item.attr === 'designator' ? y - pair.minY : pair.minY - y) < lineGap) continue
      const d = Math.abs(x - item.box.minX) + Math.abs(y - item.box.minY)
      if (best === undefined || d < best.d) best = { d, box }
    }
  }
  if (best === undefined) return undefined
  // 横写的文字 at 是左下角；竖写的第二行 at 是右下角（从左下角往上写，字在 at 左边）。
  return { box: best.box, at: item.vertical ? [best.box.maxX, best.box.minY] : [best.box.minX, best.box.minY] }
}

const regionText = r => `x ${r.minX}～${r.maxX}、y ${r.minY}～${r.maxY}`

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

