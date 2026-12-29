// DSH 宿主封装：把仓库里的 Skill 注册进 DSH 的技能目录，并把需求契约暴露成 Agent 工具。
// 业务逻辑都在 ../src，这里只做接线。
import { readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fetchDatasheet } from '../src/datasheet.js'
import { doctor } from '../src/doctor.js'
import { UNIT_NAMES, importDxf } from '../src/dxf.js'
import { EdaError, editorLibrary, queryLibrary } from '../src/eda.js'
import { NET_KINDS } from '../src/circuit-schema.js'
import { importKicad } from '../src/kicad-import.js'
import { exportBoard } from '../src/export.js'
import { openLayout } from '../src/layout-read.js'
import { ACTIONS, GATES, GATE_STATUS, KINDS, LedgerError, SOURCES } from '../src/ledger.js'
import { ROLES, ROLE_HELP } from '../src/roles.js'
import { agentLedger, answerWish, asCaller, checkWish, runWish } from '../src/run.js'
import { recheckBoard } from '../src/recheck.js'
import { statsWish } from '../src/stats.js'
import { versionStatus } from '../src/version.js'

export const name = 'wishproof'
export const inject = ['skills']

const PROVIDER = 'wishproof'
const HOST = 'DSH' // 记进每条运行日志，比较不同宿主时按它分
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
    id: { type: 'string', required: true, description: '类别首字母加序号，如 F1、E12、M3；manufacturing 用 MF，如 MF1' },
    kind: { type: 'string', required: true, enum: KINDS },
    source: { type: 'string', required: true, enum: SOURCES, description: 'user 用户说的 | derived 推导（text 里写依据）| assumed 待用户确认的假设' },
    text: { type: 'string', required: true },
    value: { type: 'string', description: '可核对的取值，如 3.0~4.2V、40x30mm' },
    role: { type: 'string', enum: ROLES, description: ROLE_HELP },
  },
}
// 契约操作里另有 scope；拆约束（wish_run 的 items）时还没有板子，不给这个字段。
const contractItemSchema = {
  ...itemSchema,
  properties: {
    ...itemSchema.properties,
    scope: { type: 'string', enum: ['drc'], description: 'upsert / revise：只给 PCB 走线定宽度用的电流写 drc，画板时补这一条不用重做前面的闸门。只用于写着电流的 electrical 约束，写了就要在 currents 里引用；整板的要求（输入能供多少、负载要多少）不能写' },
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
      description: 'init 新建 | upsert 同版内补充约束（受影响的闸门已经通过时会被拒绝，改用 revise）| lock 锁定已确认的约束 | revise 用户变更需求（版本加一，闸门失效）| gate 登记闸门结果 | status 只读',
    },
    project_dir: { type: 'string', required: true, description: '硬件工程目录的绝对路径' },
    wish: { type: 'string', description: 'init：用户许愿的原话' },
    items: { type: 'array', items: contractItemSchema, description: 'init / upsert / revise：新增或修改的约束' },
    ids: { type: 'array', items: { type: 'string' }, description: 'lock：要锁定的约束编号' },
    remove: { type: 'array', items: { type: 'string' }, description: 'revise：要删除的约束编号' },
    reason: { type: 'string', description: 'revise：用户提出变更的原话' },
    affects: { type: 'array', items: { type: 'string', enum: GATES }, description: 'revise：受影响的闸门。只有确定其余闸门不受影响时才给，省略则全部失效。写了 drc，读回的 geometry 自动一起失效。改动的约束按类别有最小范围，写窄了会被拒绝（NARROW_AFFECTS），照它给的补全再交' },
    keep_approved_by: { type: 'string', description: 'revise：用户明确说某些闸门不用重做、要比最小范围还窄时才填，写用户的原话' },
    unlock_approved_by: { type: 'string', description: '修改或删除锁定的约束、删除没确认的假设时必填：用户同意的原话' },
    gate: { type: 'string', enum: GATES, description: 'gate：闸门名' },
    status: { type: 'string', enum: GATE_STATUS, description: 'gate：结果。fail 把这一步退回重做（看截图不满意、要换芯片时用），evidence 写原因；waived 是用户决定豁免，note 写用户同意的原话；pass 只能由 wish_run 核对后登记，在这里会被拒绝' },
    approved_by: { type: 'string', description: 'gate：闸门没有执行器、要手工登记 pass 时必填，写用户同意的原话。现在十个闸门都有执行器，登记 pass 会被拒绝' },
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
      return JSON.stringify(await agentLedger(action, rest))
    } catch (error) {
      // 规则拒绝（锁定、缺证据等）是模型需要读到的正常结果，其余错误照常抛出。
      if (error instanceof LedgerError) return JSON.stringify({ rejected: error.code, reason: error.message })
      throw error
    }
  },
}

