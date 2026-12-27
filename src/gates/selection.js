// 闸门 selection：选型。器件由 Agent 用会话模型选定后交回，这里负责核对：
// 结构合法、约束编号存在且功能和接口约束都有器件落实、每个 C 编号在嘉立创系统库里真实存在
// 且型号对得上、没有停产和社区器件、芯片和模组附了工程目录里的数据手册和典型应用页码；
// 库里的符号引脚没有共用编号、封装丝印不比板厂下限细（留到画图、导出时才发现就要返工）；
// 功能块是系统预算里的模块，芯片和模组是用户在 core 闸门里选定的。
// 核对不过的退回给 Agent 改，全部通过才写选型表并登记闸门。
import { readFile, stat, writeFile, mkdir } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { EdaError } from '../eda.js'
import { checkValue } from '../library.js'
import { checkPackages } from '../package-check.js'
import { assignRefs, checkSelected, keptModules, outgrown, previousSetup, readNeeds, readUse, SETUP_SCHEMA, setupBrief, setUpModules, writeUse } from '../module-use.js'
import { readBudget } from './budget.js'

export const SELECTION_INSTRUCTIONS = `以资深硬件工程师的身份，为需求契约里的每个功能块选定器件，交回 parts。
- block 用系统预算里的模块名（modules 里列着）。预算里没有的模块不能直接加：用契约的 gate 把 budget 登记为 fail（evidence 写原因），再用 run 重做预算。
- 核心器件用户已经选定（core 里列着），照用，C 编号不能换，block 也照写。芯片和模组（库里位号前缀是 U、IC、MOD）只能用用户选定的；要换或要加，用契约的 gate 把 core 登记为 fail（evidence 写原因），再用 run 重新给候选、请用户选。外围阻容由你定。
- 每个器件都要有嘉立创系统器件库里的 C 编号（lcsc）和制造商型号（mpn）。用 \`wishproof lib search --key <型号>\` 查，用 \`wishproof lib get --lcsc <C编号,...>\` 核对。不要凭记忆写 C 编号。
- 阻容不要按值搜，按值搜返回的是随机型号。按系列料号搜，例如厚声 ±1% 电阻：0402WGF1002TCE（10kΩ 0402）、0603WAF1002T5E（10kΩ 0603）。
- 同一个器件用在几处，按用途分开写，qty 写这一处的数量。阻容在 value 里写取值。
- constraints 写这个器件落实或服务的约束编号。每条 function、interface 约束至少要有一个器件引用。
- basis 写选型依据：关键参数为什么满足约束，例如电压范围、电流、封装，以及取值是怎么算出来的。
- 库里位号前缀是 U、IC、MOD 的器件（芯片、模组）必须先读数据手册的典型应用，外围器件和取值按手册来。datasheet.file 写手册在工程目录里的相对路径，datasheet.pages 写典型应用所在的页码。没有手册时用 \`wishproof datasheet --dir <工程目录> --lcsc <C编号>\` 下载，下载前先征得用户同意。
- 电容耐压要留余量：工作电压不超过额定电压的一半左右。
- 不选商品名带“停产”的器件，不选 C99 开头的社区器件。扩展库器件可以正常用，规格相同时优先基础库。
- 程序会读每个器件在库里的符号和封装：符号上几个引脚共用一个编号的、封装丝印线宽不到 0.15 mm 的、封装自己的焊盘离槽孔不到 6 mil 的会被退回，换一个型号再交。不要到流程外面去改工程库里的封装。
- 器件库读不到库存和价格，不要拿它们当依据。`

