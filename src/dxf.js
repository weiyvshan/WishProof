// 读结构图（DXF），找出板框、板内开槽和安装孔，转成契约里的约束。
// 契约只存转出来的写法，不引用 DXF 文件：能直接看、能改版，画板和核对都走原来的路。
//
// 干净的板框图直接转。真实的结构图往往是整张图纸：图形在块里，有图框、几个视图、尺寸标注，板子视图上还画着
// 器件和焊盘。这时程序不猜：先列出可能的板框让用户选（pick），再列出板框里的圆和图形，让用户挑哪些真的要开孔、开槽（features）。
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { fixedPlaces } from './fixed.js'
import { LedgerError, readContract } from './ledger.js'
import { boardOutline } from './outline.js'
import { arcCircle, arcPoints, area, contourDifference, flatten, insideContour, pathBounds, pathSource, reversePath } from './shape.js'

const UNITS = { 1: ['英寸', 25.4], 2: ['英尺', 304.8], 4: ['毫米', 1], 5: ['厘米', 10], 6: ['米', 1000], 8: ['微英寸', 25.4e-6], 9: ['mil', 0.0254], 13: ['微米', 0.001] }
export const UNIT_NAMES = { mm: 1, cm: 10, inch: 25.4, mil: 0.0254 }
const JOIN = 0.01 // 毫米：两个端点差这么多以内算接上
const SAGITTA = 0.005 // 毫米：把弧、椭圆展开成折线时最多差这么多
export const HOLE_MAX = 6.3 // 毫米：板厂常见的最大钻孔，更大的圆当开槽铣出来（以板厂工艺为准）
const MIN_BOARD = 5 // 毫米：外接矩形两边都不小于这个才可能是板框

const round = value => Math.round(value * 1000) / 1000
const fail = (code, message) => { throw new LedgerError(code, message) }

// ---------- 读文件 ----------

function decode(bytes) {
  if (bytes.subarray(0, 22).toString('latin1').startsWith('AutoCAD Binary DXF')) fail('BAD_DXF', '这是二进制的 DXF，程序只读文本格式：在 CAD 里另存为 ASCII DXF')
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    // 2007 版以前的 DXF 按系统代码页存
    return new TextDecoder(/ANSI_936/iu.test(bytes.subarray(0, 4000).toString('latin1')) ? 'gb18030' : 'latin1').decode(bytes)
  }
}

/** 切成 [组码, 值] 的列表，再按段分开：{header, layers, blocks, entities}。 */
function sections(text) {
  const lines = text.split(/\r\n|\n|\r/u)
  const pairs = []
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = Number(lines[i].trim())
    if (!Number.isInteger(code)) fail('BAD_DXF', `不是 DXF 文件，或者文件坏了（第 ${i + 1} 行应当是组码）`)
    pairs.push([code, lines[i + 1].trim()])
  }
  const out = {}
  for (let i = 0; i < pairs.length; i++) {
    if (pairs[i][0] !== 0 || pairs[i][1] !== 'SECTION') continue
    const name = pairs[i + 1]?.[1]
    let end = i + 2
    while (end < pairs.length && !(pairs[end][0] === 0 && pairs[end][1] === 'ENDSEC')) end += 1
    out[name] = pairs.slice(i + 2, end)
    i = end
  }
  if (out.ENTITIES === undefined) fail('BAD_DXF', '不是 DXF 文件，或者里面没有图形（缺 ENTITIES 段）')
  return out
}

/** 一段里的各个对象：{type, codes: [[组码, 值]]}。 */
function objects(pairs = []) {
  const out = []
  for (const [code, value] of pairs) {
    if (code === 0) out.push({ type: value, codes: [] })
    else out.at(-1)?.codes.push([code, value])
  }
  return out
}

const text = (object, code) => object.codes.find(pair => pair[0] === code)?.[1]
const number = (object, code, fallback) => { const value = Number(text(object, code) ?? NaN); return Number.isFinite(value) ? value : fallback }

/** POLYLINE 后面跟着它的 VERTEX，直到 SEQEND：并进 POLYLINE 里。 */
function entitiesOf(pairs) {
  const out = []
  let polyline
  for (const object of objects(pairs)) {
    if (object.type === 'VERTEX' && polyline) polyline.vertices.push(object)
    else if (object.type === 'SEQEND') polyline = undefined
    else { out.push(object); if (object.type === 'POLYLINE') { object.vertices = []; polyline = object } }
  }
  return out
}

// ---------- 图形 ----------

// 仿射变换 [a, b, c, d, e, f]：x' = a x + c y + e，y' = b x + d y + f。
const apply = ([a, b, c, d, e, f], x, y) => [a * x + c * y + e, b * x + d * y + f]
const compose = ([a, b, c, d, e, f], [a2, b2, c2, d2, e2, f2]) => [a * a2 + c * b2, b * a2 + d * b2, a * c2 + c * d2, b * c2 + d * d2, a * e2 + c * f2 + e, b * e2 + d * f2 + f]
const determinant = ([a, b, c, d]) => a * d - b * c
// 只有平移、旋转、镜像、等比缩放时，圆还是圆。
const isSimilar = ([a, b, c, d]) => { const size = Math.hypot(a, b); return Math.abs(Math.hypot(c, d) - size) < 1e-6 * size && Math.abs(a * c + b * d) < 1e-6 * size * size }

const polar = (cx, cy, r, degrees) => [cx + r * Math.cos((degrees * Math.PI) / 180), cy + r * Math.sin((degrees * Math.PI) / 180)]
const NOT_SOLID = /cent(?:er|re)|hidden|dash|dot|phantom|divide|border|中心|虚线|点划/iu
const IGNORED = new Set(['TEXT', 'MTEXT', 'DIMENSION', 'LEADER', 'MULTILEADER', 'MLEADER', 'ATTDEF', 'ATTRIB', 'POINT', 'VIEWPORT', 'HATCH', 'SOLID', 'TOLERANCE', 'ACAD_TABLE', 'WIPEOUT', 'IMAGE', 'INSERT'])

