// 把模块的画法带进工程：位号、网络名换成工程里的，放不下的短线加长，单独核对一遍，再按 Agent 给的位置整块平移。
//
// 只做搬得动的：符号变了、网络名变长以后挤在一起、不放的器件去掉以后对不上的，说明原因，这一块由 Agent 重排，别的块不受影响。
// 画法不影响电路：合进整张图以后照样逐引脚核对连接、逐条查画图规范。
import { pageGeometry } from './layout.js'
import { CIRCUIT_SCHEMA } from './circuit-schema.js'
import { moduleDigest } from './library.js'
import { moduleTexts } from './module-use.js'
import { flagBox, GRID, labelAt, textWidth } from './schematic-plan.js'

const key = p => `${p[0]},${p[1]}`
const same = (a, b) => a[0] === b[0] && a[1] === b[1]
const between = (v, a, b) => v > Math.min(a, b) && v < Math.max(a, b)
/** 点在线段中间，不含两端。 */
const inside = (p, [a, b]) => (a[0] === b[0] ? p[0] === a[0] && between(p[1], a[1], b[1]) : p[1] === a[1] && between(p[0], a[0], b[0]))
const straight = (a, p, b) => (a[0] === p[0] && p[0] === b[0]) || (a[1] === p[1] && p[1] === b[1])
const up = value => Math.ceil(value / GRID) * GRID

/** 折线拆成线段，在别的线的端点处断开。 */
function segments(wires) {
  let segs = wires.flatMap(line => line.slice(1).map((p, i) => [line[i], p]))
  for (let hit; (hit = segs.map((s, i) => [i, segs.flat().find(p => inside(p, s))]).find(([, p]) => p !== undefined));) {
    const [i, p] = hit
    segs = [...segs.slice(0, i), [segs[i][0], p], [p, segs[i][1]], ...segs.slice(i + 1)]
  }
  return segs
}

/** 去掉两头落空的线、不再连着引脚的线和上面的标签符号；直着接起来的两段并成一段。pins 是留下的引脚坐标。 */
function prune(segs, marks, pins) {
  for (let changed = true; changed;) {
    changed = false
    const at = new Map()
    for (const s of segs) for (const p of s) at.set(key(p), [...(at.get(key(p)) ?? []), s])
    const fixed = p => pins.has(key(p)) || marks.some(mark => same(mark.at, p))
    const loose = segs.find(s => s.some(p => at.get(key(p)).length === 1 && !fixed(p)))
    if (loose) { segs = segs.filter(s => s !== loose); changed = true; continue }
    // 一组连着的线上一个引脚都没有：连同标签、符号一起去掉。
    const left = new Set(segs)
    for (const first of segs) {
      if (!left.has(first)) continue
      const group = [first]
      left.delete(first)
      for (const s of group) for (const p of s) for (const next of at.get(key(p))) if (left.delete(next)) group.push(next)
      if (group.some(s => s.some(p => pins.has(key(p))))) continue
      segs = segs.filter(s => !group.includes(s))
      marks = marks.filter(mark => !group.some(s => s.some(p => same(p, mark.at))))
      changed = true
      break
    }
    if (changed) continue
    for (const list of at.values()) {
      if (list.length !== 2) continue
      const p = list[0].find(a => list[1].some(b => same(a, b)))
      const [a, b] = list.map(s => (same(s[0], p) ? s[1] : s[0]))
      if (fixed(p) || !straight(a, p, b)) continue
      segs = [...segs.filter(s => !list.includes(s)), [a, b]]
      changed = true
      break
    }
  }
  // 线都没了的标签、符号也不留。
  return { segs, marks: marks.filter(mark => segs.some(s => s.some(p => same(p, mark.at)))) }
}

const WAYS = { left: [-1, 0], right: [1, 0], top: [0, 1], bottom: [0, -1] }
const wayOf = (from, to) => (to[0] < from[0] ? 'left' : to[0] > from[0] ? 'right' : to[1] > from[1] ? 'top' : 'bottom')

