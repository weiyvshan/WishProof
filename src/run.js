// 程序驱动的主流程：走到哪一步、能不能往下走由这里决定。
// 这里不调用模型：需要模型产出数据的节点（如把许愿拆成约束），run 返回说明和 JSON Schema，
// 由宿主里的 Agent 用自己的会话模型产出，再交回 run；交回的数据先过契约内核的校验。
// 每次调用 runWish 都从契约的当前状态出发往前推，遇到需要外部输入、没实现的步骤
// 或没过的闸门就停下来，返回一个结果对象；处理后再调用一次即可续跑。
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { editorLibrary } from './eda.js'
import { editorPcb } from './eda-pcb.js'
import { editorSchematic } from './eda-schematic.js'
import { createBudgetRunner } from './gates/budget.js'
import { createCoreRunner } from './gates/core.js'
import { createIntegrationRunner } from './gates/integration.js'
import { createModuleRunner } from './gates/module.js'
import { createBomRunner, createDfmRunner, createExportRunner } from './gates/manufacture.js'
import { createDrcRunner, createGeometryRunner } from './gates/pcb.js'
import { createReviewRunner } from './gates/review.js'
import { createErcRunner, createNetlistRunner } from './gates/schematic.js'
import { createSelectionRunner } from './gates/selection.js'
import { boardReading } from './board-reading.js'
import { callerInfo } from './caller.js'
import { filmed, filming, recordRejection, recordVerdict } from './film.js'
import { modelsBackup } from './film-backup.js'
import { mechanicalBlock } from './fixed.js'
import { ROLES, ROLES_OF, ROLE_HELP } from './roles.js'
import { askBeforeExport, createUserErcRunner, createUserNetlistRunner } from './gates/user-schematic.js'
import { editorLayout } from './eda-layout.js'
import { ACTIONS, GATES, KINDS, LedgerError, PROVIDED_GATES, SOURCES, providedNote, readContract, runLedger, summarize } from './ledger.js'
import { scanLibrary } from './module-store.js'
import { moduleWarnings } from './module-use.js'
import { skillGuide } from './skill-guide.js'
import { countRules, groupRules, projectNames } from './stats.js'
import { syncProvided, uncoveredPower, userSchematic } from './user-schematic.js'
import { CODE_VERSION } from './version.js'

export { asCaller } from './caller.js'

// 画板要用的那几类约束怎么写，两种工程一样。
const BOARD_RULES = `- 每条 manufacturing 约束也要写 role：层数写 layers，必须有一条，value 写“2”或“4”（程序只做两层板和四层板，用户要别的层数时先告诉用户）；用户要指定贴片方式的写 smt，value 写“标准型”或“经济型”；要不要拼板写 panel，value 写“不拼板”或“拼板，…”“加工艺边，5mm”；用户同意位号放不下时不印的写 labels，text 只写“位号丝印”，value 写“放不下的可以不印”，点名要印的写“除 J1、U2 外，放不下的可以不印”；其余的（板厂、板厚、表面工艺）写 other。单面贴还是双面贴不写在这里，写成 role 为 sides 的 mechanical 约束。
- 元件放哪面必须有一条（mechanical 类，role 写 sides），text 写“元件放哪面”，value 写“只放顶面”“只放底面”或“两面都可以放”；用户没说时写“只放顶面”、source 写 assumed，请用户确认。点名某个器件放哪面的写成 place。某一面有块地方不能放元件（要贴外壳、电池）的，写一条 role 为 keepout 的，text 写为什么，value 写“底面 20x10mm @ (25,15)”（哪一面、长x宽、中心，圆的写“底面 直径 10mm @ (25,15)”，不写哪面就是两面都不放）；外壳限制元件高度的写一条 role 为 other 的，如“底面元件限高 2mm”（程序不查，交付时提醒用户核对）。方向和坐标一律按从顶面看。
- value 写可核对的取值（如 3.0~4.2V、40x30mm）；没有取值时省略。
- 每条 mechanical 约束都要写 role，标明说的是什么，程序只照它认板子大小，不从文字里猜：整块板定下来的大小或轮廓写 board，必须有、只能有一条，用户没说就写 assumed；只是上限或下限的写 board_limit（value 写“不超过 60x60mm”“不小于 40x20mm”，只限一条边的写“宽不超过 25mm”），另外还要有一条 board；圆角、缺口、开槽另写一条时写 board_detail；安装孔写 hole，连接器固定在哪、某个器件放哪面写 place，整块板的元件放哪面写 sides，禁放区写 keepout；其余的（屏幕、外壳、电池、底板、拼板的大小，元件限高）写 other。除了 other，value 都只能写下面这几种写法，不能夹别的字：说明写在 text 里，公差、板厚写成 manufacturing 约束。
- 板子尺寸写成“长x宽mm”（如 40x30mm）。板框不是矩形的也写进 mechanical 约束，坐标用毫米、原点在外接矩形的左下角：“圆形，直径 40mm”；“50x30mm，圆角 R3”；缺口写“缺口 右边，中心离下边 10mm，宽 8mm，深 5mm”；板内开槽写“开槽 20x2mm @ (25,15)”，板子中间的大圆孔写“开槽 直径 20mm @ (25,15)”；别的形状写出各个顶点“轮廓 (0,0) (50,0) (50,20) (30,20) (30,30) (0,30)”。用户只说了形状没给尺寸的，写成 assumed 给出建议值；不要改成矩形，也不要漏掉。用户给了 DXF 结构图的，用 wishproof dxf（工具 wish_dxf）转成约束，不要照着图手抄坐标。
- 用户要安装孔的，写一条 role 为 hole 的，value 写“3.2mm @ (4,4) (46,4)”（孔径加每个孔的圆心，毫米，原点在板子左下角；可以再加“避让 6mm”，是螺丝头的直径；要接地的写“3.2mm @ (4,4)，焊盘 6mm，接 GND”），孔径、避让、接不接地有一样不同的分几条写。要连接器固定在某个位置（配外壳），或点名某个器件放哪一面的，每个器件写一条 role 为 place 的，text 写是哪个器件（如“Type-C 口”“L1”），value 写“朝左，中心离下边 15mm”，要定端面再加“x=-1mm”，指定面的写“放底面，朝左，中心离下边 15mm”或只写“放底面”。要放在板子中间的，位置写成 other，放哪面仍另写一条 place。用户没给坐标或孔径的，写成 assumed 给出建议值。`

