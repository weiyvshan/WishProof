// 制造文件的解析和核对：Gerber、钻孔、BOM、贴片坐标。纯计算，不碰编辑器。
// 长度一律换成毫米再比：Gerber 和钻孔文件的单位、小数位数写在各自的文件头里，不能假定。
import { inflateRawSync } from 'node:zlib'
import { notRectangle } from './outline.js'
import { sweep } from './shape.js'
import { insideGap, segmentSegment, PCB_RULES, silkFloorMm } from './pcb-check.js'

export const MM_PER_MIL = 0.0254
const TOL = 0.002 // 毫米。导出的数值有 0.00001 的取整，留一点容差
const round = value => Math.round(value * 1000) / 1000

// ---------- ZIP ----------

/**
 * 解开 ZIP（只认不压缩和 deflate，够读编辑器导出的文件）。返回 [{name, data, crc}]，crc 是包里记的校验和，这里不核对。
 * 目录条目默认跳过，directories 为 true 时一并返回。
 * 不是 ZIP 或读不懂时抛 Error。
 */
export function unzip(buffer, { directories = false } = {}) {
  let end = -1
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { end = i; break }
  }
  if (end < 0) throw new Error('不是 ZIP 文件（找不到目录结尾）')
  const count = buffer.readUInt16LE(end + 10)
  let at = buffer.readUInt32LE(end + 16)
  const files = []
  for (let n = 0; n < count; n++) {
    if (buffer.readUInt32LE(at) !== 0x02014b50) throw new Error('ZIP 目录损坏')
    const method = buffer.readUInt16LE(at + 10)
    const crc = buffer.readUInt32LE(at + 16)
    const packed = buffer.readUInt32LE(at + 20)
    const size = buffer.readUInt32LE(at + 24)
    const nameLength = buffer.readUInt16LE(at + 28)
    const extraLength = buffer.readUInt16LE(at + 30)
    const commentLength = buffer.readUInt16LE(at + 32)
    const local = buffer.readUInt32LE(at + 42)
    const name = buffer.subarray(at + 46, at + 46 + nameLength).toString('utf8')
    at += 46 + nameLength + extraLength + commentLength
    if (name.endsWith('/') && !directories) continue
    if (buffer.readUInt32LE(local) !== 0x04034b50) throw new Error(`ZIP 里 ${name} 的文件头损坏`)
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28)
    const raw = buffer.subarray(start, start + packed)
    let data
    if (method === 0) data = Buffer.from(raw)
    else if (method === 8) data = inflateRawSync(raw)
    else throw new Error(`ZIP 里 ${name} 用了不认识的压缩方式 ${method}`)
    if (data.length !== size) throw new Error(`ZIP 里 ${name} 解出来的长度不对`)
    files.push({ name, data, crc })
  }
  return files
}

/** 文本文件的字节换成字符串：认 UTF-16 和 UTF-8 的 BOM，其余按 UTF-8。 */
export function decodeText(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.subarray(2).toString('utf16le')
  if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) return buffer.subarray(3).toString('utf8')
  return buffer.toString('utf8')
}

// ---------- Gerber ----------

// 光圈的外接尺寸 [宽, 高]（文件里的单位）；读不懂的宏返回 undefined。
function apertureSize(shape, params) {
  if (shape === 'C' || shape === 'P') return [params[0], params[0]]
  if (shape === 'R' || shape === 'O') return [params[0], params[1]]
  if (shape === 'RoundRect' && params.length >= 5) {
    // 嘉立创导出的圆角矩形宏：圆角半径，后面是各个角的圆心坐标
    const xs = []
    const ys = []
    for (let i = 1; i + 1 < params.length; i += 2) { xs.push(Math.abs(params[i])); ys.push(Math.abs(params[i + 1])) }
    return [2 * (Math.max(...xs) + params[0]), 2 * (Math.max(...ys) + params[0])]
  }
  return undefined
}

/** 只有一个实心多边形（图元 4）的宏：名字 → 顶点（毫米）。带变量、旋转或别的图元的不算。 */
function polygonMacros(text, toMm) {
  const out = {}
  for (const [, name, body] of text.matchAll(/%AM([^*]+)\*([^%]*)%/gu)) {
    const parts = body.split('*').map(part => part.trim()).filter(Boolean)
    const values = parts[0]?.split(',').map(Number) ?? []
    if (parts.length !== 1 || values[0] !== 4 || values[1] !== 1 || values.some(value => !Number.isFinite(value)) || values.at(-1) !== 0 || values.length !== 6 + 2 * values[2]) continue
    out[name] = Array.from({ length: values[2] }, (_, i) => [values[3 + 2 * i] * toMm, values[4 + 2 * i] * toMm])
  }
  return out
}

