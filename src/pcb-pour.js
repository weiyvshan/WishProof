// 覆铜填充的检查：孤岛和细颈。纯计算，不碰编辑器。
// 画完以后查的是读回的填充（checkPours）；画之前照编辑器的规则在本地铺一遍（predictPours），多半能提前看出来，少画几趟。
// 做法：把一层上同一网络的铜（填充、热焊盘辐条、同网络的走线、焊盘、过孔）画到 1 mil 的格子上，
// 再看连成几块、每块有没有过孔接到另一层、块与块之间是不是只靠一条细铜条连着。
// 格子有 1 mil 的取整误差，细颈的门槛是“约 pourNeck mil”，不是精确值。
import { PCB_RULES, inPolygon, padPolygon, padToSegment, segmentSegment, slotToSegment } from './pcb-check.js'

const round = value => Math.round(value * 10) / 10

/**
 * 把编辑器的单多边形源数组（[x, y, 'L', x, y, ..., 'ARC', 角度, x, y, ...]）展开成点列，圆弧切成小段。
 * 圆弧角为正是逆时针（Y 轴向上的坐标里，V4.1.126 实测）。读不懂的写法返回 undefined。
 */
export function contourPoints(source) {
  if (!Array.isArray(source) || source.length < 2) return undefined
  if (source[0] === 'CIRCLE') {
    const [, cx, cy, r] = source
    if (![cx, cy, r].every(Number.isFinite)) return undefined
    return Array.from({ length: 24 }, (_, k) => [cx + r * Math.cos((k * Math.PI) / 12), cy + r * Math.sin((k * Math.PI) / 12)])
  }
  if (typeof source[0] !== 'number' || typeof source[1] !== 'number') return undefined
  const points = [[source[0], source[1]]]
  let mode = 'L'
  let i = 2
  while (i < source.length) {
    const token = source[i]
    if (typeof token === 'string') {
      if (token !== 'L' && token !== 'ARC' && token !== 'CARC') return undefined
      mode = token
      i += 1
      continue
    }
    if (mode === 'L') {
      if (typeof source[i + 1] !== 'number') return undefined
      points.push([token, source[i + 1]])
      i += 2
      continue
    }
    const [sx, sy] = points[points.length - 1]
    const ex = source[i + 1]
    const ey = source[i + 2]
    if (typeof ex !== 'number' || typeof ey !== 'number') return undefined
    const chord = Math.hypot(ex - sx, ey - sy)
    const theta = (token * Math.PI) / 180
    if (chord > 1e-9 && Math.abs(theta) > 1e-6) {
      const radius = chord / (2 * Math.sin(Math.abs(theta) / 2))
      const offset = radius * Math.cos(theta / 2) * Math.sign(theta)
      const cx = (sx + ex) / 2 - ((ey - sy) / chord) * offset
      const cy = (sy + ey) / 2 + ((ex - sx) / chord) * offset
      const start = Math.atan2(sy - cy, sx - cx)
      const steps = Math.ceil(Math.abs(token) / 15)
      for (let k = 1; k < steps; k++) points.push([cx + radius * Math.cos(start + (theta * k) / steps), cy + radius * Math.sin(start + (theta * k) / steps)])
    }
    points.push([ex, ey])
    i += 3
  }
  return points
}

// ---------- 画格子 ----------

function grid(width, height) {
  const w = Math.ceil(width)
  const h = Math.ceil(height)
  return { w, h, cells: new Uint8Array(w * h) }
}

// 奇偶填充：一块填充的外轮廓和它里面的洞一起画。
function stampPolygon(mask, contours) {
  const edges = []
  for (const contour of contours) {
    for (let i = 0; i < contour.length; i++) {
      const [x1, y1] = contour[i]
      const [x2, y2] = contour[(i + 1) % contour.length]
      if (y1 !== y2) edges.push(y1 < y2 ? [x1, y1, x2, y2] : [x2, y2, x1, y1])
    }
  }
  for (let j = 0; j < mask.h; j++) {
    const y = j + 0.5
    const xs = []
    for (const [x1, y1, x2, y2] of edges) if (y >= y1 && y < y2) xs.push(x1 + ((y - y1) * (x2 - x1)) / (y2 - y1))
    xs.sort((a, b) => a - b)
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const from = Math.max(0, Math.ceil(xs[k] - 0.5))
      const to = Math.min(mask.w - 1, Math.floor(xs[k + 1] - 0.5))
      for (let i = from; i <= to; i++) mask.cells[j * mask.w + i] = 1
    }
  }
}

