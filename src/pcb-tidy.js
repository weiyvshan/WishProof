// 把走线拉直：同一条线，头尾、过孔、层和搭在上面的支线都不动，只减少中间的拐弯。
//
// 为什么要有：Agent 多半用脚本寻路，脚本按格点走，焊盘中心又大多不在格点上，每次进出焊盘都留下一串几 mil 的小弯。
// 间距、角度的检查全都通过，截图上一像素有几 mil 也看不出来，画出来却又碎又难看。
// 这里只算，不替 Agent 改计划：能拉直很多时，预检退回，把拉直后的走线写成文件给它看、给它交。
import { insideGap, padToSegment, segmentSegment } from './pcb-check.js'

const NEAR = 0.2 // mil，算同一个点
const MARGIN = 0.05 // 间距多留一点，免得和检查的舍入打架
const same = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= NEAR
const length = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1])
const way = (a, b) => { const L = length(a, b); return [(b[0] - a[0]) / L, (b[1] - a[1]) / L] }
const dot = (u, v) => u[0] * v[0] + u[1] * v[1]
const total = points => points.slice(1).reduce((sum, point, i) => sum + length(points[i], point), 0)
const onLayer = (pad, layer) => pad.layer === 12 || pad.layer === layer
const halfOf = pad => ((((pad.rot ?? 0) % 180) + 180) % 180 > 45 && (((pad.rot ?? 0) % 180) + 180) % 180 < 135 ? [pad.h / 2, pad.w / 2] : [pad.w / 2, pad.h / 2])

/** 两点之间横竖加一段 45° 能怎么走，拐弯最多两个。 */
function shapes(a, b) {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]]
  const [X, Y] = [Math.abs(dx), Math.abs(dy)]
  const m = Math.min(X, Y)
  if (m < 0.02 || Math.abs(X - Y) < 0.02) return [[a, b]]
  const [sx, sy] = [Math.sign(dx), Math.sign(dy)]
  const s = X > Y ? [sx, 0] : [0, sy]
  const rest = Math.max(X, Y) - m
  const start = u => [a[0] + s[0] * u, a[1] + s[1] * u]
  const inside = [...new Set([0.5, 0.25, 0.75, 0.1, 0.9].map(k => rest * k).concat([25, 40, 60].flatMap(u => [u, rest - u])))].filter(u => u > 0.5 && u < rest - 0.5)
  return [[a, start(rest), b], [a, [a[0] + sx * m, a[1] + sy * m], b], ...inside.map((u) => { const p = start(u); return [a, p, [p[0] + sx * m, p[1] + sy * m], b] })]
}

/** 从焊盘中心出来的第一段：细长的焊盘要沿长轴，拐弯要在焊盘外面。 */
function leaves(pad, a, b) {
  if (pad === undefined) return true
  const [w, h] = halfOf(pad)
  const u = way(a, b)
  if (Math.max(w, h) > 1.15 * Math.min(w, h) && Math.abs(w > h ? u[0] : u[1]) < 0.999) return false
  return length(a, b) > Math.min(w / Math.max(1e-9, Math.abs(u[0])), h / Math.max(1e-9, Math.abs(u[1]))) + 0.5
}

/**
 * tracks 是计划里的走线（points 里可以有“位号.焊盘号”），board 是 resolvePlan 算出的板（要用它的焊盘、过孔、槽孔、禁铺区、板框）。
 * 返回 {tracks, before, after}：拉直后的走线，前后各有多少段。算出来的还要照常过一遍 checkBoard。
 */
