// DSH 宿主封装：把仓库里的 Skill 注册进 DSH 的技能目录，并把需求契约暴露成 Agent 工具。
// 业务逻辑都在 ../src，这里只做接线。
import { readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ACTIONS, GATES, GATE_STATUS, KINDS, LedgerError, SOURCES, runLedger } from '../src/ledger.js'
import { answerWish, runWish } from '../src/run.js'

export const name = 'wishproof'
export const inject = ['skills']

const PROVIDER = 'wishproof'
const BUNDLED_SKILL_RANK = 600 // 与 @deepseek-ai/dsh-skill 的 BUNDLED_SKILL_RANK 一致
const DEFAULT_SKILL_ROOT = fileURLToPath(new URL('../skills/', import.meta.url))

function parseSkill(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw)
  if (match === null) return undefined
  const meta = {}
  for (const line of match[1].split(/\r?\n/u)) {
    const pair = /^([A-Za-z-]+):\s*(.*)$/u.exec(line)
    if (pair !== null) meta[pair[1]] = pair[2].trim()
  }
  if (!meta.name || !meta.description) return undefined
  return { name: meta.name, description: meta.description, content: raw.slice(match[0].length).trim() }
}

/** 构造技能提供方：每次列举都重新读盘，改了 SKILL.md 不用重启。 */
export function createSkillProvider(root, warn = () => {}) {
  async function read(directory) {
    const file = join(root, directory, 'SKILL.md')
    const raw = await readFile(file, 'utf8').catch(() => undefined)
    if (raw === undefined) return undefined
    const skill = parseSkill(raw)
    if (skill === undefined) warn(`wishproof: ${file} 缺少 name 或 description，已跳过`)
    return skill === undefined ? undefined : { ...skill, file, directory: join(root, directory) }
  }
  function summary(skill) {
    return {
      name: skill.name,
      description: skill.description,
      invocation: { modelInvocable: true, userInvocable: true },
      provider: PROVIDER,
      source: 'bundled',
      path: skill.file,
      resourceBase: { kind: 'directory', path: skill.directory.replaceAll('\\', '/') },
    }
  }
  return {
    name: PROVIDER,
    async list() {
      const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
      const skills = await Promise.all(entries.filter(entry => entry.isDirectory()).map(entry => read(entry.name)))
      return skills.filter(skill => skill !== undefined)
        .map(skill => ({ ...summary(skill), rank: BUNDLED_SKILL_RANK, locator: skill.directory }))
    },
    async get(candidate) {
      const skill = await read(candidate.locator.slice(root.length).replace(/^[\\/]+/u, ''))
      if (skill === undefined || skill.name !== candidate.name) return undefined
      return { ...summary(skill), content: skill.content }
    },
  }
}

const itemSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true, description: '类别首字母加序号，如 F1、E12、M3' },
    kind: { type: 'string', required: true, enum: KINDS },
    source: { type: 'string', required: true, enum: SOURCES, description: 'user 用户说的 | derived 推导（text 里写依据）| assumed 待用户确认的假设' },
    text: { type: 'string', required: true },
    value: { type: 'string', description: '可核对的取值，如 3.0~4.2V、40x30mm' },
  },
}

/** `wish_contract` 的定义，传给 DSH 的 defineTool。 */
export const contractTool = {
  name: 'wish_contract',
  description: '读写许愿式硬件工程的需求契约（<project_dir>/wish/contract.json）：带编号的约束、锁定状态、需求版本，以及每个校验闸门是在哪一版上通过的。返回当前版本、未确认的假设、各闸门状态、下一个要过的闸门和能否交付。',
  parameters: {
    action: {
      type: 'string',
      required: true,
      enum: ACTIONS,
      description: 'init 新建 | upsert 同版内补充约束 | lock 锁定已确认的约束 | revise 用户变更需求（版本加一，闸门失效）| gate 登记闸门结果 | status 只读',
    },
    project_dir: { type: 'string', required: true, description: '硬件工程目录的绝对路径' },
    wish: { type: 'string', description: 'init：用户许愿的原话' },
    items: { type: 'array', items: itemSchema, description: 'init / upsert / revise：新增或修改的约束' },
    ids: { type: 'array', items: { type: 'string' }, description: 'lock：要锁定的约束编号' },
    remove: { type: 'array', items: { type: 'string' }, description: 'revise：要删除的约束编号' },
    reason: { type: 'string', description: 'revise：用户提出变更的原话' },
    affects: { type: 'array', items: { type: 'string', enum: GATES }, description: 'revise：受影响的闸门。只有确定其余闸门不受影响时才给，省略则全部失效' },
    unlock_approved_by: { type: 'string', description: '修改或删除锁定约束时必填：用户同意的原话' },
    gate: { type: 'string', enum: GATES, description: 'gate：闸门名' },
    status: { type: 'string', enum: GATE_STATUS, description: 'gate：结果。waived 需要 note 写用户同意豁免的原话' },
    evidence: { type: 'string', description: 'gate：检查结果文件的路径，或一句可核对的结论' },
    note: { type: 'string', description: 'gate：补充说明' },
  },
  output: {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: value }],
  },
  async execute(args) {
    const { action, ...rest } = args
    try {
      return JSON.stringify(await runLedger(action, rest))
    } catch (error) {
      // 规则拒绝（锁定、缺证据等）是模型需要读到的正常结果，其余错误照常抛出。
      if (error instanceof LedgerError) return JSON.stringify({ rejected: error.code, reason: error.message })
      throw error
    }
  },
}