/** 调用工具的 DSH 会话；子代理的会话另记它的父会话。宿主没给时为 undefined。 */
export function callerOf(exec) {
  const header = exec?.agent?.session?.header
  if (typeof header?.id !== 'string' || header.id === '') return undefined
  return { session: header.id, ...(typeof header.parentSession === 'string' ? { parent_session: header.parentSession } : {}) }
}

// 宿主不重启就不重新加载插件，而技能说明每次都重新读盘：代码更新后，说明是新的、闸门是旧的。
// 这时在 wish_run 的返回里直接说出来，不指望模型自己想起来查版本。
function withVersion(result, version) {
  const { stale, code, disk_code, stale_note } = version()
  return stale === true ? { ...result, stale_code: { code, disk_code, note: stale_note } } : result
}

/** `wish_run` 的定义：驱动主流程。流程顺序由程序决定；需要模型产出的数据由 Agent 用会话模型生成后交回。version 在测试时换成假的。 */
export const createRunTool = ({ version = versionStatus } = {}) => ({
  name: 'wish_run',
  description: '驱动许愿式硬件工程的主流程，从契约的当前状态往前推并返回 state：needs_items 要你按 instructions 和 schema 把 wish 拆成约束后交回；needs_input 要把 questions 交给用户回答；needs_data 某个闸门要你按 instructions 和 schema 产出数据后用 data 交回，返回里有 files 时大块数据在 files.path 这个文件里，先读它；返回里有 guide 时是这一步的说明文件，动手前先读；blocked 编辑器没连上等外部条件不满足；failed 闸门没过；done 板子画好、查过了，handover 是交给用户的东西：制造文件默认由用户在编辑器里导出，要程序做的用 wish_board。返回里有 stale_code 时正在跑的是旧代码，停下来照它的 note 告诉用户。流程顺序由程序决定，不要自己跳步。',
  parameters: {
    action: { type: 'string', required: true, enum: ['run', 'check', 'answer'], description: 'run 推进流程 | check 只预检：把一个闸门的数据在本地核对一遍，返回问题清单，不画图、不画板、不登记（budget、erc、module、integration、drc 支持）| answer 提交用户对 questions 的回答' },
    project_dir: { type: 'string', required: true, description: '硬件工程目录的绝对路径' },
    wish: { type: 'string', description: 'run：新工程时用户许愿的原话；交回 items 时也要带上' },
    items: { type: 'array', items: itemSchema, description: 'run：state 为 needs_items 时，按返回的 instructions 拆出的全部约束' },
    data: { type: 'object', additionalProperties: true, description: 'run / check：state 为 needs_data 时交回的数据，键是返回里的 gate，如 {"selection":{"parts":[...]}}' },
    data_file: { type: 'string', description: 'run / check：代替 data，工程目录里一个 JSON 文件的相对路径，内容和 data 一样（{"<闸门>":{...}}）。坐标多的原理图、PCB 计划用脚本生成后写成文件，先 check 再 run' },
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
    approved_by: { type: 'string', description: 'answer 必填：用户回答这些问题的原话，记进契约。用户还没回答就不要提交' },
  },
  output: {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: value }],
  },
  async execute(args, exec) {
    try {
      return await asCaller({ host: HOST, ...callerOf(exec) }, async () => {
        if (args.action === 'answer') return JSON.stringify(withVersion(await answerWish(args), version))
        const { project_dir, wish, items, data, data_file } = args
        if (args.action === 'check') return JSON.stringify(withVersion(await checkWish({ project_dir, data, data_file }), version))
        return JSON.stringify(withVersion(await runWish({ project_dir, wish, items, data, data_file }), version))
      })
    } catch (error) {
      if (error instanceof LedgerError) return JSON.stringify({ rejected: error.code, reason: error.message })
      throw error
    }
  },
})

export const runTool = createRunTool()

const textOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