function stampWhere(mask, box, covers) {
  const i0 = Math.max(0, Math.floor(box[0]))
  const j0 = Math.max(0, Math.floor(box[1]))
  const i1 = Math.min(mask.w - 1, Math.ceil(box[2]))
  const j1 = Math.min(mask.h - 1, Math.ceil(box[3]))
  for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (covers(i + 0.5, j + 0.5)) mask.cells[j * mask.w + i] = 1
}

function stampSegment(mask, x1, y1, x2, y2, half) {
  const dx = x2 - x1
  const dy = y2 - y1
  const length = dx * dx + dy * dy
  stampWhere(mask, [Math.min(x1, x2) - half, Math.min(y1, y2) - half, Math.max(x1, x2) + half, Math.max(y1, y2) + half], (x, y) => {
    const t = length === 0 ? 0 : Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / length))
    return Math.hypot(x - x1 - t * dx, y - y1 - t * dy) <= half
  })
}

function stampPad(mask, pad) {
  const polygon = padPolygon(pad)
  const xs = polygon.map(point => point[0])
  const ys = polygon.map(point => point[1])
  stampWhere(mask, [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], (x, y) => padToSegment(pad, [x, y], [x, y]) <= 0)
}

// 四连通标号。返回 {labels（0 是没有铜）, regions: [{area, box}]}，regions[0] 空着。
function label(mask, cells = mask.cells) {
  const labels = new Int32Array(cells.length)
  const regions = [undefined]
  const queue = new Int32Array(cells.length)
  for (let seed = 0; seed < cells.length; seed++) {
    if (cells[seed] === 0 || labels[seed] !== 0) continue
    const id = regions.length
    const region = { area: 0, box: [Infinity, Infinity, -Infinity, -Infinity] }
    regions.push(region)
    let head = 0
    let tail = 0
    queue[tail++] = seed
    labels[seed] = id
    while (head < tail) {
      const cell = queue[head++]
      const i = cell % mask.w
      const j = (cell - i) / mask.w
      region.area += 1
      if (i < region.box[0]) region.box[0] = i
      if (j < region.box[1]) region.box[1] = j
      if (i > region.box[2]) region.box[2] = i
      if (j > region.box[3]) region.box[3] = j
      if (i > 0 && cells[cell - 1] !== 0 && labels[cell - 1] === 0) { labels[cell - 1] = id; queue[tail++] = cell - 1 }
      if (i < mask.w - 1 && cells[cell + 1] !== 0 && labels[cell + 1] === 0) { labels[cell + 1] = id; queue[tail++] = cell + 1 }
      if (j > 0 && cells[cell - mask.w] !== 0 && labels[cell - mask.w] === 0) { labels[cell - mask.w] = id; queue[tail++] = cell - mask.w }
      if (j < mask.h - 1 && cells[cell + mask.w] !== 0 && labels[cell + mask.w] === 0) { labels[cell + mask.w] = id; queue[tail++] = cell + mask.w }
    }
  }
  return { labels, regions }
}

// 腐蚀一圈（八邻域，板外算没有铜）。
function erode(mask, cells) {
  const out = new Uint8Array(cells.length)
  for (let j = 1; j < mask.h - 1; j++) {
    for (let i = 1; i < mask.w - 1; i++) {
      const c = j * mask.w + i
      if (cells[c] !== 0 && cells[c - 1] !== 0 && cells[c + 1] !== 0 && cells[c - mask.w] !== 0 && cells[c + mask.w] !== 0
        && cells[c - mask.w - 1] !== 0 && cells[c - mask.w + 1] !== 0 && cells[c + mask.w - 1] !== 0 && cells[c + mask.w + 1] !== 0) out[c] = 1
    }
  }
  return out
}

