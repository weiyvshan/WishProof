// 程序把板子认成了多大：拆完约束、确认假设、改了结构约束时念给用户听，认错了一眼能看出来。
// check 是提醒，不拦：可能标错了 role，或者数字和用户刚说的对不上。从文字里认意思会有认错的，所以只提醒。
import { tierOf } from './assembly.js'
import { limitIn, normalize, readBoardItem } from './board-value.js'
import { boardOutline } from './outline.js'
import { isBoardItem } from './roles.js'
import { readHoleItem, readKeepoutItem, readPlaceItem, readSidesItem } from './place-value.js'
import { REF_TEXT, faceOf, facesOf, forbidsParts, isSideItem, isZoneItem, readPolicy, saysRelax } from './sides.js'

const show = mil => Math.round(mil * 0.0254 * 100) / 100
const whole = item => `${item.text}${item.value !== undefined ? `：${item.value}` : ''}`

// ---------- 数字和原话 ----------

const DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
/** “五”“三十”“一百二十”“一百五”“四点五”换成数；读不懂的返回 NaN。 */
function chineseNumber(word) {
  const [integer, decimal] = word.split('点')
  let total = 0
  let digit
  let unit = 1
  for (const char of integer) {
    if (char === '十' || char === '百') { unit = char === '十' ? 10 : 100; total += (digit ?? 1) * unit; digit = undefined } else digit = DIGITS[char]
  }
  // “一百五”是 150，“一百零五”是 105
  if (digit !== undefined) total += digit * (unit === 100 && !/[零〇]/u.test(integer) ? 10 : 1)
  return Number(`${total}${decimal ? `.${[...decimal].map(char => DIGITS[char]).join('')}` : ''}`)
}

const UNITS = { mm: 1, 毫米: 1, cm: 10, 厘米: 10, 公分: 10, 分米: 100, 米: 1000, mil: 0.0254, inch: 25.4, in: 25.4, 英寸: 25.4, 寸: 25.4 }
const NUM = '(\\d+(?:\\.\\d+)?)'
const UNIT = '(mm|毫米|cm|厘米|公分|分米|米|mil|inch|in\\b|英寸|寸)?(半)?'
const PAIR = new RegExp(`${NUM}\\s*${UNIT}\\s*(?:x|乘以?|by)\\s*${NUM}\\s*${UNIT}`, 'giu')
const SINGLE = new RegExp(`(半径|radius)?[^\\d,;]{0,3}?${NUM}\\s*${UNIT}\\s*([a-zA-ZΩ%°℃颗个块片层路只条种串节位针脚版寸倍次秒天元]?)`, 'giu')

/**
 * 原话里说到的长度，换成毫米：pairs 是“长乘宽”，singles 是单独说的。
 * 不带单位的数只有两位以上、后面没跟别的单位时才算（“宽一点，50”）。
 */
function lengthsIn(words) {
  const text = normalize(words).replace(/[零〇一二两三四五六七八九十百]+(?:点[零〇一二三四五六七八九]+)?/gu, word => String(chineseNumber(word)))
  const [pairs, singles] = [[], []]
  const mm = (value, unit, half) => (Number(value) + (half ? 0.5 : 0)) * UNITS[unit?.toLowerCase() ?? 'mm']
  const rest = text.replace(PAIR, (_, a, unitA, halfA, b, unitB, halfB) => { pairs.push([mm(a, unitA ?? unitB, halfA), mm(b, unitB ?? unitA, halfB)]); return ' ; ' })
  for (const [, radius, value, unit, half, after] of rest.matchAll(SINGLE)) if (unit || (Number(value) >= 10 && !after)) singles.push(mm(value, unit, half) * (radius ? 2 : 1))
  return { pairs, singles }
}

const same = (a, b) => Math.abs(a - b) <= b * 0.005
const samePair = ([a, b], [c, d]) => (same(a, c) && same(b, d)) || (same(b, c) && same(a, d))

