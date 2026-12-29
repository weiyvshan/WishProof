// 命令 wishproof recheck：用户在编辑器里手工改过板子之后，把现在的板再查一遍。只读板子，不改、不保存。
// - errors：没连通、间距不够、线太细、和契约不符、编辑器 DRC 报错。做出来就是废板，要明确告诉用户；
// - suggestions：碎弯、铜皮细颈、电容离得远这类，列出来由用户决定；
// - 和程序画的不一样本身不算错。没有错误的，把现在的板记成新的基准，以后从它接着改。
import { EdaError } from './eda.js'
import { editorLayout } from './eda-layout.js'
import { editorPcb, toBoard, toParts } from './eda-pcb.js'
import { agreeOverwrite, boardState, handEdits, readSaved, saveState } from './board-state.js'
import { filmed } from './film.js'
import { fixedPlaces, holePads } from './fixed.js'
import { boardNets, describe, layerCount, readBack, smallLoads } from './gates/pcb.js'
import { readJson, writeWish } from './json-file.js'
import { circuitChanges, placedProblems, toCircuit } from './layout-read.js'
import { LedgerError, readContract, runLedger } from './ledger.js'
import { boardOutline } from './outline.js'
import { adoptPlan, unadoptable } from './pcb-adopt.js'
import { PCB_RULES, checkBoard, copperLayers, issueKey, resolvePlan } from './pcb-check.js'
import { checkPours } from './pcb-pour.js'
import { netPads } from './pcb-previous.js'
import { tidyTracks } from './pcb-tidy.js'
import { skillGuide } from './skill-guide.js'
import { boardSides } from './sides.js'
import { userSchematic } from './user-schematic.js'

// 做出来就不能用，或者和契约不符的；其余的都是建议。
const ERRORS = new Set([
  'unrouted', 'clearance', 'width', 'power_width', 'via_size', 'pad_edge', 'track_edge', 'via_edge', 'keepout', 'keepout_missing', 'slot', 'slot_pad', 'body_overlap',
  'no_outline', 'outline_shape', 'board_size', 'hole_missing', 'hole_size', 'hole_plated', 'hole_net', 'hole_extra', 'hole_body', 'copy_changed',
  'port_unassigned', 'port_facing', 'port_position', 'port_side', 'side_not_allowed', 'side_zone', 'zone_missing', 'pour_edge', 'pour_in_keepout', 'pour_empty',
])

// 和契约对不上的。正要重画时（改过版、drc 退回了）本来就对不上，不算用户改错。
const WANTED = new Set(['board_size', 'outline_shape', 'hole_missing', 'hole_size', 'hole_plated', 'hole_net', 'hole_extra', 'port_unassigned', 'port_facing', 'port_position', 'port_side', 'side_not_allowed', 'side_zone', 'zone_missing', 'keepout_missing', 'copy_changed'])

const unique = list => [...new Set(list)]
const wrap = async (doing, work) => {
  try { return await work() } catch (error) {
    if (error instanceof EdaError) throw new LedgerError('EDITOR', `${doing}时${error.message}`)
    throw error
  }
}

/** 副本里的原理图和读好的那份差在哪；程序自己画原理图的工程不看。 */
async function schematicChanges(dir, user, layout) {
  if (user === undefined) return []
  const placed = await layout.placed(dir)
  const broken = placedProblems(placed).map(item => item.message)
  return broken.length > 0 ? broken : circuitChanges(user.circuit, toCircuit((await layout.netlist(dir)).components))
}

/**
 * 查一遍现在的板。返回 {state: 'clean' | 'errors', changes, errors, suggestions, schematic_changes?, adopted, …}，
 * 另带 plan、board、contract 给导出用。没有错误的顺手记成新的基准，并更新 geometry 的结论。
 */