const cellOf = (mask, x, y) => {
  const i = Math.floor(x)
  const j = Math.floor(y)
  return i < 0 || j < 0 || i >= mask.w || j >= mask.h ? -1 : j * mask.w + i
}
const span = box => `(${box[0]}, ${box[1]}) 到 (${box[2] + 1}, ${box[3] + 1})`

/** 一层上和这块覆铜同网络的铜画成格子：填充、辐条、走线、焊盘、过孔。 */
export function pourMask(board, pour, fill) {
  const mask = grid(board.width, board.height)
  for (const piece of fill.pieces) stampPolygon(mask, piece)
  const poured = mask.cells.slice() // 只有覆铜自己的铜皮，不含焊盘、走线
  // 辐条的端点正好落在填充的边上，按圆头画只有尖上一点碰到铜；两头各伸出半个线宽。
  for (const spoke of fill.spokes) {
    const half = spoke.width / 2
    const length = Math.hypot(spoke.x2 - spoke.x1, spoke.y2 - spoke.y1) || 1
    const ux = ((spoke.x2 - spoke.x1) / length) * half
    const uy = ((spoke.y2 - spoke.y1) / length) * half
    stampSegment(mask, spoke.x1 - ux, spoke.y1 - uy, spoke.x2 + ux, spoke.y2 + uy, half)
  }
  for (const track of board.tracks) if (track.net === pour.net && track.layer === pour.layer) stampSegment(mask, track.x1, track.y1, track.x2, track.y2, track.width / 2)
  const pads = board.pads.filter(pad => pad.net === pour.net && (pad.layer === 12 || pad.layer === pour.layer))
  for (const pad of pads) stampPad(mask, pad)
  const vias = board.vias.filter(via => via.net === pour.net)
  for (const via of vias) stampSegment(mask, via.x, via.y, via.x, via.y, via.diameter / 2)
  return { mask, poured, pads, vias }
}

const distanceTo = (x, y, contour) => contour.reduce((best, point, i) => Math.min(best, segmentSegment([x, y], [x, y], point, contour[(i + 1) % contour.length])), Infinity)

const NECK_REACH = 60 // 细颈旁边多远以内的东西算“夹着它的”

/**
 * 细颈夹在两样契约定死的东西中间（板边、开槽、安装孔的避让圈）：这条铜有多宽由它们的位置定，挪器件、改走线都没用，不算问题。
 * 覆铜离板边、开槽约 14 mil，再加细颈的宽度和一点余量。
 */
function betweenFixed(board, x, y, rules) {
  const circles = (board.keepouts ?? []).filter(keepout => keepout.circle).map(({ circle }) => Math.hypot(circle.x - x, circle.y - y) - circle.r)
  const edge = board.region ? distanceTo(x, y, board.region.outer) : Math.min(x, y, board.width - x, board.height - y)
  const cutouts = (board.region?.cutouts ?? []).map(cutout => distanceTo(x, y, cutout.points))
  return [edge, ...cutouts, ...circles].filter(gap => gap <= 18 + rules.pourNeck).length >= 2
}

/**
 * 细颈两侧是什么：这一层上离 (x, y) 最近的别的网络的走线、过孔、焊盘或板边，再找一个在它对面的。
 * 返回 [{what, gap, ref?}]，gap 是 (x, y) 到它铜边的距离，ref 是焊盘所在的器件；最多两个，旁边没有东西时为空。
 */
