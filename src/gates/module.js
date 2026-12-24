// 闸门 module：模块检查。原理图画完、网表对上之后，按系统预算里的模块逐个检查：
// 每个器件归到一个模块，和选型表对得上；芯片的每个引脚写明功能和手册允许的电压，程序对照它实际接的网络；
// 每个器件的额定值留出余量；外围计算给出算式，程序重算一遍；每个模块用实际器件算出在各电源轨上的电流。
// 数据由 Agent 对着数据手册给出，这里负责核对。哪个模块不过，Agent 把它标成 reselect，
// 这个闸门登记为不通过，并把选型（或核心器件）到网表的几个闸门退回重做。只在本地核对，不碰编辑器。
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ExprError, evaluate } from '../expr.js'
import { readBudget } from './budget.js'

/** 额定值要留的余量：实际值不超过额定值的 1 - RATING_MARGIN。 */
export const RATING_MARGIN = 0.2
/** 库里的器件是不是瞬态抑制管、静电保护管：只有它们写着工作电压。工作电压就是长期能加的电压，不另留余量。以前存下的选型表没有这一项，看是不是二极管类、名字里写着 TVS 或 ESD。 */
export const isClamp = device => device?.standoff_v !== undefined || (/^(D|TVS|ESD)/u.test(device?.designator ?? '') && /TVS|ESD/u.test(device?.lcscName ?? ''))
/** 填的工作电压比库里写的还高，多半是看错了行。返回问题；库里没写时不比。 */
export const standoffProblem = (value, device) => (device?.standoff_v !== undefined && value > device.standoff_v * 1.01 ? `工作电压写的是 ${value}V，器件库里写的是 ${device.standoff_v}V，对着手册再看一遍` : undefined)
/** 重算的结果和交回的结果允许差多少（相对误差）。 */
const CALC_TOLERANCE = 0.01
// 芯片引脚没写下限时，按常见的绝对最大额定值下限算。
const PIN_MIN_V = -0.3
const EPS = 1e-6

export const MODULE_INSTRUCTIONS = `以资深硬件工程师的身份，对着数据手册按模块检查画好的原理图，交回 nets、modules。连接关系在 schematic 里（已经和编辑器的网表逐引脚对过），不用重交。
- nets：每个网络的电压范围。写 net、min_v、max_v（伏，对地）、basis（怎么得出的）。电源网络另写 rail（系统预算里的电源轨名），范围不能超出那条轨。地网络不用写，按 0V 算。
- modules：系统预算里的每个模块一条，写 name、refs（这个模块的全部位号）。每个位号恰好属于一个模块，模块里器件的料号和数量要和选型表里这个模块的一致。
- pins：模块里每颗芯片（选型表里要附手册的器件）的每个引脚一条：ref、pin（引脚号）、name（手册里的引脚名）、use（在这块板上做什么；悬空的写为什么可以悬空）、max_v（手册允许加在这个引脚上的最高电压）、page（手册页码）。下限不是 ${PIN_MIN_V}V 的另写 min_v。程序拿这个引脚实际接的网络的电压来对。
- ratings：器件的额定值和实际值。写 ref、kind（voltage / current / power；瞬态抑制管、静电保护管的工作电压 VRWM 写 standoff）、rated、actual、unit、basis（额定值的出处，实际值怎么算的）。芯片以外的每个器件至少一条；电容必须有一条 voltage，actual 不能小于它两端网络的最大压差。实际值不能超过额定值的 ${Math.round((1 - RATING_MARGIN) * 100)}%；standoff 是按长期加这个电压定的，不超过就行。保护管的钳位电压和后级耐压比过没有，写进 basis。
- calcs：外围计算（充电电流、分压、定时、限流、滤波截止频率等）。写 name、expr（算式）、values（算式里每个变量的取值，用基本单位：欧、法、伏、安、秒）、result、unit、basis（公式出自手册哪一页）。有设计目标的写 min、max。算式只能用数字、变量、+ - * / ^、括号和 ln、log10、exp、sqrt、abs、min、max、pi；程序重算一遍，和 result 差 ${CALC_TOLERANCE * 100}% 以上就退回。有芯片的模块没有任何计算时，在 no_calc 里写原因。
- loads：这个模块用实际器件算出来的电流，系统预算里它在哪几条轨上有负载，这里就各写一条：rail、typ_ma、max_ma、basis。整板的总电流由下一个闸门按这里的数重算。
- verdict：这个模块过不过。ok 是通过。器件不合适、余量不够、引脚电压超了而改外围解决不了的，写 reselect，并在 issue 里写清问题，back_to 写退回到哪一步：selection（换外围或普通器件）或 core（要换用户选定的核心器件）。不要为了通过而改小实际值。
- 手册里查不到的数不要编：停下来告诉用户缺什么。`