/** `wish_run` 的定义：驱动主流程。流程顺序由程序决定；需要模型产出的数据由 Agent 用会话模型生成后交回。 */
export const runTool = {
  name: 'wish_run',
  description: '驱动许愿式硬件工程的主流程，从契约的当前状态往前推并返回 state：needs_items 要你按 instructions 和 schema 把 wish 拆成约束后交回；needs_input 要把 questions 交给用户回答；needs_data 某个闸门要你按 instructions 和 schema 产出数据后用 data 交回；blocked 闸门还没自动化或编辑器没连上；failed 闸门没过；done 可以交付。流程顺序由程序决定，不要自己跳步。',
  parameters: {
    action: { type: 'string', required: true, enum: ['run', 'answer'], description: 'run 推进流程 | answer 提交用户对 questions 的回答' },
    project_dir: { type: 'string', required: true, description: '硬件工程目录的绝对路径' },
    wish: { type: 'string', description: 'run：新工程时用户许愿的原话；交回 items 时也要带上' },
    items: { type: 'array', items: itemSchema, description: 'run：state 为 needs_items 时，按返回的 instructions 拆出的全部约束' },
    data: { type: 'object', description: 'run：state 为 needs_data 时交回的数据，键是返回里的 gate，如 {"selection":{"parts":[...]}}' },
    answers: {
      type: 'array',
      description: 'answer：用户对每个问题的回答。用户同意建议值时只给 id；给了新取值时带 value',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          value: { type: 'string', description: '用户给出的取值' },
          text: { type: 'string', description: '用户改了约束内容时填写' },
        },
      },
    },
  },
  output: {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: value }],
  },
  async execute(args) {
    try {
      if (args.action === 'answer') return JSON.stringify(await answerWish(args))
      const { project_dir, wish, items, data } = args
      return JSON.stringify(await runWish({ project_dir, wish, items, data }))
    } catch (error) {
      if (error instanceof LedgerError) return JSON.stringify({ rejected: error.code, reason: error.message })
      throw error
    }
  },
}

// 本地目录安装时，插件所在位置没有 node_modules，按包名解析可能失败；
// 这时从 DSH 安装目录解析同一个模块。
async function loadDefineTool() {
  try {
    return (await import('@deepseek-ai/dsh-tools')).defineTool
  } catch (first) {
    const anchor = process.env.DSH_INSTALL_DIR
    if (!anchor) throw first
    const resolved = createRequire(join(anchor, 'package.json')).resolve('@deepseek-ai/dsh-tools')
    return (await import(pathToFileURL(resolved).href)).defineTool
  }
}

export function apply(ctx, config = {}) {
  const root = config.skillRoot ?? DEFAULT_SKILL_ROOT
  ctx.skills.registerProvider(() => createSkillProvider(root, message => ctx.logger?.warn(message)))

  ctx.inject(['systemPrompt'], (inner) => {
    inner.systemPrompt.section({
      name: 'wishproof:routing',
      order: 5000,
      interpolate: false,
      text: '用户用一句话描述想要的电路板或硬件产品，或对已有的许愿工程变更需求时，先加载 `wishproof` 技能，再用 `wish_run` 推进流程。',
    })
  })

  ctx.inject(['tools'], async (inner) => {
    try {
      const defineTool = await loadDefineTool()
      inner.tools.register(defineTool(runTool))
      inner.tools.register(defineTool(contractTool))
    } catch (error) {
      inner.logger?.warn(`wishproof: wish_run / wish_contract 工具未注册（${error.message}）。技能仍可用，改用命令行 wishproof run / contract`)
    }
  })
}
