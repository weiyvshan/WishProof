// 原理图由用户提供时的 erc 和 netlist 闸门。程序不画图，但这两步是真的查：
// erc：副本现在的编辑器检查，除了用户看过、同意的那些，不能有别的问题。
// netlist：副本现在的网表，和读原理图时记下的逐脚一致。
import { EdaError } from '../eda.js'
import { readRecord } from '../eda-schematic.js'
import { readJson, writeWish } from '../json-file.js'
import { asNetlist, circuitChanges, ercItems, placedProblems, toCircuit } from '../layout-read.js'
import { userSchematic } from '../user-schematic.js'
import { netlistDiffNote } from './schematic.js'

const NO_DATA = '原理图由用户提供，这一步不收数据：不带 data 重新运行 run。要改原理图由用户在原工程里改'

/** 两个闸门共同的开头：核对原理图读好了、没有交数据，再从编辑器读。 */
async function start({ projectDir, data, check }, read) {
  if (data !== undefined || check) return { blocked: NO_DATA }
  const user = await userSchematic(projectDir)
  if (!user?.ready) return { blocked: user?.reason ?? '这个工程的原理图不是用户提供的' }
  try {
    return { user, got: await read(projectDir) }
  } catch (error) {
    if (error instanceof EdaError) return { blocked: `读副本里的原理图时${error.message}` }
    throw error
  }
}

/** 现在的检查里，用户没有同意过的那些。同一条规则里多了引脚、从警告变成错误，都算没同意过。 */
function unaccepted(found, confirmed) {
  const known = new Map(confirmed.filter(item => item.kind === 'erc').map(item => [item.rule, item]))
  return found.filter((item) => {
    const old = known.get(item.rule)
    return old === undefined || (item.level === 'error' && old.level !== 'error') || item.refs.some(ref => !old.refs.includes(ref)) || item.count > old.count
  })
}

/** @param {{layout: {placed: Function, netlist: Function}}} options layout 见 eda-layout.js 的 editorLayout */
export function createUserErcRunner({ layout }) {
  return async function erc(args) {
    const { projectDir, contract } = args
    // 位号有问题时不能读网表，见 layout-read.js 的 placedProblems。
    const begun = await start(args, async (dir) => {
      const problems = placedProblems(await layout.placed(dir))
      return { problems, ...(problems.length > 0 ? { erc: [] } : await layout.netlist(dir)) }
    })
    if (begun.blocked) return { blocked: begun.blocked }
    const { user, got } = begun
    const evidence = `wish/erc-r${contract.revision}.json`
    const found = ercItems(got.erc)
    const fresh = unaccepted(found, user.confirmed)
    await writeWish(projectDir, `erc-r${contract.revision}.json`, { revision: contract.revision, source: 'user', project: user.project.name, board: user.board, problems: got.problems, violations: got.erc, unaccepted: fresh, ...(user.accepted ? { accepted: user.accepted } : {}) })
    if (got.problems.length > 0) return { status: 'fail', evidence, note: `副本里的原理图和读的时候不一样了：${got.problems.map(item => item.message).join('；')}。副本被改过，问用户是谁改的；原理图以原工程为准` }
    if (fresh.length > 0) return { status: 'fail', evidence, note: `编辑器原理图检查有用户没有同意过的问题：${fresh.map(item => item.message).join('；')}。重新运行 wishproof layout，把它们列给用户` }
    const kept = found.length > 0 ? `有 ${found.length} 类问题，用户看过、同意继续（原话：${user.accepted?.words ?? '没有记录'}）：${found.map(item => item.message).join('；')}` : '没有问题'
    return { status: 'pass', evidence, note: `跑了编辑器自带的原理图检查，${kept}。原理图由用户提供，电路设计得对不对没有检查` }
  }
}