function oddities(text, apertures) {
  const known = ['C', 'R', 'O', 'RoundRect']
  const strange = [...new Set(Object.values(apertures).filter(item => !known.includes(item.shape) && item.polygon === undefined).map(item => item.shape))]
  return [...(/%LPC\*%/u.test(text) ? ['反色图形'] : []), ...(/%SR(?!X1Y1)|%L[MRS]/u.test(text) ? ['重复或变换'] : []), ...strange.map(shape => `光圈 ${shape}`)]
}

// 圆弧上的点（毫米，不含起点、含终点）；起点终点重合是整圆。
function arcPath([sx, sy], [ex, ey], [cx, cy], direction) {
  const start = Math.atan2(sy - cy, sx - cx)
  let theta = (Math.atan2(ey - cy, ex - cx) - start) * direction
  while (theta <= 1e-9) theta += 2 * Math.PI
  return [...sweep(cx, cy, Math.hypot(sx - cx, sy - cy), start, theta * direction, 0.004).slice(0, -1), [ex, ey]]
}

/**
 * 读一层 Gerber（RS-274X）。只取核对要用的东西，长度都换成毫米：
 * {unit, apertures: {编号: {shape, size?}}, strokes: [{x1, y1, x2, y2, aperture, arc?}]（不含区域填充的边；圆弧带 arc，是弧上的点，含终点）,
 *  flashes: [{x, y, aperture}], regions: 区域填充的块数, box: 所有坐标的范围 [minX, minY, maxX, maxY] 或 undefined}。
 * 画图用的另有：apertures 里的 params（毫米）和 polygon（多边形光圈的顶点），contours（区域填充的轮廓，点列），
 * odd（画图时会画错的写法：反色、重复、认不出的光圈）。
 * 圆弧只认 G75（多象限，I、J 是圆心相对起点的偏移），没写 G75 的按弦算。没有写单位或坐标格式时抛 Error。
 */
export function parseGerber(text) {
  const unitMatch = /%MO(MM|IN)\*%/u.exec(text)
  const formatMatch = /%FS[LT][AI]X(\d)(\d)Y(\d)(\d)\*%/u.exec(text)
  if (!unitMatch || !formatMatch) throw new Error('文件头里没有单位（%MO）或坐标格式（%FS）')
  const toMm = unitMatch[1] === 'MM' ? 1 : 25.4
  const digits = 10 ** Number(formatMatch[2])
  const scaled = text => (Number(text) / digits) * toMm
  const polygons = polygonMacros(text, toMm)
  const apertures = {}
  for (const match of text.matchAll(/%ADD(\d+)([A-Za-z_][\w.]*)(?:,((?:-?[\d.]+X?)*))?\*%/gu)) {
    const params = (match[3] ?? '') === '' ? [] : match[3].split('X').map(Number)
    const size = apertureSize(match[2], params)
    apertures[match[1]] = { shape: match[2], ...(size ? { size: size.map(value => value * toMm) } : {}), params: params.map(value => value * toMm), ...(polygons[match[2]] ? { polygon: polygons[match[2]] } : {}) }
  }
  const strokes = []
  const flashes = []
  const box = [Infinity, Infinity, -Infinity, -Infinity]
  const see = (x, y) => {
    if (x < box[0]) box[0] = x
    if (y < box[1]) box[1] = y
    if (x > box[2]) box[2] = x
    if (y > box[3]) box[3] = y
  }
  let x = 0
  let y = 0
  let aperture
  let region = false
  let regions = 0
  const fills = [] // 每块填充区域的外接矩形
  const contours = []
  let arc // G02（顺时针 -1）、G03（逆时针 1）之后一直是圆弧，直到 G01
  const multi = /G75\*/u.test(text)
  // 去掉参数块（%...%），剩下的按 * 切成一条条命令
  for (const raw of text.replace(/%[^%]*%/gu, '').split('*')) {
    const command = raw.trim()
    if (command === '' || command.startsWith('G04')) continue
    if (command === 'G36') { region = true; regions += 1; fills.push([Infinity, Infinity, -Infinity, -Infinity]); continue }
    if (command === 'G37') { region = false; if (contours.length > 0) contours.at(-1).done = true; continue }
    const select = /^(?:G54)?D(\d+)$/u.exec(command)
    if (select && Number(select[1]) >= 10) { aperture = select[1]; continue }
    const mode = /^G0?([123])(?!\d)/u.exec(command)
    if (mode) arc = { 1: undefined, 2: -1, 3: 1 }[mode[1]]
    const op = /^(?:G0?[0123])?(?:X(-?\d+))?(?:Y(-?\d+))?(?:I(-?\d+))?(?:J(-?\d+))?D0?([123])$/u.exec(command)
    if (!op) continue
    const nx = op[1] === undefined ? x : scaled(op[1])
    const ny = op[2] === undefined ? y : scaled(op[2])
    if (op[5] === '1') {
      see(x, y)
      see(nx, ny)
      const curve = arc === undefined ? undefined : multi ? arcPath([x, y], [nx, ny], [x + scaled(op[3] ?? '0'), y + scaled(op[4] ?? '0')], arc) : [[nx, ny]]
      for (const point of curve ?? []) see(...point)
      if (region) {
        const fill = fills.at(-1)
        for (const [px, py] of [[x, y], [nx, ny], ...(curve ?? [])]) { fill[0] = Math.min(fill[0], px); fill[1] = Math.min(fill[1], py); fill[2] = Math.max(fill[2], px); fill[3] = Math.max(fill[3], py) }
      }
      if (region) {
        if (contours.at(-1) === undefined || contours.at(-1).done) contours.push(Object.assign([[x, y]], { done: false }))
        contours.at(-1).push(...(curve ?? [[nx, ny]]))
      }
      if (!region) strokes.push({ x1: x, y1: y, x2: nx, y2: ny, aperture, ...(curve ? { arc: curve } : {}) })
    } else if (op[5] === '2') {
      if (contours.length > 0) contours.at(-1).done = true
    } else if (op[5] === '3') {
      see(nx, ny)
      flashes.push({ x: nx, y: ny, aperture })
    }
    x = nx
    y = ny
  }
  return { unit: unitMatch[1] === 'MM' ? 'mm' : 'inch', apertures, strokes, flashes, regions, fills, contours: contours.map(points => [...points]), odd: oddities(text, apertures), ...(box[0] <= box[2] ? { box } : {}) }
}

