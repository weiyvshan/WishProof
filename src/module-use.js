// 在工程里用模块库：按需求筛模块、把选中的模块展开进选型和连接关系、记下用了哪一版、停用后提醒。
//
// 展开由程序做，Agent 只写端口接到工程的哪个网络、可调的器件取什么值：模块里的连接没有机会被抄错。
// 要改模块里的电路，就不用这个模块，自己画。十三个闸门照跑：模块只是预填，不免检。
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inferNetKind, NET_NAME } from './circuit-schema.js'
import { evaluate } from './expr.js'
import { CATEGORIES, checkValue, INTERFACES, MEASURES, moduleDigest, parseValue, renderText } from './library.js'
import { checkSpec, modulePins } from './module-bind.js'
import { scanLibrary } from './module-store.js'
import { railFeeds } from './gates/budget.js'

const TEXT = { type: 'string', minLength: 1 }
const list = (required, properties, extra = {}) => ({ type: 'array', items: { type: 'object', additionalProperties: false, required, properties }, ...extra })
const listed = items => items.join('、')
/** 写了两次的名字。 */
const repeated = names => [...new Set(names.filter((name, i) => names.indexOf(name) !== i))]

// ---------- 按需求筛 ----------

export const NEEDS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['module_needs'],
  properties: {
    module_needs: list(['block', 'category', 'power', 'interfaces'], {
      block: { ...TEXT, description: '系统预算里的模块名，每个都要写一条' },
      category: { type: ['string', 'null'], enum: [...CATEGORIES, null], description: '功能分类；都不合适写 null' },
      why: { ...TEXT, description: 'category 为 null 时必填：为什么哪个分类都不合适' },
      measures: { type: 'array', minItems: 1, items: { type: 'string', enum: MEASURES }, description: '传感器必填：要测什么。不在列表里的，category 写 null' },
      power: list(['role', 'rail', 'max_ma'], { role: { type: 'string', enum: ['power_in', 'power_out'], description: 'power_in 从这条轨取电 | power_out 往这条轨供电（充电模块往电池充电也算）' }, rail: { ...TEXT, description: '系统预算里的电源轨名' }, max_ma: { type: 'number', minimum: 0, description: '最多取多少、要能供多少' } }, { description: '这块接哪些电源轨' }),
      interfaces: { type: 'array', items: { type: 'string', enum: INTERFACES }, description: '要有哪些接口，没有写空数组' },
    }, { minItems: 1 }),
  },
}

export const MODULE_CHOICES_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['module_choices'],
  properties: { module_choices: list(['block', 'module', 'approved_by'], { block: TEXT, module: { type: ['string', 'null'], description: '选中的模块 id；用户不用库里的写 null' }, approved_by: { ...TEXT, description: '用户同意的原话' } }) },
}

/** 端口的一个限值：固定的数，或参数的可调范围。返回 [最小, 最大]。 */
function reach(limit, data) {
  if (typeof limit !== 'object' || limit === null) return limit === undefined ? undefined : [limit, limit]
  const param = data.params.find(item => item.id === limit.param)
  return param && [param.min, param.max]
}
const EPS = 1e-9
/** 电池、稳压输出的上限差几个百分点是误差，不算不合适。 */
const NEAR = 0.03

/** 充电电流本身有一成左右的误差。 */
const CHARGE_NEAR = 0.1

/** 可调参数定下来以后，用实际的值代替可调范围再核对。 */
const settled = (data, params) => ({ ...data, params: data.params.map((param) => { const value = params.find(item => item.id === param.id)?.value; return value === undefined ? param : { ...param, min: value, max: value } }) })

/** 一个电源端口接到一条轨上合不合适：返回原因。current 是要取、要供多少，不给就只比电压。 */
function portProblem(port, data, range, rail, current) {
  const [low, high, amps] = [reach(port.min_v, data), reach(port.max_v, data), reach(port.max_ma, data)]
  if (port.role === 'power_in') {
    if (low && range.min_v < low[0] - EPS) return `${port.net} 最低要 ${low[0]}V，${rail} 会低到 ${range.min_v}V`
    if (high && range.max_v > high[1] + EPS) return `${port.net} 最高 ${high[1]}V，${rail} 会到 ${range.max_v}V`
    return undefined
  }
  // 能调的看调得到调不到；固定的看最高电压对不对得上（电池类输出的下限取决于电池，不比）。
  const adjustable = typeof port.max_v === 'object'
  // 取电模块的输出跟着插座来的电压走，预算的范围落在它里面就行；但上限要像 5V 的样子，锂电池轨满电最高 4.4V，不能直接接上来。
  const follows = data.card.category === '取电' && low && range.min_v >= low[0] - EPS && range.max_v <= high[1] + EPS && range.max_v >= 4.5
  const off = high && !follows && (adjustable ? high[1] < range.min_v * (1 - NEAR) || high[0] > range.max_v * (1 + NEAR) : Math.abs(high[1] - range.max_v) > range.max_v * NEAR && !(low && low[0] >= range.min_v && high[1] <= range.max_v))
  if (off) return `${port.net} 输出${!adjustable ? `最高 ${high[1]}V` : high[0] === high[1] ? `现在是 ${high[0]}V` : `能调 ${high[0]}～${high[1]}V`}，${rail} 要 ${range.min_v}～${range.max_v}V`
  if (amps === undefined || current === undefined) return undefined
  // 充电电流大了会伤电池，两头都要对得上；别的输出只要够用。
  const charging = data.card.category === '充电'
  if (amps[1] < current * (charging ? 1 - CHARGE_NEAR : 1) - EPS) return `${port.net} 最多 ${amps[1]}mA，要 ${current}mA`
  if (charging && amps[0] > current * (1 + CHARGE_NEAR) + EPS) return `${port.net} 充电电流有 ${amps[0]}mA，只要 ${current}mA，电池会过流`
  return undefined
}

