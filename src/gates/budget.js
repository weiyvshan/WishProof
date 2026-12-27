// 闸门 budget：系统预算。选型之前先把板子拆成模块，粗算电源树、电平和引脚分配，
// 免得做到后面的模块才发现前面的要返工。数据由 Agent 用会话模型给出，这里负责核对：
// 模块覆盖了每条功能和接口约束；电源树没有环、输入轨有契约出处、线性稳压的压差够；
// 按电源树把各模块的最大电流逐级汇总，每条轨都留出余量，几路里只有一路供电的逐种情况算；跨模块信号两端电平不一致时写了怎么处理；
// 引脚没有重复占用。只在本地核对，不碰编辑器。
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 每条电源轨要留的余量：汇总电流不超过供电能力的 1 - BUDGET_MARGIN。 */
export const BUDGET_MARGIN = 0.2
// 电平是否一致的粗判：驱动端高电平不超过接收端电源 + 0.3V，且不低于接收端电源的 0.7 倍（常见的 VIH 下限）。
const LEVEL_OVER_V = 0.3
const LEVEL_VIH_RATIO = 0.7

export const BUDGET_INSTRUCTIONS = `以资深硬件工程师的身份，在选型之前做系统预算：把板子拆成功能模块，粗算电源树、电平和引脚分配，交回 blocks、rails、loads、signals、pins。这一步不选具体型号，电流按同类器件的手册典型值估，后面选型和画图都以这里的模块为准。
- blocks：功能模块。每块写 name、function（做什么）、constraints（落实哪些约束编号）。每条 function、interface 约束至少要有一个模块引用。供电、充电、稳压各算一个模块。
- rails：电源轨。每条写 name、min_v、max_v（伏）、source、capacity_ma（这条轨能供出的电流，毫安）、capacity_basis（这个数的出处）。
  - source 为 input：板外来的电或电池，constraint 写规定它的约束编号。电池这类既充又放的电源写成 input，充电电流算作充电模块在充电输入轨上的负载。
  - source 为 linear（线性稳压、线性充电）、switching（开关电源，另写 efficiency，0~1）、direct（开关、二极管、保险丝直通）：from 写上一级电源轨，block 写做这个转换的模块。
  - 几路电源里同一时刻只有一路给这条轨供电的（如 USB 和电池自动切换）：主要的一路照上面写，其余的写进 or_from，每路写 from、source（linear / switching / direct，switching 另写 efficiency），block 是做切换的那个模块。min_v、max_v 要把每一路供电时的电压都包进去。每一路都按带得动全部负载核对，不要再在 loads 里重复写切换过来的电流。
- loads：每个模块在每条轨上的电流。写 block、rail、typ_ma、max_ma（毫安）、basis（怎么估出来的：手册的哪个参数，或计算式）。不耗电的模块也写一条，电流写 0，basis 说明原因。
- 程序按电源树把 max_ma 逐级汇总：线性和直通按电流相等折算到上一级，开关电源按 输出电压 × 电流 ÷（输入最低电压 × 效率）折算。每条轨的汇总电流不能超过 capacity_ma 的 ${Math.round((1 - BUDGET_MARGIN) * 100)}%。线性稳压的输入最低电压要高于输出最高电压。有 or_from 时，每种供电情况各算一遍，每条轨取最大的。
- signals：跨模块的信号。写 name、from、to（模块）、from_rail、to_rail（两端各用哪条轨供电）。驱动端电压比接收端电源高 ${LEVEL_OVER_V}V 以上，或低于接收端电源的 ${LEVEL_VIH_RATIO} 倍时，shift 里写怎么处理（分压、电平转换、开漏上拉，或手册写明耐压的页码）。没有跨模块信号时交空数组。
- pins：有 MCU 或多功能引脚的芯片时，写每个用到的引脚：block、pin（引脚名或引脚号）、function（用的是哪个复用功能）、signal（接的信号）。同一个模块的同一个引脚只能出现一次。没有这类芯片时交空数组。
- 电流、电压拿不准的不要编：契约里没有的关键指标，先停下来问用户，用契约的 upsert 补上再做预算；报 NEEDS_REVISE 时照它说的改用 revise。`

