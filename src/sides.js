// 元件放在板子的哪一面：契约里怎么写，摆好的板对不对。纯计算，不碰编辑器。
// 契约里用毫米，原点在板子左下角，一律按从顶面看；算出来的换成 mil。
//
// 放哪面：“元件放哪面：只放顶面”或“元件放哪面：两面都可以放”。没写的按只放顶面。
// 禁放区：“底面 20x10mm @ (25,15) 不放元件”，圆的写“底面 直径 10mm @ (25,15) 不放元件”；不写哪面时两面都不放。
// 连接器背面：4 只以上通孔脚的连接器，背面默认整块留空；“J1 背面可以放元件”放开，来源要是 user。
// 开关电源的例外：“U2 的输入电容可以放另一面”，来源要是 user（见 pcb-decap.js）。

const MIL_PER_MM = 1 / 0.0254
const round = value => Math.round(value * 1000) / 1000

export const LAYER_FACE = { 1: '顶面', 2: '底面' }
export const LAYER_SIDE = { 1: 'top', 2: 'bottom' }
export const SIDE_LAYER = { top: 1, bottom: 2 }

const SIDES_FORMAT = '写成“只放顶面”或“两面都可以放”'
const ZONE_FORMAT = '写成“底面 20x10mm @ (25,15) 不放元件”：长x宽和中心（毫米，原点在板子左下角，从顶面看），圆的写“直径 10mm @ (25,15)”'

const plain = text => (text ?? '').replace(/（/gu, '(').replace(/）/gu, ')').replace(/[，、。]/gu, ',').replace(/[；\n]/gu, ';').replace(/：/gu, ':').replace(/[−–—]/gu, '-')
const whole = item => `${plain(item.text)}:${plain(item.value)}`

// 外壳、电池的哪一面不是板子的哪一面。
const FACE = /(?<![壳盒池]的?)(?:(顶|正)|底|背|反)(?:面|层)/u
const PART = '(?:元器件|元件|器件|零件|贴片)'
const TOP = '(?:顶|正)(?:面|层)'
const BOTTOM = '(?:底|背|反)(?:面|层)'

/** 文字里说的是哪一面：1 顶面、2 底面；没说时返回 undefined。 */
export function faceOf(text) {
  const match = FACE.exec(plain(text))
  return match === null ? undefined : match[1] ? 1 : 2
}

// ---------- 放哪面 ----------

const ASKED = new RegExp(`${PART}[^,;:]{0,6}(?:哪一?面|哪一?层)|(?:放置|摆放|贴装|装配)面`, 'u')
const ABOUT = new RegExp(`${ASKED.source}|${PART}[^,;:]{0,8}(?:单面|双面|两面|正反面|正背面|${TOP}|${BOTTOM})|(?:单|双|两)面(?:贴片|贴装|装配|布局|摆放|放)|(?:${TOP}|${BOTTOM})[^,;:]{0,6}${PART}`, 'u')
const NOT_BOTH = /(?:不|别|无需)[^,;:]{0,4}(?:双|两)面/u
const BOTH = new RegExp(`(?:双|两)面|正反面|正背面|${TOP}?[和与及,/]\\s*${BOTTOM}`, 'u')
const ONLY = '(?:只|仅|都|全部?|一律)[^,;:]{0,6}'
const ONLY_TOP = new RegExp(`单面|${ONLY}${TOP}|(?:不|别)[^,;:]{0,6}${BOTTOM}|${BOTTOM}[^,;:]{0,3}(?:不|别)|^\\s*${TOP}\\s*$`, 'u')
const ONLY_BOTTOM = new RegExp(`${ONLY}${BOTTOM}|(?:不|别)[^,;:]{0,6}${TOP}|${TOP}[^,;:]{0,3}(?:不|别)|^\\s*${BOTTOM}\\s*$`, 'u')

function readAllowed(text) {
  if (NOT_BOTH.test(text)) return [1]
  if (BOTH.test(text)) return [1, 2]
  const top = ONLY_TOP.test(text)
  const bottom = ONLY_BOTTOM.test(text)
  return top === bottom ? undefined : top ? [1] : [2]
}