/** 一个模块合不合这块的需求：返回不合适的原因，空的就是合适。rails：轨名 → {min_v, max_v}。 */
export function misfit(need, data, rails) {
  const why = []
  if (data.status !== 'usable') why.push(data.status === 'retired' ? `已停用：${data.retired.reason}` : '还没批准')
  for (const role of ['power_in', 'power_out']) {
    const count = new Set(need.power.filter(item => item.role === role).map(item => item.rail)).size
    const ports = data.ports.filter(port => port.role === role)
    if (ports.length > 0 && count > ports.length) why.push(`只有 ${ports.length} 路${role === 'power_in' ? '电源输入' : '输出'}，这块要接 ${count} 条轨`)
  }
  for (const { role, rail, max_ma: current } of need.power) {
    const range = rails.get(rail)
    if (range === undefined) { why.push(`系统预算里没有 ${rail}`); continue }
    const ports = data.ports.filter(port => port.role === role)
    if (ports.length === 0) { why.push(role === 'power_in' ? `没有电源输入，接不到 ${rail}` : `没有电源输出，供不了 ${rail}`); continue }
    const reasons = ports.map(port => portProblem(port, data, range, rail, current))
    if (reasons.every(Boolean)) why.push(reasons[0])
  }
  // 反过来看：模块每一路必接的电源，都要有合适的轨。没写取电的（如取电模块接的是插座）不查。
  const feeds = need.power.filter(item => item.role === 'power_in' && rails.has(item.rail))
  if (why.length === 0 && feeds.length > 0) for (const port of data.ports.filter(item => item.role === 'power_in' && item.required)) {
    if (feeds.every(item => portProblem(port, data, rails.get(item.rail), item.rail))) why.push(`${port.net} 必须接 ${reach(port.min_v, data)?.[0]}～${reach(port.max_v, data)?.[1]}V，这块接的轨里没有合适的`)
  }
  if (data.card.measures !== undefined) {
    const blind = (need.measures ?? []).filter(item => !data.card.measures.includes(item))
    if (blind.length > 0) why.push(`测的是${listed(data.card.measures)}，不测${listed(blind)}`)
  }
  const has = new Set(data.ports.flatMap(port => port.interfaces ?? []))
  if (mapsPins(data)) for (const item of MAPPED) has.add(item)
  const lacking = need.interfaces.filter(item => !has.has(item))
  if (lacking.length > 0) why.push(`没有 ${listed(lacking)} 接口${mapsPins(data) ? '（模块里没有列；芯片有没有、能不能映射到通用引脚，要查手册）' : ''}`)
  return why
}

/** 主控的通用引脚一般能映射成这些接口；模块里按规矩只写 gpio。别的模块的 gpio 是状态脚，不算。 */
const MAPPED = ['i2c', 'spi', 'uart']
const mapsPins = data => data.card.category === '主控' && data.ports.some(port => port.interfaces?.includes('gpio'))

/** 合适，但要提醒一句的。 */
function cautions(need, data) {
  const listedAs = new Set(data.ports.flatMap(port => port.interfaces ?? []))
  const mapped = mapsPins(data) ? need.interfaces.filter(item => MAPPED.includes(item) && !listedAs.has(item)) : []
  const inputs = [data.ports, need.power].map(items => items.filter(item => item.role === 'power_in'))
  const short = inputs.every(items => items.length === 1) && typeof inputs[0][0].max_ma === 'number' && inputs[0][0].max_ma > inputs[1][0].max_ma
  return [
    ...(need.measures !== undefined && data.card.measures === undefined ? [`模块没写测什么，对着手册确认能测${listed(need.measures)}`] : []),
    ...(mapped.length > 0 ? [`没有专门列 ${listed(mapped)}，按通用引脚映射算有，选型时对着手册确认`] : []),
    ...(short ? [`${inputs[0][0].net} 要求电源能供 ${inputs[0][0].max_ma}mA，需求里写的是 ${inputs[1][0].max_ma}mA`] : []),
  ]
}

