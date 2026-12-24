// 需求契约：把“许愿”拆成带编号、可锁定、可追溯的约束，并记录每个校验闸门
// 是在哪一版需求上通过的。纯本地文件，不依赖编辑器和模型。
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

export const KINDS = ['function', 'electrical', 'interface', 'mechanical', 'cost', 'manufacturing']
export const SOURCES = ['user', 'derived', 'assumed']
// 出制造文件前必须在当前版本上通过的闸门，顺序即执行顺序。
export const GATES = ['budget', 'core', 'selection', 'erc', 'netlist', 'module', 'integration', 'review', 'drc', 'geometry', 'dfm', 'bom', 'export']
/** 改版时不能单独保留的：左边重做，右边的结论对的就是旧东西。别的闸门要不要重做由 Agent 判断。 */
// 制造文件的几个闸门要对着这一版读回的板查，所以连带 geometry；它只读板子，不改。
const FOLLOWS = { erc: ['netlist'], drc: ['geometry', 'dfm', 'bom', 'export'], dfm: ['geometry', 'export'], bom: ['geometry', 'export'], export: ['geometry'] }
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
  return { dir, json: join(dir, 'contract.json'), md: join(dir, 'contract.md') }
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

async function save(projectDir, contract) {
  const p = paths(projectDir)
  await mkdir(p.dir, { recursive: true })
  const tmp = `${p.json}.tmp`
  await writeFile(tmp, `${JSON.stringify(contract, null, 2)}\n`, 'utf8')
  await rename(tmp, p.json)
  await writeFile(p.md, renderMarkdown(contract), 'utf8')
}

function checkItem(item) {
  if (item === null || typeof item !== 'object') fail('BAD_ITEM', '约束必须是对象')
  if (!ID_PATTERN.test(item.id ?? '')) fail('BAD_ITEM', `约束编号 ${JSON.stringify(item.id)} 不合法，形如 F1、E12、M3`)
  if (!KINDS.includes(item.kind)) fail('BAD_ITEM', `${item.id}: kind 只能是 ${KINDS.join(' / ')}`)
  if (!SOURCES.includes(item.source)) fail('BAD_ITEM', `${item.id}: source 只能是 ${SOURCES.join(' / ')}`)
  if (typeof item.text !== 'string' || item.text.trim() === '') fail('BAD_ITEM', `${item.id}: text 不能为空`)
}

function applyItems(contract, items, { unlockApprovedBy } = {}) {
  const changed = []
  for (const item of items) {
    checkItem(item)
    const old = contract.items[item.id]
    if (old?.locked && unlockApprovedBy === undefined) {
      fail('LOCKED', `${item.id} 已锁定（${old.text}）。只有用户明确同意才能改，同意后带上 unlock_approved_by（用户原话）`)
    }
    contract.items[item.id] = {
      id: item.id,
      kind: item.kind,
      text: item.text.trim(),
      ...(item.value !== undefined ? { value: String(item.value) } : {}),
      source: item.source,
      locked: old?.locked ?? false,
      since: old?.since ?? contract.revision,
      changed: contract.revision,
    }
    changed.push(item.id)
  }
  return changed
}

function removeItems(contract, ids, { unlockApprovedBy } = {}) {
  for (const id of ids) {
    const old = contract.items[id]
    if (old === undefined) fail('NO_ITEM', `没有约束 ${id}`)
    if (old.locked && unlockApprovedBy === undefined) fail('LOCKED', `${id} 已锁定，不能删除`)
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
      `| ${item.id} | ${item.kind} | ${item.text} | ${item.value ?? ''} | ${item.source} | ${item.locked ? '是' : ''} | 第 ${item.changed} 版 |`),
    '',
    '## 闸门',
    '',
    '| 闸门 | 状态 | 证据 |',
    '|---|---|---|',
    ...summary.gates.map(gate => `| ${gate.gate} | ${gate.state}${gate.state === 'provided' ? '（用户提供，没有检查）' : ''}${gate.manual ? '（手工核对，程序没有查）' : ''}${gate.passedAt ? `（第 ${gate.passedAt} 版的结果）` : ''}${gate.redo ? `（${gate.redo === 'layout' ? '原理图重新读过' : `${gate.redo} 重做了`}，要重跑）` : ''} | ${gate.evidence ?? ''} |`),
    '',
    ...(contract.modules?.length > 0 ? ['## 用了模块库里的模块', '', '| 功能块 | 模块 | 版本 | 副本 |', '|---|---|---|---|', ...contract.modules.map(item => `| ${item.block} | ${item.id}${item.private ? '（私有）' : ''} | 第 ${item.version} 版 | ${item.dir} |`), ''] : []),
    '## 版本记录',
    '',
    ...contract.history.map(entry => `- 第 ${entry.revision} 版（${entry.at}）：${entry.reason}`),
    '',
  ]
  return lines.join('\n')
}

