// 轮廓：板框和板内开槽的形状。纯计算，不碰编辑器。单位由调用方定（板子用 mil，Gerber 用毫米）。
// 一条轮廓写成编辑器的多边形源数组：[x, y, 'L', x, y, ..., 'ARC', 角度, x, y, ...] 或 ['CIRCLE', cx, cy, r]；
// 角度为正是逆时针。算距离时先展开成折线，弧线和弦最多差 SAGITTA。
import { inPolygon, segmentSegment } from './pcb-check.js'

const SAGITTA = 0.2 // mil
const round = value => Math.round(value * 1000) / 1000

/** 起点、终点、转角（度，正为逆时针）决定的圆。 */
export function arcCircle([sx, sy], [ex, ey], angle) {
  const theta = (angle * Math.PI) / 180
  const chord = Math.hypot(ex - sx, ey - sy)
  const radius = chord / (2 * Math.sin(Math.abs(theta) / 2))
  const offset = radius * Math.cos(theta / 2) * Math.sign(theta)
  return { cx: (sx + ex) / 2 - ((ey - sy) / chord) * offset, cy: (sy + ey) / 2 + ((ex - sx) / chord) * offset, radius }
}

/** 圆弧展开成折线上的点（不含起点，含终点）。angle 是角度，正为逆时针。 */
export function arcPoints([sx, sy], [ex, ey], angle, sagitta = SAGITTA) {
  const theta = (angle * Math.PI) / 180
  const chord = Math.hypot(ex - sx, ey - sy)
  if (chord < 1e-9 || Math.abs(theta) < 1e-6) return [[ex, ey]]
  const { cx, cy, radius } = arcCircle([sx, sy], [ex, ey], angle)
  return sweep(cx, cy, radius, Math.atan2(sy - cy, sx - cx), theta, sagitta).slice(0, -1).concat([[ex, ey]])
}

/** 从圆心和起始角扫出一段弧上的点（不含起点）；start、theta 是弧度。 */
export function sweep(cx, cy, radius, start, theta, sagitta) {
  const step = radius > sagitta ? 2 * Math.acos(1 - sagitta / radius) : Math.PI / 4
  const count = Math.max(1, Math.ceil(Math.abs(theta) / Math.min(step, Math.PI / 8)))
  return Array.from({ length: count }, (_, k) => [cx + radius * Math.cos(start + (theta * (k + 1)) / count), cy + radius * Math.sin(start + (theta * (k + 1)) / count)])
}

/** 源数组展开成一圈折线 [[x, y], ...]，首尾不重复。读不懂时返回 undefined。 */
export function flatten(source, sagitta = SAGITTA) {
  if (!Array.isArray(source)) return undefined
  if (source[0] === 'CIRCLE') {
    const [, cx, cy, r] = source
    return [cx, cy, r].every(Number.isFinite) && r > 0 ? sweep(cx, cy, r, 0, 2 * Math.PI, sagitta) : undefined
  }
  if (source[0] === 'R') {
    // 左上角、宽、高、转角、圆角半径
    const [, x, y, w, h, rotation = 0, radius = 0] = source
    if (![x, y, w, h].every(Number.isFinite) || rotation % 90 !== 0) return undefined
    const [width, height] = rotation % 180 === 0 ? [w, h] : [h, w]
    const corners = [[x, y - height], [x + width, y - height], [x + width, y], [x, y]].map(([px, py]) => ({ x: px, y: py, ...(radius > 0 ? { fillet: radius } : {}) }))
    const path = pathSource(corners)
    return path.problem === undefined ? flatten(path.source, sagitta) : undefined
  }
  if (!Number.isFinite(source[0]) || !Number.isFinite(source[1])) return undefined
  const points = [[source[0], source[1]]]
  let mode = 'L'
  for (let i = 2; i < source.length;) {
    if (typeof source[i] === 'string') {
      mode = source[i]
      if (mode !== 'L' && mode !== 'ARC' && mode !== 'CARC') return undefined
      i += 1
      continue
    }
    const size = mode === 'L' ? 2 : 3
    const part = source.slice(i, i + size)
    if (part.length < size || !part.every(Number.isFinite)) return undefined
    if (mode === 'L') points.push(part)
    else points.push(...arcPoints(points.at(-1), [part[1], part[2]], part[0], sagitta))
    i += size
  }
  const [first, last] = [points[0], points.at(-1)]
  if (points.length > 1 && Math.hypot(first[0] - last[0], first[1] - last[1]) < 1e-6) points.pop()
  return points.length >= 3 ? points : undefined
}