/** 需求本身对不对：每个功能块一条，轨在预算里，预算里有负载的轨没有漏写。 */
export function checkNeeds(data, budget, { measures = true } = {}) {
  const problems = []
  checkValue(data, NEEDS_SCHEMA, '', problems)
  if (problems.length > 0) return problems
  const blocks = budget.blocks.map(block => block.name.trim())
  const seen = data.module_needs.map(need => need.block.trim())
  const rails = new Set((budget.rails ?? []).map(rail => rail.name.trim()))
  const missing = blocks.filter(name => !seen.includes(name))
  if (missing.length > 0) problems.push(`这些功能块没有写：${listed(missing)}`)
  for (const [i, need] of data.module_needs.entries()) {
    const name = need.block.trim()
    if (!blocks.includes(name)) problems.push(`“${name}”不在系统预算的模块里（${listed(blocks)}）`)
    if (seen.indexOf(name) !== i) problems.push(`“${name}”写了两次`)
    if (need.category === null && need.why === undefined) problems.push(`“${name}”没有分类，要写 why`)
    if (measures && need.category === '传感器' && need.measures === undefined) problems.push(`“${name}”是传感器，要写 measures：测什么`)
    if (need.category !== '传感器' && need.measures !== undefined) problems.push(`“${name}”不是传感器，不写 measures`)
    for (const { rail } of need.power) if (!rails.has(rail)) problems.push(`“${name}”的电源轨 ${rail} 不在系统预算里（${listed([...rails])}）`)
    const loads = (budget.loads ?? []).filter(load => load.block.trim() === name)
    const outputs = (budget.rails ?? []).filter(rail => rail.block?.trim() === name)
    const [drawn, made] = [
      // 分压检测这类零点几毫安以下的不算这块的电源；接错电压的到原理图那一步还会核对。
      loads.filter(load => load.max_ma >= 0.1).map(load => load.rail.trim()),
      // 它产生的轨，和它从哪条轨转换来的。
      outputs.flatMap(rail => [rail.name.trim(), ...railFeeds(rail).map(feed => feed.from)]),
    ]
    // 方向、电流和预算对不上，筛出来的就是错的。
    const less = (given, budgeted) => given < budgeted * 0.99 - EPS
    for (const rail of outputs.map(item => item.name.trim())) if (need.power.some(item => item.rail === rail) && !need.power.some(item => item.rail === rail && item.role === 'power_out')) problems.push(`${rail} 是“${name}”产生的，要写 power_out`)
    for (const rail of outputs) for (const item of need.power) if (item.role === 'power_out' && item.rail === rail.name.trim() && less(item.max_ma, rail.total_ma ?? 0)) problems.push(`“${name}”往 ${item.rail} 供 ${item.max_ma}mA，系统预算里这条轨要 ${rail.total_ma}mA`)
    // 电池、插座来的电在预算里算输入，不写是哪块供的：不要求写，就没人核对供多少。
    const supplies = need.power.filter(item => item.role === 'power_out')
    if (['取电', '充电', '降压', '线性稳压'].includes(need.category) && supplies.length === 0) problems.push(`“${name}”是${need.category}，要写一条 power_out：往哪条轨供多少`)
    if (need.category === '取电') for (const item of supplies) { const total = (budget.rails ?? []).find(rail => rail.name.trim() === item.rail)?.total_ma ?? 0; if (!outputs.some(rail => rail.name.trim() === item.rail) && less(item.max_ma, total)) problems.push(`“${name}”往 ${item.rail} 供 ${item.max_ma}mA，系统预算里这条轨要 ${total}mA`) }
    for (const load of loads) for (const item of need.power) if (item.role === 'power_in' && item.rail === load.rail.trim() && less(item.max_ma, load.max_ma)) problems.push(`“${name}”从 ${item.rail} 取 ${item.max_ma}mA，系统预算里写的是 ${load.max_ma}mA`)
    const unsaid = [...new Set([...drawn, ...made])].filter(rail => !need.power.some(item => item.rail === rail))
    if (unsaid.length > 0) problems.push(`“${name}”在系统预算里还接着 ${listed(unsaid)}，power 里没有写`)
  }
  return problems
}

/** 用了模块的功能块，挑模块时写的需求还够不够现在的预算。 */
export function outgrown(kept, needs, budget) {
  const names = kept.map(item => item.block).filter(name => needs.has(name) && budget?.blocks.some(block => block.name.trim() === name))
  if (names.length === 0) return []
  return checkNeeds({ module_needs: names.map(name => needs.get(name)) }, { ...budget, blocks: budget.blocks.filter(block => names.includes(block.name.trim())) }, { measures: false }) // 以前挑的没有这一项，不为它重来
}

/** 给每个功能块筛模块：[{block, category, fits: [...], misses: [{id, why}]}]。 */
export function matchModules(needs, modules, budget) {
  const rails = new Map((budget.rails ?? []).map(rail => [rail.name.trim(), rail]))
  return needs.map((need) => {
    const same = need.category === null ? [] : modules.filter(({ data }) => data.card.category === need.category)
    const judged = same.map(item => ({ ...item, why: misfit(need, item.data, rails) }))
    return {
      block: need.block.trim(),
      category: need.category,
      ...(need.why ? { why: need.why } : {}),
      fits: judged.filter(item => item.why.length === 0).map((item) => { const notes = cautions(need, item.data); return { ...describe(item), ...(notes.length > 0 ? { cautions: notes } : {}) } }),
      misses: judged.filter(item => item.why.length > 0).map(item => ({ id: item.id, why: item.why })),
    }
  })
}

/** 某一步要用上的注意事项；没标是哪一步的，选型和原理图时给。 */
const notesAt = (data, stage) => data.card.notes.filter(note => (note.stage ?? ['circuit']).includes(stage)).map(note => `${note.when ? `${note.when}：` : ''}${note.text}`)

/** 给用户看的一个模块。 */
export const describe = ({ id, data, private: hidden }) => ({
  id, version: data.version, function: data.card.function,
  core: data.parts.find(part => part.ref === data.card.core)?.mpn,
  parts: data.parts.length, trust: data.trust,
  ...(data.approval?.delegated ? { waiting: '这个模块是代审通过的，用户还没有亲自确认' } : {}),
  ...(hidden ? { private: true } : {}),
  not_for: data.card.not_for,
  ...(data.card.measures ? { measures: data.card.measures } : {}),
  ...(notesAt(data, 'choose').length > 0 ? { notes: notesAt(data, 'choose') } : {}),
  needs: [...new Set(data.ports.flatMap(port => (port.needs ?? []).map(need => `${port.net}：${need}`)))],
  params: data.params.map(({ id: name, unit, default: value, min, max }) => `${name} 现在 ${value}${unit}，能调 ${min}～${max}${unit}`),
})

// ---------- 记进工程 ----------

export const MODULES_JSON = 'wish/core-modules.json'
/** 副本的内容：数据和定料。对解析后的内容算，换行变了不算改。 */
const copyDigest = (data, binding) => moduleDigest(data, binding)