/** @param {{layout: {netlist: Function}}} options */
export function createUserNetlistRunner({ layout }) {
  return async function netlist(args) {
    const { projectDir, contract } = args
    const begun = await start(args, dir => layout.netlist(dir))
    if (begun.blocked) return { blocked: begun.blocked }
    const { user, got } = begun
    const { revision } = contract
    const now = toCircuit(got.components)
    const changes = circuitChanges(user.circuit, now)
    const actual = asNetlist(now)
    await writeWish(projectDir, `netlist-r${revision}.json`, { revision, components: actual })
    const evidence = `wish/netlist-check-r${revision}.md`
    await writeWish(projectDir, `netlist-check-r${revision}.md`, [
      '# 网表对照',
      '',
      `需求契约第 ${revision} 版。原理图由用户提供。副本 ${user.project.name} 现在的网表（wish/netlist-r${revision}.json），逐引脚对照读原理图时记下的连接关系（wish/schematic.json）。`,
      '',
      `器件 ${user.circuit.components.length} 个，网络 ${user.circuit.nets.length} 个，没接线的引脚 ${user.circuit.no_connect.length} 个。`,
      '',
      changes.length === 0 ? '结论：一致。' : `结论：有 ${changes.length} 处不一致。`,
      '',
      ...changes.map(change => `- ${change}`),
      '',
    ].join('\n'))
    if (changes.length > 0) return { status: 'fail', evidence, note: `副本里的原理图和读的时候不一样了，有 ${changes.length} 处：${changes.slice(0, 5).join('；')}。原理图以原工程为准：问用户是谁改的，要这些改动就在原工程里改` }
    return { status: 'pass', evidence, note: `副本的网表和读原理图时记下的逐引脚一致${await netlistDiffNote(projectDir, revision, actual)}` }
  }
}

export const UNCHANGED_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['schematic_unchanged'],
  properties: { schematic_unchanged: { type: 'string', minLength: 1, description: '用户说原理图没有再改过的原话' } },
}
const ASKED_JSON = 'wish/export-asked.json'

/**
 * 导出制造文件之前固定问用户一句：原理图复制以后改过没有。程序不去看原工程，改没改只有用户知道。
 * 同一块画好的板只问一次；板子重画过、换过副本就重新问。
 */
export function askBeforeExport(dfm) {
  return async function dfmAsked(args) {
    const { projectDir, contract, data } = args
    const [user, record, asked] = await Promise.all([userSchematic(projectDir), readRecord(projectDir), readJson(projectDir, ASKED_JSON)])
    const about = { basis: user.basis, revision: contract.revision, drawn: contract.gates?.drc?.at }
    const known = asked !== undefined && Object.entries(about).every(([key, value]) => asked[key] === value)
    if (data === undefined && known) return dfm(args)
    const words = data?.schematic_unchanged
    const problems = data === undefined ? [] : [
      ...Object.keys(data).filter(key => key !== 'schematic_unchanged').map(key => `不认识的字段 ${key}`),
      ...(typeof words !== 'string' || words.trim() === '' ? ['schematic_unchanged 要写用户的原话；用户还没回答就先停下来问'] : []),
    ]
    if (data === undefined || problems.length > 0) {
      return {
        needs: {
          stage: 'schematic_unchanged',
          instructions: `板子画好、查过了，下一步导出制造文件。先问用户：原工程“${record.source.name}”的原理图在 ${record.source.copiedAt} 复制之后改过没有。程序不看原工程，改过也不会知道，照旧图做出来的板就白做了。`,
          schema: UNCHANGED_SCHEMA,
          ...(problems.length > 0 ? { rejected: problems } : {}),
          hint: '没改过：用 run 交回 {"data":{"dfm":{"schematic_unchanged":"<用户的原话>"}}}，接着导出。改过：请用户保存原工程，运行 wishproof layout --sync，只重做受影响的部分。不要替用户回答',
        },
      }
    }
    await writeWish(projectDir, 'export-asked.json', { ...about, words: words.trim(), at: new Date().toISOString() })
    const { data: _, ...rest } = args
    return dfm(rest)
  }
}
