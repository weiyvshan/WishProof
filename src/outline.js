// 板框：契约里要的是什么样的板框，读回来的是不是那个样子。纯计算，不碰编辑器。
// 认不出的形状不能悄悄画成矩形，认不出的尺寸不能悄悄跳过，都要说出来。
import { segmentSegment } from './pcb-check.js'
import { isSideItem } from './sides.js'
import { area, bounds, circleSource, contourDifference, flatten, insideContour, pathBounds, pathSource, reversePath, selfTouching } from './shape.js'

const MIL_PER_MM = 1 / 0.0254
const MIN_WALL = 12 // 开槽离板边、离别的开槽至少这么多（mil），和铜到板边同一档；太窄的边板厂铣不出来，以板厂工艺为准

export const SHAPE_FORMAT = '板框的写法（毫米，原点在板子外接矩形的左下角）：“50x30mm，圆角 R3”“圆形，直径 40mm”“缺口 右边，中心离下边 10mm，宽 8mm，深 5mm”“开槽 20x2mm @ (25,15)”，别的形状写出各个顶点“轮廓 (0,0) (50,0) (50,20) (30,30) (0,30)”，弧线边写转角和终点“(47,0) 弧90 (50,3)”；有 DXF 结构图时用 wishproof dxf 转'

// 长乘宽，至少一处写着毫米；后面可以再乘一个板厚（50x30x1.6mm 是 50 × 30，不是 30 × 1.6）。
const SIZE = /(?<![\d.])(\d+(?:\.\d+)?)\s*(mm|毫米)?\s*[x×*]\s*(\d+(?:\.\d+)?)(?![\d.])\s*(mm|毫米)?(?:\s*[x×*]\s*\d+(?:\.\d+)?\s*(mm|毫米)?)?/giu
// 写了尺寸的样子：带长度单位的数，或两个数相乘。
const LENGTH = /\d\s*(?:mm|毫米|cm|厘米|mil|inch|英寸|寸)|\d\s*[x×*]\s*\d/iu

const SHAPES = /圆形|圆板|圆盘|半圆|椭圆|圆角|倒角|切角|斜角|缺角|缺口|开槽|挖槽|挖空|镂空|异形|异型|不规则|环形|弧形|[三五六七八多]边形|三角形|梯形|菱形|[LTUH]\s*[形型]|\b(?:round|rounded|circular|circle|oval|chamfer(?:ed)?|notch(?:ed)?|cutouts?|hexagon(?:al)?|irregular)\b/giu
const DIAMETER = /直径|半径|[φΦø⌀]|\bR\s?\d+(?:\.\d+)?|\b(?:diameter|radius)\b/giu

// 说的是板子本身（不是板厂、板载、板材、板厚、板上的东西，也不是面板、盖板）。
const BOARD = /(?<![面盖背挡隔力])板(?!厂|载|级|材|厚|上|对板|间|端)|\bPCB\b|\bboard\b/iu
const OUTLINE = /外形|形状|轮廓|尺寸|大小|四角|四周|边角|板框|\b(?:outline|dimensions?|size|shape)\b/iu
const SIZE_WORD = /尺寸|大小|长宽|边长|直径|半径|外形|\b(?:size|dimensions?|diameter)\b/iu
// 别的东西的形状：圆形按键、外壳开缺口、覆铜挖空，都不是板框的要求。
const OTHERS = /外壳|机壳|壳体|壳|电池|按键|按钮|旋钮|屏|孔|螺丝|螺柱|铜|焊盘|丝印|金手指|天线|走线|网络|匹配|器件|元件|连接器|接口|插座|支架|排成|排列/u
const OTHERS_SIZE = new RegExp(`(?:${OTHERS.source})的?(?:尺寸|大小|外形|形状|轮廓|直径)?`, 'gu')
// 安装孔另有写法（见 fixed.js），里面的孔径、间距不是板子的尺寸。
export const HOLE_WORD = /(?:安装|螺丝|螺钉|固定)孔|mounting\s*holes?/iu
const NEGATED = /(?:不|无|没|非|免)[^，,；;。]{0,4}$/u