/**
 * 读钻孔文件（Excellon）。返回 {plated, unit, holes: [{x, y, diameter, x2?, y2?}]}，长度是毫米；槽孔带 x2、y2。
 * 坐标没有小数点（要靠文件头的位数猜）时抛 Error，不猜。
 */
export function parseDrill(text) {
  const lines = text.split(/\r?\n/u).map(line => line.trim())
  const unit = lines.some(line => /^INCH/u.test(line)) ? 'inch' : lines.some(line => /^METRIC/u.test(line)) ? 'mm' : undefined
  if (unit === undefined) throw new Error('文件头里没有单位（METRIC 或 INCH）')
  const toMm = unit === 'mm' ? 1 : 25.4
  const typeLine = lines.find(line => /^;\s*TYPE\s*=/iu.test(line))
  const plated = typeLine === undefined ? undefined : !/NON/iu.test(typeLine)
  const tools = {}
  const holes = []
  let tool
  const point = (sx, sy) => {
    if (!sx.includes('.') || !sy.includes('.')) throw new Error('钻孔坐标没有小数点，位数要靠猜，程序不读')
    return [Number(sx) * toMm, Number(sy) * toMm]
  }
  for (const line of lines) {
    const define = /^T(\d+)C([\d.]+)/u.exec(line)
    if (define) { tools[Number(define[1])] = Number(define[2]) * toMm; continue }
    const select = /^T(\d+)$/u.exec(line)
    if (select) { tool = Number(select[1]); continue }
    const hit = /^X(-?[\d.]+)Y(-?[\d.]+)(?:G85X(-?[\d.]+)Y(-?[\d.]+))?$/u.exec(line)
    if (!hit) continue
    if (tools[tool] === undefined) throw new Error('钻孔坐标前面没有选刀')
    const [hx, hy] = point(hit[1], hit[2])
    const hole = { x: hx, y: hy, diameter: tools[tool] }
    if (hit[3] !== undefined) [hole.x2, hole.y2] = point(hit[3], hit[4])
    holes.push(hole)
  }
  return { plated, unit, holes }
}

const LAYERS = { GTL: '顶层铜', GBL: '底层铜', G1: '内层 1 铜', G2: '内层 2 铜', GTO: '顶层丝印', GBO: '底层丝印', GTS: '顶层阻焊', GBS: '底层阻焊', GTP: '顶层锡膏', GBP: '底层锡膏', GKO: '板框' }
const REQUIRED = ['GTL', 'GBL', 'GTO', 'GTS', 'GBS', 'GKO']
const INNER = ['G1', 'G2'] // 四层板的两个内层；嘉立创EDA 导出的文件扩展名
const extension = name => (/\.([A-Za-z0-9]+)$/u.exec(name)?.[1] ?? '').toUpperCase()

/**
 * 读整包 Gerber。files 是 unzip 的结果。返回 {layers: {GTL: 解析结果, ...}, drills: [{name, ...parseDrill}], problems}。
 * 某个文件读不懂时记进 problems，不抛。
 */
export function readGerberPackage(files) {
  const layers = {}
  const drills = []
  const problems = []
  for (const file of files) {
    const kind = extension(file.name)
    try {
      if (LAYERS[kind] !== undefined) layers[kind] = { name: file.name, ...parseGerber(decodeText(file.data)) }
      else if (kind === 'DRL') drills.push({ name: file.name, ...parseDrill(decodeText(file.data)) })
    } catch (error) {
      problems.push({ kind: 'unreadable', layer: kind, message: `${file.name} 读不懂：${error.message}` })
    }
  }
  return { layers, drills, problems }
}

