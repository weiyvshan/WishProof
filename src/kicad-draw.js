// 把 KiCad 原理图画成 SVG，给人审核用：每个器件是一组图形，带着位号和外框，页面上能点、能涂色。
// 只画看懂电路要用的：符号、引脚、连线、标签、文字和框。标题栏、图片不画，字体和 KiCad 里的不一样。
import { child, children, parseSexpr, plainPinName, properties } from './kicad.js'

const PAPER = { A0: [1189, 841], A1: [841, 594], A2: [594, 420], A3: [420, 297], A4: [297, 210], A5: [210, 148], A: [279.4, 215.9], B: [431.8, 279.4], C: [558.8, 431.8], D: [863.6, 558.8], E: [1117.6, 863.6], USLetter: [279.4, 215.9], USLegal: [355.6, 215.9], USLedger: [431.8, 279.4] }
const FONT = 1.27
const nums = (node, from = 1) => (node ?? []).slice(from).map(Number)
const num = value => String(Math.round(value * 1000) / 1000)
export const escapeXml = text => String(text).replace(/[&<>"]/gu, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char])
/** (hide yes)、(hide) 和 KiCad 6 单独一个 hide 都是隐藏。 */
const hidden = node => node !== undefined && (node.includes('hide') || (child(node, 'hide') !== undefined && child(node, 'hide')[1] !== 'no'))
const effects = node => child(node, 'effects') ?? []

function paperSize(root) {
  const [, name, ...rest] = child(root, 'paper') ?? ['paper', 'A4']
  const [width, height] = name === 'User' ? rest.map(Number) : PAPER[name] ?? PAPER.A4
  return rest.includes('portrait') ? [height, width] : [width, height]
}

const path = (points, closed = false) => `M${points.map(([x, y]) => `${num(x)} ${num(y)}`).join('L')}${closed ? 'Z' : ''}`
/** 过三点的圆弧。 */
function arcPath([a, b, c]) {
  const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]))
  if (Math.abs(d) < 1e-9) return path([a, b, c])
  const square = ([x, y]) => x * x + y * y
  const center = [(square(a) * (b[1] - c[1]) + square(b) * (c[1] - a[1]) + square(c) * (a[1] - b[1])) / d, (square(a) * (c[0] - b[0]) + square(b) * (a[0] - c[0]) + square(c) * (b[0] - a[0])) / d]
  const r = Math.hypot(a[0] - center[0], a[1] - center[1])
  const angle = ([x, y]) => Math.atan2(y - center[1], x - center[0])
  const turn = (from, to) => (angle(to) - angle(from) + 4 * Math.PI) % (2 * Math.PI)
  const forward = turn(a, b) < turn(a, c)
  const sweep = forward ? turn(a, c) : turn(c, a)
  return `M${num(a[0])} ${num(a[1])}A${num(r)} ${num(r)} 0 ${sweep > Math.PI ? 1 : 0} ${forward ? 1 : 0} ${num(c[0])} ${num(c[1])}`
}

/** 一行字。towards 是文字从锚点往哪边展开：[1,0] 右、[-1,0] 左、[0,-1] 上、[0,1] 下；竖着的字一律从下往上读。 */
function drawText(content, [x, y], { towards = [1, 0], center = false, lift = 'middle', kind = 'note', size = FONT }) {
  if (content === '' || content === '~') return ''
  const upright = Math.abs(towards[1]) > 0.5
  const anchor = center ? 'middle' : (upright ? towards[1] < 0 : towards[0] > 0) ? 'start' : 'end'
  // 上划线写成 ~{EN}。
  const spans = plainPinName(content).split(/(~\{[^}]*\})/u).map(piece => (/^~\{/u.test(piece) ? `<tspan text-decoration="overline">${escapeXml(piece.slice(2, -1))}</tspan>` : escapeXml(piece))).join('')
  const dy = { middle: 0.35, above: -0.25, below: 0.95 }[lift] * size * 1.3
  const lines = spans.split(/\\n|\n/u)
  const body = lines.length === 1 ? spans : lines.map((line, i) => `<tspan x="0" dy="${i === 0 ? 0 : num(size * 1.6)}">${line}</tspan>`).join('')
  return `<text class="t-${kind}" font-size="${num(size * 1.3)}" text-anchor="${anchor}" transform="translate(${num(x)} ${num(y)})${upright ? ' rotate(-90)' : ''}" y="${num(lines.length === 1 ? dy : dy - (lift === 'above' ? (lines.length - 1) * size * 1.6 : 0))}">${body}</text>`
}

