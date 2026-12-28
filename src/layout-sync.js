// “只做 Layout”的同步：用户在原工程里改过原理图，重新复制一份，看出改了什么，只重做受影响的部分。
//
// 新副本先在 wish/sync/ 里当成一个单独的工程走一遍 layout（复制、读、确认、清空 PCB），全部读好才换上去：
// 中途停下、出错，旧副本、契约和画好的板都不受影响。旧副本不删，由用户删。
import { existsSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { EdaError } from './eda.js'
import { editorLayout } from './eda-layout.js'
import { readRecord, writeRecord } from './eda-schematic.js'
import { filmed } from './film.js'
import { modelsBackup } from './film-backup.js'
import { readJson, writeWish } from './json-file.js'
import { circuitChanges, placedProblems, runLayout, toCircuit } from './layout-read.js'
import { LedgerError, PROVIDED_GATES, runLedger } from './ledger.js'
import { skillGuide } from './skill-guide.js'
import { SWAP_JSON, contractOf, suspendProvided, syncProvided, uncoveredPower } from './user-schematic.js'

const STAGE = 'wish/sync'
const UNUSED = 'unused 里是比对时建的、用不上的副本，程序不删，告诉用户可以自己删'
const some = (list, limit = 8) => `${list.slice(0, limit).join('；')}${list.length > limit ? ` 等 ${list.length} 处` : ''}`

/** 命令 `wishproof layout`：带 sync 的走同步，其余的照常绑定和读原理图。 */
export async function openLayout(args, options) {
  const { dir, ...given } = args
  // 换副本以后就碰不到旧副本了：上次拍空板没还原好的，先还原
  if (existsSync(modelsBackup(dir))) throw new LedgerError('NOT_READY', '上次补拍空板时中断了，板上器件的 3D 模型还没有还原：先跑一次 wishproof film，它会先还原，再来同步或重读原理图')
  return filmed('layout', dir, { renews: args.sync === true, given: Object.fromEntries(Object.entries(given).filter(([key, value]) => key !== 'again' && value !== undefined && value !== false)) }, () => open(args, options))
}

async function open({ sync = false, ...args }, options) {
  // 上次同步换到一半断了的，不管这次要做什么，先接着换完。
  const swap = await readJson(args.dir, SWAP_JSON)
  const result = swap !== undefined ? await finishSwap(args.dir, swap) : await (sync ? syncLayout(args, options) : runLayout(args, options))
  return { ...result, guide: skillGuide('layout') }
}

/**
 * 旧副本里的原理图有没有被人改过。改了也不带过来，但要让用户知道；读不到时说明原因。返回零条或一条要确认的。
 */
async function copyEdits(dir, saved, editor) {
  const name = saved.project.name
  let what
  try {
    const placed = await editor.placed(dir)
    const broken = placedProblems(placed).map(item => item.message)
    what = broken.length > 0 ? broken : circuitChanges(saved.circuit, toCircuit((await editor.netlist(dir)).components))
  } catch (error) {
    if (!(error instanceof EdaError)) throw error
    return [{ kind: 'old_copy_unread', refs: [], message: `旧副本“${name}”读不到（${error.message}），没法核对有没有人改过它。同步以原工程为准，旧副本里的改动不会带过来` }]
  }
  return what.length === 0 ? [] : [{ kind: 'old_copy_edited', refs: [], message: `旧副本“${name}”里的原理图被人改过：${some(what)}。同步以原工程为准，这些改动不会带过来；想要的就在原工程里照样改好、保存后重新同步` }]
}

/** 新旧两次读到的差在哪，一条一句。封装名没变、焊盘或槽孔改了的也算。 */
function changesOf(old, fresh) {
  const names = new Map(old.circuit.components.map(item => [item.ref, item.footprint]))
  const redrawn = fresh.circuit.components.filter(({ ref, footprint }) => names.get(ref) === footprint && old.footprint_digests?.[ref] !== undefined && fresh.footprint_digests?.[ref] !== undefined && old.footprint_digests[ref] !== fresh.footprint_digests[ref]).map(({ ref }) => `${ref} 的封装内容改过`)
  const kinds = new Map(old.circuit.nets.map(net => [net.name, net.kind]))
  const regarded = fresh.circuit.nets.filter(net => kinds.has(net.name) && kinds.get(net.name) !== net.kind).map(net => `网络 ${net.name} 的种类变了（${kinds.get(net.name)} → ${net.kind}）`)
  return [...circuitChanges(old.circuit, fresh.circuit), ...redrawn, ...regarded]
}

/**
 * 命令 `wishproof layout --sync`。返回 state：
 * - needs_board、must_fix、needs_confirm：和 layout 一样，还没换上去；用户同意后带 --sync --confirm 再运行，接着用这个新副本；
 * - unchanged：原理图没有变，照旧用原来的副本；
 * - synced：换上新副本，开了新版本，从 erc 起重跑。
 */
export async function syncLayout({ dir, project, board, confirm, kinds, fresh = false }, { editor = editorLayout() } = {}) {
  if (project !== undefined || fresh) throw new LedgerError('BAD_ARGS', '--sync 用的是绑定时的那个原工程，不和 --project、--fresh 一起用')
  const record = await readRecord(dir)
  if (record?.schematic !== 'user') throw new LedgerError('BAD_ARGS', '这个目录没有绑定用户的工程：先用 --project 绑定')
  const old = await readJson(dir, 'wish/schematic.json')
  if (record.board === undefined || old?.source !== 'user' || old.project.uuid !== record.projectUuid) throw new LedgerError('BAD_ARGS', '原理图还没有读好过，谈不上同步：不带 --sync 运行 wishproof layout；原工程改过就带 --fresh')
  const report = await readJson(dir, 'wish/layout-read.json')

  const stage = join(dir, STAGE)
  // 带着用户的回答来的，接着用刚才那个新副本；否则用户可能又改过原工程，重新复制。上次停在必须改的问题上，也要重新复制才看得到改好的。
  const begun = await readJson(stage, 'wish/sync.json')
  const stuck = ((await readJson(stage, 'wish/layout-read.json'))?.must_fix ?? []).length > 0
  const resumed = begun?.from === record.projectUuid && !stuck && (confirm !== undefined || board !== undefined)
  let { edits, unused = [] } = begun ?? {}
  if (!resumed) {
    const wasted = (await readRecord(stage))?.projectName
    unused = [...unused, ...(wasted ? [wasted] : [])]
    edits = await copyEdits(dir, old, editor)
    await rm(stage, { recursive: true, force: true })
    await mkdir(stage, { recursive: true })
    await writeWish(stage, 'sync.json', { from: record.projectUuid, at: new Date().toISOString(), edits, unused })
  }
  const carry = { confirmed: old.confirmed ?? [], accepted: old.accepted ?? { words: '' }, kinds: report?.kinds, extra: edits }
  const result = await runLayout({
    dir: stage, project: record.source.uuid, name: basename(dir), known: record.board, again: '--sync',
    ...(board !== undefined ? { board } : {}), ...(confirm !== undefined ? { confirm } : {}), ...(kinds !== undefined ? { kinds } : {}),
  }, { editor, carry })
  if (result.state !== 'ready') return { ...result, ...(result.file ? { file: `${STAGE}/${result.file}` } : {}), sync_note: '同步还没有完成，旧副本和画好的板都没有动。再运行时都要带 --sync' }

  const next = await readJson(stage, 'wish/schematic.json')
  const changes = changesOf(old, next)
  const fresher = await readRecord(stage)
  const warning = result.warning === undefined ? {} : { warning: result.warning }
  if (changes.length === 0 && edits.length === 0 && !old.pending) {
    await writeRecord(dir, { ...(await readRecord(dir)), source: { ...record.source, checkedAt: fresher.source.copiedAt } })
    await rm(stage, { recursive: true, force: true })
    return { state: 'unchanged', source: fresher.source, copy: { uuid: record.projectUuid, name: record.projectName }, ...warning, unused: [...unused, fresher.projectName], hint: `原工程保存过的原理图和上次读的一样，照旧用原来的副本，用 run 接着做。${UNUSED}。用户说改过却没看出来的，请他在原工程里保存了再同步` }
  }

  // 先把要做的事记下来再换：中途断了，下次运行 layout 照着它接着做完；这期间契约不算可以交付，run 也不往下走。
  const contract = await contractOf(dir)
  await suspendProvided(dir)
  const swap = {
    at: new Date().toISOString(), from: { uuid: record.projectUuid, name: record.projectName }, to: { uuid: fresher.projectUuid, name: fresher.projectName },
    before: contract?.revision ?? 0, replaced: [...(record.replaced ?? []), record.projectName], changes, edits, unused, ...warning, board: result.board, summary: result.summary,
  }
  await writeWish(stage, 'swap.json', swap)
  return finishSwap(dir, swap)
}

/** 换上 wish/sync/ 里读好的新副本，开新版本。每一步重做一遍结果都一样，中途断了可以从头再来。 */
async function finishSwap(dir, { from, to, before, replaced, changes, edits, unused, warning, board, summary, at }) {
  const stage = join(dir, STAGE)
  const { sessionId: _, ...bound } = await readRecord(stage)
  await writeRecord(dir, { ...bound, replaced })
  const next = await readJson(stage, 'wish/schematic.json')
  await writeWish(dir, 'layout-read.json', await readJson(stage, 'wish/layout-read.json'))
  await writeWish(dir, 'schematic.json', next)
  let contract = await contractOf(dir)
  const started = Object.keys(contract?.gates ?? {}).some(gate => !PROVIDED_GATES.includes(gate))
  if (started && contract.revision === before) {
    await runLedger('revise', { project_dir: dir, reason: `原理图改过，重新同步：${changes.length > 0 ? some(changes, 20) : '连接没有变，换掉被改过的旧副本'}`, affects: ['erc', 'drc'] })
    contract = await contractOf(dir)
  }
  const file = `wish/sync-r${contract?.revision ?? 0}.json`
  await writeWish(dir, file.slice('wish/'.length), { at, from, to, changes, edits })
  await rm(stage, { recursive: true, force: true })
  await syncProvided(dir)
  const uncovered = contract === undefined ? [] : uncoveredPower(next.circuit, Object.values(contract.items))
  return {
    state: 'synced',
    ...(started ? { revision: contract.revision } : {}),
    source: bound.source, copy: to, board, changes, file, summary, ...(warning ? { warning } : {}),
    replaced: from.name, replaced_note: `旧副本 ${from.name} 留着，里面还是以前画的板；手工在上面改过的走线、摆放不会带过来。不要了由用户自己删`,
    ...(unused.length > 0 ? { unused, unused_note: UNUSED } : {}),
    ...(uncovered.length > 0 ? { needs_current: uncovered, needs_current_note: '这些电源网络在契约里没有写最大电流：问用户，或按手册估了请用户确认，用 contract upsert 各写一条 electrical 约束，加上 "scope":"drc"' } : {}),
    hint: `把 changes 念给用户核对。${started ? '用 run 接着做：摆放和布线都带着上一版的，没受影响的照用，只改受影响的部分' : '用 run 接着做'}`,
  }
}