const clausesOf = text => text.split(/[，,。；;、（）()\n]/u).map(clause => clause.trim()).filter(Boolean)

/** 这条约束专讲安装孔；“板子尺寸（含安装孔）”讲的是板子，不算。 */
export function isHoleItem(item) {
  if (HOLE_WORD.test(item.text)) return !/外形|形状|轮廓|尺寸|大小|板框/u.test(item.text.replace(OTHERS_SIZE, ''))
  return HOLE_WORD.test(item.value ?? '') && !aboutBoard(item)
}

/** 这条 mechanical 约束说的是不是板子的外形：先看内容，内容里看不出来再看取值。 */
function aboutBoard(item) {
  if (HOLE_WORD.test(item.text) && isHoleItem(item)) return false
  if (OTHERS.test(item.text)) return OUTLINE.test(item.text.replace(OTHERS_SIZE, ''))
  return BOARD.test(item.text) || OUTLINE.test(item.text) || BOARD.test(item.value ?? '')
}

function rectangle(text) {
  for (const match of (text ?? '').matchAll(SIZE)) {
    if (match[2] || match[4] || match[5]) return { width: Number(match[1]), height: Number(match[3]) }
  }
  return undefined
}

// 全角标点换成半角，后面只认一种写法。
const plain = text => (text ?? '').replace(/（/gu, '(').replace(/）/gu, ')').replace(/[，、。]/gu, ',').replace(/[；\n]/gu, ';').replace(/：/gu, ':').replace(/[−–—]/gu, '-')

const NUM = '(\\d+(?:\\.\\d+)?)'
const MM = '\\s*(?:mm|毫米)?'
const ALONE = '(?![\\d.]|\\s*(?:mm|毫米)?\\s*[x×*])' // 后面不能跟着乘号，不然是长乘宽里的数
const POINT = /\(\s*(-?\d+(?:\.\d+)?)\s*(?:mm|毫米)?\s*,\s*(-?\d+(?:\.\d+)?)\s*(?:mm|毫米)?\s*\)/giu
// 轮廓的顶点；前面写“弧90”的，从上一个顶点到它是转 90° 的圆弧（正为逆时针）。
const PATH_POINT = /(?:弧\s*(-?\d+(?:\.\d+)?)\s*(?:°|度)?\s*)?\(\s*(-?\d+(?:\.\d+)?)\s*(?:mm|毫米)?\s*,\s*(-?\d+(?:\.\d+)?)\s*(?:mm|毫米)?\s*\)/giu
const CORNER_NAMES = { 左下: 0, 右下: 1, 右上: 2, 左上: 3 }
const FILLET = new RegExp(`((?:[左右][上下]角?[和,及]?\\s*)+)?(?:倒?圆角\\s*(?:半径)?\\s*:?\\s*R?\\s*${NUM}${ALONE}|\\bR\\s*${NUM}${MM}\\s*(?:的)?圆角|\\bR\\s*${NUM}${ALONE})${MM}`, 'giu')
const CHAMFER = new RegExp(`((?:[左右][上下]角?[和,及]?\\s*)+)?(?:倒角|切角|斜角)\\s*:?\\s*C?\\s*${NUM}${ALONE}${MM}`, 'giu')
const ROUND_BOARD = /圆形|圆板|圆盘|\b(?:round|circular|circle)\b/iu
const DIAMETER_OF = new RegExp(`(?:直径|[φΦø⌀]|\\bdiameter)\\s*:?\\s*${NUM}${MM}|${NUM}${MM}\\s*(?:的)?直径|(?:round|circular|circle)[^\\d]*${NUM}${MM}`, 'iu')
const RADIUS_OF = new RegExp(`(?:半径|\\bradius)\\s*:?\\s*${NUM}${MM}`, 'iu')
const NOTCH = /缺口|豁口|\bnotch(?:ed)?\b/iu
const CUTOUT = /开槽|挖槽|挖空|镂空|\bcutouts?\b/iu
const SIDES = { 左: 'left', 右: 'right', 上: 'up', 下: 'down' }
const CUT_SIZE = /(?:开槽|挖槽|挖空|镂空|缺口|豁口)的?(?:尺寸|大小|位置|形状)/gu
const NOT_WANTED = /(?:不要|不做|不需要|不用|无需|没有|无|不)\s*(?:倒?圆角|倒角|切角|斜角|缺口|开槽|挖槽|挖空|镂空|圆形)/gu
const PATH_WORD = /轮廓|顶点|多边形|外形|\boutline\b/iu