const DIRECTION = { 0: [1, 0], 90: [0, -1], 180: [-1, 0], 270: [0, 1] }
const sizeOf = node => Number(child(child(effects(node), 'font') ?? [], 'size')?.[1] ?? FONT)

/** 图页、符号上直接画的线和形状。xf 把坐标换到图页上。 */
function drawShapes(node, xf, seen = () => {}) {
  const out = []
  const put = (points, d) => { points.forEach(seen); return d }
  const style = shape => `${child(shape, 'stroke') && child(child(shape, 'stroke'), 'type')?.[1] === 'dash' ? ' stroke-dasharray="1.5 1"' : ''} class="${{ outline: 'solid', background: 'body' }[child(child(shape, 'fill') ?? [], 'type')?.[1]] ?? 'line'}"`
  for (const shape of node) {
    if (!Array.isArray(shape)) continue
    const at = key => xf(nums(child(shape, key)))
    if (shape[0] === 'polyline') { const points = children(child(shape, 'pts') ?? [], 'xy').map(item => xf(nums(item))); if (points.length > 1) out.push(`<path${style(shape)} d="${put(points, path(points))}"/>`) }
    if (shape[0] === 'rectangle') { const [[x1, y1], [x2, y2]] = [nums(child(shape, 'start')), nums(child(shape, 'end'))]; const points = [[x1, y1], [x2, y1], [x2, y2], [x1, y2]].map(xf); out.push(`<path${style(shape)} d="${put(points, path(points, true))}"/>`) }
    if (shape[0] === 'circle') { const [x, y] = at('center'); const r = Number(child(shape, 'radius')?.[1]); put([[x - r, y - r], [x + r, y + r]]); out.push(`<circle${style(shape)} cx="${num(x)}" cy="${num(y)}" r="${num(r)}"/>`) }
    if (shape[0] === 'arc' && child(shape, 'mid')) { const points = ['start', 'mid', 'end'].map(at); out.push(`<path${style(shape)} d="${put(points, arcPath(points))}"/>`) }
  }
  return out.join('')
}

/** 符号的坐标（Y 向上）→ 图页的坐标（Y 向下）：先转，再镜像，再平移。 */
export function placer(node) {
  const [x, y, angle = 0] = nums(child(node, 'at'))
  const [cos, sin] = [[1, 0], [0, 1], [-1, 0], [0, -1]][((Math.round(angle / 90) % 4) + 4) % 4]
  const mirror = child(node, 'mirror')?.[1]
  const turn = ([px, py]) => { const [u, v] = [px * cos - py * sin, px * sin + py * cos]; return [mirror === 'y' ? -u : u, mirror === 'x' ? v : -v] }
  return { turn, xf: point => { const [u, v] = turn(point); return [x + u, y + v] } }
}

/** 这个放置用到的图形：公共的（单元 0）和自己那个单元的。 */
function unitsOf(node, library) {
  const symbol = library.get(child(node, 'lib_name')?.[1] ?? child(node, 'lib_id')?.[1])
  const unit = child(node, 'unit')?.[1] ?? '1'
  const style = child(node, 'convert')?.[1] ?? child(node, 'body_style')?.[1] ?? '1'
  return { symbol, units: symbol === undefined ? [] : children(symbol, 'symbol').filter((item) => { const [, u, s] = /_(\d+)_(\d+)$/u.exec(item[1]) ?? []; return (u === '0' || u === unit) && (s === '0' || s === style) }) }
}

/** 引脚的编号、名字和接线点。 */
export function pinEnds(node, library) {
  const { xf } = placer(node)
  return unitsOf(node, library).units.flatMap(unit => children(unit, 'pin')).map(pin => ({ number: child(pin, 'number')?.[1] ?? '', at: xf(nums(child(pin, 'at'))) }))
}

