// 切模块之前先分配：板上每个器件归哪个模块，或者为什么不收。这一步由 AI 判断，程序只核对。
//
// 只按网表选器件会选错：同一条电源上的去耦电容接法都一样，分不出是谁的，切出来还处处一致。
// 所以要两个 AI 各自看图、看手册分一遍，互相不看结果；再合成一份定稿，两份不同的地方逐个写明查清的理由。
// 原图的框也拿来比，但只是线索：作者的画法不一定等于一项功能。
import { readdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { CATEGORIES, checkValue } from './library.js'
import { LedgerError } from './ledger.js'
import { bad, CUT_SCHEMA, cutDraft, homeArea, isChip, kindOf, readJson, readNetlist } from './module-cut.js'

const TEXT = { type: 'string', minLength: 1 }
const list = (required, properties, extra = {}) => ({ type: 'array', items: { type: 'object', additionalProperties: false, required, properties }, ...extra })
const { id, core, nets, parts } = CUT_SCHEMA.properties

export const PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['modules', 'left'],
  properties: {
    modules: list(['id', 'category', 'function', 'why', 'parts'], {
      id,
      category: { type: 'string', enum: CATEGORIES },
      function: CUT_SCHEMA.properties.function,
      why: { ...TEXT, description: '为什么值得做成一个模块' },
      core,
      parts: list(['ref', 'why'], { ...parts.items.properties, why: { ...TEXT, description: '为什么属于这个模块：手册哪里要求的，或者图上画在哪、起什么作用' } }, { minItems: 1 }),
      nets,
    }),
    left: list(['ref', 'why'], { ref: TEXT, why: TEXT }, { description: '不收进任何模块的器件，接插件也写在这里' }),
    drafts: { type: 'array', items: TEXT, description: '定稿才写：两份独立分配的文件，相对这个文件的路径' },
    settled: list(['refs', 'why'], { refs: { type: 'array', minItems: 1, items: TEXT }, why: { ...TEXT, description: '看了图或手册的什么，所以这样定' } }, { description: '定稿才写：两份分配不同的器件，怎么查清的' }),
    questions: list(['refs', 'ask', 'why', 'suggest'], { refs: { type: 'array', minItems: 1, items: TEXT }, ask: { ...TEXT, description: '一句话问清楚要定什么' }, why: { ...TEXT, description: '依据，手册写到第几页' }, suggest: { ...TEXT, description: '建议怎么定' } }, { description: '定稿才写：要用户定的事，如原图和手册不一样。审核页里单独列出来' }),
    reviews: list(['topic', 'words', 'at'], { topic: { ...TEXT, description: '模块的 id、questions 里的 ask，或者 left（不收的器件）' }, words: { ...TEXT, description: '用户怎么说的，照抄' }, at: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, delegated: { type: 'boolean', description: '用户授权先按建议做、还等他自己确认的' }, refs: { type: 'array', items: TEXT, description: '审的时候有哪些器件；之后变了就要重新审' } }, { description: '用户审过的结论，由 AI 照用户的回复记下来' }),
  },
}

const INSTRUCTIONS = `把这块板的器件分成可以单独复用的模块。每个器件恰好出现一次：要么在某个模块的 parts 里，要么在 left 里，都写明理由。
先看证据再分：原理图截图和原文件、areas（原作者画的框和框里的字）、netlist.json、芯片手册的典型应用。原图的框只是线索，不一定等于一项功能；不要只凭网络名分，同一条电源上的几个去耦电容，网表里看不出是谁的。
标准：一个模块是一项功能，通常是一颗核心芯片加外围。这颗芯片要正常工作、手册要求必须有的器件才收。
没有核心芯片的，只要合起来是一项功能也算，如 Type-C 取电：插座不收，但由它决定的 CC 下拉、静电保护要收；又如复位和启动按键，连同上拉、消抖合起来是一项功能，可以收。
- 收：去耦电容、复位阻容、反馈电阻、设定电阻。
- 不收，写进 left：几颗芯片共用的（I2C 上拉）、单独一颗给人操作的按键、可选的（外部晶振）、测试点、接插件。
- 手册没要求、原作者为保护或指示加的（静电管、指示灯）：自己判断，写明理由。
理由要具体到看见了什么，如“手册第 5 页典型应用的输入电容，图上画在 U6 的 VDD 旁”。手册没看到的就直说没看到，不要编页码。
不要看别人的分配结果。`