/** 网络名变长、短线放不下的往外加长。原来对齐在一起的几根一起加，外端仍然对齐。 */
function stretch(segs, labels, gap) {
  const ends = labels.flatMap((label) => {
    const seg = segs.find(s => s.some(p => same(p, label.at)))
    if (seg === undefined) return []
    const inner = same(seg[0], label.at) ? seg[1] : seg[0]
    const way = wayOf(inner, label.at)
    const length = Math.abs(label.at[0] - inner[0]) + Math.abs(label.at[1] - inner[1])
    return [{ label, seg, way, short: Math.max(0, up(textWidth(label.net) + (way === 'right' ? gap : 0)) - length), line: `${way} ${['left', 'right'].includes(way) ? label.at[0] : label.at[1]}` }]
  })
  for (const end of ends) {
    const by = Math.max(...ends.filter(item => item.line === end.line).map(item => item.short))
    end.to = end.label.at.map((v, i) => v + WAYS[end.way][i] * by)
  }
  for (const { label, seg, to } of ends) {
    seg[same(seg[0], label.at) ? 0 : 1] = to
    label.at = to
  }
}

/** 整块平移。 */
export function shift(piece, [dx, dy]) {
  const move = ([x, y]) => [x + dx, y + dy]
  return {
    components: piece.components.map(({ attrs, ...item }) => ({ ...item, x: item.x + dx, y: item.y + dy, attrs: { ...attrs, designator: move(attrs.designator), name: move(attrs.name) } })),
    wires: piece.wires.map(line => line.map(move)),
    labels: piece.labels.map(item => ({ ...item, at: move(item.at) })),
    flags: piece.flags.map(item => ({ ...item, at: move(item.at) })),
    notes: piece.notes.map(item => ({ ...item, at: move(item.at) })),
    formulas: piece.formulas.map(item => ({ ...item, at: move(item.at) })),
  }
}

/** 只含这一块的电路，放在 A3 左上角，用来单独核对。 */
function alone(piece, name, connections) {
  const { area } = pageGeometry('A3')
  const at = [area.minX, Math.floor((area.maxY - piece.size[1]) / GRID) * GRID]
  const { components, notes, formulas, ...drawn } = shift(piece, at)
  const lcsc = new Map(connections.components.map(item => [item.ref, item]))
  const here = pin => piece.refs.includes(pin.split('.')[0])
  return {
    page: 'A3',
    components: components.map(item => ({ rotation: 0, mirror: false, ...lcsc.get(item.ref), ...item })),
    blocks: [{ name, refs: piece.refs, notes, formulas, frame: { minX: at[0], minY: at[1], maxX: at[0] + piece.size[0], maxY: at[1] + piece.size[1] } }],
    nets: connections.nets.map(net => ({ ...net, pins: net.pins.filter(here) })).filter(net => net.pins.length > 0),
    no_connect: connections.no_connect.filter(here),
    ...drawn,
  }
}

/**
 * 一个模块的画法换成工程里的样子，坐标以框的左下角为原点。
 * @param {{block, data, binding, drawing, sha256}} kept 工程里存的模块副本
 * @param {object} use wish/module-use.json
 * @param {object} connections 已固定的连接关系（模块已经展开）
 * @param {object} symbols {C编号: {bbox, pins}}
 * @param {(circuit) => {problems: string[], moves: object[]}} plan 核对一张图，见 planDrawing
 * @returns {{block, ready: true, size, refs, ...画法} | {block, ready: false, why: string[], ...}}
 */
