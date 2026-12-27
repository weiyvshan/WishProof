// 安装孔、固定位置、元件放哪面、禁放区的 value 写法是固定的，这里读成数；和 board-value.js 一样，整段都要认得，认不出的字不悄悄丢掉。
// 长度都是毫米，原点在板子左下角，X 向右、Y 向上，方向和坐标一律按从顶面看。
import { normalize, readBoardItem } from './board-value.js'
import { readLabelsItem, readLayersItem, readPanelItem, readRelaxItem, readSmtItem } from './make-value.js'
import { isBoardItem } from './roles.js'

export const HOLE_FORMAT = '安装孔写成“3.2mm @ (4,4) (46,4)，避让 6mm”：孔径（M3 是螺丝规格，不是孔径），再逐个写圆心坐标，避让是螺丝头的直径，可以不写；要接地的写“3.2mm @ (4,4)，焊盘 6mm，接 GND”；螺丝头只压一面的加“只避让顶面”'
export const PLACE_FORMAT = '固定位置写成“朝左，中心离下边 15mm”，要定端面再加“x=-1mm”；指定面的写“放底面，朝左，中心离下边 15mm”或只写“放底面”；是哪个器件写在 text 里'

export const SIDES_FORMAT = '元件放哪面写成“只放顶面”“只放底面”或“两面都可以放”；点名某个器件放哪面的另写一条，role 写 place'
export const KEEPOUT_FORMAT = '禁放区写成“底面 20x10mm @ (25,15)”：哪一面（不写就是两面都不放）、长x宽、中心坐标，圆的写“底面 直径 10mm @ (25,15)”'

const N = '(-?\\d+(?:\\.\\d+)?)'
const MM = '\\s*(?:mm|毫米)'
const at = source => new RegExp(source, 'iuy')
const SIDES = { 左: 'left', 右: 'right', 上: 'up', 下: 'down', 顶: 'up', 底: 'down' }
const COUNTS = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8 }
const POINT = at(`(圆心|中心)?\\s*(?:坐标|位置)?\\s*:?\\s*\\(\\s*${N}(?:${MM})?\\s*,\\s*${N}(?:${MM})?\\s*\\)(?:${MM})?`)

/** 按 rules 从头到尾读一段，rules 是 [写法, 读到以后做什么]；返回认不出的字。 */
function scan(text, rules) {
  const unread = []
  for (let pos = 0; pos < text.length;) {
    const hit = rules.some(([pattern, use]) => {
      pattern.lastIndex = pos
      const match = pattern.exec(text)
      if (!match || match[0] === '') return false
      pos = pattern.lastIndex
      use?.(match)
      return true
    })
    if (hit) continue
    const rest = /(?:\([^()]*\)|[^,;()])+/uy
    rest.lastIndex = pos
    const match = rest.exec(text) ?? [text[pos]]
    pos += match[0].length
    unread.push(match[0].trim())
  }
  return unread
}

const quoted = list => list.map(text => `“${text}”`).join('、')
const valueOf = item => (normalize(item.value).trim() !== '' ? item.value : undefined)

// ---------- 安装孔 ----------

const HOLE_RULES = read => [
  [POINT, match => read.points.push([Number(match[2]), Number(match[3])])],
  [at('(?:只|仅)(?:避让|让开|管|限)?\\s*(?:(顶|正)|底|背|反)(?:面|层)'), match => read.faces.push(match[1] ? 1 : 2)],
  [at(`避让(?:圈|区|直径)*\\s*:?\\s*${N}${MM}`), match => read.clear.push(Number(match[1]))],
  [at(`(?:焊盘|铜环|铜盘)(?:外径|直径)?\\s*:?\\s*${N}${MM}`), match => read.pad.push(Number(match[1]))],
  [at('(?:不|无需|不用|不需要|不要)\\s*(?:接地|金属化|镀铜|沉铜)|非金属化|不接网络'), () => { read.bare = true }],
  [at('金属化|镀铜|沉铜'), () => { read.plated = true }],
  [at('(?:连?接)\\s*(?:到|至)?\\s*(?:金属)?(?:(?:外壳|机壳|壳)的?地?|大地|保护地)'), () => { read.chassis = true }],
  [at('(?:连?接)\\s*(?:到|至)?\\s*(?:地(?:网络)?|((?=[^,;()]*[a-z])[+\\w][\\w+\\-/.]*))(?:\\s*(?:的)?网络)?'), match => read.nets.push(match[1] ?? '地')],
  [at('(\\d+|[一二两三四五六七八])\\s*(?:个|只|处)(?!角)'), match => read.counts.push(COUNTS[match[1]] ?? Number(match[1]))],
  [at(`(?:孔径|直径|[φø⌀])?\\s*:?\\s*${N}${MM}`), match => read.diameters.push(Number(match[1]))],
  [at('M\\d+(?:\\.\\d+)?(?![\\w.])|(?:安装|螺丝|螺钉|固定)孔|四个?角|圆心|孔|的|[和与及]|[\\s,;:.@()]')],
]

