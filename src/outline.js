// 板框：契约里要的是什么样的板框，读回来的是不是那个样子。纯计算，不碰编辑器。
// 认不出的形状不能悄悄画成矩形，认不出的尺寸不能悄悄跳过，都要说出来。
import { readBoardItem } from './board-value.js'
import { segmentSegment } from './pcb-check.js'
import { ROLE_HELP } from './roles.js'
import { area, bounds, circleSource, contourDifference, flatten, insideContour, pathBounds, pathSource, reversePath, selfTouching } from './shape.js'

const MIL_PER_MM = 1 / 0.0254
const MIN_WALL = 12 // 开槽离板边、离别的开槽至少这么多（mil），和铜到板边同一档；太窄的边板厂铣不出来，以板厂工艺为准

// 安装孔另有写法（见 fixed.js），里面的孔径、间距不是板子的尺寸。
export const HOLE_WORD = /(?:安装|螺丝|螺钉|固定)孔|mounting\s*holes?/iu

/** 这条约束专讲安装孔。说板子的那几条另有标记，不会走到这里。 */
export const isHoleItem = item => HOLE_WORD.test(item.text) || HOLE_WORD.test(item.value ?? '')

/**
 * 契约对板框的要求。哪条说的是板子照 role 认，这里只读里面写的数。
 * 返回 {size, shape, unsupported}，长度都是 mil：
 * size 是外接矩形 {id, width, height, text}，没写时为 undefined；
 * shape 只在不是矩形、或有开槽时才有：{outer: 源数组, cutouts: [{id, source}], ids, text}；
 * unsupported 是程序做不到或认不出的要求 [{id, text, reason}]，不为空时不能画板。
 */
export function boardOutline(contract) {
  const unsupported = []
  const textOf = item => `${item.text}${item.value !== undefined ? `：${item.value}` : ''}`
  const fail = (item, reason) => { if (!unsupported.some(entry => entry.id === item.id)) unsupported.push({ id: item.id, text: textOf(item), reason }) }
  let body // 整块板：{size | diameter | points, corners, item}
  const [limits, corners, notches, cutouts] = [[], [], [], []]
  for (const item of Object.values(contract.items)) {
    if (item.kind !== 'mechanical' || item.role === 'other') continue
    if (item.role === undefined) { fail(item, `没有写 role，不知道说的是不是板子，补上再走。${ROLE_HELP}`); continue }
    const read = readBoardItem(item)
    // 写法不对的在写进契约时就退回了，这里再查一遍：契约文件可能是手改的
    if (read.unsupported ?? read.problem) { fail(item, read.unsupported ?? read.problem); if (read.problem) continue }
    const from = list => (list ?? []).map(entry => ({ ...entry, item }))
    limits.push(...from(read.limits))
    corners.push(...from(read.corners))
    notches.push(...from(read.notches))
    cutouts.push(...from(read.cutouts))
    if (item.role === 'board' && read.body !== undefined) body = { ...read.body, corners, item }
  }
  if (body !== undefined && !corners.some(corner => corner.value > 0)) body.corners = [] // 只写了“不要圆角”
  if (body !== undefined) checkLimits(body, limits, fail)
  const built = body && buildShape(body, notches, cutouts, fail)
  if (built === undefined) {
    for (const { item } of [...notches, ...cutouts]) fail(item, '写了坐标，但契约里没有板子的长和宽')
    return { size: undefined, shape: undefined, unsupported }
  }
  return { ...built, unsupported }
}

const SAME_SIZE = 0.05 // 毫米；差这么多以内当成一样（DXF 量出来的带零头）

const boxOf = ({ size, diameter, points }) => {
  if (size) return [size.width, size.height]
  if (diameter !== undefined) return [diameter, diameter]
  const box = pathBounds(points)
  return [box[2] - box[0], box[3] - box[1]]
}