/** 写的大小和用户刚说的对不对得上：对得上返回 undefined。old 是改之前的大小，没有时是第一次定。 */
function mismatch(box, words, old, wish) {
  const { pairs, singles } = lengthsIn(words)
  const said = old ? pairs.filter(pair => !samePair(pair, old)) : pairs // “从 50x30 改成长 60”里的 50x30 是引用
  if (said.some(pair => samePair(pair, box))) return undefined
  const known = [...singles]
  if (old) {
    // 只说了一边的，另一边照旧；说的是加减多少的，算出来也算
    known.push(...old)
    if (/加|增|减|缩|多|少|短|窄/u.test(words)) known.push(...singles.flatMap(value => old.flatMap(edge => [edge + value, edge - value])))
  } else {
    known.push(...pairs.flat())
    if (wish !== undefined) { const before = lengthsIn(wish); known.push(...before.pairs.flat(), ...before.singles) }
  }
  const missing = [...new Set(box)].filter(value => !known.some(number => same(number, value)))
  if (missing.length === 0) return undefined
  const text = pair => pair.map(value => Math.round(value * 100) / 100).join(' × ')
  return old && said.length > 0 ? `写的是 ${text(box)} mm，用户说的是 ${said.map(text).join('、')} mm：请用户核对` : `写的是用户说的，但用户的话里没找到 ${missing.join('、')}：请用户核对`
}

// ---------- 标得像不像 ----------

// 去掉这些字以后什么都不剩的，内容说的就是这块板或板框的一部分：“板子尺寸”“四角圆角”“板内开槽”。
const LABEL = /矩形|长方形|正方形|方形|圆形|圆板|整块|整体|整板|单板|电路板|线路板|板框|板子|板内|这块|本板|板|外形|轮廓|形状|尺寸|大小|规格|要求|长\s*[和乘x]?\s*宽|宽度|长度|直径|上限|下限|限制|最大|最小|不(?:能|可|得)?(?:超过|大于|小于)|倒?圆角|倒角|切角|缺口|豁口|开槽|挖槽|挖空|镂空|[左右][上下]角?|[上下左右](?:边|侧)|四个?角|四周|中间|的|为|是|和|有|\b(?:pcb|board|size|dimensions?|outline|shape|overall|max|min)\b|[\s,;:.]/giu
const bare = item => normalize(item.text).replace(/\([^)]*\)/gu, ' ')
const namesBoard = item => /板|圆角|倒角|切角|缺口|豁口|开槽|挖槽|挖空|镂空|外形|尺寸|大小|\b(?:pcb|board)\b/iu.test(item.text) && bare(item).replace(LABEL, '') === ''
/** 标了 other，读起来却是板框：内容说的是板子，取值又正好是板框的写法（或只写了是什么形状）。 */
const readsAsBoard = (item) => {
  if (item.value !== undefined && !namesBoard(item)) return false
  return ['board', 'board_detail', 'board_limit'].some(role => readBoardItem({ ...item, role }).problem === undefined) || /^\s*(?:圆形|圆的)\s*$/u.test(item.value ?? '')
}
// 标了 board，内容的中心词却是别的东西：“OLED 屏尺寸”。“屏幕驱动板尺寸”说的还是板子。
const OTHER_THING = /(?:屏幕?|OLED|LCD|显示器|外壳|壳子?|壳体|机壳|盒子?|内腔|电池|电芯|底板|面板|盖板|载板|核心板|底座|支架|摄像头|拼板|标签|\b(?:display|screen|enclosure|case|battery|panel))\s*(?:的|内部?)?\s*(?:尺寸|大小|外形|规格|轮廓|形状|size|dimensions?)?\s*$/iu
// 说到了板子的形状：“圆形呼吸灯板”。形状词后面跟着别的东西的（“圆形屏幕驱动板”）不算。
const SHAPED = /(圆形|圆角|倒角|椭圆|异形|异型|不规则|心形|星形|[三五六七八多]边形|[LTU]\s*形)([^,;:]{0,8}?)(?<![面盖背挡隔底能池])板(?!厂|载|级|材|厚|上|间|端)|圆板|圆盘|板子?(?:做成|是|要)?(圆的|圆形|异形|异型)|\b(?:round|circular|oval|hexagonal)\s+(?:\w+\s+){0,2}(?:pcb|board)\b/iu
const SHAPED_THING = /屏|键|钮|电池|太阳能|排针|接头|表盘|孔|窗|灯圈|灯环|线圈|连接器|接口|壳/u

