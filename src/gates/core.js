// 闸门 core：核心器件由用户拍板。分两步：
// 1. candidates：Agent 给每个核心器件列出候选和理由，程序到嘉立创系统器件库里核对每个 C 编号，
//    查库里的符号和封装（引脚共用编号、丝印太细），对着系统预算的电源轨核对每个候选的电压限值，
//    存成 wish/core-candidates.md 给用户看：不合适的候选不让用户看到，免得选了之后画到一半才退回；
// 2. choices：用户选定后，Agent 交回选的是哪个和用户同意的原话。选的必须在候选里。
// 通过后写 wish/core.json，选型闸门据此核对：芯片和模组只能用用户选定的。
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { EdaError } from '../eda.js'
import { checkPackages } from '../package-check.js'
import { readBudget } from './budget.js'
import { RATING_MARGIN } from './module.js'
import { sameMpn } from './selection.js'

const WITHSTAND_PERCENT = Math.round((1 - RATING_MARGIN) * 100)

export const CORE_INSTRUCTIONS = `以资深硬件工程师的身份，给每个核心器件列出候选，交回 candidates。核心器件由用户拍板，你只给候选和理由。
- 核心器件是决定方案的器件：芯片和模组一定算（库里位号前缀是 U 的），接插件、电池座、功率器件这类换了就要改电路或板型的也列进来。外围阻容不算，选型时由你定。
- 每个核心器件一条：block（系统预算里的模块名）、role（在模块里的作用）、options（候选）、recommend（你推荐的那个的 C 编号）。
- options 一般给 2~3 个，每个写 lcsc、mpn、reason。reason 对着契约约束和系统预算写：关键参数（电压范围、电流、封装）满足到什么程度，和别的候选比好在哪、差在哪。参数以原厂手册为准，手册里的写页码。
- limits 写这个候选接到哪条电源轨、手册上的电压限值，程序对着系统预算里那条轨的电压核对，不合适的候选直接退回、不给用户看。每条写 rail（预算里的电源轨名）、kind、max_v、page（手册页码），kind 为 supply 时另写 min_v：
  - supply：这条轨给它供电。min_v、max_v 是手册的推荐工作电压范围，轨的最低、最高电压都要落在里面（不看绝对最大额定值）。手册确实没给最低工作电压的（如线性稳压的输入，够不够由系统预算按压差核对）不写 min_v，不要自己估一个。
  - withstand：它挂在这条轨上、要耐住这条轨的电压（保护管的工作反向电压、开关和接插件的额定电压、MOS 管的 VDS）。max_v 是手册的额定值，轨的最高电压不能超过它的 ${WITHSTAND_PERCENT}%，和模块检查用的是同一条余量规则。
  - 接了几条轨就写几条。确实不接任何电源轨的器件，limits 交空数组并在 no_limit 里写原因。手册里查不到的数不要编：停下来告诉用户缺什么。
- 确实只有一个合适的，就只给一个，并在 only_reason 里写为什么没有别的可选。
- 程序还会读每个候选在库里的符号和封装：符号上几个引脚共用一个编号的、封装丝印线宽不到 0.15 mm 的会被退回，换一个型号。
- 每个候选都要有嘉立创系统器件库里的 C 编号。用 \`wishproof lib search --key <型号>\` 查，用 \`wishproof lib get --lcsc <C编号,...>\` 核对，不要凭记忆写。不选商品名带“停产”的器件，不选 C99 开头的社区器件。
- 器件库读不到库存和价格，不要拿它们当理由；用户在意的话请用户到立创商城看。`

const CHOOSE_INSTRUCTIONS = `候选已经核对过，存在 wish/core-candidates.md 里。现在停下来，把每个核心器件的候选、理由和你的推荐原样讲给用户，由用户逐个选定。
- 用户没有回答之前不要交 choices，也不要替用户选；用户说“都按推荐的来”也算数，原话照写。
- choices 里每个核心器件一条：block、role、lcsc（用户选的那个）、approved_by（用户同意的原话）。
- 用户想要的器件不在候选里：重新交 candidates，把它加进去核对，再请用户确认。`