const PART_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['block', 'role', 'lcsc', 'mpn', 'qty', 'constraints', 'basis'],
  properties: {
    block: { type: 'string', description: '功能块，如“充电”“555 振荡”' },
    role: { type: 'string', description: '在功能块里的作用，如“充电管理芯片”“定时电阻 RA”' },
    lcsc: { type: 'string', pattern: '^C\\d+$' },
    mpn: { type: 'string' },
    qty: { type: 'integer', minimum: 1 },
    value: { type: 'string', description: '阻容等的取值，如 10kΩ、100nF' },
    constraints: { type: 'array', minItems: 1, items: { type: 'string' } },
    basis: { type: 'string' },
    datasheet: {
      type: 'object',
      additionalProperties: false,
      required: ['file', 'pages'],
      properties: {
        file: { type: 'string', description: '工程目录里的相对路径，如 datasheets/TP4056.pdf' },
        pages: { type: 'string', description: '典型应用所在页码，如 p.7' },
      },
    },
  },
}

export const SELECTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['parts'],
  properties: { parts: { type: 'array', minItems: 1, items: PART_SCHEMA } },
}

const EVIDENCE_MD = 'wish/selection.md'
const EVIDENCE_JSON = 'wish/selection.json'

const nonEmpty = value => typeof value === 'string' && value.trim() !== ''
const norm = value => String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/gu, '')

/** 型号一致：去掉符号后相同，或一方是另一方的前缀（至少 4 个字符，容许包装后缀）。 */
export function sameMpn(given, library) {
  const a = norm(given)
  const b = norm(library)
  if (a === '' || b === '') return false
  if (a === b) return true
  return Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a))
}

function checkShape(data) {
  const problems = []
  if (data === null || typeof data !== 'object' || !Array.isArray(data.parts) || data.parts.length === 0) {
    return ['需要 {"parts":[...]}，至少一个器件']
  }
  for (const key of Object.keys(data)) if (key !== 'parts') problems.push(`不认识的字段 ${key}`)
  data.parts.forEach((part, index) => {
    const at = `parts[${index}]`
    if (part === null || typeof part !== 'object') {
      problems.push(`${at} 必须是对象`)
      return
    }
    for (const key of Object.keys(part)) if (!(key in PART_SCHEMA.properties)) problems.push(`${at} 有不认识的字段 ${key}`)
    for (const key of ['block', 'role', 'mpn', 'basis']) if (!nonEmpty(part[key])) problems.push(`${at}.${key} 不能为空`)
    if (!/^C\d+$/u.test(part.lcsc ?? '')) problems.push(`${at}.lcsc 要写立创 C 编号，如 C7593`)
    if (!Number.isInteger(part.qty) || part.qty < 1) problems.push(`${at}.qty 要写正整数`)
    if (part.value !== undefined && typeof part.value !== 'string') problems.push(`${at}.value 要写字符串`)
    if (!Array.isArray(part.constraints) || part.constraints.length === 0 || !part.constraints.every(nonEmpty)) {
      problems.push(`${at}.constraints 至少写一个约束编号`)
    }
    if (part.datasheet !== undefined && (part.datasheet === null || !nonEmpty(part.datasheet.file) || !nonEmpty(part.datasheet.pages))) {
      problems.push(`${at}.datasheet 要有 file 和 pages`)
    }
  })
  return problems
}

async function readCore(projectDir) {
  const raw = await readFile(join(projectDir, 'wish', 'core.json'), 'utf8').catch(() => undefined)
  return raw === undefined ? undefined : JSON.parse(raw)
}

/** 对照系统预算和用户选定的核心器件：功能块是预算里的模块，选定的器件都用上了。 */
function checkUpstream(parts, budget, core) {
  const problems = []
  if (budget !== undefined) {
    const blocks = new Set(budget.blocks.map(block => block.name.trim()))
    parts.forEach((part, index) => {
      if (!blocks.has(part.block.trim())) problems.push(`parts[${index}]（${part.mpn}）的 block “${part.block}” 不在系统预算的模块里（${[...blocks].join('、')}）`)
    })
  }
  for (const chosen of core?.parts ?? []) {
    if (!parts.some(part => part.lcsc === chosen.lcsc && part.block.trim() === chosen.block)) {
      problems.push(`用户选定的核心器件没有用上：${chosen.block} / ${chosen.role} 是 ${chosen.mpn}（${chosen.lcsc}）。照用，要换就把 core 登记为 fail 后重新请用户选`)
    }
  }
  return problems
}