const NUMBER = { type: 'number' }
/** 额定值的种类 → 给人看的名字。 */
export const RATING_KINDS = { voltage: '电压', standoff: '工作电压', current: '电流', power: '功率' }

export const MODULE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['nets', 'modules'],
  properties: {
    nets: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['net', 'min_v', 'max_v', 'basis'],
        properties: { net: { type: 'string' }, min_v: NUMBER, max_v: NUMBER, rail: { type: 'string', description: '电源网络：系统预算里的电源轨名' }, basis: { type: 'string' } },
      },
    },
    modules: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'refs', 'pins', 'ratings', 'calcs', 'loads', 'verdict'],
        properties: {
          name: { type: 'string', description: '系统预算里的模块名' },
          refs: { type: 'array', minItems: 1, items: { type: 'string' } },
          pins: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['ref', 'pin', 'name', 'use', 'max_v', 'page'],
              properties: { ref: { type: 'string' }, pin: { type: 'string' }, name: { type: 'string' }, use: { type: 'string' }, min_v: NUMBER, max_v: NUMBER, page: { type: 'integer', minimum: 1 } },
            },
          },
          ratings: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['ref', 'kind', 'rated', 'actual', 'unit', 'basis'],
              properties: { ref: { type: 'string' }, kind: { type: 'string', enum: Object.keys(RATING_KINDS) }, rated: NUMBER, actual: NUMBER, unit: { type: 'string' }, basis: { type: 'string' } },
            },
          },
          calcs: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['name', 'expr', 'values', 'result', 'unit', 'basis'],
              properties: { name: { type: 'string' }, expr: { type: 'string' }, values: { type: 'object', additionalProperties: NUMBER }, result: NUMBER, unit: { type: 'string' }, min: NUMBER, max: NUMBER, basis: { type: 'string' } },
            },
          },
          no_calc: { type: 'string', description: '有芯片的模块没有计算时：原因' },
          loads: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['rail', 'typ_ma', 'max_ma', 'basis'],
              properties: { rail: { type: 'string' }, typ_ma: NUMBER, max_ma: NUMBER, basis: { type: 'string' } },
            },
          },
          verdict: { type: 'string', enum: ['ok', 'reselect'] },
          back_to: { type: 'string', enum: ['selection', 'core'], description: 'verdict 为 reselect 时：退回到哪一步' },
          issue: { type: 'string', description: 'verdict 为 reselect 时：问题是什么' },
        },
      },
    },
  },
}

export const MODULE_JSON = 'wish/module.json'
const MODULE_MD = 'wish/module.md'
/** 模块不过时退回重做的闸门：从退回到的那一步一直到网表。 */
const REOPEN = { selection: ['selection', 'erc', 'netlist'], core: ['core', 'selection', 'erc', 'netlist'] }

const nonEmpty = value => typeof value === 'string' && value.trim() !== ''
const finite = value => typeof value === 'number' && Number.isFinite(value)
const round = value => Math.round(value * 1000) / 1000
const upper = value => String(value).trim().toUpperCase()

async function readJson(projectDir, file) {
  const raw = await readFile(join(projectDir, file), 'utf8').catch(() => undefined)
  return raw === undefined ? undefined : JSON.parse(raw)
}

/** 读已通过的模块检查；没有时返回 undefined。 */
export async function readModules(projectDir) {
  return readJson(projectDir, MODULE_JSON)
}

/**
 * 把原理图的连接关系整理成按引脚查网络的形式。
 * @returns {{components: Map<string, {ref, lcsc, pins: Map<string, string|null>}>, nets: Map<string, {name, kind, pins: string[]}>}}
 *   引脚的值是网络名（大写），有意悬空的是 null。
 */
