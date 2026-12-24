// 模块库里一个模块的格式（library/<id>/module.json）和校验。只处理数据，不读写文件，不碰编辑器。
//
// 问题分两类：errors 是数据本身不成立，不能存；gaps 是内容还缺，可以存成草稿，但不能批准。
// 芯片的引脚有没有写全，这里查不了：模块里没有芯片的完整引脚表，要拿原网表和立创符号核对。
import { createHash } from 'node:crypto'
import { evaluate, ExprError } from './expr.js'
import { CIRCUIT_SCHEMA, NET_KINDS } from './circuit-schema.js'

/** 状态：草稿、可用、停用。 */
export const MODULE_STATUS = ['draft', 'usable', 'retired']
/** 可信度，从低到高：仅参考、来源做过实物、已打样、已实测。后两级只算自己用这个模块做的板。 */
export const MODULE_TRUST = ['reference', 'source_built', 'prototyped', 'measured']
export const CATEGORIES = ['取电', '充电', '降压', '线性稳压', '主控', '传感器', '通信', '保护', '按键']
/** 传感器测什么。同样是传感器，六轴测不了温湿度，挑模块时要分开。 */
export const MEASURES = ['温度', '湿度', '加速度', '角速度', '磁场', '气压', '光照', '气体', '距离', '电流']
/** 注意事项在哪一步要用上：挑模块、选型和原理图、布局布线、交付（下单、固件、样板实测）。 */
export const NOTE_STAGES = ['choose', 'circuit', 'layout', 'deliver']
/** 给人看的步骤名。 */
export const STAGE_NAMES = { choose: '挑模块', circuit: '原理图', layout: '布局布线', deliver: '下单和调试' }
/** 能收进公开库的许可证（SPDX 标识）。 */
export const LICENSES = ['MIT', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', 'CERN-OHL-P-2.0', 'CC-BY-3.0', 'CC-BY-4.0']

/** 每种器件除封装外必须写的字段。 */
const PART_NEEDS = {
  ic: ['mpn'],
  module: ['mpn'],
  protection: ['mpn'],
  inductor: ['mpn'],
  bead: ['mpn'],
  diode: ['mpn'],
  transistor: ['mpn'],
  crystal: ['mpn'],
  fuse: ['mpn'],
  other: ['mpn'],
  resistor: ['value', 'tolerance'],
  capacitor: ['value', 'tolerance', 'voltage_v'],
  led: ['color'],
  switch: ['pin_count'],
}
export const PART_KINDS = Object.keys(PART_NEEDS)
/** 引脚接反就坏的器件，每个引脚都要带名字，换料时才对得出编号变没变。 */
const NAMED_PINS = new Set(['ic', 'module', 'protection', 'diode', 'transistor', 'led'])
/** 两头接在同一个网络就等于短接的器件。 */
const TWO_ENDED = new Set(['resistor', 'capacitor', 'inductor', 'bead', 'diode', 'led', 'fuse', 'crystal'])
const VALUE_UNIT = { resistor: 'Ω', capacitor: 'F', inductor: 'H' }

/** 端口类型 → 所在网络应有的类型。passive 是外壳、Type-C 的 CC 这类，不查电压电流，所以不能用在电源上。 */
const ROLE_NET = {
  power_in: ['power'],
  power_out: ['power'],
  ground: ['ground', 'analog_ground'],
  signal_in: ['signal'],
  signal_out: ['signal'],
  signal_bidir: ['signal'],
  open_drain: ['signal'],
  passive: NET_KINDS.filter(kind => kind !== 'power'),
}
export const PORT_ROLES = Object.keys(ROLE_NET)
export const INTERFACES = ['i2c', 'spi', 'uart', 'usb2', 'can', 'gpio', 'analog', 'control']

const FIELD_NAMES = { mpn: '完整型号', value: '取值', tolerance: '精度', voltage_v: '耐压', dielectric: '介质', package: '封装', color: '颜色', pin_count: '脚数' }

// 位号、网络名的写法和画图那边用同一份，模块展开进工程时才不会被退回。
const NET_ITEM = CIRCUIT_SCHEMA.properties.nets.items.properties
const REF = CIRCUIT_SCHEMA.properties.components.items.properties.ref.pattern
const PIN_REF = new RegExp(NET_ITEM.pins.items.pattern, 'u')
/** 图上说明文字的上限，和画图那边一致。 */
const TEXT_ITEMS = CIRCUIT_SCHEMA.properties.blocks.items.properties.notes.maxItems
const TEXT_LENGTH = CIRCUIT_SCHEMA.properties.blocks.items.properties.notes.items.properties.text.maxLength

const TEXT = { type: 'string', minLength: 1 }
const NUMBER = { type: 'number' }
const DATE = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: '日期，如 2026-12-24' }
const ID = '^[a-z0-9]+(-[a-z0-9]+)*$'
const PARAM_ID = '^[a-z][a-z0-9_]*$'
const object = (required, properties, extra = {}) => ({ type: 'object', additionalProperties: false, required, properties, ...extra })
const list = (items, extra = {}) => ({ type: 'array', items, ...extra })