export const INTAKE_INSTRUCTIONS = `以资深硬件工程师的身份，把用户对一块电路板的一句话描述拆成需求约束。
- 每条约束一个编号：类别首字母大写加序号（function→F、electrical→E、interface→I、mechanical→M、cost→C、manufacturing→MF），如 F1、E2、MF1。
- source：用户原话里明确说了的写 user；由别的约束、数据手册或常识推出的写 derived，并在 text 里写明依据；用户没说、但设计必需而你替用户定的写 assumed。
- 用户没说的必需参数一律写成 assumed，不要替用户拍板：供电电压范围、板子尺寸、层数、接口类型与数量、数量与成本目标、板厂与工艺。
${BOARD_RULES}
- 不编造电流、阻抗、安规距离等关键数值；拿不准就写成 assumed 让用户确认。`

/** 原理图由用户提供时怎么拆：只管板子。nets 是要写电流的电源网络。 */
export const layoutIntake = nets => `这个工程的原理图由用户提供，只做布局布线。以资深硬件工程师的身份，把用户对这块板的要求拆成约束。
- 只写画板要用的：板子的大小和形状、层数、元件放哪面、固定的位置、制造要求、电源网络的电流。不写功能、接口、选型和成本：电路由用户的原理图定，写了也没有环节查。
- 每条约束一个编号：类别首字母大写加序号（function→F、electrical→E、interface→I、mechanical→M、cost→C、manufacturing→MF），如 F1、E2、MF1。
- source：用户说了的写 user；用户没说、你替用户定的写 assumed，会列出来请用户确认。板子大小、层数、元件放哪面是必须有的，用户没说就写 assumed。用户说照原来的 PCB 的，问清尺寸和坐标：副本的 PCB 已经清空，程序读不到原来的。
- 电流：每个电源网络写一条 electrical 约束，text 写“网络 3V3 的最大电流”（网络名一字不差），value 写“500mA”。走线宽度照它定。用户说了的写 user；用户不清楚的，按器件手册把接在上面的负载加起来估，写 assumed，text 里接着写依据，如“网络 3V3 的最大电流，按 U1 手册 350mA、U2 手册 5mA 估”。不要没有依据地填。${nets.length > 0 ? `要写的网络：${nets.join('、')}` : '这张图里没有认出电源网络，不用写'}。
${BOARD_RULES}`

const ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'kind', 'source', 'text'],
  properties: {
    id: { type: 'string' },
    kind: { type: 'string', enum: KINDS },
    source: { type: 'string', enum: SOURCES },
    text: { type: 'string' },
    value: { type: 'string' },
    role: { type: 'string', enum: ROLES, description: ROLE_HELP },
  },
}

export const INTAKE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: { items: { type: 'array', items: ITEM_SCHEMA } },
}

// 原理图由用户提供的工程用 user，其余照旧用 own。
const bySource = (user, own) => Object.assign(async args => ((await userSchematic(args.projectDir)) === undefined ? own(args) : user(args)), { check: own.check })

/**
 * 每个闸门的自动执行器：async ({ projectDir, contract, data }) => 下面三种结果之一：
 * - { status, evidence, note?, image?, project_file?, reopen? }：闸门结果，登记进契约；不通过时可带 reopen（要退回重做的前面几个闸门），run 把它们一并登记为不通过，流程回到最靠前的那一个；image 是给人和 Agent 看的截图，project_file 是导出的整个工程（epro2），都是工程目录里的相对路径，不登记；
 * - { needs: { instructions, schema, hint, rejected?, previous? } }：要 Agent 产出数据，用 run 的 data.<闸门> 交回；
 * - { blocked: 原因 }：外部条件不满足（如编辑器没连上），不登记。
 * - { checked: {...} }：只在调用时带 check: true、本地核对都通过时返回，不画、不登记。支持预检的执行器带 check = true 属性。
 * data 是 Agent 交回的这个闸门的数据，没交时为 undefined。
 * 还没实现的闸门不在这里，run 走到它时停下并报告 blocked。
 */
export function defaultRunners({ session } = {}) {
  const layout = editorLayout()
  const schematic = editorSchematic({ session })
  const pcb = editorPcb({ session })
  const library = editorLibrary({ session })
  const dfm = createDfmRunner({ editor: pcb })
  return {
    budget: createBudgetRunner(),
    core: createCoreRunner({ library, modules: scanLibrary }),
    selection: createSelectionRunner({ library }),
    erc: bySource(createUserErcRunner({ layout }), createErcRunner({ editor: schematic })),
    netlist: bySource(createUserNetlistRunner({ layout }), createNetlistRunner({ editor: schematic })),
    module: createModuleRunner(),
    integration: createIntegrationRunner(),
    review: createReviewRunner(),
    drc: createDrcRunner({ editor: pcb }),
    geometry: createGeometryRunner({ editor: pcb }),
    dfm: bySource(askBeforeExport(dfm), dfm),
    bom: createBomRunner({ editor: pcb }),
    export: createExportRunner({ editor: pcb }),
  }
}