export function carryDrawing(kept, use, connections, symbols, plan, style) {
  const { block, data, binding, drawing } = kept
  const no = (...why) => ({ block, ready: false, why })
  if (drawing === undefined) return no('工程里的模块副本没有存画法（这个工程是程序会搬画法之前选的模块）')
  if (moduleDigest(data, drawing) !== kept.sha256) return no('副本里的 drawing.json 和选用时不是同一份')
  const used = use.modules.find(item => item.block === block)
  const placed = new Map(used.parts.map(part => [part.ref, part]))
  const ref = item => use.refs[`${block} ${item}`]
  for (const { ref: old, lcsc } of used.parts) {
    const now = new Map((symbols[lcsc]?.pins ?? []).map(pin => [String(pin.number), pin]))
    const then = drawing.symbols?.[old] ?? []
    if (then.length !== now.size || then.some(({ number, offset: [x, y] }) => now.get(String(number))?.x !== x || now.get(String(number))?.y !== y)) return no(`${ref(old)}（${lcsc}）的符号和画模块时不一样，引脚的位置变了`)
  }

  // 模块的网络在工程里叫什么：看它的引脚接到了哪。没接的可选端口找不到，线和标签一起去掉。
  const owner = new Map(connections.nets.flatMap(net => net.pins.map(pin => [pin, net])))
  const names = new Map()
  for (const net of data.nets) for (const pin of net.pins) {
    const [, old, number] = /^([^.]+)\.([^(]+)/u.exec(pin)
    if (!placed.has(old)) continue
    const library = binding.parts.find(item => item.ref === old).pins.find(item => item.module === number).library
    const found = owner.get(`${ref(old)}.${library}`)
    if (found) names.set(net.name, found)
  }

  const components = drawing.components.filter(item => placed.has(item.ref)).map(({ attrs, ...item }) => ({ ...item, ref: ref(item.ref), attrs: { ...attrs } }))
  let marks = [...drawing.labels, ...drawing.flags].filter(item => names.has(item.net)).map(item => ({ net: names.get(item.net).name, kind: names.get(item.net).kind, at: [...item.at] }))
  const pinsAt = new Set(plan.pinsAt(components.map(item => ({ ...item, lcsc: placed.get(drawing.components.find(old => ref(old.ref) === item.ref).ref).lcsc })), connections.no_connect))
  let segs = segments(drawing.wires)
  ;({ segs, marks } = prune(segs, marks, pinsAt))
  segs = segs.map(s => s.map(p => [...p]))
  const { innerGap, textAt } = style.config.label
  const labels = marks.filter(mark => mark.kind === 'signal')
  const flags = marks.filter(mark => mark.kind !== 'signal')
  stretch(segs, labels, innerGap)

  // 加长以后伸出框的，框跟着放大。
  const boxes = marks.flatMap((mark) => {
    const seg = segs.find(s => s.some(p => same(p, mark.at)))
    const inner = same(seg[0], mark.at) ? seg[1] : seg[0]
    const way = wayOf(inner, mark.at)
    return [mark.kind === 'signal' ? labelAt(mark.net, mark.at, way, inner, { textAt, gap: innerGap }).box : flagBox(mark.at, way, mark.net, mark.kind !== 'power')]
  })
  const { pad } = style.config.frame
  const [width, height] = drawing.frame
  const reach = (side, limit) => Math.max(0, up(Math.max(0, ...boxes.map(box => (side.startsWith('min') ? limit - box[side] : box[side] - limit)))))
  const grow = { left: reach('minX', pad), right: reach('maxX', width - pad), bottom: reach('minY', pad - 5), top: reach('maxY', height - pad) }
  const place = new Map(drawing.texts.map(item => [item.id, item.at]))
  const lines = moduleTexts([kept], use).map((item, i) => ({ kind: item.kind, text: item.text, at: place.get(data.texts[i].id) }))
  const text = kind => lines.filter(item => item.kind === kind && item.at).map(({ text: words, at }) => ({ text: words, at }))
  const bare = list => list.map(({ net, at }) => ({ net, at }))
  let piece = {
    ...shift({ components, wires: segs, labels: bare(labels), flags: bare(flags), notes: text('note'), formulas: text('formula') }, [grow.left, grow.bottom]),
    refs: components.map(item => item.ref),
    size: [width + grow.left + grow.right, height + grow.bottom + grow.top],
  }

  // 去掉了器件，框里会空出一大块：收到贴住剩下的东西，不然画图规范过不去。
  if (components.length < drawing.components.length) {
    const circuit = alone(piece, block, connections)
    const [used] = plan.check(circuit).used
    const { frame } = circuit.blocks[0]
    const down = value => Math.max(0, Math.floor(value / GRID) * GRID)
    const cut = { left: down(used.minX - used.region.minX), right: down(used.region.maxX - used.maxX), bottom: down(used.minY - used.region.minY), top: down(used.region.maxY - used.maxY) }
    // 标题在右下角，至少留得下它。
    const spare = Math.max(0, frame.maxX - frame.minX - cut.left - cut.right - 2 * pad - textWidth(block))
    if (spare === 0) cut.right = Math.max(0, cut.right - up(textWidth(block)))
    piece = { ...shift(piece, [-cut.left, -cut.bottom]), refs: piece.refs, size: [piece.size[0] - cut.left - cut.right, piece.size[1] - cut.bottom - cut.top] }
  }

  // 单独核对。位号、型号换了长短会压到东西，按程序找到的空位挪；标题挤到说明时把框放宽一点。
  let problems = []
  for (const wider of [0, 30, 60, 90]) {
    const trial = { ...piece, size: [piece.size[0] + wider, piece.size[1]] }
    for (let round = 0; round < 3; round++) {
      const circuit = alone(trial, block, connections)
      const { frame } = circuit.blocks[0]
      const checked = plan.check(circuit)
      problems = checked.problems
      if (problems.length === 0) return { block, ready: true, ...trial }
      if (checked.moves.length === 0) break
      trial.components = trial.components.map((item) => {
        const moved = checked.moves.filter(move => move.ref === item.ref)
        return moved.length === 0 ? item : { ...item, attrs: { ...item.attrs, ...Object.fromEntries(moved.map(({ attr, at }) => [attr, [at[0] - frame.minX, at[1] - frame.minY]])) } }
      })
    }
  }
  return { ...no(...problems.slice(0, 6), ...(problems.length > 6 ? [`另有 ${problems.length - 6} 处`] : [])), ...piece }
}

const POINT = { type: 'array', minItems: 2, items: { type: 'integer' } }
const LINES = CIRCUIT_SCHEMA.properties.blocks.items.properties.notes
/** 画法这一步，照搬模块画法的写法。 */
export const PLACE_SCHEMA = {
  type: 'array',
  description: '照搬画法的模块放在哪，只能是 module_drawings 里 ready 的',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['block', 'at'],
    properties: {
      block: { type: 'string', minLength: 1 },
      at: { ...POINT, description: '模块画法的左下角放在图页的哪里，5 的倍数' },
      frame: { type: 'array', minItems: 4, items: { type: 'integer' }, description: '框 [minX, minY, maxX, maxY]；不写就贴着模块的画法。要和同排、同列对齐，或在旁边添别的器件时写大一些' },
      title: { type: 'string', minLength: 1, description: '框右下角的标题；不写用功能块的名字' },
      refs: { type: 'array', items: { type: 'string' }, description: '画在同一个框里的其他器件，照常写进 components' },
      notes: { ...LINES, description: '说明文字，坐标是图页上的；不写用模块自带的，写空数组就不要' },
      formulas: { ...LINES, description: '公式，写法同 notes' },
    },
  },
}