const CITE = list(object(['source', 'page'], { source: { ...TEXT, description: 'sources 里那份手册的 id' }, page: { type: 'integer', minimum: 1 } }), { minItems: 1, description: '出自哪份手册的哪一页；几个数不在同一页就写几条，哪页对应哪个数写进 basis' })
const BASIS = { ...TEXT, description: '不是手册上直接给的数：怎么得出来的；也可以补充说明 cite' }
/** 固定的数，或引用一个可调参数的结果。 */
const LIMIT = { type: ['number', 'object'], additionalProperties: false, required: ['param'], properties: { param: { type: 'string', pattern: PARAM_ID } } }

export const MODULE_FILE_SCHEMA = object(['format', 'id', 'version', 'status', 'trust', 'card', 'parts', 'nets', 'no_connect', 'ports', 'params', 'texts', 'sources', 'changes'], {
  format: { type: 'integer', enum: [1], description: '格式版本' },
  id: { type: 'string', pattern: ID, description: '和文件夹同名，写成“功能-芯片”，接法不同的加后缀，如 charger-mcp73831-powerpath' },
  version: { type: 'integer', minimum: 1 },
  status: { type: 'string', enum: MODULE_STATUS },
  trust: { type: 'string', enum: MODULE_TRUST },
  trust_basis: { ...TEXT, description: '可信度的依据，如实物照片或发布说明的链接；reference 不用写' },
  approval: object(['by', 'words', 'at', 'sha256'], { by: TEXT, words: { ...TEXT, description: '用户同意的原话；代审的写用户授权代审的原话' }, delegated: { type: 'boolean', description: '用户授权别人代审的，等用户自己确认' }, at: DATE, sha256: { type: 'string', pattern: '^[0-9a-f]{64}$', description: '批准时的内容摘要，见 moduleDigest' } }),
  retired: object(['reason', 'at'], { reason: TEXT, at: DATE }),
  card: object(['category', 'function', 'not_for', 'notes'], {
    category: { type: 'string', enum: CATEGORIES },
    measures: list({ type: 'string', enum: MEASURES }, { minItems: 1, description: '传感器测什么；芯片内部用来校准的不算' }),
    function: { ...TEXT, description: '一句话说明做什么，带上接法' },
    core: { type: 'string', pattern: REF, description: '核心芯片的位号；没有核心芯片的不写' },
    not_for: list(TEXT, { description: '不适用的情况' }),
    notes: list(object(['text'], { text: TEXT, when: { ...TEXT, description: '适用条件' }, stage: list({ type: 'string', enum: NOTE_STAGES }, { minItems: 1, description: 'choose 挑模块时就要知道的（会改板子外形、供电、契约的）| circuit 选型和原理图 | layout 布局布线 | deliver 下单、固件、样板实测。程序在那一步带给 Agent；不写的按 circuit 算' }), url: TEXT, cite: CITE }), { description: '注意事项' }),
  }),
  parts: list(object(['ref', 'kind'], {
    ref: { type: 'string', pattern: REF, description: '沿用原图的位号' },
    kind: { type: 'string', enum: PART_KINDS },
    mpn: { ...TEXT, description: '完整型号。不写立创 C 编号' },
    value: { ...TEXT, description: '取值，写成数加单位，如 4.7uF、22.1kΩ' },
    package: TEXT,
    tolerance: { type: 'string', pattern: '^\\d+(\\.\\d+)?(%|pF)$', description: '精度，如 1%' },
    voltage_v: { type: 'number', exclusiveMinimum: 0, description: '耐压不低于多少伏' },
    dielectric: { ...TEXT, description: '电容的介质，如 X5R' },
    color: TEXT,
    pin_count: { type: 'integer', minimum: 1, description: '按键的脚数' },
    assumed: list({ type: 'string', enum: Object.keys(FIELD_NAMES) }, { description: '原图没写、由我们补上的字段' }),
    dnp: { type: 'boolean', description: '原图标了不贴' },
    optional: { ...TEXT, description: '看场合决定放不放的器件：什么情况下不放' },
    standard_only: { ...TEXT, description: '嘉立创只能用标准型贴片贴的器件：依据，如器件页的写法和查的日期' },
    source_ref: { ...TEXT, description: '原图里的位号；图上没标位号的，写是哪一个，如“VCC 旁的电容”' },
    added: { ...TEXT, description: '原图没有、后来补上的器件：依据' },
  }), { minItems: 1 }),
  nets: list(object(['name', 'kind', 'pins'], {
    name: { type: 'string', pattern: NET_ITEM.name.pattern },
    kind: { type: 'string', enum: NET_KINDS },
    source_net: { ...TEXT, description: '原工程里的网络名，用来逐引脚核对' },
    added: { ...TEXT, description: '原图没有、补器件时多出来的网络：依据' },
    pins: list(TEXT, { minItems: 1, description: '写成“位号.引脚号(引脚名)”，如 U6.5(PROG)；阻容没有引脚名，写 R9.2' }),
  }), { minItems: 1 }),
  no_connect: list(TEXT, { description: '有意悬空的引脚，写法同上' }),
  unspecified: list(TEXT, { description: '手册没说怎么接的引脚，写法同上；定下接法、挪进 nets 或 no_connect 才能批准' }),
  excluded: list(object(['ref', 'why'], { ref: { ...TEXT, description: '原图里的位号' }, why: TEXT }), { description: '原图里看着像属于这个模块、但没有收的器件和原因；一个都没有就写空数组' }),
  source_texts: list(TEXT, { description: '原图在这一块写的字，原样照抄' }),
  ports: list(object(['net', 'role', 'required'], {
    net: TEXT,
    role: { type: 'string', enum: PORT_ROLES },
    interfaces: list({ type: 'string', enum: INTERFACES }, { minItems: 1, description: '能当哪些接口用；引脚可以任意映射的只写 gpio，有专用功能的才另列' }),
    required: { type: 'boolean', description: '是不是必须接' },
    min_v: { ...LIMIT, description: '推荐工作范围，不是绝对最大额定值' },
    max_v: LIMIT,
    max_ma: { ...LIMIT, description: '供电输入：最多要多少；电源输出：最多能给多少' },
    needs: list(TEXT, { description: '外部要满足的条件，如“热插拔输入要有瞬态保护”' }),
    cite: CITE,
    basis: BASIS,
  }), { minItems: 1 }),
  params: list(object(['id', 'unit', 'expr', 'default'], {
    id: { type: 'string', pattern: PARAM_ID },
    unit: TEXT,
    expr: { ...TEXT, description: '算式，写法见 src/expr.js；变量是位号，取值用欧、法、亨' },
    default: { ...NUMBER, description: '按现在的取值算出的结果' },
    min: NUMBER,
    max: NUMBER,
    cite: CITE,
    basis: BASIS,
  })),
  texts: list(object(['id', 'kind', 'text'], {
    id: { type: 'string', pattern: ID },
    kind: { type: 'string', enum: ['note', 'formula'] },
    text: { ...TEXT, description: '位号写 {R9}，取值写 {R9.value}，参数的结果写 {charge_ma}，画图时由程序代入' },
  })),
  sources: list(object(['id', 'role', 'type'], {
    id: { type: 'string', pattern: ID },
    role: { type: 'string', enum: ['primary', 'support'], description: '电路以 primary 为准，恰好一个' },
    type: { type: 'string', enum: ['project', 'datasheet', 'own'], description: 'project 开源工程；datasheet 手册、应用笔记；own 自己的设计' },
    title: TEXT,
    url: TEXT,
    commit: { type: 'string', pattern: '^[0-9a-f]{40}$', description: '完整的提交号' },
    license: { ...TEXT, description: 'SPDX 标识，要看过许可证原文' },
    attribution: { ...TEXT, description: '署名；来源没写版权行就写“来源未提供”，不要编' },
    mpn: { ...TEXT, description: '手册是哪个型号的' },
    version: { ...TEXT, description: '手册版本' },
    pages: list({ type: 'integer', minimum: 1 }, { description: '典型应用电路在哪几页' }),
    ai_generated: { type: 'boolean', description: '由 AI 生成的设计，实测通过才能批准' },
  }), { minItems: 1 }),
  changes: list(object(['what', 'why'], { date: DATE, what: TEXT, why: TEXT }), { description: '和来源不一样的地方；开源工程的第一条写从哪个提交切出并重新排版' }),
})