// 一层里画线用到的最细圆光圈：{width, count, at}；没有画线时返回 undefined。
/** 焊盘中心有没有落在这一层的开窗里（闪绘的图形或填充区域，按外接矩形算）。 */
function opened(layer, { x, y }) {
  const near = 0.05
  return layer.flashes.some((flash) => {
    const [w, h] = layer.apertures[flash.aperture]?.size ?? [0.2, 0.2]
    return Math.abs(flash.x - x) <= w / 2 + near && Math.abs(flash.y - y) <= (h ?? w) / 2 + near
  }) || layer.fills.some(([x0, y0, x1, y1]) => x >= x0 - near && x <= x1 + near && y >= y0 - near && y <= y1 + near)
}

function thinnest(layer) {
  let found
  for (const stroke of layer.strokes) {
    const aperture = layer.apertures[stroke.aperture]
    if (aperture?.shape !== 'C' || aperture.size === undefined) continue
    const width = aperture.size[0]
    if (found === undefined || width < found.width - 1e-9) found = { width, count: 1, at: [round(stroke.x1), round(stroke.y1)] }
    else if (Math.abs(width - found.width) <= 1e-9) found.count += 1
  }
  return found
}

// 板框的线段有没有首尾相接成闭合的圈：每个端点都要有另一条线接上。
function openEnds(layer) {
  const ends = new Map()
  const key = (x, y) => `${Math.round(x * 500)}|${Math.round(y * 500)}` // 0.002 mm 一格
  for (const stroke of layer.strokes) {
    if (Math.hypot(stroke.x2 - stroke.x1, stroke.y2 - stroke.y1) < 1e-6) continue
    for (const [x, y] of [[stroke.x1, stroke.y1], [stroke.x2, stroke.y2]]) {
      const entry = ends.get(key(x, y)) ?? { x, y, count: 0 }
      entry.count += 1
      ends.set(key(x, y), entry)
    }
  }
  return [...ends.values()].filter(entry => entry.count % 2 === 1)
}

// 板框层最外面那一圈的线段。封装的定位孔、槽孔也画在这一层，它们在板内，不算板框。
function outerContour(layer) {
  const [minX, minY, maxX, maxY] = layer.box
  const key = (x, y) => `${Math.round(x * 500)}|${Math.round(y * 500)}`
  const at = new Map()
  for (const stroke of layer.strokes) for (const id of [key(stroke.x1, stroke.y1), key(stroke.x2, stroke.y2)]) at.set(id, [...(at.get(id) ?? []), stroke])
  const onEdge = (x, y) => Math.min(Math.abs(x - minX), Math.abs(x - maxX), Math.abs(y - minY), Math.abs(y - maxY)) <= TOL
  const outer = new Set(layer.strokes.filter(stroke => onEdge(stroke.x1, stroke.y1) || onEdge(stroke.x2, stroke.y2)))
  // 往外接矩形上的线段两头接着找，Set 边加边遍历。
  for (const stroke of outer) for (const id of [key(stroke.x1, stroke.y1), key(stroke.x2, stroke.y2)]) for (const next of at.get(id)) outer.add(next)
  return [...outer]
}

// 线段展开成一小段一小段的直线。
const piecesOf = strokes => strokes.flatMap(({ x1, y1, x2, y2, arc }) => (arc ?? [[x2, y2]]).map((point, i, all) => [i === 0 ? [x1, y1] : all[i - 1], point]))
const nearest = (point, pieces) => pieces.reduce((best, [a, b]) => Math.min(best, segmentSegment(point, point, a, b)), Infinity)
const SHAPE_TOL = 0.03 // 毫米：导出取整，加上两边展开圆弧的误差

/** 板框层和契约的形状对不对得上。region 是毫米、已经挪到 Gerber 的坐标；bare 是非金属化钻孔。返回问题的说明。 */
function shapeIssues(outline, region, bare) {
  const outerStrokes = outerContour(outline)
  const outer = piecesOf(outerStrokes)
  const edges = contour => contour.map((point, i) => [point, contour[(i + 1) % contour.length]])
  const wrong = [...region.outer.filter(point => nearest(point, outer) > SHAPE_TOL), ...outer.map(piece => piece[1]).filter(point => nearest(point, edges(region.outer)) > SHAPE_TOL)]
  const found = []
  if (wrong.length > 0) found.push(`Gerber 里的板框和契约要的形状不一样，如 (${round(wrong[0][0])}, ${round(wrong[0][1])}) mm 处`)
  const inner = piecesOf(outline.strokes.filter(stroke => !outerStrokes.includes(stroke)))
  for (const cutout of region.cutouts) {
    // 小的圆槽导出成非金属化钻孔，别的画在板框层
    const drilled = cutout.circle && bare.some(hole => hole.x2 === undefined && Math.hypot(hole.x - cutout.circle.x, hole.y - cutout.circle.y) <= 0.05 && Math.abs(hole.diameter - cutout.circle.diameter) <= 0.05)
    if (!drilled && cutout.points.some(point => nearest(point, inner) > SHAPE_TOL)) found.push(`Gerber 里没有${cutout.id}，或位置、大小不对`)
  }
  return found
}