function drawSymbol(node, library, ref) {
  const { xf, turn } = placer(node)
  const { symbol, units } = unitsOf(node, library)
  const box = [Infinity, Infinity, -Infinity, -Infinity]
  const seen = ([x, y]) => { box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y); box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y) }
  const names = child(symbol ?? [], 'pin_names')
  const offset = Number(child(names ?? [], 'offset')?.[1] ?? 0.508)
  const [hideNames, hideNumbers] = [hidden(names), hidden(child(symbol ?? [], 'pin_numbers'))]
  const out = units.map(unit => drawShapes(unit, xf, seen))
  for (const pin of units.flatMap(unit => children(unit, 'pin'))) {
    if (hidden(pin)) continue
    const [px, py, angle = 0] = nums(child(pin, 'at'))
    const length = Number(child(pin, 'length')?.[1] ?? 2.54)
    const step = [Math.round(Math.cos(angle * Math.PI / 180)), Math.round(Math.sin(angle * Math.PI / 180))]
    const [from, to] = [xf([px, py]), xf([px + step[0] * length, py + step[1] * length])]
    const towards = turn(step)
    seen(from); seen(to)
    if (length > 0) out.push(`<path class="pin" d="${path([from, to])}"/>`)
    const middle = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2]
    const [name, number] = [child(pin, 'name'), child(pin, 'number')]
    const inside = offset > 0
    if (!hideNumbers && !hidden(effects(number))) out.push(drawText(number?.[1] ?? '', middle, { towards, center: true, lift: inside || hideNames || name?.[1] === '~' ? 'above' : 'below', kind: 'pin', size: sizeOf(number) * 0.85 }))
    if (!hideNames && !hidden(effects(name)) && name?.[1] !== number?.[1]) out.push(drawText(name?.[1] ?? '', inside ? [to[0] + towards[0] * offset, to[1] + towards[1] * offset] : middle, { towards, center: !inside, lift: inside ? 'middle' : 'above', kind: 'pin', size: sizeOf(name) * 0.9 }))
  }
  const fields = children(node, 'property').map(field => (field[1] === 'private' ? field.slice(1) : field)).map(field => ['property', ...field.slice(1)])
  for (const field of fields) {
    if (!['Reference', 'Value'].includes(field[1]) || hidden(effects(field)) || hidden(field)) continue
    const [x, y, angle = 0] = nums(child(field, 'at'))
    const justify = child(effects(field), 'justify') ?? []
    const side = justify.includes('left') ? 1 : justify.includes('right') ? -1 : 0
    // 字的朝向跟着符号转：先按符号自己的坐标定展开方向，再换到图页上。
    const lean = turn(angle % 180 === 0 ? [1, 0] : [0, 1])
    out.push(drawText(field[1] === 'Reference' ? ref ?? field[2] : field[2], [x, y], { towards: side === 0 ? lean : lean.map(item => item * side), center: side === 0, kind: field[1] === 'Reference' ? 'ref' : 'value', size: sizeOf(field) }))
  }
  return { svg: out.join(''), box: box[0] === Infinity ? undefined : box }
}

function drawLabel(node) {
  const [x, y, angle = 0] = nums(child(node, 'at'))
  const towards = DIRECTION[((angle % 360) + 360) % 360] ?? [1, 0]
  const size = sizeOf(node)
  if (node[0] === 'label') return drawText(node[1], [x, y], { towards, lift: 'above', kind: 'label', size })
  // 全局、层次标签外面有一圈框。
  const width = plainPinName(node[1]).replace(/[~{}]/gu, '').length * size * 0.82 + size * 2
  const half = size * 0.95
  const at = (along, across) => [x + towards[0] * along - towards[1] * across, y + towards[1] * along + towards[0] * across]
  return `<path class="tag" d="${path([at(0, 0), at(half, -half), at(width, -half), at(width, half), at(half, half)], true)}"/>${drawText(node[1], at(size * 1.1, 0), { towards, kind: 'label', size })}`
}

/**
 * 每次放置的图页各画一张。
 * @param {Map<string, string>} files 文件名 → 内容
 * @param {object[]} symbols placedSymbols 的结果
 * @returns {{name?: string, width: number, height: number, svg: string, boxes: Record<string, number[][]>}[]}
 *   svg 是 <svg> 里面的内容，单位毫米；每个器件是 <g class="part" data-ref>。boxes 是器件的外框 [x1,y1,x2,y2]，多单元的有几个
 */