// ---- 按 Schema 核对 ----

const typeOf = value => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value)
const TYPE_TEXT = { object: '对象', array: '数组', string: '文字', number: '数', integer: '整数', boolean: ' true 或 false' }
const fits = (value, type) => (type === 'integer' ? Number.isInteger(value) : type === 'number' ? Number.isFinite(value) : typeOf(value) === type)

/** 按 Schema 核对一个值，问题写进 problems。只认这里用到的几种写法。 */
export function checkValue(value, schema, at, problems) {
  const types = [schema.type].flat()
  if (!types.some(type => fits(value, type))) {
    problems.push(`${at} 要写成${types.map(type => TYPE_TEXT[type]).join('或')}${value === null ? '；没有就不写这个字段' : ''}`)
    return
  }
  if (schema.enum && !schema.enum.includes(value)) problems.push(`${at} 只能是 ${schema.enum.join(' / ')}`)
  if (typeof value === 'string') {
    if (schema.minLength && value.trim() === '') problems.push(`${at} 不能为空`)
    else if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) problems.push(`${at} 的 ${JSON.stringify(value)} 写法不对${schema.description ? `：${schema.description}` : ''}`)
  } else if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) problems.push(`${at} 不能小于 ${schema.minimum}`)
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) problems.push(`${at} 要大于 ${schema.exclusiveMinimum}`)
  } else if (Array.isArray(value)) {
    if (value.length < (schema.minItems ?? 0)) problems.push(`${at} 至少要 ${schema.minItems} 项`)
    value.forEach((item, index) => checkValue(item, schema.items, `${at}[${index}]`, problems))
  } else if (typeof value === 'object' && value !== null && schema.properties !== undefined) {
    const inside = at === '' ? '' : `${at}.`
    for (const key of schema.required) if (!Object.hasOwn(value, key)) problems.push(`${inside}${key} 没有写`)
    for (const [key, item] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, key)) problems.push(`${inside}${key} 是不认识的字段`)
      else checkValue(item, schema.properties[key], `${inside}${key}`, problems)
    }
  }
}