export async function examine({ dir }, { editor = editorPcb(), layout = editorLayout(), rules = PCB_RULES } = {}) {
  const contract = await readContract(dir)
  const { revision } = contract
  const record = await readJson(dir, 'wish/pcb.json')
  if (record?.plan?.components === undefined || record.plan.tracks === undefined) throw new LedgerError('NOT_READY', '这个工程还没有画过板子，没有可查的')
  const saved = await readSaved(dir)
  const { drc, geometry } = contract.gates
  // 画完了的，和画过、正要重画的都能查；一次都没画成过的没有可查的。
  const settled = drc?.revision === revision && drc.status === 'pass' && drc.redo === undefined
  if (!settled && saved?.state === undefined) throw new LedgerError('NOT_READY', '板子还没有画完：先用 run 接着做')
  const user = await userSchematic(dir)
  if (user?.ready === false) throw new LedgerError('NOT_READY', user.reason)

  const drawnOn = await wrap('读副本里的原理图', () => schematicChanges(dir, user, layout))
  const actual = await wrap('读板子', () => editor.inspect(dir))
  const schematic = await readJson(dir, 'wish/schematic.json')
  const now = boardState(actual)
  const changes = saved?.state === undefined ? ['没有上次画完时的记录，看不出改过哪里'] : handEdits(saved.state, now)

  // 照现在的板写一份计划，再拿它核对：和原来的计划不一样不算错。
  const { shape, size } = boardOutline(contract)
  const plain = toBoard(actual, { shape })
  const [ox, oy] = plain.origin
  const texts = (actual.copper.texts ?? []).filter(text => text.layer === 3).map(text => ({ text: text.text, x: text.x - ox, y: text.y - oy, rotation: ((Math.round(text.rotation) % 360) + 360) % 360, size: text.size }))
  const plan = adoptPlan(record.plan, plain, texts)
  const light = await smallLoads(dir, schematic)
  const { board, issues } = readBack(actual, { plan, contract, schematic, light, rules })
  if (board.width !== undefined) issues.push(...checkPours(board, { rules }))

  // 有没有连通以编辑器的飞线为准：手工画的线头不一定正好在焊盘中心，本地会当成没接上。
  const ratlines = actual.ratlines.total
  const joined = issue => issue.kind === 'unrouted' && ratlines === 0
  const own = issues.filter(issue => !joined(issue) && (settled || !WANTED.has(issue.kind)) && !(issue.kind === 'copy_changed' && drawnOn.length > 0))
  // 原理图改过、板子还没更新时，编辑器必报一条网表不一致：已经写在 schematic_changes 里，不重复当成板子的错
  const violations = actual.drc.violations.filter(item => drawnOn.length === 0 || item.errorType !== 'Netlist Error')
  const violated = actual.drc.totalCount - (actual.drc.violations.length - violations.length)
  const stale = violations.some(item => [item.obj1Type, item.obj2Type].some(type => /Copper Region/iu.test(type ?? '')))
  const errors = unique([
    ...(actual.drc.failedItems > 0 || actual.drc.state === 'incomplete' ? [`编辑器 DRC 有 ${actual.drc.failedItems} 条规则没检查成，结果不完整`] : []),
    ...(violated > 0 ? [`编辑器 DRC 有 ${violated} 项违规：${violations.slice(0, 8).map(describe).join('；')}${stale ? '。里面有覆铜（Copper Region）的：多半是挪了东西以后没有重建覆铜，在编辑器里重建全部覆铜、保存，再查一次' : ''}`] : actual.drc.totalCount === 0 && actual.drc.state !== 'passed' && actual.drc.state !== 'incomplete' ? [`编辑器 DRC 的状态是 ${actual.drc.state}`] : []),
    ...(ratlines > 0 ? [`有 ${ratlines} 处没连通：${unique(actual.ratlines.items.map(item => item.net)).slice(0, 8).join('、')}`] : []),
    ...own.filter(issue => ERRORS.has(issue.kind)).map(issue => issue.message),
  ])
  const tidied = tidyTracks(plan.tracks, board, { rules })
  const excess = tidied.before - tidied.after
  const suggestions = unique([
    ...own.filter(issue => !ERRORS.has(issue.kind)).map(issue => issue.message),
    ...(excess >= Math.max(10, tidied.before * 0.1) ? [`走线有 ${excess} 段是多余的小弯，拉直以后更干净`] : []),
  ])

  // 写不写得回计划：照新计划展开一遍，和画板前的核对走同一条路。
  const parts = toParts(actual.components)
  const nets = boardNets(parts, schematic?.circuit)
  const places = fixedPlaces(contract, rules)
  const resolved = resolvePlan(plan, parts, nets, { layers: copperLayers(layerCount(contract) ?? 2), mounts: holePads(places.holes, nets).pads })
  const blocked = unadoptable(saved?.state, now, plain, actual.copper, resolved.problems)
  const clean = errors.length === 0 && drawnOn.length === 0
  const edited = changes.length > 0
  const adopted = clean && edited && blocked.length === 0
  if (adopted) {
    const at = new Date().toISOString()
    // 用户的画法里规则不认可的地方是他有意的：记下来，以后重交这些线不再为它们退回。
    if (resolved.board.region === undefined && shape !== undefined) resolved.board.region = board.region
    const accepted = unique([...checkBoard(resolved.board, { rules, nets, waived: boardSides(contract, size).waived, light }), ...own].map(issueKey))
    await writeWish(dir, 'pcb.json', { ...record, revision, at, plan, nets: netPads(resolved.board), hand: { at, changes, accepted, excess }, ...(plan.texts ? { drawnTexts: plan.texts.map(({ text, x, y }) => ({ text: text.trim(), x, y })) } : {}) })
    const placement = await readJson(dir, 'wish/pcb-placement.json')
    if (placement !== undefined) await writeWish(dir, 'pcb-placement.json', { ...placement, at, board: plan.board, components: plan.components, ...(plan.texts ? { texts: plan.texts } : {}) })
    await saveState(dir, revision, actual)
  }
  const evidence = `wish/recheck-r${revision}.json`
  const result = { state: clean ? 'clean' : 'errors', revision, ...(actual.project?.user ? { in_user_window: true } : {}), changes, errors, suggestions, ...(drawnOn.length > 0 ? { schematic_changes: drawnOn } : {}), adopted, ...(edited && clean && blocked.length > 0 ? { not_adopted: blocked } : {}), evidence }
  await writeWish(dir, evidence.slice('wish/'.length), { at: new Date().toISOString(), drc: actual.drc, ratlines: actual.ratlines, ...result })
  // 板子变了，geometry 上次的结论对的是旧板。正要重画的不登记，画完自然会查。
  if (settled && (errors.length > 0 || edited || geometry?.status !== 'pass' || geometry.revision !== revision)) {
    await runLedger('gate', { project_dir: dir, gate: 'geometry', status: errors.length > 0 ? 'fail' : 'pass', evidence, by: 'program', note: errors.length > 0 ? `用户改过的板查出 ${errors.length} 项错误：${errors.slice(0, 3).join('；')}` : `用户改过的板重新查过，没有错误${suggestions.length > 0 ? `，有 ${suggestions.length} 条建议` : ''}` })
  }
  return { ...result, plan, board, contract }
}