/** 这条约束说的是整块板的元件放哪面时，返回 {allowed}；问了没答清楚时是 {}；说的是别的返回 undefined。 */
function readPolicy(item) {
  if (item.kind !== 'mechanical' && item.kind !== 'manufacturing') return undefined
  const text = plain(item.text)
  const value = plain(item.value).trim()
  if (!ABOUT.test(text) || isZoneItem(item)) return undefined
  const allowed = value === '' ? readAllowed(text) : readAllowed(value) ?? readAllowed(text)
  if (allowed !== undefined) return { allowed }
  return ASKED.test(text) ? {} : undefined
}

/** 这条约束已经由这个文件读了，别的地方不用再当成连接器、板框去认。 */
export const isSideItem = item => backRef(item) !== undefined || isZoneItem(item) || readPolicy(item) !== undefined || waivedRef(item) !== undefined

// ---------- 禁放区 ----------

const FORBID = new RegExp(`禁放|禁布|禁止(?:放|摆|贴|布)|(?:不|别)(?:能|可以|可|要|许|允许|准)?(?:放|摆|贴|装|布)(?:置|有|任何)?\\s*${PART}`, 'u')
const POINT = /\(\s*(-?\d+(?:\.\d+)?)\s*(?:mm|毫米)?\s*,\s*(-?\d+(?:\.\d+)?)\s*(?:mm|毫米)?\s*\)/giu
const BOX = /(\d+(?:\.\d+)?)\s*(?:mm|毫米)?\s*[x×*]\s*(\d+(?:\.\d+)?)\s*(?:mm|毫米)/iu
const DIAMETER = /(?:直径|[φΦø⌀])\s*:?\s*(\d+(?:\.\d+)?)\s*(?:mm|毫米)?/iu
const HOLE = /(?:安装|螺丝|螺钉|固定)孔/u

/** 专讲“某一块地方不放元件”的 mechanical 约束。只说了附近几毫米、没说哪面也没坐标的不算，程序不认。 */
export function isZoneItem(item) {
  const text = whole(item)
  if (item.kind !== 'mechanical' || HOLE.test(text) || !FORBID.test(text)) return false
  return text.search(POINT) >= 0 || (FACE.test(text) && /\d/u.test(text))
}

function readZones(item, size) {
  const text = whole(item)
  const centers = [...text.matchAll(POINT)].map(match => [Number(match[1]) * MIL_PER_MM, Number(match[2]) * MIL_PER_MM])
  const rest = text.replace(POINT, ' ')
  const box = BOX.exec(rest)
  const diameter = box ? undefined : Number(DIAMETER.exec(rest)?.[1])
  const [w, h] = box ? [Number(box[1]), Number(box[2])] : [diameter, diameter]
  if (centers.length === 0 || !(w > 0) || !(h > 0)) return { problem: `禁放区要写大小和中心，${ZONE_FORMAT}` }
  const both = BOTH.test(text)
  const layer = both ? undefined : faceOf(text)
  const zones = centers.map(([x, y], index) => {
    const [a, b] = [(w * MIL_PER_MM) / 2, (h * MIL_PER_MM) / 2]
    return { id: `禁放区 ${item.id}${centers.length > 1 ? ` 第 ${index + 1} 块` : ''}`, constraint: item.id, ...(layer ? { layer } : {}), box: [x - a, y - b, x + a, y + b].map(round), ...(box ? {} : { circle: { x: round(x), y: round(y), r: round(a) } }) }
  })
  const outside = size && zones.find(zone => zone.box[2] <= 0 || zone.box[3] <= 0 || zone.box[0] >= size.width || zone.box[1] >= size.height)
  return outside ? { problem: `${outside.id}整块在板子外面` } : { zones }
}

// ---------- 开关电源输入电容的例外 ----------

// 契约文字里的位号有三种写法，按顺序认，前一种认到了就不看后一种：
// 1. 短位号（U2、USB1）。“SY8088（U2）的输入电容”要认出 U2，不能认成前面的型号。
// 2. 用户的原理图里按页编号的 J1001，和带下划线的 CN_J1（要整段认，不能只认出里面的 J1）。
// 3. 别的带数字的词，如 CN1001。型号、网络名也长这样，只用来兜底。
const word = body => `(?<![A-Za-z0-9_])(?:${body})(?![A-Za-z0-9_])`
const shortRef = letters => word(`[A-Z]{1,${letters}}\\d{1,3}`)
const USER_REF = word('[A-Z][1-9]\\d{3}|[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+')
const ANY_REF = word('(?=[A-Za-z]*\\d)[A-Za-z][A-Za-z0-9]*')
/** 像是板上器件的位号（前两种写法）。型号不算：“CR2032 电池贴在背面”说的不是板上的器件。 */
export const REF_TEXT = `${shortRef(3)}|${USER_REF}`
const inTurn = (refs, tail) => { const rules = refs.map(ref => new RegExp(`(${ref})${tail}`, 'u')); return (text) => { for (const rule of rules) { const match = rule.exec(text); if (match !== null) return match } return null } }