// ---- 小工具 ----

/** 拆开“U6.5(PROG)”：{ref, pin, name, id}，name 可以没有，id 是去掉名字的 U6.5。写法不对返回 undefined。 */
export function splitPin(text) {
  const [, id, name] = /^([^(]+?)(?:\((.+)\))?$/u.exec(text) ?? []
  if (id === undefined || !PIN_REF.test(id)) return undefined
  const dot = id.indexOf('.')
  return { ref: id.slice(0, dot), pin: id.slice(dot + 1), id, ...(name === undefined ? {} : { name }) }
}

const PREFIX = { p: 1e-12, n: 1e-9, u: 1e-6, m: 1e-3, '': 1, k: 1e3, M: 1e6 }
/** 把“22.1kΩ”“4.7uF”换成基本单位的数：{value, unit}。写法不对返回 undefined。 */
export function parseValue(text) {
  const match = /^(\d+(?:\.\d+)?)([pnumkM]?)(Ω|F|H)$/u.exec(text ?? '')
  // 先写成十进制再转，免得 4.7 * 1e-6 带上尾差。
  return match === null ? undefined : { value: Number(`${match[1]}e${Math.round(Math.log10(PREFIX[match[2]]))}`), unit: match[3] }
}

/** 键按字母排好的 JSON：同样的内容不管字段先后，写出来都一样。 */
const canonical = value => JSON.stringify(value, (_, item) => (typeOf(item) === 'object' ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item))

/** 不算进摘要的字段：状态、可信度变了，电路和说明没变。 */
const OUTSIDE_DIGEST = ['status', 'trust', 'trust_basis', 'approval', 'retired']
/**
 * 批准时记下的内容摘要。之后 module.json 或 drawing.json 改了就对不上，要重新批准。
 * 用来发现误改，防不住有意伪造：改的人可以把摘要一起改掉。
 */
export function moduleDigest(data, drawing = null) {
  const content = Object.fromEntries(Object.entries(data).filter(([key]) => !OUTSIDE_DIGEST.includes(key)))
  return createHash('sha256').update(canonical([content, drawing])).digest('hex')
}

const near = (a, b) => Math.abs(a - b) <= 0.01 * Math.max(Math.abs(a), Math.abs(b))
const show = value => String(Number(value.toPrecision(4)))
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

const PLACEHOLDER = /\{([^{}]*)\}/gu
/** 占位代表的文字；指向的位号、参数不存在时返回 undefined。 */
function placeholder(key, data) {
  const param = data.params.find(item => item.id === key)
  if (param) return `${show(param.default)}${param.unit}`
  const [ref, field] = key.split('.')
  const part = data.parts.find(item => item.ref === ref)
  if (part === undefined) return undefined
  return field === undefined ? part.ref : key === `${ref}.value` ? part.value : undefined
}
/** 把图上文字里的占位换成实际的位号、取值和参数。 */
export const renderText = (text, data) => text.replace(PLACEHOLDER, (whole, key) => placeholder(key, data) ?? whole)

// ---- 校验 ----

function duplicates(items, label, problems) {
  const seen = new Set()
  for (const item of items) {
    if (seen.has(item)) problems.push(`${label} ${item} 重复`)
    seen.add(item)
  }
}

function validDate(text) {
  const date = new Date(`${text}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text)
}

/** 写法和立创 C 编号一样、但不是编号的字段：封装 C0603，原图位号 C1001。 */
const LIKE_LCSC = new Set(['package', 'source_ref', 'source_net'])
/** 不该出现立创 C 编号：整段文字就是一个编号的才算，说明里提到的不管。 */
function findLcsc(value, at, errors) {
  if (typeof value === 'string') {
    if (/^C\d{4,}$/iu.test(value.trim())) errors.push(`${at} 的 ${value} 是立创 C 编号：模块里只记型号`)
  } else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) if (!LIKE_LCSC.has(key)) findLcsc(item, at === '' ? key : Array.isArray(value) ? `${at}[${key}]` : `${at}.${key}`, errors)
  }
}

function checkParts(data, errors, gaps) {
  duplicates(data.parts.map(part => part.ref), '位号', errors)
  for (const part of data.parts) {
    const unit = VALUE_UNIT[part.kind]
    if (unit !== undefined && part.value !== undefined && parseValue(part.value)?.unit !== unit) errors.push(`${part.ref} 的取值 ${part.value} 要写成数加单位 ${unit}，如 ${{ Ω: '22.1kΩ', F: '4.7uF', H: '2.2uH' }[unit]}${/[\u2126\u00B5\u03BC]/u.test(part.value) ? '。看着一样的符号有几种编码：Ω 要用 U+03A9，µ 要写成 u' : ''}`)
    const zero = part.kind === 'resistor' && parseValue(part.value)?.value === 0
    // 不贴的位置原图常常只写 DNP，取值已经查不到了。
    const needs = part.dnp ? [] : ['package', ...PART_NEEDS[part.kind]].filter(field => !(zero && field === 'tolerance'))
    const missing = needs.filter(field => part[field] === undefined)
    if (missing.length > 0) gaps.push(`${part.ref} 缺${missing.map(field => FIELD_NAMES[field]).join('、')}`)
    for (const field of part.assumed ?? []) if (part[field] === undefined) errors.push(`${part.ref} 的 assumed 列了 ${field}，但没有写它的值`)
    if (part.source_ref !== undefined && part.added !== undefined) errors.push(`${part.ref} 的 source_ref 和 added 只能写一个：要么原图就有，要么是后来补的`)
    else if (part.source_ref === undefined && part.added === undefined) gaps.push(`${part.ref} 没写来历：原图里就有的写 source_ref（没标位号就写是图上哪一个），后来补上的写 added`)
  }
  if (data.card.core !== undefined) {
    const core = data.parts.find(part => part.ref === data.card.core)
    if (core === undefined) errors.push(`card.core 的 ${data.card.core} 不在器件表里`)
    else if (!['ic', 'module'].includes(core.kind)) errors.push(`card.core 的 ${core.ref} 不是芯片或模组`)
  }
}

function checkNets(data, errors, gaps) {
  duplicates(data.nets.map(net => net.name), '网络', errors)
  const parts = new Map(data.parts.map(part => [part.ref, part]))
  const pins = new Map([...parts.keys()].map(ref => [ref, 0]))
  const owner = new Map()
  const unnamed = new Map()
  const take = (text, where) => {
    const pin = splitPin(text)
    if (pin === undefined) { errors.push(`${where} 的引脚 ${JSON.stringify(text)} 要写成“位号.引脚号(引脚名)”，如 U6.5(PROG)`); return }
    const part = parts.get(pin.ref)
    if (part === undefined) { errors.push(`${where} 的 ${text}：器件表里没有 ${pin.ref}`); return }
    if (owner.has(pin.id)) { errors.push(`${pin.id} 同时出现在 ${owner.get(pin.id)} 和 ${where}`); return }
    owner.set(pin.id, where)
    pins.set(pin.ref, pins.get(pin.ref) + 1)
    // KiCad 里没起名的引脚，名字是空的、写成 ~ 或者就是编号。
    if (['', '~', pin.pin].includes(pin.name?.trim() ?? '') && NAMED_PINS.has(part.kind)) unnamed.set(pin.ref, [...(unnamed.get(pin.ref) ?? []), pin.pin])
  }
  const ports = new Set(data.ports.map(port => port.net))
  for (const net of data.nets) {
    net.pins.forEach(pin => take(pin, `网络 ${net.name}`))
    if (net.pins.length < 2 && !ports.has(net.name)) errors.push(`网络 ${net.name} 只有一个引脚：只有端口可以这样，漏了器件或端口`)
  }
  data.no_connect.forEach(pin => take(pin, 'no_connect'))
  for (const pin of data.unspecified ?? []) take(pin, 'unspecified')
  if (data.unspecified?.length > 0) gaps.push(`引脚 ${data.unspecified.join('、')} 手册没说怎么接，要定下来`)
  for (const [ref, count] of pins) {
    if (count === 0) errors.push(`${ref} 一个引脚都没有写`)
    else if (count === 1 && parts.get(ref).kind !== 'other') errors.push(`${ref} 只写了一个引脚`)
  }
  for (const part of data.parts) {
    if (!TWO_ENDED.has(part.kind) || pins.get(part.ref) < 2) continue
    const on = [...owner].filter(([id]) => id.startsWith(`${part.ref}.`)).map(([, where]) => where)
    if (new Set(on).size === 1) errors.push(`${part.ref} 的引脚都接在 ${on[0]}，等于短接`)
  }
  for (const net of data.nets) if (net.source_net !== undefined && net.added !== undefined) errors.push(`网络 ${net.name} 的 source_net 和 added 只能写一个`)
  if (data.nets.some(net => ROLE_NET.ground.includes(net.kind)) && !data.ports.some(port => port.role === 'ground')) errors.push('有地网络，却没有 ground 端口：接不到工程的地')
  for (const [ref, numbers] of unnamed) gaps.push(`${ref} 的引脚 ${numbers.join('、')} 没写引脚名`)
  if (data.sources.find(source => source.role === 'primary')?.type === 'project') {
    const lost = data.nets.filter(net => net.source_net === undefined && net.added === undefined).map(net => net.name)
    if (lost.length > 0) gaps.push(`网络 ${lost.join('、')} 没写原名 source_net，核对不回原工程；补器件时多出来的网络写 added`)
  }
}

/** 数字要有出处：手册页码 cite，或者写明怎么得出的 basis。 */
function checkCite(item, at, data, errors, gaps, { basis = true } = {}) {
  if (item.cite !== undefined) {
    for (const cite of item.cite) {
      const source = data.sources.find(entry => entry.id === cite.source)
      if (source === undefined) errors.push(`${at} 的出处 ${cite.source} 不在 sources 里`)
      else if (source.type !== 'datasheet') errors.push(`${at} 的出处 ${cite.source} 不是手册，页码对不上`)
    }
  } else if (basis && item.basis === undefined) gaps.push(`${at} 没写出处：手册上的数写 cite（哪份、第几页），推算的写 basis`)
}

function checkPorts(data, errors, gaps) {
  duplicates(data.ports.map(port => port.net), '端口', errors)
  const params = new Map(data.params.map(param => [param.id, param]))
  for (const port of data.ports) {
    const at = `端口 ${port.net}`
    const net = data.nets.find(item => item.name === port.net)
    if (net === undefined) { errors.push(`${at}：没有这个网络`); continue }
    if (!ROLE_NET[port.role].includes(net.kind)) errors.push(`${at} 是 ${port.role}，但网络的 kind 是 ${net.kind}，应为 ${ROLE_NET[port.role].join(' 或 ')}`)
    const resolved = {}
    for (const [field, unit] of [['min_v', 'V'], ['max_v', 'V'], ['max_ma', 'mA']]) {
      const limit = port[field]
      if (typeof limit === 'number' || limit === undefined) { resolved[field] = limit; continue }
      const param = params.get(limit.param)
      if (param === undefined) errors.push(`${at} 的 ${field} 引用了不存在的参数 ${limit.param}`)
      else if (param.unit !== unit) errors.push(`${at} 的 ${field} 要 ${unit}，参数 ${param.id} 的单位是 ${param.unit}`)
      else resolved[field] = param.default
    }
    if (resolved.min_v > resolved.max_v) errors.push(`${at} 的最低电压 ${resolved.min_v}V 高于最高电压 ${resolved.max_v}V`)
    if (resolved.max_ma < 0) errors.push(`${at} 的 max_ma 不能是负数`)
    if (port.role === 'ground' || port.role === 'passive') {
      checkCite(port, at, data, errors, gaps, { basis: false })
      continue
    }
    if (port.min_v === undefined || port.max_v === undefined) gaps.push(`${at} 没写电压范围`)
    if (port.role.startsWith('power') && port.max_ma === undefined) gaps.push(`${at} 没写最大电流`)
    checkCite(port, at, data, errors, gaps)
  }
}

/** 该有取值、但还没写的电阻、电容、电感：用到它的参数和文字先记缺口，不算错误。 */
const pending = (part) => VALUE_UNIT[part?.kind] !== undefined && !part.dnp && part.value === undefined
/** 算式里用到的器件。 */
const partsIn = (expr, data) => data.parts.filter(part => new RegExp(`\\b${part.ref}\\b`, 'u').test(expr))

function checkParams(data, errors, gaps) {
  duplicates(data.params.map(param => param.id), '参数', errors)
  // 不贴的器件不起作用，算式不能用它。
  const values = Object.fromEntries(data.parts.filter(part => !part.dnp).map(part => [part.ref, parseValue(part.value)?.value]).filter(([, value]) => value !== undefined))
  for (const param of data.params) {
    const at = `参数 ${param.id}`
    const waiting = partsIn(param.expr, data).filter(pending).map(part => part.ref)
    if (waiting.length > 0) gaps.push(`${at} 算不了：${waiting.join('、')} 还没写取值`)
    else try {
      const { value, used } = evaluate(param.expr, values)
      if (used.size === 0) errors.push(`${at} 的算式里没有器件，调不了`)
      else if (!near(value, param.default)) errors.push(`${at} 按算式算出 ${show(value)}${param.unit}，default 写的是 ${show(param.default)}${param.unit}`)
    } catch (error) {
      if (!(error instanceof ExprError)) throw error
      errors.push(`${at} 的算式 ${param.expr} 算不出来：${error.message}。变量要是模块里写了取值、要贴的电阻、电容、电感`)
    }
    if (param.min === undefined || param.max === undefined) gaps.push(`${at} 没写允许范围 min、max`)
    else if (param.min > param.max) errors.push(`${at} 的允许范围两头颠倒：${param.min}～${param.max}`)
    else if (param.default < param.min || param.default > param.max) errors.push(`${at} 的 default ${show(param.default)} 不在允许范围 ${param.min}～${param.max} 内`)
    checkCite(param, at, data, errors, gaps)
  }
}

function checkTexts(data, errors, gaps) {
  duplicates(data.texts.map(text => text.id), '说明文字', errors)
  for (const kind of ['note', 'formula']) {
    const count = data.texts.filter(text => text.kind === kind).length
    if (count > TEXT_ITEMS) errors.push(`说明文字里 ${kind} 有 ${count} 条，一个功能块最多 ${TEXT_ITEMS} 条`)
  }
  // 会变的文字：位号展开时要重排；可调器件的取值和参数的结果改了参数就变。
  // 位号后面可以跟引脚号（U6.5）、空格和别的词；取值前后不能还是数字，免得把 110k 认成 10k。
  const quantity = pattern => new RegExp(`(?<![A-Za-z0-9_.])${pattern}(?![A-Za-z0-9_]|\\.\\d)`, 'u')
  const fixed = [
    ...data.parts.map(part => [new RegExp(`(?<![A-Za-z0-9_])${part.ref}(?![A-Za-z0-9_])`, 'u'), part.ref, `{${part.ref}}`]),
    ...data.parts.filter(part => data.params.some(param => partsIn(param.expr, data).includes(part)) && parseValue(part.value) !== undefined).map((part) => {
      const [, number, prefix, unit] = /^([\d.]+)(\D?)(\D)$/u.exec(part.value)
      // 单位常省略（10k、1u）；没有前缀的数一定要带单位才算，不然“第 1 脚”也会被认成 1Ω。
      return [quantity(`${escape(number)}\\s*${prefix}${unit}${prefix === '' ? '' : '?'}`), part.value, `{${part.ref}.value}`]
    }),
    ...data.params.map(param => [quantity(`${escape(show(param.default))}\\s*${escape(param.unit)}`), `${show(param.default)}${param.unit}`, `{${param.id}}`]),
  ]
  for (const { id, text } of data.texts) {
    for (const [, key] of text.matchAll(PLACEHOLDER)) {
      if (placeholder(key, data) !== undefined) continue
      const [ref, field] = key.split('.')
      if (field === 'value' && pending(data.parts.find(part => part.ref === ref))) gaps.push(`说明文字 ${id} 用到 ${ref} 的取值，还没写`)
      else errors.push(`说明文字 ${id} 的占位 {${key}} 指向的位号、取值或参数不存在`)
    }
    const bare = text.replace(PLACEHOLDER, '\n')
    for (const [pattern, value, written] of fixed) if (pattern.test(bare)) errors.push(`说明文字 ${id} 写死了 ${value}，改参数或重排位号后就错了，换成占位 ${written}${/^\d/u.test(value) ? '；说的是另一个量就换个写法，如 3V3' : ''}`)
    const length = renderText(text, data).length
    if (length > TEXT_LENGTH) errors.push(`说明文字 ${id} 代入后有 ${length} 个字，最多 ${TEXT_LENGTH} 个`)
  }
}

function checkSources(data, errors, gaps) {
  duplicates(data.sources.map(source => source.id), '出处', errors)
  const primary = data.sources.filter(source => source.role === 'primary')
  if (primary.length !== 1) errors.push(`主来源要恰好一个，现在有 ${primary.length} 个`)
  const needs = { project: ['url', 'commit', 'license', 'attribution'], datasheet: ['mpn', 'version'], own: ['title'] }
  const names = { url: '链接', commit: '提交号', license: '许可证', attribution: '署名', mpn: '型号', version: '手册版本', title: '名称' }
  for (const source of data.sources) {
    const missing = needs[source.type].filter(field => source[field] === undefined)
    // 只拿来佐证的工程没有用到它的设计，不要求许可证和署名。
    const real = source.role === 'primary' ? missing : missing.filter(field => !['license', 'attribution'].includes(field))
    if (real.length > 0) gaps.push(`出处 ${source.id} 缺${real.map(field => names[field]).join('、')}`)
    if (source.role === 'primary' && source.type === 'datasheet' && !(source.pages?.length > 0)) gaps.push(`出处 ${source.id} 没写典型应用在第几页`)
    if (source.role === 'primary' && source.type === 'project' && source.license !== undefined && !LICENSES.includes(source.license)) errors.push(`许可证 ${source.license} 不收，只收 ${LICENSES.join('、')}`)
    if (source.role === 'primary' && source.type === 'own' && source.ai_generated === undefined) gaps.push(`出处 ${source.id} 没写 ai_generated：自己的设计要写明是不是 AI 生成的`)
    if (source.role === 'primary' && source.ai_generated && data.trust !== 'measured') gaps.push('AI 生成的设计要打样并由人实测通过才能批准')
  }
  if (primary[0]?.type === 'project' && data.parts.some(part => ['ic', 'module'].includes(part.kind)) && !data.sources.some(source => source.type === 'datasheet')) gaps.push('有芯片，但 sources 里没有手册：开源工程的电路要拿手册的典型应用核对')
  if (primary[0]?.type === 'datasheet' && data.trust === 'source_built') errors.push('主来源是手册，没有做过实物，可信度不能写 source_built')
  if (primary[0]?.type === 'project' && data.excluded === undefined) gaps.push('没写 excluded：原图里像属于这个模块、却没有收的器件要写明原因')
  for (const { ref } of data.excluded ?? []) if (data.parts.some(part => part.source_ref === ref)) errors.push(`excluded 里的 ${ref} 已经收进来了`)
  duplicates((data.excluded ?? []).map(item => item.ref), 'excluded 里的', errors)
  if (primary[0]?.type === 'project' && data.changes.length === 0) gaps.push('changes 是空的：第一条写从哪个提交切出并重新排版')
  data.changes.forEach((change, index) => { if (change.date === undefined) gaps.push(`changes[${index}] 没写日期`) })
  data.card.notes.forEach((note, index) => checkCite(note, `card.notes[${index}]`, data, errors, gaps, { basis: false }))
  for (const [at, date] of [['approval.at', data.approval?.at], ['retired.at', data.retired?.at], ...data.changes.map((change, index) => [`changes[${index}].date`, change.date])]) {
    if (date !== undefined && !validDate(date)) errors.push(`${at} 的 ${date} 不是真实的日期`)
  }
}

/** 状态和内容对不对得上，放在最后查：可用的模块不能有缺口，内容要和批准时一样。 */
function checkState(data, drawing, errors, gaps) {
  if (data.trust !== 'reference' && data.trust_basis === undefined) gaps.push(`可信度写了 ${data.trust}，trust_basis 要写依据`)
  if ((data.status === 'retired') !== (data.retired !== undefined)) errors.push(data.status === 'retired' ? '停用的模块要在 retired 里写原因和日期' : `状态是 ${data.status}，不该有 retired`)
  if (data.status !== 'usable') return
  if (gaps.length > 0) errors.push(`状态是可用，但还缺 ${gaps.length} 项，只能是草稿：${gaps.slice(0, 5).join('；')}${gaps.length > 5 ? ' 等' : ''}`)
  if (data.approval === undefined) errors.push('状态是可用，但没有批准记录 approval')
  else if (data.approval.sha256 !== moduleDigest(data, drawing)) errors.push('内容和批准时不一样（摘要对不上），要重新批准')
}

/**
 * 校验一个模块。
 * @param {object} data module.json 的内容
 * @param {{folder?: string, drawing?: object}} options folder 是模块所在文件夹的名字，给了就核对和 id 相同；
 *   drawing 是 drawing.json 的内容，算批准摘要用
 * @returns {{errors: string[], gaps: string[]}} errors 有内容就不能存；gaps 有内容就只能是草稿
 */
export function checkModule(data, { folder, drawing } = {}) {
  const errors = []
  const gaps = []
  if (typeOf(data) !== 'object') return { errors: ['module.json 要是一个对象'], gaps }
  // 接插件单独说明：照一般的枚举报错，看不出为什么不行。
  const connectors = Array.isArray(data.parts) ? data.parts.filter(part => part?.kind === 'connector').map(part => part.ref) : []
  if (connectors.length > 0) errors.push(`${connectors.join('、')} 是接插件，不进模块：模块只到端口为止，对插座的要求写进端口的 needs`)
  checkValue(data, MODULE_FILE_SCHEMA, '', errors)
  findLcsc(data, '', errors)
  // 字段都不对的时候，后面的核对没有意义。
  if (errors.length > 0) return { errors, gaps }
  if (folder !== undefined && folder !== data.id) errors.push(`id ${data.id} 和文件夹名 ${folder} 不一样`)
  checkParts(data, errors, gaps)
  checkNets(data, errors, gaps)
  checkPorts(data, errors, gaps)
  checkParams(data, errors, gaps)
  checkTexts(data, errors, gaps)
  checkSources(data, errors, gaps)
  checkState(data, drawing, errors, gaps)
  return { errors, gaps }
}