/**
 * 核对整包 Gerber。expect：{width, height}（板子尺寸，毫米）、vias（板上的过孔数，可缺）、layers（铜层数 2 或 4，可缺）。
 * 返回 {summary, issues}；issues 为空才算过。
 * - file_missing：缺必要的层；四层板缺内层。
 * - layer_extra：两层板的包里多出了内层（导出的不是这块板）。
 * - outline_open / outline_size / outline_shape：板框没闭合、尺寸和板子对不上、最外圈和契约的形状不一样（expect.region：毫米，相对板框左下角；没有时应为矩形），或缺开槽。
 * - drill_small / drill_off_board：孔径小于工艺下限、孔钻到板外。
 * - mount_hole：契约定的安装孔（expect.holes：[{id, x, y, diameter, plated?}]，毫米，相对板框左下角）不在非金属化（plated 时是金属化）钻孔文件里，或孔径不对。
 * - via_count：过孔钻孔数和板上的过孔数不一致（导出的不是查过的那块板）。
 * - side_layer / pad_closed：某一面有贴片焊盘（expect.pads：[{id, side: 'T' | 'B', x, y}]，毫米，相对板框左下角），这一面却缺锡膏层、阻焊层，
 *   或有焊盘没开窗；某一面有位号（expect.labels：['T', 'B']），这一面却没有丝印层。
 * - copper_width / silk_width：铜层、丝印层上有比下限更细的线。
 */
