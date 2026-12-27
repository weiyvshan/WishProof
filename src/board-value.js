// 板框约束的 value 写法是固定的，这里把它读成数。整段都要认得：认不出的字不能悄悄丢掉，
// 丢掉的可能是圆角、缺口，也可能是别的要求。text 只是给人看的说明，不从里面读形状。
// 长度都是毫米，原点在板子外接矩形的左下角。

export const SHAPE_FORMAT = '板框的写法（毫米，原点在板子外接矩形的左下角，几样之间用分号隔开）：“50x30mm”“圆形，直径 40mm”“圆角 R3”“左上角、右上角倒角 C2”“缺口 右边，中心离下边 10mm，宽 8mm，深 5mm”“开槽 20x2mm @ (25,15)”“开槽 直径 10mm @ (25,15)”，别的形状写出各个顶点“轮廓 (0,0) (50,0) (50,20) (30,30) (0,30)”，弧线边写转角和终点“(47,0) 弧90 (50,3)”，收尾是弧时最后再写一遍起点；有 DXF 结构图时用 wishproof dxf 转'
export const LIMIT_FORMAT = '限度的写法：“不超过 60x60mm”“不小于 40x20mm”“直径不超过 40mm”，只限一条边的写“宽不超过 25mm”（宽是短边）或“长不超过 80mm”（长是长边），几个限度用分号隔开'
const NOTCH_FORMAT = '缺口要写在哪条边、中心在哪、宽和深，如“缺口 右边，中心离下边 10mm，宽 8mm，深 5mm”'
const CUTOUT_FORMAT = '开槽要写大小和中心，如“开槽 20x2mm @ (25,15)”，圆的写“直径 10mm @ (25,15)”'

/** 全角换成半角，标点只留一种写法。 */
export const normalize = text => (text ?? '').normalize('NFKC').replace(/[、。]/gu, ',').replace(/\n/gu, ';').replace(/\s+/gu, ' ').replace(/\.(?!\d)/gu, ',').replace(/[−–—]/gu, '-').replace(/[×*]/gu, 'x')

const N = '(\\d+(?:\\.\\d+)?)'
const MM = '\\s*(?:mm|毫米)'
const SEP = '[\\s,]*'
const at = (source, flags = 'iuy') => new RegExp(source, flags)

const SIZE = at(`${N}(${MM})?\\s*x\\s*${N}(${MM})?(?:\\s*x\\s*${N}(${MM})?)?(?![\\d.])`) // 第三个数是板厚，只有整块板能写
const ROUND = at('圆形|圆板|圆盘|\\b(?:round|circular|circle)\\b')
const DIAMETER = at(`(?:(直径|[φø⌀]|diameter)|(半径|radius))\\s*:?\\s*${N}(?:${MM})?(?![\\d.x])`)
const LENGTH = at(`${N}${MM}(?!\\s*x)`)
const PATH_WORD = at('(?:轮廓|顶点|多边形|outline)\\s*:?\\s*')
const NUMBER = '\\s*(-?\\d+(?:\\.\\d+)?)\\s*(?:mm|毫米)?\\s*'
// 轮廓的顶点；前面写“弧90”的，从上一个顶点到它是转 90° 的圆弧（正为逆时针）。
const VERTEX = at(`${SEP}(?:弧\\s*(-?\\d+(?:\\.\\d+)?)\\s*(?:°|度)?\\s*)?\\(${NUMBER},${NUMBER}\\)`)
const CENTER = at(`${SEP}\\(${NUMBER},${NUMBER}\\)`)