const NUMBER = { type: 'number', minimum: 0 }
const SOURCES = ['input', 'linear', 'switching', 'direct']
/** 供电情况最多算多少种：有 or_from 的轨各自的来源数相乘。 */
const MAX_CASES = 64
/** 直通供电时，开关管、二极管最多掉多少伏：几路供电的轨，最高电压写得比来源低过这个数，就是漏算了那一路。 */
const DIRECT_DROP_V = 1

export const BUDGET_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['blocks', 'rails', 'loads', 'signals', 'pins'],
  properties: {
    blocks: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'function', 'constraints'],
        properties: {
          name: { type: 'string', description: '模块名，如“充电”“555 振荡”；选型和原理图里的功能块用同样的名字' },
          function: { type: 'string' },
          constraints: { type: 'array', minItems: 1, items: { type: 'string' } },
        },
      },
    },
    rails: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'min_v', 'max_v', 'source', 'capacity_ma', 'capacity_basis'],
        properties: {
          name: { type: 'string', description: '电源轨名，如 VBUS、VBAT、3V3' },
          min_v: NUMBER,
          max_v: NUMBER,
          source: { type: 'string', enum: SOURCES },
          constraint: { type: 'string', description: 'source 为 input 时：规定这路电源的约束编号' },
          from: { type: 'string', description: 'source 不是 input 时：上一级电源轨' },
          block: { type: 'string', description: 'source 不是 input 时：做这个转换的模块' },
          efficiency: { type: 'number', description: 'source 为 switching 时：效率，0~1' },
          or_from: {
            type: 'array',
            minItems: 1,
            description: '还能由哪几路供电；和 from 那一路同一时刻只有一路在供，如 USB 和电池自动切换',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['from', 'source'],
              properties: { from: { type: 'string' }, source: { type: 'string', enum: ['linear', 'switching', 'direct'] }, efficiency: { type: 'number', description: 'source 为 switching 时：效率，0~1' } },
            },
          },
          capacity_ma: NUMBER,
          capacity_basis: { type: 'string' },
        },
      },
    },
    loads: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['block', 'rail', 'typ_ma', 'max_ma', 'basis'],
        properties: { block: { type: 'string' }, rail: { type: 'string' }, typ_ma: NUMBER, max_ma: NUMBER, basis: { type: 'string' } },
      },
    },
    signals: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'from', 'to', 'from_rail', 'to_rail'],
        properties: {
          name: { type: 'string' },
          from: { type: 'string' },
          to: { type: 'string' },
          from_rail: { type: 'string' },
          to_rail: { type: 'string' },
          shift: { type: 'string', description: '两端电平不一致时怎么处理' },
        },
      },
    },
    pins: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['block', 'pin', 'function', 'signal'],
        properties: { block: { type: 'string' }, pin: { type: 'string' }, function: { type: 'string' }, signal: { type: 'string' } },
      },
    },
  },
}

export const BUDGET_JSON = 'wish/budget.json'
const BUDGET_MD = 'wish/budget.md'

const nonEmpty = value => typeof value === 'string' && value.trim() !== ''
const amount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0
const round = value => Math.round(value * 100) / 100

function checkOrShape(list, at, spec) {
  if (!Array.isArray(list) || list.length === 0) return [`${at} 要写成 [{"from":"VBAT","source":"direct"}]，没有就不写`]
  return list.flatMap((entry, i) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return [`${at}[${i}] 必须是对象`]
    return [
      ...Object.keys(entry).filter(key => !(key in spec.properties)).map(key => `${at}[${i}] 有不认识的字段 ${key}`),
      ...spec.required.filter(key => !nonEmpty(entry[key])).map(key => `${at}[${i}].${key} 没有写`),
      ...(entry.efficiency !== undefined && !amount(entry.efficiency) ? [`${at}[${i}].efficiency 要写不小于 0 的数`] : []),
    ]
  })
}

/** 一条轨能由哪几路供电：[{from, source, efficiency?}]，第一个是主要的。输入电源没有上一级，返回空的。 */
export const railFeeds = rail => (rail.from === undefined ? [] : [{ from: rail.from, source: rail.source, efficiency: rail.efficiency }, ...(rail.or_from ?? [])].map(feed => ({ ...feed, from: feed.from.trim() })))