export function neckSides(board, pour, x, y) {
  const near = []
  const add = (what, gap, tx, ty, ref) => { if (gap <= NECK_REACH) near.push({ what, gap: Math.max(0, round(gap)), dx: tx - x, dy: ty - y, ref }) }
  for (const track of board.tracks) {
    if (track.layer !== pour.layer || track.net === pour.net) continue
    const vx = track.x2 - track.x1
    const vy = track.y2 - track.y1
    const t = Math.max(0, Math.min(1, ((x - track.x1) * vx + (y - track.y1) * vy) / (vx * vx + vy * vy || 1)))
    const tx = track.x1 + vx * t
    const ty = track.y1 + vy * t
    add(`${track.net} 走线 (${round(track.x1)}, ${round(track.y1)}) → (${round(track.x2)}, ${round(track.y2)})`, Math.hypot(tx - x, ty - y) - track.width / 2, tx, ty)
  }
  for (const via of board.vias) {
    if (via.net !== pour.net) add(`${via.net} 过孔 (${round(via.x)}, ${round(via.y)})`, Math.hypot(via.x - x, via.y - y) - via.diameter / 2, via.x, via.y)
  }
  for (const pad of board.pads) {
    if (pad.net === pour.net || (pad.layer !== 12 && pad.layer !== pour.layer)) continue
    add(`焊盘 ${pad.id}${pad.net ? `（${pad.net}）` : ''}`, padToSegment(pad, [x, y], [x, y]), pad.x, pad.y, pad.ref)
  }
  if (board.region) {
    for (const [what, contour] of [['板边', board.region.outer], ...board.region.cutouts.map(cutout => [cutout.id, cutout.points])]) {
      let best
      contour.forEach(([ax, ay], i) => {
        const [bx, by] = contour[(i + 1) % contour.length]
        const [vx, vy] = [bx - ax, by - ay]
        const t = Math.max(0, Math.min(1, ((x - ax) * vx + (y - ay) * vy) / (vx * vx + vy * vy || 1)))
        const [tx, ty] = [ax + vx * t, ay + vy * t]
        const gap = Math.hypot(tx - x, ty - y)
        if (best === undefined || gap < best.gap) best = { gap, tx, ty }
      })
      add(what, best.gap, best.tx, best.ty)
    }
  } else {
    add('左板边', x, 0, y)
    add('右板边', board.width - x, board.width, y)
    add('下板边', y, x, 0)
    add('上板边', board.height - y, x, board.height)
  }
  near.sort((a, b) => a.gap - b.gap)
  const first = near[0]
  if (first === undefined) return []
  const opposite = near.find(other => other !== first && other.dx * first.dx + other.dy * first.dy < 0)
  return [first, opposite].filter(Boolean).map(({ what, gap, ref }) => ({ what, gap, ...(ref ? { ref } : {}) }))
}

/**
 * 查覆铜填充。board 是 toBoard 的结果，board.fills：[{layer, net, pieces: [[轮廓点列, 洞, ...]], spokes: [{x1, y1, x2, y2, width}]}]。
 * 没有 board.fills（读不到填充数据）时什么也不查，返回空。
 * - pour_empty：有覆铜边框但没有填充。
 * - pour_island：一块不小的铜只靠贴片焊盘挂着，没有过孔或通孔焊盘接到另一层的同网络覆铜。
 * - pour_neck：两大块铜之间只靠一条约 pourNeck mil 以下的铜条连着。
 * - pour_edge：异形板上，覆铜离板边或开槽不够远（编辑器重建时会自己让开，这里核对它让对了没有）。
 * - pour_in_keepout：覆铜铺进了禁铺区（board.keepouts：[{box, id, circle?}]）。
 */
export function checkPours(board, { rules = PCB_RULES } = {}) {
  const issues = []
  if (board.fills === undefined || board.width === undefined) return issues
  for (const problem of board.fillProblems ?? []) issues.push({ kind: 'pour_unreadable', message: problem })
  for (const pour of board.pours) {
    const fill = board.fills.find(item => item.layer === pour.layer)
    const name = `第 ${pour.layer} 层的 ${pour.net} 覆铜`
    if (fill === undefined || fill.pieces.length === 0) {
      issues.push({ kind: 'pour_empty', message: `${name}没有填充：没有重建，或者整块都被挡住了` })
      continue
    }
    const { mask, poured, pads, vias } = pourMask(board, pour, fill)

    if (board.region) {
      const points = fill.pieces.flat(2)
      const walls = [['板边', board.region.outer, true], ...board.region.cutouts.map(cutout => [cutout.id, cutout.points, false])]
      for (const [what, contour, within] of walls) {
        // 开槽在板内：铜的轮廓点不该落在里面；板边相反。
        const near = points.map(([x, y]) => (inPolygon(x, y, contour) === within ? distanceTo(x, y, contour) : -1))
        const least = Math.min(...near)
        const [x, y] = points[near.indexOf(least)]
        if (least < rules.edge - 0.5) issues.push({ kind: 'pour_edge', message: `${name}在 (${round(x)}, ${round(y)}) ${least < 0 ? `越过了${what}` : `离${what}只有 ${round(least)} mil，要 ${rules.edge} mil`}` })
      }
    }

    // 禁铺区里不该有这块覆铜的铜皮。格子有 1 mil 的取整误差，矩形往里收 2 mil 再数。
    for (const keepout of board.keepouts ?? []) {
      const [x0, y0, x1, y1] = keepout.box
      let inside = 0
      for (let j = Math.max(0, Math.ceil(y0) + 2); j < Math.min(mask.h, Math.floor(y1) - 2); j++) {
        for (let i = Math.max(0, Math.ceil(x0) + 2); i < Math.min(mask.w, Math.floor(x1) - 2); i++) if (poured[j * mask.w + i] !== 0 && (!keepout.circle || Math.hypot(i + 0.5 - keepout.circle.x, j + 0.5 - keepout.circle.y) < keepout.circle.r - 2)) inside += 1
      }
      if (inside > 0) issues.push({ kind: 'pour_in_keepout', message: `${name}铺进了禁铺区 ${keepout.id} [${keepout.box.map(round).join(', ')}]（约 ${inside} 平方 mil）：编辑器里的禁止区域没有生效` })
    }

    issues.push(...pieceIssues(board, pour, { mask, poured, pads, vias }, rules))
  }
  return issues
}