/**
 * 展开所有块，收集线段和整圆（毫米）：
 * segments：[{a, b, arc?, layer}]，loops：本身就闭合的多段线 [{segments, layer}]，circles：[{x, y, r, layer}]；
 * skipped：没有用上的图元，{说明: 个数}。
 */
function collect(parts, scale, { layer: only } = {}) {
  const styles = {}
  for (const object of objects(parts.TABLES)) if (object.type === 'LAYER') styles[text(object, 2)] = { off: number(object, 62, 7) < 0 || (number(object, 70, 0) & 1) === 1, line: text(object, 6) ?? '' }
  const blocks = new Map()
  let block
  const body = []
  for (const object of entitiesOf(parts.BLOCKS)) {
    if (object.type === 'BLOCK') { block = { name: text(object, 2), x: number(object, 10, 0), y: number(object, 20, 0), entities: [] }; blocks.set(block.name, block) } else if (object.type === 'ENDBLK') block = undefined
    else (block?.entities ?? body).push(object)
  }
  const segments = []
  const loops = []
  const circles = []
  const skipped = {}
  const layers = {}
  const skip = why => { skipped[why] = (skipped[why] ?? 0) + 1 }

  const addArc = (matrix, cx, cy, r, from, to, layer, into = segments) => {
    let sweep = to - from
    while (sweep <= 1e-9) sweep += 360
    while (sweep > 360 + 1e-9) sweep -= 360
    if (isSimilar(matrix)) {
      if (Math.abs(sweep - 360) < 1e-6) { const [x, y] = apply(matrix, cx, cy); circles.push({ x, y, r: r * Math.hypot(matrix[0], matrix[1]), layer }); return }
      into.push({ a: apply(matrix, ...polar(cx, cy, r, from)), b: apply(matrix, ...polar(cx, cy, r, to)), arc: sweep * Math.sign(determinant(matrix)), layer })
      return
    }
    addCurve(matrix, t => polar(cx, cy, r, from + sweep * t), r * Math.max(Math.hypot(matrix[0], matrix[1]), Math.hypot(matrix[2], matrix[3])), sweep, layer, into)
  }
  // 椭圆、被拉伸的圆弧：展开成小段直线。
  const addCurve = (matrix, at, size, degrees, layer, into = segments) => {
    const step = size > SAGITTA ? 2 * Math.acos(1 - SAGITTA / size) : 1
    // 份数取 4 的倍数：整个椭圆的四个顶点都在点上，外接尺寸才准
    const count = 4 * Math.max(2, Math.ceil((Math.abs(degrees) * Math.PI) / 180 / step / 4))
    const points = Array.from({ length: count + 1 }, (_, i) => apply(matrix, ...at(i / count)))
    if (Math.abs(Math.abs(degrees) - 360) < 1e-6) points[count] = points[0]
    for (let i = 0; i < count; i++) into.push({ a: points[i], b: points[i + 1], layer })
  }
  const addPolyline = (matrix, points, closed, layer) => {
    const own = []
    const last = closed ? points.length : points.length - 1
    for (let i = 0; i < last; i++) {
      const p = points[i]
      const q = points[(i + 1) % points.length]
      if (Math.hypot(p.x - q.x, p.y - q.y) < 1e-9) continue
      if (!p.bulge) own.push({ a: apply(matrix, p.x, p.y), b: apply(matrix, q.x, q.y), layer })
      else {
        const degrees = (4 * Math.atan(p.bulge) * 180) / Math.PI
        if (isSimilar(matrix)) own.push({ a: apply(matrix, p.x, p.y), b: apply(matrix, q.x, q.y), arc: degrees * Math.sign(determinant(matrix)), layer })
        else {
          const { cx, cy, radius } = arcCircle([p.x, p.y], [q.x, q.y], degrees)
          const start = (Math.atan2(p.y - cy, p.x - cx) * 180) / Math.PI
          addCurve(matrix, t => polar(cx, cy, radius, start + degrees * t), radius * Math.max(Math.hypot(matrix[0], matrix[1]), Math.hypot(matrix[2], matrix[3])), degrees, layer, own)
        }
      }
    }
    if (closed && own.length > 1) loops.push({ segments: own, layer })
    else segments.push(...own)
  }

  const walk = (entities, matrix, inherited, depth) => {
    for (const entity of entities) {
      const { type } = entity
      const own = text(entity, 8) ?? '0'
      const layer = own === '0' && inherited !== undefined ? inherited : own // 块里 0 层的图形跟着插入它的层走
      if (number(entity, 67, 0) === 1) { skip('图纸空间里的图形'); continue }
      if (number(entity, 60, 0) === 1 || styles[layer]?.off) { skip(`关掉或冻结的图层 ${layer}`); continue }
      // 拉伸方向朝下的图元，坐标是从背面看的，X 要取反
      const m = number(entity, 230, 1) < 0 && type !== 'LINE' && type !== 'ELLIPSE' ? compose(matrix, [-1, 0, 0, 1, 0, 0]) : matrix
      if (type === 'INSERT') {
        const target = blocks.get(text(entity, 2))
        if (target === undefined || depth > 16) { skip('找不到的块'); continue }
        const [sx, sy] = [number(entity, 41, 1), number(entity, 42, 1)]
        const angle = (number(entity, 50, 0) * Math.PI) / 180
        const [cos, sin] = [Math.cos(angle), Math.sin(angle)]
        for (let row = 0; row < Math.max(1, number(entity, 71, 1)); row++) {
          for (let column = 0; column < Math.max(1, number(entity, 70, 1)); column++) {
            const [dx, dy] = [column * number(entity, 44, 0), row * number(entity, 45, 0)]
            const place = [cos, sin, -sin, cos, number(entity, 10, 0) + cos * dx - sin * dy, number(entity, 20, 0) + sin * dx + cos * dy]
            walk(target.entities, compose(m, compose(place, [sx, 0, 0, sy, -target.x * sx, -target.y * sy])), layer, depth + 1)
          }
        }
        continue
      }
      if (IGNORED.has(type)) { skip('文字、标注、填充这类不算轮廓的'); continue }
      layers[layer] = (layers[layer] ?? 0) + 1
      if (only !== undefined && layer !== only) continue
      const style = text(entity, 6) ?? 'BYLAYER'
      if (NOT_SOLID.test(/^bylayer$|^byblock$/iu.test(style) ? styles[layer]?.line ?? '' : style)) { skip('中心线、虚线'); continue }
      const [x, y, r] = [number(entity, 10, 0), number(entity, 20, 0), number(entity, 40, 0)]
      if (type === 'LINE') {
        const [a, b] = [apply(m, x, y), apply(m, number(entity, 11, 0), number(entity, 21, 0))]
        if (Math.hypot(a[0] - b[0], a[1] - b[1]) > 1e-9) segments.push({ a, b, layer })
      } else if (type === 'ARC') addArc(m, x, y, r, number(entity, 50, 0), number(entity, 51, 360), layer)
      else if (type === 'CIRCLE') addArc(m, x, y, r, 0, 360, layer)
      else if (type === 'ELLIPSE') {
        const [mx, my, ratio] = [number(entity, 11, 0), number(entity, 21, 0), number(entity, 40, 1)]
        const [from, to] = [number(entity, 41, 0), number(entity, 42, 2 * Math.PI)]
        const side = number(entity, 230, 1) < 0 ? -1 : 1
        const [size, tilt] = [Math.hypot(mx, my), Math.atan2(my, mx)]
        const degrees = ((((to - from) * 180) / Math.PI) % 360 + 360) % 360 || 360
        if (Math.abs(ratio - 1) < 1e-6 && side === 1) addArc(m, x, y, size, ((from + tilt) * 180) / Math.PI, ((from + tilt) * 180) / Math.PI + degrees, layer)
        else addCurve(m, (t) => {
          const angle = from + (degrees * Math.PI * t) / 180
          return [x + mx * Math.cos(angle) - side * my * ratio * Math.sin(angle), y + my * Math.cos(angle) + side * mx * ratio * Math.sin(angle)]
        }, size, degrees, layer)
      } else if (type === 'LWPOLYLINE') {
        const points = []
        for (const [code, value] of entity.codes) {
          if (code === 10) points.push({ x: Number(value), y: 0 })
          else if (code === 20 && points.length > 0) points.at(-1).y = Number(value)
          else if (code === 42 && points.length > 0) points.at(-1).bulge = Number(value)
        }
        addPolyline(m, points, (number(entity, 70, 0) & 1) === 1, layer)
      } else if (type === 'POLYLINE') {
        if ((number(entity, 70, 0) & (16 | 64)) !== 0) { skip('三维网格'); continue }
        addPolyline(m, entity.vertices.filter(vertex => (number(vertex, 70, 0) & 16) === 0).map(vertex => ({ x: number(vertex, 10, 0), y: number(vertex, 20, 0), bulge: number(vertex, 42, 0) })), (number(entity, 70, 0) & 1) === 1, layer)
      } else skip(`程序不认识的图元 ${type}`)
    }
  }
  walk([...body, ...entitiesOf(parts.ENTITIES)], [scale, 0, 0, scale, 0, 0], undefined, 0)
  return { segments, loops, circles, skipped, layers }
}