export function connectivity(circuit) {
  const components = new Map(circuit.components.map(component => [component.ref, { ref: component.ref, lcsc: component.lcsc, pins: new Map() }]))
  const nets = new Map()
  for (const net of circuit.nets) {
    const name = upper(net.name)
    nets.set(name, { name, kind: net.kind ?? 'signal', pins: net.pins })
    for (const pin of net.pins) {
      const dot = pin.indexOf('.')
      components.get(pin.slice(0, dot))?.pins.set(pin.slice(dot + 1), name)
    }
  }
  for (const pin of circuit.no_connect ?? []) {
    const dot = pin.indexOf('.')
    components.get(pin.slice(0, dot))?.pins.set(pin.slice(dot + 1), null)
  }
  return { components, nets }
}

const isGround = net => net.kind === 'ground' || net.kind === 'analog_ground'

function checkShape(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return ['需要 {"nets":[...],"modules":[...]}']
  const problems = []
  const walk = (value, schema, at) => {
    if (schema.type === 'array') {
      if (!Array.isArray(value)) { problems.push(`${at} 要写成数组，没有就交空数组`); return }
      if (schema.minItems && value.length === 0) problems.push(`${at} 至少一项`)
      value.forEach((entry, index) => walk(entry, schema.items, `${at}[${index}]`))
    } else if (schema.type === 'object') {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) { problems.push(`${at} 必须是对象`); return }
      if (schema.properties === undefined) {
        for (const [key, item] of Object.entries(value)) if (!finite(item)) problems.push(`${at}.${key} 要写数`)
        return
      }
      for (const key of Object.keys(value)) if (!(key in schema.properties)) problems.push(`${at} 有不认识的字段 ${key}`)
      for (const [key, spec] of Object.entries(schema.properties)) {
        if (value[key] === undefined) {
          if (schema.required?.includes(key)) problems.push(`${at}.${key} 没有写`)
        } else walk(value[key], spec, `${at}.${key}`)
      }
    } else if (schema.type === 'number') {
      if (!finite(value)) problems.push(`${at} 要写数`)
    } else if (schema.type === 'integer') {
      if (!Number.isInteger(value) || value < 1) problems.push(`${at} 要写正整数`)
    } else if (!nonEmpty(value)) {
      problems.push(`${at} 不能为空`)
    } else if (schema.enum && !schema.enum.includes(value)) {
      problems.push(`${at} 只能是 ${schema.enum.join(' / ')}`)
    }
  }
  walk(data, MODULE_SCHEMA, 'data')
  return problems.map(problem => problem.replace(/^data\.?/u, ''))
}

/** 核对网络电压，返回 Map<网络名, {min_v, max_v, rail?}>；地网络按 0V。 */
function checkNets(data, wiring, budget, problems) {
  const rails = budget === undefined ? undefined : new Map(budget.rails.map(rail => [rail.name.trim(), rail]))
  const volts = new Map()
  for (const net of wiring.nets.values()) if (isGround(net)) volts.set(net.name, { min_v: 0, max_v: 0 })
  data.nets.forEach((entry, index) => {
    const at = `nets[${index}]（${entry.net}）`
    const net = wiring.nets.get(upper(entry.net))
    if (net === undefined) { problems.push(`${at}：原理图里没有这个网络`); return }
    if (isGround(net)) {
      if (entry.min_v !== 0 || entry.max_v !== 0) problems.push(`${at}：是地网络，电压按 0V 算，不用写`)
      return
    }
    if (volts.has(net.name)) { problems.push(`${at}：写了两次`); return }
    if (entry.min_v > entry.max_v) problems.push(`${at}：min_v 不能大于 max_v`)
    if (entry.rail !== undefined && rails !== undefined) {
      const rail = rails.get(entry.rail.trim())
      if (rail === undefined) problems.push(`${at}：rail ${entry.rail} 不在系统预算的电源轨里（${[...rails.keys()].join('、')}）`)
      else if (entry.min_v < rail.min_v - EPS || entry.max_v > rail.max_v + EPS) problems.push(`${at}：电压 ${entry.min_v}~${entry.max_v}V 超出了电源轨 ${rail.name} 的 ${rail.min_v}~${rail.max_v}V；预算要改就退回系统预算`)
    }
    if (net.kind === 'power' && rails !== undefined && entry.rail === undefined) problems.push(`${at}：是电源网络，rail 要写它属于系统预算里的哪条电源轨`)
    volts.set(net.name, { min_v: entry.min_v, max_v: entry.max_v, ...(entry.rail !== undefined ? { rail: entry.rail.trim() } : {}) })
  })
  for (const net of wiring.nets.values()) if (!volts.has(net.name)) problems.push(`网络 ${net.name} 没有写电压范围`)
  return volts
}

