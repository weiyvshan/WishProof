// 闸门 integration：整板集成检查。每个模块单独查过之后，把它们放在一起看：
// 用各模块按实际器件算出的电流，顺着系统预算的电源树重新汇总，每条电源轨仍要留出余量；
// 每条电源轨在原理图上有对应的网络，模块在哪条轨上算了电流就真的接在那条轨上，接了的也都算了电流；
// 跨模块的信号网络逐个对到系统预算里的信号上，两端的模块对得上。
// 电流和连接都由程序从前面几步的结果里算，只有“哪个网络是预算里的哪个信号”要 Agent 交。只在本地核对。
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BUDGET_MARGIN, railFeeds, railTotals, readBudget } from './budget.js'
import { connectivity, readModules } from './module.js'

export const INTEGRATION_INSTRUCTIONS = `整板集成检查。总电流和电源连接由程序核对；这一步只要你把跨模块的信号网络对到系统预算的信号上，交回 interfaces。
- crossing 里是原理图上跨了两个以上模块的信号网络，signals 里是系统预算的跨模块信号。
- interfaces 里每个跨模块网络一条：net（网络名）、signal（它是系统预算里的哪个信号）。一个信号可以对应几个网络（比如中间串了电阻）。
- 预算里没有的跨模块连接，说明预算漏了：把 budget 登记为 fail 退回去补上，不要硬套到别的信号上。`

export const INTEGRATION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['interfaces'],
  properties: {
    interfaces: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['net', 'signal'],
        properties: { net: { type: 'string' }, signal: { type: 'string', description: '系统预算里的信号名' } },
      },
    },
  },
}

const INTEGRATION_JSON = 'wish/integration.json'
const INTEGRATION_MD = 'wish/integration.md'

const round = value => Math.round(value * 100) / 100
const upper = value => String(value).trim().toUpperCase()
const nonEmpty = value => typeof value === 'string' && value.trim() !== ''

async function readJson(projectDir, file) {
  const raw = await readFile(join(projectDir, file), 'utf8').catch(() => undefined)
  return raw === undefined ? undefined : JSON.parse(raw)
}

/** 每个网络碰到了哪些模块：Map<网络名, Set<模块名>>。 */
function modulesOnNets(wiring, owner) {
  const touched = new Map()
  for (const net of wiring.nets.values()) {
    touched.set(net.name, new Set(net.pins.map(pin => owner.get(pin.slice(0, pin.indexOf('.')))).filter(Boolean)))
  }
  return touched
}

/**
 * 程序自己能算的部分：总电流、电源连接、跨模块网络清单。
 * @returns {{rails: object[], problems: string[], crossing: object[]}}
 */
export function integrate({ circuit, budget, modules }) {
  const wiring = connectivity(circuit)
  const owner = new Map(modules.modules.flatMap(module => module.refs.map(ref => [ref, module.name.trim()])))
  const touched = modulesOnNets(wiring, owner)
  const railOf = new Map(modules.nets.filter(net => net.rail !== undefined).map(net => [upper(net.net), net.rail.trim()]))
  const problems = []

  // 1. 总电流：用模块检查里的实际电流替换预算里的估算，顺着同一棵电源树汇总。
  const loads = modules.modules.flatMap(module => module.loads.map(load => ({ block: module.name.trim(), rail: load.rail.trim(), typ_ma: load.typ_ma, max_ma: load.max_ma })))
  const totals = railTotals({ rails: budget.rails, loads })
  const rails = budget.rails.map((rail) => {
    const sum = totals.get(rail.name)
    const limit = round(rail.capacity_ma * (1 - BUDGET_MARGIN))
    if (sum.total > limit) problems.push(`电源轨 ${rail.name}：按实际器件汇总是 ${sum.total}mA，超过供电能力 ${rail.capacity_ma}mA 留 ${Math.round(BUDGET_MARGIN * 100)}% 余量后的 ${limit}mA（预算时估的是 ${rail.total_ma}mA）`)
    return { name: rail.name, capacity_ma: rail.capacity_ma, budget_ma: rail.total_ma, direct_ma: sum.direct, downstream_ma: sum.downstream, total_ma: sum.total, usage: round(sum.total / rail.capacity_ma), nets: [...railOf].filter(([, name]) => name === rail.name.trim()).map(([net]) => net) }
  })

  // 2. 电源连接：轨有网络；算了电流的模块接在这条轨上；接在轨上的模块都算了电流。
  for (const rail of rails) if (rail.nets.length === 0) problems.push(`电源轨 ${rail.name}：原理图里没有哪个网络标成这条轨`)
  const onRail = (module, rail) => rails.find(item => item.name.trim() === rail)?.nets.some(net => touched.get(net)?.has(module)) ?? false
  for (const load of loads) {
    if (load.max_ma > 0 && !onRail(load.block, load.rail)) problems.push(`模块 ${load.block} 在 ${load.rail} 上算了 ${load.max_ma}mA，但它没有器件接在这条轨的网络上`)
  }
  for (const rail of budget.rails) {
    const name = rail.name.trim()
    // 做转换的模块碰这条轨是应该的：产生它的那个模块，和从它取电产生下一级的模块。
    const converters = new Set([rail.block?.trim(), ...budget.rails.filter(child => railFeeds(child).some(feed => feed.from === name)).map(child => child.block.trim())])
    for (const module of modules.modules.map(item => item.name.trim())) {
      if (onRail(module, name) && !converters.has(module) && !loads.some(load => load.block === module && load.rail === name)) {
        problems.push(`模块 ${module} 有器件接在电源轨 ${rail.name} 上，但系统预算和模块检查都没有算它在这条轨上的电流`)
      }
    }
  }
  const grounds = [...wiring.nets.values()].filter(net => net.kind === 'ground' || net.kind === 'analog_ground').map(net => net.name)
  for (const module of modules.modules) {
    const name = module.name.trim()
    if (module.loads.some(load => load.max_ma > 0) && !grounds.some(net => touched.get(net).has(name))) problems.push(`模块 ${name} 有电流但没有器件接地`)
  }

  // 3. 跨模块的信号网络：不是地、不是电源轨，却碰到两个以上模块的。
  const crossing = [...wiring.nets.values()]
    .filter(net => !grounds.includes(net.name) && !railOf.has(net.name) && touched.get(net.name).size > 1)
    .map(net => ({ net: net.name, modules: [...touched.get(net.name)], pins: net.pins }))
  return { rails, problems, crossing }
}