const first = match => match && Number(match.slice(1).find(value => value !== undefined))

/** 缺口：在哪条边、中心在哪、多宽多深（毫米）。 */
function readNotch(text) {
  const width = first(new RegExp(`宽(?:度)?\\s*:?\\s*${NUM}`, 'u').exec(text))
  const depth = first(new RegExp(`深(?:度)?\\s*:?\\s*${NUM}`, 'u').exec(text))
  const measure = new RegExp(`(?:距离|离|距)\\s*([左右上下])\\s*(?:板边|边缘|侧|边)?\\s*:?\\s*${NUM}`, 'u').exec(text)
  const side = /([左右上下])(?:侧|边|方|短边|长边)/u.exec(text.replace(measure?.[0] ?? '', ' '))
  if (!side || !(width > 0) || !(depth > 0) || !measure) return undefined
  const sideways = side[1] === '左' || side[1] === '右'
  if (sideways === (measure[1] === '左' || measure[1] === '右')) return undefined // 中心要沿着这条边量
  return { side: SIDES[side[1]], from: SIDES[measure[1]], offset: Number(measure[2]), width, depth }
}

/** 顶点列表写成 [{x, y, arc?}]（毫米）；最后又写一遍起点的（收尾是弧时要这样写）去掉重复的。 */
function readPath(text) {
  const vertices = []
  for (const match of text.matchAll(PATH_POINT)) {
    if (match[1] !== undefined && vertices.length > 0 && Number(match[1]) !== 0) vertices.at(-1).arc = Number(match[1])
    vertices.push({ x: Number(match[2]), y: Number(match[3]) })
  }
  const [start, end] = [vertices[0], vertices.at(-1)]
  if (vertices.length > 2 && Math.hypot(start.x - end.x, start.y - end.y) < 1e-6) vertices.pop()
  return vertices.length >= 3 || (vertices.length === 2 && vertices.some(vertex => vertex.arc)) ? vertices : undefined
}

/** 开槽：矩形（长x宽）或圆（直径），可以有几个中心；别的形状写顶点。 */
function readCutouts(text) {
  if (PATH_WORD.test(text)) { const path = readPath(text); return path && [{ path }] }
  const centers = [...text.matchAll(POINT)].map(match => [Number(match[1]), Number(match[2])])
  const rest = text.replace(POINT, ' ')
  const box = rectangle(rest)
  const diameter = first(DIAMETER_OF.exec(rest))
  if (centers.length === 0 || (box === undefined && !(diameter > 0))) return undefined
  return centers.map(([x, y]) => (box ? { x, y, width: box.width, height: box.height } : { x, y, diameter }))
}

