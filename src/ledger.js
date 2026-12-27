// 需求契约：把“许愿”拆成带编号、可锁定、可追溯的约束，并记录每个校验闸门
// 是在哪一版需求上通过的。纯本地文件，不依赖编辑器和模型。
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { assemblyWishes } from './assembly.js'
import { isTransient, replaceFile, sweepTemp, withLock } from './file-lock.js'
import { valueProblem } from './place-value.js'
import { ROLES, ROLE_HELP, ROLE_NAMES } from './roles.js'

export const KINDS = ['function', 'electrical', 'interface', 'mechanical', 'cost', 'manufacturing']
export const SOURCES = ['user', 'derived', 'assumed']
// 出制造文件前必须在当前版本上通过的闸门，顺序即执行顺序。
export const GATES = ['budget', 'core', 'selection', 'erc', 'netlist', 'module', 'integration', 'review', 'drc', 'geometry', 'dfm', 'bom', 'export']
/** 改版时不能单独保留的：左边重做，右边的结论对的就是旧东西。别的闸门要不要重做由 Agent 判断。 */
// 制造文件的几个闸门要对着这一版读回的板查，所以连带 geometry；它只读板子，不改。
const FOLLOWS = { erc: ['netlist'], drc: ['geometry', 'dfm', 'bom', 'export'], dfm: ['geometry', 'export'], bom: ['geometry', 'export'], export: ['geometry'] }
const withFollows = given => GATES.filter(gate => given.includes(gate) || given.some(from => FOLLOWS[from]?.includes(gate)))
// 动了一条约束，至少要重做哪些闸门，按类别定。这是下限：Agent 觉得还影响别的就往上加，要少做得有用户的原话。
// - function、interface：预算和选型都要逐条落实它们，往后的图和板跟着变。core 不在里面：加一颗状态灯不用重选芯片；
//   要换芯片时选型会退回（芯片只能用用户选定的），由 Agent 加上。
// - electrical：电压、电流从预算一路用到走线，核心器件的限值也对着它查。
// - mechanical、manufacturing：板框、孔位、放哪面、层数、工艺，都是画板时用。
// - cost：选型看成本；料换没换由 bom 对着原理图和选型表查出来。说的是贴片用哪一种、要不要拼板时，摆放要对着它查。
const ALL_BUT_CORE = GATES.filter(gate => gate !== 'core')
const KIND_SCOPE = { function: ALL_BUT_CORE, interface: ALL_BUT_CORE, electrical: GATES, mechanical: ['drc'], manufacturing: ['drc'], cost: ['selection', 'bom'] }
/** 约束影响到哪些闸门。标了 scope: 'drc' 的（走线电流）只管画板以后。 */
const scopeOf = item => withFollows(item.scope === 'drc' ? ['drc'] : [...KIND_SCOPE[item.kind], ...(item.kind === 'cost' && Object.keys(assemblyWishes({ items: { [item.id]: item } })).length > 0 ? ['drc'] : [])])
const passedIn = contract => summarize(contract).gates.filter(gate => gate.state === 'pass').map(gate => gate.gate)
export const GATE_STATUS = ['pass', 'fail', 'waived']
// 原理图由用户提供时没有检查的闸门，状态是 provided：能往下走，但不算通过，汇报时单独列出。
// 只由程序按绑定记录登记（见 user-schematic.js），不在 GATE_STATUS 里，Agent 不能手工登记，也不能改成别的状态。
export const PROVIDED_GATES = ['budget', 'core', 'selection', 'module', 'integration', 'review']
const PROVIDED_NAMES = { budget: '系统预算', core: '核心器件', selection: '选型', module: '模块检查', integration: '整板集成检查', review: '人工评审' }
/** 这个状态能不能往下走。 */
export const isSettled = status => status === 'pass' || status === 'waived' || status === 'provided'
/** 没有检查的那几项，给人看的一句话。 */
export const providedNote = gates => `原理图由用户提供，这 ${gates.length} 项没有检查：${gates.map(gate => `${PROVIDED_NAMES[gate]}（${gate}）`).join('、')}`
export const ACTIONS = ['init', 'upsert', 'lock', 'revise', 'gate', 'status']