// 参数不对、库里没有、编辑器没连上，都是模型需要读到的正常结果，其余错误照常抛出。
async function asResult(work) {
  try {
    return JSON.stringify(await work())
  } catch (error) {
    if (error instanceof LedgerError || error instanceof EdaError) return JSON.stringify({ rejected: error.code, reason: error.message })
    throw error
  }
}

const sessionParameter = { type: 'string', description: '编辑器会话 ID。省略时用第一个打开的窗口' }

/** `wish_lib` 的定义：查嘉立创系统器件库。library 在测试时换成假的。 */
export function createLibTool({ library = editorLibrary } = {}) {
  return {
    name: 'wish_lib',
    description: '查嘉立创EDA专业版的系统器件库，选型时找器件、核对 C 编号用。需要本机已打开嘉立创EDA专业版。返回每个器件的 C 编号、型号、厂家、封装、手册地址和 flags（discontinued 停产、community 社区器件、exact 型号与关键字完全相同）；库存和价格查不到。搜索结果为空时 note 说明原因：一个都没搜到，还是搜到的都是社区器件被隐藏。',
    parameters: {
      action: { type: 'string', required: true, enum: ['search', 'get'], description: 'search 按关键字搜，停产的排最后 | get 按 C 编号核对，库里没有的列在 missing' },
      key: { type: 'string', description: 'search：型号或系列料号，如 NE555、TP4056' },
      size: { type: 'number', description: 'search：每页条数，默认 20' },
      page: { type: 'number', description: 'search：页码，默认 1' },
      community: { type: 'boolean', description: 'search：是否包含社区器件，默认不包含（选型不接受社区器件）' },
      lcsc: { type: 'array', items: { type: 'string' }, description: 'get：C 编号，如 ["C7593","C25744"]' },
      session: sessionParameter,
    },
    output: textOutput,
    execute({ session, ...query }) {
      return asResult(() => queryLibrary(library({ session }), query))
    },
  }
}

/** `wish_datasheet` 的定义：下载器件手册到工程目录。library、fetchImpl 在测试时换成假的。 */
export function createDatasheetTool({ library = editorLibrary, fetchImpl } = {}) {
  return {
    name: 'wish_datasheet',
    description: '把一个器件的数据手册（PDF）下载到 <project_dir>/<out>/<型号>.pdf，返回文件的相对路径、来源地址、大小和 SHA-256。会访问外网并在工程目录里写文件，调用前先征得用户同意。型号由器件库按 C 编号查出，需要本机已打开嘉立创EDA专业版。同名文件已存在且内容不同时拒绝覆盖。',
    parameters: {
      project_dir: { type: 'string', required: true, description: '硬件工程目录的绝对路径' },
      lcsc: { type: 'string', required: true, description: '立创 C 编号，如 C7593' },
      mpn: { type: 'string', description: '核实过的型号。给了就与器件库核对，不一致则拒绝' },
      out: { type: 'string', description: '工程目录里的子目录，默认 datasheets' },
      session: sessionParameter,
    },
    output: textOutput,
    execute({ project_dir, lcsc, mpn, out, session }) {
      return asResult(() => {
        if (typeof project_dir !== 'string' || !isAbsolute(project_dir)) throw new LedgerError('BAD_ARGS', 'project_dir 要是绝对路径')
        return fetchDatasheet({ projectDir: project_dir, lcsc, mpn, out: out || 'datasheets', library: library({ session }), ...(fetchImpl ? { fetchImpl } : {}) })
      })
    },
  }
}