const LIMIT_KINDS = ['supply', 'withstand']
const LIMIT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['rail', 'kind', 'max_v', 'page'],
  properties: {
    rail: { type: 'string', description: '系统预算里的电源轨名' },
    kind: { type: 'string', enum: LIMIT_KINDS, description: 'supply 这条轨给它供电 | withstand 它要耐住这条轨的电压' },
    min_v: { type: 'number', description: 'supply：手册推荐的最低工作电压（伏）；手册没给的不写' },
    max_v: { type: 'number', description: 'supply：手册推荐的最高工作电压；withstand：手册的额定电压（伏）' },
    page: { type: 'integer', minimum: 1, description: '手册页码' },
  },
}

const OPTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['lcsc', 'mpn', 'reason'],
  properties: {
    lcsc: { type: 'string', pattern: '^C\\d+$' },
    mpn: { type: 'string' },
    reason: { type: 'string' },
    limits: { type: 'array', items: LIMIT_SCHEMA, description: '接到哪条电源轨、手册上的电压限值。系统预算里有电源轨时必须写' },
    no_limit: { type: 'string', description: 'limits 为空时：为什么不接任何电源轨' },
  },
}

const CANDIDATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['block', 'role', 'options', 'recommend'],
  properties: {
    block: { type: 'string', description: '系统预算里的模块名' },
    role: { type: 'string', description: '在模块里的作用，如“充电管理芯片”' },
    options: { type: 'array', minItems: 1, items: OPTION_SCHEMA },
    recommend: { type: 'string', description: '推荐的候选的 C 编号' },
    only_reason: { type: 'string', description: '只有一个候选时：为什么没有别的可选' },
  },
}

export const CANDIDATES_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['candidates'],
  properties: { candidates: { type: 'array', minItems: 1, items: CANDIDATE_SCHEMA } },
}

export const CHOICES_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['choices'],
  properties: {
    choices: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['block', 'role', 'lcsc', 'approved_by'],
        properties: {
          block: { type: 'string' },
          role: { type: 'string' },
          lcsc: { type: 'string', pattern: '^C\\d+$' },
          approved_by: { type: 'string', description: '用户同意的原话' },
        },
      },
    },
  },
}

const CANDIDATES_JSON = 'wish/core-candidates.json'
const CANDIDATES_MD = 'wish/core-candidates.md'
export const CORE_JSON = 'wish/core.json'
const CORE_MD = 'wish/core.md'

const nonEmpty = value => typeof value === 'string' && value.trim() !== ''
const isLcsc = value => /^C\d+$/u.test(value ?? '')
const keyOf = entry => `${String(entry.block).trim()} / ${String(entry.role).trim()}`

function unknownKeys(entry, schema, at, problems) {
  for (const key of Object.keys(entry)) if (!(key in schema.properties)) problems.push(`${at} 有不认识的字段 ${key}`)
}

const finite = value => typeof value === 'number' && Number.isFinite(value)
const EPS = 1e-9

/**
 * 一个候选的电压限值对着系统预算的电源轨核对。rails：轨名 → {min_v, max_v}；没有时（预算里没写电源轨）不查。
 * 返回问题的文字。
 */