/** 板框本体：圆、顶点列表，或长乘宽；带上圆角、倒角。认不出时各项为空。 */
function readBody(text) {
  const rest = text.replace(PATH_POINT, ' ')
  const body = { corners: [], problems: [] }
  const path = PATH_WORD.test(text) ? readPath(text) : undefined
  if (path) body.points = path
  else if (ROUND_BOARD.test(rest)) {
    const diameter = first(DIAMETER_OF.exec(rest)) ?? 2 * first(RADIUS_OF.exec(rest))
    if (diameter > 0) body.diameter = diameter
    else body.problems.push('圆形没有写直径')
  } else {
    const size = rectangle(rest)
    if (size) body.size = size
    else if (new RegExp(`(?:直径|[φΦø⌀])\\s*${NUM}`, 'u').test(rest)) body.diameter = first(DIAMETER_OF.exec(rest))
  }
  if (body.diameter === undefined) {
    for (const [pattern, kind] of [[FILLET, 'fillet'], [CHAMFER, 'chamfer']]) {
      for (const match of rest.matchAll(pattern)) {
        const names = [...(match[1] ?? '').matchAll(/左下|右下|右上|左上/gu)].map(name => CORNER_NAMES[name[0]])
        body.corners.push({ kind, value: Number(match.slice(2).find(value => value !== undefined)), at: names })
      }
    }
    const said = /圆角|倒角|切角|斜角/u.exec(rest)
    if (said && body.corners.length === 0) body.problems.push(`${said[0]}没有写大小`)
  }
  return body
}

// 还是做不了、或要换一种写法的形状。
const OTHER_SHAPES = /椭圆|半圆|缺角|异形|异型|不规则|环形|弧形|[三五六七八多]边形|三角形|梯形|菱形|[LTUH]\s*[形型]|\b(?:oval|chamfer(?:ed)?|rounded|hexagon(?:al)?|irregular)\b/iu

/**
 * 契约对板框的要求。
 * 返回 {size, shape, unsupported}，长度都是 mil：
 * size 是外接矩形 {id, width, height, text}，没写时为 undefined；
 * shape 只在不是矩形、或有开槽时才有：{outer: 源数组, cutouts: [{id, source}], ids, text}；
 * unsupported 是程序做不到或认不出的要求 [{id, text, reason}]，不为空时不能画板。
 */