/** `wish_kicad` 的定义：把 KiCad 工程导入嘉立创EDA 并分析。run 在测试时换成假的。 */
export function createKicadTool({ run = importKicad } = {}) {
  return {
    name: 'wish_kicad',
    description: '把一个 KiCad 工程（本机目录，或 GitHub 仓库的某个提交）导入嘉立创EDA专业版并分析：在当前账号里新建一个工程，读回来和 KiCad 的 PCB 逐引脚核对，在 output_dir 里写 report.md（先读它）、netlist.json（位号、型号、逐引脚连接）、project.epro2、schematic.png 和原文件。需要本机已打开并登录嘉立创EDA专业版；repo 会访问外网。返回里 ok 为 false 时 problems 列出哪里和原工程不一致，要告诉用户，不要当成导入成功；verified 为 false 是没有 PCB 可对照。同一份文件重复调用不会再建工程。用的是同一个编辑器窗口，不要同时调用几次，也不要和 wish_run 同时用。',
    parameters: {
      output_dir: { type: 'string', required: true, description: '放结果的目录，绝对路径，每个 KiCad 工程用一个单独的目录' },
      src: { type: 'string', description: '本机的 KiCad 工程目录，或其中的 .kicad_pro 文件，绝对路径。和 repo 二选一' },
      repo: { type: 'string', description: 'GitHub 仓库地址，如 https://github.com/esp-rs/esp-rust-board。和 src 二选一' },
      commit: { type: 'string', description: 'repo：提交号、标签或分支。省略时取默认分支的最新提交，用了哪一个记在结果里' },
      path: { type: 'string', description: 'repo：只在仓库的这个子目录里找工程' },
      project: { type: 'string', description: '里面有几个工程时指定一个。不知道有哪些就先不填，报错里会列出来' },
      fresh: { type: 'boolean', description: '不用上次导入的工程，重新导入（会再建一个工程）。默认不用给' },
    },
    output: textOutput,
    execute({ output_dir: dir, src, repo, commit, path, project, fresh }) {
      return asResult(() => {
        for (const [name, value] of [['output_dir', dir], ...(src === undefined ? [] : [['src', src]])]) {
          if (typeof value !== 'string' || !isAbsolute(value)) throw new LedgerError('BAD_ARGS', `${name} 要是绝对路径`)
        }
        return run({ dir, src, repo, commit, path, project, fresh: fresh === true })
      })
    },
  }
}

/** `wish_layout` 的定义：用户给现成的原理图，只做布局布线。run 在测试时换成假的。 */
export function createLayoutTool({ run = openLayout } = {}) {
  return {
    name: 'wish_layout',
    description: '用户已经有嘉立创EDA专业版的原理图、只要布局布线时用，代替 wish_run 的开头：把整个工程复制一份（在用户账号里新建一个 wishproof- 开头的工程，原工程只读），选定一块板子，读原理图。返回 state：needs_board 有几块板子，列给用户选；must_fix 原理图要用户先在副本里改；needs_confirm 把 confirm 和 ask 一起列给用户，一次问完，用户同意后带 confirm 再调；ready 读好了、副本的 PCB 也清空了，接着用 wish_run；开工以后用户在副本里改过原理图，不带别的参数再调一次：updated 列出改了什么，只重做受影响的部分。复制之后不再看原工程。返回里的 guide 是说明文件，动手前先读。需要本机已打开并登录嘉立创EDA专业版；用的是同一个编辑器窗口，不要和 wish_run、wish_kicad 同时用。一次约一分钟。',
    parameters: {
      project_dir: { type: 'string', required: true, description: '硬件工程目录的绝对路径，用一个新目录' },
      project: { type: 'string', description: '原工程的链接（带 id= 的）或 32 位 UUID，第一次必填。不收工程名' },
      board: { type: 'string', description: '板子的名字。needs_board 时用户选的那块' },
      confirm: { type: 'string', description: 'needs_confirm 时用户同意的原话。没列给用户看过的不要写' },
      kinds: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { net: { type: 'string', required: true, description: '网络名，一字不差' }, kind: { type: 'string', required: true, enum: NET_KINDS } } }, description: '用户说哪些网络认错了，和 confirm 一起给，如 [{"net":"5V_USB","kind":"power"}]' },
      fresh: { type: 'boolean', description: '还没开始画板时，要从原工程重新复制就写 true' },
    },
    output: textOutput,
    execute({ project_dir: dir, project, board, confirm, kinds, fresh }) {
      return asResult(() => {
        if (typeof dir !== 'string' || !isAbsolute(dir)) throw new LedgerError('BAD_ARGS', 'project_dir 要是绝对路径')
        return run({ dir, project, board, confirm, kinds: kinds === undefined || kinds.length === 0 ? undefined : Object.fromEntries(kinds.map(item => [item.net, item.kind])), fresh: fresh === true })
      })
    },
  }
}