const ID_PATTERN = /^[A-Z]{1,4}\d{1,3}$/
const CURRENT = /(\d+(?:\.\d+)?)\s*(mA|A)(?![A-Za-z])/gu

/** 一条约束里写着的电流（A）：从取值和内容里找形如 500mA、1.2A 的数。 */
export function itemCurrents(item) {
  const found = []
  for (const match of `${item?.value ?? ''} ${item?.text ?? ''}`.matchAll(CURRENT)) found.push(Number(match[1]) * (match[2] === 'mA' ? 0.001 : 1))
  return found
}

export class LedgerError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'LedgerError'
    this.code = code
  }
}

function fail(code, message) {
  throw new LedgerError(code, message)
}

function paths(projectDir) {
  if (typeof projectDir !== 'string' || !isAbsolute(projectDir)) fail('BAD_DIR', 'project_dir 必须是绝对路径')
  const dir = join(projectDir, 'wish')
  return { dir, json: join(dir, 'contract.json'), md: join(dir, 'contract.md'), lock: join(dir, 'contract.lock') }
}

/** 读出完整契约（只读）；没有契约时抛 NO_CONTRACT。 */
export async function readContract(projectDir) {
  return load(projectDir)
}

async function load(projectDir) {
  const p = paths(projectDir)
  let raw
  try {
    raw = await readFile(p.json, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') fail('NO_CONTRACT', `没有找到 ${p.json}，先执行 init`)
    throw error
  }
  const contract = JSON.parse(raw)
  if (contract.schema !== 1) fail('BAD_SCHEMA', `不认识的契约版本 ${contract.schema}`)
  return contract
}

// held 在换上新契约之前核对锁还是自己的。contract.json 换上就算写成了；contract.md 是照它生成给人看的，
// 正被别的程序开着、换不上时不能说成没写成，返回 false，下次写契约时会重新生成。
async function save(projectDir, contract, held) {
  const p = paths(projectDir)
  await replaceFile(p.json, `${JSON.stringify(contract, null, 2)}\n`, { ready: held }).catch((error) => {
    if (isTransient(error)) fail('FILE_OPEN', `${p.json} 换不上新内容（${error.code}），多半是正被别的程序开着，这次没有改。关掉开着它的程序再试`)
    throw error
  })
  const text = renderMarkdown(contract)
  return replaceFile(p.md, text).catch(() => writeFile(p.md, text, 'utf8')).then(() => true, () => false)
}

/** 用户的原话：空的、不是文字的都不算。 */
const wordsOf = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined)

function checkItem(item) {
  if (item === null || typeof item !== 'object') fail('BAD_ITEM', '约束必须是对象')
  if (typeof item.id !== 'string' || !ID_PATTERN.test(item.id)) fail('BAD_ITEM', `约束编号 ${JSON.stringify(item.id)} 不合法，形如 F1、E12、M3`)
  if (!KINDS.includes(item.kind)) fail('BAD_ITEM', `${item.id}: kind 只能是 ${KINDS.join(' / ')}`)
  if (!SOURCES.includes(item.source)) fail('BAD_ITEM', `${item.id}: source 只能是 ${SOURCES.join(' / ')}`)
  if (typeof item.text !== 'string' || item.text.trim() === '') fail('BAD_ITEM', `${item.id}: text 不能为空`)
  if (item.kind !== 'mechanical' && item.role !== undefined) fail('BAD_ITEM', `${item.id}: 只有 mechanical 约束写 role`)
  if (item.kind === 'mechanical' && !ROLES.includes(item.role)) fail('BAD_ITEM', `${item.id}: ${item.role === undefined ? '没有写 role' : `role 只能是 ${ROLES.join(' / ')}`}。${ROLE_HELP}`)
  const problem = valueProblem({ ...item, ...(item.value !== undefined ? { value: String(item.value) } : {}) })
  if (problem) fail('BAD_ITEM', `${item.id}（role: ${item.role}）: ${problem}`)
  if (item.scope !== undefined) {
    if (item.scope !== 'drc') fail('BAD_ITEM', `${item.id}: scope 只能是 drc`)
    if (item.kind !== 'electrical' || itemCurrents(item).length === 0) fail('BAD_ITEM', `${item.id}: scope 为 drc 的只能是写着电流的 electrical 约束，给 PCB 走线定宽度用`)
  }
}