const findWaive = inTurn([shortRef(3), USER_REF, ANY_REF], '[^;:]{0,16}电容[^;]{0,16}(?:另一面|对面|不同面|顶面|底面|背面|反面)')
// 说的是放宽（“可以放另一面”），不是指定（“放底面”）。
const LOOSEN = /另一面|对面|不同面|(?:可以|允许|能)[^;]{0,12}(?:顶面|底面|背面|反面)/u

function waivedRef(item) {
  const match = findWaive(whole(item))
  if (match === null || /(?:不|别|禁)[^,;:]{0,6}(?:放|在|用)/u.test(match[0])) return undefined
  return /^[A-Z]{1,3}\d{1,3}$/u.test(match[1]) || LOOSEN.test(match[0]) ? match[1] : undefined
}

// ---------- 连接器背面 ----------

const findBack = inTurn([shortRef(5), USER_REF, ANY_REF], '[^,;:]{0,4}(?:背面|反面|另一面|对面)[^,;:]{0,4}(?:可以|允许|能)[^,;:]{0,4}(?:放|摆|贴)')
const backRef = (item) => {
  const match = findBack(whole(item))
  return match === null || /不(?:可以|允许|能)/u.test(match[0]) ? undefined : match[1]
}
const CONNECTOR = /^(?:J|CN|CON|RJ|USB|TYPEC|HDR|JTAG|SWD|XS|XP|P|CARD)\d/iu
const CONNECTOR_FOOTPRINT = /^(?:HDR|CONN|RJ45|USB|TERM)[-_]/iu
const BACK_PINS = 4 // 通孔脚达到这么多的连接器，背面要留给焊接和返修

/**
 * 契约里关于正反面的要求。size 是板子尺寸（mil），用来查禁放区在不在板上。
 * 返回 {allowed: [1] | [1, 2] | [2], from?: 约束编号, zones: [{id, constraint, layer?, box, circle?}],
 * waived: {位号: 约束编号}, backs: {位号: 约束编号}（背面可以放元件的连接器）, problems: [{id, text, reason}]}。
 */
export function boardSides(contract, size) {
  const out = { allowed: [1], zones: [], waived: {}, backs: {}, problems: [] }
  for (const item of Object.values(contract.items)) {
    if (item.role !== undefined && item.role !== 'other') continue // 板框、安装孔、固定位置各有各的读法
    const fail = reason => out.problems.push({ id: item.id, text: `${item.text}${item.value !== undefined ? `：${item.value}` : ''}`, reason })
    const back = backRef(item)
    if (back !== undefined) {
      if (item.source === 'user') out.backs[back] = item.id
      continue
    }
    const ref = waivedRef(item)
    if (ref !== undefined) {
      // 例外只能由用户同意；Agent 推出来的、替用户假设的不算。
      if (item.source === 'user') out.waived[ref] = item.id
      continue
    }
    if (isZoneItem(item)) {
      const { zones, problem } = readZones(item, size)
      if (problem !== undefined) fail(problem)
      else out.zones.push(...zones)
      continue
    }
    const policy = readPolicy(item)
    if (policy === undefined) continue
    if (policy.allowed === undefined) fail(`元件放哪面认不出来，${SIDES_FORMAT}`)
    else if (out.from !== undefined && String(out.allowed) !== String(policy.allowed)) fail(`和 ${out.from} 说的元件放哪面不一样，只留一条`)
    else { out.allowed = policy.allowed; out.from = item.id }
  }
  return out
}

/** 允许放哪面，写给人看的。 */
export const allowedText = allowed => (allowed.length > 1 ? '两面都可以放' : `只放${LAYER_FACE[allowed[0]]}`)