const CORNER = '(?:[左右][上下]角?|[上下左右](?:边|侧|面)的?两个?角|四个?角|四周|其余|其他|每个角)'
const NAMES = `(?:${CORNER}(?:\\s*[,和及]?\\s*${CORNER})*)`
const CORNER_WORD = at(`(${NAMES})?\\s*(?:都?做|都?用|都?倒|的|是|为)*\\s*(倒?圆角|倒圆|倒角|切角|斜角)\\s*(?:半径|大小|尺寸)?\\s*:?\\s*[RC]?\\s*${N}(?:${MM})?(?![\\d.x])(?:\\s*\\((${NAMES})\\))?`)
const CORNER_LETTER = at(`(${NAMES})?\\s*(?:都?做|都?用|的|是|为)*\\s*([RC])\\s*${N}(?:${MM})?(?![\\d.x])\\s*(?:的?(?:圆角|倒角))?(?:\\s*\\((${NAMES})\\))?`)
const CORNER_BARE = at(`(?:${NAMES})?\\s*(?:倒?圆角|倒角|切角|斜角)`)

const NOTCH = at('(?:([左右上下])(?:侧|边|方)\\s*(?:的|有|开|一个)*\\s*)?(?:矩形)?(?:缺口|豁口|\\bnotch\\b)\\s*:?')
const NOTCH_PARTS = {
  measure: at(`${SEP}(?:中心)?\\s*(?:距离|离|距)\\s*([左右上下])\\s*(?:板边|边缘|侧|边)?\\s*:?\\s*${N}(?:${MM})?`),
  width: at(`${SEP}宽度?\\s*:?\\s*${N}(?:${MM})?`),
  depth: at(`${SEP}深度?\\s*:?\\s*${N}(?:${MM})?`),
  side: at(`${SEP}([左右上下])(?:侧|边|方|短边|长边)(?!\\s*(?:的|有|开|一个)*\\s*(?:缺口|豁口|两))`),
}
const CUTOUT = at('(?:板内|板上|板子|中间|中心|圆形|矩形|的)*\\s*(?:开槽|挖槽|挖空|镂空|\\bcutouts?\\b)\\s*:?')
const REFUSED = at('(?:不要|不做|不需要|不用|无需|没有|无|不)\\s*(?:倒?圆角|倒角|切角|斜角|缺口|开槽|挖槽|挖空|镂空)')
const REFUSED_CORNER = at(`(${NAMES})\\s*(?:都)?(?:不要|不做|不用|不需要|无需|不)\\s*(?:倒?圆角|倒角|切角|斜角)`)
const LOOSE_ARC = at(`${SEP}弧\\s*-?\\d+(?:\\.\\d+)?\\s*(?:°|度)?`)
const FILLER = at('长\\s*x\\s*宽|矩形|长方形|正方形|方形|电路板|线路板|板子|板框|外形|尺寸|大小|大约|约|左右|的|为|是|板|\\b(?:pcb|board|size|rectangular|rectangle)\\b|[\\s,;:.()]')
// 画不出、或要换一种写法的形状：记进契约，画板之前停下来请用户定。
const NO_SHAPE = /椭圆|半圆|缺角|异形|异型|不规则|环形|弧形|跑道形|[三五六七八多]边形|三角形|梯形|菱形|心形|星形|[LTUH]\s*[形型]|\b(?:oval|hexagon(?:al)?|irregular)\b/iu
const SHAPE_WORD = at(`(?:${NO_SHAPE.source})(?:形|板)*`)
const ARC_FORMAT = '轮廓开头不能是弧；收尾是弧时最后再写一遍起点，如“… (0,3) 弧90 (3,0)”'
const MAX_THICKNESS = 4 // 毫米；第三个数比这大的不是板厚

const SIDES = { 左: 'left', 右: 'right', 上: 'up', 下: 'down' }
const CORNERS = { 左下: 0, 右下: 1, 右上: 2, 左上: 3 }
const PAIRS = { 上: [3, 2], 下: [0, 1], 左: [0, 3], 右: [1, 2] }

/** 哪几个角：[] 是四个角都要。 */
function cornersIn(text) {
  const found = [...(text ?? '').matchAll(/([左右][上下])角?|([上下左右])(?:边|侧|面)的?两个?角/gu)].flatMap(match => (match[1] ? [CORNERS[match[1]]] : PAIRS[match[2]]))
  return [...new Set(found)]
}