function checkShape(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return ['需要 {"blocks":[...],"rails":[...],"loads":[...],"signals":[...],"pins":[...]}']
  const problems = []
  for (const key of Object.keys(data)) if (!(key in BUDGET_SCHEMA.properties)) problems.push(`不认识的字段 ${key}`)
  for (const [key, spec] of Object.entries(BUDGET_SCHEMA.properties)) {
    const list = data[key]
    if (!Array.isArray(list)) {
      problems.push(`${key} 要写成数组${spec.minItems ? '' : '，没有就交空数组'}`)
      continue
    }
    if (spec.minItems && list.length === 0) problems.push(`${key} 至少一项`)
    list.forEach((entry, index) => {
      const at = `${key}[${index}]`
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        problems.push(`${at} 必须是对象`)
        return
      }
      for (const field of Object.keys(entry)) if (!(field in spec.items.properties)) problems.push(`${at} 有不认识的字段 ${field}`)
      for (const [field, type] of Object.entries(spec.items.properties)) {
        const value = entry[field]
        if (value === undefined) {
          if (spec.items.required.includes(field)) problems.push(`${at}.${field} 没有写`)
        } else if (type.type === 'number') {
          if (!amount(value)) problems.push(`${at}.${field} 要写不小于 0 的数`)
        } else if (field === 'or_from') {
          problems.push(...checkOrShape(value, `${at}.or_from`, type.items))
        } else if (type.type === 'array') {
          if (!Array.isArray(value) || value.length === 0 || !value.every(nonEmpty)) problems.push(`${at}.${field} 至少写一个约束编号`)
        } else if (!nonEmpty(value)) {
          problems.push(`${at}.${field} 不能为空`)
        }
      }
    })
  }
  return problems
}

function duplicates(list, key, label, problems) {
  const seen = new Set()
  for (const entry of list) {
    const id = key(entry)
    if (seen.has(id)) problems.push(`${label} ${id} 写了两次`.trim())
    seen.add(id)
  }
}

function checkBlocks(data, contract) {
  const problems = []
  duplicates(data.blocks, block => block.name.trim(), '模块', problems)
  const used = new Set()
  data.blocks.forEach((block, index) => {
    for (const id of block.constraints) {
      if (contract.items[id] === undefined) problems.push(`blocks[${index}]（${block.name}）引用的约束 ${id} 不存在`)
      else if (contract.items[id].scope === 'drc') problems.push(`blocks[${index}]（${block.name}）引用的约束 ${id} 标了只用于画板（scope 为 drc），不能当系统预算的依据`)
      used.add(id)
    }
  })
  for (const item of Object.values(contract.items)) {
    if ((item.kind === 'function' || item.kind === 'interface') && !used.has(item.id)) problems.push(`约束 ${item.id}（${item.text}）没有任何模块落实`)
  }
  return problems
}