/** `wish_board` 的定义：板子做完以后的两件事，手工改过再查、导出制造文件。测试时换成假的。 */
export function createBoardTool({ recheck = recheckBoard, make = exportBoard } = {}) {
  return {
    name: 'wish_board',
    description: '板子做完（wish_run 返回 done）以后用。recheck：用户手工改过板子，说“查一下”时用，只读：errors 是错误，要明确告诉用户；suggestions 是建议；没有错误的记成新的基准，以后从它接着改。export：用户要程序导出制造文件时才用，先查板子再导出 Gerber、BOM、贴片坐标；板子有错误时停在 board_errors，用户说照样导出才带 words 再调。默认由用户自己在编辑器里导出，不要主动调 export。用户的窗口开着这块板时就在那个窗口里做，不用他关掉。',
    parameters: {
      action: { type: 'string', required: true, enum: ['recheck', 'overwrite', 'export'], description: 'recheck 再查一遍 | overwrite 用户不要手工改动、同意重画盖掉，记下来再用 wish_run | export 导出制造文件' },
      project_dir: { type: 'string', required: true, description: '硬件工程目录的绝对路径' },
      words: { type: 'string', description: 'overwrite 必填：用户同意盖掉的原话。export：板子有错误，用户仍说照样导出的原话' },
    },
    output: textOutput,
    execute({ action, project_dir: dir, words }) {
      return asResult(() => {
        if (typeof dir !== 'string' || !isAbsolute(dir)) throw new LedgerError('BAD_ARGS', 'project_dir 要是绝对路径')
        if (action === 'export') return make({ dir, anyway: words })
        if (action === 'overwrite') return recheck({ dir, overwrite: words ?? '' })
        return recheck({ dir })
      })
    },
  }
}

/** `wish_dxf` 的定义：读结构图，把板框、开槽、安装孔转成契约的约束。 */
export const dxfTool = {
  name: 'wish_dxf',
  description: '读结构工程师给的 DXF 图，把板框、板内开槽和安装孔转成契约的约束（items），不用照着图手抄坐标。只读图，不改契约，不用编辑器；在 <project_dir>/wish/ 里写预览图 dxf-preview.svg 和记录 dxf-import.json。返回 state：converted 转好了，把尺寸、孔、槽和预览图给用户核对，确认后再交进契约；choose 图里有几个可能的板框（图框、几个视图），把 candidates 和预览图给用户选，带 pick 再调；choose_features 板框里的圆和图形不一定要开孔开槽，问清用户后带 pick 和 features 再调。不要替用户选。',
  parameters: {
    project_dir: { type: 'string', required: true, description: '硬件工程目录的绝对路径' },
    file: { type: 'string', required: true, description: 'DXF 文件的绝对路径（文本格式）' },
    unit: { type: 'string', enum: Object.keys(UNIT_NAMES), description: '图的长度单位。文件里写了就不用给；没写时会报 NEED_UNIT，要问用户' },
    layer: { type: 'string', description: '只看这个图层。板框单独画在一层上时用' },
    pick: { type: 'number', description: 'choose 时用户选定的编号' },
    features: { type: 'array', items: { type: 'number' }, description: 'choose_features 时用户选定的编号，如 [1, 3]；一个都不要写空数组' },
    scale: { type: 'number', description: '图纸按比例画时换回实际尺寸要乘的数：图上按 2:1 放大画的写 0.5。默认 1' },
    hole_max: { type: 'number', description: '直径不超过这个数（毫米）的圆当成安装孔，更大的当成开槽。默认 6.3' },
  },
  output: textOutput,
  execute(args) {
    return asResult(() => {
      for (const name of ['project_dir', 'file']) if (typeof args[name] !== 'string' || !isAbsolute(args[name])) throw new LedgerError('BAD_ARGS', `${name} 要是绝对路径`)
      return importDxf(args)
    })
  },
}

const STATS_TOP = 10 // 每个闸门默认只列条数最多的几条规则，免得返回太长被宿主截断

/** `wish_info` 的定义：只读，查运行环境和运行记录。probe、version 在测试时换成假的。 */
export function createInfoTool({ probe, version } = {}) {
  return {
    name: 'wish_info',
    description: '只读查询，不改工程、不推进流程。doctor：编辑器连没连上，正在跑的 wishproof 是哪一版代码（code），stale 为 true 时是旧代码，照 stale_note 告诉用户。stats：统计一个或几个工程的运行记录，每个闸门预检和退回了几次、退回的问题按规则各多少条、花了多久，用户问哪一步最费劲、老是被什么退回时用。',
    parameters: {
      action: { type: 'string', required: true, enum: ['doctor', 'stats'], description: 'doctor 查编辑器连接和代码版本 | stats 统计运行记录' },
      project_dirs: { type: 'array', items: { type: 'string' }, description: 'stats：硬件工程目录的绝对路径，给几个时另出合计' },
      top: { type: 'number', description: `stats：每个闸门列条数最多的前几条规则，默认 ${STATS_TOP}` },
    },
    output: textOutput,
    execute({ action, project_dirs: dirs, top = STATS_TOP }) {
      return asResult(() => {
        if (action === 'doctor') return doctor({ ...(probe ? { probe } : {}), ...(version ? { version } : {}) })
        if (action !== 'stats') throw new LedgerError('BAD_ARGS', 'action 只能是 doctor 或 stats')
        if (!Array.isArray(dirs) || dirs.length === 0 || !dirs.every(dir => typeof dir === 'string' && isAbsolute(dir))) throw new LedgerError('BAD_ARGS', 'stats 需要 project_dirs：工程目录的绝对路径，至少一个')
        if (!Number.isInteger(top) || top <= 0) throw new LedgerError('BAD_ARGS', 'top 要写正整数')
        return statsWish({ dirs, top })
      })
    },
  }
}