/** 这几项变了才算改了要求；来源、锁定变了不算。 */
const requirement = item => JSON.stringify([item.kind, item.text.trim(), item.value === undefined ? null : String(item.value), item.scope ?? null, item.role ?? null])

/**
 * 写进约束。confirming 只由 confirm 给：假设变成用户确认过的，只有这一条路。
 */
function applyItems(contract, items, { unlockApprovedBy, confirming } = {}) {
  if (!Array.isArray(items)) fail('BAD_ARGS', 'items 要写成数组')
  const changed = []
  const seen = new Set()
  for (const item of items) {
    checkItem(item)
    if (seen.has(item.id)) fail('BAD_ITEM', `编号 ${item.id} 写了两次，后一条会盖掉前一条：各用各的编号，重新交一遍`)
    seen.add(item.id)
    const old = contract.items[item.id]
    if (old?.source === 'assumed' && item.source !== 'assumed' && confirming === undefined) {
      fail('ASSUMED', `${item.id} 是还没确认的假设（${old.text}），不能直接把来源改成 ${item.source}：先问用户，再用 answer 提交用户的回答`)
    }
    if (old?.locked && unlockApprovedBy === undefined) {
      fail('LOCKED', `${item.id} 已锁定（${old.text}）。只有用户明确同意才能改，同意后带上 unlock_approved_by（用户原话）`)
    }
    contract.items[item.id] = {
      id: item.id,
      kind: item.kind,
      ...(item.role !== undefined ? { role: item.role } : {}),
      text: item.text.trim(),
      ...(item.value !== undefined ? { value: String(item.value) } : {}),
      ...(item.scope !== undefined ? { scope: item.scope } : {}),
      source: item.source,
      ...(confirming !== undefined ? { confirmedBy: confirming } : {}),
      locked: item.source === 'assumed' ? false : old?.locked ?? false, // 改回假设的要等用户重新确认，不能还锁着
      since: old?.since ?? contract.revision,
      changed: contract.revision,
    }
    changed.push(item.id)
  }
  return changed
}

/** 有结构约束的，整块板的大小必须定下来，而且只能定一次：孔位、连接器、板框都要对着它算。元件放哪面也只能说一次。 */
function checkBoard(contract) {
  const mechanical = Object.values(contract.items).filter(item => item.kind === 'mechanical')
  const boards = mechanical.filter(item => item.role === 'board')
  const sides = mechanical.filter(item => item.role === 'sides')
  if (sides.length > 1) fail('BAD_ITEM', `${sides.map(item => item.id).join('、')} 都标了 role: sides，整块板的元件放哪面只能有一条；点名某个器件放哪面的标 place`)
  if (mechanical.length === 0 || boards.length === 1) return contract
  if (boards.length === 0) fail('BAD_ITEM', '没有哪条约束定下整块板的大小：要有一条 role 为 board 的 mechanical 约束，text 写“板子尺寸”；用户没说多大就给建议值，source 写 assumed')
  return fail('BAD_ITEM', `${boards.map(item => `${item.id}（${item.text}${item.value !== undefined ? `：${item.value}` : ''}）`).join('、')} 都标了 role: board，整块板的大小只能有一条：留用户定的那条，说的是别的东西的标 other，只是限度的标 board_limit`)
}

function own(contract, id) {
  if (typeof id !== 'string' || !Object.hasOwn(contract.items, id)) fail('NO_ITEM', `没有约束 ${id}`)
  return contract.items[id]
}

function removeItems(contract, ids, { unlockApprovedBy } = {}) {
  if (!Array.isArray(ids)) fail('BAD_ARGS', 'remove 要写成数组')
  for (const id of ids) {
    const old = own(contract, id)
    if (old.locked && unlockApprovedBy === undefined) fail('LOCKED', `${id} 已锁定，不能删除`)
    if (old.source === 'assumed' && unlockApprovedBy === undefined) fail('ASSUMED', `${id} 是还没确认的假设（${old.text}），用户说不要了才能删，删的时候带上 unlock_approved_by（用户原话）`)
    delete contract.items[id]
  }
}