/** 把选中的模块复制进工程，返回记进契约的内容。以后库里改了，这个工程不受影响。 */
export async function keepModules(projectDir, chosen) {
  const base = join(projectDir, 'wish', 'modules')
  await rm(base, { recursive: true, force: true })
  const out = []
  for (const [i, { block, module }] of chosen.entries()) {
    // 功能块的名字可能带斜杠、冒号，不能当文件夹名。
    const dir = `wish/modules/${i + 1}-${module.id}`
    await mkdir(join(projectDir, dir), { recursive: true })
    for (const name of ['module.json', 'binding.json', 'drawing.json', 'LICENSE']) await cp(join(module.dir, name), join(projectDir, dir, name)).catch((error) => { if (error.code !== 'ENOENT') throw error })
    out.push({ block, id: module.id, version: module.data.version, sha256: moduleDigest(module.data, module.drawing), copy: copyDigest(module.data, module.binding), dir, ...(module.private ? { private: true } : {}), ...(module.data.approval?.delegated ? { delegated: true } : {}) })
  }
  return out
}

const readJson = async (projectDir, file) => { const raw = await readFile(join(projectDir, file), 'utf8').catch(() => undefined); return raw === undefined ? undefined : JSON.parse(raw) }

/** 工程里存的模块副本。缺文件、被改过的不能用，返回 blocked。 */
export async function keptModules(projectDir, contract) {
  const kept = await Promise.all((contract.modules ?? []).map(async (entry) => {
    // 画法丢了、改了不影响电路，只是不能照搬。
    const [data, binding, drawing] = await Promise.all(['module.json', 'binding.json', 'drawing.json'].map(name => readJson(projectDir, `${entry.dir}/${name}`).catch(() => undefined)))
    return { ...entry, data, binding, drawing }
  }))
  const broken = kept.filter(({ data, binding, copy }) => data === undefined || binding === undefined || (copy !== undefined && copyDigest(data, binding) !== copy)).map(item => item.dir)
  return { kept, ...(broken.length > 0 ? { blocked: `模块副本 ${listed(broken)} 缺文件或被改过。副本不能改：要改电路就不用这个模块，自己画；要恢复就把 core 登记为 fail，重新选一次模块` } : {}) }
}

/** 挑模块时写的需求：{功能块: need}。 */
export const readNeeds = async projectDir => new Map(((await readJson(projectDir, MODULES_JSON))?.needs ?? []).map(need => [need.block.trim(), need]))

/** 用过的模块现在怎么样了：停用、有新版、库里找不到。只提醒，不改工程。 */
export async function moduleWarnings(contract, scan = scanLibrary) {
  if (!(contract.modules?.length > 0)) return []
  const { modules } = await scan()
  return contract.modules.flatMap(({ block, id, version, private: hidden, delegated }) => {
    const now = modules.find(item => item.id === id)
    const out = []
    if (now === undefined) out.push(`功能块“${block}”用的模块 ${id} 第 ${version} 版，现在的库里找不到（可能是别人的私有模块，或没装模块库）：没法知道有没有停用`)
    else if (now.data.status === 'retired') out.push(`功能块“${block}”用的模块 ${id} 已停用：${now.data.retired.reason}。告诉用户，由用户决定换不换`)
    else if (now.data.version > version) out.push(`功能块“${block}”用的是模块 ${id} 第 ${version} 版，库里有第 ${now.data.version} 版。工程不自动换`)
    if (hidden) out.push(`功能块“${block}”用了私有模块 ${id}：工程要公开时先处理 wish/modules/ 里的副本`)
    if (delegated && now?.data.approval?.delegated) out.push(`功能块“${block}”用的模块 ${id} 是代审通过的，用户还没有亲自确认`)
    return out
  })
}

// ---------- 展开：选型 ----------

export const SETUP_SCHEMA = list(['block'], {
  block: { ...TEXT, description: '用了模块的功能块' },
  values: list(['ref', 'value', 'lcsc'], { ref: { ...TEXT, description: '模块里的位号，只能是可调参数用到的' }, value: { ...TEXT, description: '新的取值，如 3.3kΩ' }, lcsc: { type: 'string', pattern: '^C\\d+$' } }, { description: '要调的器件；不调就不写' }),
  omit: list(['ref', 'why'], { ref: TEXT, why: TEXT }, { description: '不放的可选器件，只能是模块里标了 optional 的' }),
  needs: list(['need', 'how'], { need: { ...TEXT, description: '模块要求外部满足的条件，照抄' }, how: { ...TEXT, description: '由哪个功能块的什么器件满足，或者为什么这块板不需要' } }, { description: '模块的每条要求都要答复' }),
}, { description: '每个用了模块的功能块一条' })

const needsOf = data => [...new Set(data.ports.flatMap(port => (port.needs ?? []).map(need => `${port.net}：${need}`)))]

/** 选型时给 Agent 看的：模块带来哪些料，还有什么要它定。 */
export const setupBrief = kept => kept.map(({ block, id, version, data, binding }) => ({
  block, module: `${id} 第 ${version} 版`,
  parts: data.parts.filter(part => !part.dnp).map(part => ({ ref: part.ref, lcsc: binding.parts.find(item => item.ref === part.ref).lcsc, mpn: binding.parts.find(item => item.ref === part.ref).mpn, ...(part.value ? { value: part.value } : {}), ...(part.optional ? { optional: part.optional } : {}) })),
  params: data.params.map(({ id: name, unit, expr, default: value, min, max }) => ({ id: name, expr, now: `${value}${unit}`, range: `${min}～${max}${unit}` })),
  needs: needsOf(data),
  ...(notesAt(data, 'circuit').length > 0 ? { notes: notesAt(data, 'circuit') } : {}),
  datasheets: data.sources.filter(source => source.type === 'datasheet').map(source => ({ mpn: source.mpn, version: source.version, pages: source.pages })),
}))

/**
 * 核对每个模块的设定，算出它带来的器件；可调的定下来以后，再对着需求和电源轨核对一次。
 * @returns {{problems: string[], used: object[]}} used 每个模块一条：{block, id, parts: [{ref, lcsc, value?}], params, omitted, needs}
 */