export function bounds(points) {
  const xs = points.map(point => point[0])
  const ys = points.map(point => point[1])
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

export function area(points) {
  let sum = 0
  for (let i = 0; i < points.length; i++) {
    const [x1, y1] = points[i]
    const [x2, y2] = points[(i + 1) % points.length]
    sum += x1 * y2 - x2 * y1
  }
  return sum / 2
}

/** 一圈折线自己和自己相交、碰到。 */
export function selfTouching(points) {
  const n = points.length
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue
      if (segmentSegment(points[i], points[i + 1], points[j], points[(j + 1) % n]) < 1e-6) return true
    }
  }
  return false
}

/**
 * 逆时针的一圈顶点 [{x, y, arc?, fillet?, chamfer?}] 写成源数组：arc 是从这个顶点到下一个顶点的弧的转角（度，正为逆时针），没有就是直线；带 fillet 的角倒圆（半径），带 chamfer 的角切掉（沿两边各退这么多）。
 * 返回 {source}，角太大、边不够长时返回 {problem: 顶点序号}。
 */
export function pathSource(vertices) {
  const n = vertices.length
  const turns = vertices.map((vertex, i) => {
    const before = vertices[(i + n - 1) % n]
    const after = vertices[(i + 1) % n]
    const a = [vertex.x - before.x, vertex.y - before.y]
    const b = [after.x - vertex.x, after.y - vertex.y]
    const turn = Math.atan2(a[0] * b[1] - a[1] * b[0], a[0] * b[0] + a[1] * b[1])
    const cut = vertex.fillet ? vertex.fillet * Math.tan(Math.abs(turn) / 2) : vertex.chamfer ?? 0
    const unit = ([x, y]) => { const length = Math.hypot(x, y); return [x / length, y / length] }
    return { turn, cut, a: unit(a), b: unit(b), length: Math.hypot(...b) }
  })
  // 圆角、倒角两边都要是直线。
  for (let i = 0; i < n; i++) if (turns[i].cut > 0 && (vertices[i].arc || vertices[(i + n - 1) % n].arc)) return { problem: i }
  for (let i = 0; i < n; i++) if (turns[i].cut + turns[(i + 1) % n].cut > turns[i].length + 1e-6) return { problem: turns[i].cut > 0 ? i : (i + 1) % n }
  const out = []
  let mode
  const lineTo = (x, y) => { if (out.length > 0 && mode !== 'L') { out.push('L'); mode = 'L' } out.push(round(x), round(y)) }
  const arcTo = (angle, x, y) => { out.push('ARC', round(angle), round(x), round(y)); mode = 'ARC' }
  vertices.forEach((vertex, i) => {
    const { turn, cut, a, b } = turns[i]
    const bend = i > 0 && vertices[i - 1].arc
    if (bend) return arcTo(bend, vertex.x, vertex.y)
    if (cut < 1e-9 || Math.abs(turn) < 1e-9) return lineTo(vertex.x, vertex.y)
    lineTo(vertex.x - a[0] * cut, vertex.y - a[1] * cut)
    const [x, y] = [vertex.x + b[0] * cut, vertex.y + b[1] * cut]
    if (vertex.fillet) { out.push('ARC', round((turn * 180) / Math.PI), round(x), round(y)); mode = 'ARC' } else lineTo(x, y)
  })
  // 圆角接圆角、中间没有直边时，前一段弧的终点就是下一段的起点，去掉长度为 0 的直线。
  const start = [out[0], out[1]]
  if (vertices[n - 1].arc) arcTo(vertices[n - 1].arc, start[0], start[1])
  else lineTo(start[0], start[1])
  return { source: dropZero(out) }
}