/** 核对每个器件放的面契约许不许、有没有进禁放区。assigned 是契约指定了面的器件（见 fixed.js 的 assignPorts）。 */
export function checkSides(board, { allowed, from, zones, backs = {} }, assigned = []) {
  const issues = []
  const wrong = board.comps.filter(({ ref, layer = 1 }) => !allowed.includes(layer) && !assigned.some(port => port.ref === ref && port.layer === layer))
  if (wrong.length > 0) {
    const other = allowed[0] === 1 ? '底面' : '顶面'
    issues.push({ kind: 'side_not_allowed', message: `${wrong.map(comp => comp.ref).join('、')} 放在${other}，契约${from ? ` ${from} ` : '没写元件放哪面，按'}${allowedText(allowed)}${from ? '' : '算'}：挪到${LAYER_FACE[allowed[0]]}。放不下就停下来告诉用户，由用户选加大板子还是改成两面放，用 contract revise 改契约，不要自己改` })
  }
  const inside = (zone, [x0, y0, x1, y1]) => (zone.circle
    ? Math.hypot(Math.max(x0 - zone.circle.x, 0, zone.circle.x - x1), Math.max(y0 - zone.circle.y, 0, zone.circle.y - y1)) < zone.circle.r - 0.15
    : Math.min(Math.min(x1, zone.box[2]) - Math.max(x0, zone.box[0]), Math.min(y1, zone.box[3]) - Math.max(y0, zone.box[1])) > 0.15)
  for (const zone of zones) {
    const where = `${zone.id}（${zone.layer ? LAYER_FACE[zone.layer] : '两面'}，[${zone.box.map(round).join(', ')}]）`
    for (const comp of board.comps) {
      const { ref, layer = 1 } = comp
      if (zone.layer === undefined || zone.layer === layer) {
        if (inside(zone, comp.box)) issues.push({ kind: 'side_zone', message: `${ref} 的外框进了${where}：挪开，这块地方是契约定的` })
        continue
      }
      // 放在另一面的通孔器件，引脚会从这一面穿出来。
      const pin = board.pads.find(pad => pad.ref === ref && pad.layer === 12 && inside(zone, [pad.x - pad.w / 2, pad.y - pad.h / 2, pad.x + pad.w / 2, pad.y + pad.h / 2]))
      if (pin) issues.push({ kind: 'side_zone', message: `${ref} 放在${LAYER_FACE[layer]}，通孔脚 ${pin.id} 会穿到${where}里：挪开` })
    }
  }
  // 通孔脚多的连接器，背面整块留空：引脚要在背面焊接、返修。
  for (const jack of board.comps) {
    if (backs[jack.ref] !== undefined || !(CONNECTOR.test(jack.ref) || CONNECTOR_FOOTPRINT.test(jack.footprint ?? ''))) continue
    if (board.pads.filter(pad => pad.ref === jack.ref && pad.layer === 12).length < BACK_PINS) continue
    const [x0, y0, x1, y1] = jack.box
    const behind = board.comps.filter(({ layer = 1, box }) => layer !== (jack.layer ?? 1) && Math.min(Math.min(x1, box[2]) - Math.max(x0, box[0]), Math.min(y1, box[3]) - Math.max(y0, box[1])) > 0.15)
    if (behind.length > 0) issues.push({ kind: 'connector_back', message: `${behind.map(comp => comp.ref).join('、')} 在连接器 ${jack.ref} 的背面：通孔脚要在这一面焊接和返修，${jack.ref} 的外框背面整块留空。实在放不下就告诉用户，用户同意后用 contract revise 记一条“${jack.ref} 背面可以放元件”（role 写 other、来源 user）` })
  }
  return issues
}

/** 契约的禁放区在编辑器里有没有对应的禁止元件区域。regions 是读回的 [{layer, box}]。 */
export function missingZones(zones, regions) {
  return zones.filter(zone => !regions.some(region => region.layer === (zone.layer ?? 12) && region.box.every((value, index) => Math.abs(value - zone.box[index]) <= 3)))
    .map(zone => ({ kind: 'zone_missing', message: `契约的${zone.id} [${zone.box.map(round).join(', ')}] 在编辑器里没有对应的禁止元件区域` }))
}

const HEIGHT = /限高|净高|(?:元器件|元件|器件|零件)[^,;:]{0,6}高(?:度)?|高度?[^,;:]{0,4}(?:不超过|不能超过|小于|低于|以内|以下|≤|<)/u

/** 契约里限制元件高度的要求。程序没有元件高度的数据，查不了，交付时原样列出来请用户核对。 */
export const heightLimits = contract => Object.values(contract.items).filter(item => item.kind === 'mechanical' && HEIGHT.test(whole(item))).map(item => `${item.id} ${item.text}${item.value !== undefined ? `：${item.value}` : ''}`)