/** 汇总当前状态：哪些假设没确认、哪些闸门失效、能不能交付。 */
export function summarize(contract) {
  const items = Object.values(contract.items)
  const assumed = items.filter(item => item.source === 'assumed').map(item => item.id)
  const gates = GATES.map((name) => {
    const record = contract.gates[name]
    if (record === undefined) return { gate: name, state: 'missing' }
    if (record.revision < contract.revision) return { gate: name, state: 'stale', passedAt: record.revision }
    // 前面的闸门在这一版里重做过：这个结果对的是重做之前的东西，要重跑。
    if (record.redo !== undefined) return { gate: name, state: 'stale', redo: record.redo.gate, evidence: record.evidence }
    return { gate: name, state: record.status, evidence: record.evidence, ...(record.by === 'manual' ? { manual: true } : {}) }
  })
  const blocking = gates.filter(gate => !isSettled(gate.state)).map(gate => gate.gate)
  return {
    revision: contract.revision,
    items: items.length,
    locked: items.filter(item => item.locked).map(item => item.id),
    unconfirmedAssumptions: assumed,
    gates,
    // 手工登记通过的闸门：结论是 Agent 自己核对的，程序没有查过。
    manualGates: gates.filter(gate => gate.manual && gate.state === 'pass').map(gate => gate.gate),
    // 原理图由用户提供、没有检查的闸门。
    providedGates: gates.filter(gate => gate.state === 'provided').map(gate => gate.gate),
    nextGate: blocking[0] ?? null,
    // 用户的原理图要重新读（副本被改过，或有新问题没确认）：以前的结论都先不算数。
    ...(contract.provided?.pending ? { schematicPending: true } : {}),
    deliverable: blocking.length === 0 && assumed.length === 0 && !contract.provided?.pending,
  }
}

export function renderMarkdown(contract) {
  const summary = summarize(contract)
  const provided = summary.providedGates.length > 0 ? providedNote(summary.providedGates) : undefined
  const confirmed = Object.values(contract.items).filter(item => item.confirmedBy !== undefined)
  const lines = [
    '# 需求契约',
    '',
    `> ${contract.wish}`,
    '',
    `当前版本：第 ${contract.revision} 版。${summary.deliverable ? '可以交付。' : '尚不能交付。'}`,
    '',
    ...(provided ? [`**${provided}。**`, ''] : []),
    ...(summary.schematicPending ? ['**用户的原理图还没读好，下面的闸门结果先不算数：运行 wishproof layout，按它的提示做到 ready。**', ''] : []),
    '## 约束',
    '',
    '| 编号 | 类别 | 内容 | 取值 | 来源 | 锁定 | 改于 |',
    '|---|---|---|---|---|---|---|',
    ...Object.values(contract.items).map(item =>
      `| ${item.id} | ${item.kind} | ${item.text}${item.scope === 'drc' ? '（只用于画板）' : ''}${ROLE_NAMES[item.role] ? `（${ROLE_NAMES[item.role]}）` : ''} | ${item.value ?? ''} | ${item.source} | ${item.locked ? '是' : ''} | 第 ${item.changed} 版 |`),
    '',
    ...(confirmed.length > 0 ? ['## 用户确认过的假设', '', ...confirmed.map(item => `- ${item.id}：“${item.confirmedBy}”`), ''] : []),
    '## 闸门',
    '',
    '| 闸门 | 状态 | 证据 |',
    '|---|---|---|',
    ...summary.gates.map(gate => `| ${gate.gate} | ${gate.state}${gate.state === 'provided' ? '（用户提供，没有检查）' : ''}${gate.manual ? '（手工核对，程序没有查）' : ''}${gate.passedAt ? `（第 ${gate.passedAt} 版的结果）` : ''}${gate.redo ? `（${{ layout: '原理图重新读过', answer: '用户确认假设时改了取值' }[gate.redo] ?? `${gate.redo} 重做了`}，要重跑）` : ''} | ${gate.evidence ?? ''} |`),
    '',
    ...(contract.modules?.length > 0 ? ['## 用了模块库里的模块', '', '| 功能块 | 模块 | 版本 | 副本 |', '|---|---|---|---|', ...contract.modules.map(item => `| ${item.block} | ${item.id}${item.private ? '（私有）' : ''} | 第 ${item.version} 版 | ${item.dir} |`), ''] : []),
    '## 版本记录',
    '',
    ...contract.history.map(entry => `- 第 ${entry.revision} 版（${entry.at}）：${entry.reason}${entry.keepApprovedBy !== undefined ? `（用户同意保留其余闸门：“${entry.keepApprovedBy}”）` : ''}`),
    '',
  ]
  return lines.join('\n')
}

