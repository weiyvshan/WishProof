// 贴片下单的要求：要选哪一种、要不要拼板、拼板的连接点能放在哪条边。纯计算，不碰编辑器，长度都是毫米。
//
// 数字取自嘉立创国际站的贴片能力页（2026-12-25 查，jlcpcb.com/capabilities/pcb-assembly-capabilities）：
// 经济型只贴一面、最多 6 层、封装不小于 0402、最小 10×10 mm；标准型要有工艺边和定位标记，单板或拼板最小 70×70 mm。
// 哪些器件只支持标准型，编辑器的器件库里没有，只有模块里写明的才知道。
import { insideContour } from './shape.js'

export const ECONOMIC = { layers: 6, min: 10 }
export const STANDARD = { min: 70 }
/** 连着大板的地方窄于这么多，就当成悬着的小岛、细条，不能放连接点。没有查到板厂的数，取和工艺边一样宽。 */
export const NECK = 5
const NEAR_PART = 1 // 连接点离器件外框至少这么多

const round = value => Math.round(value * 10) / 10
const whole = item => `${item.text}${item.value ? `：${item.value}` : ''}`

const NOT = '(?:不|别|勿|无需|无须|避免)[^，,；;。：:]{0,4}'
/** 这条说的是用哪一种贴片：'standard'、'economic'；没说、说不清的是 undefined。“不用经济型”就是要标准型。 */
function tierOf(text) {
  if (!/贴片|贴装|PCBA|SMT|板厂|嘉立创/iu.test(text)) return undefined // “标准型 USB 母座”说的不是贴片
  const said = new Set()
  for (const [word, name, other] of [['标准型', 'standard', 'economic'], ['经济型', 'economic', 'standard']]) {
    const refused = new RegExp(`${NOT}${word}`, 'gu')
    if (refused.test(text)) said.add(other)
    if (text.replace(refused, ' ').includes(word)) said.add(name)
  }
  return said.size === 1 ? [...said][0] : undefined
}

/** 契约里和贴片下单有关的：选了哪一种、怎么拼板（refused 是写明不要拼板、也没说加工艺边的）。 */
export function assemblyWishes(contract) {
  const items = Object.values(contract?.items ?? {}).filter(item => ['manufacturing', 'mechanical', 'cost'].includes(item.kind))
  const tier = items.find(item => tierOf(whole(item)) !== undefined)
  const about = /拼板|拼版|工艺边/u
  const panel = items.find(item => about.test(whole(item)))
  return {
    ...(tier ? { tier: { id: tier.id, name: tierOf(whole(tier)) } } : {}),
    ...(panel ? { panel: { id: panel.id, text: whole(panel), ...(about.test(whole(panel).replace(new RegExp(`${NOT}(?:拼板|拼版|工艺边)`, 'gu'), ' ')) ? {} : { refused: true }) } } : {}),
  }
}

/** 要板厂贴的器件的位号：不贴的、不进 BOM 的、没有 C 编号要自备的都不算。 */
export const placedRefs = circuit => new Set((circuit?.components ?? []).filter(item => !item.dnp && !item.no_bom && item.lcsc).map(item => item.ref))

/**
 * 这块板贴片要选哪一种、要不要拼板。
 * @param {{width: number, height: number, layers: number, bottom?: number, top?: number, footprints?: {ref: string, footprint?: string}[], standardOnly?: {ref: string, why: string}[]}} board
 * @returns {{tier: 'economic'|'standard', reasons: string[], small: boolean, min: number, wishes: object, problem?: string}}
 */
export function assemblyOf(board, contract) {
  const wishes = assemblyWishes(contract)
  const { width, height, layers, top = 0, bottom = 0, footprints = [], standardOnly = [] } = board
  const tiny = footprints.filter(({ footprint }) => /(?<!\d)(?:01005|0201)(?!\d)/u.test(footprint ?? '')).map(({ ref }) => ref)
  const reasons = [
    ...(top > 0 && bottom > 0 ? ['两面都要贴'] : []),
    ...(layers > ECONOMIC.layers ? [`有 ${layers} 层`] : []),
    ...(tiny.length > 0 ? [`${tiny.slice(0, 5).join('、')}${tiny.length > 5 ? ` 等 ${tiny.length} 个` : ''}封装小于 0402`] : []),
    ...standardOnly.map(({ ref, why }) => `${ref} 只支持标准型（${why}）`),
  ]
  const tier = reasons.length > 0 || wishes.tier?.name === 'standard' ? 'standard' : 'economic'
  const { min } = tier === 'standard' ? STANDARD : ECONOMIC
  return {
    tier, reasons, min, wishes,
    small: round(Math.min(width, height)) < min, // 和说明里印的数同一个精度：mil 换算过来的 10 mm 是 9.99998
    ...(wishes.tier?.name === 'economic' && reasons.length > 0 ? { problem: `契约 ${wishes.tier.id} 写了用经济型贴片，但${reasons.join('，')}，嘉立创只有标准型能做：改设计，或告诉用户、把契约改成标准型` } : {}),
  }
}

const distance = ([x, y], [ax, ay], [bx, by]) => {
  const [dx, dy] = [bx - ax, by - ay]
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)))
  return Math.hypot(x - ax - t * dx, y - ay - t * dy)
}
const sidesOf = points => points.map((p, i) => [p, points[(i + 1) % points.length]])