// 标了 other，说的却是安装孔，或某个器件固定在哪、放哪面：程序不会照着做。
const HOLE = /(?:安装|螺丝|螺钉|固定|定位)(?:过)?孔|\bM\d+(?:\.\d+)?\s*的?\s*(?:过)?孔|mounting\s*holes?/iu
const NO_HOLE = /(?:不要|不用|不需要|不打|不开|不设|不做|不钻|不留|没有|无)[^,;]{0,6}孔|孔\s*:\s*(?:不要|不用|不需要|不打|不开|不设|不做|不留|无|没有)|孔[^,;]{0,6}(?:周围|附近|旁边)|不放|禁放/u
const CASE = /外壳|机壳|壳体|壳子|面板|底板|支架/u
const DEVICE = new RegExp(`接口|连接器|插座|母座|公座|插口|端子|排针|排母|开关|按键|按钮|旋钮|USB|Type-?C|RJ-?\\d+|HDMI|SD\\s?卡|[座口](?:$|[\\s,;:(在朝离中装放靠位])|电感|电容|电阻|芯片|模块|模组|传感器|指示灯|LED|数码管|二极管|三极管|蜂鸣器|晶振|天线|${REF_TEXT}`, 'iu')
const FACE = /(?<!不[^,;:]{0,3})(?:放|装|摆|贴|焊|在|位于)(?:在|到|置在|置于)?\s*板?子?的?(?:顶|正|底|背|反)(?:面|层)/u
const EDGE = /朝\s*[左右上下]|(?:在|位于|靠|贴|放)\s*板?子?的?[左右上下](?:侧|边|方)|^板?子?的?[左右上下](?:侧|边)/u
const FROM = /(?:距离|离|距)\s*板?子?([左右上下])(?:板边|边缘|侧|边)?\s*\d/gu