// 一个闸门的结论靠的是哪些东西：版本、约束、它前面各闸门的结果、用户提供的是哪份原理图。
export const basisOf = (contract, gate) => JSON.stringify([contract.revision, contract.items, GATES.slice(0, GATES.indexOf(gate)).map(name => contract.gates[name] ?? null), contract.provided ?? null])

const handlers = {
  async init(args) {
    if (typeof args.wish !== 'string' || args.wish.trim() === '') fail('BAD_ARGS', 'init 需要 wish（用户的原话）')
    const p = paths(args.project_dir)
    const existing = await readFile(p.json, 'utf8').catch((error) => { if (error.code === 'ENOENT') return undefined; throw error })
    if (existing !== undefined) fail('EXISTS', `${p.json} 已存在。改需求用 revise，不要重新 init`)
    const contract = {
      schema: 1,
      wish: args.wish.trim(),
      revision: 1,
      items: {},
      gates: {},
      history: [{ revision: 1, at: new Date().toISOString(), reason: '初始许愿' }],
    }
    for (const id of applyItems(contract, args.items ?? [])) if (contract.items[id].scope !== undefined) fail('BAD_ITEM', `${id}: 建契约时不写 scope，画板时补走线电流才用`)
    return checkBoard(contract)
  },

  // 同一版本内补充、细化约束（需求本身没变）。需求变了用 revise。
  // 闸门的结论是对着当时的约束得出的：已经有闸门通过，再改约束就要开新版本，让该重做的重做。
  async upsert(args) {
    const contract = await load(args.project_dir)
    if (!Array.isArray(args.items) || args.items.length === 0) fail('BAD_ARGS', 'upsert 需要 items')
    const before = { ...contract.items }
    const passed = passedIn(contract)
    applyItems(contract, args.items, { unlockApprovedBy: wordsOf(args.unlock_approved_by) })
    // 预算还没做、core 是改版时带过来的：新约束会从预算开始查，和加功能时不重选芯片一样，不算影响了 core。
    const budgetDue = !isSettled(summarize(contract).gates.find(gate => gate.gate === 'budget').state)
    const fresh = contract.gates.core?.carriedFrom !== undefined && budgetDue ? passed.filter(gate => gate !== 'core') : passed
    for (const { id } of args.items) {
      const item = contract.items[id]
      const old = before[id]
      if (old !== undefined && old.source === item.source && requirement(old) === requirement(item)) {
        contract.items[id] = old // 原样重交，不算改
        continue
      }
      const scope = old !== undefined ? [...scopeOf(old), ...scopeOf(item)] : scopeOf(item)
      const hit = old !== undefined ? passed : fresh.filter(gate => scope.includes(gate))
      if (hit.length === 0) continue
      const atBoard = item.kind === 'electrical' && item.scope === undefined && old === undefined && !passed.includes('drc') && summarize(contract).gates.every(gate => isSettled(gate.state) || GATES.indexOf(gate.gate) >= GATES.indexOf('drc'))
      fail('NEEDS_REVISE', `${id}：这一版的 ${hit.join('、')} 已经通过，${old !== undefined ? '改已有的约束' : '再加这一条会影响它们，'}要用 revise 开新版本：reason 写用户的原话，affects 至少写 ${GATES.filter(gate => scope.includes(gate)).join('、')}（不写就全部重做）${atBoard ? '。只是给 PCB 走线定宽度的电流，在这条里加上 "scope":"drc" 再 upsert，不用重做前面的' : ''}`)
    }
    return checkBoard(contract)
  },

  // 用户回答了假设：改成用户给的，记下原话并锁定。只由 run 的 answer 调用，不在 ACTIONS 里。
  async confirm(args) {
    const contract = await load(args.project_dir)
    const items = args.answers.map((answer) => {
      const old = own(contract, answer?.id)
      if (old.source !== 'assumed') fail('BAD_ARGS', `${old.id} 不是待确认的假设`)
      return { ...old, source: 'user', text: answer.text ?? old.text, value: answer.value ?? old.value }
    })
    const before = { ...contract.items }
    const passed = passedIn(contract)
    const at = new Date().toISOString()
    for (const id of applyItems(contract, items, { confirming: args.words, unlockApprovedBy: args.words })) {
      contract.items[id].locked = true
      // 用户给的和假设的不一样，而受影响的闸门已经照假设通过了：那些结论作废。
      if (requirement(before[id]) === requirement(contract.items[id])) continue
      const scope = [...scopeOf(before[id]), ...scopeOf(contract.items[id])]
      for (const gate of passed) if (scope.includes(gate)) contract.gates[gate].redo ??= { gate: 'answer', at }
    }
    return contract
  },

  async lock(args) {
    const contract = await load(args.project_dir)
    if (!Array.isArray(args.ids) || args.ids.length === 0) fail('BAD_ARGS', 'lock 需要 ids')
    for (const id of args.ids) {
      const item = own(contract, id)
      if (item.source === 'assumed') fail('ASSUMED', `${id} 还是假设：先问用户，再用 answer 提交用户的回答，会一并锁定`)
      item.locked = true
    }
    return contract
  },

  // 需求变更：版本加一，受影响的闸门全部失效，必须在新版本上重跑。
  async revise(args) {
    const contract = await load(args.project_dir)
    if (typeof args.reason !== 'string' || args.reason.trim() === '') fail('BAD_ARGS', 'revise 需要 reason（用户提出的变更）')
    const given = args.affects ?? GATES
    if (!Array.isArray(given)) fail('BAD_ARGS', 'affects 要写成数组')
    for (const gate of given) if (!GATES.includes(gate)) fail('BAD_ARGS', `不认识的闸门 ${gate}`)
    // 只写了 drc 时，读回和制造文件还是旧板子的：照着它做出来的闸门一起失效。
    const asked = withFollows(given)
    const previous = contract.revision
    contract.revision += 1
    const before = { ...contract.items }
    const unlock = { unlockApprovedBy: wordsOf(args.unlock_approved_by) }
    const both = (args.items ?? []).filter?.(item => args.remove?.includes?.(item?.id)) ?? []
    if (both.length > 0) fail('BAD_ARGS', `${both.map(item => item.id).join('、')} 同时写在 remove 和 items 里：要改就只写在 items 里`)
    removeItems(contract, args.remove ?? [], unlock)
    const applied = applyItems(contract, args.items ?? [], unlock)
    for (const id of applied) if (before[id] !== undefined && before[id].source === contract.items[id].source && requirement(before[id]) === requirement(contract.items[id])) contract.items[id] = before[id] // 原样重交，不算改
    // 动过的约束至少影响到哪些闸门，新旧两种写法的范围都算。affects 写窄了不收，这时还什么都没改：
    // 由 Agent 补全了再交，或问过用户、带上用户同意保留的原话。
    const kept = wordsOf(args.keep_approved_by)
    const touched = [...new Set([...(args.remove ?? []), ...applied])]
      .map(id => ({ id, versions: [before[id], contract.items[id]].filter(Boolean) }))
      .filter(({ versions }) => versions.length === 1 || requirement(versions[0]) !== requirement(versions[1]))
    const affects = asked
    const carried = gate => contract.gates[gate]?.revision === previous && contract.gates[gate].status !== 'provided' // 没过的、早就失效的，写不写都要重跑
    if (kept === undefined) {
      const least = touched.map(({ id, versions }) => ({ id, gates: versions.flatMap(scopeOf).filter(gate => !asked.includes(gate) && carried(gate)) })).filter(({ gates }) => gates.length > 0)
      const missing = GATES.filter(gate => least.some(({ gates }) => gates.includes(gate)))
      if (missing.length > 0) {
        fail('NARROW_AFFECTS', `affects 写窄了，这次没有改：动了 ${least.map(({ id }) => id).join('、')}，还会影响 ${missing.join('、')}。把 affects 写成 ${JSON.stringify(GATES.filter(gate => asked.includes(gate) || missing.includes(gate)))} 再交；用户明确说这几项不用重做的，带上 keep_approved_by（用户原话）`)
      }
    }
    // 不受影响的闸门把结果带到新版本，并留下记录，方便评审追查。
    for (const [name, record] of Object.entries(contract.gates)) {
      // “用户提供”和需求怎么变无关，一直带着。
      if (record.status === 'provided') record.revision = contract.revision
      else if (!affects.includes(name) && record.revision === previous) {
        record.revision = contract.revision
        record.carriedFrom = record.carriedFrom ?? previous
      }
    }
    contract.history.push({
      revision: contract.revision,
      at: new Date().toISOString(),
      reason: args.reason.trim(),
      affects,
      ...(unlock.unlockApprovedBy !== undefined ? { unlockApprovedBy: unlock.unlockApprovedBy } : {}),
      ...(kept !== undefined ? { keepApprovedBy: kept } : {}),
    })
    return checkBoard(contract)
  },

  // against 是 run 开始跑这个闸门时读到的契约：跑的时候约束被别人改了、前面的闸门被重做了，结论对的就是旧东西，不登记。
  async gate(args) {
    const contract = await load(args.project_dir)
    if (args.against !== undefined && basisOf(args.against, args.gate) !== basisOf(contract, args.gate)) {
      fail('CHANGED', `${args.gate} 还在跑的时候契约被改了（可能有另一个会话在做同一个工程），这次的结果没有登记。确认只有一个会话在做，再运行 run`)
    }
    if (!GATES.includes(args.gate)) fail('BAD_ARGS', `gate 只能是 ${GATES.join(' / ')}`)
    if (!GATE_STATUS.includes(args.status)) fail('BAD_ARGS', `status 只能是 ${GATE_STATUS.join(' / ')}`)
    if (contract.gates[args.gate]?.status === 'provided') fail('PROVIDED', `原理图由用户提供，${args.gate} 没有检查，不能登记成别的结果`)
    if (typeof args.evidence !== 'string' || args.evidence.trim() === '') {
      fail('BAD_ARGS', 'gate 需要 evidence：检查结果文件的路径，或一句可核对的结论')
    }
    if (args.status === 'waived' && (typeof args.note !== 'string' || args.note.trim() === '')) {
      fail('BAD_ARGS', '豁免闸门需要 note 写明用户同意的原话')
    }
    // by 为 program 的是 run 里的执行器核对后登记的；其余都是手工登记。
    // 手工登记通过，要有用户同意手工核对这个闸门的原话：程序没查过的结论，不能由 Agent 自己决定算数。
    const by = args.by === 'program' ? 'program' : 'manual'
    const approvedBy = typeof args.approved_by === 'string' ? args.approved_by.trim() : ''
    if (by === 'manual' && args.status === 'pass' && approvedBy === '') {
      fail('NEEDS_APPROVAL', `手工登记 ${args.gate} 通过，需要 approved_by 写明用户同意手工核对这个闸门的原话；用户还没同意就先停下来问`)
    }
    // 这个闸门在这一版里已经有过结果，现在又登记一次，就是重做：它后面在这一版上通过（或豁免）的闸门，
    // 对的是重做之前的东西，一律作废，要重跑。改版后第一次登记不算重做，哪些闸门带到新版本由 revise 的 affects 定。
    const redone = contract.gates[args.gate]?.revision === contract.revision
    const at = new Date().toISOString()
    const invalidated = []
    if (redone) {
      for (const later of GATES.slice(GATES.indexOf(args.gate) + 1)) {
        const record = contract.gates[later]
        if (record === undefined || record.revision !== contract.revision || record.redo !== undefined) continue
        if (record.status !== 'pass' && record.status !== 'waived') continue
        record.redo = { gate: args.gate, at }
        invalidated.push(later)
      }
    }
    contract.gates[args.gate] = {
      status: args.status,
      revision: contract.revision,
      evidence: args.evidence.trim(),
      at,
      by,
      ...(by === 'manual' && approvedBy !== '' ? { approvedBy } : {}),
      ...(args.note ? { note: args.note } : {}),
      ...(invalidated.length > 0 ? { invalidated } : {}),
    }
    return contract
  },

  // 用了模块库里的哪些模块。只由 core 闸门在用户选定后登记，不在 ACTIONS 里，Agent 不能手工改。
  async modules(args) {
    const contract = await load(args.project_dir)
    if (args.modules.length > 0) contract.modules = args.modules
    else delete contract.modules
    // 选型和后面几步都是照着旧模块做的，带到这一版的结论也不算数了。
    const at = new Date().toISOString()
    for (const later of GATES.slice(GATES.indexOf('core') + 1)) {
      const record = contract.gates[later]
      if (record?.revision === contract.revision && ['pass', 'waived'].includes(record.status)) record.redo ??= { gate: 'core', at }
    }
    return contract
  },

  // 原理图由用户提供：没有检查的闸门登记成 provided。只由程序调用（见 user-schematic.js），不在 ACTIONS 里。
  // basis 是这份原理图的摘要：换了一份，别的闸门照旧图得出的结论作废，要重跑。
  async provide(args) {
    const contract = await load(args.project_dir)
    const at = new Date().toISOString()
    if (contract.provided !== undefined && contract.provided.basis !== args.basis) {
      for (const [name, record] of Object.entries(contract.gates)) {
        if (!PROVIDED_GATES.includes(name) && record.revision === contract.revision && ['pass', 'waived'].includes(record.status)) record.redo ??= { gate: 'layout', at }
      }
    }
    contract.provided = { basis: args.basis, at }
    for (const name of PROVIDED_GATES) contract.gates[name] = { status: 'provided', revision: contract.revision, evidence: args.evidence, at, by: 'program' }
    return contract
  },

  // 用户的原理图要重新读，读好之前不能交付。读好后由 provide 去掉这个标记。同样只由程序调用。
  async suspend(args) {
    const contract = await load(args.project_dir)
    contract.provided = { ...contract.provided, pending: true }
    return contract
  },

  async status(args) {
    return load(args.project_dir)
  },
}