function checkRails(data, contract, blocks) {
  const problems = []
  duplicates(data.rails, rail => rail.name.trim(), '电源轨', problems)
  const rails = new Map(data.rails.map(rail => [rail.name.trim(), rail]))
  for (const [index, rail] of data.rails.entries()) {
    const at = `rails[${index}]（${rail.name}）`
    if (rail.max_v <= 0 || rail.min_v > rail.max_v) problems.push(`${at}：电压范围不对，要 0 < min_v ≤ max_v`)
    if (rail.capacity_ma <= 0) problems.push(`${at}：capacity_ma 要大于 0`)
    if (!SOURCES.includes(rail.source)) {
      problems.push(`${at}：source 只能是 ${SOURCES.join(' / ')}`)
      continue
    }
    if (rail.source === 'input') {
      if (!nonEmpty(rail.constraint)) problems.push(`${at}：输入电源要在 constraint 里写规定它的约束编号；契约里没有就先问用户`)
      else if (contract.items[rail.constraint] === undefined) problems.push(`${at}：约束 ${rail.constraint} 不存在`)
      else if (contract.items[rail.constraint].scope === 'drc') problems.push(`${at}：约束 ${rail.constraint} 标了只用于画板（scope 为 drc），不能当输入电源的依据`)
      for (const field of ['from', 'block', 'efficiency', 'or_from']) if (rail[field] !== undefined) problems.push(`${at}：输入电源不写 ${field}`)
      continue
    }
    if (rail.constraint !== undefined) problems.push(`${at}：只有输入电源写 constraint`)
    if (!nonEmpty(rail.from)) { problems.push(`${at}：from 要写上一级电源轨的名字`); continue }
    if (!blocks.has(rail.block?.trim())) problems.push(`${at}：block 要写做这个转换的模块，${rail.block ?? '（没写）'} 不在 blocks 里`)
    const feeds = railFeeds(rail)
    const either = feeds.length > 1
    duplicates(feeds, feed => feed.from, `${at}：上一级`, problems)
    const parents = feeds.map(feed => rails.get(feed.from))
    feeds.forEach((feed, i) => {
      const parent = parents[i]
      const where = i === 0 ? at : `${at}：or_from[${i - 1}]`
      if (parent === undefined) problems.push(`${where}：from 要写上一级电源轨的名字`)
      else if (parent === rail) problems.push(`${where}：from 不能是自己`)
      if (!SOURCES.includes(feed.source) || feed.source === 'input') problems.push(`${where}：source 只能是 linear / switching / direct`)
      if (feed.source === 'switching') {
        if (!(feed.efficiency > 0 && feed.efficiency <= 1)) problems.push(`${where}：开关电源要写 efficiency，大于 0、不超过 1`)
      } else if (feed.efficiency !== undefined) {
        problems.push(`${where}：只有开关电源写 efficiency`)
      }
      if (parent === undefined || parent === rail) return
      // 几路供电时，这条轨的最高电压可能是别的路带来的，这一路至少要稳得住最低的那个。
      const [out, name] = either ? [rail.min_v, '最低'] : [rail.max_v, '最高']
      if (feed.source === 'linear' && parent.min_v <= out) {
        problems.push(`${where}：线性稳压要有压差，${parent.name} 最低 ${parent.min_v}V，不高于输出${name} ${out}V；换开关电源或改电压`)
      }
      if (feed.source === 'direct' && !either && rail.max_v > parent.max_v) problems.push(`${where}：直通出来的电压不会高于 ${parent.name} 的 ${parent.max_v}V`)
      // 只按一路写电压范围，切到另一路时后级拿到的电压就没人核对。
      if (feed.source === 'direct' && either && rail.min_v > parent.min_v) problems.push(`${where}：由 ${parent.name} 直通供电时最低只有 ${parent.min_v}V，${rail.name} 的 min_v 写了 ${rail.min_v}V：电压范围要把每一路都包进去`)
      if (feed.source === 'direct' && either && rail.max_v < parent.max_v - DIRECT_DROP_V) problems.push(`${where}：由 ${parent.name} 直通供电时最高到 ${parent.max_v}V，${rail.name} 的 max_v 只写了 ${rail.max_v}V：电压范围要把每一路都包进去，后面的耐压、电平都照它核对`)
    })
    if (either && parents.every(Boolean) && feeds.every(feed => feed.source === 'direct')) {
      const top = Math.max(...parents.map(parent => parent.max_v))
      if (rail.max_v > top) problems.push(`${at}：直通出来的电压不会高于几路来源里最高的 ${top}V`)
    }
  }
  if (problems.length > 0) return problems
  // 电源树不能有环：从每条轨顺着每一路来源往上走，回到走过的轨就是环。
  const climb = (rail, path) => {
    for (const { from } of railFeeds(rail)) {
      const parent = rails.get(from)
      if (path.includes(parent.name)) problems.push(`电源树成环了：${[...path, parent.name].join(' → ')}`)
      else climb(parent, [...path, parent.name])
    }
  }
  for (const rail of data.rails) climb(rail, [rail.name])
  const cases = data.rails.reduce((count, rail) => count * Math.max(1, railFeeds(rail).length), 1)
  if (cases > MAX_CASES) problems.push(`or_from 组合出 ${cases} 种供电情况，最多算 ${MAX_CASES} 种：把实际不会出现的来源去掉`)
  return problems
}

