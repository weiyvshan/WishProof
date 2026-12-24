// 读 KiCad 文件，核对导入嘉立创EDA之后的连接。只做文本和数据处理，不碰编辑器。
//
// 核对以 KiCad 的 PCB 文件为准：每个焊盘都写明了编号和网络，不用自己从原理图的线段推算连接。
import { LedgerError } from './ledger.js'

const TOKEN = /\s+|([()])|"([^"\\]*(?:\\[\s\S][^"\\]*)*)"|([^\s()"]+)/gy
const ESCAPES = { n: '\n', r: '\r', t: '\t' }
const unescape = text => (text.includes('\\') ? text.replace(/\\([\s\S])/gu, (_, c) => ESCAPES[c] ?? c) : text)

/** 把 KiCad 的 S 表达式读成嵌套数组，叶子都是字符串：(net 1 "GND") → ['net', '1', 'GND']。 */
export function parseSexpr(text) {
  const top = []
  const stack = []
  let current = top
  TOKEN.lastIndex = text.charCodeAt(0) === 0xFEFF ? 1 : 0
  while (TOKEN.lastIndex < text.length) {
    const at = TOKEN.lastIndex
    const token = TOKEN.exec(text)
    if (token === null) throw new LedgerError('BAD_KICAD', `KiCad 文件第 ${text.slice(0, at).split('\n').length} 行读不懂（引号没有配对）`)
    if (token[1] === '(') {
      const node = []
      current.push(node)
      stack.push(current)
      current = node
    } else if (token[1] === ')') {
      if (stack.length === 0) throw new LedgerError('BAD_KICAD', 'KiCad 文件括号不配对')
      current = stack.pop()
    } else if (token[2] !== undefined) current.push(unescape(token[2]))
    else if (token[3] !== undefined) current.push(token[3])
  }
  if (stack.length > 0 || top.length !== 1 || !Array.isArray(top[0])) throw new LedgerError('BAD_KICAD', 'KiCad 文件不完整（括号不配对，可能没下载全）')
  return top[0]
}

export const children = (node, key) => node.filter(item => Array.isArray(item) && item[0] === key)
export const child = (node, key) => node.find(item => Array.isArray(item) && item[0] === key)
const text = (node, key) => child(node, key)?.[1]

function expect(root, head, file) {
  if (root[0] !== head) throw new LedgerError('BAD_KICAD', `${file} 不是 KiCad 6 以上的 ${head} 文件（开头是 ${String(root[0]).slice(0, 30)}）`)
}

export function properties(node) {
  return Object.fromEntries(children(node, 'property').map(item => {
    // KiCad 9 可以写成 (property private "名称" "值")。
    const [key, value] = item[1] === 'private' ? [item[2], item[3]] : [item[1], item[2]]
    return [key, typeof value === 'string' ? value : '']
  }))
}

// ---- 原理图 ----

/** 这张原理图引用的子图文件（相对这张图所在的目录）。 */
export function sheetFiles(root) {
  return [...new Set(children(root, 'sheet').map(sheet => {
    const props = properties(sheet)
    return props.Sheetfile ?? props['Sheet file'] ?? ''
  }).filter(Boolean))]
}

const isPowerFlag = node => /(^|:)PWR_FLAG$/u.test(text(node, 'lib_id') ?? '') || /^#FLG/u.test(properties(node).Reference ?? '')

/** 根节点下一层各个节点在原文里的起止位置。 */
function topLevelSpans(source) {
  const spans = []
  let depth = 0
  let start = 0
  TOKEN.lastIndex = 0
  while (TOKEN.lastIndex < source.length) {
    const at = TOKEN.lastIndex
    const token = TOKEN.exec(source)
    if (token === null) break
    if (token[1] === '(') {
      depth++
      if (depth === 2) start = at
    } else if (token[1] === ')') {
      if (depth === 2) spans.push([start, at + 1])
      depth--
    }
  }
  return spans
}

/**
 * 去掉原理图里的 PWR_FLAG 符号，其余原样保留。
 * 它在 KiCad 里只告诉 ERC“这个网络有电源”，不影响连接；嘉立创EDA 的导入接口（4.1.140 实测）却把它当成
 * 名叫 PWR_FLAG 的全局网络，放了它的网络会全部并成一个（电源和地短接）。
 */
export function stripPowerFlags(source) {
  let out = ''
  let from = 0
  let removed = 0
  for (const [start, end] of topLevelSpans(source)) {
    if (!/^\(\s*symbol[\s(]/u.test(source.slice(start, start + 40))) continue
    if (!isPowerFlag(parseSexpr(source.slice(start, end)))) continue
    out += source.slice(from, start)
    from = end
    removed++
  }
  return { text: out + source.slice(from), removed }
}

/** 按 rename(原路径) 改写这张图引用的子图文件名，其余原样保留；rename 返回 undefined 时不改。 */
export function renameSheetFiles(source, rename) {
  let out = ''
  let from = 0
  for (const [start, end] of topLevelSpans(source)) {
    if (!/^\(\s*sheet[\s(]/u.test(source.slice(start, start + 40))) continue
    out += source.slice(from, start) + source.slice(start, end).replace(/(\(\s*property\s+"Sheet ?file"\s+)("[^"\\]*(?:\\[\s\S][^"\\]*)*")/gu, (all, head, quoted) => {
      const next = rename(unescape(quoted.slice(1, -1)))
      return next === undefined ? all : `${head}"${next.replace(/["\\]/gu, '\\$&')}"`
    })
    from = end
  }
  return out + source.slice(from)
}

// 位号、数值、封装单独核对；ki_ 开头的是符号库的说明；其余几个导入后换了名字或由编辑器自己填。
const OWN_FIELDS = new Set(['Reference', 'Value', 'Footprint', 'Datasheet', 'Description', 'Sheetname', 'Sheetfile', 'Sheet name', 'Sheet file'])
const userFields = props => Object.fromEntries(Object.entries(props).filter(([key, value]) => !OWN_FIELDS.has(key) && !key.startsWith('ki_') && value !== ''))

// 写明不贴的说法：DNP、DNI、NOPOP 这类缩写，或 do not populate、not fitted 这样的话。
const NOT_PLACED = /(?<![A-Za-z0-9])(DN[PIFM]|no[\s_-]*(pop|stuff)|do[\s_-]*not[\s_-]*(populate|place|fit|mount|stuff|install)|(not|un)[\s_-]*(populated|placed|fitted|mounted|stuffed|installed))(?![A-Za-z0-9])|不贴|不焊|空贴|不上件/iu
/** 数值栏里写着不贴。NC、NP 只有单独写时才算，别的地方它们多半是别的意思。 */
const saysNotPlaced = value => NOT_PLACED.test(value) || /^(NC|NP|NF|NM|N\/C)$/iu.test(value.trim())
/** KiCad 6 没有不贴的属性，常见的做法是加一个字段：字段值就写 DNP，或者字段名叫 DNP、值写 1、yes。 */
const fieldNotPlaced = fields => Object.entries(fields).some(([key, value]) => /^DN[PIFM]$/iu.test(value.trim()) || (/^DN[PIFM]$/iu.test(key) && /^(1|yes|y|true|x)$/iu.test(value.trim())))
/** 一处放置的两种标记：dnp 是写明不贴；no_bom 只是不进 BOM，排针、测试点也会这样标，不能当成不贴。 */
const marks = (dnp, noBom) => (dnp ? { dnp: true } : noBom ? { no_bom: true } : {})

const point = node => node?.slice(1, 3).map(Number)
/** 图页上写的字，从上到下、从左到右：[{text, at}]。 */
const drawnTexts = root => [
  ...children(root, 'text').map(item => ({ text: item[1], at: point(child(item, 'at')) ?? [NaN, NaN] })),
  // 文字框取框的中间，免得正好落在自己的边上。
  ...children(root, 'text_box').map(item => ({ text: item[1], at: middle(boxOf(item)) })),
].map(item => ({ ...item, text: String(item.text).replace(/\s+/gu, ' ').trim() })).filter(item => item.text !== '').sort((a, b) => a.at[1] - b.at[1] || a.at[0] - b.at[0])

const corners = ([x1, y1], [x2, y2]) => [[x1, y1], [x2, y1], [x2, y2], [x1, y2]]
const middle = frame => [(frame[0][0] + frame[2][0]) / 2, (frame[0][1] + frame[2][1]) / 2]
/** 文字框的四个角。没写大小时当成一个点。 */
function boxOf(node) {
  const [x, y] = point(child(node, 'at')) ?? [NaN, NaN]
  const [width, height] = point(child(node, 'size')) ?? [0, 0]
  return corners([x, y], [x + width, y + height])
}

/** 图页上写着“不贴”的文字：[{file, text}]。只有字，没说是哪个器件，要人对着图看。 */
export function placementTexts(files) {
  return [...files].flatMap(([file, source]) => drawnTexts(parseSexpr(source)).filter(item => NOT_PLACED.test(item.text)).map(item => ({ file, text: item.text })))
}

/** 图页上画的封闭线框，每个是一圈顶点：矩形、带边框的文字框、闭合的折线，和几条线拼成的框（KiCad 6 只能这样画）。 */
function drawnFrames(root) {
  const bordered = node => !(Number(text(child(node, 'stroke') ?? [], 'width')) < 0)
  const frames = [
    ...children(root, 'rectangle').map(node => corners(point(child(node, 'start')), point(child(node, 'end')))),
    ...children(root, 'text_box').filter(bordered).map(boxOf),
  ]
  const lines = []
  for (const line of children(root, 'polyline').map(node => children(child(node, 'pts') ?? [], 'xy').map(point))) {
    if (line.length > 3 && keyOf(line[0]) === keyOf(line.at(-1))) frames.push(line.slice(0, -1))
    else for (let i = 1; i < line.length; i++) lines.push([line[i - 1], line[i]])
  }
  return [...frames, ...closedLoops(lines)]
}

const keyOf = ([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`
/** p 在线段 a-b 中间（不含两头）。 */
const between = ([px, py], [ax, ay], [bx, by]) => {
  const along = (px - ax) * (bx - ax) + (py - ay) * (by - ay)
  const length = (bx - ax) ** 2 + (by - ay) ** 2
  return along > 0 && along < length && Math.abs((px - ax) * (by - ay) - (py - ay) * (bx - ax)) < 0.01 * Math.sqrt(length)
}

/** 一堆线段围出来的最小封闭区。相邻的框可以共用一条边、一个角，伸出来的杂线不影响。 */
function closedLoops(lines) {
  const spots = new Map(lines.flat().map(at => [keyOf(at), at]))
  const next = new Map([...spots.keys()].map(key => [key, new Set()]))
  // 横线、竖线只和同一行、同一列的端点比，几千条线的大图才不慢。
  const rows = [0, 1].map(axis => { const table = new Map(); for (const spot of spots) push(table, spot[1][axis].toFixed(2), spot); return table })
  const nearby = (a, b) => { const axis = [0, 1].find(item => a[item].toFixed(2) === b[item].toFixed(2)); return axis === undefined ? [...spots] : rows[axis].get(a[axis].toFixed(2)) }
  for (const [a, b] of lines) {
    // 别的线的端点落在这条线中间时，从那里断开。
    const stops = nearby(a, b).filter(([, at]) => between(at, a, b)).sort(([, p], [, q]) => Math.hypot(p[0] - a[0], p[1] - a[1]) - Math.hypot(q[0] - a[0], q[1] - a[1])).map(([key]) => key)
    const path = [keyOf(a), ...stops, keyOf(b)]
    for (let i = 1; i < path.length; i++) if (path[i] !== path[i - 1]) { next.get(path[i]).add(path[i - 1]); next.get(path[i - 1]).add(path[i]) }
  }
  // 只连着一条线的端点围不成框，去掉；去掉后又露出的接着去。
  const loose = [...next.keys()].filter(key => next.get(key).size === 1)
  for (const key of loose) for (const other of next.get(key)) { next.get(key).delete(other); next.get(other).delete(key); if (next.get(other).size === 1) loose.push(other) }

  const angle = (from, to) => Math.atan2(spots.get(to)[1] - spots.get(from)[1], spots.get(to)[0] - spots.get(from)[0])
  const around = new Map([...next].map(([key, others]) => [key, [...others].sort((a, b) => angle(key, a) - angle(key, b))]))
  const seen = new Set()
  const loops = []
  for (const [start, others] of around) for (const first of others) {
    const loop = []
    let [from, to] = [start, first]
    // 每到一点都拐向最靠同一侧的那条线，走一圈就是一个最小的区；反方向的一圈是外轮廓，面积是负的。
    while (!seen.has(`${from} ${to}`)) {
      seen.add(`${from} ${to}`)
      loop.push(spots.get(from))
      const turns = around.get(to)
      ;[from, to] = [to, turns.at(turns.indexOf(from) - 1)]
    }
    if (loop.length > 2 && signedArea(loop) > 0) loops.push(loop)
  }
  return loops
}

const signedArea = frame => frame.reduce((sum, [x, y], i) => { const [u, v] = frame[(i + 1) % frame.length]; return sum + x * v - u * y }, 0) / 2
const sizeOf = frame => Math.abs(signedArea(frame))
/** 点在不在框里：向右的射线和边相交奇数次。 */
const inside = (frame, [x, y]) => frame.reduce((hit, [x1, y1], i) => { const [x2, y2] = frame[(i + 1) % frame.length]; return (y1 > y) !== (y2 > y) && x < (x2 - x1) * (y - y1) / (y2 - y1) + x1 ? !hit : hit }, false)

/**
 * 原图怎么分块：作者画的框，和一张张子图。框是作者的画法，不一定等于一项功能，只当线索用。
 * @param {Map<string, string>} files 文件名 → 内容
 * @param {object[]} symbols placedSymbols 的结果
 * @returns {{sheet?: string, texts: string[], refs: string[]}[]} texts 是这一块里写的字，标题多半是第一条；不在任何框里、也不在子图里的器件不列
 */
export function drawnAreas(files, symbols) {
  const areas = []
  for (const sheet of new Set(symbols.map(symbol => symbol.sheet))) {
    const list = symbols.filter(symbol => symbol.sheet === sheet)
    const [{ file, sheet_name: name }] = list
    const root = parseSexpr(files.get(file))
    const frames = drawnFrames(root).sort((a, b) => sizeOf(a) - sizeOf(b))
    // 框套着框时算最里面的那个。
    const blocks = [...frames, undefined].map(frame => ({ frame, refs: new Set(), texts: [] }))
    const around = at => blocks.filter(({ frame }) => frame === undefined || inside(frame, at))
    for (const symbol of list) around(symbol.at)[0].refs.add(symbol.ref)
    // 没有器件的小框（标题栏、说明）不算一块，里面的字归外面一层；标题写在框外、紧挨着上边线的，归那个框。
    const under = ([x, y]) => blocks.find(({ frame, refs }) => frame !== undefined && refs.size > 0 && Math.min(...frame.map(at => at[1])) - y > 0 && Math.min(...frame.map(at => at[1])) - y <= 5 && x >= Math.min(...frame.map(at => at[0])) - 1 && x <= Math.max(...frame.map(at => at[0])))
    for (const item of drawnTexts(root)) {
      const home = around(item.at).find(({ refs }) => refs.size > 0)
      ;((home?.frame === undefined ? under(item.at) : undefined) ?? home)?.texts.push(item.text)
    }
    for (const { frame, refs, texts } of blocks) if (refs.size > 0 && (frame !== undefined || name !== undefined)) areas.push({ ...(name === undefined ? {} : { sheet: name }), texts, refs: [...refs].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })) })
  }
  return areas
}

/**
 * 按层次展开整份原理图，每次放置一条：[{ref, value, footprint, fields, dnp?, no_bom?, file, sheet, sheet_name?, uuid, at}]，不含电源符号和还没编号的。
 * file、sheet、at 是画在哪个文件、哪次放置的图页、什么位置；sheet_name 只有子图才有。
 * 位号按“工程名＋放置路径”取：同一张图被别的工程用过、或子图删掉过，符号里会留着旧位号，不能算进来。
 * @param {Map<string, string>} files 文件名（相对工程目录，/ 分隔）→ 内容
 * @param {string[]} roots 顶层图的文件名
 * @param {{project: string, locate: (from: string, file: string) => string}} options locate 由子图的引用找到文件名
 */
export function placedSymbols(files, roots, { project, locate }) {
  const parsed = new Map([...files].map(([name, source]) => {
    const root = parseSexpr(source)
    expect(root, 'kicad_sch', name)
    return [name, root]
  }))
  const out = []
  const visit = (name, path, legacy, legacyPath, above = {}) => {
    const root = parsed.get(name)
    for (const node of children(root, 'symbol')) {
      const props = properties(node)
      const owners = children(child(node, 'instances') ?? [], 'project')
      const own = owners.filter(owner => owner[1] === project)
      const placed = (own.length > 0 ? own : owners).flatMap(owner => children(owner, 'path')).find(item => item[1] === path)
      // KiCad 6 把位号集中写在顶层图的 symbol_instances 里，路径以符号自己的编号结尾。
      const ref = text(placed ?? [], 'reference') ?? legacy.get(`${legacyPath}/${text(node, 'uuid')}`) ?? props.Reference ?? ''
      if (ref === '' || ref.startsWith('#') || ref.endsWith('?')) continue
      out.push({ ref, value: props.Value ?? '', footprint: props.Footprint ?? '', fields: userFields(props), ...marks(above.dnp || text(node, 'dnp') === 'yes' || saysNotPlaced(props.Value ?? '') || fieldNotPlaced(userFields(props)), above.no_bom || text(node, 'in_bom') === 'no'), file: name, sheet: path, uuid: text(node, 'uuid'), ...(above.name === undefined ? {} : { sheet_name: above.name }), at: point(child(node, 'at')) ?? [NaN, NaN] })
    }
    for (const sheet of children(root, 'sheet')) {
      const props = properties(sheet)
      const id = text(sheet, 'uuid')
      // 路径里已经有这张图，说明自己套自己，KiCad 不允许，遇到就停。
      if (path.split('/').includes(id)) throw new LedgerError('BAD_KICAD', `${name} 的子图循环引用`)
      visit(locate(name, props.Sheetfile ?? props['Sheet file'] ?? ''), `${path}/${id}`, legacy, `${legacyPath}/${id}`,
        // KiCad 8 起整张子图也能标不贴、不进 BOM，里面的器件都算。
        { dnp: above.dnp || text(sheet, 'dnp') === 'yes', no_bom: above.no_bom || text(sheet, 'in_bom') === 'no', name: props.Sheetname ?? props['Sheet name'] ?? '' })
    }
  }
  for (const name of roots) {
    const root = parsed.get(name)
    const legacy = new Map(children(child(root, 'symbol_instances') ?? [], 'path').map(item => [item[1], text(item, 'reference')]))
    visit(name, `/${text(root, 'uuid') ?? ''}`, legacy, '')
  }
  return out
}

// ---- PCB ----

const number = value => (value === undefined ? undefined : Number(value))
const netOf = pad => plainNet(child(pad, 'net')?.at(-1) ?? '')
/** KiCad 把名字里的斜杠写成 {slash}，两边统一成 /。 */
const plainNet = name => String(name).replaceAll('{slash}', '/')
/** 上划线的写法两边不同（KiCad 是 ~{INT}，导入后是 ~INT~），统一成 KiCad 的。 */
export const plainPinName = name => String(name ?? '').replaceAll('{slash}', '/').replace(/~([^~{}]+)~/gu, '~{$1}')

function footprintPart(node) {
  const props = properties(node)
  // KiCad 7 以前位号和数值写在 fp_text 里。
  const drawn = kind => children(node, 'fp_text').find(item => item[1] === kind)?.[2]
  const attrs = child(node, 'attr') ?? []
  const value = props.Value ?? drawn('value') ?? ''
  return {
    ref: props.Reference ?? drawn('reference') ?? '',
    value,
    footprint: node[1],
    side: text(node, 'layer') === 'B.Cu' ? 'bottom' : 'top',
    ...marks(attrs.includes('dnp') || saysNotPlaced(value) || fieldNotPlaced(userFields(props)), attrs.includes('exclude_from_bom')),
    fields: userFields(props),
    pads: children(node, 'pad').map((pad) => {
      const type = text(pad, 'pintype')?.replace(/\+no_connect$/u, '')
      return { number: pad[1], name: plainPinName(text(pad, 'pinfunction')), net: netOf(pad), ...(type ? { type } : {}) }
    }),
  }
}

/** 板框的外接矩形，单位 mm；圆弧只看起点、中点、终点。 */
function outline(root) {
  const xs = []
  const ys = []
  const add = point => { if (point) { xs.push(Number(point[1])); ys.push(Number(point[2])) } }
  for (const node of root) {
    if (!Array.isArray(node) || !String(node[0]).startsWith('gr_') || text(node, 'layer') !== 'Edge.Cuts') continue
    if (node[0] === 'gr_circle') {
      const [, cx, cy] = child(node, 'center').map(Number)
      const [, ex, ey] = child(node, 'end').map(Number)
      const r = Math.hypot(ex - cx, ey - cy)
      xs.push(cx - r, cx + r)
      ys.push(cy - r, cy + r)
    } else {
      for (const key of ['start', 'mid', 'end']) add(child(node, key))
      for (const point of children(child(node, 'pts') ?? [], 'xy')) add(point)
    }
  }
  if (xs.length === 0) return undefined
  const span = list => Math.round((Math.max(...list) - Math.min(...list)) * 100) / 100
  return { width: span(xs), height: span(ys) }
}

const smallest = list => list.filter(Number.isFinite).reduce((low, value) => Math.min(low, value), Infinity)
const orNothing = value => (value === Infinity ? undefined : value)

/** 读 .kicad_pcb：器件（带每个焊盘的编号、引脚名、网络）和板子的基本尺寸，长度单位 mm。 */
export function readBoard(source, file = 'PCB') {
  const root = parseSexpr(source)
  expect(root, 'kicad_pcb', file)
  const tracks = [...children(root, 'segment'), ...children(root, 'arc')]
  const vias = children(root, 'via')
  return {
    version: text(root, 'version'),
    copperLayers: (child(root, 'layers') ?? []).filter(layer => Array.isArray(layer) && /\.Cu$/u.test(layer[1])).length,
    outline: outline(root),
    tracks: tracks.length,
    vias: vias.length,
    zones: children(root, 'zone').length,
    minTrack: orNothing(smallest(tracks.map(track => number(text(track, 'width'))))),
    minVia: orNothing(smallest(vias.map(via => number(text(via, 'size'))))),
    minViaDrill: orNothing(smallest(vias.map(via => number(text(via, 'drill'))))),
    parts: [...children(root, 'footprint'), ...children(root, 'module')].map(footprintPart),
  }
}

// ---- 核对 ----

/** 没接到任何地方：没有网络，或 KiCad 给悬空焊盘起的名字。 */
export const isOpen = net => net === '' || /^(unconnected-\(|no_connect_)/u.test(net)

/** 没起名的网络自动取的名字：KiCad 的 Net-(U1-FB)，嘉立创EDA 的 $1N5。 */
export const isAutoNet = net => /^Net-\(|(^|\\)\$\d+N\d+$/u.test(net)

/** 按位号归到一起：{位号 → {引脚号 → 网络集合}}。同位号的（多单元符号、都叫 REF** 的孔）合并；没有编号的焊盘不算。 */
export function pinTable(parts) {
  const table = new Map()
  for (const part of parts) {
    if (!table.has(part.ref)) table.set(part.ref, new Map())
    const pins = table.get(part.ref)
    for (const pad of part.pads) {
      if (pad.number === '') continue
      if (!pins.has(pad.number)) pins.set(pad.number, new Set())
      pins.get(pad.number).add(isOpen(pad.net) ? '' : plainNet(pad.net))
    }
  }
  return table
}

const isSame = diff => ['missingParts', 'extraParts', 'missingPins', 'merged', 'split'].every(key => diff[key].length === 0)
const push = (map, key, value) => { if (map.has(key)) map.get(key).push(value); else map.set(key, [value]) }
const group = (entries, by, value) => {
  const out = new Map()
  for (const entry of entries) push(out, entry[by], entry[value])
  return out
}

/**
 * 逐引脚核对两份连接。比的是“哪些引脚连在一起”，不比网络名：没起名的网络两边自动取的名字本来就不同。
 * - missingParts：有接线的器件没了；extraParts：多出来的器件；idleParts：没有接线、另一边也没有的（安装孔、丝印图案），不算错。
 * - missingPins：有接线的引脚没了；extraPins：多出来的引脚。
 * - merged：本来分开的网络并成了一个；split：本来连在一起的断开了，pins 按断开后的样子分组，net 为空的是悬空的引脚。
 */
export function comparePins(expected, actual) {
  const diff = { parts: 0, pins: 0, missingParts: [], extraParts: [], idleParts: [], missingPins: [], extraPins: [], merged: [], split: [] }
  const entries = []
  for (const [ref, pins] of expected) {
    const other = actual.get(ref)
    const wired = [...pins.values()].some(nets => [...nets].some(Boolean))
    if (other === undefined) {
      (wired ? diff.missingParts : diff.idleParts).push(ref)
      continue
    }
    diff.parts++
    for (const [pin, nets] of pins) {
      const found = other.get(pin)
      if (found === undefined) {
        if ([...nets].some(Boolean)) diff.missingPins.push(`${ref}.${pin}`)
        continue
      }
      diff.pins++
      // 同一个编号有几个焊盘、又接着不同网络时，每个网络各算一条。
      const [a, b] = [[...nets].sort(), [...found].sort()]
      for (let i = 0; i < Math.max(a.length, b.length); i++) entries.push({ pin: `${ref}.${pin}`, want: a[Math.min(i, a.length - 1)], got: b[Math.min(i, b.length - 1)] })
    }
    for (const pin of other.keys()) if (!pins.has(pin)) diff.extraPins.push(`${ref}.${pin}`)
  }
  for (const ref of actual.keys()) if (!expected.has(ref)) diff.extraParts.push(ref)

  for (const [net, list] of group(entries.map(entry => ({ ...entry, self: entry })), 'got', 'self')) {
    if (net === '') continue
    const from = group(list, 'want', 'pin')
    const separate = [...from.keys()].filter(Boolean).length + (from.get('')?.length ?? 0)
    if (separate > 1) diff.merged.push({ net, from: [...from].map(([name, pins]) => ({ net: name, pins })) })
  }
  for (const [net, list] of group(entries.map(entry => ({ ...entry, self: entry })), 'want', 'self')) {
    if (net === '' || new Set(list.map(entry => entry.pin)).size < 2) continue
    const into = group(list, 'got', 'pin')
    if (into.size > 1 || into.has('')) diff.split.push({ net, into: [...into].map(([name, pins]) => ({ net: name, pins })) })
  }
  diff.ok = isSame(diff)
  return diff
}

/** 能不能拿这块板当对照：至少有一个带编号的焊盘接了网络。KiCad 新建工程时自带的空 PCB 不行。 */
export const isWired = parts => parts.some(part => part.pads.some(pad => pad.number !== '' && !isOpen(pad.net)))

/**
 * 逐引脚核对时同位号、同编号的焊盘是合在一起看的，少一个看不出来，所以另外数个数：
 * 每个位号的封装数，每个引脚的焊盘数。返回对不上的 [{item, want, got}]。
 */
export function compareCounts(expected, actual) {
  const count = parts => {
    const table = new Map()
    const add = key => table.set(key, (table.get(key) ?? 0) + 1)
    for (const part of parts) {
      add(part.ref)
      for (const pad of part.pads) if (pad.number !== '') add(`${part.ref}.${pad.number}`)
    }
    return table
  }
  const [a, b] = [count(expected), count(actual)]
  return [...new Set([...a.keys(), ...b.keys()])].filter(key => a.get(key) !== b.get(key)).map(item => ({ item, want: a.get(item) ?? 0, got: b.get(item) ?? 0 }))
}

/**
 * 分清“导入出的错”和“原工程本来就这样”：KiCad 的原理图里没有、只画在 PCB 上的器件，原理图里自然没有；
 * KiCad 原理图里有、PCB 上没有的，导入后多出来也是对的。两种都从差异里挪走，另外列出。
 */
export function settleParts(diff, refs) {
  const own = new Set(refs)
  diff.boardOnly = diff.missingParts.filter(ref => !own.has(ref))
  diff.schematicOnly = diff.extraParts.filter(ref => own.has(ref))
  diff.missingParts = diff.missingParts.filter(ref => own.has(ref))
  diff.extraParts = diff.extraParts.filter(ref => !own.has(ref))
  diff.ok = isSame(diff)
  return diff
}

/**
 * 拿 KiCad 原理图里的器件核对导入后的原理图：器件在不在，使用者自己填的字段（型号、厂家、料号等）变没变。
 * @returns {{checked: number, missing: string[], lost: {ref, field, want, got}[]}}
 */
export function compareFields(symbols, props) {
  const result = { checked: 0, missing: [], lost: [] }
  for (const symbol of symbols) {
    const found = props.get(symbol.ref)
    if (found === undefined) {
      if (!result.missing.includes(symbol.ref)) result.missing.push(symbol.ref)
      continue
    }
    for (const [field, want] of Object.entries({ Value: symbol.value, ...symbol.fields })) {
      if (want === '') continue
      result.checked++
      const got = String(found[field] ?? '')
      if (got.trim() !== want.trim()) result.lost.push({ ref: symbol.ref, field, want, got })
    }
  }
  return result
}

// ---- 统一格式的网表 ----

const MPN_FIELD = /^(mpn|mfr[ ._-]*(p\/?n|part.*)|mfg[ ._-]*(p\/?n|part.*)|manufacturer[ ._-]*(p\/?n|part.*)|part[ ._-]*(number|no\.?))$/iu
const pickMpn = fields => Object.entries(fields).find(([key, value]) => MPN_FIELD.test(key) && value.trim() !== '')?.[1].trim()
/** 立创编号没有统一的字段名（LCSC、JLCPCB Part、SPN1 都有人用），按写法认，名字像的优先。C1001 这样的位号写法一样，要排除。 */
const pickLcsc = (fields, ref) => {
  const hits = Object.entries(fields).filter(([, value]) => /^C\d{4,}$/u.test(value.trim()) && value.trim() !== ref)
  return (hits.find(([key]) => /lcsc|jlc|立创/iu.test(key)) ?? hits[0])?.[1].trim()
}

/** 导入后的网络名 → PCB 上的网络名，由两边都有的引脚对出来；一个对到几个的不收。 */
function netNames(board, drawn) {
  const names = new Map()
  for (const part of board) {
    const pads = new Map(part.pads.map(pad => [pad.number, pad.net]))
    for (const pad of drawn.get(part.ref)?.pads ?? []) {
      const net = pads.get(pad.number)
      if (net === undefined || isOpen(net) || isOpen(pad.net)) continue
      names.set(pad.net, names.has(pad.net) && names.get(pad.net) !== net ? undefined : net)
    }
  }
  return names
}

/**
 * 合成统一格式的网表。连接以 KiCad 的 PCB 为准；没有 PCB 时用导入后的原理图。
 * 引脚名优先取 PCB 里写的，没有时取原理图符号上的。符号上有、封装上没有的引脚标 no_pad。
 * 引脚的 type 是 KiCad 符号里标的电气类型（power_in、output 等），只有 PCB 里写了才有。
 * @param {{ref, value, footprint, pads}[]|undefined} board
 * @param {{ref, value, footprint, pads, fields}[]} schematic
 * 原理图改过、PCB 没有同步时以 PCB 为准，另外记下：schematic_value 是原理图上不同的数值，dnp_only_pcb 是只有 PCB 标了不贴。
 * @param {{ref, value?, dnp?, no_bom?}[]} symbols KiCad 原理图里的器件
 */
export function buildNetlist(board, schematic, symbols = []) {
  const marked = key => new Set(symbols.filter(symbol => symbol[key]).map(symbol => symbol.ref))
  const [unplaced, noBom] = [marked('dnp'), marked('no_bom')]
  const written = new Map(symbols.map(symbol => [symbol.ref, symbol.value?.trim()]))
  const drawn = new Map()
  for (const part of schematic) {
    const seen = drawn.get(part.ref)
    if (seen === undefined) drawn.set(part.ref, { ...part, pads: [...part.pads] })
    else seen.pads.push(...part.pads)
  }
  const parts = []
  const seen = new Set()
  const add = (part, pads) => {
    const pins = new Map()
    const key = pad => `${pad.number}\n${pad.net}`
    for (const pad of pads) {
      if (pad.number === '') continue
      const net = isOpen(pad.net) ? '' : plainNet(pad.net)
      pins.set(key({ ...pad, net }), { number: pad.number, name: plainPinName(pad.name), net, ...(pad.type ? { type: pad.type } : {}), ...(pad.no_pad ? { no_pad: true } : {}) })
    }
    if (pins.size === 0) return
    const fields = { ...(drawn.get(part.ref)?.fields ?? {}), ...(part.fields ?? {}) }
    const mpn = pickMpn(fields)
    const lcsc = pickLcsc(fields, part.ref)
    parts.push({
      ref: part.ref,
      value: part.value,
      ...(mpn ? { mpn } : {}),
      ...(lcsc ? { lcsc } : {}),
      footprint: part.footprint,
      ...(part.side ? { side: part.side } : {}),
      ...(written.get(part.ref) !== undefined && written.get(part.ref) !== part.value.trim() ? { schematic_value: written.get(part.ref) } : {}),
      ...marks(part.dnp || unplaced.has(part.ref) || saysNotPlaced(part.value), part.no_bom || noBom.has(part.ref)),
      ...(part.dnp && written.has(part.ref) && !unplaced.has(part.ref) ? { dnp_only_pcb: true } : {}),
      pins: [...pins.values()].sort((a, b) => a.number.localeCompare(b.number, 'en', { numeric: true })),
    })
  }
  // 原理图上多出来的引脚和器件，网络名也换成 PCB 上的叫法，免得同一个网络在表里分成两个。
  const names = netNames(board ?? [], drawn)
  const renamed = pad => ({ ...pad, net: names.get(pad.net) ?? pad.net })
  for (const part of board ?? []) {
    seen.add(part.ref)
    const symbol = drawn.get(part.ref)
    const pinNames = new Map((symbol?.pads ?? []).map(pad => [pad.number, pad.name]))
    const own = new Set(part.pads.map(pad => pad.number))
    add(part, [
      ...part.pads.map(pad => ({ ...pad, name: pad.name || pinNames.get(pad.number) || '' })),
      ...(symbol?.pads ?? []).filter(pad => !own.has(pad.number)).map(pad => ({ ...renamed(pad), no_pad: true })),
    ])
  }
  for (const [ref, part] of drawn) if (!seen.has(ref)) add(part, part.pads.map(renamed))
  parts.sort((a, b) => a.ref.localeCompare(b.ref, 'en', { numeric: true }))

  const nets = new Map()
  const open = []
  for (const part of parts) {
    for (const pin of part.pins) {
      const label = `${part.ref}.${pin.number}${pin.name && pin.name !== pin.number ? `(${pin.name})` : ''}`
      if (pin.net === '') open.push(label)
      else push(nets, pin.net, label)
    }
  }
  return {
    parts,
    nets: [...nets].map(([name, pins]) => ({ name, pins })).sort((a, b) => b.pins.length - a.pins.length || a.name.localeCompare(b.name, 'en')),
    no_connect: open,
  }
}
