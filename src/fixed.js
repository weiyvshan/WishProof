// 固定位置：契约里写死的安装孔和连接器位置（适配外壳要用）。解析和核对都在这里，纯计算，不碰编辑器。
// 契约里用毫米，原点在板子左下角，X 向右、Y 向上；算出来的一律换成 mil。
//
// 哪条说的是安装孔、哪条是固定位置照 role 认，value 的写法和读法在 place-value.js。
import { SHAPE_FORMAT } from './board-value.js'
import { boardOutline } from './outline.js'
import { readHoleItem, readPlaceItem } from './place-value.js'
import { PCB_RULES, inPolygon, insideGap, rotate, segmentSegment } from './pcb-check.js'
import { regionOf } from './shape.js'
import { LAYER_FACE, LAYER_SIDE, boardSides } from './sides.js'

const MIL_PER_MM = 1 / 0.0254
const mil = mm => mm * MIL_PER_MM
const mm = value => Math.round(value * 0.0254 * 100) / 100
const round = value => Math.round(value * 1000) / 1000

export const FIXED_TOLERANCE = {
  hole: 1,     // 读回的安装孔：位置、孔径差多少算对不上
  along: 5,    // 连接器沿板边方向的中心，约 0.13 mm
  front: 12,   // 连接器端面，约 0.3 mm：外框含丝印，和本体差一点
  edge: 40,    // 没写端面位置时，端面离板边最多缩进多少，约 1 mm
}

export const SIDE_TEXT = { left: '左', right: '右', up: '上', down: '下' }
const VECTOR = { right: [1, 0], up: [0, 1], left: [-1, 0], down: [0, -1] }
/** 固定位置换成坐标（mil）：从右边、上边量的要用板子尺寸。 */
function toPort({ facing, layer, where }, size) {
  if (facing === undefined) return { layer }
  const sideways = facing === 'left' || facing === 'right'
  const pick = (near, far, axis, full) => (where[axis] !== undefined ? mil(where[axis]) : where[near] !== undefined ? mil(where[near]) : where[far] !== undefined ? full - mil(where[far]) : undefined)
  const [x, y] = [pick('left', 'right', 'x', size.width), pick('down', 'up', 'y', size.height)]
  const [along, front] = sideways ? [y, x] : [x, y]
  const limit = sideways ? size.height : size.width
  if (along !== undefined && (along <= 0 || along >= limit)) return { problem: `中心在板子外面（${mm(along)} mm，这条边长 ${mm(limit)} mm）` }
  return { facing, ...(layer !== undefined ? { layer } : {}), ...(along !== undefined ? { along } : {}), ...(front !== undefined ? { front } : {}) }
}

/**
 * 契约里固定的位置。返回 {holes, ports, problems}，长度都是 mil：
 * holes：[{id, constraint, number, x, y, diameter, zone, plated?: {net, pad}}]，zone 是避让圈的半径，number 是画到板上时的焊盘编号；
 *   clearLayer 是契约写明只避让的那一面（1 顶面、2 底面），没写时两面都避让，keep 是另一面仍要让开的半径；
 * ports：[{constraint, text, facing?, layer?, along?, front?}]，layer 是契约指定的面，只指定了面的没有 facing；
 * problems：写了但认不出、或本身就放不下的 [{id, text, reason}]。
 */