/** 核对 Agent 交回的网络和信号的对应。返回要退回改的问题。 */
export function checkInterfaces(data, crossing, budget) {
  if (data === null || typeof data !== 'object' || !Array.isArray(data.interfaces)) return ['需要 {"interfaces":[{"net":"...","signal":"..."}]}']
  const problems = []
  const signals = new Map(budget.signals.map(signal => [signal.name.trim(), signal]))
  const nets = new Map(crossing.map(entry => [entry.net, entry]))
  const mapped = new Set()
  const usedSignals = new Set()
  data.interfaces.forEach((entry, index) => {
    const at = `interfaces[${index}]`
    if (!nonEmpty(entry?.net) || !nonEmpty(entry?.signal)) { problems.push(`${at} 要写 net 和 signal`); return }
    const net = nets.get(upper(entry.net))
    if (net === undefined) { problems.push(`${at}：${entry.net} 不是跨模块的信号网络（有：${[...nets.keys()].join('、') || '无'}）`); return }
    if (mapped.has(net.net)) { problems.push(`${at}：网络 ${net.net} 写了两次`); return }
    mapped.add(net.net)
    const signal = signals.get(entry.signal.trim())
    if (signal === undefined) { problems.push(`${at}：系统预算里没有信号 ${entry.signal}（有：${[...signals.keys()].join('、') || '无'}）。预算漏了就把 budget 登记为 fail 退回去补`); return }
    usedSignals.add(signal.name.trim())
    // 网络两头的模块要落在这个信号的两端；中间串了器件时，一个网络可能只碰到其中一端和串的那个模块。
    const ends = [signal.from.trim(), signal.to.trim()]
    const outside = net.modules.filter(module => !ends.includes(module))
    if (outside.length > 0) problems.push(`${at}：网络 ${net.net} 接到了模块 ${outside.join('、')}，但信号 ${signal.name} 在预算里是 ${signal.from} → ${signal.to}`)
  })
  for (const net of nets.keys()) if (!mapped.has(net)) problems.push(`跨模块网络 ${net} 没有对到系统预算的信号上`)
  for (const name of signals.keys()) if (!usedSignals.has(name)) problems.push(`系统预算里的信号 ${name} 在原理图上没有对应的跨模块网络`)
  return problems
}

const cell = value => String(value ?? '').replaceAll('|', '\\|').replace(/\r?\n/gu, ' ')
const row = values => `| ${values.map(cell).join(' | ')} |`