export function drawSheets(files, symbols) {
  return [...new Set(symbols.map(symbol => symbol.sheet))].map((sheet) => {
    const list = symbols.filter(symbol => symbol.sheet === sheet)
    const root = parseSexpr(files.get(list[0].file))
    const library = new Map(children(child(root, 'lib_symbols') ?? [], 'symbol').map(item => [item[1], item]))
    const refs = new Map(list.map(symbol => [symbol.uuid, symbol.ref]))
    const [width, height] = paperSize(root)
    const flat = point => point
    const out = [`<g class="sheet">${drawShapes(root, flat)}</g>`]
    for (const node of children(root, 'sheet')) {
      const [[x, y], [w, h]] = [nums(child(node, 'at')), nums(child(node, 'size'))]
      const props = properties(node)
      out.push(`<path class="line" d="${path([[x, y], [x + w, y], [x + w, y + h], [x, y + h]], true)}"/>${drawText(props.Sheetname ?? props['Sheet name'] ?? '', [x, y - 0.5], { lift: 'above' })}`)
      for (const pin of children(node, 'pin')) { const [px, py, angle = 0] = nums(child(pin, 'at')); out.push(drawText(pin[1], [px, py], { towards: (DIRECTION[angle] ?? [1, 0]).map(item => -item), kind: 'label', size: sizeOf(pin) })) }
    }
    for (const kind of ['wire', 'bus', 'bus_entry']) for (const node of children(root, kind)) {
      const points = kind === 'bus_entry' ? [nums(child(node, 'at')), nums(child(node, 'at')).map((value, i) => value + nums(child(node, 'size'))[i])] : children(child(node, 'pts') ?? [], 'xy').map(item => nums(item))
      out.push(`<path class="${kind === 'wire' ? 'wire' : 'bus'}" d="${path(points)}"/>`)
    }
    for (const node of children(root, 'junction')) { const [x, y] = nums(child(node, 'at')); out.push(`<circle class="dot" cx="${num(x)}" cy="${num(y)}" r="0.45"/>`) }
    for (const node of children(root, 'no_connect')) { const [x, y] = nums(child(node, 'at')); out.push(`<path class="open" d="M${num(x - 0.6)} ${num(y - 0.6)}l1.2 1.2M${num(x + 0.6)} ${num(y - 0.6)}l-1.2 1.2"/>`) }
    for (const kind of ['label', 'global_label', 'hierarchical_label', 'directive_label']) for (const node of children(root, kind)) out.push(drawLabel(node))
    for (const kind of ['text', 'text_box']) for (const node of children(root, kind)) {
      const [x, y, angle = 0] = nums(child(node, 'at'))
      if (kind === 'text_box') { const [w, h] = nums(child(node, 'size')); out.push(`<path class="line" d="${path([[x, y], [x + w, y], [x + w, y + h], [x, y + h]], true)}"/>${drawText(node[1], [x + 1, y + 1], { lift: 'below', size: sizeOf(node) })}`); continue }
      const justify = child(effects(node), 'justify') ?? []
      const lean = DIRECTION[((angle % 360) + 360) % 360] ?? [1, 0]
      const side = justify.includes('left') ? 1 : justify.includes('right') ? -1 : 0
      out.push(drawText(node[1], [x, y], { towards: side < 0 ? lean.map(item => -item) : lean, center: side === 0, lift: justify.includes('bottom') ? 'above' : justify.includes('top') ? 'below' : 'middle', size: sizeOf(node) }))
    }
    const boxes = {}
    for (const node of children(root, 'symbol')) {
      const ref = refs.get(child(node, 'uuid')?.[1])
      const { svg, box } = drawSymbol(node, library, ref)
      out.push(ref === undefined ? `<g class="mark">${svg}</g>` : `<g class="part" data-ref="${escapeXml(ref)}">${svg}</g>`)
      if (ref !== undefined && box !== undefined) boxes[ref] = [...(boxes[ref] ?? []), box]
    }
    return { ...(list[0].sheet_name === undefined ? {} : { name: list[0].sheet_name }), width, height, svg: out.join('\n'), boxes }
  })
}