export function limitProblems(option, rails, where) {
  const problems = []
  if (rails === undefined) return problems
  const limits = option.limits
  if (limits === undefined || !Array.isArray(limits)) return [`${where} 没写 limits：这个候选接到哪条电源轨（${[...rails.keys()].join('、')}）、手册上的电压限值是多少。不接电源轨的交空数组并写 no_limit`]
  if (limits.length === 0) {
    if (!nonEmpty(option.no_limit)) problems.push(`${where} 的 limits 是空的：写上它接的电源轨和手册的电压限值；确实不接任何电源轨就在 no_limit 里写原因`)
    return problems
  }
  const seen = new Set()
  limits.forEach((limit, index) => {
    const at = `${where}.limits[${index}]`
    if (limit === null || typeof limit !== 'object' || Array.isArray(limit)) { problems.push(`${at} 必须是对象`); return }
    unknownKeys(limit, LIMIT_SCHEMA, at, problems)
    if (!LIMIT_KINDS.includes(limit.kind)) { problems.push(`${at}.kind 只能是 ${LIMIT_KINDS.join(' 或 ')}`); return }
    const rail = nonEmpty(limit.rail) ? rails.get(limit.rail.trim()) : undefined
    if (rail === undefined) { problems.push(`${at}.rail “${limit.rail ?? ''}” 不在系统预算的电源轨里（${[...rails.keys()].join('、')}）`); return }
    if (!finite(limit.max_v) || limit.max_v <= 0) { problems.push(`${at}.max_v 要写大于 0 的数（伏）`); return }
    if (!Number.isInteger(limit.page) || limit.page < 1) problems.push(`${at}.page 要写手册页码`)
    const key = `${limit.rail.trim()}|${limit.kind}`
    if (seen.has(key)) problems.push(`${at}：${limit.rail} 的 ${limit.kind} 写了两次`)
    seen.add(key)
    const name = limit.rail.trim()
    if (limit.kind === 'supply') {
      if (limit.min_v !== undefined && (!finite(limit.min_v) || limit.min_v < 0 || limit.min_v > limit.max_v)) { problems.push(`${at}.min_v 要写不小于 0、不大于 max_v 的数（手册推荐的最低工作电压）；手册没给就不写`); return }
      if (limit.min_v !== undefined && rail.min_v < limit.min_v - EPS) problems.push(`${where}：${name} 最低 ${rail.min_v} V，低于这个器件的最低工作电压 ${limit.min_v} V（手册第 ${limit.page} 页），电压低的时候不工作。换一个候选`)
      if (rail.max_v > limit.max_v + EPS) problems.push(`${where}：${name} 最高 ${rail.max_v} V，高于这个器件的最高工作电压 ${limit.max_v} V（手册第 ${limit.page} 页）。换一个候选`)
    } else {
      if (limit.min_v !== undefined) problems.push(`${at}：withstand 不写 min_v`)
      const allowed = limit.max_v * (1 - RATING_MARGIN)
      if (rail.max_v > allowed + EPS) problems.push(`${where}：${name} 最高 ${rail.max_v} V，是额定 ${limit.max_v} V 的 ${Math.round((rail.max_v / limit.max_v) * 1000) / 10}%，超过 ${WITHSTAND_PERCENT}%（手册第 ${limit.page} 页）。到模块检查时过不了，换一个额定值不低于 ${Math.ceil((rail.max_v / (1 - RATING_MARGIN)) * 100) / 100} V 的候选`)
    }
  })
  return problems
}

/** 系统预算里的电源轨：轨名 → {min_v, max_v}。预算里没有电源轨时返回 undefined。 */
function railsOf(budget) {
  const rails = (budget?.rails ?? []).filter(rail => nonEmpty(rail?.name) && finite(rail.min_v) && finite(rail.max_v))
  return rails.length > 0 ? new Map(rails.map(rail => [rail.name.trim(), { min_v: rail.min_v, max_v: rail.max_v }])) : undefined
}

function checkCandidates(data, budget) {
  const problems = []
  const blocks = budget === undefined ? undefined : new Set(budget.blocks.map(block => block.name.trim()))
  const rails = railsOf(budget)
  const seen = new Set()
  data.candidates.forEach((candidate, index) => {
    const at = `candidates[${index}]`
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
      problems.push(`${at} 必须是对象`)
      return
    }
    unknownKeys(candidate, CANDIDATE_SCHEMA, at, problems)
    for (const key of ['block', 'role']) if (!nonEmpty(candidate[key])) problems.push(`${at}.${key} 不能为空`)
    if (nonEmpty(candidate.block) && blocks !== undefined && !blocks.has(candidate.block.trim())) {
      problems.push(`${at}.block “${candidate.block}” 不在系统预算的模块里（${[...blocks].join('、')}）`)
    }
    if (nonEmpty(candidate.block) && nonEmpty(candidate.role)) {
      if (seen.has(keyOf(candidate))) problems.push(`${at}：${keyOf(candidate)} 写了两次`)
      seen.add(keyOf(candidate))
    }
    if (!Array.isArray(candidate.options) || candidate.options.length === 0) {
      problems.push(`${at}.options 至少一个候选`)
      return
    }
    const ids = new Set()
    candidate.options.forEach((option, at2) => {
      const where = `${at}.options[${at2}]`
      if (option === null || typeof option !== 'object') {
        problems.push(`${where} 必须是对象`)
        return
      }
      unknownKeys(option, OPTION_SCHEMA, where, problems)
      if (!isLcsc(option.lcsc)) problems.push(`${where}.lcsc 要写立创 C 编号，如 C7593`)
      else if (ids.has(option.lcsc)) problems.push(`${where}：${option.lcsc} 在这个器件的候选里写了两次`)
      ids.add(option.lcsc)
      for (const key of ['mpn', 'reason']) if (!nonEmpty(option[key])) problems.push(`${where}.${key} 不能为空`)
      problems.push(...limitProblems(option, rails, `${where}（${option.lcsc ?? ''} ${option.mpn ?? ''}）`))
    })
    if (!ids.has(candidate.recommend)) problems.push(`${at}.recommend 要写候选里某一个的 C 编号`)
    if (candidate.options.length === 1 && !nonEmpty(candidate.only_reason)) {
      problems.push(`${at}（${candidate.role ?? ''}）只有一个候选：再找一两个可比的，确实没有就在 only_reason 里写原因`)
    }
  })
  return problems
}

