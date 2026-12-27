// 闸门 review：人工评审。原理图这一段的检查都过了之后、画板之前，停下来请用户看一遍。分两步：
// 1. 程序把契约、选定的核心器件、各模块的检查结果、整板电流和“程序没有核对的”汇成 wish/review.md；
// 2. 用户看过后，Agent 交回用户的决定和原话：通过，或提了意见要退回到哪一步。
// 评审材料生成之后的下一次调用才收决定，免得没给用户看就交。
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { GATES, basisOf } from '../ledger.js'
import { RATING_KINDS } from './module.js'

const REVIEW_JSON = 'wish/review.json'
const REVIEW_MD = 'wish/review.md'
/** 评审能退回到的闸门：评审之前的每一步。 */
const before = () => GATES.slice(0, GATES.indexOf('review'))

const REVIEW_INSTRUCTIONS = `评审材料已经生成在 wish/review.md。现在停下来，请用户评审原理图这一段的设计，用户表态之前不要交 decision，也不要替用户决定。
- 把评审材料讲给用户：选定的核心器件、每个模块的检查结论、余量最紧的几项、整板电流、程序没有核对的事项；把原理图截图给用户看。
- 用户通过：decision 写 approve，approved_by 写用户的原话。
- 用户提了意见要改：decision 写 changes，approved_by 写用户的原话，comments 写要改什么，back_to 写退回到哪一步（闸门名）。那一步到评审之间的闸门都会退回重做。
- 用户的意见改变了需求（不只是改设计）：不在这里交，用契约的 revise 开新版本。`

export const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['decision', 'approved_by'],
  properties: {
    decision: { type: 'string', enum: ['approve', 'changes'] },
    approved_by: { type: 'string', description: '用户的原话' },
    comments: { type: 'string', description: 'decision 为 changes 时：要改什么' },
    back_to: { type: 'string', description: 'decision 为 changes 时：退回到哪个闸门' },
  },
}

const nonEmpty = value => typeof value === 'string' && value.trim() !== ''
const cell = value => String(value ?? '').replaceAll('|', '\\|').replace(/\r?\n/gu, ' ')
const row = values => `| ${values.map(cell).join(' | ')} |`

async function readJson(projectDir, file) {
  const raw = await readFile(join(projectDir, file), 'utf8').catch(() => undefined)
  return raw === undefined ? undefined : JSON.parse(raw)
}

/** 余量最紧的几项额定值。 */
function tightest(modules, count = 5) {
  return modules.modules
    // 保护管的工作电压不留余量，占用高是正常的，不跟别的比。
    .flatMap(module => module.ratings.filter(rating => rating.kind !== 'standoff').map(rating => ({ module: module.name, ...rating, usage: rating.actual / rating.rated })))
    .sort((a, b) => b.usage - a.usage)
    .slice(0, count)
}

