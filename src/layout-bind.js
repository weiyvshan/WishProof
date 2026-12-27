// “只做 Layout”的绑定：用户给现成的嘉立创EDA 工程，复制一份，选定其中一块板子，记进 wish/eda.json。
// 之后原理图和 PCB 都只认副本里的这块板子（见 eda-schematic.js 的 BOUND_BOARD），原工程只读。
//
// wish/eda.json 比程序自建的工程多三项：
// - schematic: "user"：原理图是用户的，程序不画、不改。
// - source：原工程的 uuid、name、team 和复制的时间 copiedAt。
// - board：选定的板子 {name, schematic, pcb}，后两个是文档的 UUID。没有这一项就是复制好了、还没选板子。
import { basename } from 'node:path'
import { editorLayout } from './eda-layout.js'
import { readRecord, slug, writeRecord } from './eda-schematic.js'
import { suspendProvided } from './user-schematic.js'
import { GATES, LedgerError, readContract } from './ledger.js'

const UUID = /^[0-9a-f]{32}$/iu
const IN_LINK = /[#?&,]id=([0-9a-f]{32})(?![0-9a-f])/iu

/** 从工程链接或 UUID 里取出工程的 UUID。链接形如 https://pro.lceda.cn/editor#id=<UUID>,tab=…，后面 tab 里的是文档，不能取。 */
export function projectUuid(text) {
  const given = String(text ?? '').trim()
  if (given === '') throw new LedgerError('BAD_ARGS', '缺少 --project：给嘉立创EDA 工程的链接或 UUID')
  const uuid = UUID.test(given) ? given : IN_LINK.exec(given)?.[1]
  if (uuid === undefined) throw new LedgerError('BAD_ARGS', `认不出工程：${given}。在编辑器里打开工程，复制地址栏里带 id= 的链接，或者只给 32 位的工程 UUID；不按名字找`)
  return uuid.toLowerCase()
}

/** 能选的板子：有原理图的。复用模块也混在里面，它的原理图是 CBB Schematic，去掉。problem 是选了也画不了的原因。 */
export function selectable(raw) {
  return raw
    .filter(({ schematic }) => schematic?.type === 'Schematic' && schematic.pages > 0)
    .map(({ name, schematic, pcb }) => ({
      name,
      schematic: { uuid: schematic.uuid, name: schematic.name, pages: schematic.pages },
      ...(pcb?.type === 'PCB' ? { pcb: { uuid: pcb.uuid, name: pcb.name } } : { problem: '这块板子没有 PCB' }),
    }))
}

const redo = again => `改好、保存后带 ${again} 重新运行`
const show = ({ name, schematic, pcb, problem }) => ({ name, schematic: schematic.name, pages: schematic.pages, ...(pcb ? { pcb: pcb.name } : {}), ...(problem ? { problem } : {}) })

/**
 * 命令 `wishproof layout`。返回 state：
 * - needs_board：有几块板子，或者给的板名不对，要用户选；
 * - bound：选定了。already 为 true 时是以前绑定的，这次没有改动；copied 为 true 时副本是这次刚复制的。
 * 同步（layout-sync.js）也用它建新副本：name 是给副本起名用的，known 是原来选的板子，again 是提示里要用户重跑时带的参数。
 */
export async function bindLayout({ dir, project, board: wanted, fresh = false, name = basename(dir), known, again = '--fresh' }, { editor = editorLayout() } = {}) {
  let record = await readRecord(dir)
  if (record !== undefined && record.schematic !== 'user') throw new LedgerError('EXISTS', '这个目录里已经有程序自己画的工程了，换一个新目录')
  const uuid = project === undefined && record !== undefined ? record.source.uuid : projectUuid(project)
  if (record !== undefined && uuid === record.projectUuid) throw new LedgerError('BAD_ARGS', '给的是副本，不是原工程')
  if (record !== undefined && record.source.uuid !== uuid) throw new LedgerError('EXISTS', `这个目录绑定的是另一个工程“${record.source.name}”，换一个新目录`)

  // 重新复制时照旧用原来选的板子，不用再选一次。
  wanted ??= fresh ? record?.board?.name : undefined
  let replaced
  let copied = false
  if (record === undefined || fresh) {
    const contract = await readContract(dir).catch((error) => { if (error.code === 'NO_CONTRACT') return undefined; throw error })
    // 豁免的 drc 只是说 PCB 由用户自己画，没有画过。
    const done = Object.entries(contract?.gates ?? {}).filter(([, item]) => item.status !== 'waived').map(([gate]) => gate)
    if (record === undefined && done.length > 0) throw new LedgerError('EXISTS', '这个目录里的工程已经开工了（契约里有闸门结果），不能改成用户提供原理图，换一个新目录')
    // 开始画板之后换掉副本，画好的板子就对不上了；只过了原理图那几步的可以换，照旧图得出的结论会作废重跑。
    if (record !== undefined && done.some(gate => GATES.indexOf(gate) >= GATES.indexOf('drc'))) throw new LedgerError('STARTED', '已经开始画板了，不能直接换掉副本。原理图改过就带 --sync 重新运行：列出改了什么，只重做受影响的部分')
    replaced = record?.projectName
  }
  if (record === undefined || fresh) {
    const made = await editor.copy({ uuid, name: slug(name) })
    const at = new Date().toISOString()
    // 马上记下来：后面哪一步出错，再运行都接着用这个副本，不会再建一个。
    record = { projectUuid: made.uuid, projectName: made.name, createdAt: at, schematic: 'user', source: { ...made.source, copiedAt: at } }
    await writeRecord(dir, record)
    // 契约里照旧副本得出的结论，读好新副本之前不算数。
    await suspendProvided(dir)
    copied = true
  }

  const base = { source: record.source, copy: { uuid: record.projectUuid, name: record.projectName } }
  const extra = {
    ...(replaced !== undefined ? { replaced, replaced_note: `旧副本 ${replaced} 不再用了，程序不删，要删由用户自己删` } : {}),
    ...(await editor.openByUser(record.source.name) ? { warning: `原工程“${record.source.name}”正开在用户自己的窗口里。副本用的是最后一次保存的版本，程序看不出有没有没保存的改动：请用户确认；有的话保存后带 ${again} 重新运行` } : {}),
  }
  if (record.board !== undefined) {
    if (wanted !== undefined && wanted !== record.board.name) throw new LedgerError('EXISTS', `这个目录已经选定了板子“${record.board.name}”。画另一块板子请换一个新目录`)
    return { state: 'bound', already: true, ...base, board: { name: record.board.name }, ...extra }
  }

  const { boards: raw, loose = [] } = await editor.boards(dir)
  const boards = selectable(raw)
  if (boards.length === 0) throw new LedgerError('NO_BOARD', `工程“${record.source.name}”里没有带原理图的板子${loose.length > 0 ? `；原理图 ${loose.join('、')} 没有挂在板子下面` : ''}。请用户在原工程里建一块板子，放进原理图和 PCB，${redo(again)}`)
  // 文档的 UUID 复制前后不变：用户给板子改了名也认得出是原来那块。
  const same = known !== undefined ? boards.filter(item => item.schematic.uuid === known.schematic) : []
  if (same.length > 0 && wanted !== undefined && wanted !== same[0].name) throw new LedgerError('EXISTS', `这个目录画的是板子“${same[0].name}”，不能换成“${wanted}”。画另一块板子请换一个新目录`)
  const matches = same.length > 0 ? same : wanted === undefined ? boards : boards.filter(item => item.name === wanted)
  if (matches.length !== 1) {
    const rejected = wanted === undefined ? undefined : matches.length === 0 ? `没有叫“${wanted}”的板子` : `有 ${matches.length} 块板子都叫“${wanted}”，分不清。请用户在原工程里改名，${redo(again)}`
    return { state: 'needs_board', ...base, boards: boards.map(show), ...(rejected ? { rejected } : {}), ...extra, hint: '把 boards 列给用户选，不要替用户定；选好后带 --board <板名> 再运行，接着用这个副本。告诉用户不要去改副本' }
  }
  const [chosen] = matches
  if (chosen.problem !== undefined) throw new LedgerError('NO_PCB', `“${chosen.name}”画不了：${chosen.problem}。请用户在原工程里给它新建一个空的 PCB，${redo(again)}`)
  // 开窗口时会话 ID 记进去了，重新读一遍再写，别盖掉。
  await writeRecord(dir, { ...(await readRecord(dir)), board: { name: chosen.name, schematic: chosen.schematic.uuid, pcb: chosen.pcb.uuid } })
  return { state: 'bound', ...base, board: show(chosen), ...extra, ...(copied ? { copied } : {}) }
}