const listed = items => items.join('、')

/** 一份分配自己成不成立：每个器件恰好出现一次。 */
function checkCoverage(netlist, plan, name) {
  const problems = []
  checkValue(plan, PLAN_SCHEMA, '', problems)
  if (problems.length > 0) return problems.map(problem => `${name}：${problem}`)
  const seen = new Map()
  const take = (ref, where) => {
    if (seen.has(ref)) problems.push(`${ref} 既在 ${seen.get(ref)} 又在 ${where}`)
    else seen.set(ref, where)
  }
  for (const module of plan.modules) {
    for (const { ref } of module.parts) take(ref, module.id)
    if (module.core !== undefined && !module.parts.some(part => part.ref === module.core)) problems.push(`${module.id} 的 core ${module.core} 不在它的 parts 里`)
  }
  plan.left.forEach(({ ref }) => take(ref, 'left'))
  const ids = plan.modules.map(module => module.id)
  for (const item of new Set(ids.filter((item, index) => ids.indexOf(item) !== index))) problems.push(`有两个模块都叫 ${item}`)
  const real = new Set(netlist.parts.map(part => part.ref))
  const missing = [...real].filter(ref => !seen.has(ref))
  const extra = [...seen.keys()].filter(ref => !real.has(ref))
  if (missing.length > 0) problems.push(`没有分到的器件：${listed(missing)}`)
  if (extra.length > 0) problems.push(`原图里没有的器件：${listed(extra)}`)
  return problems.map(problem => `${name}：${problem}`)
}

/** 定稿里有没有切的时候一定会被退回的，早点说。 */
function checkCuttable(netlist, plan) {
  return plan.modules.flatMap(({ id: name, core: chosen, parts: chosenParts }) => chosenParts.flatMap(({ ref, kind }) => {
    const found = netlist.parts.filter(part => part.ref === ref)
    const known = kind ?? kindOf(found[0])
    return [
      ...(found.length > 1 ? [`原图里有 ${found.length} 个 ${ref}，分不清是哪个，不能收进 ${name}`] : []),
      ...(found[0].side === undefined ? [`${ref} 只画在原理图里，PCB 上没有，连接没有核对过，不能收进 ${name}`] : []),
      ...(ref === chosen && known !== undefined && !isChip(known) ? [`${name} 的 core ${ref} 不是芯片或模组，不写 core`] : []),
    ]
  }))
}

/** 位号 → {module, why}；不收的 module 是 undefined。 */
const owners = plan => new Map([
  ...plan.modules.flatMap(module => module.parts.map(({ ref, why }) => [ref, { module: module.id, why }])),
  ...plan.left.map(({ ref, why }) => [ref, { why }]),
])

/**
 * 两份分配里模块的名字可能不同，先按核心芯片配对，再按共有的器件多少：b 的模块 → a 的模块。
 * 只数器件不行：去耦电容整组分反时电容比芯片多，会配错，报出来的就成了芯片。
 */
function matchModules(a, b) {
  const pairs = a.modules.flatMap(x => b.modules.map(y => [x.id, y.id, x.parts.filter(({ ref }) => y.parts.some(part => part.ref === ref)).length, x.core !== undefined && x.core === y.core])).filter(pair => pair[2] > 0).sort((p, q) => q[3] - p[3] || q[2] - p[2])
  const taken = new Set()
  const match = new Map()
  for (const [x, y] of pairs) if (!taken.has(x) && !match.has(y)) { taken.add(x); match.set(y, x) }
  return match
}

/** 两份分配不同的器件：[{ref, a, b}]，a、b 是各自归到哪里、为什么。 */
export function comparePlans(a, b) {
  const match = matchModules(a, b)
  const other = owners(b)
  return [...owners(a)].filter(([ref, mine]) => {
    const theirs = other.get(ref)?.module
    return mine.module === undefined || theirs === undefined ? mine.module !== theirs : match.get(theirs) !== mine.module
  }).map(([ref, mine]) => ({ ref, a: mine, b: other.get(ref) }))
}