/** 有执行器的闸门：由 run 核对并登记。 */
export const AUTOMATED_GATES = ['budget', 'core', 'selection', 'erc', 'netlist', 'module', 'integration', 'review', 'drc', 'geometry', 'dfm', 'bom', 'export']

/** 动了结构、制造约束，或别的类别里说到贴片方式、放宽而程序不认的，把现在认成的板子念回去。 */
function boardFor(contract, touched, event) {
  const board = boardReading(contract, event)
  return touched.some(item => item && (ROLES_OF[item.kind] !== undefined || board?.check?.some(line => line.startsWith(`${item.id}（`)))) ? board : undefined
}

/**
 * Agent 经工具或命令行做的契约操作。和程序内部的登记分开：
 * 这里登记的闸门一律算手工；有执行器的闸门不能手工登记通过，只能由 run 核对。
 */
export async function agentLedger(action, args = {}) {
  const { project_dir: projectDir, by: _by, ...given } = args
  return action === 'status' ? ledgerAction(action, args) : filmed(`contract ${action}`, projectDir, { given, renews: action === 'revise' }, () => ledgerAction(action, args))
}

async function ledgerAction(action, args) {
  const { by, ...rest } = args
  if (!ACTIONS.includes(action)) throw new LedgerError('BAD_ACTION', `action 只能是 ${ACTIONS.join(' / ')}`)
  if (action === 'gate' && rest.status === 'pass' && AUTOMATED_GATES.includes(rest.gate)) {
    throw new LedgerError('NOT_MANUAL', `闸门 ${rest.gate} 由 run 核对并登记，不能手工登记通过：用 run 把数据交给它`)
  }
  if (action === 'gate') {
    const result = await runLedger(action, rest)
    // 看了截图不满意，手工退回重画的：原因记到那次画图上
    if (rest.status === 'fail') await recordRejection(rest.project_dir, { ...rest, revision: result.summary.revision })
    return result
  }
  if (!['init', 'upsert', 'revise'].includes(action)) return runLedger(action, rest)
  const before = action === 'init' ? undefined : await readContract(rest.project_dir)
  const result = await runLedger(action, rest)
  // 动了结构约束：把程序现在认成多大带回去，标错了当场能看出来。
  const contract = await readContract(rest.project_dir)
  const touched = [...(rest.items ?? []).map(item => contract.items[item.id]), ...(rest.remove ?? []).map(id => before?.items[id])]
  const board = boardFor(contract, touched, { before, words: [rest.reason, rest.unlock_approved_by].filter(Boolean).join('\n') || contract.wish })
  return board === undefined ? result : { ...result, board }
}