function arcMiddle(a, b, arc) {
  const { cx, cy, radius } = arcCircle(a, b, arc)
  const angle = Math.atan2(a[1] - cy, a[0] - cx) + (arc * Math.PI) / 360
  return [cx + radius * Math.cos(angle), cy + radius * Math.sin(angle)]
}

/** 端点相接的线段连成圈。返回 {loops: [[线段...]], open: 没围成圈的线段组, forked: 有分叉的线段组，各取最外圈 [[线段...]]}。 */
function chain(all) {
  // 重复画的线只留一条
  const seen = new Set()
  const key = ([x, y]) => `${Math.round(x / JOIN)},${Math.round(y / JOIN)}`
  const segments = all.filter(({ a, b, arc }) => {
    // 弧再比中点：两个半圆的端点、圆心都一样，不是重复
    const middle = arc && arcMiddle(a, b, arc)
    const id = [key(a), key(b)].sort().join('|') + (arc ? `|${key(middle)}` : '')
    return !seen.has(id) && seen.add(id)
  })
  // 端点归到节点：取整之后差一格的也要并上
  const nodes = new Map()
  const nodeOf = (point) => {
    const [i, j] = point.map(value => Math.round(value / JOIN))
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
      const found = nodes.get(`${i + di},${j + dj}`)?.find(node => Math.hypot(node.at[0] - point[0], node.at[1] - point[1]) <= JOIN)
      if (found) return found
    }
    const node = { at: point, edges: [] }
    nodes.set(`${i},${j}`, [...(nodes.get(`${i},${j}`) ?? []), node])
    return node
  }
  const edges = segments.map((segment) => {
    const edge = { segment, from: nodeOf(segment.a), to: nodeOf(segment.b) }
    edge.from.edges.push(edge)
    if (edge.to !== edge.from) edge.to.edges.push(edge)
    return edge
  })
  const used = new Set()
  const out = { loops: [], open: [], forked: [] }
  for (const start of edges) {
    if (used.has(start)) continue
    const group = [start]
    used.add(start)
    for (const edge of group) for (const node of [edge.from, edge.to]) for (const next of node.edges) if (!used.has(next)) { used.add(next); group.push(next) }
    const around = new Set(group.flatMap(edge => [edge.from, edge.to]))
    if (group.length > 1 && [...around].every(node => node.edges.length === 2)) out.loops.push(follow(group[0]))
    else if ([...around].some(node => node.edges.length > 2)) out.forked.push(...outermost(group))
    else out.open.push(group.map(edge => edge.segment))
  }
  return out
}