/** 板子的主体：离边都有半个 NECK 以上的地方，取连在一起最大的那块。返回这些格点里靠边的。 */
function mainBody({ outer, cutouts }) {
  const walls = [outer, ...cutouts.map(item => item.points)].flatMap(sidesOf)
  const [xs, ys] = [0, 1].map(axis => outer.map(p => p[axis]))
  const [minX, minY, maxX, maxY] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
  const step = Math.max(0.5, Math.max(maxX - minX, maxY - minY) / 300)
  const [cols, rows] = [Math.ceil((maxX - minX) / step), Math.ceil((maxY - minY) / step)]
  const at = (i, j) => [minX + (i + 0.5) * step, minY + (j + 0.5) * step]
  const core = new Map()
  for (let i = 0; i < cols; i++) for (let j = 0; j < rows; j++) {
    const p = at(i, j)
    if (!insideContour(p, outer) || cutouts.some(item => insideContour(p, item.points))) continue
    const near = Math.min(...walls.map(([a, b]) => distance(p, a, b)))
    if (near >= NECK / 2) core.set(j * cols + i, near)
  }
  let best = []
  const left = new Set(core.keys())
  for (const first of core.keys()) {
    if (!left.delete(first)) continue
    const group = [first]
    for (const cell of group) {
      const i = cell % cols
      for (const next of [i > 0 ? cell - 1 : -1, i < cols - 1 ? cell + 1 : -1, cell - cols, cell + cols]) if (left.delete(next)) group.push(next)
    }
    if (group.length > best.length) best = group
  }
  return { step, cells: best.filter(cell => core.get(cell) < NECK / 2 + 2 * step).map(cell => at(cell % cols, Math.floor(cell / cols))) }
}

/** 工艺边是直的，贴着外接矩形：只有落在外接矩形上的直边才接得过去，缺口里的边、斜边不算。 */
function edgeName([ax, ay], [bx, by], [minX, minY, maxX, maxY]) {
  const on = (a, b, line) => Math.abs(a - line) < 0.01 && Math.abs(b - line) < 0.01
  if (on(ay, by, minY)) return '下边'
  if (on(ay, by, maxY)) return '上边'
  if (on(ax, bx, minX)) return '左边'
  return on(ax, bx, maxX) ? '右边' : undefined
}

/**
 * 拼板的连接点（邮票孔、V 割）能放在哪：外接矩形的直边上、够 NECK 长，不在悬着的小岛和细条上，不挨着天线和器件。
 * @param {{outer: number[][], cutouts: {points: number[][]}[]}} region 毫米
 * @param {number[][]} avoid 要避开的矩形 [minX, minY, maxX, maxY]
 * @returns {{edge: string, from: number[], to: number[]}[]}
 */
export function tabEdges(region, avoid = []) {
  const { step, cells } = mainBody(region)
  const free = ([x, y]) => !avoid.some(([a, b, c, d]) => x >= a && x <= c && y >= b && y <= d)
  const solid = ([x, y]) => cells.some(([a, b]) => Math.hypot(a - x, b - y) <= NECK / 2 + 1.5 * step)
  const [xs, ys] = [0, 1].map(axis => region.outer.map(p => p[axis]))
  const box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
  return sidesOf(region.outer).flatMap(([a, b]) => {
    const edge = edgeName(a, b, box)
    const length = Math.hypot(b[0] - a[0], b[1] - a[1])
    if (edge === undefined || length < NECK) return []
    const count = Math.max(1, Math.floor(length / 0.5))
    const point = n => [a[0] + (b[0] - a[0]) * n / count, a[1] + (b[1] - a[1]) * n / count]
    const runs = []
    for (let n = 0; n <= count; n++) {
      if (!free(point(n)) || !solid(point(n))) continue
      const last = runs.at(-1)
      if (last?.[1] === n - 1) last[1] = n
      else runs.push([n, n])
    }
    return runs.filter(([from, to]) => (to - from) * length / count >= NECK).map(([from, to]) => ({ edge, from: point(from).map(round), to: point(to).map(round) }))
  })
}

const edgeText = ({ edge, from, to }) => {
  const span = axis => `${Math.min(from[axis], to[axis])}～${Math.max(from[axis], to[axis])} mm`
  return `${edge} ${['上边', '下边'].includes(edge) ? `x ${span(0)}` : `y ${span(1)}`}`
}

const rectangle = ({ width, height }) => ({ outer: [[0, 0], [width, 0], [width, height], [0, height]], cutouts: [] })

/**
 * 要告诉用户的一段话；经济型就能做、也不用拼板的返回空的。
 * @param {object} found assemblyOf 的结果
 * @param {{width, height, region?, parts?: number[][], antennas?: number[][]}} board parts 是器件外框，antennas 是天线净空
 */
export function assemblyNote(found, board) {
  if (found.tier === 'economic' && !found.small) return ''
  const { min, tier, reasons, small, wishes } = found
  const grown = (board.parts ?? []).map(([a, b, c, d]) => [a - NEAR_PART, b - NEAR_PART, c + NEAR_PART, d + NEAR_PART])
  const why = reasons.length > 0 ? reasons.join('，') : `契约 ${wishes.tier?.id} 写明的`
  const head = tier === 'standard' ? `要贴片的话，嘉立创要选标准型 PCBA（${why}），要有工艺边和定位标记` : '要贴片的话，经济型就能做'
  if (!small) return head
  const edges = tabEdges(board.region ?? rectangle(board), [...grown, ...(board.antennas ?? [])])
  const where = edges.length > 0 ? `连接点可以放在${edges.map(edgeText).join('、')}` : '没有合适的直边放连接点（圆板、斜边，或都在小岛、细条上、挨着天线和器件），要和板厂商量'
  return `${head}；板子 ${round(board.width)} × ${round(board.height)} mm，不到最小的 ${min} × ${min} mm，要拼板或加工艺边${wishes.panel === undefined ? '，契约里还没写，问用户' : wishes.panel.refused ? `，可契约 ${wishes.panel.id} 写的是“${wishes.panel.text}”，两样对不上，问用户` : `，按契约 ${wishes.panel.id} 的“${wishes.panel.text}”`}。${where}`
}