function checkLoads(data, blocks, rails) {
  const problems = []
  duplicates(data.loads, load => `${load.block.trim()} 在 ${load.rail.trim()} 上的负载`, '', problems)
  const budgeted = new Set(data.rails.filter(rail => rail.source !== 'input').map(rail => rail.block.trim()))
  data.loads.forEach((load, index) => {
    const at = `loads[${index}]（${load.block} / ${load.rail}）`
    if (!blocks.has(load.block.trim())) problems.push(`${at}：模块不在 blocks 里`)
    if (!rails.has(load.rail.trim())) problems.push(`${at}：电源轨不在 rails 里`)
    if (load.typ_ma > load.max_ma) problems.push(`${at}：typ_ma 不能大于 max_ma`)
    budgeted.add(load.block.trim())
  })
  for (const name of blocks.keys()) if (!budgeted.has(name)) problems.push(`模块 ${name} 没有电流预算：在 loads 里写它在哪条轨上用多少电流，不耗电就写 0 并说明`)
  return problems
}

/**
 * 按电源树把各模块的最大电流逐级汇总到每条轨上，返回 Map<轨名, {direct, downstream, total}>（毫安）。
 * 有的轨能由几路里的一路供电（or_from）：每种供电情况各算一遍，每条轨取汇总最大的那种，不是几路相加。
 */
export function railTotals(data) {
  let cases = [new Map()]
  for (const rail of data.rails) {
    const feeds = railFeeds(rail)
    if (feeds.length > 0) cases = cases.flatMap(chosen => feeds.map(feed => new Map([...chosen, [rail, feed]])))
  }
  const worst = new Map()
  for (const chosen of cases) for (const [name, sum] of totalsWhen(data, chosen)) if (!(worst.get(name)?.total >= sum.total)) worst.set(name, sum)
  return worst
}

/** 一种供电情况下的汇总。chosen：轨 → 这时由哪一路供电。 */
function totalsWhen(data, chosen) {
  // 往上一级折算用没取整的数，免得逐级累积误差；给人看的三个数取整到 0.01mA，并保证 本级 + 下级 = 汇总。
  const exact = new Map()
  const total = (rail) => {
    if (exact.has(rail.name)) return exact.get(rail.name)
    const direct = data.loads.filter(load => load.rail.trim() === rail.name.trim()).reduce((sum, load) => sum + load.max_ma, 0)
    let downstream = 0
    for (const child of data.rails) {
      const feed = chosen.get(child)
      if (feed?.from !== rail.name.trim()) continue
      const out = total(child).total
      downstream += feed.source === 'switching' ? out * child.max_v / (rail.min_v * feed.efficiency) : out
    }
    const entry = { direct, total: direct + downstream }
    exact.set(rail.name, entry)
    return entry
  }
  for (const rail of data.rails) total(rail)
  return new Map([...exact].map(([name, entry]) => [name, { direct: round(entry.direct), downstream: round(round(entry.total) - round(entry.direct)), total: round(entry.total) }]))
}

function checkCurrents(data, totals) {
  const problems = []
  for (const rail of data.rails) {
    const { total } = totals.get(rail.name)
    const limit = round(rail.capacity_ma * (1 - BUDGET_MARGIN))
    if (total > limit) {
      problems.push(`电源轨 ${rail.name}：汇总电流 ${total}mA，超过供电能力 ${rail.capacity_ma}mA 留 ${Math.round(BUDGET_MARGIN * 100)}% 余量后的 ${limit}mA。减负载、换供电方案，或和用户确认后改契约里的指标`)
    }
  }
  return problems
}

function checkSignals(data, blocks, rails) {
  const problems = []
  duplicates(data.signals, signal => signal.name.trim(), '信号', problems)
  data.signals.forEach((signal, index) => {
    const at = `signals[${index}]（${signal.name}）`
    for (const key of ['from', 'to']) if (!blocks.has(signal[key].trim())) problems.push(`${at}：${key} 的模块 ${signal[key]} 不在 blocks 里`)
    if (signal.from.trim() === signal.to.trim()) problems.push(`${at}：from 和 to 是同一个模块，只写跨模块的信号`)
    const from = rails.get(signal.from_rail.trim())
    const to = rails.get(signal.to_rail.trim())
    if (from === undefined) problems.push(`${at}：from_rail ${signal.from_rail} 不在 rails 里`)
    if (to === undefined) problems.push(`${at}：to_rail ${signal.to_rail} 不在 rails 里`)
    if (from === undefined || to === undefined || nonEmpty(signal.shift)) return
    if (from.max_v > to.max_v + LEVEL_OVER_V) {
      problems.push(`${at}：驱动端 ${from.name} 最高 ${from.max_v}V，比接收端 ${to.name} 的 ${to.max_v}V 高出 ${LEVEL_OVER_V}V 以上，在 shift 里写怎么处理`)
    } else if (from.min_v < to.max_v * LEVEL_VIH_RATIO) {
      problems.push(`${at}：驱动端 ${from.name} 最低 ${from.min_v}V，不到接收端 ${to.name} 最高 ${to.max_v}V 的 ${LEVEL_VIH_RATIO} 倍，高电平可能认不出，在 shift 里写怎么处理`)
    }
  })
  return problems
}