export function setUpModules(kept, setup, devices, { needs: wanted = new Map(), rails = new Map() } = {}) {
  const problems = []
  const stock = new Map(devices.map(device => [device.lcsc, device]))
  const given = new Map((setup ?? []).map(item => [item.block?.trim(), item]))
  for (const name of given.keys()) if (!kept.some(item => item.block === name)) problems.push(`modules 里的“${name}”没有用模块`)
  for (const name of repeated((setup ?? []).map(item => item.block?.trim()))) problems.push(`modules 里的“${name}”写了两次，合成一条`)
  const used = kept.map(({ block, id, version, data, binding }) => {
    const at = `“${block}”的模块 ${id}`
    const { values = [], omit = [], needs = [] } = given.get(block) ?? {}
    const tunable = new Set(data.params.flatMap(param => data.parts.filter(part => new RegExp(`\\b${part.ref}\\b`, 'u').test(param.expr)).map(part => part.ref)))
    const chosen = new Map(values.map(item => [item.ref, item]))
    for (const { ref, value, lcsc } of values) {
      const part = data.parts.find(item => item.ref === ref)
      if (part === undefined || !tunable.has(ref)) { problems.push(`${at}：${ref} 不能调，只有 ${listed([...tunable]) || '（没有）'} 可以。要改别的就不用这个模块，自己画`); continue }
      if (stock.get(lcsc) === undefined) { problems.push(`${at}：系统库里没有 ${lcsc}`); continue }
      problems.push(...checkSpec({ ...part, value }, stock.get(lcsc)).map(problem => `${at}：${ref}（${lcsc}）${problem}`))
    }
    for (const { ref } of omit) if (!data.parts.some(part => part.ref === ref && part.optional)) problems.push(`${at}：${ref} 不是可选的器件，不能不放`)
    const parts = data.parts.filter(part => !part.dnp && !omit.some(item => item.ref === part.ref)).map(part => ({ ref: part.ref, lcsc: chosen.get(part.ref)?.lcsc ?? binding.parts.find(item => item.ref === part.ref).lcsc, ...(part.value ? { value: chosen.get(part.ref)?.value ?? part.value } : {}) }))
    const numbers = Object.fromEntries(parts.map(part => [part.ref, parseValue(part.value)?.value]).filter(([, value]) => value !== undefined))
    const params = data.params.map((param) => {
      let value
      try { ({ value } = evaluate(param.expr, numbers)) } catch (error) { problems.push(`${at}：参数 ${param.id} 算不出来：${error.message}`); return { id: param.id } }
      const shown = Number(value.toPrecision(4))
      if (value < param.min - EPS || value > param.max + EPS) problems.push(`${at}：${param.id} 算出来是 ${shown}${param.unit}，超出 ${param.min}～${param.max}${param.unit}`)
      return { id: param.id, value: shown, unit: param.unit }
    })
    const need = wanted.get(block)
    if (need && params.length > 0 && params.every(param => param.value !== undefined)) problems.push(...misfit(need, settled(data, params), rails).map(why => `${at}：${why}。在 values 里调 ${listed([...tunable])}；要求的数是挑模块时写的，用户改了需求的话不要调回去：把 core 登记为 fail，重交 module_needs`))
    const open = needsOf(data).filter(need => !needs.some(item => item.need === need))
    if (open.length > 0) problems.push(`${at} 要求外部满足这些，每条在 needs 里写怎么满足：${open.join('；')}`)
    return { block, id, version, parts, params, omitted: omit, needs }
  })
  return { problems, used }
}

/** 上一次的设定，改版重交时照抄就能过：不带上，调过的取值会被悄悄改回默认。 */
export const previousSetup = (kept, use) => kept.flatMap(({ block, id, binding }) => {
  const last = use?.modules.find(item => item.block === block && item.id === id)
  if (last === undefined) return []
  const values = last.parts.filter(part => part.value !== undefined && binding.parts.find(item => item.ref === part.ref)?.lcsc !== part.lcsc)
  return [{ block, ...(values.length > 0 ? { values } : {}), ...(last.omitted.length > 0 ? { omit: last.omitted } : {}), ...(last.needs.length > 0 ? { needs: last.needs } : {}) }]
})

/** 选型表里有没有把模块的料原样列上。rows 是交回的 parts。 */
export function checkSelected(used, rows) {
  const problems = []
  for (const { block, id, parts } of used) {
    const want = new Map()
    for (const part of parts) want.set(part.lcsc, [...(want.get(part.lcsc) ?? []), part])
    for (const [lcsc, items] of want) {
      const got = rows.filter(row => row.block.trim() === block && row.lcsc === lcsc).reduce((sum, row) => sum + row.qty, 0)
      if (got < items.length) problems.push(`“${block}”用了模块 ${id}，${listed(items.map(item => item.ref))} 是 ${lcsc}${items[0].value ? `（${items[0].value}）` : ''}，要 ${items.length} 个，选型表里有 ${got} 个`)
    }
  }
  return problems
}

// ---------- 展开：连接关系 ----------

export const PORTS_SCHEMA = list(['block', 'ports'], {
  block: TEXT,
  ports: { type: 'object', description: '模块的端口 → 工程的网络名，如 {"VBUS":"VBUS","VBAT":"VBAT"}；不接的可选端口不写' },
  rails: { type: 'object', description: '电源端口接的网络和系统预算的轨不同名时才写（如轨名是中文）：端口 → 轨名' },
}, { description: '每个用了模块的功能块一条。模块里的器件和内部连接由程序展开，不要写进 components 和 nets' })

/** 看着像“不接”的写法，不能当网络名：几个模块都这么写就连到一起了。 */
const NOT_NETS = ['NC', 'N/C', 'N.C.', 'DNC', 'NONE', 'NULL', '-']
const prefixOf = ref => /^[A-Z]+/u.exec(ref)[0]