export function checkGerber(pack, expect = {}, { rules = PCB_RULES } = {}) {
  const issues = [...pack.problems]
  const summary = { layers: Object.fromEntries(Object.entries(pack.layers).map(([kind, layer]) => [kind, layer.name])), drills: pack.drills.map(drill => ({ name: drill.name, plated: drill.plated, holes: drill.holes.length })) }
  for (const kind of REQUIRED) {
    if (pack.layers[kind] === undefined && !issues.some(issue => issue.layer === kind)) {
      issues.push({ kind: 'file_missing', message: `Gerber 包里没有${LAYERS[kind]}（.${kind}）` })
    }
  }
  if (expect.layers === 4) {
    for (const kind of INNER) {
      if (pack.layers[kind] === undefined && !issues.some(issue => issue.layer === kind)) issues.push({ kind: 'file_missing', message: `四层板的 Gerber 包里没有${LAYERS[kind]}（.${kind}）` })
    }
  } else if (expect.layers === 2) {
    for (const kind of INNER) {
      if (pack.layers[kind] !== undefined) issues.push({ kind: 'layer_extra', message: `契约写的是两层板，Gerber 包里却有${LAYERS[kind]}（${pack.layers[kind].name}）：导出的不是这块板` })
    }
  }
  const outline = pack.layers.GKO
  const bare = pack.drills.filter(drill => drill.plated === false).flatMap(drill => drill.holes)
  const plated = pack.drills.filter(drill => drill.plated === true).flatMap(drill => drill.holes)
  let board
  let region
  if (outline !== undefined) {
    if (outline.box === undefined) issues.push({ kind: 'outline_open', message: '板框层是空的' })
    else {
      board = outline.box
      const width = board[2] - board[0]
      const height = board[3] - board[1]
      summary.board = { unit: 'mm', width: Math.round(width * 100) / 100, height: Math.round(height * 100) / 100, origin: [round(board[0]), round(board[1])], from: `文件头写的单位是${outline.unit === 'mm' ? '毫米' : '英寸'}` }
      const open = openEnds(outline)
      if (open.length > 0) issues.push({ kind: 'outline_open', message: `板框没有闭合：有 ${open.length} 个线头没接上，如 (${round(open[0].x)}, ${round(open[0].y)}) mm` })
      if (expect.region) {
        const moved = points => points.map(([x, y]) => [x + board[0], y + board[1]])
        region = { outer: moved(expect.region.outer), cutouts: expect.region.cutouts.map(({ id, points, circle }) => ({ id, points: moved(points), ...(circle ? { circle: { ...circle, x: circle.x + board[0], y: circle.y + board[1] } } : {}) })) }
        summary.shape = { cutouts: region.cutouts.length }
        if (open.length === 0 && outline.strokes.length > 0) issues.push(...shapeIssues(outline, region, bare).map(message => ({ kind: 'outline_shape', message })))
      } else {
        const shape = open.length === 0 && outline.strokes.length > 0 ? notRectangle(outerContour(outline), { tolerance: TOL, unit: 'mm' }) : undefined
        if (shape !== undefined) issues.push({ kind: 'outline_shape', message: `Gerber 里的板框不是矩形，契约要的是矩形：${shape}` })
      }
      if (expect.width !== undefined && (Math.abs(width - expect.width) > 0.05 || Math.abs(height - expect.height) > 0.05)) {
        issues.push({ kind: 'outline_size', message: `Gerber 里板框是 ${round(width)} × ${round(height)} mm，板子应为 ${round(expect.width)} × ${round(expect.height)} mm` })
      }
    }
  }
  const minDrill = rules.viaHole * MM_PER_MIL
  const seen = new Set()
  let viaHoles
  for (const drill of pack.drills) {
    if (/via/iu.test(drill.name)) viaHoles = (viaHoles ?? 0) + drill.holes.length
    for (const hole of drill.holes) {
      const id = `${round(hole.x)}|${round(hole.y)}|${round(hole.diameter)}`
      if (seen.has(id)) continue // 过孔在两个钻孔文件里各出现一次
      seen.add(id)
      const where = `(${round(hole.x)}, ${round(hole.y)}) mm`
      if (hole.diameter < minDrill - TOL) issues.push({ kind: 'drill_small', message: `${drill.name}：${where} 的孔径 ${round(hole.diameter)} mm，小于 ${round(minDrill)} mm` })
      if (board !== undefined) {
        const r = hole.diameter / 2
        for (const [x, y] of hole.x2 === undefined ? [[hole.x, hole.y]] : [[hole.x, hole.y], [hole.x2, hole.y2]]) {
          if (region ? insideGap(region.outer, [x, y], [x, y]) < r - TOL : x - r < board[0] - TOL || y - r < board[1] - TOL || x + r > board[2] + TOL || y + r > board[3] + TOL) {
            issues.push({ kind: 'drill_off_board', message: `${drill.name}：${where} 的孔钻到板框外面了` })
            break
          }
        }
      }
    }
  }
  summary.holes = seen.size
  if (board !== undefined && expect.holes?.length > 0) {
    for (const hole of expect.holes) {
      const kind = hole.plated ? '金属化' : '非金属化'
      const found = (hole.plated ? plated : bare).find(item => item.x2 === undefined && Math.hypot(item.x - board[0] - hole.x, item.y - board[1] - hole.y) <= 0.05)
      const where = `${hole.id}（(${round(hole.x)}, ${round(hole.y)}) mm、孔径 ${round(hole.diameter)} mm）`
      if (found === undefined) issues.push({ kind: 'mount_hole', message: `${kind}钻孔文件里没有${where}` })
      else if (Math.abs(found.diameter - hole.diameter) > 0.05) issues.push({ kind: 'mount_hole', message: `${where}在钻孔文件里的孔径是 ${round(found.diameter)} mm` })
    }
    summary.mountHoles = expect.holes.length
  }
  if (expect.vias !== undefined && viaHoles !== undefined && viaHoles !== expect.vias) {
    issues.push({ kind: 'via_count', message: `钻孔文件里有 ${viaHoles} 个过孔，板上查过的是 ${expect.vias} 个：导出的不是 geometry 查过的那块板` })
  }
  for (const side of ['T', 'B']) {
    const face = side === 'T' ? '顶面' : '底面'
    const pads = (expect.pads ?? []).filter(pad => pad.side === side)
    const lost = (kind, what) => { if (pack.layers[kind] === undefined && !issues.some(issue => issue.layer === kind || (issue.kind === 'file_missing' && issue.message.includes(`（.${kind}）`)))) issues.push({ kind: 'side_layer', message: `${face}有${what}，Gerber 包里却没有${LAYERS[kind]}（.${kind}）` }) }
    if (expect.labels?.includes(side)) lost(`G${side}O`, '位号')
    if (pads.length === 0) continue
    for (const kind of [`G${side}P`, `G${side}S`]) {
      lost(kind, '贴片焊盘')
      const layer = pack.layers[kind]
      if (layer === undefined || board === undefined) continue
      const closed = pads.filter(pad => !opened(layer, { x: pad.x + board[0], y: pad.y + board[1] }))
      if (closed.length > 0) issues.push({ kind: 'pad_closed', message: `${LAYERS[kind]}上有 ${closed.length} 个焊盘没开窗：${closed.slice(0, 6).map(pad => pad.id).join('、')}${closed.length > 6 ? ' 等' : ''}` })
    }
    summary.pads = { ...summary.pads, [side === 'T' ? 'top' : 'bottom']: pads.length }
  }
  const widths = [['GTL', rules.minWidth, 'copper_width'], ['GBL', rules.minWidth, 'copper_width'], ['G1', rules.minWidth, 'copper_width'], ['G2', rules.minWidth, 'copper_width'], ['GTO', rules.silkWidth, 'silk_width'], ['GBO', rules.silkWidth, 'silk_width']]
  summary.thinnest = {}
  for (const [kind, limit, issue] of widths) {
    const layer = pack.layers[kind]
    const thin = layer && thinnest(layer)
    if (thin === undefined) continue
    summary.thinnest[kind] = round(thin.width)
    const least = limit * MM_PER_MIL
    // 丝印按 silkFloorMm 比（0.15 mm 和 6 mil 是同一档）；铜层照原来的算法
    const floor = issue === 'silk_width' ? silkFloorMm(rules) : Math.min(least, Math.floor(least * 100) / 100)
    if (thin.width < floor - TOL) {
      issues.push({ kind: issue, message: `${LAYERS[kind]}上有 ${thin.count} 段线宽只有 ${round(thin.width)} mm（如 (${thin.at[0]}, ${thin.at[1]}) mm），小于 ${round(least)} mm` })
    }
  }
  return { summary, issues }
}