function checkPins(data, blocks) {
  const problems = []
  const seen = new Map()
  data.pins.forEach((pin, index) => {
    const at = `pins[${index}]（${pin.block} ${pin.pin}）`
    if (!blocks.has(pin.block.trim())) problems.push(`${at}：模块不在 blocks 里`)
    const id = `${pin.block.trim()} ${pin.pin.trim().toUpperCase()}`
    if (seen.has(id)) problems.push(`${at}：这个引脚已经分给 ${seen.get(id)}，不能再接 ${pin.signal}`)
    else seen.set(id, pin.signal)
  })
  return problems
}

/** 核对一份系统预算，返回 { problems, totals }。 */
export function checkBudget(data, contract) {
  const shape = checkShape(data)
  if (shape.length > 0) return { problems: shape }
  const blocks = new Map(data.blocks.map(block => [block.name.trim(), block]))
  const structure = [...checkBlocks(data, contract), ...checkRails(data, contract, blocks)]
  if (structure.length > 0) return { problems: structure }
  const rails = new Map(data.rails.map(rail => [rail.name.trim(), rail]))
  const loads = checkLoads(data, blocks, rails)
  if (loads.length > 0) return { problems: loads }
  const totals = railTotals(data)
  return { problems: [...checkCurrents(data, totals), ...checkSignals(data, blocks, rails), ...checkPins(data, blocks)], totals }
}

const cell = value => String(value ?? '').replaceAll('|', '\\|').replace(/\r?\n/gu, ' ')
const row = values => `| ${values.map(cell).join(' | ')} |`
const SOURCE_NAMES = { input: '输入', linear: '线性', switching: '开关', direct: '直通' }

function renderMarkdown(contract, data, totals) {
  const lines = [
    '# 系统预算',
    '',
    `需求契约第 ${contract.revision} 版。电流是选型之前按同类器件估的，每条电源轨留 ${Math.round(BUDGET_MARGIN * 100)}% 余量。`,
    '',
    '## 模块',
    '',
    '| 模块 | 功能 | 约束 |',
    '|---|---|---|',
    ...data.blocks.map(block => row([block.name, block.function, block.constraints.join(' ')])),
    '',
    '## 电源树',
    '',
    '| 电源轨 | 电压 | 来源 | 本级负载 | 下级折算 | 汇总 | 供电能力 | 占用 | 供电能力的出处 |',
    '|---|---|---|---|---|---|---|---|---|',
    ...data.rails.map((rail) => {
      const sum = totals.get(rail.name)
      const source = rail.source === 'input'
        ? `输入（${rail.constraint}）`
        : `${railFeeds(rail).map(feed => `${feed.from} 经 ${rail.block}（${SOURCE_NAMES[feed.source]}${feed.source === 'switching' ? `，效率 ${feed.efficiency}` : ''}）`).join(' 或 ')}`
      return row([rail.name, rail.min_v === rail.max_v ? `${rail.max_v}V` : `${rail.min_v}~${rail.max_v}V`, source, `${sum.direct}mA`, `${sum.downstream}mA`, `${sum.total}mA`, `${rail.capacity_ma}mA`, `${Math.round(sum.total / rail.capacity_ma * 100)}%`, rail.capacity_basis])
    }),
    '',
    ...(data.rails.some(rail => railFeeds(rail).length > 1) ? ['写“或”的，同一时刻只有一路供电：每种情况各算一遍，表里是每条轨最大的那种，所以几条轨的数不一定同时出现。', ''] : []),
    '## 负载',
    '',
    '| 模块 | 电源轨 | 典型 | 最大 | 依据 |',
    '|---|---|---|---|---|',
    ...data.loads.map(load => row([load.block, load.rail, `${load.typ_ma}mA`, `${load.max_ma}mA`, load.basis])),
    '',
  ]
  if (data.signals.length > 0) {
    lines.push('## 跨模块信号', '', '| 信号 | 从 | 到 | 驱动端电源 | 接收端电源 | 电平处理 |', '|---|---|---|---|---|---|',
      ...data.signals.map(signal => row([signal.name, signal.from, signal.to, signal.from_rail, signal.to_rail, signal.shift ?? '电平一致'])), '')
  }
  if (data.pins.length > 0) {
    lines.push('## 引脚分配', '', '| 模块 | 引脚 | 功能 | 信号 |', '|---|---|---|---|', ...data.pins.map(pin => row([pin.block, pin.pin, pin.function, pin.signal])), '')
  }
  return lines.join('\n')
}