export function boardOutline(contract) {
  const items = Object.values(contract.items)
  const unsupported = []
  const textOf = item => `${item.text}${item.value !== undefined ? `：${item.value}` : ''}`
  const fail = (item, reason) => { if (!unsupported.some(entry => entry.id === item.id)) unsupported.push({ id: item.id, text: textOf(item), reason }) }
  let body
  let fallback
  const notches = []
  const cutouts = []
  for (const item of items) {
    if (item.kind !== 'mechanical' || isHoleItem(item) || isSideItem(item)) continue // 禁放区的长乘宽不是板子尺寸
    const text = plain(item.text).replace(NOT_WANTED, ' ')
    const value = plain(item.value).replace(NOT_WANTED, ' ')
    // 内容专讲“缺口”或“开槽”，取值里只有数：整条都按它读。“板子尺寸（带开槽）”讲的是板子，不算。
    const only = !OTHERS.test(text) && !OUTLINE.test(text.replace(CUT_SIZE, ''))
    const about = aboutBoard(item) && !(only && value.trim() !== '' && (CUTOUT.test(text) || NOTCH.test(text)))
    const whole = value.trim() !== '' && only ? (CUTOUT.test(text) ? 'cutout' : NOTCH.test(text) ? 'notch' : undefined) : undefined
    const segments = (value.trim() === '' ? text : value).split(';').map(part => part.trim()).filter(Boolean)
    const main = []
    for (const segment of segments) {
      const kind = whole !== undefined ? whole : OTHERS.test(segment) ? undefined : CUTOUT.test(segment) ? 'cutout' : NOTCH.test(segment) ? 'notch' : undefined
      if (kind === 'cutout') {
        const read = readCutouts(segment)
        if (read === undefined) fail(item, '开槽要写大小和中心，如“开槽 20x2mm @ (25,15)”，圆的写“直径 10mm @ (25,15)”')
        else cutouts.push(...read.map(cutout => ({ ...cutout, item })))
      } else if (kind === 'notch') {
        // 和尺寸写在同一句里的缺口（“50x30mm，右边缺口…”）：尺寸照样要读
        const read = readNotch(segment)
        if (read === undefined) fail(item, '缺口要写在哪条边、中心在哪、宽和深，如“缺口 右边，中心离下边 10mm，宽 8mm，深 5mm”')
        else notches.push({ ...read, item })
        if (about && rectangle(segment)) main.push(segment)
      } else main.push(segment)
    }
    if (whole !== undefined) continue
    if (!about) { fallback ??= rectangle(item.value) && { item, size: rectangle(item.value) }; continue }
    const joined = main.filter(segment => !segment.split(',').every(clause => OTHERS.test(clause))).join(',')
    const read = readBody(joined)
    // 取值里没有的（圆角写在内容里），再看内容
    const more = value.trim() === '' ? undefined : readBody(/圆角|倒角|切角|斜角/u.test(text) ? `${text} ${main.join(',')}` : text)
    const found = read.size ?? read.diameter ?? read.points
    const extra = found === undefined && more ? more : read
    if (extra === more && (more.size ?? more.diameter ?? more.points) === undefined) more.problems.push(...read.problems)
    if (more && read.corners.length === 0 && read.diameter === undefined && more.corners.length > 0) extra.corners = more.corners
    const drawn = extra.size ?? extra.diameter ?? extra.points
    for (const problem of extra.problems) if (extra.corners.length === 0) fail(item, problem)
    if (drawn !== undefined && body === undefined) body = { ...extra, item }
    else if (extra.corners.length > 0) (body ??= { corners: [], problems: [], pending: true, item }).corners.push(...extra.corners)
    if (body?.pending && drawn !== undefined) body = { ...extra, corners: [...body.corners, ...extra.corners], item }
    const other = OTHER_SHAPES.exec([...clausesOf(item.text), ...clausesOf(item.value ?? '')].filter(clause => !OTHERS.test(clause)).join(',').replace(NOT_WANTED, ' '))
    if (other && extra.points === undefined) fail(item, `程序画不出“${other[0]}”，写出各个顶点`)
    else if (drawn === undefined && extra.corners.length === 0 && SIZE_WORD.test(textOf(item)) && LENGTH.test(textOf(item))) fail(item, '写了尺寸，但程序认不出长和宽，写成“50x30mm”（单位毫米）')
  }
  if (body?.pending) { const corners = body.corners; body = fallback ? { size: fallback.size, corners, problems: [], item: fallback.item } : body }
  if (body === undefined && fallback) body = { size: fallback.size, corners: [], problems: [], item: fallback.item }
  if (body?.pending) { fail(body.item, '写了圆角或倒角，但契约里没有板子的长和宽'); body = undefined }

  // “认不出长和宽”只在别处也没有尺寸时才算问题。
  if (body !== undefined) for (const entry of [...unsupported]) if (entry.reason.startsWith('写了尺寸，但程序认不出') && entry.id !== body.item.id) unsupported.splice(unsupported.indexOf(entry), 1)

  const built = body && buildShape(body, notches, cutouts, fail)
  // 写在别的类别里的形状（“圆形呼吸灯板”）：和板框对得上才算落实。
  for (const item of items) {
    if (item.kind === 'mechanical' && (aboutBoard(item) || isHoleItem(item))) continue
    for (const clause of [...clausesOf(item.text), ...clausesOf(item.value ?? '')]) {
      if (OTHERS.test(clause) || !BOARD.test(clause)) continue
      for (const match of clause.matchAll(SHAPES)) {
        if (NEGATED.test(clause.slice(0, match.index))) continue
        const done = ROUND_BOARD.test(match[0]) ? body?.diameter !== undefined : /圆角|rounded/iu.test(match[0]) ? body?.corners.some(corner => corner.kind === 'fillet') : /倒角|切角|斜角/u.test(match[0]) ? body?.corners.some(corner => corner.kind === 'chamfer') : NOTCH.test(match[0]) ? notches.length > 0 : CUTOUT.test(match[0]) ? cutouts.length > 0 : body?.points !== undefined
        if (!done) fail(item, `提到“${match[0]}”，但没有哪条 mechanical 约束写明板框的形状和尺寸`)
      }
    }
  }
  if (built === undefined) {
    for (const { item } of [...notches, ...cutouts]) fail(item, '写了坐标，但契约里没有板子的长和宽')
    return { size: undefined, shape: undefined, unsupported }
  }
  return { ...built, unsupported }
}