/** 器件两端的最大压差：任意两个引脚所在网络之间可能出现的最大电压差。 */
function stress(component, volts) {
  const ranges = [...new Set(component.pins.values())].filter(name => name !== null).map(name => volts.get(name)).filter(Boolean)
  let worst = 0
  for (const a of ranges) for (const b of ranges) if (a !== b) worst = Math.max(worst, a.max_v - b.min_v)
  return worst
}

function checkModule(module, at, context, problems) {
  const { wiring, volts, chips, clamps, budget } = context
  const failing = module.verdict === 'reselect'
  const refs = new Set(module.refs)
  const own = ref => refs.has(ref)

  // 引脚：每颗芯片的每个引脚都要有一条，电压不超过手册允许的范围。
  const listed = new Set()
  module.pins.forEach((pin, index) => {
    const where = `${at}.pins[${index}]（${pin.ref}.${pin.pin}）`
    if (!own(pin.ref)) { problems.push(`${where}：${pin.ref} 不在这个模块的 refs 里`); return }
    const component = wiring.components.get(pin.ref)
    if (!component.pins.has(pin.pin)) { problems.push(`${where}：原理图里 ${pin.ref} 没有引脚 ${pin.pin}（有 ${[...component.pins.keys()].join('、')}）`); return }
    if (listed.has(`${pin.ref}.${pin.pin}`)) { problems.push(`${where}：写了两次`); return }
    listed.add(`${pin.ref}.${pin.pin}`)
    const net = component.pins.get(pin.pin)
    const range = net === null ? undefined : volts.get(net)
    if (range === undefined || failing) return
    const low = pin.min_v ?? PIN_MIN_V
    if (range.max_v > pin.max_v + EPS) problems.push(`${where} ${pin.name}：接的网络 ${net} 最高 ${range.max_v}V，超过手册允许的 ${pin.max_v}V（第 ${pin.page} 页）。改电路，或把这个模块的 verdict 写成 reselect`)
    if (range.min_v < low - EPS) problems.push(`${where} ${pin.name}：接的网络 ${net} 最低 ${range.min_v}V，低于手册允许的 ${low}V`)
  })
  for (const ref of module.refs) {
    if (!chips.has(ref)) continue
    const missing = [...wiring.components.get(ref).pins.keys()].filter(pin => !listed.has(`${ref}.${pin}`))
    if (missing.length > 0) problems.push(`${at}：芯片 ${ref} 的引脚 ${missing.join('、')} 没有写进 pins`)
  }

  // 额定值：芯片以外每个器件至少一条，电容要有耐压；实际值留出余量。
  const rated = new Map()
  module.ratings.forEach((rating, index) => {
    const where = `${at}.ratings[${index}]（${rating.ref} ${rating.kind}）`
    if (!own(rating.ref)) { problems.push(`${where}：${rating.ref} 不在这个模块的 refs 里`); return }
    rated.set(rating.ref, [...(rated.get(rating.ref) ?? []), rating])
    if (rating.rated <= 0 || rating.actual < 0) { problems.push(`${where}：rated 要大于 0，actual 不能小于 0`); return }
    if (failing) return
    const clamp = rating.kind === 'standoff'
    if (clamp && !clamps.has(rating.ref)) { problems.push(`${where}：standoff 只用于瞬态抑制管、静电保护管，${rating.ref} 在器件库里没有写工作电压，程序认不出它是。不是就写成 voltage；确实是，告诉用户，换一颗库里写着工作电压的`); return }
    const overstated = clamp && standoffProblem(rating.rated, clamps.get(rating.ref))
    if (overstated) { problems.push(`${where}：${overstated}`); return }
    if (clamp || rating.kind === 'voltage') {
      const real = stress(wiring.components.get(rating.ref), volts)
      if (rating.actual < real - 0.01) problems.push(`${where}：actual 写的是 ${rating.actual}${rating.unit}，但它两端的网络最大压差是 ${round(real)}V，按实际的写`)
    }
    const limit = clamp ? rating.rated : rating.rated * (1 - RATING_MARGIN)
    if (clamp && rating.actual > limit + EPS) problems.push(`${where}：实际 ${rating.actual}${rating.unit}，超过工作电压 ${rating.rated}${rating.unit}，平时就会漏电甚至导通。换工作电压更高的，把这个模块的 verdict 写成 reselect`)
    else if (rating.actual > limit + EPS) problems.push(`${where}：实际 ${rating.actual}${rating.unit}，超过额定 ${rating.rated}${rating.unit} 留 ${Math.round(RATING_MARGIN * 100)}% 余量后的 ${round(limit)}${rating.unit}。换器件就把这个模块的 verdict 写成 reselect`)
  })
  for (const ref of module.refs) {
    if (chips.has(ref)) continue
    const entries = rated.get(ref) ?? []
    if (entries.length === 0) problems.push(`${at}：${ref} 没有额定值核对，在 ratings 里至少写一条`)
    else if (/^C\d/u.test(ref) && !entries.some(entry => entry.kind === 'voltage')) problems.push(`${at}：电容 ${ref} 要有一条 voltage（耐压）`)
  }

  // 外围计算：程序重算。
  const results = module.calcs.map((calc, index) => {
    const where = `${at}.calcs[${index}]（${calc.name}）`
    try {
      const { value, used } = evaluate(calc.expr, calc.values)
      const unused = Object.keys(calc.values).filter(key => !used.has(key))
      if (unused.length > 0) problems.push(`${where}：values 里的 ${unused.join('、')} 没有出现在算式里`)
      const scale = Math.max(Math.abs(value), Math.abs(calc.result))
      if (scale > 0 && Math.abs(value - calc.result) / scale > CALC_TOLERANCE) problems.push(`${where}：按算式算出来是 ${Number(value.toPrecision(6))}，交回的 result 是 ${calc.result}，对不上`)
      else if (!failing) {
        if (calc.min !== undefined && value < calc.min - EPS) problems.push(`${where}：结果 ${Number(value.toPrecision(6))}${calc.unit} 小于下限 ${calc.min}${calc.unit}`)
        if (calc.max !== undefined && value > calc.max + EPS) problems.push(`${where}：结果 ${Number(value.toPrecision(6))}${calc.unit} 大于上限 ${calc.max}${calc.unit}`)
      }
      return { ...calc, computed: Number(value.toPrecision(6)) }
    } catch (error) {
      if (!(error instanceof ExprError)) throw error
      problems.push(`${where}：${error.message}`)
      return calc
    }
  })
  if (module.calcs.length === 0 && module.refs.some(ref => chips.has(ref)) && !nonEmpty(module.no_calc)) {
    problems.push(`${at}：这个模块有芯片但没有任何外围计算，在 calcs 里写，确实没有就在 no_calc 里写原因`)
  }

  // 实际电流：预算里它在哪几条轨上有负载，这里就各写一条。
  const seen = new Set()
  module.loads.forEach((load, index) => {
    const where = `${at}.loads[${index}]（${load.rail}）`
    const rail = load.rail.trim()
    if (seen.has(rail)) problems.push(`${where}：写了两次`)
    seen.add(rail)
    if (load.typ_ma < 0 || load.typ_ma > load.max_ma) problems.push(`${where}：要 0 ≤ typ_ma ≤ max_ma`)
    if (budget !== undefined && !budget.rails.some(item => item.name.trim() === rail)) problems.push(`${where}：电源轨不在系统预算里`)
  })
  if (budget !== undefined) {
    for (const load of budget.loads) {
      if (load.block.trim() === module.name.trim() && !seen.has(load.rail.trim())) problems.push(`${at}：系统预算里这个模块在 ${load.rail} 上有负载，loads 里要写用实际器件算出来的电流`)
    }
  }

  if (failing) {
    if (!nonEmpty(module.issue)) problems.push(`${at}：verdict 是 reselect，issue 里要写问题是什么`)
    if (module.back_to === undefined) problems.push(`${at}：verdict 是 reselect，back_to 要写退回到 selection 还是 core`)
  } else if (module.issue !== undefined || module.back_to !== undefined) {
    problems.push(`${at}：verdict 是 ok 时不写 issue、back_to`)
  }
  return results
}