async function checkLibrary(candidates, library) {
  const ids = [...new Set(candidates.flatMap(candidate => candidate.options.map(option => option.lcsc)))]
  const devices = new Map((await library.getByLcscIds(ids)).map(device => [device.lcsc, device]))
  const packages = await checkPackages(library, ids.filter(id => devices.has(id)))
  const problems = []
  const checked = candidates.map((candidate, index) => ({
    ...candidate,
    options: candidate.options.map((option) => {
      const at = `candidates[${index}]（${candidate.role}）的候选 ${option.lcsc} ${option.mpn}`
      const device = devices.get(option.lcsc)
      if (device === undefined) {
        problems.push(`${at}：嘉立创系统器件库里没有这个 C 编号`)
        return option
      }
      if (device.flags.includes('community')) problems.push(`${at}：是 C99 社区器件，换系统库里的器件`)
      if (device.flags.includes('discontinued')) problems.push(`${at}：已停产（${device.lcscName}），换一个型号`)
      if (!sameMpn(option.mpn, device.mpn)) problems.push(`${at}：型号对不上，库里这个编号是 ${device.mpn}（${device.manufacturer}）`)
      for (const problem of packages.get(option.lcsc) ?? []) problems.push(`${at}：${problem}`)
      return { ...option, library: device }
    }),
  }))
  return { problems, checked }
}

const cell = value => String(value ?? '').replaceAll('|', '\\|').replace(/\r?\n/gu, ' ')
const row = values => `| ${values.map(cell).join(' | ')} |`
/** 电压限值写成给人看的一句：“VBUS 供电 2~15 V（p.5）；VBAT 耐压 20 V（p.3）”。 */
const limitsText = option => (option.limits ?? []).map(limit => (limit.kind === 'supply' ? `${limit.rail} 供电 ${limit.min_v === undefined ? '最高 ' : `${limit.min_v}~`}${limit.max_v} V` : `${limit.rail} 耐压 ${limit.max_v} V`) + `（p.${limit.page}）`).join('；') || (option.no_limit ? `不接电源轨：${option.no_limit}` : '')

function renderCandidates(contract, candidates) {
  const lines = [
    '# 核心器件候选',
    '',
    `需求契约第 ${contract.revision} 版。每个 C 编号都已在嘉立创系统器件库里核对过型号；“电压限值”一列是 Agent 照手册填的，程序只对着系统预算的电源轨核对过范围和余量，没有读手册。等用户逐个选定。`,
    '',
    '**库存和价格未核对**：编辑器 API 读不到，请在立创商城核对。',
    '',
  ]
  for (const candidate of candidates) {
    lines.push(`## ${keyOf(candidate)}`, '', '| 候选 | C 编号 | 制造商 | 封装 | 库分类 | 电压限值 | 理由 | 推荐 |', '|---|---|---|---|---|---|---|---|',
      ...candidate.options.map(option => row([option.library.mpn, option.lcsc, option.library.manufacturer, option.library.footprint, option.library.partClass, limitsText(option), option.reason, option.lcsc === candidate.recommend ? '是' : ''])), '')
    if (candidate.only_reason) lines.push(`只有一个候选：${candidate.only_reason}`, '')
  }
  return lines.join('\n')
}