function buildShape(body, notches, cutouts, fail) {
  const mil = value => value * MIL_PER_MM
  const { item } = body
  const label = item.value ?? item.text
  const sized = (width, height) => ({ id: item.id, width: mil(width), height: mil(height), text: label })
  const plainBoard = body.size && body.corners.length === 0 && notches.length === 0 && cutouts.length === 0
  if (plainBoard) return { size: sized(body.size.width, body.size.height), shape: undefined }

  let outer
  let size
  if (body.diameter !== undefined) {
    size = sized(body.diameter, body.diameter)
    outer = circleSource(mil(body.diameter) / 2, mil(body.diameter) / 2, mil(body.diameter) / 2)
    for (const notch of notches) fail(notch.item, '圆形板框上的缺口程序画不出来')
  } else {
    let points = body.points ?? [[0, 0], [body.size.width, 0], [body.size.width, body.size.height], [0, body.size.height]].map(([x, y]) => ({ x, y }))
    const box = pathBounds(points).map(value => Math.round(value * 1000) / 1000)
    size = sized(box[2] - box[0], box[3] - box[1])
    if (points.some(vertex => Math.abs(vertex.arc ?? 0) >= 360)) { fail(item, '弧的转角要小于 360°'); return { size, shape: undefined } }
    // 弧鼓出去的位置是算出来的，留一点取整的误差
    if (Math.abs(box[0]) > 0.002 || Math.abs(box[1]) > 0.002) { fail(item, `轮廓最左的 x 和最下的 y 都要是 0，现在是 (${box[0]}, ${box[1]})`); return { size, shape: undefined } }
    const rough = flatten(pathSource(points).source, 0.005)
    if (rough === undefined || Math.abs(area(rough)) < 1e-6 || selfTouching(rough)) { fail(item, '轮廓的边相交或重合，围不成一块板'); return { size, shape: undefined } }
    if (area(rough) < 0) points = reversePath(points)
    const vertices = points.map(({ x, y, arc }) => ({ x: mil(x), y: mil(y), ...(arc ? { arc } : {}) }))
    for (const corner of body.corners) {
      const targets = corner.at.length === 0 ? vertices : corner.at.map((index) => {
        const [cx, cy] = [[0, 0], [size.width, 0], [size.width, size.height], [0, size.height]][index]
        return vertices.find(vertex => Math.hypot(vertex.x - cx, vertex.y - cy) < 1)
      })
      if (targets.includes(undefined)) { fail(item, '写了某个角的圆角或倒角，但板子在那里没有角'); continue }
      if (corner.value > 0) for (const vertex of targets) { delete vertex.fillet; delete vertex.chamfer; vertex[corner.kind] = mil(corner.value) }
    }
    for (const notch of notches) if (!cutNotch(vertices, notch, size)) fail(notch.item, '缺口超出了这条边，或者和别的缺口、拐角重叠')
    const path = pathSource(vertices)
    if (path.problem !== undefined) { fail(item, vertices.some(vertex => vertex.arc) ? '圆角或倒角太大，或者挨着弧线边：挨着弧线的圆角直接写成弧' : '圆角或倒角太大，边不够长'); return { size, shape: undefined } }
    outer = path.source
  }
  const flat = flatten(outer)
  if (selfTouching(flat)) fail(item, '圆角、倒角或缺口互相碰上了，围不成一块板')
  const done = []
  for (const { item: from, x: givenX, y: givenY, width, height, diameter, path } of cutouts) {
    const around = path && pathBounds(path)
    const [x, y] = path ? [(around[0] + around[2]) / 2, (around[1] + around[3]) / 2].map(value => Math.round(value * 100) / 100) : [givenX, givenY]
    const id = `开槽 ${from.id} 第 ${done.filter(other => other.from === from.id).length + 1} 个`
    const source = path ? pathSource(path.map(vertex => ({ ...vertex, x: mil(vertex.x), y: mil(vertex.y) }))).source : diameter !== undefined ? ['CIRCLE', mil(x), mil(y), mil(diameter) / 2] : pathSource([[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => ({ x: mil(x + (sx * width) / 2), y: mil(y + (sy * height) / 2) }))).source
    const points = flatten(source)
    if (points === undefined || selfTouching(points)) { fail(from, `${id}的边相交或重合，围不成一圈`); continue }
    if (!points.every(point => insideContour(point, flat)) || contourGap(points, flat) < MIN_WALL) fail(from, `第 ${done.filter(other => other.from === from.id).length + 1} 个（中心 (${x}, ${y})）离板边不到 ${Math.round(MIN_WALL * 2.54) / 100} mm 或在板子外面`)
    else if (done.some(other => insideContour(points[0], other.points) || insideContour(other.points[0], points) || contourGap(points, other.points) < MIN_WALL)) fail(from, `${id}和别的开槽挨得太近`)
    done.push({ id, from: from.id, source: source.map(value => (typeof value === 'number' ? Math.round(value * 1000) / 1000 : value)), points })
  }
  const ids = [...new Set([item.id, ...notches.map(notch => notch.item.id), ...cutouts.map(cutout => cutout.item.id)])]
  return { size, shape: { outer, cutouts: done.map(({ id, source }) => ({ id, source })), ids } }
}

function contourGap(a, b) {
  let best = Infinity
  for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) best = Math.min(best, segmentSegment(a[i], a[(i + 1) % a.length], b[j], b[(j + 1) % b.length]))
  return best
}