/** 顶点列表写成 [{x, y, arc?}]；最后又写一遍起点的（收尾是弧时要这样写）去掉重复的。 */
function pathOf(matches) {
  const vertices = []
  for (const match of matches) {
    if (match[1] !== undefined && vertices.length > 0 && Number(match[1]) !== 0) vertices.at(-1).arc = Number(match[1])
    vertices.push({ x: Number(match[2]), y: Number(match[3]) })
  }
  const [start, end] = [vertices[0], vertices.at(-1)]
  if (vertices.length > 2 && Math.hypot(start.x - end.x, start.y - end.y) < 1e-6) vertices.pop()
  return vertices.length >= 3 || (vertices.length === 2 && vertices.some(vertex => vertex.arc)) ? vertices : undefined
}

/** 从头到尾读一段板框写法。unread 是认不出的字，shapes 是画不出的形状，problems 是写了但不全的。 */
function parse(source) {
  const text = normalize(source)
  const out = { corners: [], notches: [], cutouts: [], unread: [], shapes: [], problems: [], refused: false }
  let pos = 0
  let round = false
  let afterCut = false // 刚写完开槽或缺口，还没隔分号
  const take = (pattern) => {
    pattern.lastIndex = pos
    const match = pattern.exec(text)
    if (match) pos = pattern.lastIndex
    return match
  }
  const takeAll = (pattern) => { const all = []; for (let match = take(pattern); match; match = take(pattern)) all.push(match); return all }
  const setBody = (body, said) => {
    if (out.body !== undefined && JSON.stringify(out.body) !== JSON.stringify(body)) out.problems.push(`写了两个大小，多出来的是“${said}”`)
    else out.body = body
  }
  const readPath = () => {
    const from = pos
    if (!take(PATH_WORD)) return undefined
    const points = takeAll(VERTEX)
    const path = pathOf(points)
    if (path === undefined) pos = from
    else if (points[0][1] !== undefined || take(LOOSE_ARC)) out.problems.push(ARC_FORMAT)
    return path
  }
  const cutout = () => {
    const before = out.cutouts.length
    for (;;) {
      const from = pos
      while (take(/[\s,;]/uy) || take(ROUND) || take(/矩形|的|:/uy));
      const path = readPath()
      if (path) { out.cutouts.push({ path }); continue }
      const size = take(SIZE)
      const diameter = size ? undefined : take(DIAMETER)
      const centers = size || diameter ? (take(/\s*@/uy), takeAll(CENTER)) : []
      if (centers.length === 0) { pos = from; break }
      if (size?.[5] !== undefined) out.problems.push(`开槽都是挖穿的，“${size[0]}”只写长和宽`)
      for (const [, x, y] of centers) out.cutouts.push({ x: Number(x), y: Number(y), ...(size ? { width: Number(size[1]), height: Number(size[3]) } : { diameter: Number(diameter[3]) * (diameter[2] ? 2 : 1) }) })
    }
    if (out.cutouts.length === before) out.problems.push(CUTOUT_FORMAT)
  }
  const notch = (first) => {
    const read = { side: first }
    for (let found = true; found;) {
      found = false
      for (const [name, pattern] of Object.entries(NOTCH_PARTS)) {
        if (read[name] !== undefined) continue
        const match = take(pattern)
        if (match) { read[name] = name === 'measure' ? match : match[1]; found = true }
      }
    }
    const sideways = side => side === '左' || side === '右'
    if (!read.side || !read.measure || !(read.width > 0) || !(read.depth > 0) || sideways(read.side) === sideways(read.measure[1])) out.problems.push(NOTCH_FORMAT) // 中心要沿着这条边量
    else out.notches.push({ side: SIDES[read.side], from: SIDES[read.measure[1]], offset: Number(read.measure[2]), width: Number(read.width), depth: Number(read.depth) })
  }
  const corner = (whole, fillet, value, names) => {
    if (afterCut && names === undefined) out.problems.push(`“${whole.trim()}”跟在开槽或缺口后面，不知道说的是哪里：板子四个角的隔开写“；四角${whole.trim()}”，槽自己的圆角用“开槽 轮廓 …”带弧写`)
    else out.corners.push({ kind: fillet ? 'fillet' : 'chamfer', value: Number(value), at: cornersIn(names), said: names !== undefined })
  }
  while (pos < text.length) {
    const none = take(REFUSED_CORNER)
    if (none) { out.corners.push({ kind: 'fillet', value: 0, at: cornersIn(none[1]), said: true }); out.refused = true; continue }
    const refused = take(REFUSED)
    if (refused) { if (/角/u.test(refused[0])) out.corners.push({ kind: 'fillet', value: 0, at: [], said: true }); out.refused = true; continue }
    if (take(CUTOUT)) { cutout(); afterCut = true; continue }
    const cut = take(NOTCH)
    if (cut) { notch(cut[1]); afterCut = true; continue }
    const word = take(CORNER_WORD)
    if (word) { corner(word[0], word[2].includes('圆'), word[3], word[1] ?? word[4]); continue }
    const letter = take(CORNER_LETTER)
    if (letter) { corner(letter[0], /r/iu.test(letter[2]), letter[3], letter[1] ?? letter[4]); continue }
    const bare = take(CORNER_BARE)
    if (bare) { out.problems.push(`“${bare[0].trim()}”没有写大小`); continue }
    const path = readPath()
    if (path) { setBody({ points: path }, '轮廓'); continue }
    if (take(ROUND)) { round = true; continue }
    const diameter = take(DIAMETER) ?? (round && out.body === undefined ? take(LENGTH) : null)
    if (diameter) { setBody({ diameter: diameter.length > 2 ? Number(diameter[3]) * (diameter[2] ? 2 : 1) : Number(diameter[1]) }, diameter[0]); continue }
    const from = pos
    const size = take(SIZE)
    if (size) {
      if (size[5] !== undefined && Number(size[5]) > MAX_THICKNESS) { out.problems.push(`“${size[0]}”的第三个数不像板厚：板子只写长和宽，高度另写一条，role 写 other`); continue }
      if (size[2] || size[4] || size[6]) { setBody({ size: { width: Number(size[1]), height: Number(size[3]) } }, size[0]); continue }
      if (out.body === undefined) { out.problems.push(`“${size[0]}”没有写毫米，换算成毫米再写，如“50x30mm”`); continue }
      pos = from
    }
    const skipped = take(FILLER)
    if (skipped) { if (skipped[0] === ';') afterCut = false; continue }
    const odd = take(SHAPE_WORD)
    if (odd) { out.shapes.push(odd[0].trim()); continue }
    const rest = (take(/(?:\([^()]*\)|[^,;()])+/uy) ?? [text.slice(pos++, pos)])[0].trim()
    const shape = NO_SHAPE.exec(rest)
    if (shape) out.shapes.push(shape[0])
    else out.unread.push(rest)
  }
  if (round && out.body?.diameter === undefined) out.problems.push('圆形没有写直径')
  // 顶点都写了的，形状名只是说明；椭圆、半圆是曲线，写成顶点也要先问
  if (out.body?.points !== undefined) out.shapes = out.shapes.filter(shape => /椭圆|半圆|oval/iu.test(shape))
  return out
}