export function tidyTracks(tracks, board, { rules }) {
  const padOf = new Map(board.pads.map(pad => [pad.id, pad]))
  const place = point => (typeof point === 'string' ? [padOf.get(point).x, padOf.get(point).y] : [...point])
  const lines = tracks.map((track) => {
    const points = track.points.map(place)
    const ends = [points[0], points.at(-1)].map(end => board.pads.find(pad => pad.net === track.net && onLayer(pad, track.layer) && same([pad.x, pad.y], end)))
    return { track, net: track.net, layer: track.layer, half: track.width / 2, points, ends }
  })
  // 同一条直线上的中间点不是拐弯，先去掉再数；形状不变，搭着支线的也能去。
  const merge = () => {
    for (const { points } of lines) for (let i = points.length - 2; i > 0; i--) if (dot(way(points[i - 1], points[i]), way(points[i], points[i + 1])) > 0.999999) points.splice(i, 1)
  }
  merge()
  const count = () => lines.reduce((sum, line) => sum + line.points.length - 1, 0)
  const before = count()

  /** a 到 b 这一段能不能走。 */
  const free = (line, a, b) => {
    const { net, layer, half } = line
    const keep = half + rules.clearance + MARGIN
    const edge = rules.edge + half + MARGIN
    if (board.region ? insideGap(board.region.outer, a, b) < edge : [a, b].some(([x, y]) => x < edge || y < edge || x > board.width - edge || y > board.height - edge)) return false
    for (const pad of board.pads) {
      if (!onLayer(pad, layer)) continue
      // 同网络的焊盘也不能擦着过去：接在它上面的只能是头尾。
      if (pad.net === net && net !== '' ? !line.ends.includes(pad) && padToSegment(pad, a, b) < half : pad.net !== net && padToSegment(pad, a, b) < keep) return false
    }
    for (const via of board.vias) {
      const gap = segmentSegment([via.x, via.y], [via.x, via.y], a, b) - via.diameter / 2
      if (via.net !== net ? gap < keep : gap < half + 1 && !line.points.some(point => same(point, [via.x, via.y]))) return false
    }
    for (const slot of [...(board.slots ?? []), ...(board.region?.cutouts ?? [])]) {
      const gap = slot.points ? Math.min(...slot.points.map((point, i) => segmentSegment(point, slot.points[(i + 1) % slot.points.length], a, b))) : segmentSegment([slot.x, slot.y], [slot.x, slot.y], a, b) - slot.r
      if (gap < rules.slot + half + MARGIN) return false
    }
    for (const { box: [x0, y0, x1, y1], pourOnly } of board.keepouts ?? []) {
      if (pourOnly) continue
      const corners = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
      if ((a[0] > x0 && a[0] < x1 && a[1] > y0 && a[1] < y1) || corners.some((corner, i) => segmentSegment(corner, corners[(i + 1) % 4], a, b) < half + MARGIN)) return false
    }
    for (const other of lines) {
      if (other === line || other.layer !== layer) continue
      // 同网络的线：接在一起的不管，不相干的不要贴着走。
      if (other.net === net && (line.points.some(p => other.points.some(q => same(p, q))) || touches(other, line.points[0]) || touches(other, line.points.at(-1)) || touches(line, other.points[0]) || touches(line, other.points.at(-1)))) continue
      const gap = (other.net === net ? half + 2 : keep) + other.half
      for (let i = 1; i < other.points.length; i++) if (segmentSegment(other.points[i - 1], other.points[i], a, b) < gap) return false
    }
    return true
  }
  const touches = (line, point) => line.points.slice(1).some((end, i) => segmentSegment(point, point, line.points[i], end) <= NEAR)
  const viaAt = point => board.vias.some(via => same([via.x, via.y], point))

  const straighten = (line) => {
    const mates = lines.filter(other => other !== line && other.net === line.net && other.layer === line.layer)
    // 中间接着别的东西的地方不能动：支线搭在上面、从同网络的焊盘或过孔中心穿过去的，动了就断开。
    const taps = [
      ...mates.flatMap(other => [other.points[0], other.points.at(-1)]),
      ...board.vias.filter(via => via.net === line.net).map(via => [via.x, via.y]),
      ...board.pads.filter(pad => pad.net === line.net && onLayer(pad, line.layer)).map(pad => [pad.x, pad.y]),
    ].filter(tip => !same(tip, line.points[0]) && !same(tip, line.points.at(-1)) && touches(line, tip))
    const held = (i, j) => taps.some(tip => line.points.slice(i, j).some((point, k) => segmentSegment(tip, tip, point, line.points[i + k + 1]) <= NEAR))
    // 头尾搭在别的线中间（T 形）的，进出的方向不能变；同一点上还有别的线的，夹角不能小于 90°。
    const side = (tip, next, pad) => ({
      pad,
      hold: pad === undefined && !viaAt(tip) ? way(tip, next) : undefined,
      others: mates.flatMap(other => [[other.points[0], other.points[1]], [other.points.at(-1), other.points.at(-2)]]).filter(([end]) => same(end, tip)).map(([end, to]) => way(end, to)),
    })
    const head = side(line.points[0], line.points[1], line.ends[0])
    const tail = side(line.points.at(-1), line.points.at(-2), line.ends[1])
    const fits = (at, a, b) => leaves(at.pad, a, b) && (at.hold === undefined || dot(at.hold, way(a, b)) > 0.999) && at.others.every(other => dot(other, way(a, b)) < 0.01)
    const next = () => {
      const last = line.points.length - 1
      for (let i = 0; i < last - 1; i++) {
        for (let j = last; j >= i + 2; j--) {
          if (held(i, j)) continue
          const old = line.points.slice(i, j + 1)
          const span = total(old)
          let best
          for (const shape of shapes(line.points[i], line.points[j])) {
            const now = total(shape)
            if (shape.length > old.length || (shape.length === old.length && now > span - 1) || now > span * 1.05 + 1) continue
            if (shape.slice(1).some((point, k) => length(shape[k], point) < 0.5)) continue
            if (i === 0 ? !fits(head, shape[0], shape[1]) : dot(way(line.points[i - 1], line.points[i]), way(shape[0], shape[1])) < 0.7) continue
            if (j === last ? !fits(tail, shape.at(-1), shape.at(-2)) : dot(way(shape.at(-2), shape.at(-1)), way(line.points[j], line.points[j + 1])) < 0.7) continue
            const cost = shape.length * 60 + now
            if ((best === undefined || cost < best.cost) && shape.slice(1).every((point, k) => free(line, shape[k], point))) best = { shape, cost }
          }
          if (best === undefined) continue
          line.points.splice(i, j - i + 1, ...best.shape)
          return true
        }
      }
      return false
    }
    for (let times = 0; times < 60 && line.points.length > 2 && next(); times++);
  }
  for (let round = 0; round < 3; round++) for (const line of lines) straighten(line)
  merge()

  const written = value => Math.round(value * 1000) / 1000
  return {
    tracks: lines.map(({ track, points }) => ({ ...track, points: points.map((point, i) => { const given = i === 0 ? track.points[0] : i === points.length - 1 ? track.points.at(-1) : undefined; return typeof given === 'string' ? given : point.map(written) }) })),
    before,
    after: count(),
  }
}