const say = ({ module, why }) => `${module === undefined ? '不收' : `归 ${module}`}（${why}）`

/**
 * 核对定稿。
 * @param {object} netlist wishproof kicad 写的 netlist.json
 * @param {object} plan 定稿，写法见 PLAN_SCHEMA
 * @param {object[]} drafts 两份独立的分配
 * @returns {{ok: boolean, problems: string[], disagreements: object[], against_drawing: string[]}}
 *   disagreements 是两份分配、或定稿和它们不同的器件；against_drawing 是定稿和原图的框不同的地方，不算错，批准时给用户看
 */
export function checkPlan(netlist, plan, drafts) {
  const problems = [...checkCoverage(netlist, plan, '定稿'), ...drafts.flatMap((draft, index) => checkCoverage(netlist, draft, `第 ${index + 1} 份`))]
  if (problems.length > 0) return { ok: false, problems, disagreements: [], against_drawing: [] }
  if (drafts.length !== 2) problems.push(`要两份独立的分配，现在有 ${drafts.length} 份：写在 drafts 里`)
  else if (comparePlans(...drafts).length === 0 && [...owners(drafts[0])].every(([ref, { why }]) => owners(drafts[1]).get(ref).why === why)) problems.push('两份分配连理由都一样，不是各自做的')

  problems.push(...checkCuttable(netlist, plan))
  for (const { topic } of plan.reviews ?? []) if (refsOf(plan, topic) === undefined && !plan.questions?.some(item => item.ask === topic)) problems.push(`reviews 里的“${topic}”对不上任何模块或问题：问法改了就要重新问用户`)
  const final = owners(plan)
  const differs = drafts.map(draft => new Set(comparePlans(plan, draft).map(({ ref }) => ref)))
  const split = drafts.length === 2 ? comparePlans(...drafts) : []
  // 定稿可以和其中一份一样，也可以是两份都没提过的第三种，后一种要看得出来。
  const novel = ref => differs.length > 0 && differs.every(refs => refs.has(ref))
  const found = new Map(split.map(({ ref, a, b }) => [ref, `一份说${say(a)}，另一份说${say(b)}；定稿${say(final.get(ref))}${novel(ref) ? '，两份都没有这样分' : ''}`]))
  drafts.forEach((draft, index) => { for (const ref of differs[index]) if (!found.has(ref)) found.set(ref, `两份都说${say(owners(draft).get(ref))}，定稿${say(final.get(ref))}`) })
  const settled = new Map((plan.settled ?? []).flatMap(({ refs, why }) => refs.map(ref => [ref, why])))
  const disagreements = [...found].map(([ref, about]) => ({ ref, about, ...(settled.has(ref) ? { settled: settled.get(ref) } : {}) }))
  const open = disagreements.filter(item => item.settled === undefined).map(item => item.ref)
  if (open.length > 0) problems.push(`${listed(open)} 说法不一，要看图、看手册查清，把依据写进 settled；查不清的问用户`)

  // 一个框里可以画着几个模块，只要归了其中一个就算一致。
  const homes = new Map(plan.modules.map(module => [module.id, homeArea(netlist, new Set(module.parts.map(part => part.ref)), module.core)]))
  const against = []
  for (const [ref, { module, why }] of final) {
    // 一颗芯片分成几个符号画时，会在几块里都有。
    const areas = netlist.areas.filter(item => item.refs.includes(ref))
    if (areas.length === 0) continue
    const name = areas[0].texts[0] || areas[0].sheet
    const title = name ? `“${name}”` : `没写标题的框（${listed(areas[0].refs.slice(0, 3))} 等）`
    const here = [...homes].filter(([, home]) => areas.includes(home)).map(([item]) => item)
    if (module !== undefined) { if (!areas.includes(homes.get(module))) against.push(`${ref} 画在${title}那一块，归的是 ${module}：${why}`) }
    else if (here.length > 0) against.push(`${ref} 画在${title}那一块，没有收进 ${listed(here)}：${why}`)
  }
  return { ok: problems.length === 0, problems, disagreements, against_drawing: against }
}