const empty = read => read.corners.length + read.notches.length + read.cutouts.length === 0
const valueOf = item => (normalize(item.value).trim() !== '' ? item.value : undefined)

// 内容写着“缺口”“开槽”“圆角”、取值里只有数的：把内容里的那个词接在前面读。
function parseDetail(item) {
  const value = valueOf(item)
  const read = parse(value ?? item.text)
  if (value === undefined) return read
  const text = normalize(item.text)
  const words = [[/缺口|豁口/u, '缺口'], [/开槽|挖槽|挖空|镂空/u, '开槽'], [/圆角|倒圆/u, '圆角'], [/倒角|切角|斜角/u, '倒角']].filter(([pattern]) => pattern.test(text))
  if (/^\s*(?:不要|不做|不需要|没有|无)\s*$/u.test(normalize(value))) return named({ ...parse(''), corners: /角/u.test(text) ? [{ kind: 'fillet', value: 0, at: [], said: false }] : [], refused: true }, text)
  return named(words.length === 1 && empty(read) && !read.refused && !words[0][0].test(normalize(value)) ? parse(`${words[0][1]} ${value}`) : read, text)
}
// 取值里没说是哪几个角的，内容里说了就照内容：“左上角圆角：R3”。
// 内容里还说了别的（“左下角缺口和四角圆角”），分不清角名说的是谁，要写进取值。
const PURE = new RegExp(`${NAMES}|倒?圆角|倒圆|倒角|切角|斜角|板子|板框|处理|都?做|都?倒|的|是|为|[\\s,;:]`, 'giu')
function named(read, text) {
  const names = cornersIn(text)
  if (names.length === 0 || read.corners.every(corner => corner.said)) return read
  if (text.replace(PURE, '') !== '') return { ...read, problems: [...read.problems, '内容里提到了某几个角，取值里没写圆角、倒角是哪几个角的：写成“左上角圆角 R3”或“四角圆角 R3”'] }
  return { ...read, corners: read.corners.map(corner => (corner.said ? corner : { ...corner, at: names })) }
}