function checkConstraints(parts, contract) {
  const problems = []
  const used = new Set()
  parts.forEach((part, index) => {
    for (const id of part.constraints) {
      if (contract.items[id] === undefined) problems.push(`parts[${index}]（${part.mpn}）引用的约束 ${id} 不存在`)
      else if (contract.items[id].scope === 'drc') problems.push(`parts[${index}]（${part.mpn}）引用的约束 ${id} 标了只用于画板（scope 为 drc），不能当选型的依据`)
      used.add(id)
    }
  })
  for (const item of Object.values(contract.items)) {
    if ((item.kind === 'function' || item.kind === 'interface') && !used.has(item.id)) {
      problems.push(`约束 ${item.id}（${item.text}）没有任何器件落实`)
    }
  }
  return problems
}

async function checkDatasheet(projectDir, file) {
  const path = resolve(projectDir, file)
  const inside = relative(projectDir, path)
  if (inside.startsWith('..') || isAbsolute(inside)) return '手册要放在工程目录里'
  const info = await stat(path).catch(() => undefined)
  if (info === undefined || !info.isFile() || info.size === 0) return `找不到手册文件 ${file}`
  if (/\.pdf$/iu.test(file)) {
    const head = (await readFile(path)).subarray(0, 5).toString('latin1')
    if (head !== '%PDF-') return `${file} 不是有效的 PDF`
  }
  return undefined
}

const LOCKED = '是模块带来的，不能单独换：把 core 登记为 fail，重新挑模块，或者这块不用库里的'
async function checkLibrary(projectDir, parts, library, core, fromModules = new Set()) {
  const approved = core === undefined ? undefined : new Set(core.parts.map(part => part.lcsc))
  const ids = [...new Set(parts.map(part => part.lcsc))]
  const devices = new Map((await library.getByLcscIds(ids)).map(device => [device.lcsc, device]))
  const packages = await checkPackages(library, ids.filter(id => devices.has(id)))
  const problems = []
  const rows = []
  for (const [index, part] of parts.entries()) {
    const at = `parts[${index}]（${part.lcsc} ${part.mpn}）`
    const device = devices.get(part.lcsc)
    if (device === undefined) {
      problems.push(`${at}：嘉立创系统器件库里没有这个 C 编号`)
      continue
    }
    if (device.flags.includes('community')) problems.push(`${at}：是 C99 社区器件，换系统库里的器件`)
    if (device.flags.includes('discontinued')) problems.push(`${at}：已停产（${device.lcscName}），${fromModules.has(part.lcsc) ? LOCKED : '换一个型号'}`)
    if (!sameMpn(part.mpn, device.mpn)) problems.push(`${at}：型号对不上，库里这个编号是 ${device.mpn}（${device.manufacturer}）`)
    if (device.needsDatasheet && approved !== undefined && !approved.has(part.lcsc)) {
      problems.push(`${at}：位号前缀是 ${device.designator}，芯片和模组要由用户选定，这个不在用户选定的核心器件里。用契约的 gate 把 core 登记为 fail（evidence 写原因），再用 run 给候选、请用户选`)
    }
    if (device.needsDatasheet && part.datasheet === undefined) {
      problems.push(`${at}：位号前缀是 ${device.designator}，要附数据手册和典型应用页码（datasheet.file、datasheet.pages）`)
    }
    if (part.datasheet !== undefined) {
      const bad = await checkDatasheet(projectDir, part.datasheet.file)
      if (bad !== undefined) problems.push(`${at}：${bad}`)
    }
    for (const problem of packages.get(part.lcsc) ?? []) {
      problems.push(`${at}：${problem}${approved?.has(part.lcsc) ? '。这是用户选定的核心器件：用契约的 gate 把 core 登记为 fail（evidence 写原因），再用 run 重新给候选、请用户选' : fromModules.has(part.lcsc) ? `。${LOCKED}` : ''}`)
    }
    rows.push({ ...part, library: device })
  }
  return { problems, rows }
}

const cell = value => String(value ?? '').replaceAll('|', '\\|').replace(/\r?\n/gu, ' ')