/**
 * 核对一份模块检查。
 * @param {object} data Agent 交回的 nets、modules
 * @param {{circuit: object, selection: object, budget?: object}} given 原理图连接关系、选型表、系统预算
 * @returns {{problems: string[], modules?: object[], volts?: Map}}
 */
export function checkModules(data, { circuit, selection, budget }) {
  const shape = checkShape(data)
  if (shape.length > 0) return { problems: shape }
  const problems = []
  const wiring = connectivity(circuit)
  const volts = checkNets(data, wiring, budget, problems)

  // 模块和系统预算一一对应；每个位号恰好属于一个模块；料号和数量与选型表一致。
  const names = data.modules.map(module => module.name.trim())
  for (const [index, name] of names.entries()) if (names.indexOf(name) !== index) problems.push(`模块 ${name} 写了两次`)
  if (budget !== undefined) {
    const blocks = budget.blocks.map(block => block.name.trim())
    for (const name of names) if (!blocks.includes(name)) problems.push(`模块 ${name} 不在系统预算里（${blocks.join('、')}）`)
    for (const block of blocks) if (!names.includes(block)) problems.push(`系统预算里的模块 ${block} 没有检查`)
  }
  const owner = new Map()
  data.modules.forEach((module, index) => {
    for (const ref of module.refs) {
      if (!wiring.components.has(ref)) problems.push(`modules[${index}]（${module.name}）：原理图里没有位号 ${ref}`)
      else if (owner.has(ref)) problems.push(`位号 ${ref} 同时写在模块 ${owner.get(ref)} 和 ${module.name} 里`)
      else owner.set(ref, module.name.trim())
    }
  })
  for (const ref of wiring.components.keys()) if (!owner.has(ref)) problems.push(`位号 ${ref} 没有归到任何模块`)
  if (problems.length > 0) return { problems }

  for (const module of data.modules) {
    const have = new Map()
    for (const ref of module.refs) have.set(wiring.components.get(ref).lcsc, (have.get(wiring.components.get(ref).lcsc) ?? 0) + 1)
    const want = new Map()
    for (const part of selection.parts) if (part.block.trim() === module.name.trim()) want.set(part.lcsc, (want.get(part.lcsc) ?? 0) + part.qty)
    for (const lcsc of new Set([...have.keys(), ...want.keys()])) {
      if ((have.get(lcsc) ?? 0) !== (want.get(lcsc) ?? 0)) problems.push(`模块 ${module.name}：${lcsc} 在 refs 里有 ${have.get(lcsc) ?? 0} 个，选型表里这个模块是 ${want.get(lcsc) ?? 0} 个`)
    }
  }
  if (problems.length > 0) return { problems }

  // 要逐个引脚核对的芯片：选型表里要附手册的器件。
  const needsSheet = new Set(selection.parts.filter(part => part.library?.needsDatasheet).map(part => part.lcsc))
  const chips = new Set([...wiring.components.values()].filter(component => needsSheet.has(component.lcsc)).map(component => component.ref))
  const clampDevices = new Map(selection.parts.filter(part => isClamp(part.library)).map(part => [part.lcsc, part.library]))
  const clamps = new Map([...wiring.components.values()].filter(component => clampDevices.has(component.lcsc)).map(component => [component.ref, clampDevices.get(component.lcsc)]))
  const context = { wiring, volts, chips, clamps, budget }
  const modules = data.modules.map((module, index) => ({ ...module, calcs: checkModule(module, `modules[${index}]（${module.name}）`, context, problems) }))
  return { problems, modules, volts, chips }
}