/** 定下来的大小要在写明的限度以内；长宽可以对调。 */
function checkLimits(body, limits, fail) {
  const show = box => `${box.map(value => Math.round(value * 100) / 100).join('x')}mm`
  const board = boxOf(body)
  const sorted = box => [...box].sort((a, b) => a - b)
  for (const { item, limit, said, ...entry } of limits) {
    const [short, long] = sorted(board)
    if (entry.diameter !== undefined) {
      // 装进圆里要看对角线；圆板就是直径
      const across = body.diameter ?? (limit === 'most' ? body.points ? Math.max(...body.points.flatMap(a => body.points.map(b => Math.hypot(a.x - b.x, a.y - b.y)))) : Math.hypot(short, long) : short)
      if (limit === 'most' ? across > entry.diameter + SAME_SIZE : across < entry.diameter - SAME_SIZE) fail(item, `板子是 ${show(board)}（${body.item.id}），${body.diameter === undefined && limit === 'most' ? `对角线 ${Math.round(across * 100) / 100}mm，` : ''}不满足“${said}”：请用户定下来改哪条`)
      continue
    }
    const pairs = entry.box ? sorted(entry.box).map((value, i) => [[short, long][i], value]) : [[entry.edge === 'short' ? short : long, entry.value]]
    if (!pairs.every(([is, bound]) => (limit === 'most' ? is <= bound + SAME_SIZE : is >= bound - SAME_SIZE))) fail(item, `板子是 ${show(board)}（${body.item.id}），不满足“${said}”：请用户定下来改哪条`)
  }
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
    let box = pathBounds(points).map(value => Math.round(value * 1000) / 1000)
    size = sized(box[2] - box[0], box[3] - box[1])
    if (points.some(vertex => Math.abs(vertex.arc ?? 0) >= 360)) { fail(item, '弧的转角要小于 360°'); return { size, shape: undefined } }
    // 弧鼓出去的位置是算出来的，有取整的误差：差一点点的挪到 0
    if (Math.abs(box[0]) <= SAME_SIZE && Math.abs(box[1]) <= SAME_SIZE) {
      points = points.map(point => ({ ...point, x: point.x - box[0], y: point.y - box[1] }))
      box = [0, 0, box[2] - box[0], box[3] - box[1]]
    } else { fail(item, `轮廓最左的 x 和最下的 y 都要是 0，现在是 (${box[0]}, ${box[1]})`); return { size, shape: undefined } }
    const rough = flatten(pathSource(points).source, 0.005)
    if (rough === undefined || Math.abs(area(rough)) < 1e-6 || selfTouching(rough)) { fail(item, '轮廓的边相交或重合，围不成一块板'); return { size, shape: undefined } }
    if (area(rough) < 0) points = reversePath(points)
    const vertices = points.map(({ x, y, arc }) => ({ x: mil(x), y: mil(y), ...(arc ? { arc } : {}) }))
    // 先放四个角都要的，再放点名的几个角：“左上角 R5，其余 R2”先后都一样
    const named = corner => corner.at.length > 0
    const everywhere = body.corners.filter(corner => !named(corner))
    const clash = everywhere.find(corner => corner.kind !== everywhere[0].kind || corner.value !== everywhere[0].value)
    if (clash) fail(clash.item, '四个角的圆角或倒角写了两个不一样的：只要几个角的写明是哪几个')
    for (const corner of [...everywhere, ...body.corners.filter(named)]) {
      const targets = corner.at.length === 0 ? vertices : corner.at.map((index) => {
        const [cx, cy] = [[0, 0], [size.width, 0], [size.width, size.height], [0, size.height]][index]
        return vertices.find(vertex => Math.hypot(vertex.x - cx, vertex.y - cy) < 1)
      })
      if (targets.includes(undefined)) { fail(corner.item, '写了某个角的圆角或倒角，但板子在那里没有角'); continue }
      for (const vertex of targets) { delete vertex.fillet; delete vertex.chamfer; if (corner.value > 0) vertex[corner.kind] = mil(corner.value) }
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
  const ids = [...new Set([item.id, ...body.corners.filter(corner => corner.value > 0).map(corner => corner.item.id), ...notches.map(notch => notch.item.id), ...cutouts.map(cutout => cutout.item.id)])]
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