const hintOf = ({ state, in_user_window: live, changes, errors, suggestions, schematic_changes: drawn, adopted, not_adopted: blocked }) => [
  drawn ? '副本里的原理图改过，和板子对不上：把 schematic_changes 告诉用户，由他定要不要更新板子。要更新就运行 wishproof layout --dir <目录>，只重做受影响的部分' : '',
  errors.length > 0 ? '把 errors 逐条告诉用户，用大白话说明在哪、有什么后果。程序不改用户的板：由用户自己改好再查，或者用户明确要你改才动手' : '',
  suggestions.length > 0 ? 'suggestions 是建议，挑要紧的告诉用户，改不改由他定' : '',
  adopted ? '没有错误，现在的板已经记成新的基准，以后改别处会从它接着改' : '',
  blocked ? '没有错误，但 not_adopted 里的改动程序写不回计划：板子可以照常导出；以后要是让程序重画，这些改动会丢，到时会先停下来问' : '',
  live && changes.length > 0 ? '板子是在用户开着的窗口里查的，没保存的改动也算在内：提醒他保存' : '',
  state === 'clean' && changes.length === 0 ? '板子和上次画完时一样，没有错误' : '',
].filter(Boolean).join('。')

/**
 * 命令 `wishproof recheck`。overwrite 是用户同意盖掉手工改动的原话：不查板子，只记下来，之后 run 才会重画。
 */
export async function recheckBoard({ dir, overwrite }, { editor = editorPcb(), layout = editorLayout(), rules } = {}) {
  const words = overwrite?.trim()
  if (words === '') throw new LedgerError('BAD_ARGS', '--overwrite 要写用户同意盖掉手工改动的原话')
  return filmed('recheck', dir, { given: overwrite === undefined ? {} : { overwrite } }, async () => {
    try {
      if (words !== undefined) {
        const actual = await wrap('读板子', () => editor.state(dir))
        const saved = await readSaved(dir)
        const changes = handEdits(saved?.state, boardState(actual))
        if (changes.length === 0) return { state: 'unchanged', hint: '板子没有手工改过，不用盖，直接用 run' }
        await agreeOverwrite(dir, words, actual)
        return { state: 'overwrite_agreed', changes, hint: '记下来了：用 run 重画会盖掉这些改动。板子还没有动；在那之前用户又改了的话会重新问' }
      }
      const { plan: _, board: __, contract: ___, ...result } = await examine({ dir }, { editor, layout, rules })
      return { ...result, hint: hintOf(result), guide: skillGuide('recheck') }
    } finally {
      await layout.release?.()
      await editor.release?.()
    }
  })
}
