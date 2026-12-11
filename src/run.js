// 程序驱动的主流程：走到哪一步、能不能往下走由这里决定。
// 这里不调用模型：需要模型产出数据的节点（如把许愿拆成约束），run 返回说明和 JSON Schema，
// 由宿主里的 Agent 用自己的会话模型产出，再交回 run；交回的数据先过契约内核的校验。
// 每次调用 runWish 都从契约的当前状态出发往前推，遇到需要外部输入、没实现的步骤
// 或没过的闸门就停下来，返回一个结果对象；处理后再调用一次即可续跑。
import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { editorLibrary } from './eda.js'
import { editorPcb } from './eda-pcb.js'
import { editorSchematic } from './eda-schematic.js'
import { createDrcRunner, createGeometryRunner } from './gates/pcb.js'
import { createErcRunner, createNetlistRunner } from './gates/schematic.js'
import { createSelectionRunner } from './gates/selection.js'
import { GATES, KINDS, LedgerError, SOURCES, readContract, runLedger } from './ledger.js'

export const INTAKE_INSTRUCTIONS = `以资深硬件工程师的身份，把用户对一块电路板的一句话描述拆成需求约束。
- 每条约束一个编号：类别首字母大写加序号（function→F、electrical→E、interface→I、mechanical→M、cost→C、manufacturing→MF），如 F1、E2、MF1。
- source：用户原话里明确说了的写 user；由别的约束或常识推出的写 derived，并在 text 里写明依据；用户没说、但设计必需而你替用户定的写 assumed。
- 用户没说的必需参数一律写成 assumed，不要替用户拍板：供电电压范围、板子尺寸、层数、接口类型与数量、数量与成本目标、板厂与工艺。
- 层数必须有一条（manufacturing 类），value 写“2”或“4”。
- value 写可核对的取值（如 3.0~4.2V、40x30mm）；没有取值时省略。
- 不编造电流、阻抗、安规距离等关键数值；拿不准就写成 assumed 让用户确认。`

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
  },
}

export const INTAKE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: { items: { type: 'array', items: ITEM_SCHEMA } },
}

/**
 * 每个闸门的自动执行器：async ({ projectDir, contract, data }) => 下面三种结果之一：
 * - { status, evidence, note? }：闸门结果，登记进契约；
 * - { needs: { instructions, schema, hint, rejected?, previous? } }：要 Agent 产出数据，用 run 的 data.<闸门> 交回；
 * - { blocked: 原因 }：外部条件不满足（如编辑器没连上），不登记。
 * data 是 Agent 交回的这个闸门的数据，没交时为 undefined。
 * 还没实现的闸门不在这里，run 走到它时停下并报告 blocked。
 */
export function defaultRunners({ session } = {}) {
  const schematic = editorSchematic({ session })
  const pcb = editorPcb({ session })
  return {
    selection: createSelectionRunner({ library: editorLibrary({ session }) }),
    erc: createErcRunner({ editor: schematic }),
    netlist: createNetlistRunner({ editor: schematic }),
    drc: createDrcRunner({ editor: pcb }),
    geometry: createGeometryRunner({ editor: pcb }),
  }
}