async function log(projectDir, entry) {
  const dir = join(projectDir, 'wish')
  await mkdir(dir, { recursive: true })
  await appendFile(join(dir, 'run-log.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...entry, code: CODE_VERSION, ...callerInfo() })}\n`, 'utf8')
}

/** 交来的闸门数据和别的参数分开记。要在做之前读：交来的文件之后可能被改。读不了的照原样记，看得出交了什么。 */
async function submission(projectDir, { data, data_file, ...given }) {
  if (!filming() || (data === undefined && data_file === undefined)) return { given }
  return loadData(projectDir, data, data_file).then(
    loaded => ({ given, data: loaded }),
    () => ({ given: { ...given, ...(data !== undefined ? { data } : {}), ...(data_file !== undefined ? { data_file } : {}) } }))
}

// 退回的问题按规则计数，记进日志：之后能统计哪条规则退回得最多（wishproof stats）。
async function rulesOf(projectDir, rejected) {
  return Array.isArray(rejected) && rejected.length > 0 ? { rules: countRules(rejected, await projectNames(projectDir)) } : {}
}

// 返回给 Agent 的数据要有界：宿主会把过长的工具结果掐头去尾（DSH 的留存策略），被掐掉中段的 JSON 没法用；
// 被退回时整份重发说明和封装也是白占上下文。所以完整的 needs 每次写进 wish/needs-<闸门>.json，
// 返回里只留说明和短字段，大块的换成文件路径；被退回时和上次一样的字段都不重发；退回清单太长时
// 按规则合并，每类给条数和例子，完整的在文件里。
const INLINE_LIMIT = 2000 // 单个字段序列化后超过这么多字符就不内联
const REJECTED_LIMIT = 6000 // 退回清单内联的上限（字符），超过就按规则合并，完整的只在文件里
// 合并后每类先列哪几条：头、尾、中间。挨着的几条多半出自同一个器件，看不出这一类铺得多开。
const EXAMPLES = [() => 0, count => count - 1, count => Math.floor((count - 1) / 2)]
const ALWAYS_INLINE = new Set(['stage', 'instructions', 'hint', 'rejected'])
const NEVER_OMIT = new Set(['stage', 'hint', 'rejected'])

const sizeNote = value => (Array.isArray(value) ? `${value.length} 项` : value !== null && typeof value === 'object' ? `${Object.keys(value).length} 个键` : `${String(value).length} 字符`)
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const sizeOf = value => JSON.stringify(value).length + 1 // 加 1 是数组里的逗号

/** 单条太长时截短，说明没列完；放得下的原样返回。 */
function clip(text, limit) {
  if (sizeOf(text) <= limit) return text
  const chars = [...text]
  let cut
  // 引号、换行序列化后会变长，一次按字数截不准。
  for (let keep = Math.min(chars.length, limit); cut === undefined || (sizeOf(cut) > limit && keep > 0); keep = Math.floor(keep * 0.8)) {
    cut = `${chars.slice(0, keep).join('')}……（这条太长，没有列完）`
  }
  return cut
}

/**
 * 退回清单太长时按规则合并（归类和 wishproof stats 一样）：条数多的在前，每类开头写条数。
 * 只截前面一段的话，排在后面的类别一条都露不出来，哪怕它条数最多。
 * 名额的分法：先保证每类一条，再按 EXAMPLES 补到三条，剩下的空间从小类开始整类列全。
 */
async function capRejected(projectDir, rejected, path) {
  if (!Array.isArray(rejected) || JSON.stringify(rejected).length <= REJECTED_LIMIT) return rejected
  const lines = rejected.map(item => (typeof item === 'string' ? item : JSON.stringify(item)))
  const groups = [...groupRules(rejected, await projectNames(projectDir)).values()]
    .map(indexes => ({ indexes, shown: new Map() }))
    .sort((a, b) => b.indexes.length - a.indexes.length)
  let left = REJECTED_LIMIT - 300 // 留给表头和末尾的说明
  const labelSize = count => (count === 1 ? 7 : 11 + 2 * String(count).length) // “【共 350 条，列 3 条】”最长时的字数
  const take = (group, indexes, limit = Infinity) => {
    const fresh = indexes.filter(index => !group.shown.has(index)).map(index => [index, clip(lines[index], limit)])
    const cost = fresh.reduce((sum, [, text]) => sum + sizeOf(text), group.shown.size === 0 ? labelSize(group.indexes.length) : 0)
    if (cost > left) return
    left -= cost
    for (const [index, text] of fresh) group.shown.set(index, text)
  }
  const share = Math.max(200, Math.floor(left / groups.length) - labelSize(rejected.length))
  const [first, ...more] = EXAMPLES
  const example = (group, pick) => [group.indexes[pick(group.indexes.length)]]
  for (const group of groups) take(group, example(group, first), share)
  const listed = groups.filter(group => group.shown.size > 0)
  for (const pick of more) for (const group of listed) take(group, example(group, pick))
  for (const group of [...listed].reverse()) take(group, group.indexes)

  const hidden = groups.filter(group => group.shown.size === 0)
  return [
    `共 ${rejected.length} 条，按规则归成 ${groups.length} 类，条数多的在前。没列全的类只给了例子，同类的都要改；完整清单在 ${path} 的 rejected 里`,
    ...listed.flatMap(({ indexes, shown }) => {
      const texts = [...shown].sort((a, b) => a[0] - b[0]).map(([, text]) => text)
      const label = `共 ${indexes.length} 条${shown.size < indexes.length ? `，列 ${shown.size} 条` : ''}`
      return [`【${label}】${texts[0]}`, ...texts.slice(1)]
    }),
    ...(hidden.length > 0 ? [`还有 ${hidden.length} 类共 ${hidden.reduce((sum, group) => sum + group.indexes.length, 0)} 条放不下，只在完整清单里`] : []),
  ]
}

export async function boundNeeds(projectDir, gate, needs) {
  const relative = `wish/needs-${gate}.json`
  const file = join(projectDir, 'wish', `needs-${gate}.json`)
  const before = await readFile(file, 'utf8').then(JSON.parse).catch(() => undefined)
  await mkdir(join(projectDir, 'wish'), { recursive: true })
  await writeFile(file, `${JSON.stringify(needs, null, 1)}\n`, 'utf8')
  // 同一阶段里被退回：上次已经发过的东西只要没变就不再发。
  const retry = needs.rejected !== undefined && before !== undefined && before.stage === needs.stage
  const out = {}
  const moved = {}
  const unchanged = []
  for (const [key, value] of Object.entries(needs)) {
    if (value === undefined) continue
    if (retry && !NEVER_OMIT.has(key) && same(before[key], value)) unchanged.push(key)
    else if (key === 'rejected') out.rejected = await capRejected(projectDir, value, relative)
    else if (ALWAYS_INLINE.has(key) || JSON.stringify(value).length <= INLINE_LIMIT) out[key] = value
    else moved[key] = sizeNote(value)
  }
  if (Object.keys(moved).length > 0 || unchanged.length > 0 || out.rejected !== needs.rejected) {
    out.files = {
      path: relative,
      ...(Object.keys(moved).length > 0 ? { keys: moved } : {}),
      ...(unchanged.length > 0 ? { unchanged } : {}),
      note: [
        Object.keys(moved).length > 0 ? `keys 里的几项太大，没有放在返回里，先读 ${relative}（完整的一份 JSON）再动手` : '',
        unchanged.length > 0 ? `unchanged 里的几项和上次一样，没有重发，要重看就读 ${relative}` : '',
      ].filter(Boolean).join('；') || `完整的一份在 ${relative}`,
    }
  }
  return out
}

function normalizeItems(items) {
  return items.map(({ value, ...rest }) => (value === undefined || value === '' ? rest : { ...rest, value }))
}

// user 是用户提供的原理图（见 user-schematic.js），自己画图的工程没有。
function needsItems(wish, rejected, user) {
  return {
    state: 'needs_items',
    wish,
    ...(rejected !== undefined ? { rejected } : {}),
    // 说明文件只在第一次给：被退回重交时已经读过了。
    ...(rejected === undefined ? { guide: skillGuide('intake') } : {}),
    instructions: user === undefined ? INTAKE_INSTRUCTIONS : layoutIntake(uncoveredPower(user.circuit)),
    schema: INTAKE_SCHEMA,
    hint: rejected !== undefined
      ? '上次提交的约束被拒绝，按 rejected 改正后，带上同样的 wish 重新提交全部 items'
      : '按 instructions 把 wish 拆成约束，带上同样的 wish 用 run 提交 items',
  }
}

// 许愿 → 契约。调用方交回的约束先过契约内核的校验；不合法就把错误退回，由调用方改正后重交。
async function intake(projectDir, wish, items, user) {
  if (items === undefined) {
    await log(projectDir, { stage: 'intake', requested: true })
    return needsItems(wish, undefined, user)
  }
  try {
    if (!Array.isArray(items) || items.length === 0) throw new LedgerError('BAD_ITEM', '没有给出任何约束')
    const normalized = normalizeItems(items)
    const missing = user === undefined ? [] : uncoveredPower(user.circuit, normalized)
    if (missing.length > 0) throw new LedgerError('BAD_ITEM', `电源网络 ${missing.join('、')} 没有写最大电流：各写一条 electrical 约束，text 写“网络 ${missing[0]} 的最大电流”，value 写“500mA”这样的数。用户不清楚的按手册估，source 写 assumed、text 里写依据`)
    await runLedger('init', { project_dir: projectDir, wish, items: normalized })
    await log(projectDir, { stage: 'intake', ok: true, items: normalized.length })
    return undefined
  } catch (error) {
    if (!(error instanceof LedgerError) || error.code === 'EXISTS') throw error
    await log(projectDir, { stage: 'intake', ok: false, error: error.message })
    return needsItems(wish, { code: error.code, reason: error.message }, user)
  }
}

function questionsFor(contract) {
  return Object.values(contract.items)
    .filter(item => item.source === 'assumed')
    .map(item => ({ id: item.id, kind: item.kind, text: item.text, ...(item.value !== undefined ? { proposed: item.value } : {}) }))
}

/**
 * 从当前状态往前推，直到需要用户输入、遇到没实现的步骤、闸门没过或可以交付。
 * @param {{project_dir: string, wish?: string, items?: object[], data?: object, runners?: object}} args
 *   data：交给闸门的数据，键是闸门名，如 {"selection": {"parts": [...]}}；只能交给下一个要过的闸门。
 */
/**
 * 交回的数据：直接给 data，或给 data_file（工程目录里的一个 JSON 文件，内容和 data 一样）。
 * 坐标多的计划适合用脚本生成、写成文件再交，不用整段贴进工具参数。
 */
async function loadData(projectDir, data, dataFile) {
  let value = data
  if (dataFile !== undefined) {
    if (data !== undefined) throw new LedgerError('BAD_ARGS', 'data 和 data_file 只给一个')
    if (typeof dataFile !== 'string' || dataFile.trim() === '') throw new LedgerError('BAD_ARGS', 'data_file 要写工程目录里的 JSON 文件路径')
    const file = resolve(projectDir, dataFile)
    const inside = relative(resolve(projectDir), file)
    if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) throw new LedgerError('BAD_ARGS', `data_file 要在工程目录里：${dataFile}`)
    const raw = await readFile(file, 'utf8').catch(() => { throw new LedgerError('BAD_ARGS', `读不到 data_file：${dataFile}`) })
    try {
      value = JSON.parse(raw)
    } catch (error) {
      throw new LedgerError('BAD_ARGS', `data_file 不是合法的 JSON：${error.message}`)
    }
  }
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new LedgerError('BAD_ARGS', 'data 要写成 {"<闸门>": {...}}')
  for (const gate of Object.keys(value)) if (!GATES.includes(gate)) throw new LedgerError('BAD_ARGS', `data 里不认识的闸门 ${gate}`)
  return value
}

/**
 * 只预检：把数据交给下一个要过的闸门，做一遍它在本地做的核对，返回问题清单。
 * 不画图、不画板、不登记闸门，也不改已经固定的东西（板型、摆放、连接关系）。
 * 给用脚本生成坐标的做法用：改一版查一版，查到没问题再用 run 正式交。
 * @param {{project_dir: string, data?: object, data_file?: string, runners?: object}} args
 */
export async function checkWish(args) {
  const { project_dir: projectDir, data, data_file } = args
  return filmed('check', projectDir, await submission(projectDir, { data, data_file }), () => check(args))
}

async function check({ project_dir: projectDir, data: given, data_file: dataFile, runners = defaultRunners() }) {
  const data = await loadData(projectDir, given, dataFile)
  const gates = Object.keys(data ?? {})
  if (gates.length !== 1) throw new LedgerError('BAD_ARGS', 'check 要给一个闸门的数据：{"data":{"<闸门>":{...}}}，或用 data_file 指向这样的文件')
  const [gate] = gates
  const user = await userSchematic(projectDir)
  if (user?.ready === false) return { state: 'blocked', gate, reason: user.reason }
  await syncProvided(projectDir)
  const contract = await readContract(projectDir)
  const { summary } = await runLedger('status', { project_dir: projectDir })
  if (questionsFor(contract).length > 0) throw new LedgerError('BAD_ARGS', '还有假设没确认，先用 run 走到这个闸门')
  if (summary.nextGate !== gate) throw new LedgerError('BAD_ARGS', `现在要过的闸门是 ${summary.nextGate ?? '（都过了）'}，不能预检 ${gate}`)
  const runner = runners[gate]
  if (runner?.check !== true) throw new LedgerError('BAD_ARGS', `闸门 ${gate} 不支持预检，直接用 run 交`)
  const result = await runner({ projectDir, contract, data: data[gate], check: true })
  const base = { state: 'checked', revision: summary.revision, gate }
  if (result.blocked !== undefined) return { state: 'blocked', revision: summary.revision, gate, reason: result.blocked }
  if (result.checked !== undefined) {
    await log(projectDir, { stage: gate, check: true, ok: true })
    return { ...base, ok: true, ...result.checked, hint: '预检通过，没有写进编辑器，也没有登记。用 run 把同一份数据正式交回' }
  }
  const { rejected, stage, hint } = result.needs ?? {}
  const relativePath = `wish/check-${gate}.json`
  await mkdir(join(projectDir, 'wish'), { recursive: true })
  await writeFile(join(projectDir, 'wish', `check-${gate}.json`), `${JSON.stringify({ at: new Date().toISOString(), stage, rejected: rejected ?? [] }, null, 1)}\n`, 'utf8')
  await log(projectDir, { stage: gate, check: true, ok: false, rejected: (rejected ?? []).length, ...(await rulesOf(projectDir, rejected)) })
  return {
    ...base,
    ok: false,
    ...(stage !== undefined ? { stage } : {}),
    rejected: await capRejected(projectDir, rejected ?? [hint ?? '这个闸门现在不收这份数据，先用 run 看它要什么'], relativePath),
    count: (rejected ?? []).length,
    file: relativePath,
    hint: '按 rejected 改了再预检；完整清单在 file 里。预检不登记，查到没问题后用 run 正式交',
  }
}

export async function runWish(args) {
  const { project_dir: projectDir, wish, items, data, data_file } = args
  return filmed('run', projectDir, await submission(projectDir, { ...(wish !== undefined ? { wish } : {}), ...(items !== undefined ? { items } : {}), data, data_file }), () => runOnce(args))
}

async function runOnce(args) {
  const fresh = args.items !== undefined
  const result = await advance(args)
  // 用过的模块停用、有新版、找不到了：不管停在哪一步都要提醒，做完的工程也一样。
  const contract = await readContract(args.project_dir).catch(() => undefined)
  const warnings = contract === undefined ? [] : await moduleWarnings(contract, args.scan)
  // 用户明说的尺寸不会再问，标错了用户看不到：确认假设时、刚拆完约束时一起带上。
  const board = contract !== undefined && (fresh || result.state === 'needs_input') ? boardReading(contract, fresh ? { words: contract.wish } : {}) : undefined
  return { ...result, ...(board !== undefined ? { board } : {}), ...(warnings.length > 0 ? { module_warnings: warnings } : {}), ...(existsSync(modelsBackup(args.project_dir)) ? { film_warning: '上次补拍空板时中断了，板上器件的 3D 模型可能还没还原（只影响 3D 显示，不影响电路和制造文件）：先跑一次 wishproof film，它会先还原' } : {}) }
}

async function advance({ project_dir: projectDir, wish, items, data: given, data_file: dataFile, runners = defaultRunners() }) {
  const data = await loadData(projectDir, given, dataFile)
  let contract = await readContract(projectDir).catch((error) => {
    if (error instanceof LedgerError && error.code === 'NO_CONTRACT') return undefined
    throw error
  })

  if (contract === undefined) {
    if (typeof wish !== 'string' || wish.trim() === '') throw new LedgerError('BAD_ARGS', '新工程需要 wish（用户的原话）')
    // 用户的原理图没读好就先不拆：要写哪些网络的电流，读好了才知道。
    const user = await userSchematic(projectDir)
    if (user?.ready === false) return { state: 'blocked', reason: user.reason }
    const pending = await intake(projectDir, wish.trim(), items, user)
    if (pending !== undefined) return pending
    contract = await readContract(projectDir)
  } else if (wish !== undefined && wish.trim() !== '' && wish.trim() !== contract.wish) {
    throw new LedgerError('EXISTS', '这个目录已经有契约了。需求变更走改版，不要重新许愿')
  } else if (items !== undefined) {
    throw new LedgerError('EXISTS', '这个目录已经有契约了。补充约束用契约的 upsert，需求变更、或已经有闸门通过后再改约束用 revise')
  }

  // 假设没确认完，后面的步骤一律不做。
  const questions = questionsFor(contract)
  if (questions.length > 0) {
    // 做不到、认不出的板框和固定位置趁这时一起告诉用户，不用等确认完再说。
    const block = mechanicalBlock(contract)
    return {
      state: 'needs_input',
      revision: contract.revision,
      questions,
      ...(block !== undefined ? { warning: block.reason, guide: skillGuide('intake') } : {}),
      hint: `逐条请用户确认或给出取值，然后用 answer 提交，approved_by 写用户回答的原话；全部确认后再运行 run。返回里有 board 时，把 board.says 和 board.check 也念给用户核对，说得不对就用 contract upsert 改，unlock_approved_by 写用户的原话${block !== undefined ? '。warning 里的结构要求程序做不到或认不出，问的时候一起告诉用户，由用户决定怎么改' : ''}`,
    }
  }

  // 假设全部确认后，用户给出的约束都锁定：之后要改必须带用户同意的原话。
  const unlocked = Object.values(contract.items).filter(item => item.source === 'user' && !item.locked).map(item => item.id)
  if (unlocked.length > 0) {
    await runLedger('lock', { project_dir: projectDir, ids: unlocked })
    await log(projectDir, { stage: 'lock', locked: unlocked })
  }

  // 原理图由用户提供：没读好就停；读好了，把没有检查的闸门如实登记。
  const user = await userSchematic(projectDir)
  if (user?.ready === false) {
    const { summary } = await runLedger('status', { project_dir: projectDir })
    await log(projectDir, { stage: 'layout', blocked: user.reason })
    return { state: 'blocked', revision: summary.revision, reason: user.reason, gates: summary.gates }
  }
  if (await syncProvided(projectDir)) {
    contract = await readContract(projectDir)
    await log(projectDir, { stage: 'layout', provided: PROVIDED_GATES })
  }

  // 做不到、认不出的板框和固定位置现在就停，不等原理图都画完、走到 drc 才说。
  // 这一版的 drc 已经通过或豁免的不拦：豁免就是用户决定自己画 PCB。
  const drc = contract.gates.drc
  const settled = drc?.revision === contract.revision && ['pass', 'waived'].includes(drc.status)
  const block = settled ? undefined : mechanicalBlock(contract)
  if (block !== undefined) {
    const { summary } = await runLedger('status', { project_dir: projectDir })
    await log(projectDir, { stage: 'outline', blocked: block.reason })
    return {
      state: 'blocked',
      revision: summary.revision,
      reason: block.reason,
      unsupported: block.unsupported,
      guide: skillGuide('intake'),
      hint: '告诉用户，由用户选：改要求，用 contract revise 改这几条约束（带 unlock_approved_by 写用户原话），缺的尺寸、坐标和孔径由用户给，画不出的形状写成顶点或改成矩形；或者只让程序做原理图、PCB 由用户自己画，用 contract gate 把 drc、geometry、dfm、bom、export 都登记成 waived，note 写用户原话。用户没决定之前不要自己改',
      gates: summary.gates,
    }
  }

  let pending = data
  // 这一轮里通过的闸门：流程接着往下走，它们的结论和截图路径要带回去，不然 Agent 看不到。
  const passed = []
  const done = result => (passed.length > 0 ? { ...result, passed } : result)
  for (;;) {
    // 走到哪一步和拿来核对的契约要出自同一次读取：分两次读，中间被别人改了就看不出来。
    const against = await readContract(projectDir)
    const summary = summarize(against)
    if (summary.deliverable) {
      // 都过了还交数据，多半是看了截图想改：不能悄悄丢掉。
      if (Object.keys(pending ?? {}).length > 0) throw new LedgerError('BAD_ARGS', `闸门都过了，不收 ${Object.keys(pending).join('、')} 的数据。要改，先用 contract gate 把那一步登记为 fail（evidence 写原因），它后面的闸门会作废重跑，再用 run 交；需求变了用 contract revise 开新版本`)
      return done({
        state: 'done',
        revision: summary.revision,
        gates: summary.gates,
        ...(summary.manualGates.length > 0 ? { manual: summary.manualGates, note: `${summary.manualGates.join('、')} 是手工核对后登记的，程序没有查过：向用户汇报时单独列出，写明各自核对了什么、没核对什么` } : {}),
        ...(user !== undefined ? { copy: user.project.name, copy_note: '成品在这个副本里，原工程没有改动，也没有写回去' } : {}),
        ...(summary.providedGates.length > 0 ? { provided: summary.providedGates, provided_note: `${providedNote(summary.providedGates)}。向用户汇报时单独列出，不要说成通过；电路设计得对不对由用户自己负责` } : {}),
      })
    }
    const gate = summary.nextGate
    // 数据只交给下一个要过的闸门，防止交错地方。
    const extra = Object.keys(pending ?? {}).filter(name => name !== gate)
    if (extra.length > 0) throw new LedgerError('BAD_ARGS', `现在要过的闸门是 ${gate}，不收 ${extra.join('、')} 的数据。要改已经过了的一步，先用 contract gate 把它登记为 fail（evidence 写原因），再用 run 交`)
    const runner = runners[gate]
    if (runner === undefined) {
      return done({
        state: 'blocked',
        revision: summary.revision,
        gate,
        manual: true,
        reason: `闸门 ${gate} 还没有自动化实现`,
        hint: `停在这里：向用户汇报已经通过的闸门和证据，问用户要不要由你手工核对 ${gate}。用户同意后才动手，登记时在 approved_by 里写用户同意的原话；用户没同意就到此为止，不要自己往下做`,
        gates: summary.gates,
      })
    }
    // 用户豁免过、后来作废了的（前面的闸门重做过，或者改版了）：不能当成没做过就接着做，
    // 用户说好自己画 PCB 的，照做就会把用户画的清掉。先停下来，要不要接着豁免讲清楚。
    const waived = GATES.filter(name => against.gates[name]?.status === 'waived' && summary.gates.some(item => item.gate === name && item.state === 'stale'))
    if (waived.includes(gate) && pending?.[gate] === undefined) {
      const said = against.gates[gate]
      await log(projectDir, { stage: gate, blocked: '豁免作废了，等重新登记' })
      return done({
        state: 'blocked',
        revision: summary.revision,
        gate,
        waived,
        reason: `${waived.join('、')} 是用户豁免过的（${gate} 当时的原话：“${said.note}”）。${said.redo ? `${said.redo.gate} 后来重做过` : '后来改过版'}，豁免跟着作废了`,
        hint: `情况没变的（比如 PCB 由用户自己画），用 contract gate 把 ${waived.join('、')} 重新登记成 waived，note 照写用户的原话，再 run；豁免的是某几项具体违规、或者拿不准的，先问用户。用户不再豁免的，把 ${gate} 登记为 fail 再 run，就会接着做这一步`,
        gates: summary.gates,
      })
    }
    const result = await runner({ projectDir, contract: against, data: pending?.[gate] })
    pending = undefined
    if (result.needs !== undefined) {
      const rejected = result.needs.rejected
      await log(projectDir, { stage: gate, ...(rejected !== undefined ? { ok: false, rejected, ...(await rulesOf(projectDir, rejected)) } : { requested: true }) })
      return done({ state: 'needs_data', revision: summary.revision, gate, ...(rejected === undefined ? { guide: skillGuide(gate) } : {}), ...(await boundNeeds(projectDir, gate, result.needs)) })
    }
    if (result.blocked !== undefined) {
      await log(projectDir, { stage: gate, blocked: result.blocked })
      return done({ state: 'blocked', revision: summary.revision, gate, reason: result.blocked, gates: summary.gates })
    }
    const { image, project_file: projectFile, reopen, ...verdict } = result
    try {
      await runLedger('gate', { project_dir: projectDir, gate, ...verdict, by: 'program', against })
    } catch (error) {
      // 没登记上的不能在记录里写成通过。
      if (error instanceof LedgerError) {
        await log(projectDir, { stage: gate, refused: error.code })
        await recordVerdict(projectDir, { gate, status: 'refused', note: error.message })
      }
      throw error
    }
    await log(projectDir, { stage: gate, status: verdict.status, evidence: verdict.evidence })
    await recordVerdict(projectDir, { gate, ...verdict })
    // 这个闸门是重做的：它后面在这一版上通过的闸门被作废了，告诉 Agent 接下来要重跑哪些。
    const after = (await readContract(projectDir)).gates
    const invalidated = after[gate]?.invalidated ?? []
    const dropped = invalidated.filter(name => after[name]?.status === 'waived')
    if (invalidated.length > 0) await log(projectDir, { stage: gate, invalidated })
    const redo = invalidated.length > 0 ? { invalidated, invalidated_note: `${gate} 在这一版里重做了，后面已经通过的 ${invalidated.join('、')} 作废，要重跑${dropped.length > 0 ? `。其中 ${dropped.join('、')} 是用户豁免的，走到时会停下来，要重新登记` : ''}` } : {}
    if (verdict.status === 'fail') {
      // 这个闸门查出要返工：把要重做的前面几步也登记为不通过，下次 run 从最靠前的那一步接着走。
      const back = GATES.filter(name => (reopen ?? []).includes(name) && name !== gate)
      for (const name of back) {
        const note = `由 ${gate} 退回：${verdict.note}`
        await runLedger('gate', { project_dir: projectDir, gate: name, status: 'fail', evidence: verdict.evidence, note, by: 'program' })
        await recordRejection(projectDir, { revision: against.revision, gate: name, evidence: verdict.evidence, note })
      }
      if (back.length > 0) await log(projectDir, { stage: gate, reopened: back })
      return done({ state: 'failed', revision: summary.revision, gate, guide: skillGuide(gate), evidence: verdict.evidence, note: verdict.note, ...redo, ...(back.length > 0 ? { reopened: back, next: back[0] } : {}) })
    }
    passed.push({ gate, evidence: verdict.evidence, ...(verdict.note ? { note: verdict.note } : {}), ...(image ? { image } : {}), ...(projectFile ? { project_file: projectFile } : {}), ...redo })
  }
}

/**
 * 提交用户对假设的回答：确认（可附新取值）的改成 user 并锁定。approved_by 是用户回答的原话，记进契约。
 * @param {{project_dir: string, answers: Array<{id: string, value?: string, text?: string}>, approved_by: string}} args
 */
export async function answerWish(args) {
  const { project_dir: projectDir, answers, approved_by } = args
  return filmed('answer', projectDir, { given: { answers, approved_by } }, () => answerOnce(args))
}

async function answerOnce({ project_dir: projectDir, answers, approved_by: approvedBy }) {
  if (!Array.isArray(answers) || answers.length === 0) throw new LedgerError('BAD_ARGS', 'answer 需要 answers：[{id, value?, text?}]')
  const words = typeof approvedBy === 'string' ? approvedBy.trim() : ''
  if (words === '') throw new LedgerError('NEEDS_APPROVAL', 'answer 需要 approved_by：用户回答这些问题的原话。用户还没回答就先问，不要替用户确认')
  const before = await readContract(projectDir)
  const { summary } = await runLedger('confirm', { project_dir: projectDir, answers, words })
  const confirmed = answers.map(answer => answer.id)
  await log(projectDir, { stage: 'answer', confirmed, words })
  // 板子的大小是这时定下来的：念回去核对，数字抄错了当场能看出来
  const contract = await readContract(projectDir)
  const board = boardFor(contract, confirmed.map(id => contract.items[id]), { before, words })
  return {
    confirmed,
    remaining: summary.unconfirmedAssumptions,
    ...(board !== undefined ? { board } : {}),
    hint: `${board?.check ? '先把 board.says 和 board.check 念给用户核对，再继续。' : ''}${summary.unconfirmedAssumptions.length === 0 ? '假设已全部确认，运行 run 继续' : '还有假设没确认'}`,
  }
}