export function fixedPlaces(contract, rules = PCB_RULES) {
  const { size, shape } = boardOutline(contract)
  const region = shape && regionOf(shape)
  const holes = []
  const ports = []
  const problems = []
  for (const item of Object.values(contract.items)) {
    if (item.kind !== 'mechanical' || !['hole', 'place'].includes(item.role)) continue
    const text = `${item.text}${item.value !== undefined ? `：${item.value}` : ''}`
    const fail = reason => problems.push({ id: item.id, text, reason })
    if (item.role === 'hole') {
      const read = readHoleItem(item)
      if (read.problem !== undefined) { fail(read.problem); continue }
      if (size === undefined) { fail('写了坐标，但契约里没有板子尺寸，没法核对'); continue }
      const radius = mil(read.diameter) / 2
      const copper = read.plated ? mil(read.plated.pad) / 2 : radius // 铜的外缘；不镀铜的就是孔边
      const zone = read.plated ? copper + rules.clearance : Math.max(read.clear !== undefined ? mil(read.clear) / 2 : 0, radius + rules.slot)
      for (const [index, [px, py]] of read.points.entries()) {
        const [x, y] = [mil(px), mil(py)]
        const id = `安装孔 ${item.id} 第 ${index + 1} 个`
        const keep = copper + rules.edge
        if (region ? insideGap(region.outer, [x, y], [x, y]) < keep : x < keep || y < keep || x > size.width - keep || y > size.height - keep) fail(`第 ${index + 1} 个孔 (${px}, ${py})${read.plated ? '的焊盘' : ''}离板边不到 ${mm(rules.edge)} mm 或在板子外面（板子 ${mm(size.width)} × ${mm(size.height)} mm）`)
        for (const cutout of region?.cutouts ?? []) {
          const gap = Math.min(...cutout.points.map((point, i) => segmentSegment([x, y], [x, y], point, cutout.points[(i + 1) % cutout.points.length])))
          if (inPolygon(x, y, cutout.points) || gap < keep) fail(`第 ${index + 1} 个孔 (${px}, ${py}) 离${cutout.id}太近`)
        }
        const near = holes.find(hole => Math.hypot(hole.x - x, hole.y - y) < hole.copper + copper + rules.edge)
        if (near) fail(`第 ${index + 1} 个孔 (${px}, ${py}) 和${near.id}挨得太近`)
        holes.push({ id, constraint: item.id, number: `WPH${holes.length + 1}`, x: round(x), y: round(y), diameter: round(radius * 2), zone: round(zone), ...(read.face !== undefined ? { clearLayer: read.face, keep: round(read.plated ? zone : radius + rules.slot) } : {}), copper, ...(read.plated ? { plated: { net: read.plated.net, pad: round(copper * 2) } } : {}) })
      }
      continue
    }
    const read = readPlaceItem(item)
    if (read.problem !== undefined) { fail(read.problem); continue }
    if (read.facing !== undefined && size === undefined) { fail('契约里没有板子尺寸，没法换算'); continue }
    const port = toPort(read, size)
    if (port.problem !== undefined) fail(port.problem)
    else ports.push({ constraint: item.id, text, ...port })
  }
  return { holes: holes.map(({ copper: _copper, ...hole }) => hole), ports, problems }
}

/**
 * 镀铜的安装孔当成焊盘：两面都有铜，挂在契约写的网络上，编号“WPH1.1”，走线可以接到它。
 * nets 是板上的网络（名字 → {kind, schematic?}）；契约里写的是原理图的名字，或只写“接地”。
 * 返回 {pads, problems}。
 */
export function holePads(holes, nets) {
  const pads = []
  const problems = []
  for (const hole of holes) {
    if (!hole.plated) continue
    const wanted = hole.plated.net
    const names = Object.keys(nets)
    const found = wanted === '地'
      ? names.filter(name => nets[name].kind === 'ground')
      : names.filter(name => [name, nets[name].schematic].some(value => value?.toLowerCase() === wanted.toLowerCase()))
    if (found.length !== 1) {
      const why = found.length === 0 ? `原理图里没有${wanted === '地' ? '地网络' : `网络 ${wanted}`}` : `有几个地网络（${found.map(name => nets[name].schematic ?? name).join('、')}），不知道接哪个`
      if (!problems.some(problem => problem.startsWith(`契约 ${hole.constraint} `))) problems.push(`契约 ${hole.constraint} 的安装孔要接${wanted === '地' ? '地' : ` ${wanted}`}：${why}`)
      continue
    }
    pads.push({ id: `${hole.number}.1`, ref: hole.number, number: '1', net: found[0], layer: 12, x: hole.x, y: hole.y, rot: 0, shape: 'ELLIPSE', w: hole.plated.pad, h: hole.plated.pad, hole: true, mount: true })
  }
  return { pads, problems }
}