function renderMarkdown(contract, result, interfaces) {
  return [
    '# 整板集成检查',
    '',
    `需求契约第 ${contract.revision} 版。电流用模块检查里按实际器件算出的数，顺着系统预算的电源树汇总，每条电源轨留 ${Math.round(BUDGET_MARGIN * 100)}% 余量。`,
    '',
    result.problems.length === 0 ? '结论：通过。' : `结论：有 ${result.problems.length} 个问题。`,
    '',
    ...result.problems.map(problem => `- ${problem}`),
    ...(result.problems.length > 0 ? [''] : []),
    '## 总电流',
    '',
    '| 电源轨 | 原理图上的网络 | 本级负载 | 下级折算 | 汇总 | 预算时的估算 | 供电能力 | 占用 |',
    '|---|---|---|---|---|---|---|---|',
    ...result.rails.map(rail => row([rail.name, rail.nets.join('、'), `${rail.direct_ma}mA`, `${rail.downstream_ma}mA`, `${rail.total_ma}mA`, `${rail.budget_ma}mA`, `${rail.capacity_ma}mA`, `${Math.round(rail.usage * 100)}%`])),
    '',
    '## 跨模块信号',
    '',
    ...(result.crossing.length === 0
      ? ['没有跨模块的信号网络。', '']
      : ['| 网络 | 碰到的模块 | 引脚 | 预算里的信号 |', '|---|---|---|---|',
          ...result.crossing.map(entry => row([entry.net, entry.modules.join('、'), entry.pins.join(' '), interfaces.get(entry.net) ?? ''])), '']),
    '没有核对的：信号两端的逻辑电平门限（高电平够不够高）、时序、信号完整性；每个引脚接的网络电压不超过手册允许值已经在模块检查里查过。',
    '',
  ].join('\n')
}

/** 构造 integration 闸门的执行器。只在本地核对，支持预检。 */
export function createIntegrationRunner() {
  async function integration({ projectDir, contract, data, check = false }) {
    const schematic = await readJson(projectDir, 'wish/schematic.json')
    if (schematic?.circuit === undefined) return { blocked: '缺 wish/schematic.json，先过 erc 闸门画出原理图' }
    const modules = await readModules(projectDir)
    if (modules === undefined) return { blocked: '缺 wish/module.json，先过 module 闸门' }
    const budget = await readBudget(projectDir)
    if (budget === undefined) return { blocked: '缺 wish/budget.json：整板的总电流要顺着系统预算的电源树汇总，先过 budget 闸门' }

    const result = integrate({ circuit: schematic.circuit, budget, modules })
    const needsMapping = result.crossing.length > 0 || budget.signals.length > 0
    const needs = rejected => ({
      needs: {
        instructions: INTEGRATION_INSTRUCTIONS,
        schema: INTEGRATION_SCHEMA,
        ...(rejected !== undefined ? { rejected } : {}),
        crossing: result.crossing,
        signals: budget.signals.map(signal => ({ name: signal.name, from: signal.from, to: signal.to })),
        hint: rejected !== undefined
          ? '对应关系被退回，按 rejected 改正后重新交回：{"data":{"integration":{"interfaces":[...]}}}'
          : '把 crossing 里的每个网络对到 signals 里的一个信号，用 run 交回：{"data":{"integration":{"interfaces":[{"net":"...","signal":"..."}]}}}',
      },
    })
    if (needsMapping && data === undefined) return needs()
    const interfaces = new Map()
    if (needsMapping) {
      const problems = checkInterfaces(data, result.crossing, budget)
      if (problems.length > 0) return needs(problems)
      for (const entry of data.interfaces) interfaces.set(upper(entry.net), entry.signal.trim())
    }

    const tightest = [...result.rails].sort((a, b) => b.usage - a.usage)[0]
    const summary = `${result.rails.length} 条电源轨按实际器件重新汇总，占用最高的是 ${tightest.name}（${tightest.total_ma}mA，${Math.round(tightest.usage * 100)}%）；${result.crossing.length} 个跨模块信号网络都对到了系统预算的信号上`
    if (check) {
      return { checked: { note: result.problems.length === 0 ? summary : `对应关系没有问题，但整板有 ${result.problems.length} 个问题，正式交回后这个闸门不通过：${result.problems.join('；')}` } }
    }
    await mkdir(join(projectDir, 'wish'), { recursive: true })
    await writeFile(join(projectDir, INTEGRATION_JSON), `${JSON.stringify({ revision: contract.revision, at: new Date().toISOString(), margin: BUDGET_MARGIN, rails: result.rails, crossing: result.crossing.map(entry => ({ ...entry, signal: interfaces.get(entry.net) })), problems: result.problems }, null, 2)}\n`, 'utf8')
    await writeFile(join(projectDir, INTEGRATION_MD), renderMarkdown(contract, result, interfaces), 'utf8')
    if (result.problems.length > 0) {
      return {
        status: 'fail',
        evidence: INTEGRATION_MD,
        note: `整板集成检查有 ${result.problems.length} 个问题：${result.problems.slice(0, 5).join('；')}。看问题出在哪一步，把那一步的闸门登记为 fail 退回去重做（电流算错了退 module，器件要换退 selection，预算要改退 budget），改完再回到这里`,
      }
    }
    return { status: 'pass', evidence: INTEGRATION_MD, note: `${summary}。信号的逻辑电平门限和时序没有核对` }
  }
  integration.check = true
  return integration
}