/** 读已通过的系统预算；没有时返回 undefined（闸门被豁免，或是加这一步之前的工程）。 */
export async function readBudget(projectDir) {
  const raw = await readFile(join(projectDir, BUDGET_JSON), 'utf8').catch(() => undefined)
  return raw === undefined ? undefined : JSON.parse(raw)
}

async function previousBudget(projectDir) {
  const saved = await readBudget(projectDir)
  if (saved === undefined) return undefined
  return { revision: saved.revision, blocks: saved.blocks, rails: saved.rails.map(({ direct_ma: _d, downstream_ma: _s, total_ma: _t, ...rail }) => rail), loads: saved.loads, signals: saved.signals, pins: saved.pins }
}

/** 构造 budget 闸门的执行器。只在本地核对，支持预检。 */
export function createBudgetRunner() {
  async function budget({ projectDir, contract, data, check = false }) {
    const needs = async rejected => ({
      needs: {
        instructions: BUDGET_INSTRUCTIONS,
        schema: BUDGET_SCHEMA,
        ...(rejected !== undefined ? { rejected } : {}),
        ...(await previousBudget(projectDir).then(previous => (previous ? { previous } : {}))),
        hint: rejected !== undefined
          ? '系统预算被退回，按 rejected 逐条改正后，用 run 重新交回整份：{"data":{"budget":{...}}}。电流超了而契约指标压不下来时，停下来问用户'
          : '按 instructions 做系统预算，用 run 交回：{"data":{"budget":{"blocks":[...],"rails":[...],"loads":[...],"signals":[...],"pins":[...]}}}。有 previous 时是上一版的预算，只改受需求变更影响的部分',
      },
    })
    if (data === undefined) return needs()
    const { problems, totals } = checkBudget(data, contract)
    if (problems.length > 0) return needs(problems)

    const tightest = data.rails.map(rail => ({ name: rail.name, usage: totals.get(rail.name).total / rail.capacity_ma })).sort((a, b) => b.usage - a.usage)[0]
    const note = `${data.blocks.length} 个模块，${data.rails.length} 条电源轨，占用最高的是 ${tightest.name}（${Math.round(tightest.usage * 100)}%）；${data.signals.length} 个跨模块信号，${data.pins.length} 个引脚分配。电流是选型前的估算`
    if (check) return { checked: { note } }

    await mkdir(join(projectDir, 'wish'), { recursive: true })
    const saved = {
      revision: contract.revision,
      at: new Date().toISOString(),
      margin: BUDGET_MARGIN,
      blocks: data.blocks,
      rails: data.rails.map((rail) => {
        const sum = totals.get(rail.name)
        return { ...rail, direct_ma: sum.direct, downstream_ma: sum.downstream, total_ma: sum.total }
      }),
      loads: data.loads,
      signals: data.signals,
      pins: data.pins,
    }
    await writeFile(join(projectDir, BUDGET_JSON), `${JSON.stringify(saved, null, 2)}\n`, 'utf8')
    await writeFile(join(projectDir, BUDGET_MD), renderMarkdown(contract, data, totals), 'utf8')
    return { status: 'pass', evidence: BUDGET_MD, note }
  }
  budget.check = true
  return budget
}