/** 程序做不到、认不出的结构要求（板框和固定位置）。没有时返回 undefined，有时返回 {unsupported, reason}。 */
export function mechanicalBlock(contract) {
  const outline = boardOutline(contract).unsupported
  const fixed = fixedPlaces(contract).problems
  const sides = boardSides(contract, boardOutline(contract).size).problems
  if (outline.length + fixed.length + sides.length === 0) return undefined
  const list = items => items.map(item => `${item.id}（${item.text}）${item.reason}`).join('；')
  return {
    unsupported: [...outline, ...fixed, ...sides],
    reason: [
      outline.length > 0 ? `契约里的板框没法照着画：${list(outline)}${outline.some(entry => entry.reason.includes(SHAPE_FORMAT)) ? '' : `。${SHAPE_FORMAT}`}` : '',
      fixed.length > 0 ? `契约里的固定位置没法照着做：${list(fixed)}` : '',
      sides.length > 0 ? `契约里的正反面要求没法照着做：${list(sides)}` : '',
    ].filter(Boolean).join('。'),
  }
}

/**
 * 不镀铜的安装孔周围的禁铺区：就是避让圈，贯穿所有铜层。画成圆的：正方形的角会顶到板子的圆角，中间剩一条细铜。
 * box 是它的外接矩形，裁到板框以内。
 */
export function holeKeepouts(holes, { width, height }) {
  return holes.filter(hole => !hole.plated).map(({ id, x, y, zone }) => ({ id, reason: '安装孔', circle: { x, y, r: zone }, box: [Math.max(0, x - zone), Math.max(0, y - zone), Math.min(width, x + zone), Math.min(height, y + zone)].map(round) }))
}

/** 封装上哪一侧伸出焊盘最多：卧式连接器的开口多半在这一侧。只用来提醒，不作判断。 */
function overhangs(part) {
  const xs = part.pads.map(pad => pad.x)
  const ys = part.pads.map(pad => pad.y)
  return { left: Math.min(...xs) - part.bbox[0], right: part.bbox[2] - Math.max(...xs), down: Math.min(...ys) - part.bbox[1], up: part.bbox[3] - Math.max(...ys) }
}
const OPPOSITE = { left: 'right', right: 'left', up: 'down', down: 'up' }

/**
 * 核对计划里 board.fixed 写得对不对：[{constraint, ref, opening, because}]，每个固定的连接器一条。
 * 返回 {assigned: [{...port, ref, opening}], problems, notes}。
 */
export function assignPorts(plan, ports, parts) {
  const given = plan?.board?.fixed ?? []
  const problems = []
  const notes = []
  const assigned = []
  if (!Array.isArray(given)) return { assigned, notes, problems: ['board.fixed 要写成数组：[{"constraint", "ref", "opening", "because"}]'] }
  for (const [index, entry] of given.entries()) {
    const where = `board.fixed[${index}]`
    const port = ports.find(item => item.constraint === entry?.constraint)
    if (port === undefined) { problems.push(`${where} 的 constraint ${JSON.stringify(entry?.constraint)} 不是契约里固定连接器位置的约束${ports.length > 0 ? `（有 ${ports.map(item => item.constraint).join('、')}）` : ''}`); continue }
    const part = parts[entry.ref]
    if (part === undefined) { problems.push(`${where} 的 ref ${JSON.stringify(entry.ref)} 不在原理图里`); continue }
    if (assigned.some(item => item.constraint === port.constraint)) { problems.push(`${where}：${port.constraint} 写了两次`); continue }
    if (assigned.some(item => item.ref === entry.ref)) { problems.push(`${where}：${entry.ref} 已经对应别的约束`); continue }
    if (port.facing !== undefined && VECTOR[entry.opening] === undefined) { problems.push(`${where} 的 opening 要写 left、right、up、down：封装放在顶面、旋转 0 时开口（或操作面）朝哪边`); continue }
    if (typeof entry.because !== 'string' || entry.because.trim() === '') { problems.push(`${where} 没写 because：${port.facing === undefined ? '为什么是这个器件' : '开口方向是从哪看出来的（手册的封装图、焊盘在哪一侧）'}`); continue }
    if (port.facing !== undefined && part.pads.length > 0) {
      const out = overhangs(part)
      if (out[OPPOSITE[entry.opening]] - out[entry.opening] >= 40) notes.push(`${entry.ref} 的开口方向按你写的算，但封装的本体伸向另一侧，可能写反了：看截图确认`)
    }
    assigned.push({ ...port, ref: entry.ref, opening: entry.opening })
  }
  for (const port of ports) if (!given.some(entry => entry?.constraint === port.constraint)) problems.push(`契约 ${port.constraint}（${port.text}）固定了连接器的位置：在 board.fixed 里写明是哪个器件，{"constraint": "${port.constraint}", "ref": "位号", "opening": "旋转 0 时开口朝哪边", "because": "依据"}`)
  return { assigned, problems, notes }
}