/** 给模块的器件分配工程里的位号。分过的不变，避开已经用掉的。refs：{"功能块 U6": "U1"}。 */
export function assignRefs(used, before = {}, taken = []) {
  const refs = {}
  const busy = new Set([...taken, ...Object.values(before)])
  for (const { block, parts } of used) for (const { ref } of parts) {
    const key = `${block} ${ref}`
    if (before[key] !== undefined) { refs[key] = before[key]; continue }
    let n = 1
    while (busy.has(`${prefixOf(ref)}${n}`)) n++
    refs[key] = `${prefixOf(ref)}${n}`
    busy.add(refs[key])
  }
  return refs
}

const isGround = kind => ['ground', 'analog_ground'].includes(kind)
const isPower = ({ port }) => ['power_in', 'power_out'].includes(port.role)

/** 一个网络是预算里的哪条轨：同名的就是它自己（+5V 和 5V 算同一条），不同名的看电源端口怎么说。对不上时是 undefined。 */
function railOf(name, list, rails) {
  const own = [name, name.replace(/^\+/u, ''), `+${name}`].find(item => rails.has(item))
  const said = list.filter(isPower).map(({ rail }) => rail).filter(rail => rail !== undefined).map(rail => String(rail).trim().toUpperCase())
  return own ?? said[0]
}

/** 名字写岔了，本该相连的分成了两个网络：只有模块用电却没有来源，或者一块地孤零零的。nets 是模块以外写的网络。 */
function unconnected(nets, joins) {
  const outside = name => (nets.find(net => net.name === name)?.pins.length ?? 0) > 0
  const grounds = new Set([...nets.filter(net => isGround(net.kind ?? inferNetKind(net.name))).map(net => net.name), ...[...joins].filter(([, list]) => list.some(({ port }) => port.role === 'ground')).map(([name]) => name)])
  return [...joins].filter(([name]) => !outside(name)).flatMap(([name, list]) => {
    const users = list.filter(({ port }) => port.role === 'power_in')
    if (users.length > 0 && !list.some(({ port }) => ['power_out', 'passive'].includes(port.role))) return [`${name} 上只有 ${listed(users.map(({ at, port }) => `${at} 的 ${port.net}`))} 用电，没有供电来源：网络名和供电的那边要一致`]
    // 隔离的模块自己带两块地，本来就不相连。
    const isolated = list.some(({ data }) => data.ports.filter(port => port.role === 'ground').length > 1)
    if (list.some(({ port }) => port.role === 'ground') && grounds.size > 1 && !isolated) return [`${name} 没有和别的地（${listed([...grounds].filter(item => item !== name))}）连起来：是同一块地就用同一个名字，要分开就用磁珠或 0Ω 连上`]
    return []
  })
}

/**
 * 把接到同一个网络的模块端口并进 nets。要等所有模块都展开完，才知道这个网络是电源、地还是信号。返回问题。
 */
function joinPorts(nets, name, list, rails, levels) {
  const problems = []
  const same = nets.find(item => item.name === name)
  const powers = list.filter(isPower)
  const grounds = list.filter(({ port }) => port.role === 'ground')

  // 这个网络是哪条轨：同名的就是它自己，不能说成别的；几个模块的说法要一样。
  const railName = railOf(name, list, rails)
  for (const { at, port, rail } of powers) {
    const said = rail === undefined ? undefined : String(rail).trim().toUpperCase()
    if (said !== undefined && said !== railName) problems.push(`${at} 的 rails 把 ${port.net} 接的 ${name} 说成 ${said}，它是 ${railName}`)
  }
  if (rails.size > 0 && powers.length > 0 && !rails.has(railName)) problems.push(`${powers[0].at} 的 ${powers[0].port.net} 接到 ${railName ?? name}，系统预算里没有这条电源轨（有 ${listed([...rails.keys()])}）。网络名用预算的轨名；轨名当不了网络名的，在 rails 里写 {"${powers[0].port.net}":"轨名"}`)
  const rail = rails.get(railName)

  const given = same?.kind
  const live = powers.length > 0 || rail !== undefined || given === 'power'
  const earthed = grounds.length > 0 || isGround(given)
  if (powers.length > 0 && grounds.length > 0) problems.push(`${name} 上既有电源又有地：${[powers[0], grounds[0]].map(({ at, port }) => `${at} 的 ${port.net}`).join('，')}，正负接反了`)
  for (const { at, port, kind } of [...powers, ...grounds]) {
    if (given !== undefined && given !== kind && !(isGround(given) && isGround(kind))) problems.push(`${at} 的端口 ${port.net} 是 ${kind}，网络 ${name} 写的是 ${given}`)
    // 没写类型的按预算和名字看。
    else if (given === undefined && port.role === 'ground' && (rail !== undefined || inferNetKind(name) === 'power')) problems.push(`${at} 的端口 ${port.net} 是地，${name} 是电源：正负接反了`)
    else if (given === undefined && port.role !== 'ground' && isGround(inferNetKind(name))) problems.push(`${at} 的端口 ${port.net} 是电源，${name} 看名字是地：正负接反了`)
  }
  const outputs = powers.filter(({ port }) => port.role === 'power_out')
  if (outputs.length > 1) problems.push(`${name} 上有两个输出顶在一起：${outputs.map(({ at, port }) => `${at} 的 ${port.net}`).join(' 和 ')}`)
  if (rail !== undefined) for (const { at, port, data } of powers) { const wrong = portProblem(port, data, rail, railName); if (wrong) problems.push(`${at} 的 ${wrong}`) }
  // 信号脚直接接到电源或地上：只有输入脚可以，电压还不能超。
  for (const { at, port, data } of list.filter(({ port: item }) => !['power_in', 'power_out', 'ground'].includes(item.role))) {
    if (!live && !earthed) continue
    if (port.role !== 'signal_in') { problems.push(`${at} 的 ${port.net} 直接接到了${live ? '电源' : '地'} ${name} 上：不是只进不出的脚，要接就经过电阻，或接到别的网络`); continue }
    const high = reach(port.max_v, data)?.[1]
    if (rail !== undefined && high !== undefined && rail.max_v > high + EPS) problems.push(`${at} 的 ${port.net} 最高 ${high}V，${name} 会到 ${rail.max_v}V`)
  }

  // 推挽输出不能并在一起（开漏的端口写 open_drain）；输出的高电平跟着模块自己的电源走，对面的脚要受得了。
  const drivers = list.filter(({ port }) => port.role === 'signal_out')
  if (drivers.length > 1) problems.push(`${name} 上有两个输出顶在一起：${drivers.map(({ at, port }) => `${at} 的 ${port.net}`).join(' 和 ')}`)
  if (!live && !earthed) for (const driver of drivers) {
    const level = Math.min(levels.get(driver.at) ?? 0, reach(driver.port.max_v, driver.data)?.[1] ?? Infinity)
    for (const { at, port, data } of list) {
      const high = reach(port.max_v, data)?.[1]
      if (at !== driver.at && high !== undefined && level > high + EPS) problems.push(`${at} 的 ${port.net} 最高 ${high}V，${driver.at} 的 ${driver.port.net} 会输出到 ${level}V`)
    }
  }

  const kind = given ?? (live ? 'power' : grounds[0]?.kind ?? list[0].kind)
  const pins = list.flatMap(item => item.pins)
  if (same === undefined) nets.push({ name, kind, pins })
  else { same.kind = kind; same.pins.push(...pins) }
  return problems
}