function dropZero(source) {
  const out = source.slice(0, 2)
  let mode = 'L'
  let written
  let [px, py] = out
  for (let i = 2; i < source.length;) {
    if (typeof source[i] === 'string') { mode = source[i]; i += 1; continue }
    const part = source.slice(i, i + (mode === 'L' ? 2 : 3))
    i += part.length
    const [x, y] = part.slice(-2)
    if (mode === 'L' && Math.hypot(x - px, y - py) < 1e-6) continue
    if (written !== mode || mode !== 'L') { out.push(mode); written = mode }
    out.push(...part)
    ;[px, py] = [x, y]
  }
  return out
}

/** 把一圈带弧的顶点倒过来走，形状不变。 */
export function reversePath(vertices) {
  const n = vertices.length
  return vertices.map((_, k) => {
    const { arc: _arc, ...vertex } = vertices[n - 1 - k]
    const arc = vertices[(2 * n - 2 - k) % n].arc
    return { ...vertex, ...(arc ? { arc: -arc } : {}) }
  })
}

/** 一圈带弧的顶点的外接矩形；弧鼓出去的部分按圆算，不按展开的折线算。 */
export function pathBounds(vertices) {
  const box = [Infinity, Infinity, -Infinity, -Infinity]
  const see = (x, y) => { box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y); box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y) }
  vertices.forEach(({ x, y, arc }, i) => {
    see(x, y)
    if (!arc) return
    const next = vertices[(i + 1) % vertices.length]
    const { cx, cy, radius } = arcCircle([x, y], [next.x, next.y], arc)
    const start = Math.atan2(y - cy, x - cx)
    for (let quarter = 0; quarter < 4; quarter++) {
      const angle = (quarter * Math.PI) / 2
      // 从起点沿转的方向走到这个方向，要转多少；不超过整段弧就经过它
      const sweepTo = (((angle - start) * Math.sign(arc)) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI)
      if (sweepTo <= Math.abs(arc) * Math.PI / 180) see(cx + radius * Math.cos(angle), cy + radius * Math.sin(angle))
    }
  })
  return box
}

/** 圆的板框：编辑器的折线用两段半圆拼。 */
export const circleSource = (cx, cy, r) => [round(cx + r), round(cy), 'ARC', 180, round(cx - r), round(cy), 'ARC', 180, round(cx + r), round(cy)]

const distanceTo = (point, contour) => {
  let best = Infinity
  for (let i = 0; i < contour.length; i++) best = Math.min(best, segmentSegment(point, point, contour[i], contour[(i + 1) % contour.length]))
  return best
}

/** 两圈折线是不是同一个形状：两边的顶点到对方的距离都不超过 tolerance。是返回 undefined，不是时返回差得最远的地方。 */
export function contourDifference(expected, actual, tolerance) {
  let worst
  for (const [from, to] of [[expected, actual], [actual, expected]]) {
    for (const point of from) {
      const gap = distanceTo(point, to)
      if (gap > tolerance && (worst === undefined || gap > worst.gap)) worst = { point: point.map(round), gap: round(gap) }
    }
  }
  return worst
}

/**
 * 契约的形状（源数组，mil）展开成核对用的区域：{outer, cutouts: [{id, points, circle?}]}。
 * scale 换单位；圆的开槽另带 circle: {x, y, diameter}，导出时它可能变成一个钻孔。
 */
export function regionOf(shape, scale = 1) {
  const scaled = points => (scale === 1 ? points : points.map(([x, y]) => [x * scale, y * scale]))
  return {
    outer: scaled(flatten(shape.outer)),
    cutouts: shape.cutouts.map(({ id, source }) => ({ id, points: scaled(flatten(source)), ...(source[0] === 'CIRCLE' ? { circle: { x: source[1] * scale, y: source[2] * scale, diameter: source[3] * 2 * scale } } : {}) })),
  }
}

export const insideContour = ([x, y], contour) => inPolygon(x, y, contour)