const refsOf = (plan, topic) => (topic === 'left' ? plan.left : plan.modules.find(module => module.id === topic)?.parts)?.map(part => part.ref)
/** 用户对这一项的结论。审过之后器件变了的不算，返回时带 stale。 */
export function reviewOf(plan, topic) {
  const review = plan.reviews?.findLast(item => item.topic === topic)
  if (review === undefined) return undefined
  const now = refsOf(plan, topic)
  return review.refs !== undefined && now !== undefined && [...review.refs].sort().join() !== [...now].sort().join() ? { ...review, stale: true } : review
}

/** 定稿里的一个模块 → 切模块要的内容。没收的器件都带上理由，切的时候挑出像属于它的写进模块。 */
export function planRequest(plan, id) {
  const module = plan.modules.find(item => item.id === id)
  if (module === undefined) throw bad(`分配表里没有 ${id}，有这些：${listed(plan.modules.map(item => item.id))}`)
  const { parts, why: _why, ...rest } = module
  return {
    ...rest,
    refs: parts.map(part => part.ref),
    parts: parts.map(({ why: _reason, ...part }) => part).filter(part => Object.keys(part).length > 1),
    excluded: [...owners(plan)].filter(([, owner]) => owner.module !== id).map(([ref, owner]) => ({ ref, why: owner.module === undefined ? owner.why : `归 ${owner.module}：${owner.why}` })),
  }
}

export async function readPlan(file) {
  const plan = await readJson(resolve(file))
  if (plan?.drafts !== undefined && !(Array.isArray(plan.drafts) && plan.drafts.every(item => typeof item === 'string'))) throw bad('drafts 要写成两个文件的路径')
  const drafts = await Promise.all((plan?.drafts ?? []).map(item => readJson(resolve(dirname(resolve(file)), item))))
  return { plan, drafts }
}

/**
 * 不给 plan 时返回分配要看的材料和写法；给了就核对。单独核对一份独立分配时，它没有 drafts，只查有没有漏分、重复分。
 * @param {{from: string, plan?: string}} options from 是 wishproof kicad 的结果目录
 */
export async function planModules({ from, plan: file }) {
  const netlist = await readNetlist(from)
  if (file === undefined) {
    const files = ['schematic.png', 'report.md', 'netlist.json', 'source'].map(name => join(resolve(from), name))
    const sheets = await readdir(join(resolve(from), 'datasheets')).catch(() => [])
    return { state: 'needs_plan', instructions: INSTRUCTIONS, schema: PLAN_SCHEMA, files, datasheets: sheets.map(name => join(resolve(from), 'datasheets', name)), parts: netlist.parts.map(part => part.ref), areas: netlist.areas }
  }
  const { plan, drafts } = await readPlan(file)
  if (plan?.drafts === undefined) {
    const problems = checkCoverage(netlist, plan, '这份分配')
    return { state: problems.length === 0 ? 'draft_ok' : 'rejected', problems }
  }
  const { ok, ...result } = checkPlan(netlist, plan, drafts)
  return { state: ok ? 'settled' : 'rejected', ...result }
}

/** 按核对过的定稿切出一个模块。定稿没过就不切。 */
export async function cutPlanned({ from, plan: file, id, out }, options) {
  if (file === undefined || id === undefined) throw new LedgerError('BAD_ARGS', '缺少 --plan（分配表定稿）或 --id（要切的模块）')
  const { plan, drafts } = await readPlan(file)
  const { ok, problems } = checkPlan(await readNetlist(from), plan, drafts)
  if (!ok) throw bad(`分配表还没定下来：${problems.join('；')}`)
  const mine = new Set(refsOf(plan, id))
  const open = (plan.questions ?? []).filter(item => item.refs.some(ref => mine.has(ref)) && reviewOf(plan, item.ask) === undefined)
  if (open.length > 0) throw bad(`${id} 还有 ${open.length} 件事等用户定，定了再切：${open.map(item => item.ask).join('；')}`)
  return cutDraft({ from, request: planRequest(plan, id), out }, options)
}