/**
 * 把模块的器件和连接并进 Agent 交的连接关系。
 * @param {object} given Agent 写的 {components, nets, no_connect}，只含模块以外的部分
 * @param {object[]} kept 工程里存的模块副本
 * @param {object[]} used 选型时定下的器件（setUpModules 的结果）
 * @param {object[]} ports 端口对应，写法见 PORTS_SCHEMA
 * @param {Record<string, string>} refs assignRefs 的结果
 * @param {Map<string, {min_v, max_v}>} rails 系统预算的电源轨，名字是大写的；给了就要求电源端口都对得上一条轨，并核对电压
 */
export function mergeModules(given, kept, used, ports, refs, rails = new Map()) {
  const problems = []
  const nets = (given.nets ?? []).map(net => ({ ...net, name: String(net?.name ?? '').trim().toUpperCase(), pins: [...(Array.isArray(net?.pins) ? net.pins : [])] }))
  const components = [...(given.components ?? [])]
  const noConnect = [...(given.no_connect ?? [])]
  const blocks = {}
  const mapped = new Map((ports ?? []).map(item => [item.block?.trim(), item]))
  const inner = []
  const joins = new Map() // 网络名 → 接上来的模块端口
  const own = new Set(components.map(item => item?.ref))
  for (const name of mapped.keys()) if (!kept.some(item => item.block === name)) problems.push(`modules 里的“${name}”没有用模块`)
  for (const name of repeated((ports ?? []).map(item => item.block?.trim()))) problems.push(`modules 里的“${name}”写了两次，合成一条`)
  const taken = Object.values(refs).filter(ref => own.has(ref))
  if (taken.length > 0) problems.push(`位号 ${listed(taken)} 分给了模块里的器件：是模块展开出来的就从 components 和 nets 里删掉，不是的换一个位号`)
  for (const { block, id, data, binding } of kept) {
    const at = `“${block}”的模块 ${id}`
    const to = {}
    for (const [port, value] of Object.entries(mapped.get(block)?.ports ?? {})) {
      if (value === null) continue
      const name = typeof value === 'string' ? value.trim().toUpperCase() : ''
      if (!NET_NAME.test(name) || NOT_NETS.includes(name)) problems.push(`${at} 的端口 ${port} 写成了 ${JSON.stringify(value)}：要写网络名，不接的可选端口就不写`)
      else to[port] = name
    }
    const { parts, params } = used.find(item => item.block === block)
    const actual = settled(data, params)
    const placed = new Map(parts.map(part => [part.ref, part]))
    const ref = item => refs[`${block} ${item}`]
    for (const port of Object.keys(to)) if (!data.ports.some(item => item.net === port)) problems.push(`${at} 没有端口 ${port}，有 ${listed(data.ports.map(item => item.net))}`)
    const lost = data.ports.filter(port => port.required && to[port.net] === undefined).map(port => port.net)
    if (lost.length > 0) problems.push(`${at} 的端口 ${listed(lost)} 必须接，在 modules 里写接到哪个网络`)
    // 几路电源输入可以并在一条轨上，控制脚可以直接接电源或地；其余的接到一起就是短接。
    const role = name => data.ports.find(port => port.net === name)?.role
    const together = (a, b) => (a === 'signal_in' ? ['signal_in', 'power_in', 'ground'].includes(b) : b === 'signal_in' ? ['power_in', 'ground'].includes(a) : a === 'power_in' && b === 'power_in')
    const twice = Object.entries(to).filter(([port, net]) => Object.entries(to).some(([other, same]) => other !== port && same === net && !together(role(port), role(other)))).map(([port]) => port)
    if (twice.length > 0) problems.push(`${at} 的端口 ${listed(twice)} 接到了同一个网络，等于短接`)
    components.push(...parts.map(part => ({ ref: ref(part.ref), lcsc: part.lcsc })))
    blocks[block] = parts.map(part => ref(part.ref))
    // 内部网络加上芯片的位号，两个模块、模块和别处都不会重名。
    const mark = ref(placed.has(data.card.core) ? data.card.core : parts[0].ref)
    for (const net of data.nets) {
      const pins = parts.flatMap((part) => {
        const swap = new Map(binding.parts.find(item => item.ref === part.ref).pins.map(pin => [pin.module, pin.library]))
        const extra = binding.parts.find(item => item.ref === part.ref).extra ?? []
        return [...modulePins(data, part.ref).filter(pin => pin.net === net.name).map(pin => `${ref(part.ref)}.${swap.get(pin.number)}`), ...extra.filter(item => item.net === net.name).map(item => `${ref(part.ref)}.${item.library}`)]
      })
      const port = data.ports.find(item => item.net === net.name)
      const name = to[net.name]
      if (name === undefined) {
        // 没接的可选端口：只剩一个引脚的悬空，还接着上拉、滤波的当内部网络留着。
        if (pins.length === 1) noConnect.push(...pins)
        else if (pins.length > 1) inner.push({ name: `${mark}_${net.name}`.slice(0, 30), kind: net.kind, pins, block })
        continue
      }
      joins.set(name, [...(joins.get(name) ?? []), { at, port, kind: net.kind, pins, data: actual, rail: mapped.get(block)?.rails?.[net.name] }])
    }
    for (const part of parts) {
      const { pins, extra = [] } = binding.parts.find(item => item.ref === part.ref)
      const swap = new Map(pins.map(pin => [pin.module, pin.library]))
      noConnect.push(...modulePins(data, part.ref).filter(pin => pin.net === 'NC').map(pin => `${ref(part.ref)}.${swap.get(pin.number)}`), ...extra.filter(item => item.net === 'NC').map(item => `${ref(part.ref)}.${item.library}`))
    }
  }
  problems.push(...unconnected(nets, joins))
  // 每个模块输出的高电平至少有多高：它几路电源里最低的那一路。有一路对不上轨就不比。
  const levels = new Map()
  for (const [name, list] of joins) for (const { at, port } of list) if (port.role === 'power_in') levels.set(at, Math.min(levels.get(at) ?? Infinity, rails.get(railOf(name, list, rails))?.max_v ?? 0))
  for (const [name, list] of joins) problems.push(...joinPorts(nets, name, list, rails, levels))
  // 内部网络最后才并进来，端口按名字找网络时不会碰到它。
  for (const { block, ...net } of inner) {
    if (nets.some(item => item.name === net.name)) problems.push(`${net.name} 是“${block}”的模块的内部网络，外面不能接：模块没有给这个端口，要用就不用这个模块，自己画`)
    nets.push(net)
  }
  return { problems, circuit: { components, nets, no_connect: noConnect }, blocks }
}