/** 在贴着外接矩形那一侧的边上切一个矩形缺口，直接改 vertices（逆时针）。切不下返回 false。 */
function cutNotch(vertices, { side, from, offset, width, depth }, size) {
  const mil = value => value * MIL_PER_MM
  const sideways = side === 'left' || side === 'right'
  const [axis, along] = sideways ? ['x', 'y'] : ['y', 'x']
  const edge = { left: 0, down: 0, right: size.width, up: size.height }[side]
  const length = sideways ? size.height : size.width
  const center = from === 'left' || from === 'down' ? mil(offset) : length - mil(offset)
  const inward = side === 'left' || side === 'down' ? 1 : -1
  const [low, high] = [center - mil(width) / 2, center + mil(width) / 2]
  for (let i = 0; i < vertices.length; i++) {
    const a = vertices[i]
    const b = vertices[(i + 1) % vertices.length]
    if (a.arc) continue
    if (Math.abs(a[axis] - edge) > 0.01 || Math.abs(b[axis] - edge) > 0.01) continue
    if (Math.min(a[along], b[along]) >= low || Math.max(a[along], b[along]) <= high) continue
    const make = (position, value) => ({ [axis]: value, [along]: position })
    const order = a[along] < b[along] ? [low, high] : [high, low]
    const floor = edge + inward * mil(depth)
    vertices.splice(i + 1, 0, make(order[0], edge), make(order[0], floor), make(order[1], floor), make(order[1], edge))
    const flat = vertices.map(vertex => [vertex.x, vertex.y])
    return !selfTouching(flat) && area(flat) > 0
  }
  return false
}

/**
 * 首尾相接的一圈线段是不是矩形：每条都是直线，并且整条贴在外接矩形的一条边上。
 * segments：[{x1, y1, x2, y2, arc?}]。是矩形返回 undefined，不是时返回哪里不对。单位由 unit 注明。
 */