const cell = value => String(value ?? '').replaceAll('|', '\\|').replace(/\r?\n/gu, ' ')
const row = values => `| ${values.map(cell).join(' | ')} |`

function renderMarkdown(contract, data, checked, circuit) {
  const wiring = connectivity(circuit)
  const failing = checked.modules.filter(module => module.verdict === 'reselect')
  const lines = [
    '# 模块检查',
    '',
    `需求契约第 ${contract.revision} 版。引脚允许的电压、额定值和算式由 Agent 对着手册给出；程序对照原理图的连接核对电压，重算每条算式，并要求实际值留 ${Math.round(RATING_MARGIN * 100)}% 余量。手册里的数程序没有核对。`,
    '',
    failing.length === 0 ? '结论：每个模块都通过。' : `结论：${failing.map(module => module.name).join('、')} 不通过，退回重做。`,
    '',
    '## 网络电压',
    '',
    '| 网络 | 电压 | 电源轨 | 依据 |',
    '|---|---|---|---|',
    ...data.nets.map(net => row([net.net, net.min_v === net.max_v ? `${net.max_v}V` : `${net.min_v}~${net.max_v}V`, net.rail ?? '', net.basis])),
    '',
  ]
  for (const module of checked.modules) {
    lines.push(`## ${module.name}`, '', `位号：${module.refs.join('、')}。${module.verdict === 'reselect' ? `**不通过**，退回 ${module.back_to}：${module.issue}` : '通过。'}`, '')
    if (module.pins.length > 0) {
      lines.push('| 引脚 | 名称 | 用途 | 接的网络 | 网络电压 | 手册允许 | 页码 |', '|---|---|---|---|---|---|---|',
        ...module.pins.map((pin) => {
          const net = wiring.components.get(pin.ref).pins.get(pin.pin)
          const range = net === null ? undefined : checked.volts.get(net)
          return row([`${pin.ref}.${pin.pin}`, pin.name, pin.use, net ?? '悬空', range ? `${range.min_v}~${range.max_v}V` : '', `${pin.min_v ?? PIN_MIN_V}~${pin.max_v}V`, pin.page])
        }), '')
    }
    if (module.ratings.length > 0) {
      lines.push('| 器件 | 项目 | 额定 | 实际 | 占用 | 依据 |', '|---|---|---|---|---|---|',
        ...module.ratings.map(rating => row([rating.ref, RATING_KINDS[rating.kind], `${rating.rated}${rating.unit}`, `${rating.actual}${rating.unit}`, `${Math.round(rating.actual / rating.rated * 100)}%`, rating.basis])), '')
    }
    if (module.calcs.length > 0) {
      lines.push('| 计算 | 算式 | 取值 | 交回的结果 | 程序重算 | 目标 | 依据 |', '|---|---|---|---|---|---|---|',
        ...module.calcs.map(calc => row([calc.name, calc.expr, Object.entries(calc.values).map(([key, value]) => `${key}=${value}`).join('，'), `${calc.result}${calc.unit}`, `${calc.computed}${calc.unit}`, calc.min !== undefined || calc.max !== undefined ? `${calc.min ?? ''}~${calc.max ?? ''}${calc.unit}` : '', calc.basis])), '')
    } else if (module.no_calc) {
      lines.push(`没有外围计算：${module.no_calc}`, '')
    }
    if (module.loads.length > 0) {
      lines.push('| 电源轨 | 典型 | 最大 | 依据 |', '|---|---|---|---|', ...module.loads.map(load => row([load.rail, `${load.typ_ma}mA`, `${load.max_ma}mA`, load.basis])), '')
    }
  }
  return lines.join('\n')
}