async function renderPackage(projectDir, contract) {
  const [core, modules, integration, schematic] = await Promise.all(['wish/core.json', 'wish/module.json', 'wish/integration.json', 'wish/schematic.json'].map(file => readJson(projectDir, file)))
  const gates = before().map(gate => ({ gate, record: contract.gates[gate] }))
  const manual = gates.filter(({ record }) => record?.status === 'pass' && record.by === 'manual')
  const waived = gates.filter(({ record }) => record?.status === 'waived')
  const lines = [
    '# 原理图评审',
    '',
    `> ${contract.wish}`,
    '',
    `需求契约第 ${contract.revision} 版。原理图这一段的闸门都过了，画板之前请用户评审。`,
    '',
    ...(schematic?.revision !== undefined ? [`原理图截图：wish/schematic-r${schematic.revision}.png`, ''] : []),
    '## 需求约束',
    '',
    '| 编号 | 内容 | 取值 | 来源 |',
    '|---|---|---|---|',
    ...Object.values(contract.items).map(item => row([item.id, item.text, item.value ?? '', item.source])),
    '',
  ]
  if (core !== undefined) {
    lines.push('## 核心器件（用户选定）', '', '| 模块 | 用途 | 型号 | C 编号 | 是否推荐项 |', '|---|---|---|---|---|',
      ...core.parts.map(part => row([part.block, part.role, part.mpn, part.lcsc, part.recommended ? '是' : '否'])), '')
  }
  if (contract.modules?.length > 0) {
    const use = await readJson(projectDir, 'wish/module-use.json')
    lines.push('## 用了模块库里的模块', '', '| 功能块 | 模块 | 版本 | 说明 |', '|---|---|---|---|',
      ...contract.modules.map(item => row([item.block, item.id, `第 ${item.version} 版`, [item.delegated && '代审通过，用户还没有亲自确认', item.private && '私有模块，公开工程前要处理'].filter(Boolean).join('；')])), '',
      '模块里的器件和连接由程序照模块展开，没有改动。可调的参数和外部要满足的条件：', '',
      ...(use?.modules ?? []).flatMap(item => [
        ...item.params.map(param => `- ${item.block}：${param.id} = ${param.value}${param.unit}`),
        ...item.omitted.map(part => `- ${item.block}：没有放可选的 ${part.ref}，${part.why}`),
        ...item.needs.map(need => `- ${item.block} 要求“${need.need}”：${need.how}`),
      ]), '')
  }
  if (modules !== undefined) {
    lines.push('## 模块', '', '| 模块 | 位号 | 芯片引脚 | 额定值 | 外围计算 |', '|---|---|---|---|---|',
      ...modules.modules.map(module => row([module.name, module.refs.join(' '), `${module.pins.length} 个`, `${module.ratings.length} 项`, `${module.calcs.length} 条`])), '',
      '余量最紧的几项：', '',
      '| 模块 | 器件 | 项目 | 额定 | 实际 | 占用 |', '|---|---|---|---|---|---|',
      ...tightest(modules).map(item => row([item.module, item.ref, RATING_KINDS[item.kind], `${item.rated}${item.unit}`, `${item.actual}${item.unit}`, `${Math.round(item.usage * 100)}%`])), '',
      '外围计算：', '',
      '| 模块 | 计算 | 结果 | 目标 |', '|---|---|---|---|',
      ...modules.modules.flatMap(module => module.calcs.map(calc => row([module.name, calc.name, `${calc.computed ?? calc.result}${calc.unit}`, calc.min !== undefined || calc.max !== undefined ? `${calc.min ?? ''}~${calc.max ?? ''}${calc.unit}` : '']))), '')
  }
  if (integration !== undefined) {
    lines.push('## 整板电流', '', '| 电源轨 | 按实际器件汇总 | 预算时的估算 | 供电能力 | 占用 |', '|---|---|---|---|---|',
      ...integration.rails.map(rail => row([rail.name, `${rail.total_ma}mA`, `${rail.budget_ma}mA`, `${rail.capacity_ma}mA`, `${Math.round(rail.usage * 100)}%`])), '')
  }
  // 改版：这一版的网表和上一版逐引脚对比的结果，让用户看清这次到底改了什么。
  const netlistDiff = await readFile(join(projectDir, 'wish', `netlist-diff-r${contract.revision}.md`), 'utf8').catch(() => undefined)
  if (netlistDiff !== undefined) lines.push(...netlistDiff.replace(/^# /u, '## ').replace(/^## (器件|网络|连接变了的引脚)$/gmu, '### $1').trimEnd().split('\n'), '')
  lines.push('## 各步的结论', '', '| 闸门 | 状态 | 证据 | 说明 |', '|---|---|---|---|',
    ...gates.map(({ gate, record }) => row([gate, record === undefined ? '没有记录' : `${record.status}${record.by === 'manual' ? '（手工核对）' : ''}`, record?.evidence ?? '', record?.note ?? ''])), '',
    '## 程序没有核对的', '',
    '- 手册里的数：引脚允许的电压、器件的额定值、计算公式，都是 Agent 对着手册填的，程序只核对了它们和原理图是否自洽、算式重算是否一致。',
    '- 系统预算和模块检查里的电流是按手册参数算的，没有实测。',
    '- 信号的逻辑电平门限、时序、上电顺序、抗干扰和安规。',
    '- 器件的库存和价格。',
    ...manual.map(({ gate }) => `- 闸门 ${gate} 是手工核对后登记的，程序没有查。`),
    ...waived.map(({ gate, record }) => `- 闸门 ${gate} 被豁免：${record.note}`),
    '')
  return lines.join('\n')
}

/** 构造 review 闸门的执行器。只读前面几步的结果，不碰编辑器。 */
export function createReviewRunner() {
  return async function review({ projectDir, contract, data }) {
    const saved = await readJson(projectDir, REVIEW_JSON)
    // 这一版出过材料、用户还没表态，才能收决定；提过意见退回重做后，材料要重出。
    // 等用户表态时又补了约束、重做了前面的闸门，材料讲的就是旧设计，也要重出。
    const basis = createHash('sha256').update(basisOf(contract, 'review')).digest('hex').slice(0, 16)
    const ready = saved?.revision === contract.revision && saved.decision === undefined && saved.basis === basis
    const ask = rejected => ({
      needs: {
        stage: 'decide',
        instructions: REVIEW_INSTRUCTIONS,
        schema: REVIEW_SCHEMA,
        review_file: REVIEW_MD,
        back_to_options: before(),
        ...(rejected !== undefined ? { rejected } : {}),
        hint: rejected !== undefined
          ? '评审决定被退回，按 rejected 改正后重新交回：{"data":{"review":{"decision":"...","approved_by":"用户原话"}}}'
          : '停在这里：把 wish/review.md 讲给用户，等用户评审。用户表态后用 run 交回：{"data":{"review":{"decision":"approve","approved_by":"用户原话"}}}',
      },
    })

    if (!ready) {
      await mkdir(join(projectDir, 'wish'), { recursive: true })
      await writeFile(join(projectDir, REVIEW_MD), await renderPackage(projectDir, contract), 'utf8')
      await writeFile(join(projectDir, REVIEW_JSON), `${JSON.stringify({ revision: contract.revision, basis, at: new Date().toISOString() }, null, 2)}\n`, 'utf8')
      return ask(data === undefined ? undefined : ['这一版的评审材料刚生成，用户还没看过：先把 wish/review.md 讲给用户，等用户表态后再交 decision'])
    }
    if (data === undefined) return ask()
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return ask(['需要 {"decision":"approve 或 changes","approved_by":"用户原话"}'])

    const problems = []
    for (const key of Object.keys(data)) if (!(key in REVIEW_SCHEMA.properties)) problems.push(`不认识的字段 ${key}`)
    if (!['approve', 'changes'].includes(data.decision)) problems.push('decision 只能是 approve 或 changes')
    if (!nonEmpty(data.approved_by)) problems.push('approved_by 要写用户的原话；用户还没表态就先停下来问')
    if (data.decision === 'changes') {
      if (!nonEmpty(data.comments)) problems.push('decision 是 changes 时，comments 要写用户要改什么')
      if (!before().includes(data.back_to)) problems.push(`decision 是 changes 时，back_to 要写退回到哪个闸门（${before().join(' / ')}）`)
    } else if (data.back_to !== undefined) {
      problems.push('decision 是 approve 时不写 back_to')
    }
    if (problems.length > 0) return ask(problems)

    const approvedBy = data.approved_by.trim()
    const decision = { decision: data.decision, approved_by: approvedBy, ...(nonEmpty(data.comments) ? { comments: data.comments.trim() } : {}), ...(data.back_to ? { back_to: data.back_to } : {}) }
    await writeFile(join(projectDir, REVIEW_JSON), `${JSON.stringify({ ...saved, decided_at: new Date().toISOString(), ...decision }, null, 2)}\n`, 'utf8')
    const body = await readFile(join(projectDir, REVIEW_MD), 'utf8')
    await writeFile(join(projectDir, REVIEW_MD), [
      body.trimEnd(), '',
      '## 评审结论', '',
      data.decision === 'approve' ? '用户通过。' : `用户提了意见，退回到 ${data.back_to}。`, '',
      `用户原话：${approvedBy}`, '',
      ...(decision.comments ? [`意见：${decision.comments}`, ''] : []),
    ].join('\n'), 'utf8')

    if (data.decision === 'changes') {
      const gates = before()
      return {
        status: 'fail',
        evidence: REVIEW_MD,
        note: `用户评审提了意见：${decision.comments}（原话：${approvedBy}）。已退回到 ${data.back_to}，改完重新走到评审`,
        reopen: gates.slice(gates.indexOf(data.back_to)),
      }
    }
    return { status: 'pass', evidence: REVIEW_MD, note: `用户评审通过，原话：${approvedBy}${nonEmpty(data.comments) ? `；附带意见：${data.comments.trim()}` : ''}` }
  }
}