export function notRectangle(segments, { tolerance, unit }) {
  const show = value => Math.round(value * 100) / 100
  const xs = segments.flatMap(segment => [segment.x1, segment.x2])
  const ys = segments.flatMap(segment => [segment.y1, segment.y2])
  const [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
  const on = (a, b, edge) => Math.abs(a - edge) <= tolerance && Math.abs(b - edge) <= tolerance
  for (const { x1, y1, x2, y2, arc } of segments) {
    const where = `(${show(x1)}, ${show(y1)}) 到 (${show(x2)}, ${show(y2)}) ${unit}`
    if (arc) return `${where} 是弧线`
    if (!on(x1, x2, minX) && !on(x1, x2, maxX) && !on(y1, y2, minY) && !on(y1, y2, maxY)) return `${where} 这条边不在外接矩形上（斜边、缺口或圆角）`
  }
  return undefined
}

/**
 * 编辑器里一条板框折线（多边形源数组，mil）是不是矩形。是返回 undefined，不是或读不懂时返回原因。
 * 写法见 docs/lceda-pro/api/TPCB_PolygonSourceArray.json。
 */
export function polygonNotRectangle(source) {
  if (!Array.isArray(source) || source.length === 0) return '读不到板框的形状'
  if (source[0] === 'CIRCLE') return '板框是圆形'
  if (source[0] === 'R') {
    const [, , , , , rotation = 0, radius = 0] = source
    if (radius > 0) return `板框带圆角（半径 ${radius} mil）`
    return rotation % 90 === 0 ? undefined : `板框转了 ${rotation}°`
  }
  if (source.some(token => token === 'ARC' || token === 'CARC' || token === 'C')) return '板框有弧线边'
  const numbers = source.filter(token => token !== 'L')
  if (numbers.length < 6 || numbers.length % 2 !== 0 || !numbers.every(Number.isFinite)) return '板框的形状程序读不懂'
  const points = []
  for (let i = 0; i < numbers.length; i += 2) points.push([numbers[i], numbers[i + 1]])
  // 首尾不重合时编辑器会自动连上，这条边也要查。
  const segments = points.map(([x1, y1], index) => { const [x2, y2] = points[(index + 1) % points.length]; return { x1, y1, x2, y2 } })
  const problem = notRectangle(segments, { tolerance: 0.5, unit: 'mil' })
  return problem === undefined ? undefined : `板框从 ${problem}`
}

/**
 * 读回的板框和开槽是不是契约要的形状。frame 是板框折线的源数组，cutouts 是多层上单独画的实心区域的源数组（mil）；
 * shape 省略时应为矩形、没有开槽。一样返回 undefined，不一样时返回哪里不对。offset 是板框左下角的坐标。
 */
export function shapeProblem(shape, frame, cutouts, [ox, oy] = [0, 0]) {
  if (shape === undefined) {
    if (cutouts.length > 0) return `板内有 ${cutouts.length} 个契约里没有的开槽`
    return polygonNotRectangle(frame)
  }
  const moved = source => flatten(source)?.map(([x, y]) => [x - ox, y - oy])
  const outer = moved(frame)
  if (outer === undefined) return '板框的形状程序读不懂'
  const where = ({ point, gap }) => `(${point.join(', ')}) mil 处差 ${gap} mil`
  const off = contourDifference(flatten(shape.outer), outer, 1)
  if (off) return `板框和契约要的形状不一样：${where(off)}`
  const left = cutouts.map(moved)
  if (left.includes(undefined)) return '有开槽的形状程序读不懂'
  for (const cutout of shape.cutouts) {
    const want = flatten(cutout.source)
    const index = left.findIndex(points => contourDifference(want, points, 1) === undefined)
    if (index === -1) return `${cutout.id}在板上没有，或位置、大小不对`
    left.splice(index, 1)
  }
  return left.length > 0 ? `板内多了 ${left.length} 个契约里没有的开槽` : undefined
}