export const libTool = createLibTool()
export const datasheetTool = createDatasheetTool()
export const infoTool = createInfoTool()
export const kicadTool = createKicadTool()
export const layoutTool = createLayoutTool()
export const boardTool = createBoardTool()

/** 插件注册的全部工具。 */
export const TOOLS = [runTool, contractTool, libTool, datasheetTool, infoTool, layoutTool, boardTool, kicadTool, dxfTool]

// 找宿主的 defineTool。先按包名解析（DSH 会把自带的包提供给已安装的插件）；
// 不行再从 DSH 安装目录解析：环境变量 DSH_INSTALL_DIR，或桌面版安装包里的固定位置。
async function loadDefineTool() {
  const errors = []
  try {
    return (await import('@deepseek-ai/dsh-tools')).defineTool
  } catch (error) {
    errors.push(`按包名：${error.message}`)
  }
  const anchors = []
  if (process.env.DSH_INSTALL_DIR) anchors.push(process.env.DSH_INSTALL_DIR)
  if (process.resourcesPath) anchors.push(join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  for (const anchor of anchors) {
    try {
      const resolved = createRequire(join(anchor, 'package.json')).resolve('@deepseek-ai/dsh-tools')
      return (await import(pathToFileURL(resolved).href)).defineTool
    } catch (error) {
      errors.push(`从 ${anchor}：${error.message}`)
    }
  }
  throw new Error(errors.join('；'))
}

const oneLine = text => String(text).replace(/\s+/gu, ' ').slice(0, 300)

export function apply(ctx, config = {}) {
  const root = config.skillRoot ?? DEFAULT_SKILL_ROOT
  ctx.skills.registerProvider(() => createSkillProvider(root, message => ctx.logger?.warn(message)))

  ctx.inject(['systemPrompt'], (inner) => {
    inner.systemPrompt.section({
      name: 'wishproof:routing',
      order: 5000,
      interpolate: false,
      text: '用户用一句话描述想要的电路板或硬件产品，或者已经有嘉立创EDA 的原理图、只要布局布线，或对已有的许愿工程变更需求时，先加载 `wishproof` 技能，再按技能说明推进流程。',
    })
  })

  // 桌面版不把插件的警告写进日志文件，所以工具没注册上时，把原因也写进系统提示：
  // Agent 知道该改用命令行，用户问一句就能看到原因。
  function reportMissing(failures) {
    const text = `wishproof 插件有工具没注册上：${failures.map(f => `${f.name}（${oneLine(f.reason)}）`).join('；')}。这些工具不可用，按 wishproof 技能说明改用命令行。`
    ctx.logger?.warn(text)
    ctx.inject(['systemPrompt'], (inner) => {
      inner.systemPrompt.section({ name: 'wishproof:tools-missing', order: 5001, interpolate: false, text })
    })
  }

  ctx.inject(['tools'], async (inner) => {
    let defineTool
    try {
      defineTool = await loadDefineTool()
    } catch (error) {
      reportMissing([{ name: TOOLS.map(tool => tool.name).join('、'), reason: `找不到宿主的 defineTool：${error.message}` }])
      return
    }
    // 逐个注册：一个工具的定义被宿主拒绝时，不连累其余几个。
    const failures = []
    for (const tool of TOOLS) {
      try {
        inner.tools.register(defineTool(tool))
      } catch (error) {
        failures.push({ name: tool.name, reason: error.message })
      }
    }
    if (failures.length > 0) reportMissing(failures)
  })
}