/** 写得像安装孔的返回 'hole'，像固定位置的返回 'place'，放在板子中间又指定了面的返回 'face'；像禁放区、整块板放哪面的返回 'keepout'、'sides'。 */
function readsAsPlace(item) {
  const text = normalize(whole(item))
  if (isZoneItem(item)) return 'keepout'
  if (forbidsParts(text) && readSidesItem({ text: item.text }).allowed === undefined) return HOLE.test(text) || facesOf(text).length === 0 ? undefined : 'keepout'
  if (readPolicy(item) !== undefined) return 'sides'
  if (HOLE.test(text)) return NO_HOLE.test(text) || CASE.test(text) ? undefined : 'hole'
  if (!DEVICE.test(text.replace(/[缺豁]口/gu, ' ')) || isSideItem(item) || CASE.test(normalize(item.text))) return undefined
  if (item.value !== undefined && readPlaceItem(item).problem === undefined) return 'place'
  const faced = FACE.test(text)
  if (EDGE.test(text) || EDGE.test(normalize(item.value))) return 'place'
  // 两个方向都给了位置、没说贴哪边的，是放在板子中间：位置写成 other 是对的
  const from = new Set([...text.matchAll(FROM)].map(match => ('左右'.includes(match[1]) ? 'x' : 'y')))
  if (/\(\s*-?\d/u.test(text) || /正中|中间|中央/u.test(text) || from.size > 1) return faced ? 'face' : undefined
  return faced || from.size > 0 ? 'place' : undefined
}
const PLACE_HINT = {
  keepout: '像在说禁放区，标的却是 other，程序不会照它让开：是的话 role 改成 keepout，value 写哪一面、大小和中心',
  sides: '像在说整块板的元件放哪面，标的却是 other，程序不会照它做：是的话 role 改成 sides',
  hole: '像在说安装孔，标的却是 other，程序不会照它打孔：是的话 role 改成 hole，value 写孔径和每个孔的坐标',
  place: '像在说器件固定在哪，标的却是 other，程序不会照它做：是的话 role 改成 place',
  face: '里写了放哪一面，程序不会照它做：放哪面另写一条 role 为 place 的，value 只写“放底面”或“放顶面”',
}

// 制造要求和放宽没标对 role 的：程序不会照它做。
const MAKING_HINT = {
  relax: ['mechanical', '像在说放宽（背面放元件、输入电容放另一面）'],
  labels: ['manufacturing', '像在说位号不印'],
  smt: ['manufacturing', '像在说贴片用哪一种'],
  panel: ['manufacturing', '像在说拼板'],
  layers: ['manufacturing', '像在说层数'],
}
/** 写得像哪一种，标对了的返回 undefined。roles 是契约里已经有的。 */
function readsAsMaking(item, roles) {
  if (item.role !== undefined && item.role !== 'other') return undefined
  const text = whole(item)
  if (saysRelax(item)) return 'relax'
  // “位号要印，不印 logo”说的不是位号不印
  if (/位号[^,;，；。]{0,14}(?:不[^,:]{0,3}印|省略|省掉|隐藏|不显示)|不印位号/u.test(text)) return 'labels'
  if (!roles.has('smt') && tierOf(text) !== undefined && !/型\s*(?:贴片)?\s*(?:USB|Type|LED|[座口]|连接器|母座)/iu.test(text)) return 'smt'
  if (!roles.has('panel') && ['manufacturing', 'cost'].includes(item.kind) && /拼板|拼版|工艺边/u.test(text)) return 'panel'
  return !roles.has('layers') && item.kind === 'manufacturing' && /^层数|[一二两四六八\d]\s*层板|^[一二两四六八\d]\s*层$/u.test(normalize(text)) ? 'layers' : undefined
}

/** 安装孔、固定位置照 value 做，内容里另外说了的程序不会做：说出来。 */
function onlyInText(item) {
  // 去掉“不需要接地”“无避让要求”这类说不要的
  const text = normalize(item.text).replace(/(?:不|无|免|非|别|勿)[^,;()]{0,6}(?:接地|镀铜|沉铜|金属化|避让)/gu, ' ')
  if (item.role === 'hole') {
    const { points, plated, clear, face } = readHoleItem(item)
    if (points === undefined) return undefined
    if (plated === undefined && /接地|镀铜|沉铜|金属化|(?:连?接)\s*(?:到|至)?\s*(?:[a-z_+]|金属|外壳|机壳|壳|大地|保护地)/iu.test(text)) return '接地、接网络'
    if (face === undefined && /(?:只|仅)[^,;]{0,4}(?:顶|正|底|背|反)(?:面|层)/u.test(text)) return '只避让一面'
    if (plated === undefined && clear === undefined && /避让/u.test(text)) return '避让'
    const count = /(?<!各|每[^,;]{0,3})(\d+|[一二两三四五六七八])\s*(?:个|只|处)(?!角)/u.exec(text)?.[1] ?? (/四个?角/u.test(text) ? '四' : undefined)
    const wanted = count === undefined ? undefined : /\d/u.test(count) ? Number(count) : DIGITS[count]
    return wanted !== undefined && wanted !== points.length ? `${wanted} 个孔（坐标有 ${points.length} 个）` : undefined
  }
  if (item.role === 'keepout') {
    const { layer, problem } = readKeepoutItem(item)
    const faces = facesOf(text)
    if (problem !== undefined || faces.length === 0) return undefined
    if (layer === undefined) return faces.length === 1 ? '放哪一面' : undefined
    return !faces.includes(layer) ? '另一面' : faces.length > 1 && /(?:两|双|反)面都?不/u.test(text) ? '两面都不放' : undefined
  }
  if (item.role === 'sides') {
    if (readSidesItem(item).problem !== undefined) return undefined
    const said = readPolicy({ ...item, value: undefined })?.allowed
    return said !== undefined && String(said) !== String(readSidesItem(item).allowed) ? '另一种放法' : undefined
  }
  if (item.role !== 'place') return undefined
  const { layer, facing, where, problem } = readPlaceItem(item)
  if (problem !== undefined) return undefined
  const face = faceOf(text)
  if (face !== undefined && face !== layer) return layer === undefined ? '放哪一面' : '另一面'
  const side = /朝\s*([左右上下])|(?:在|位于|靠)\s*板?子?的?([左右上下])(?:侧|边)/u.exec(text)
  const said = side && { 左: 'left', 右: 'right', 上: 'up', 下: 'down' }[side[1] ?? side[2]]
  if (said && said !== facing) return facing === undefined ? '朝哪边' : '另一个方向'
  return Object.keys(where ?? {}).length === 0 && (/\(\s*-?\d/u.test(text) || /[xy]\s*=\s*-?\d/iu.test(text) || text.search(FROM) !== -1) || (/[xy]\s*=\s*-?\d|端面/iu.test(text) && where?.x === undefined && where?.y === undefined) ? '位置' : undefined
}

/**
 * @param {object} contract
 * @param {{words?: string, before?: object}} [event] words 是用户刚说的话，before 是改之前的契约。
 *   两样都只在用户刚说完时给：数字当场核对一次，大小没变就不再问。
 * @returns {{id: string, says: string, source: string, check?: string[]} | undefined} 读不出板子大小时返回 undefined（原因在 mechanicalBlock 里）
 */
export function boardReading(contract, { words, before } = {}) {
  const items = Object.values(contract.items)
  const { size, shape, unsupported } = boardOutline(contract)
  if (size === undefined) return undefined
  const board = contract.items[size.id]
  const check = []
  const box = [show(size.width), show(size.height)]
  const last = before && boardOutline(before).size
  const old = last && [show(last.width), show(last.height)]
  const heading = bare(board).split(/[,;]/u)[0]
  // 结构图转来的尺寸不会出现在话里，除非用户又说了一个大小
  const drawn = /DXF|结构图/iu.test(board.text) && words !== undefined && lengthsIn(words).pairs.length === 0
  if (words !== undefined && board.source === 'user' && !drawn && String(old) !== String(box)) {
    const why = mismatch(box, words, old, before && contract.wish)
    if (why) check.push(`${board.id} ${why}`)
  }
  const odd = unsupported.find(entry => entry.id === board.id)
  if (odd) check.push(`${board.id}（${odd.text}）${odd.reason.split('。')[0]}`)
  const thing = OTHER_THING.exec(heading)
  if (thing) check.push(`${board.id} 标的是整块板，内容写的却是“${board.text}”：请用户确认说的是不是这块板`)
  else if (limitIn(heading.replace(/最小系统/gu, '')) !== undefined && !items.some(item => item.role === 'board_limit')) check.push(`${board.id}“${board.text}”像是上限或下限，标的却是定下来的大小：请用户确认板子就做 ${box.join(' × ')} mm`)
  const roles = new Set(items.map(item => item.role))
  const faced = item => items.some(other => other.role === 'place' && readPlaceItem(other).layer !== undefined && item.text.includes(other.text))
  const making = new Map(items.map(item => [item.id, readsAsMaking(item, roles)]))
  for (const item of items) {
    const role = making.get(item.id)
    if (role === undefined) continue
    const [kind, what] = MAKING_HINT[role]
    check.push(`${item.id}（${whole(item)}）${what}，程序不会照它做：是的话${item.kind === kind ? ` role 改成 ${role}` : `另写一条 ${kind} 约束，role 写 ${role}`}`)
  }
  for (const item of items) if (item.kind !== 'mechanical' || making.get(item.id) !== undefined) continue
    else if (item.role === 'other' && readsAsBoard(item)) check.push(`${item.id}（${whole(item)}）像在说板框，标的却是 other，程序不会照它画：请用户确认，是的话改 role`)
    else if (item.role === 'other' && readsAsPlace(item) === 'face' && faced(item)) continue // 放哪面已经另写了 place
    else if (item.role === 'other' && readsAsPlace(item)) check.push(`${item.id}（${whole(item)}）${PLACE_HINT[readsAsPlace(item)]}`)
  if (shape === undefined && !odd) {
    // 许愿的原话只在刚拆完约束时比：用户后来改主意了，原话不会跟着变
    const spoken = [...(words !== undefined && before === undefined ? [['用户许愿时说', contract.wish ?? '']] : []), [`${board.id} 说`, board.text], ...items.filter(item => item.kind !== 'mechanical').map(item => [`${item.id} 说`, whole(item)])]
    const found = spoken.map(([who, text]) => [who, SHAPED.exec(normalize(text))]).find(([, match]) => match && !SHAPED_THING.test(match[2] ?? ''))
    if (found) check.push(`${found[0]}“${found[1][0]}”，但契约里的板子是普通矩形：请用户确认板子的形状`)
    else {
      const part = /圆角|倒角|缺口|开槽|挖空/u.exec(board.text.replace(/(?:不要|不做|不用|没有|无|不)\s*(?:倒?圆角|倒角|缺口|开槽|挖空)/gu, ''))
      if (part) check.push(`${board.id} 的内容提到“${part[0]}”，取值里没有：请用户确认要不要`)
    }
  }
  const fixed = items.filter(item => item.role !== undefined && item.role !== 'other' && (!isBoardItem(item) || item.role === 'board_limit'))
  // 写在别的类别里的“双面贴片”：程序只认 role 为 sides 的那条
  const allowed = readSidesItem(items.find(item => item.role === 'sides') ?? { text: '只放顶面' }).allowed
  for (const item of items) {
    const said = item.kind === 'mechanical' ? undefined : readPolicy(item)?.allowed
    if (said && String(said) !== String(allowed)) check.push(`${item.id}（${whole(item)}）说的元件放哪面，和契约里 role 为 sides 的那条对不上（没有那条时按只放顶面）：请用户确认`)
  }
  for (const item of fixed) {
    const whose = normalize(item.text)
    if (item.role === 'sides' && DEVICE.test(whose) && !/元件|器件|整块|整板|贴片/u.test(whose)) check.push(`${item.id}（${whole(item)}）标的是整块板的元件放哪面，内容说的却像某个器件：是的话 role 改成 place`)
    if (item.role === 'place' && (/^(?:所有|全部|整块板的?)?(?:元器件|元件|器件)/u.test(whose) || readPolicy({ ...item, value: undefined }) !== undefined)) check.push(`${item.id}（${whole(item)}）标的是某个器件，内容说的却像整块板的元件：是的话 role 改成 sides`)
    const lost = onlyInText(item)
    if (lost) check.push(`${item.id} 的内容里写了${lost}（“${item.text}”），和取值对不上，程序只照取值做：请用户确认，要的话写进取值`)
  }
  const parts = [board, ...[...new Set(shape?.ids ?? [])].filter(id => id !== board.id).map(id => contract.items[id])]
  return {
    id: board.id,
    says: `板子尺寸：${box.join(' × ')} mm${shape ? `，不是普通矩形（${parts.map(whole).join('；')}）` : bare(board).replace(LABEL, '') === '' ? '' : `（契约里写的是“${board.text}”）`}${fixed.length > 0 ? `。别的要求：${fixed.map(whole).join('；')}` : ''}`,
    source: board.confirmedBy !== undefined ? '用户确认过的' : { user: '用户说的', derived: '推出来的', assumed: '假设，等用户确认' }[board.source],
    ...(check.length > 0 ? { check } : {}),
  }
}