/** 一块覆铜的孤岛和细颈。mask 是这一层上和它同网络的全部铜，poured 只有覆铜自己的铜皮。 */
function pieceIssues(board, pour, { mask, poured, pads, vias }, rules) {
  const issues = []
  const name = `第 ${pour.layer} 层的 ${pour.net} 覆铜`
  const whole = label(mask)
  const padsIn = new Map()
  const stitched = new Set()
  for (const pad of pads) {
    const id = whole.labels[cellOf(mask, pad.x, pad.y)] ?? 0
    if (id === 0) continue
    padsIn.set(id, [...(padsIn.get(id) ?? []), pad.id])
    if (pad.layer === 12) stitched.add(id)
  }
  for (const via of vias) {
    const id = whole.labels[cellOf(mask, via.x, via.y)] ?? 0
    if (id !== 0) stitched.add(id)
  }
  const twoSided = board.pours.some(other => other.layer !== pour.layer && other.net === pour.net)
  if (twoSided) {
    for (let id = 1; id < whole.regions.length; id++) {
      const region = whole.regions[id]
      if (region.area < rules.pourIsland || stitched.has(id)) continue
      const hung = padsIn.get(id) ?? []
      issues.push({ kind: 'pour_island', message: `${name}有一块（${span(region.box)}，约 ${Math.round(region.area / 100) / 10} 千平方 mil）没有过孔接到另一层的 ${pour.net}，只靠${hung.length > 0 ? `焊盘 ${hung.slice(0, 4).join('、')}` : '走线'}挂着：在这块铜里打一个 ${pour.net} 过孔缝合` })
    }
  }

  let cells = mask.cells
  for (let k = 0; k < Math.floor(rules.pourNeck / 2); k++) cells = erode(mask, cells)
  const cores = label(mask, cells)
  // 大块只算覆铜自己的铜皮：大焊盘靠辐条接进覆铜是正常的热焊盘，不算细颈。
  const own = new Int32Array(cores.regions.length)
  for (let c = 0; c < cells.length; c++) if (cores.labels[c] !== 0 && poured[c] !== 0) own[cores.labels[c]] += 1
  const bodies = new Set()
  for (let id = 1; id < cores.regions.length; id++) if (own[id] >= rules.pourIsland) bodies.add(id)
  if (bodies.size < 2) return issues
  // 从各个大块同时往外长回原来的铜，两块长到碰头的地方就是细颈。
  const owner = new Int32Array(mask.cells.length)
  const queue = new Int32Array(mask.cells.length)
  let head = 0
  let tail = 0
  for (let c = 0; c < owner.length; c++) if (bodies.has(cores.labels[c])) { owner[c] = cores.labels[c]; queue[tail++] = c }
  const met = new Set()
  while (head < tail) {
    const cell = queue[head++]
    const i = cell % mask.w
    const j = (cell - i) / mask.w
    const next = [i > 0 ? cell - 1 : -1, i < mask.w - 1 ? cell + 1 : -1, j > 0 ? cell - mask.w : -1, j < mask.h - 1 ? cell + mask.w : -1]
    for (const other of next) {
      if (other < 0 || mask.cells[other] === 0) continue
      if (owner[other] === 0) { owner[other] = owner[cell]; queue[tail++] = other; continue }
      if (owner[other] === owner[cell]) continue
      const pair = owner[cell] < owner[other] ? `${owner[cell]}|${owner[other]}` : `${owner[other]}|${owner[cell]}`
      if (met.has(pair)) continue
      // 改不了的地方不算，也不记成“这两块已经报过”：它们可能在别处还有一条真要改的细颈。
      if (betweenFixed(board, i + 0.5, j + 0.5, rules)) continue
      const sides = neckSides(board, pour, i + 0.5, j + 0.5)
      // 夹在同一个器件的两个焊盘中间：宽度由封装定死，改不了（排针的脚之间、0805 的两个焊盘之间都是这样）。
      if (sides.length === 2 && sides[0].ref !== undefined && sides[0].ref === sides[1].ref) continue
      met.add(pair)
      const between = sides.length === 2
        ? `夹着它的是 ${sides[0].what} 和 ${sides[1].what}。`
        : sides.length === 1 ? `它旁边是 ${sides[0].what}，另一侧 ${NECK_REACH} mil 内没有别的网络的铜。` : ''
      issues.push({
        kind: 'pour_neck',
        at: [round(i + 0.5), round(j + 0.5)],
        between: sides.map(({ what, gap }) => ({ what, gap })),
        message: `${name}在 (${round(i + 0.5)}, ${round(j + 0.5)}) 附近只靠一条不到约 ${rules.pourNeck} mil 宽的铜条连着两大块。${between}把两侧的走线或器件挪开让它变宽，或者挪近把它堵死，再各自打过孔接到另一层`,
      })
    }
  }
  return issues
}