// ---------- 限度 ----------

const NOT_OVER = /(?:不|别|勿)[^,;\d]{0,3}(?:超过|大于|超出)|\b(?:no|not)(?:\s+be)?\s+(?:larger|bigger|greater|more)\s+than\b|\bnot\s+exceed(?:ing)?\b/giu
const NOT_UNDER = /(?:不|别|勿)[^,;\d]{0,3}(?:小于|低于|少于)|\b(?:must\s+)?(?:no|not)(?:\s+be)?\s+(?:smaller|less)\s+than\b/giu
const OVER = /至少|最小|最少|下限|大于等于|大于|以上|≥|>=?|\b(?:min(?:imum)?|at\s+least|larger\s+than)\b/giu
const UNDER = /范围内|以内|之内|以下|封顶|内(?=\s*$)|最大|至多|顶多|最多|上限|小于等于|小于|≤|<=?|\b(?:max(?:imum)?|at\s+most|up\s+to|within|under|(?:smaller|less)\s+than)\b/giu
const has = (words, text) => text.search(words) !== -1

/** 文字里写的是上限（'most'）、下限（'least'），还是都不是。 */
export function limitIn(text) {
  const positive = text.replace(NOT_OVER, ' ').replace(NOT_UNDER, ' ')
  if (has(NOT_OVER, text)) return 'most'
  if (has(NOT_UNDER, text)) return 'least'
  return has(OVER, positive) ? 'least' : has(UNDER, positive) ? 'most' : undefined
}