function renderCore(contract, parts) {
  return [
    '# 核心器件',
    '',
    `需求契约第 ${contract.revision} 版。下面的器件由用户选定，选型时芯片和模组只能用这里的。`,
    '',
    '| 模块 | 用途 | 型号 | C 编号 | 制造商 | 封装 | 是否推荐项 | 理由 | 用户原话 |',
    '|---|---|---|---|---|---|---|---|---|',
    ...parts.map(part => row([part.block, part.role, part.library.mpn, part.lcsc, part.library.manufacturer, part.library.footprint, part.recommended ? '是' : '否', part.reason, part.approvedBy])),
    '',
  ].join('\n')
}

async function readJson(projectDir, file) {
  const raw = await readFile(join(projectDir, file), 'utf8').catch(() => undefined)
  return raw === undefined ? undefined : JSON.parse(raw)
}

/** 读用户选定的核心器件；没有时返回 undefined（闸门被豁免，或是加这一步之前的工程）。 */
export async function readCore(projectDir) {
  return readJson(projectDir, CORE_JSON)
}

/** 去掉器件库核对出的字段，交回的格式和 schema 一致。 */
const plain = candidates => candidates.map(candidate => ({ ...candidate, options: candidate.options.map(({ library: _, ...option }) => option) }))

/** 给用户看的候选：带上库里核对出的制造商、封装和库分类。 */
const shown = candidates => candidates.map(candidate => ({
  block: candidate.block,
  role: candidate.role,
  recommend: candidate.recommend,
  ...(candidate.only_reason ? { only_reason: candidate.only_reason } : {}),
  options: candidate.options.map(option => ({ lcsc: option.lcsc, mpn: option.library.mpn, manufacturer: option.library.manufacturer, footprint: option.library.footprint, part_class: option.library.partClass, ...(limitsText(option) ? { limits: limitsText(option) } : {}), reason: option.reason })),
}))

function checkChoices(data, candidates) {
  const problems = []
  const byKey = new Map(candidates.map(candidate => [keyOf(candidate), candidate]))
  const chosen = new Map()
  data.choices.forEach((choice, index) => {
    const at = `choices[${index}]`
    if (choice === null || typeof choice !== 'object' || Array.isArray(choice)) {
      problems.push(`${at} 必须是对象`)
      return
    }
    unknownKeys(choice, CHOICES_SCHEMA.properties.choices.items, at, problems)
    if (!nonEmpty(choice.block) || !nonEmpty(choice.role)) {
      problems.push(`${at} 要写 block 和 role`)
      return
    }
    const candidate = byKey.get(keyOf(choice))
    if (candidate === undefined) {
      problems.push(`${at}：候选里没有 ${keyOf(choice)}（有：${[...byKey.keys()].join('；')}）`)
      return
    }
    if (chosen.has(keyOf(choice))) problems.push(`${at}：${keyOf(choice)} 选了两次`)
    const option = candidate.options.find(item => item.lcsc === choice.lcsc)
    if (option === undefined) problems.push(`${at}：${choice.lcsc ?? '（没写）'} 不在 ${keyOf(choice)} 的候选里（${candidate.options.map(item => item.lcsc).join('、')}）。用户要别的器件就重新交 candidates`)
    if (!nonEmpty(choice.approved_by)) problems.push(`${at}：approved_by 要写用户同意的原话；用户还没选就先停下来问`)
    if (option !== undefined) chosen.set(keyOf(choice), { candidate, option, approvedBy: String(choice.approved_by ?? '').trim() })
  })
  for (const key of byKey.keys()) if (!chosen.has(key)) problems.push(`${key} 还没有选定`)
  return { problems, chosen }
}

/**
 * 构造 core 闸门的执行器。
 * @param {{library: {getByLcscIds(ids: string[]): Promise<object[]>}}} options
 */