const handlers = {
  async init(args) {
    if (typeof args.wish !== 'string' || args.wish.trim() === '') fail('BAD_ARGS', 'init 需要 wish（用户的原话）')
    const p = paths(args.project_dir)
    const existing = await readFile(p.json, 'utf8').catch(() => undefined)
    if (existing !== undefined) fail('EXISTS', `${p.json} 已存在。改需求用 revise，不要重新 init`)
    const contract = {
      schema: 1,
      wish: args.wish.trim(),
      revision: 1,
      items: {},
      gates: {},
      history: [{ revision: 1, at: new Date().toISOString(), reason: '初始许愿' }],
    }
    applyItems(contract, args.items ?? [])
    return contract
  },

  // 同一版本内补充、细化约束（需求本身没变）。需求变了用 revise。
  async upsert(args) {
    const contract = await load(args.project_dir)
    if (!Array.isArray(args.items) || args.items.length === 0) fail('BAD_ARGS', 'upsert 需要 items')
    applyItems(contract, args.items, { unlockApprovedBy: args.unlock_approved_by })
    return contract
  },

  async lock(args) {
    const contract = await load(args.project_dir)
    if (!Array.isArray(args.ids) || args.ids.length === 0) fail('BAD_ARGS', 'lock 需要 ids')
    for (const id of args.ids) {
      const item = contract.items[id]
      if (item === undefined) fail('NO_ITEM', `没有约束 ${id}`)
      if (item.source === 'assumed') fail('ASSUMED', `${id} 还是假设，先向用户确认并把 source 改成 user 再锁定`)
      item.locked = true
    }
    return contract
  },

  // 需求变更：版本加一，受影响的闸门全部失效，必须在新版本上重跑。
  async revise(args) {
    const contract = await load(args.project_dir)
    if (typeof args.reason !== 'string' || args.reason.trim() === '') fail('BAD_ARGS', 'revise 需要 reason（用户提出的变更）')
    const given = args.affects ?? GATES
    for (const gate of given) if (!GATES.includes(gate)) fail('BAD_ARGS', `不认识的闸门 ${gate}`)
    // 只写了 drc 时，读回和制造文件还是旧板子的：照着它做出来的闸门一起失效。
    const affects = GATES.filter(gate => given.includes(gate) || given.some(from => FOLLOWS[from]?.includes(gate)))
    const previous = contract.revision
    contract.revision += 1
    const unlock = { unlockApprovedBy: args.unlock_approved_by }
    removeItems(contract, args.remove ?? [], unlock)
    applyItems(contract, args.items ?? [], unlock)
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
      ...(args.unlock_approved_by !== undefined ? { unlockApprovedBy: args.unlock_approved_by } : {}),
    })
    return contract
  },

  async gate(args) {
    const contract = await load(args.project_dir)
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
 * 执行一个契约操作并落盘。
 * @returns {{summary: ReturnType<typeof summarize>, file: string}}
 */
export async function runLedger(action, args = {}) {
  const handler = handlers[action]
  if (handler === undefined) fail('BAD_ACTION', `action 只能是 ${ACTIONS.join(' / ')}`)
  const contract = await handler(args)
  if (action !== 'status') await save(args.project_dir, contract)
  return { summary: summarize(contract), file: paths(args.project_dir).json }
}