// ---------- 表格（BOM、贴片坐标） ----------

/** 读编辑器导出的表格（制表符或逗号分隔，字段可以带双引号）。返回 [{列名: 值}]。 */
export function parseTable(text) {
  const lines = text.split(/\r?\n/u).filter(line => line.trim() !== '')
  if (lines.length === 0) return []
  const delimiter = lines[0].includes('\t') ? '\t' : ','
  const cells = line => {
    const out = []
    let value = ''
    let quoted = false
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (quoted) {
        if (ch === '"' && line[i + 1] === '"') { value += '"'; i += 1 } else if (ch === '"') quoted = false
        else value += ch
      } else if (ch === '"') quoted = true
      else if (ch === delimiter) { out.push(value.trim()); value = '' } else value += ch
    }
    out.push(value.trim())
    return out
  }
  const header = cells(lines[0])
  return lines.slice(1).map(line => {
    const row = cells(line)
    return Object.fromEntries(header.map((name, index) => [name, row[index] ?? '']))
  })
}

const same = (a, b) => String(a ?? '').trim().toUpperCase() === String(b ?? '').trim().toUpperCase()

/**
 * 核对 BOM。rows 是 parseTable 的结果；components 是原理图里的器件 [{ref, lcsc}]；
 * parts 是选型表按 C 编号汇总的 Map（lcsc → {mpn, qty}）。返回 {lines, problems}。
 * 原理图由用户提供时没有选型表，不给 parts：components 是该进 BOM 的器件 [{ref, lcsc, mpn?}]，逐个位号比 C 编号和型号；
 * 没有 C 编号的 lcsc 是空的，BOM 里也要是空的（或者是别家的料号），不算问题。
 */
export function checkBom(rows, components, parts) {
  const problems = []
  if (rows.length === 0 && parts === undefined && components.length === 0) return { lines: [], problems }
  if (rows.length === 0) return { lines: [], problems: ['BOM 是空的'] }
  for (const column of ['Designator', 'Supplier Part', 'Manufacturer Part', 'Quantity']) {
    if (!(column in rows[0])) problems.push(`BOM 里没有 ${column} 这一列，表头读不懂`)
  }
  if (problems.length > 0) return { lines: [], problems }
  const expected = new Map(components.map(component => [component.ref, component.lcsc]))
  const models = new Map(components.map(component => [component.ref, component.mpn ?? '']))
  const seen = new Map()
  const totals = new Map()
  const lines = []
  for (const [index, row] of rows.entries()) {
    const refs = row.Designator.split(/[,\s]+/u).filter(Boolean)
    const written = row['Supplier Part'].trim().toUpperCase()
    const lcsc = parts === undefined && !/^C\d+$/u.test(written) ? '' : written
    const at = `BOM 第 ${index + 1} 行（${refs.slice(0, 3).join('、')}${refs.length > 3 ? ' 等' : ''}）`
    lines.push({ refs, lcsc, mpn: row['Manufacturer Part'], qty: Number(row.Quantity) })
    if (lcsc === '' && parts !== undefined) problems.push(`${at}没有 C 编号`)
    if (Number(row.Quantity) !== refs.length) problems.push(`${at}数量写的是 ${row.Quantity}，位号有 ${refs.length} 个`)
    const part = parts?.get(lcsc)
    if (parts === undefined) {
      const other = refs.filter(ref => expected.has(ref) && !same(models.get(ref), row['Manufacturer Part']))
      if (other.length > 0) problems.push(`${at}型号是 ${row['Manufacturer Part'] || '空的'}，原理图里 ${other.slice(0, 5).map(ref => `${ref} 是 ${models.get(ref) || '空的'}`).join('、')}`)
    } else if (lcsc !== '' && part === undefined) problems.push(`${at}的 ${lcsc} 不在选型表里`)
    else if (part !== undefined && !same(part.mpn, row['Manufacturer Part'])) problems.push(`${at}型号是 ${row['Manufacturer Part'] || '空的'}，选型表里 ${lcsc} 是 ${part.mpn}`)
    totals.set(lcsc, (totals.get(lcsc) ?? 0) + refs.length)
    for (const ref of refs) {
      if (seen.has(ref)) problems.push(`${ref} 在 BOM 里出现了两次`)
      seen.set(ref, lcsc)
      if (!expected.has(ref)) problems.push(`BOM 里的 ${ref} 不在原理图里`)
      else if (expected.get(ref) !== lcsc) problems.push(`${ref} 在 BOM 里是 ${lcsc || '无 C 编号'}，原理图里是 ${expected.get(ref) || '无 C 编号'}`)
    }
  }
  for (const ref of expected.keys()) if (!seen.has(ref)) problems.push(`原理图里的 ${ref} 不在 BOM 里`)
  for (const [lcsc, part] of parts ?? []) {
    const total = totals.get(lcsc) ?? 0
    if (total !== part.qty) problems.push(`${lcsc}（${part.mpn}）选型表里是 ${part.qty} 个，BOM 里是 ${total} 个`)
  }
  return { lines, problems }
}