// ---------- 画之前先在本地铺一遍 ----------

// 编辑器铺出来的铜离别的东西多远（mil）。V4.1.148 在 6 块板上量的：离别的网络的走线、过孔、焊盘都是 13.8～14.1，
// 自己网络的焊盘四周也空这么多、用四根 10 mil 宽的辐条接上（过孔直接连，不空）；离板边 16。
const POUR_GAP = 14
const POUR_EDGE = 16
const SPOKE = 10

function stampAround(mask, pad, gap) {
  const polygon = padPolygon(pad)
  const [xs, ys] = [0, 1].map(k => polygon.map(point => point[k]))
  stampWhere(mask, [Math.min(...xs) - gap, Math.min(...ys) - gap, Math.max(...xs) + gap, Math.max(...ys) + gap], (x, y) => padToSegment(pad, [x, y], [x, y]) <= gap)
}

/** 照编辑器的规则把一块覆铜在本地铺出来，返回的样子和 pourMask 一样。 */
export function predictMask(board, pour) {
  const mask = grid(board.width, board.height)
  const bare = grid(board.width, board.height) // 不铺铜的地方
  const here = pad => pad.layer === 12 || pad.layer === pour.layer
  for (const track of board.tracks) if (track.layer === pour.layer && track.net !== pour.net) stampSegment(bare, track.x1, track.y1, track.x2, track.y2, track.width / 2 + POUR_GAP)
  for (const via of board.vias) if (via.net !== pour.net) stampSegment(bare, via.x, via.y, via.x, via.y, via.diameter / 2 + POUR_GAP)
  for (const pad of board.pads) if (here(pad)) stampAround(bare, pad, POUR_GAP)
  for (const keepout of board.keepouts ?? []) stampWhere(bare, keepout.box, (x, y) => !keepout.circle || Math.hypot(x - keepout.circle.x, y - keepout.circle.y) <= keepout.circle.r)
  for (const slot of board.slots ?? []) {
    const points = slot.points ?? [[slot.x - slot.r, slot.y - slot.r], [slot.x + slot.r, slot.y + slot.r]]
    const [xs, ys] = [0, 1].map(k => points.map(point => point[k]))
    stampWhere(bare, [Math.min(...xs) - POUR_EDGE, Math.min(...ys) - POUR_EDGE, Math.max(...xs) + POUR_EDGE, Math.max(...ys) + POUR_EDGE], (x, y) => slotToSegment(slot, [x, y], [x, y]) <= POUR_EDGE)
  }
  if (board.region) {
    const outside = grid(board.width, board.height)
    stampPolygon(outside, [board.region.outer])
    for (let c = 0; c < bare.cells.length; c++) if (outside.cells[c] === 0) bare.cells[c] = 1
    for (const { points } of board.region.cutouts) stampPolygon(bare, [points])
    for (const contour of [board.region.outer, ...board.region.cutouts.map(cutout => cutout.points)]) contour.forEach(([x, y], i) => { const [bx, by] = contour[(i + 1) % contour.length]; stampSegment(bare, x, y, bx, by, POUR_EDGE) })
  }
  const poured = new Uint8Array(mask.cells.length)
  for (let j = 0; j < mask.h; j++) {
    for (let i = 0; i < mask.w; i++) {
      const edge = board.region ? Infinity : Math.min(i + 0.5, j + 0.5, board.width - i - 0.5, board.height - j - 0.5)
      if (edge >= POUR_EDGE && bare.cells[j * mask.w + i] === 0) poured[j * mask.w + i] = 1
    }
  }
  mask.cells.set(poured)
  const pads = board.pads.filter(pad => pad.net === pour.net && here(pad))
  for (const pad of pads) {
    stampPad(mask, pad)
    // 辐条从焊盘中心往上下左右伸出去，碰到铜皮才算数
    const polygon = padPolygon(pad)
    for (const [ux, uy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const half = Math.max(...polygon.map(([x, y]) => (x - pad.x) * ux + (y - pad.y) * uy))
      // 对面的铜皮可能只有一两 mil 宽，落点在一小段里找
      const reach = [0, 1, 2, 3].map(more => half + POUR_GAP + more).find(at => poured[cellOf(mask, pad.x + ux * at, pad.y + uy * at)] === 1)
      if (reach !== undefined) stampSegment(mask, pad.x, pad.y, pad.x + ux * (reach + 2), pad.y + uy * (reach + 2), SPOKE / 2)
    }
  }
  for (const track of board.tracks) if (track.net === pour.net && track.layer === pour.layer) stampSegment(mask, track.x1, track.y1, track.x2, track.y2, track.width / 2)
  const vias = board.vias.filter(via => via.net === pour.net)
  for (const via of vias) stampSegment(mask, via.x, via.y, via.x, via.y, via.diameter / 2)
  // 什么都没接上的碎铜编辑器会自己去掉
  const pieces = label(mask)
  const joined = new Set([...pads, ...vias].map(({ x, y }) => pieces.labels[cellOf(mask, x, y)]))
  for (let c = 0; c < mask.cells.length; c++) if (mask.cells[c] !== 0 && !joined.has(pieces.labels[c])) { mask.cells[c] = 0; poured[c] = 0 }
  return { mask, poured, pads, vias }
}

/** 画之前估计覆铜会不会有孤岛、细颈。估的，画完还会照真实的铜再查一遍。 */
export function predictPours(board, { rules = PCB_RULES } = {}) {
  if (board.width === undefined) return []
  return board.pours.flatMap(pour => pieceIssues(board, pour, predictMask(board, pour), rules))
}

/** 用户手工画的板查过、认了的细颈不再报：accepted 是当时记下的（见 recheck.js），同一层、位置差几 mil 以内算同一处。 */
export function forgivePours(issues, accepted = []) {
  const spots = [...accepted].flatMap((key) => { const found = /^pour_neck\|第 (\d+) 层.*?在 \(([\d.-]+), ([\d.-]+)\)/u.exec(key); return found ? [found.slice(1).map(Number)] : [] })
  const same = ({ message, at }) => { const layer = Number(/第 (\d+) 层/u.exec(message)?.[1]); return spots.some(([l, x, y]) => l === layer && Math.hypot(x - at[0], y - at[1]) <= 5) }
  return issues.filter(issue => !(issue.kind === 'pour_neck' && same(issue)))
}