async function log(projectDir, entry) {
  const dir = join(projectDir, 'wish')
  await mkdir(dir, { recursive: true })
  await appendFile(join(dir, 'run-log.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, 'utf8')
}

function normalizeItems(items) {
  return items.map(({ value, ...rest }) => (value === undefined || value === '' ? rest : { ...rest, value }))
}

function needsItems(wish, rejected) {
  return {
    state: 'needs_items',
    wish,
    ...(rejected !== undefined ? { rejected } : {}),
    instructions: INTAKE_INSTRUCTIONS,
    schema: INTAKE_SCHEMA,
    hint: rejected !== undefined
      ? '上次提交的约束被拒绝，按 rejected 改正后，带上同样的 wish 重新提交全部 items'
      : '按 instructions 把 wish 拆成约束，带上同样的 wish 用 run 提交 items',
  }
}

// 许愿 → 契约。调用方交回的约束先过契约内核的校验；不合法就把错误退回，由调用方改正后重交。
async function intake(projectDir, wish, items) {
  if (items === undefined) {
    await log(projectDir, { stage: 'intake', requested: true })
    return needsItems(wish)
  }
  try {
    if (!Array.isArray(items) || items.length === 0) throw new LedgerError('BAD_ITEM', '没有给出任何约束')
    const normalized = normalizeItems(items)
    await runLedger('init', { project_dir: projectDir, wish, items: normalized })
    await log(projectDir, { stage: 'intake', ok: true, items: normalized.length })
    return undefined
  } catch (error) {
    if (!(error instanceof LedgerError) || error.code === 'EXISTS') throw error
    await log(projectDir, { stage: 'intake', ok: false, error: error.message })
    return needsItems(wish, { code: error.code, reason: error.message })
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
export async function runWish({ project_dir: projectDir, wish, items, data, runners = defaultRunners() }) {
  if (data !== undefined) {
    if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new LedgerError('BAD_ARGS', 'data 要写成 {"<闸门>": {...}}')
    for (const gate of Object.keys(data)) if (!GATES.includes(gate)) throw new LedgerError('BAD_ARGS', `data 里不认识的闸门 ${gate}`)
  }
  let contract = await readContract(projectDir).catch((error) => {
    if (error instanceof LedgerError && error.code === 'NO_CONTRACT') return undefined
    throw error
  })

  if (contract === undefined) {
    if (typeof wish !== 'string' || wish.trim() === '') throw new LedgerError('BAD_ARGS', '新工程需要 wish（用户的原话）')
    const pending = await intake(projectDir, wish.trim(), items)
    if (pending !== undefined) return pending
    contract = await readContract(projectDir)
  } else if (wish !== undefined && wish.trim() !== '' && wish.trim() !== contract.wish) {
    throw new LedgerError('EXISTS', '这个目录已经有契约了。需求变更走改版，不要重新许愿')
  } else if (items !== undefined) {
    throw new LedgerError('EXISTS', '这个目录已经有契约了。补充约束用契约的 upsert，需求变更用 revise')
  }

  // 假设没确认完，后面的步骤一律不做。
  const questions = questionsFor(contract)
  if (questions.length > 0) {
    return {
      state: 'needs_input',
      revision: contract.revision,
      questions,
      hint: '逐条请用户确认或给出取值，然后用 answer 提交；全部确认后再运行 run',
    }
  }

  // 假设全部确认后，用户给出的约束都锁定：之后要改必须带用户同意的原话。
  const unlocked = Object.values(contract.items).filter(item => item.source === 'user' && !item.locked).map(item => item.id)
  if (unlocked.length > 0) {
    await runLedger('lock', { project_dir: projectDir, ids: unlocked })
    await log(projectDir, { stage: 'lock', locked: unlocked })
  }

  let pending = data
  for (;;) {
    const { summary } = await runLedger('status', { project_dir: projectDir })
    if (summary.deliverable) return { state: 'done', revision: summary.revision, gates: summary.gates }
    const gate = summary.nextGate
    // 数据只交给下一个要过的闸门，防止交错地方。
    const extra = Object.keys(pending ?? {}).filter(name => name !== gate)
    if (extra.length > 0) throw new LedgerError('BAD_ARGS', `现在要过的闸门是 ${gate}，不收 ${extra.join('、')} 的数据`)
    const runner = runners[gate]
    if (runner === undefined) {
      return { state: 'blocked', revision: summary.revision, gate, reason: `闸门 ${gate} 还没有自动化实现`, gates: summary.gates }
    }
    const result = await runner({ projectDir, contract: await readContract(projectDir), data: pending?.[gate] })
    pending = undefined
    if (result.needs !== undefined) {
      const rejected = result.needs.rejected
      await log(projectDir, { stage: gate, ...(rejected !== undefined ? { ok: false, rejected } : { requested: true }) })
      return { state: 'needs_data', revision: summary.revision, gate, ...result.needs }
    }
    if (result.blocked !== undefined) {
      await log(projectDir, { stage: gate, blocked: result.blocked })
      return { state: 'blocked', revision: summary.revision, gate, reason: result.blocked, gates: summary.gates }
    }
    await log(projectDir, { stage: gate, status: result.status, evidence: result.evidence })
    await runLedger('gate', { project_dir: projectDir, gate, ...result })
    if (result.status === 'fail') {
      return { state: 'failed', revision: summary.revision, gate, evidence: result.evidence, note: result.note }
    }
  }
}

/**
 * 提交用户对假设的回答：确认（可附新取值）的改成 user 并锁定。
 * @param {{project_dir: string, answers: Array<{id: string, value?: string, text?: string}>}} args
 */
export async function answerWish({ project_dir: projectDir, answers }) {
  if (!Array.isArray(answers) || answers.length === 0) throw new LedgerError('BAD_ARGS', 'answer 需要 answers：[{id, value?, text?}]')
  const contract = await readContract(projectDir)
  const items = answers.map((answer) => {
    const item = contract.items[answer?.id]
    if (item === undefined) throw new LedgerError('NO_ITEM', `没有约束 ${answer?.id}`)
    if (item.source !== 'assumed') throw new LedgerError('BAD_ARGS', `${item.id} 不是待确认的假设`)
    const value = answer.value ?? item.value
    return {
      id: item.id,
      kind: item.kind,
      source: 'user',
      text: answer.text ?? item.text,
      ...(value !== undefined ? { value: String(value) } : {}),
    }
  })
  await runLedger('upsert', { project_dir: projectDir, items })
  const { summary } = await runLedger('lock', { project_dir: projectDir, ids: items.map(item => item.id) })
  await log(projectDir, { stage: 'answer', confirmed: items.map(item => item.id) })
  return {
    confirmed: items.map(item => item.id),
    remaining: summary.unconfirmedAssumptions,
    hint: summary.unconfirmedAssumptions.length === 0 ? '假设已全部确认，运行 run 继续' : '还有假设没确认',
  }
}