/** 读一条安装孔（role: hole）。写法不对时带 problem。 */
export function readHoleItem(item) {
  const read = { points: [], faces: [], clear: [], pad: [], nets: [], counts: [], diameters: [] }
  const unread = scan(normalize(valueOf(item) ?? item.text), HOLE_RULES(read))
  const wrong = problem => ({ problem: `${problem}。${HOLE_FORMAT}` })
  if (unread.some(text => /\(\s*-?\d/u.test(text))) return wrong(`${quoted(unread)} 认不出：坐标都要写在 value 里，之间用空格或逗号隔开`)
  if (unread.length > 0) return wrong(`${quoted(unread)} 不是安装孔的写法：说明放进 text，别的要求另写一条`)
  if (read.nets.some(net => net !== '地')) read.nets = read.nets.filter(net => net !== '地') // “接地，接 GND”是一回事
  // 一条里写两组，前一组的接地、避让说不清管不管后一组
  if (read.diameters.length > 1) return wrong('孔径写了不止一次：一样的孔把坐标接着写，不一样的（孔径、避让、接不接地）分几条写')
  if (read.diameters.some(value => value <= 0) || read.diameters.length === 0) return wrong('没有写孔径')
  for (const [name, values] of [['避让', read.clear], ['焊盘', read.pad], ['接的网络', read.nets], ['只避让哪一面', read.faces]]) {
    if (new Set(values).size > 1) return wrong(`${name}写了几个不一样的：不一样的孔分几条写`)
  }
  if (read.points.length === 0) return wrong('没有写坐标')
  if (new Set(read.points.map(String)).size < read.points.length) return wrong('有两个孔的坐标一样')
  if (read.counts.length > 0 && read.counts[0] !== read.points.length) return wrong(`写了 ${read.counts[0]} 个孔，坐标却有 ${read.points.length} 个`)
  const [[diameter], [clear], [pad], [net], [face]] = [read.diameters, read.clear, read.pad, read.nets, read.faces]
  if (clear !== undefined && clear < diameter) return wrong(`避让 ${clear} mm 比孔径 ${diameter} mm 还小`)
  if (face !== undefined && clear === undefined && pad === undefined) return wrong('写了只避让一面，没写避让多大')
  const hole = { points: read.points, diameter, ...(face !== undefined ? { face } : {}) }
  if (net === undefined) {
    if (read.chassis) return wrong('要接外壳的没有写原理图里的网络名，如“接 GND”“接 CHASSIS”')
    if (read.plated || pad !== undefined) return wrong('要镀铜的没有写接哪个网络，如“接 GND”；不接网络的就不要写镀铜和焊盘')
    return { ...hole, clear }
  }
  if (read.bare) return wrong('又写了不接地、不镀铜，又写了接哪个网络')
  // 焊盘没写时用避让的直径：螺丝头压着的地方都是铜
  const copper = pad ?? clear
  if (copper === undefined) return wrong(`要接网络的没有写焊盘直径，如“${diameter}mm @ …，焊盘 6mm，接 ${net === '地' ? 'GND' : net}”`)
  if (copper < diameter + 0.6) return wrong(`焊盘 ${copper} mm 比孔径 ${diameter} mm 大得不够，单边至少 0.3 mm`)
  if (clear !== undefined && clear > copper + 1e-6) return wrong(`螺丝头（避让 ${clear} mm）比焊盘 ${copper} mm 大，会压到焊盘外面的铜：焊盘至少要和它一样大`)
  return { ...hole, plated: { net, pad: copper } }
}

// ---------- 固定位置 ----------

const PLACE_RULES = read => [
  [at(`(?:中心)?\\s*(?:距离|离|距)\\s*板?子?([左右上下顶底])\\s*(?:板边|边缘|侧边|侧|边)?(?:的距离)?\\s*(?:是|为|:|=)?\\s*${N}${MM}`), match => read.set(SIDES[match[1]], Number(match[2]))],
  [at(`(端面)?\\s*([xy])\\s*[=:]\\s*${N}(?:${MM})?`), (match) => { read.set(match[2].toLowerCase(), Number(match[3])); if (match[1]) read.set('front', match[2].toLowerCase()) }],
  [POINT, (match) => { read.set('x', Number(match[2])); read.set('y', Number(match[3])); if (match[1]) read.set('centered', true) }],
  // “正面朝上”说的是放哪面，不是开口朝板子的上边
  [at('(?:正|顶|背|反|底)面\\s*(?:朝|向)\\s*[上下外]'), match => read.set('upward', match[0])],
  [at('(?:开口|操作面)?\\s*朝\\s*(?:向|着)?\\s*([左右上下])(?:侧|边|方)?'), match => read.set('facing', SIDES[match[1]])],
  [at('(?:只|仅|都|必须)?\\s*(?:能|可以)?\\s*(?:放|装|摆|贴|焊)?\\s*(?:在|到|置在|置于)?\\s*(?:板子?)?的?(?:(顶|正)|底|背|反)(?:面|层)'), match => read.set('layer', match[1] ? 1 : 2)],
  // “在左侧短边”：贴着左边，开口也就朝左
  [at('(?:放|装|摆)?\\s*(?:在|靠|贴)?\\s*(?:板子?)?的?([左右上下])(?:侧|边|方)(?:的?(?:短边|长边|板边|边缘|边))?'), match => read.set('edge', SIDES[match[1]])],
  [at('中心|位置|坐标|固定|贴着?板边|的|[\\s,;:.@]')],
]

/** 读一条固定位置（role: place）。写法不对时带 problem。 */
export function readPlaceItem(item) {
  const wrong = problem => ({ problem: `${problem}。${PLACE_FORMAT}` })
  if (valueOf(item) === undefined) return wrong('没有写 value')
  const found = {}
  let twice
  const unread = scan(normalize(item.value), PLACE_RULES({ set(name, value) { if (found[name] !== undefined && found[name] !== value) twice ??= name; found[name] ??= value } }))
  if (unread.length > 0) return wrong(`${quoted(unread)} 不是固定位置的写法：说明放进 text，别的要求另写一条`)
  if (twice !== undefined) return wrong('同一样写了两个不一样的，每个器件各写一条')
  const { layer, edge, facing = edge, front, centered, upward, ...where } = found
  if (upward !== undefined) return wrong(`“${upward}”说不清：只指定放哪面的写“放顶面”或“放底面”，开口朝板子上边的写“朝上，中心离左边 20mm”`)
  if (edge !== undefined && facing !== edge) return wrong('朝的方向和贴着的板边不一样：程序只能固定贴着板边、开口朝外的器件')
  const measured = Object.keys(where).length > 0
  if (facing === undefined) return measured ? wrong('写了位置，没写朝哪边：程序只能固定贴着板边、开口朝外的器件，放在板子中间的，位置写成 role 为 other 的一条，由你摆放时照着做；还指定了放哪面的，另写一条 place，value 只写“放底面”') : layer === undefined ? wrong('没有写位置') : { layer }
  const sideways = facing === 'left' || facing === 'right'
  const [across, along] = sideways ? [['left', 'right', 'x'], ['down', 'up', 'y']] : [['down', 'up', 'y'], ['left', 'right', 'x']]
  for (const names of [across, along]) if (names.filter(name => where[name] !== undefined).length > 1) return wrong('同一个方向的位置写了两次')
  const forward = across.at(-1)
  if (front !== undefined && front !== forward) return wrong(`朝${sideways ? '左、右' : '上、下'}的，端面写 ${forward}=`)
  // 朝外的那个方向量的是端面，不是中心：写成中心会差半个器件
  if (centered || across.slice(0, 2).some(name => where[name] !== undefined)) {
    if (centered || where[forward] === undefined) return wrong(`朝${sideways ? '左、右' : '上、下'}的，中心只写离${sideways ? '下边或上边' : '左边或右边'}多远；要定端面写 ${forward}=，如“${forward}=-1mm”`)
  }
  if (!measured && layer !== undefined && !sideways) return wrong('朝上、朝下说的是开口朝板子的上边、下边，要写中心离左边或右边多远；只指定放哪面的不写朝哪边')
  if (measured && !along.some(name => where[name] !== undefined)) return wrong(`朝${sideways ? '左、右' : '上、下'}的要写中心离${sideways ? '下边或上边' : '左边或右边'}多远`)
  return { facing, ...(layer !== undefined ? { layer } : {}), where }
}

// ---------- 元件放哪面 ----------

const PART = '(?:元器件|元件|器件|零件|贴片)'
const PUT = '(?:放置|摆放|放|摆|贴|装|焊|布)'
const ON = '(?:(顶|正)|底|背|反)(?:面|层)'
// 逐个词拼意思会读反（“底面都可以放”不是只放底面），所以整句对得上才认。
const ONE_SIDE = [
  [`${PART}?(?:只|仅)(?:能)?${PUT}?(?:在|到)?${ON}(?:${PUT}${PART}?)?`, false],
  [`(?:所有|全部)?${PART}?(?:都|全部|一律)${PUT}(?:在|到)?${ON}`, false],
  [`${PART}?不(?:能|可以|要|许|允许)?${PUT}(?:在|到)?${ON}`, true],
  [`${ON}不(?:能|可以|要|许|允许)?${PUT}${PART}?`, true],
].map(([source, refused]) => [new RegExp(`^${source}$`, 'u'), refused])
const TWO_SIDES = new RegExp(`^${PART}?(?:(?:正反|顶底)?(?:两|双)面|正反面|正背面|顶面[和与及,]底面)(?:都)?(?:可以|允许|能|行)?${PUT}?${PART}?$`, 'u')
const SINGLE = new RegExp(`^单面(?:贴片|${PUT}${PART}?)?$`, 'u')

function sidesOf(piece) {
  if (TWO_SIDES.test(piece)) return [1, 2]
  if (SINGLE.test(piece)) return [1]
  for (const [pattern, refused] of ONE_SIDE) {
    const match = pattern.exec(piece)
    if (match) return (match[1] !== undefined) !== refused ? [1] : [2]
  }
  return undefined
}

/** 读整块板的元件放哪面（role: sides），返回 {allowed: [1] | [2] | [1, 2]}。写法不对时带 problem。 */
export function readSidesItem(item) {
  const text = normalize(valueOf(item) ?? item.text).replace(/\s/gu, '').replace(/[,;.]+$/u, '')
  const allowed = sidesOf(text)
  return allowed ? { allowed } : { problem: `“${text}” 说不清是只放一面还是两面都可以放：理由和说明放进 text，别的要求另写一条。${SIDES_FORMAT}` }
}

// ---------- 禁放区 ----------

const KEEPOUT_RULES = read => [
  [POINT, match => read.centers.push([Number(match[2]), Number(match[3])])],
  [at(`(\\d+(?:\\.\\d+)?)(?:${MM})?\\s*x\\s*(\\d+(?:\\.\\d+)?)${MM}(?!\\s*x)`), match => read.sizes.push({ width: Number(match[1]), height: Number(match[2]) })],
  [at(`(?:直径|[φø⌀])\\s*:?\\s*(\\d+(?:\\.\\d+)?)${MM}`), match => read.sizes.push({ diameter: Number(match[1]) })],
  [at('(?:两|双)面|正反面|正背面'), () => read.faces.add(0)],
  [at('(?:(顶|正)|底|背|反)(?:面|层)'), match => read.faces.add(match[1] ? 1 : 2)],
  [at(`(?:都)?(?:不|别)(?:能|可以|可|要|许|允许|准)?\\s*${PUT}(?:有|任何)?\\s*(?:${PART})?|禁止?\\s*${PUT}?\\s*(?:${PART})?\\s*区?域?|中心|圆形|矩形|区域|大小|的|都|[和与及]|[\\s,;:.@]`)],
]

/** 读一条禁放区（role: keepout），返回 {layer?, centers, size}。写法不对时带 problem。 */
export function readKeepoutItem(item) {
  const wrong = problem => ({ problem: `${problem}。${KEEPOUT_FORMAT}` })
  const read = { centers: [], sizes: [], faces: new Set() }
  const unread = scan(normalize(valueOf(item) ?? item.text), KEEPOUT_RULES(read))
  if (unread.length > 0) return wrong(`${quoted(unread)} 不是禁放区的写法：说明放进 text，别的要求另写一条`)
  if (read.sizes.length === 0) return wrong('没有写大小')
  if (read.sizes.length > 1) return wrong('大小写了不止一次：一样大的把中心接着写，不一样的分几条写')
  if (Object.values(read.sizes[0]).some(value => !(value > 0))) return wrong('大小要大于 0')
  if (read.centers.length === 0) return wrong('没有写中心坐标')
  if (read.faces.size > 1) return wrong('写了几个面：两面都不放的写“两面”或不写，两面各有一块的分两条写')
  const [layer] = read.faces
  return { ...(layer ? { layer } : {}), centers: read.centers, size: read.sizes[0] }
}

const READERS = { hole: readHoleItem, place: readPlaceItem, sides: readSidesItem, keepout: readKeepoutItem, relax: readRelaxItem, layers: readLayersItem, labels: readLabelsItem, smt: readSmtItem, panel: readPanelItem }

/** 写进契约之前查 value 的写法。没有问题时返回 undefined。 */
export function valueProblem(item) {
  const problem = isBoardItem(item) ? readBoardItem(item).problem : READERS[item.role]?.(item).problem
  if (problem !== undefined) return problem
  // 放宽是用户的取舍：推出来的不算，还没问过的写成假设，等用户确认
  const loosens = item.role === 'relax' || (item.role === 'labels' && ['all', 'only', 'but'].includes(readLabelsItem(item).rule))
  return loosens && item.source === 'derived' ? '这是放宽要求，要用户同意，不能是推出来的：用户说过的 source 写 user，还没问过的写 assumed' : undefined
}