/**
 * 执行一个契约操作并落盘。读、改、写回的过程占着锁，几个会话同时写也不会互相盖掉；只读的 status 不等锁。
 * @returns {{summary: ReturnType<typeof summarize>, file: string, note?: string}}
 */
export async function runLedger(action, args = {}, { waitMs } = {}) {
  const handler = Object.hasOwn(handlers, action) ? handlers[action] : undefined
  if (handler === undefined) fail('BAD_ACTION', `action 只能是 ${ACTIONS.join(' / ')}`)
  const p = paths(args.project_dir)
  if (action === 'status') return { summary: summarize(await handler(args)), file: p.json }
  // 锁放在 wish/ 里：新建契约时先建目录，别的操作没有契约就直接报，不建目录。
  if (action === 'init') await mkdir(p.dir, { recursive: true })
  else await load(args.project_dir)
  const busy = () => new LedgerError('BUSY', `契约正被另一个会话写着，等了一会还没写完，这次没有改。稍后再试；确认没有别的会话在用还是这样，删掉 ${p.lock}`)
  const { contract, rendered } = await withLock(p.lock, async (held) => {
    const next = await handler(args)
    await sweepTemp(p.dir, /^contract\.(?:(?:json|md|lock|lock\.clear)\.[0-9a-f]{8}\.tmp|lock\.clear)$/u)
    return { contract: next, rendered: await save(args.project_dir, next, held) }
  }, { ...(waitMs !== undefined ? { waitMs } : {}), busy })
  return {
    summary: summarize(contract),
    file: p.json,
    ...(rendered ? {} : { note: '契约已经写好；contract.md 正被别的程序开着，没能更新，下次写契约时会重新生成' }),
  }
}