function renderMarkdown(contract, rows) {
  const unchecked = rows.filter(row => row.library.key && row.datasheet === undefined)
  const costs = Object.values(contract.items).filter(item => item.kind === 'cost')
  const lines = [
    '# 选型表',
    '',
    `需求契约第 ${contract.revision} 版。每个 C 编号都已在嘉立创系统器件库里核对过型号。`,
    '',
    '**库存和价格未核对**：编辑器 API 读不到，下单前请在立创商城核对。',
    '',
    '| 功能块 | 用途 | 型号 | C 编号 | 制造商 | 数量 | 取值 | 封装 | 库分类 | 约束 | 依据 | 手册 |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...rows.map(row => `| ${[
      row.block, row.role, row.library.mpn, row.lcsc, row.library.manufacturer, row.qty, row.value ?? row.library.value ?? '',
      row.library.footprint, row.library.partClass, row.constraints.join(' '), row.basis,
      row.datasheet ? `${row.datasheet.file} ${row.datasheet.pages}` : '',
    ].map(cell).join(' | ')} |`),
    '',
  ]
  if (unchecked.length > 0) {
    lines.push('## 未按手册核对', '', ...unchecked.map(row => `- ${row.role}：${row.library.mpn}（${row.lcsc}，位号前缀 ${row.library.designator}）`), '')
  }
  if (costs.length > 0) {
    lines.push('## 需要用户核对', '', ...costs.map(item => `- ${item.id} ${item.text}${item.value ? `（${item.value}）` : ''}：价格读不到，由用户核对后才算满足`), '')
  }
  return lines.join('\n')
}

const MODULE_NOTE = `
用了模块库里模块的功能块（module_parts 里列着）：
- 模块的器件照样写进 parts，lcsc、mpn、value、数量照 module_parts 里的，block 写功能块名，constraints、basis、datasheet 由你补；一样都不能少，也不能换；写进 omit 的、被 values 换掉的不写。模块以外的器件（接插件等）另写。
- 可调的（params）要改时，在 modules 里写 values：哪颗、新取值、对应的 C 编号，程序重算并核对范围；parts 里写新的那颗。
- 模块对外部的每条要求（needs）都要在 modules 里答复：由哪个功能块的什么器件满足，或为什么这块板不需要。`

async function previousSelection(projectDir) {
  const raw = await readFile(join(projectDir, EVIDENCE_JSON), 'utf8').catch(() => undefined)
  if (raw === undefined) return undefined
  const saved = JSON.parse(raw)
  // 去掉器件库核对出的字段，交回的格式和 schema 一致，Agent 改几项就能重交。
  return { revision: saved.revision, parts: saved.parts.map(({ library: _, ...part }) => part) }
}

/**
 * 构造 selection 闸门的执行器。
 * @param {{library: {getByLcscIds(ids: string[]): Promise<object[]>, details(ids: string[]): Promise<object[]>}}} options
 */
export function createSelectionRunner({ library }) {
  return async function selection({ projectDir, contract, data }) {
    const budget = await readBudget(projectDir)
    const core = await readCore(projectDir)
    const { kept, blocked } = await keptModules(projectDir, contract)
    if (blocked) return { blocked }
    const lastUse = kept.length > 0 ? await readUse(projectDir) : undefined
    const needs = async rejected => ({
      needs: {
        instructions: kept.length > 0 ? `${SELECTION_INSTRUCTIONS}${MODULE_NOTE}` : SELECTION_INSTRUCTIONS,
        schema: kept.length > 0 ? { ...SELECTION_SCHEMA, properties: { ...SELECTION_SCHEMA.properties, modules: SETUP_SCHEMA } } : SELECTION_SCHEMA,
        ...(kept.length > 0 ? { module_parts: setupBrief(kept) } : {}),
        ...(budget !== undefined ? { modules: budget.blocks.map(block => block.name) } : {}),
        ...(core !== undefined ? { core: core.parts.map(part => ({ block: part.block, role: part.role, lcsc: part.lcsc, mpn: part.mpn })) } : {}),
        ...(rejected !== undefined ? { rejected } : {}),
        ...(await previousSelection(projectDir).then(previous => (previous ? { previous: { ...previous, ...(lastUse ? { modules: previousSetup(kept, lastUse) } : {}) } } : {}))),
        hint: rejected !== undefined
          ? '选型被退回，按 rejected 逐条改正后，用 run 重新交回全部 parts：{"data":{"selection":{"parts":[...]}}}'
          : '按 instructions 选型，用 run 交回：{"data":{"selection":{"parts":[...]}}}。有 previous 时是上一版的选型，只改受需求变更影响的器件',
      },
    })
    if (data === undefined) return needs()

    const { modules: setup, ...plain } = data !== null && typeof data === 'object' ? data : {}
    const shape = checkShape(kept.length > 0 && data !== null && typeof data === 'object' ? plain : data)
    if (kept.length > 0 && setup !== undefined) checkValue(setup, SETUP_SCHEMA, 'modules', shape)
    if (shape.length > 0) return needs(shape)
    const constraints = checkConstraints(data.parts, contract)
    if (constraints.length > 0) return needs(constraints)
    const upstream = checkUpstream(data.parts, budget, core)
    if (upstream.length > 0) return needs(upstream)

    let checked
    let used = []
    try {
      if (kept.length > 0) {
        const wants = await readNeeds(projectDir)
        const grown = outgrown(kept, wants, budget)
        if (grown.length > 0) return needs(grown.map(problem => `挑模块时写的需求和现在的预算对不上：${problem}。把 core 登记为 fail，重交 module_needs`))
        const wanted = [...new Set((setup ?? []).flatMap(item => (item.values ?? []).map(value => value.lcsc)))]
        const result = setUpModules(kept, setup, wanted.length > 0 ? await library.details(wanted) : [], { needs: wants, rails: new Map((budget?.rails ?? []).map(rail => [rail.name.trim(), rail])) })
        used = result.used
        const missing = [...result.problems, ...checkSelected(used, data.parts)]
        if (missing.length > 0) return needs(missing)
      }
      checked = await checkLibrary(projectDir, data.parts, library, core, new Set(kept.flatMap(item => item.binding.parts.map(part => part.lcsc))))
    } catch (error) {
      if (error instanceof EdaError) return { blocked: `选型要在嘉立创系统器件库里核对 C 编号，但${error.message}` }
      throw error
    }
    if (checked.problems.length > 0) return needs(checked.problems)

    if (kept.length > 0) {
      // 上一版里 Agent 自己的器件用掉的位号要让开，不然同一个位号前后是两颗器件。
      const drawn = JSON.parse(await readFile(join(projectDir, 'wish', 'schematic-connections.json'), 'utf8').catch(() => 'null'))
      const expanded = new Set(Object.values(drawn?.module_blocks ?? {}).flat())
      await writeUse(projectDir, { revision: contract.revision, modules: used, refs: assignRefs(used, lastUse?.refs, (drawn?.components ?? []).map(item => item.ref).filter(ref => !expanded.has(ref))) })
    }
    await mkdir(join(projectDir, 'wish'), { recursive: true })
    const saved = { revision: contract.revision, at: new Date().toISOString(), parts: checked.rows }
    await writeFile(join(projectDir, EVIDENCE_JSON), `${JSON.stringify(saved, null, 2)}\n`, 'utf8')
    await writeFile(join(projectDir, EVIDENCE_MD), renderMarkdown(contract, checked.rows), 'utf8')
    const unchecked = checked.rows.filter(row => row.library.key && row.datasheet === undefined).length
    const withDatasheet = checked.rows.filter(row => row.datasheet !== undefined).length
    return {
      status: 'pass',
      evidence: EVIDENCE_MD,
      note: `${checked.rows.length} 项器件，${withDatasheet} 项对照了手册${unchecked > 0 ? `，${unchecked} 项关键器件未按手册核对` : ''}；库存和价格未核对`,
    }
  }
}