/** 读成 [{limit, box: [宽, 高]} | {limit, diameter} | {limit, edge: 'short' | 'long', value}]。 */
function parseLimits(item) {
  const out = { limits: [], unread: [], problems: [] }
  const said = limitIn(normalize(item.text))
  const edgeSaid = [...new Set(normalize(item.text).match(/[长宽]/gu) ?? [])] // 长和宽都提到时两边都限
  let carried
  for (const piece of normalize(valueOf(item) ?? item.text).split(/[,;()]/u).map(part => part.trim()).filter(Boolean)) {
    const limit = limitIn(piece)
    let rest = [NOT_OVER, NOT_UNDER, OVER, UNDER].reduce((text, words) => text.replace(words, ' '), piece)
    const cut = (pattern) => { const match = new RegExp(pattern.source, 'iu').exec(rest); if (match) rest = `${rest.slice(0, match.index)} ${rest.slice(match.index + match[0].length)}`; return match }
    const size = cut(SIZE)
    // “直径不超过 40mm”：限度词去掉以后“直径”和数挨着
    const diameter = size ? null : cut(DIAMETER)
    const edge = size || diameter ? null : cut(new RegExp(`([长宽])(?:度|边)?\\s*:?\\s*${N}${MM}`))
    const alone = size || diameter || edge || edgeSaid.length === 0 ? null : cut(new RegExp(`${N}${MM}`))
    const left = rest.replace(new RegExp(FILLER.source, 'giu'), '').trim()
    if (left !== '') { out.unread.push(piece); continue }
    if (!size && !diameter && !edge && !alone) { if (limit !== undefined) { const last = out.limits.at(-1); if (last && last.limit === undefined) last.limit = limit; else carried = limit } continue }
    if (size && !(size[2] || size[4] || size[6])) { out.problems.push(`“${size[0]}”没有写毫米，换算成毫米再写，如“50x30mm”`); continue }
    if (size?.[5] !== undefined) { out.problems.push(`“${size[0]}”只写长和宽，高度另写一条，role 写 other`); continue }
    const value = Number(diameter ? diameter[3] * (diameter[2] ? 2 : 1) : edge?.[2] ?? alone?.[1])
    const bound = size ? { box: [Number(size[1]), Number(size[3])] } : diameter ? { diameter: value } : !edge && edgeSaid.length === 2 ? { box: [value, value] } : { edge: (edge?.[1] ?? edgeSaid[0]) === '宽' ? 'short' : 'long', value }
    out.limits.push({ limit: limit ?? carried, said: piece, ...bound })
    carried = undefined
  }
  for (const entry of out.limits) entry.limit ??= said
  return out
}

// ---------- 一条约束 ----------

const quoted = list => list.map(text => `“${text}”`).join('、')

/**
 * 读一条说板框的约束（role 是 board、board_detail、board_limit）。
 * problem 是写法不对，改写就行，写进契约时就退回；unsupported 是画不出的形状，要请用户定。
 */
export function readBoardItem(item) {
  if (item.role === 'board_limit') {
    const { limits, unread, problems } = parseLimits(item)
    const problem = problems[0] ?? (unread.length > 0 ? `认不出 ${quoted(unread)}` : limits.length === 0 ? '没有写限度' : limits.some(({ limit }) => limit === undefined) ? '没写是不超过还是不小于' : undefined)
    return { limits, ...(problem ? { problem: `${problem}。${LIMIT_FORMAT}` } : {}) }
  }
  const board = item.role === 'board'
  const read = board ? parse(valueOf(item) ?? item.text) : parseDetail(item)
  if (read.shapes.length > 0) return { ...read, unsupported: `程序画不出${quoted(read.shapes)}，写出各个顶点` }
  const spelled = valueOf(item) === undefined ? '板框的写法放在 value 里，text 只写说明。' : ''
  const limit = spelled ? undefined : read.unread.find(text => limitIn(text) !== undefined && (read.body === undefined || !/\d/u.test(text)))
  const problem = board && limit !== undefined
    ? `“${limit}”是限度，不是定下来的大小：这条的 role 改成 board_limit，另写一条 role 为 board 的，用户没说多大就写建议值、source 写 assumed`
    : read.problems[0] !== undefined ? `${read.problems[0]}。${SHAPE_FORMAT}`
      : read.unread.length > 0 ? `${spelled}${quoted(read.unread)} 不是板框的写法：说明放进 text；公差、板厚写成 manufacturing 约束；安装孔另写一条 hole，连接器位置、某个器件放哪面另写一条 place，整块板放哪面另写一条 sides，禁放区另写一条 keepout，别的东西的大小另写一条 other。${SHAPE_FORMAT}`
        : board && read.body === undefined ? `没有写板子多大。${SHAPE_FORMAT}`
          : !board && read.body !== undefined ? `role 是 board_detail，却写了整块板的大小：大小写在 role 为 board 的那条里。${SHAPE_FORMAT}`
            : !board && empty(read) && !read.refused ? `读不出圆角、倒角、缺口或开槽。${SHAPE_FORMAT}` : undefined
  return { ...read, ...(problem ? { problem } : {}) }
}