/** 把照搬的模块并进 Agent 交的画法。carried 是 carryDrawing 的结果。返回 {problems, data}。 */
export function placeModules(data, carried) {
  const { modules, ...rest } = data
  const problems = []
  const seen = new Set()
  const list = name => (Array.isArray(rest[name]) ? rest[name] : [])
  const out = { ...rest, components: [...list('components')], blocks: [...list('blocks')], wires: [...list('wires')], labels: [...list('labels')], flags: [...list('flags')] }
  for (const item of modules) {
    const block = item.block.trim()
    const piece = carried.find(entry => entry.block === block)
    if (piece === undefined) { problems.push(`modules 里的“${block}”没有用模块`); continue }
    if (!piece.ready) { problems.push(`“${block}”的画法搬不过来：${piece.why.join('；')}。这一块自己排，写进 components、blocks、wires`); continue }
    if (seen.has(block)) { problems.push(`modules 里的“${block}”写了两次`); continue }
    seen.add(block)
    const twice = piece.refs.filter(ref => list('components').some(component => component?.ref === ref))
    if (twice.length > 0) { problems.push(`${twice.join('、')} 已经随“${block}”的画法放好，不要再写进 components；要自己排这一块，就把它从 modules 里去掉`); continue }
    const drawn = shift(piece, item.at)
    out.components.push(...drawn.components)
    for (const name of ['wires', 'labels', 'flags']) out[name].push(...drawn[name])
    out.blocks.push({ name: item.title ?? block, refs: [...piece.refs, ...(item.refs ?? [])], frame: item.frame ?? [item.at[0], item.at[1], item.at[0] + piece.size[0], item.at[1] + piece.size[1]], notes: item.notes ?? drawn.notes, formulas: item.formulas ?? drawn.formulas })
  }
  return { problems, data: out }
}