/** 给 Agent 看的原理图摘要：每个器件属于选型表的哪一项、每颗芯片的引脚接了什么。 */
function describe(circuit, selection, budget) {
  const wiring = connectivity(circuit)
  const parts = new Map()
  for (const part of selection.parts) parts.set(part.lcsc, [...(parts.get(part.lcsc) ?? []), part])
  return {
    components: [...wiring.components.values()].map((component) => {
      const options = parts.get(component.lcsc) ?? []
      return {
        ref: component.ref,
        lcsc: component.lcsc,
        mpn: options[0]?.mpn,
        blocks: [...new Set(options.map(part => part.block))],
        ...(options.some(part => part.library?.needsDatasheet) ? { chip: true } : {}),
        pins: Object.fromEntries([...component.pins].map(([pin, net]) => [pin, net ?? '（悬空）'])),
      }
    }),
    nets: [...wiring.nets.values()].map(net => ({ net: net.name, kind: net.kind, pins: net.pins })),
    ...(budget !== undefined ? { budget: { blocks: budget.blocks.map(block => block.name), rails: budget.rails.map(rail => ({ name: rail.name, min_v: rail.min_v, max_v: rail.max_v })), loads: budget.loads.map(load => ({ block: load.block, rail: load.rail, max_ma: load.max_ma })) } } : {}),
  }
}