// 放在底面的先上下镜像，再旋转。
const turned = (side, rotation, layer = 1) => {
  const [vx, vy] = VECTOR[side]
  const [x, y] = rotate(vx, layer === 2 ? 0 - vy : vy, rotation)
  return Object.keys(VECTOR).find(key => Math.abs(VECTOR[key][0] - x) < 1e-6 && Math.abs(VECTOR[key][1] - y) < 1e-6)
}

/** 连接器正对着的板边在哪：异形板取中心线和板边的交点里离端面最近的一个（连接器可能装在缺口里）。 */
function edgeAt(board, facing, middle, face) {
  const plain = { left: 0, down: 0, right: board.width, up: board.height }[facing]
  if (!board.region) return plain
  const [axis, along] = facing === 'left' || facing === 'right' ? [0, 1] : [1, 0]
  const hits = []
  board.region.outer.forEach((a, i, all) => {
    const b = all[(i + 1) % all.length]
    if ((a[along] > middle) !== (b[along] > middle)) hits.push(a[axis] + ((middle - a[along]) / (b[along] - a[along])) * (b[axis] - a[axis]))
  })
  return hits.reduce((best, value) => (Math.abs(value - face) < Math.abs(best - face) ? value : best), hits[0] ?? plain)
}

/** 核对板上的器件和位号有没有占到安装孔、连接器在不在契约写的位置。board 是计划算出来的，或从编辑器读回的。 */
export function checkFixed(board, { holes, assigned }) {
  const issues = []
  const add = (kind, message) => issues.push({ kind, message })
  const gap = (hole, [x0, y0, x1, y1]) => Math.hypot(Math.max(x0 - hole.x, 0, hole.x - x1), Math.max(y0 - hole.y, 0, hole.y - y1))
  for (const hole of holes) {
    const where = `${hole.id}（圆心 (${round(hole.x)}, ${round(hole.y)})、避让半径 ${round(hole.zone)} mil）`
    for (const comp of board.comps) {
      const distance = gap(hole, comp.box)
      const zone = hole.clearLayer === undefined || hole.clearLayer === (comp.layer ?? 1) ? hole.zone : hole.keep
      if (distance < zone - 0.15) add('hole_body', `${comp.ref} 的外框进了${where}，还差 ${round(zone - distance)} mil：挪开器件，孔的位置是契约定的，不能动`)
    }
    for (const label of board.labels ?? []) {
      if (label.visible !== false && gap(hole, label.box) < hole.diameter / 2) add('label_on_hole', `${label.ref} 的位号丝印压到${where}的孔，字会缺`)
    }
    for (const text of board.texts ?? []) if (gap(hole, text.box) < hole.diameter / 2) add('text_on_hole', `丝印文字“${text.text}”压到${where}的孔，字会缺`)
  }
  for (const port of assigned) {
    const comp = board.comps.find(item => item.ref === port.ref)
    if (comp === undefined) continue
    const layer = comp.layer ?? 1
    if (port.layer !== undefined && port.layer !== layer) {
      add('port_side', `${port.ref} 放在${LAYER_FACE[layer]}，契约 ${port.constraint} 要放${LAYER_FACE[port.layer]}：side 要写 ${LAYER_SIDE[port.layer]}`)
      continue
    }
    if (port.facing === undefined) continue
    const name = `${port.ref}（契约 ${port.constraint}：朝${SIDE_TEXT[port.facing]}）`
    const facing = turned(port.opening, comp.rotation, layer)
    if (facing !== port.facing) {
      const need = [0, 90, 180, 270].find(rotation => turned(port.opening, rotation, layer) === port.facing)
      add('port_facing', `${name} 转 ${comp.rotation}° 后开口朝${SIDE_TEXT[facing] ?? '斜向'}：rotation 要写 ${need}`)
      continue
    }
    const [x0, y0, x1, y1] = comp.box
    const sideways = port.facing === 'left' || port.facing === 'right'
    if (port.along !== undefined) {
      const center = sideways ? (y0 + y1) / 2 : (x0 + x1) / 2
      const off = port.along - center
      if (Math.abs(off) > FIXED_TOLERANCE.along) add('port_position', `${name} 的中心 ${sideways ? 'y' : 'x'} 是 ${round(center)} mil，契约要 ${round(port.along)} mil（${mm(port.along)} mm）：${sideways ? 'y' : 'x'} 加 ${round(off)}`)
    }
    const face = { left: x0, right: x1, down: y0, up: y1 }[port.facing]
    const outward = port.facing === 'left' || port.facing === 'down' ? -1 : 1
    if (port.front !== undefined) {
      const off = port.front - face
      if (Math.abs(off) > FIXED_TOLERANCE.front) add('port_position', `${name} 的端面在 ${sideways ? 'x' : 'y'} ${round(face)} mil，契约要 ${round(port.front)} mil（${mm(port.front)} mm）：${sideways ? 'x' : 'y'} 加 ${round(off)}`)
    } else {
      const middle = sideways ? (y0 + y1) / 2 : (x0 + x1) / 2
      const edge = edgeAt(board, port.facing, middle, face)
      const inside = (edge - face) * outward
      if (inside > FIXED_TOLERANCE.edge) add('port_position', `${name} 的端面缩在板边里面 ${round(inside)} mil，超过 ${FIXED_TOLERANCE.edge} mil：往${SIDE_TEXT[port.facing]}挪到板边`)
    }
  }
  return issues
}