/** 模块自带的说明文字，换成工程里的位号、这次的取值和参数，供画图时照抄。 */
export const moduleTexts = (kept, use) => kept.flatMap(({ block, data }) => {
  const { parts, params } = use.modules.find(item => item.block === block)
  const here = { params: data.params.map(param => ({ ...param, default: params.find(item => item.id === param.id)?.value ?? param.default })), parts: data.parts.map(part => ({ ...part, ref: part.ref, value: parts.find(item => item.ref === part.ref)?.value ?? part.value })) }
  return data.texts.map(({ kind, text }) => ({ block, kind, text: renderText(text.replace(/\{([A-Z]+\d+)\}/gu, (whole, ref) => use.refs[`${block} ${ref}`] ?? whole), here) }))
})

/** 用了的模块在某一步的注意事项，位号换成工程里的：[{block, module, notes}]。没用模块、没有要说的，返回空数组。 */
export async function moduleNotes(projectDir, contract, stage) {
  if (!(contract.modules?.length > 0)) return []
  const { kept } = await keptModules(projectDir, contract)
  const use = await readUse(projectDir)
  return kept.filter(item => item.data !== undefined).flatMap(({ block, id, version, data }) => {
    // 可选的器件没放时没有对应的位号，原样留着会指到板上另一颗。GPIO18 这类不是位号的不动。
    const placed = new Set(use?.modules?.find(item => item.block === block)?.parts.map(part => part.ref) ?? [])
    const named = text => text.replace(/(?<![A-Za-z0-9_])[A-Z]{1,6}\d{1,3}(?![A-Za-z0-9_])/gu, (ref) => {
      if (!data.parts.some(part => part.ref === ref)) return ref
      return placed.has(ref) && use.refs?.[`${block} ${ref}`] !== undefined ? use.refs[`${block} ${ref}`] : `（没放的 ${ref}）`
    })
    const notes = notesAt(data, stage).map(named)
    return notes.length > 0 ? [{ block, module: `${id} 第 ${version} 版`, notes }] : []
  })
}

/** 用了的模块里只支持标准型贴片的器件，位号是工程里的：[{ref, why}]。 */
export async function standardOnly(projectDir, contract) {
  if (!(contract.modules?.length > 0)) return []
  const { kept } = await keptModules(projectDir, contract)
  const use = await readUse(projectDir)
  return kept.flatMap(({ block, data }) => (data?.parts ?? []).flatMap((part) => {
    const placed = use?.modules?.find(item => item.block === block)?.parts.some(item => item.ref === part.ref)
    return part.standard_only !== undefined && placed ? [{ ref: use.refs[`${block} ${part.ref}`], why: part.standard_only }] : []
  }))
}

export const USE_JSON = 'wish/module-use.json'
export const readUse = projectDir => readJson(projectDir, USE_JSON)
export async function writeUse(projectDir, value) {
  await mkdir(join(projectDir, 'wish'), { recursive: true })
  await writeFile(join(projectDir, USE_JSON), `${JSON.stringify(value, null, 2)}\n`)
}