/** 构造 module 闸门的执行器。只在本地核对，支持预检。 */
export function createModuleRunner() {
  async function moduleGate({ projectDir, contract, data, check = false }) {
    const schematic = await readJson(projectDir, 'wish/schematic.json')
    if (schematic?.circuit === undefined) return { blocked: '缺 wish/schematic.json，先过 erc 闸门画出原理图' }
    const selection = await readJson(projectDir, 'wish/selection.json')
    if (selection === undefined) return { blocked: '缺 wish/selection.json，先过选型闸门' }
    const budget = await readBudget(projectDir)
    const previous = await readModules(projectDir)

    const needs = rejected => ({
      needs: {
        instructions: MODULE_INSTRUCTIONS,
        schema: MODULE_SCHEMA,
        ...(rejected !== undefined ? { rejected } : {}),
        schematic: describe(schematic.circuit, selection, budget),
        ...(previous !== undefined ? { previous: { revision: previous.revision, nets: previous.nets, modules: previous.modules.map(({ calcs, ...module }) => ({ ...module, calcs: calcs.map(({ computed: _, ...calc }) => calc) })) } } : {}),
        hint: rejected !== undefined
          ? '模块检查被退回，按 rejected 逐条改正后，用 run 重新交回整份：{"data":{"module":{"nets":[...],"modules":[...]}}}。余量不够或电压超了，不要改小实际值：改电路，或把那个模块的 verdict 写成 reselect'
          : '对着数据手册按 instructions 逐个模块检查，用 run 交回：{"data":{"module":{"nets":[...],"modules":[...]}}}。schematic 里是每个器件的引脚接了哪个网络。有 previous 时是上一次的检查，只改变了的部分',
      },
    })
    if (data === undefined) return needs()
    const checked = checkModules(data, { circuit: schematic.circuit, selection, budget })
    if (checked.problems.length > 0) return needs(checked.problems)

    const failing = checked.modules.filter(module => module.verdict === 'reselect')
    const pins = checked.modules.reduce((sum, module) => sum + module.pins.length, 0)
    const ratings = checked.modules.reduce((sum, module) => sum + module.ratings.length, 0)
    const calcs = checked.modules.reduce((sum, module) => sum + module.calcs.length, 0)
    const summary = `${checked.modules.length} 个模块：${pins} 个芯片引脚的电压、${ratings} 项额定值的余量、${calcs} 条外围计算`
    if (check) {
      return { checked: { note: failing.length === 0 ? `${summary}都没有问题。手册里的数程序没有核对` : `数据没有问题，但 ${failing.map(module => module.name).join('、')} 标成了 reselect：正式交回后这个闸门不通过，退回重做` } }
    }

    await mkdir(join(projectDir, 'wish'), { recursive: true })
    await writeFile(join(projectDir, MODULE_MD), renderMarkdown(contract, data, checked, schematic.circuit), 'utf8')
    if (failing.length > 0) {
      // 退回最靠前的那一步：有一个模块要换核心器件，就从核心器件重做。
      const backTo = failing.some(module => module.back_to === 'core') ? 'core' : 'selection'
      return {
        status: 'fail',
        evidence: MODULE_MD,
        note: `模块检查不通过：${failing.map(module => `${module.name}（${module.issue}）`).join('；')}。已退回到 ${backTo}：${backTo === 'core' ? '重新给候选，请用户选定' : '重新选型'}，再重画原理图`,
        reopen: REOPEN[backTo],
      }
    }
    await writeFile(join(projectDir, MODULE_JSON), `${JSON.stringify({ revision: contract.revision, at: new Date().toISOString(), margin: RATING_MARGIN, chips: [...checked.chips], nets: data.nets, modules: checked.modules }, null, 2)}\n`, 'utf8')
    return { status: 'pass', evidence: MODULE_MD, note: `${summary}都通过；手册里的数（引脚允许的电压、额定值、公式）由 Agent 给出，程序没有核对` }
  }
  moduleGate.check = true
  return moduleGate
}