/** 读回的安装孔和契约对数。actual：[{number, x, y, diameter?, plated, net?, pad?}]，读不到时是 undefined；pads 是 holePads 算出的镀铜孔应有的焊盘。 */
export function compareHoles(expected, actual, pads = []) {
  if (actual === undefined) return expected.length > 0 ? [{ kind: 'hole_missing', message: '读不到板上的安装孔，没法和契约核对' }] : []
  const issues = []
  const left = [...actual]
  for (const hole of expected) {
    const index = left.findIndex(item => Math.hypot(item.x - hole.x, item.y - hole.y) <= FIXED_TOLERANCE.hole)
    const where = `${hole.id}（(${mm(hole.x)}, ${mm(hole.y)}) mm、孔径 ${mm(hole.diameter)} mm）`
    if (index === -1) { issues.push({ kind: 'hole_missing', message: `${where}在板上没有` }); continue }
    const [found] = left.splice(index, 1)
    if (found.diameter === undefined || Math.abs(found.diameter - hole.diameter) > FIXED_TOLERANCE.hole) issues.push({ kind: 'hole_size', message: `${where}板上的孔径是 ${found.diameter === undefined ? '读不出来的形状' : `${mm(found.diameter)} mm`}` })
    if (hole.plated) {
      const want = pads.find(pad => pad.ref === hole.number)
      if (found.plated !== true) issues.push({ kind: 'hole_plated', message: `${where}板上没有镀铜，应为接 ${want?.net ?? hole.plated.net} 的金属化孔` })
      else if (want && found.net !== want.net) issues.push({ kind: 'hole_net', message: `${where}板上接的是 ${found.net || '（没有网络）'}，应接 ${want.net}` })
      if (found.pad === undefined || Math.abs(found.pad - hole.plated.pad) > FIXED_TOLERANCE.hole) issues.push({ kind: 'hole_size', message: `${where}板上的焊盘是 ${found.pad === undefined ? '读不出来的形状' : `${mm(found.pad)} mm`}，应为 ${mm(hole.plated.pad)} mm` })
    } else if (found.plated !== false) issues.push({ kind: 'hole_plated', message: `${where}板上是金属化孔，应为不镀铜的孔` })
  }
  for (const hole of left) issues.push({ kind: 'hole_extra', message: `板上 (${mm(hole.x)}, ${mm(hole.y)}) mm 多了一个契约里没有的孔` })
  return issues
}