export function createCoreRunner({ library }) {
  return async function core({ projectDir, contract, data }) {
    const saved = await readJson(projectDir, CANDIDATES_JSON)
    // 候选要是这一版核对过的：改版后器件可能不再合适，重新给一遍。
    const current = saved?.revision === contract.revision ? saved.candidates : undefined
    const previous = await readCore(projectDir)

    const askCandidates = rejected => ({
      needs: {
        stage: 'candidates',
        instructions: CORE_INSTRUCTIONS,
        schema: CANDIDATES_SCHEMA,
        ...(rejected !== undefined ? { rejected } : {}),
        ...(saved !== undefined ? { previous: { revision: saved.revision, candidates: plain(saved.candidates), ...(previous ? { chosen: previous.parts.map(part => ({ block: part.block, role: part.role, lcsc: part.lcsc })) } : {}) } } : {}),
        hint: rejected !== undefined
          ? '候选被退回，按 rejected 逐条改正后，用 run 重新交回全部 candidates：{"data":{"core":{"candidates":[...]}}}'
          : '按 instructions 给每个核心器件列候选，用 run 交回：{"data":{"core":{"candidates":[...]}}}。有 previous 时是上一版的候选和用户当时选的，只改受需求变更影响的器件',
      },
    })
    const askChoices = (candidates, rejected) => ({
      needs: {
        stage: 'choose',
        instructions: CHOOSE_INSTRUCTIONS,
        schema: CHOICES_SCHEMA,
        candidates: shown(candidates),
        candidates_file: CANDIDATES_MD,
        ...(rejected !== undefined ? { rejected } : {}),
        hint: rejected !== undefined
          ? '选择被退回，按 rejected 改正后重新交回全部 choices：{"data":{"core":{"choices":[...]}}}'
          : '停在这里：把候选讲给用户，等用户选定。用户回答后用 run 交回：{"data":{"core":{"choices":[{"block":"...","role":"...","lcsc":"C...","approved_by":"用户原话"}]}}}',
      },
    })

    if (data === undefined) return current === undefined ? askCandidates() : askChoices(current)
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return askCandidates(['需要 {"candidates":[...]}，或候选核对过之后的 {"choices":[...]}'])
    const keys = Object.keys(data)
    if (keys.length !== 1 || !['candidates', 'choices'].includes(keys[0])) {
      return (current === undefined ? askCandidates : rejected => askChoices(current, rejected))(['一次只交 candidates 或 choices 中的一样：候选要先核对、给用户看过，再交用户的选择'])
    }

    if (data.candidates !== undefined) {
      if (!Array.isArray(data.candidates) || data.candidates.length === 0) return askCandidates(['candidates 至少一个核心器件'])
      const shape = checkCandidates(data, await readBudget(projectDir))
      if (shape.length > 0) return askCandidates(shape)
      let result
      try {
        result = await checkLibrary(data.candidates, library)
      } catch (error) {
        if (error instanceof EdaError) return { blocked: `核心器件的候选要在嘉立创系统器件库里核对 C 编号，但${error.message}` }
        throw error
      }
      if (result.problems.length > 0) return askCandidates(result.problems)
      await mkdir(join(projectDir, 'wish'), { recursive: true })
      await writeFile(join(projectDir, CANDIDATES_JSON), `${JSON.stringify({ revision: contract.revision, at: new Date().toISOString(), candidates: result.checked }, null, 2)}\n`, 'utf8')
      await writeFile(join(projectDir, CANDIDATES_MD), renderCandidates(contract, result.checked), 'utf8')
      return askChoices(result.checked)
    }

    if (current === undefined) return askCandidates(['这一版还没有核对过的候选，先交 candidates'])
    if (!Array.isArray(data.choices) || data.choices.length === 0) return askChoices(current, ['choices 要给每个核心器件写一条'])
    const { problems, chosen } = checkChoices(data, current)
    if (problems.length > 0) return askChoices(current, problems)

    const parts = [...chosen.values()].map(({ candidate, option, approvedBy }) => ({
      block: candidate.block.trim(),
      role: candidate.role.trim(),
      lcsc: option.lcsc,
      mpn: option.library.mpn,
      reason: option.reason,
      recommended: option.lcsc === candidate.recommend,
      approvedBy,
      library: option.library,
    }))
    await writeFile(join(projectDir, CORE_JSON), `${JSON.stringify({ revision: contract.revision, at: new Date().toISOString(), parts }, null, 2)}\n`, 'utf8')
    await writeFile(join(projectDir, CORE_MD), renderCore(contract, parts), 'utf8')
    const other = parts.filter(part => !part.recommended).length
    return {
      status: 'pass',
      evidence: CORE_MD,
      note: `${parts.length} 个核心器件由用户选定${other > 0 ? `，其中 ${other} 个不是推荐项` : '，都是推荐项'}；库存和价格未核对`,
    }
  }
}