// 贴片坐标里的长度：带 mm 或 mil 后缀，没有后缀时读不懂。
function length(text) {
  const match = /^(-?[\d.]+)\s*(mm|mil)$/iu.exec(String(text).trim())
  if (!match) return undefined
  return Number(match[1]) * (match[2].toLowerCase() === 'mm' ? 1 : MM_PER_MIL)
}

/**
 * 核对贴片坐标。rows 是 parseTable 的结果；refs 是板上应有的位号；box 是 Gerber 板框的范围（毫米，可缺）。
 * planned 是画板时的摆放：Map 位号 → {side: 'T' | 'B', x, y, rotation, mid?: [x, y]}（毫米，相对板框左下角，从顶面看），有它时逐个比面、坐标和角度。
 * x、y 是器件原点，对应文件里的 Ref X、Ref Y；mid 是各焊盘中心的中点，对应 Mid X、Mid Y（V4.1.148 实测）。焊盘不以原点对称的封装，两样不一样。
 * 返回 {placed: [{ref, x, y, layer, rotation}], problems}。
 */
export function checkPlacement(rows, refs, box, planned) {
  const problems = []
  if (rows.length === 0) return { placed: [], problems: ['贴片坐标文件是空的'] }
  for (const column of ['Designator', 'Mid X', 'Mid Y', 'Layer']) {
    if (!(column in rows[0])) problems.push(`贴片坐标文件里没有 ${column} 这一列，表头读不懂`)
  }
  if (problems.length > 0) return { placed: [], problems }
  const placed = []
  const seen = new Set()
  for (const row of rows) {
    const ref = row.Designator
    if (seen.has(ref)) problems.push(`${ref} 在贴片坐标里出现了两次`)
    seen.add(ref)
    const x = length(row['Mid X'])
    const y = length(row['Mid Y'])
    if (x === undefined || y === undefined) { problems.push(`${ref} 的坐标 ${row['Mid X']}、${row['Mid Y']} 没有带单位，读不懂`); continue }
    if (!/^[TB]/iu.test(row.Layer)) problems.push(`${ref} 的层 ${row.Layer || '空的'} 读不懂`)
    const want = planned?.get(ref)
    if (want !== undefined) {
      const name = { T: '顶面', B: '底面' }
      const side = row.Layer.trim().charAt(0).toUpperCase()
      if (name[side] && side !== want.side) problems.push(`${ref} 在贴片坐标里是${name[side]}，板上放在${name[want.side]}`)
      if (box !== undefined) {
        const off = (a, b, [wx, wy]) => Math.hypot(a - box[0] - wx, b - box[1] - wy) > 0.05
        const wrong = (what, a, b, [wx, wy]) => problems.push(`${ref} 在贴片坐标里的${what}是 (${round(a - box[0])}, ${round(b - box[1])}) mm，板上是 (${round(wx)}, ${round(wy)}) mm`)
        const [refX, refY] = [length(row['Ref X']), length(row['Ref Y'])]
        if (refX !== undefined && refY !== undefined && off(refX, refY, [want.x, want.y])) wrong('原点', refX, refY, [want.x, want.y])
        else if (off(x, y, want.mid ?? [want.x, want.y])) wrong('位置', x, y, want.mid ?? [want.x, want.y])
      }
      const turn = (((Number(row.Rotation ?? 0) - want.rotation) % 360) + 360) % 360
      if (!(Math.min(turn, 360 - turn) <= 0.5)) problems.push(`${ref} 在贴片坐标里转了 ${row.Rotation}°，板上是 ${want.rotation}°`)
    }
    placed.push({ ref, x: round(x), y: round(y), layer: row.Layer, rotation: Number(row.Rotation ?? 0) })
    if (!refs.includes(ref)) problems.push(`贴片坐标里的 ${ref} 不在原理图里`)
    if (box !== undefined && (x < box[0] - TOL || y < box[1] - TOL || x > box[2] + TOL || y > box[3] + TOL)) {
      problems.push(`${ref} 的中心 (${round(x)}, ${round(y)}) mm 在 Gerber 的板框外面：两份文件的原点不一致`)
    }
  }
  for (const ref of refs) if (!seen.has(ref)) problems.push(`${ref} 不在贴片坐标里`)
  return { placed, problems }
}