// 边从 node 出去时朝哪个方向（弧度）：取离端点一小段的地方，免得和相切的弧分不清。
function heading({ segment: { a, b, arc }, from }, node, forward = from === node) {
  const points = arc ? arcPoints(a, b, arc, SAGITTA) : [b]
  const path = forward ? [a, ...points] : [a, ...points].reverse()
  let [x, y] = path[1]
  for (let i = 1, walked = 0; i < path.length; i++) {
    const step = Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1])
    if (walked + step >= 0.05) { const t = (0.05 - walked) / step; x = path[i - 1][0] + (path[i][0] - path[i - 1][0]) * t; y = path[i - 1][1] + (path[i][1] - path[i - 1][1]) * t; break }
    walked += step
    ;[x, y] = path[i]
  }
  return Math.atan2(y - path[0][1], x - path[0][0])
}

/**
 * 有分叉的一组边（板子视图上搭着器件的线）：沿外侧走一圈，取最外面的轮廓。
 * 从最左的节点出发逆时针走，每到一个节点都往最右拐；先去掉只连着一头的线。返回 [[线段...]]，可能有几圈。
 */
function outermost(group) {
  const left = new Set(group)
  const edgesAt = node => node.edges.filter(edge => left.has(edge))
  for (let changed = true; changed;) {
    changed = false
    for (const edge of [...left]) if (edgesAt(edge.from).length < 2 || edgesAt(edge.to).length < 2) { left.delete(edge); changed = true }
  }
  if (left.size < 2) return []
  const start = [...left].flatMap(edge => [edge.from, edge.to]).reduce((best, node) => (node.at[0] < best.at[0] || (node.at[0] === best.at[0] && node.at[1] < best.at[1]) ? node : best))
  const turn = angle => ((angle % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)
  const rightmost = (node, back, came) => {
    let best
    for (const edge of edgesAt(node)) {
      if (edge === came && edgesAt(node).length > 1) continue
      const angle = turn(heading(edge, node) - back) || 2 * Math.PI
      if (best === undefined || angle < best.angle) best = { edge, angle }
    }
    return best.edge
  }
  const loops = []
  const trail = []
  let node = start
  let edge = rightmost(node, Math.PI)
  const first = edge
  for (let guard = 0; guard < 4 * left.size; guard++) {
    const forward = edge.from === node
    const { a, b, arc, layer } = edge.segment
    trail.push({ node, edge, step: forward ? { a: node.at, b, arc, layer } : { a: node.at, b: a, ...(arc ? { arc: -arc } : {}), layer } })
    const next = forward ? edge.to : edge.from
    // 回到走过的节点：中间这一段自己成一圈
    const seen = trail.findIndex(item => item.node === next)
    if (seen !== -1) {
      const loop = trail.splice(seen)
      if (loop.length > 1 && !(loop.length === 2 && loop[0].edge === loop[1].edge)) loops.push(loop.map(item => item.step))
    }
    const back = heading(edge, next, edge.from === next)
    node = next
    edge = rightmost(node, back, edge)
    if (node === start && edge === first) break
  }
  return loops
}

/** 从一条边出发绕一圈，各段首尾对齐成同一个方向。 */
function follow(first) {
  const path = []
  let edge = first
  let node = first.from
  do {
    const forward = edge.from === node
    const { a, b, arc, layer } = edge.segment
    path.push(forward ? { a: node.at, b, arc, layer } : { a: node.at, b: a, ...(arc ? { arc: -arc } : {}), layer })
    node = forward ? edge.to : edge.from
    const here = edge
    edge = node.edges.find(other => other !== here)
  } while (edge !== first)
  return path
}

/** 一圈线段整理成轮廓：{vertices（逆时针）, points（折线）, box, area, layer, circle?}。围不成面积的返回 undefined。 */
function contourOf(path) {
  let vertices = path.map(({ a, arc }) => ({ x: a[0], y: a[1], ...(arc ? { arc } : {}) }))
  const { layer } = path[0]
  // 几段同心同半径的弧拼成的整圆
  if (vertices.every(vertex => vertex.arc)) {
    const rounds = vertices.map(({ x, y, arc }, i) => arcCircle([x, y], [vertices[(i + 1) % vertices.length].x, vertices[(i + 1) % vertices.length].y], arc))
    const [one] = rounds
    if (rounds.every(({ cx, cy, radius }) => Math.hypot(cx - one.cx, cy - one.cy) < JOIN && Math.abs(radius - one.radius) < JOIN)) return circleOf({ x: one.cx, y: one.cy, r: one.radius, layer })
  }
  vertices = straighten(vertices)
  vertices = vertices.flatMap((vertex, i) => halves(vertex, vertices[(i + 1) % vertices.length]))
  let points = flatten(pathSource(vertices).source, SAGITTA)
  if (points === undefined || Math.abs(area(points)) < 1e-3) return undefined
  if (area(points) < 0) { vertices = reversePath(vertices); points = points.reverse() }
  return { vertices, points, box: pathBounds(vertices), area: area(points), layer }
}

// 大于半圆的弧拆成两段：两端挨得很近时，坐标取整一点点，整段弧就会偏很多。
function halves(a, b) {
  if (!a.arc || Math.abs(a.arc) <= 180) return [a]
  const [dx, dy] = [b.x - a.x, b.y - a.y]
  const half = (a.arc * Math.PI) / 360
  const [cx, cy] = [(a.x + b.x) / 2 - dy / 2 / Math.tan(half), (a.y + b.y) / 2 + dx / 2 / Math.tan(half)]
  const [rx, ry] = [a.x - cx, a.y - cy]
  return [{ ...a, arc: a.arc / 2 }, { x: cx + rx * Math.cos(half) - ry * Math.sin(half), y: cy + rx * Math.sin(half) + ry * Math.cos(half), arc: a.arc / 2 }]
}

/** 碎线（比写进契约的精度还短的直线）和一条直边上多出来的点去掉。 */
function straighten(all) {
  const vertices = all.filter((vertex, i) => { const next = all[(i + 1) % all.length]; return vertex.arc || Math.hypot(vertex.x - next.x, vertex.y - next.y) > 0.002 })
  const n = vertices.length
  return vertices.filter((vertex, i) => {
    const before = vertices[(i + n - 1) % n]
    const after = vertices[(i + 1) % n]
    if (vertex.arc || before.arc || n < 4) return true
    const [ax, ay, bx, by] = [vertex.x - before.x, vertex.y - before.y, after.x - vertex.x, after.y - vertex.y]
    return !(Math.abs(ax * by - ay * bx) <= 1e-4 * Math.hypot(ax, ay) * Math.hypot(bx, by) && ax * bx + ay * by > 0)
  })
}

const circleOf = ({ x, y, r, layer }) => ({ circle: { x, y, r }, points: flatten(['CIRCLE', x, y, r], SAGITTA), box: [x - r, y - r, x + r, y + r], area: Math.PI * r * r, layer })

// ---------- 认板框 ----------

const size = contour => [contour.box[2] - contour.box[0], contour.box[3] - contour.box[1]]
const within = (inner, outer) => inner !== outer && inner.area < outer.area && inner.box[0] >= outer.box[0] - JOIN && inner.box[1] >= outer.box[1] - JOIN && inner.box[2] <= outer.box[2] + JOIN && inner.box[3] <= outer.box[3] + JOIN && insideContour(inner.points[0], outer.points)

/** 读 DXF 的内容，返回里面所有闭合的轮廓和没用上的东西。unit 是一个图形单位等于多少毫米。 */
export function readDxf(bytes, { unit, layer, scale = 1 } = {}) {
  const parts = sections(decode(bytes))
  const header = parts.HEADER ?? []
  const at = header.findIndex(([code, value]) => code === 9 && value === '$INSUNITS')
  const declared = at === -1 ? 0 : Number(header[at + 1][1])
  const known = UNITS[declared]
  if (unit === undefined && known === undefined) fail('NEED_UNIT', '文件里没有写长度单位：问清楚图是按什么单位画的，用 unit 指定（mm、cm、inch、mil）')
  const perUnit = unit ?? known[1]
  const { segments, loops, circles, skipped, layers } = collect(parts, perUnit * scale, { layer })
  if (layer !== undefined && layers[layer] === undefined) fail('NO_LAYER', `没有图层 ${layer}，有图形的图层是 ${Object.keys(layers).join('、')}`)
  const joined = chain(segments)
  const contours = [...circles.map(circleOf), ...[...loops.map(loop => loop.segments), ...joined.loops].map(contourOf).filter(Boolean), ...joined.forked.map(contourOf).filter(Boolean).map(contour => ({ ...contour, forked: true }))]
  // 重复画的同一圈只留一个
  const unique = contours.filter((contour, i) => !contours.slice(0, i).some(other => Math.abs(other.area - contour.area) < 1e-3 * contour.area + 1e-6 && other.box.every((value, k) => Math.abs(value - contour.box[k]) < JOIN)))
  return { unit: { millimeters: perUnit, from: unit !== undefined ? '指定' : `文件里写的（${known[0]}）` }, contours: unique, open: joined.open, skipped, layers }
}

/** 可能是板框的轮廓，大的在前。每个带上里面有几个孔、几个别的轮廓。 */
function candidatesOf({ contours }) {
  return contours
    .filter(contour => Math.min(...size(contour)) >= MIN_BOARD)
    .sort((a, b) => b.area - a.area)
    .map((contour) => {
      const inside = contours.filter(other => within(other, contour))
      return { contour, inside, circles: inside.filter(other => other.circle).length, others: inside.filter(other => !other.circle).length }
    })
}

/** 是干净的板框图时返回那个板框：别的候选都在它里面，线没有分叉，里面的轮廓不大、也不再套着别的（同心圆不算）。 */
function onlyBoard(candidates) {
  const [first] = candidates
  if (first === undefined || first.contour.forked || first.inside.some(other => other.forked) || candidates.slice(1).some(other => !first.inside.includes(other.contour))) return undefined
  const nested = first.inside.some(outer => first.inside.some(inner => within(inner, outer) && !concentric(inner, outer)))
  // 里面有一个和它差不多大的：是外壳套着板子，还是带大开孔的板，看不出来
  const ambiguous = first.inside.some(other => other.area > first.contour.area * 0.25)
  return nested || ambiguous ? undefined : first
}
const concentric = (a, b) => a.circle && b.circle && Math.hypot(a.circle.x - b.circle.x, a.circle.y - b.circle.y) < 0.02

// ---------- 写成契约的约束 ----------

const num = value => String(round(value) + 0)
const at = (x, y) => `(${num(x)},${num(y)})`

/** 带弧的一圈顶点写成“轮廓 (…) (…) 弧90 (…)”；收尾是弧时最后再写一遍起点。 */
function pathText(vertices, [ox, oy]) {
  const list = vertices.map(({ x, y, arc }) => ({ point: at(x - ox, y - oy), arc }))
  const parts = list.map(({ point }, i) => `${i > 0 && list[i - 1].arc ? `弧${num(list[i - 1].arc)} ` : ''}${point}`)
  if (list.at(-1).arc) parts.push(`弧${num(list.at(-1).arc)} ${list[0].point}`)
  return `轮廓 ${parts.join(' ')}`
}

const isRectangle = ({ vertices, box }) => vertices?.length === 4 && vertices.every(({ x, y, arc }) => !arc && (Math.abs(x - box[0]) < 0.003 || Math.abs(x - box[2]) < 0.003) && (Math.abs(y - box[1]) < 0.003 || Math.abs(y - box[3]) < 0.003))

/**
 * 板框里可能要开的孔和槽：孔按大小归组，槽一个一个列。
 * 返回 {features: [{n, kind: 'hole'|'cutout', ...}], notes}。
 */
function featuresOf({ inside }, holeMax) {
  const notes = []
  // 同心圆：最小的是孔，最大的当成螺丝头、沉孔的范围
  const holes = []
  for (const circle of inside.filter(other => other.circle).sort((a, b) => a.area - b.area)) {
    const same = holes.find(hole => concentric(hole.contour, circle))
    if (same) same.clear = circle.circle.r * 2
    else holes.push({ contour: circle, diameter: circle.circle.r * 2 })
  }
  const groups = new Map()
  for (const hole of holes.filter(item => item.diameter <= holeMax + 1e-6)) {
    const key = `${num(hole.diameter)}|${hole.clear ? num(hole.clear) : ''}`
    groups.set(key, [...(groups.get(key) ?? []), hole])
  }
  const large = holes.filter(hole => hole.diameter > holeMax + 1e-6).map(hole => hole.contour)
  if (holes.some(hole => hole.clear)) notes.push('有同心圆：小的当成孔，大的当成要避让的范围（螺丝头、沉孔），请核对')
  if (large.length > 0) notes.push(`直径大于 ${holeMax} mm 的 ${large.length} 个圆当成开槽，不当钻孔`)
  const features = [
    ...[...groups.values()].map(list => ({ kind: 'hole', diameter: list[0].diameter, clear: list[0].clear, contours: list.map(hole => hole.contour).sort((a, b) => a.circle.y - b.circle.y || a.circle.x - b.circle.x) })),
    ...[...large, ...inside.filter(other => !other.circle)].sort((a, b) => b.area - a.area).map(contour => ({ kind: 'cutout', contours: [contour], ...(contour.forked ? { forked: true } : {}) })),
  ].map((feature, i) => ({ n: i + 1, ...feature }))
  return { features, notes }
}

const describe = ({ n, kind, diameter, clear, contours, forked }, [ox, oy]) => ({
  n,
  kind: kind === 'hole' ? '圆孔' : '开槽',
  size: kind === 'hole' ? `直径 ${num(diameter)}mm${clear ? `，外面还有一圈 ${num(clear)}mm` : ''}` : contours[0].circle ? `圆，直径 ${num(contours[0].circle.r * 2)}mm` : `${isRectangle(contours[0]) ? '矩形' : '异形'} ${size(contours[0]).map(num).join('x')}mm`,
  count: contours.length,
  at: contours.slice(0, 6).map(({ box }) => at((box[0] + box[2]) / 2 - ox, (box[1] + box[3]) / 2 - oy)).join(' ') + (contours.length > 6 ? ' …' : ''),
  ...(forked ? { note: '线有分叉，取的是最外圈，多半是器件外形' } : {}),
})

/** 选定的板框和孔、槽转成约束：{items, notes, size, holes, cutouts, origin}。 */
function convert(board, drawing, chosen, ids) {
  const { contour } = board
  const origin = [contour.box[0], contour.box[1]]
  const [width, height] = size(contour)
  const notes = []
  const outline = contour.circle ? `圆形，直径 ${num(contour.circle.r * 2)}mm` : isRectangle(contour) ? `${num(width)}x${num(height)}mm` : pathText(contour.vertices, origin)
  const all = chosen.filter(feature => feature.kind === 'cutout').map(feature => feature.contours[0])
  const cutouts = all.filter(cut => !all.some(outer => within(cut, outer)))
  if (all.length > cutouts.length) notes.push(`有 ${all.length - cutouts.length} 个轮廓套在别的开槽里面，没有用`)

  const items = [{ id: ids.outline, kind: 'mechanical', role: 'board', source: 'assumed', text: '板子外形（结构图 DXF）', value: outline }]
  if (cutouts.length > 0) {
    const value = cutouts.map(cut => (cut.circle ? `直径 ${num(cut.circle.r * 2)}mm @ ${at(cut.circle.x - origin[0], cut.circle.y - origin[1])}`
      : isRectangle(cut) ? `${size(cut).map(num).join('x')}mm @ ${at((cut.box[0] + cut.box[2]) / 2 - origin[0], (cut.box[1] + cut.box[3]) / 2 - origin[1])}` : pathText(cut.vertices, origin))).join('；')
    items.push({ id: ids.next(), kind: 'mechanical', role: 'board_detail', source: 'assumed', text: '板内开槽', value })
  }
  const holes = []
  for (const { diameter, clear, contours } of chosen.filter(feature => feature.kind === 'hole')) {
    const free = contours.filter(hole => !cutouts.some(cut => within(hole, cut)))
    if (free.length < contours.length) notes.push(`有 ${contours.length - free.length} 个圆在开槽里面，没有当成孔`)
    if (free.length === 0) continue
    holes.push(...free.map(hole => hole.circle))
    items.push({ id: ids.next(), kind: 'mechanical', role: 'other', source: 'assumed', text: '安装孔', value: `${num(diameter)}mm @ ${free.map(({ circle }) => at(circle.x - origin[0], circle.y - origin[1])).join(' ')}${clear ? `，避让 ${num(clear)}mm` : ''}` })
  }

  // 没围成圈的线可能是没画完的开槽，要说出来
  const loose = drawing.open.filter(group => group.some(({ a, b }) => insideContour(a, contour.points) && insideContour(b, contour.points)))
  if (loose.length > 0) notes.push(`板框里有 ${loose.length} 组线没有围成圈（如 ${at(loose[0][0].a[0] - origin[0], loose[0][0].a[1] - origin[1])} 处），没有当成开槽，请核对`)
  return { items, notes, size: [round(width), round(height)], holes, cutouts, origin }
}

/** 把写出来的约束按契约的规则再读一遍，和图上的轮廓比：写法要能读回同一个形状。返回问题列表。 */
function verify(items, contour, cutouts, holes, origin) {
  const contract = { items: Object.fromEntries(items.map(item => [item.id, item])) }
  const { size: read, shape, unsupported } = boardOutline(contract)
  const { holes: placed, problems } = fixedPlaces(contract)
  const found = [...unsupported, ...problems].map(item => `${item.id} ${item.reason}`)
  if (read === undefined || found.length > 0) return found
  const mil = points => points.map(([x, y]) => [(x - origin[0]) / 0.0254, (y - origin[1]) / 0.0254])
  const same = (source, points) => contourDifference(mil(points), source, 1) === undefined
  const outer = shape ? flatten(shape.outer) : [[0, 0], [read.width, 0], [read.width, read.height], [0, read.height]]
  if (!same(outer, contour.points)) found.push('写出来的板框和图上的对不上')
  const slots = (shape?.cutouts ?? []).map(cutout => flatten(cutout.source))
  if (slots.length !== cutouts.length || !cutouts.every(cut => slots.some(slot => same(slot, cut.points)))) found.push('写出来的开槽和图上的对不上')
  const centers = holes.map(({ x, y, r }) => [(x - origin[0]) / 0.0254, (y - origin[1]) / 0.0254, (2 * r) / 0.0254])
  if (placed.length !== centers.length || !centers.every(([x, y, d]) => placed.some(hole => Math.hypot(hole.x - x, hole.y - y) < 0.5 && Math.abs(hole.diameter - d) < 0.5))) found.push('写出来的安装孔和图上的对不上')
  return found
}

// ---------- 预览图 ----------

const escape = value => String(value).replace(/[&<>"]/gu, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char])

/** 画成 SVG 给人核对：contours：[{points, color, width?, label?}]。 */
function svg(contours, [x0, y0, x1, y1]) {
  const [w, h] = [x1 - x0, y1 - y0]
  const pad = Math.max(w, h) * 0.06
  const unit = Math.max(w, h) / 100
  const point = ([x, y]) => `${round(x - x0 + pad)},${round(y1 - y + pad)}`
  const shapes = contours.map(({ points, color, label, box }) => `<polygon points="${points.map(point).join(' ')}" fill="${color}" fill-opacity="0.12" stroke="${color}" stroke-width="${round(unit * 0.3)}"/>${label ? `<text x="${round((box[0] + box[2]) / 2 - x0 + pad)}" y="${round(y1 - box[3] + pad - unit)}" font-size="${round(unit * 2.4)}" text-anchor="middle" fill="${color}">${escape(label)}</text>` : ''}`)
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${round(w + 2 * pad)} ${round(h + 2 * pad)}" width="1000"><rect width="100%" height="100%" fill="#fff"/>${shapes.join('')}</svg>\n`
}
const around = contours => contours.reduce((box, { box: b }) => [Math.min(box[0], b[0]), Math.min(box[1], b[1]), Math.max(box[2], b[2]), Math.max(box[3], b[3])], [Infinity, Infinity, -Infinity, -Infinity])

// ---------- 命令 ----------

// 编号：已有契约里写着板子尺寸的那条沿用它的编号，其余接在最大的 M 编号后面。
async function numbering(dir) {
  const contract = await readContract(dir).catch((error) => { if (error.code === 'NO_CONTRACT') return undefined; throw error })
  const used = Object.keys(contract?.items ?? {}).map(id => Number(/^M(\d+)$/u.exec(id)?.[1] ?? 0))
  let last = Math.max(0, ...used)
  const next = () => { last += 1; return `M${last}` }
  const outline = Object.values(contract?.items ?? {}).find(item => item.role === 'board')?.id
  // 沿用的那条还是假设时，只能由 answer 确认，不能用 revise 交。
  return { exists: contract !== undefined, outline: outline ?? next(), next, assumed: outline !== undefined && contract.items[outline].source === 'assumed' ? outline : undefined }
}

/**
 * 读结构图，转成契约的约束。不改契约，只在 wish/ 里写预览图和记录。
 * 有几个可能的板框时返回 {state: 'choose', candidates}，选定后带 pick 再调一次。
 * 整张图纸里选定板框之后，还要用 features 说明哪些圆和图形真的要开孔、开槽（没给时返回 {state: 'choose_features'}）。
 * @param {{project_dir: string, file: string, unit?: string, layer?: string, pick?: number, features?: number[], scale?: number, hole_max?: number}} args
 */
export async function importDxf({ project_dir: dir, file, unit, layer, pick, features: wanted, scale = 1, hole_max: holeMax = HOLE_MAX }) {
  if (typeof dir !== 'string' || !isAbsolute(dir)) fail('BAD_ARGS', 'project_dir 必须是绝对路径')
  if (typeof file !== 'string' || file.trim() === '') fail('BAD_ARGS', '缺少 DXF 文件的路径')
  if (unit !== undefined && UNIT_NAMES[unit] === undefined) fail('BAD_ARGS', `unit 只能是 ${Object.keys(UNIT_NAMES).join('、')}`)
  if (!(scale > 0) || !(holeMax > 0)) fail('BAD_ARGS', 'scale、hole_max 要大于 0')
  const path = resolve(dir, file)
  const bytes = await readFile(path).catch(() => fail('NO_FILE', `读不到 ${path}`))
  const drawing = readDxf(bytes, { unit: unit === undefined ? undefined : UNIT_NAMES[unit], layer, scale })
  const candidates = candidatesOf(drawing)
  const source = { file: basename(path), sha256: createHash('sha256').update(bytes).digest('hex'), unit: drawing.unit, ...(scale !== 1 ? { scale } : {}), ...(layer !== undefined ? { layer } : {}) }
  const out = join(dir, 'wish')
  await mkdir(out, { recursive: true })
  const preview = 'wish/dxf-preview.svg'
  const base = { source, layers: drawing.layers, ...(Object.keys(drawing.skipped).length > 0 ? { skipped: drawing.skipped } : {}), preview }
  if (candidates.length === 0) {
    fail('NO_OUTLINE', `图里没有找到闭合的板框${drawing.open.length > 0 ? `：有 ${drawing.open.length} 组线没有围成圈（端点差 ${JOIN} mm 以上就算没接上）` : ''}。板框要是一圈首尾相接的线；板框单独在一个图层上时用 layer 指定，有图形的图层是 ${Object.keys(drawing.layers).join('、') || '（没有）'}`)
  }
  if (pick !== undefined && !(Number.isInteger(pick) && pick >= 1 && pick <= candidates.length)) fail('BAD_ARGS', `pick 要在 1 到 ${candidates.length} 之间`)
  const clean = onlyBoard(candidates)
  const chosen = pick !== undefined ? candidates[pick - 1] : clean
  if (chosen === undefined) {
    const shown = candidates.slice(0, 20)
    const boxes = shown.map(({ contour }) => contour)
    await writeFile(join(out, 'dxf-preview.svg'), svg(shown.map(({ contour }, i) => ({ ...contour, color: ['#c0392b', '#2471a3', '#1e8449', '#b9770e', '#7d3c98'][i % 5], label: `${i + 1}` })), around(boxes)), 'utf8')
    return {
      state: 'choose',
      ...base,
      candidates: shown.map(({ contour, circles, others }, i) => ({ pick: i + 1, size: size(contour).map(round), shape: contour.circle ? '圆' : isRectangle(contour) ? '矩形' : '异形', layer: contour.layer, holes: circles, inner: others, ...(contour.forked ? { note: '线有分叉，取的是最外圈' } : {}) })),
      ...(candidates.length > shown.length ? { more: candidates.length - shown.length } : {}),
      hint: `图里有几个可能的板框，程序不猜：把 candidates 和预览图 ${preview}（编号和 pick 一致）给用户看，选定后带上 pick 再调一次。最大的常常是图框。尺寸和图上标注的不一样，是图纸按比例画的，用 scale 改过来（图上按 2:1 放大画的写 0.5）`,
    }
  }
  const { features, notes: found } = featuresOf(chosen, holeMax)
  const corner = [chosen.contour.box[0], chosen.contour.box[1]]
  if (wanted !== undefined && !(Array.isArray(wanted) && wanted.every(n => features.some(feature => feature.n === n)))) fail('BAD_ARGS', features.length === 0 ? '这个板框里没有孔和槽，features 不用给' : `features 要写成编号的列表，编号在 1 到 ${features.length} 之间；一个都不要写空列表`)
  if (wanted === undefined && chosen !== clean && features.length > 0) {
    await writeFile(join(out, 'dxf-preview.svg'), svg([{ ...chosen.contour, color: '#1f2937' }, ...features.flatMap(feature => feature.contours.map((contour, i) => ({ ...contour, color: feature.kind === 'hole' ? '#2471a3' : '#c0392b', ...(i === 0 || feature.contours.length <= 6 ? { label: `${feature.n}` } : {}) })))], chosen.contour.box), 'utf8')
    return {
      state: 'choose_features',
      ...base,
      board: { width: round(size(chosen.contour)[0]), height: round(size(chosen.contour)[1]) },
      features: features.slice(0, 60).map(feature => describe(feature, corner)),
      ...(features.length > 60 ? { more: features.length - 60 } : {}),
      hint: `这是整张图纸里的一个视图，板框里的圆和图形可能是焊盘、器件外形，不一定要开：把 features 和预览图 ${preview}（编号和 n 一致）给用户看，问清哪些是安装孔、哪些是开槽。先核对 board 的尺寸和图上标注的一样，不一样就用 scale。然后带上同样的 pick 和 features（选中的编号，一个都不要写空列表）再调一次`,
    }
  }
  const used = wanted === undefined ? features : features.filter(feature => wanted.includes(feature.n))
  const ids = await numbering(dir)
  const { items, notes: more, size: board, holes, cutouts, origin } = convert(chosen, drawing, used, ids)
  const notes = [...(used.length > 0 ? found : []), ...more]
  const problems = verify(items, chosen.contour, cutouts, holes, origin)
  await writeFile(join(out, 'dxf-preview.svg'), svg([{ ...chosen.contour, color: '#1f2937' }, ...cutouts.map(cut => ({ ...cut, color: '#c0392b' })), ...holes.map(({ x, y, r }) => ({ ...circleOf({ x, y, r }), color: '#2471a3' }))], chosen.contour.box), 'utf8')
  const result = { ok: problems.length === 0, state: 'converted', ...base, ...(pick !== undefined ? { pick } : {}), ...(features.length > 0 ? { features: features.map(feature => ({ ...describe(feature, corner), used: used.includes(feature) })) } : {}), board: { width: board[0], height: board[1] }, items, ...(notes.length > 0 ? { notes } : {}), ...(problems.length > 0 ? { problems } : {}) }
  await writeFile(join(out, 'dxf-import.json'), `${JSON.stringify({ at: new Date().toISOString(), ...result }, null, 2)}\n`, 'utf8')
  return {
    ...result,
    hint: problems.length > 0
      ? 'problems 里的几条照契约画不出来：告诉用户，改图或者改要求'
      : `把 board 的尺寸、孔和开槽，连同预览图 ${preview} 给用户核对（和图上标注的尺寸对一遍，不一样多半是图纸按比例画的，用 scale 改）。确认后${ids.assumed !== undefined ? `，${ids.assumed} 在契约里还是没确认的假设，用 answer 提交（text、value 照 items 里的写，approved_by 写用户确认的原话）；${items.length > 1 ? 'items 里其余的' : '还有别的约束要加的，'}用 contract upsert 交（source 改成 user）；契约里原来的安装孔、开槽、缺口、圆角被图纸代替的，再用 contract revise 的 remove 删掉，锁定的、没确认的要带 unlock_approved_by（用户的原话）` : ids.exists ? '用 contract revise 把 items 交进契约（source 改成 user；编号和原来一样的直接改，别的被代替的安装孔、开槽、缺口、圆角一并 remove；改动锁定的要带 unlock_approved_by，写用户的原话）' : '把 items 和别的约束一起交给 run'}`,
  }
}
