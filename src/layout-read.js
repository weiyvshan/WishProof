// “只做 Layout”读用户的原理图：核对它能不能拿来画板，把连接关系写进 wish/schematic.json（PCB 那几步照旧读它）。
// 程序不改原理图。问题分两类：
// - 必须停（must_fix）：画不了，或者画出来会和用户的图对不上。由用户在原工程里改，再 --fresh 重新复制；
// - 确认一次就继续（confirm）：用户看过、同意就行。同意记在 wish/layout-read.json，问题没变就不再问。
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inferNetKind } from './circuit-schema.js'
import { editorLayout } from './eda-layout.js'
import { diffNetlist } from './gates/schematic.js'
import { POWER_NET } from './kicad-import.js'
import { bindLayout } from './layout-bind.js'
import { LedgerError } from './ledger.js'
import { footprintFaults } from './package-check.js'
import { suspendProvided, syncProvided } from './user-schematic.js'

const SCHEMATIC = 'schematic.json'
const REPORT = 'layout-read.json'
const inOrder = (a, b) => a.localeCompare(b, 'en', { numeric: true })
const sorted = list => [...new Set(list)].sort(inOrder)
const some = (list, limit = 12) => `${list.slice(0, limit).join('、')}${list.length > limit ? ` 等 ${list.length} 个` : ''}`
const groupBy = (list, key) => { const out = new Map(); for (const item of list) out.set(key(item), [...(out.get(key(item)) ?? []), item]); return out }

// 引脚写成“位号.引脚号”，所以两边都不能带点和空格。用户的位号不一定是字母加数字（如 LED_1、按键1），不强求。
const WORD = /^[\p{L}\p{N}_+-]+$/u
const RULES = { MISSFOOTPRINT: '没有封装', CHECKFLOATPIN: '引脚悬空，也没标“不连接”', SHOWDANDLING: '导线有一头没接东西', ATTRMATCHCODE: '器件属性和料号不匹配' }

// 名字里带着电源，其实是检测、反馈、使能这类信号线，或者差分输入。
const SENSE = /_(?:DET(?:ECT)?|V?SEN(?:SE)?|SNS|ADC|MON|MEAS|FB|EN|PG(?:OOD)?|OK|VALID|FAULT|UVLO|DIV)\d*[+-]?$|^VIN_?[PN]$/u
// 拿不准是不是电源的，列出来问用户。
const MAYBE = /^(?:V\d+V\d+|VM|VS)(?![A-Z])|V(?:DD|CC)(?![A-Z])/iu

/**
 * 网络的种类：power、ground、analog_ground 或 signal。用户的原理图没人写种类，只能按名字认，所以比自己画图时（inferNetKind）认得多。
 * 子图里的网络叫 $1I5\\VCC 这样的名字，只看最后一段；大小写不管。
 */
export function kindOf(name) {
  const last = name.split(/[\\/]/u).pop().toUpperCase()
  if (last === '0V') return 'ground'
  if (SENSE.test(last)) return 'signal'
  if (/^AVSS/u.test(last)) return 'analog_ground'
  if (/^[DP]VSS/u.test(last)) return 'ground'
  if (/^(?:A|D|P|IO|C)V(?:DD|CC)(?![A-Z])/u.test(last)) return 'power'
  return inferNetKind(last)
}

const blankRef = ref => ref === '' || ref.includes('?')
const noFootprint = refs => ({ kind: 'no_footprint', refs, message: `没有封装：${some(refs)}` })

/**
 * 只看图上放着的器件，查位号和封装。要赶在读网表之前：编辑器一读网表就自己把 R?、重复的位号改掉，
 * 副本的位号从此和用户的图对不上，再查也查不出来。placed 见 eda-layout.js。
 */
export function placedProblems(placed) {
  const parts = placed.filter(item => item.type === 'part' && item.pcb)
  const out = []
  const blank = parts.filter(item => blankRef(item.ref))
  if (blank.length > 0) out.push({ kind: 'unnumbered', refs: blank.map(item => item.ref || '（空）'), message: `有 ${blank.length} 个器件没有编号：${some(sorted(blank.map(item => item.ref || '（空）')))}。请给它们编好位号` })
  // 双运放这类分几个单元画的器件，几个单元本来就共用一个位号：单元名是“<器件>.1”“<器件>.2”。同一个单元放了两次，或者器件都不一样，才是重复。
  const repeated = sorted([...groupBy(parts.filter(item => !blankRef(item.ref)), item => item.ref)]
    .filter(([, group]) => new Set(group.map(item => item.unit)).size < group.length || new Set(group.map(item => item.unit.replace(/\.\d+$/u, ''))).size > 1)
    .map(([ref]) => ref))
  if (repeated.length > 0) out.push({ kind: 'duplicate', refs: repeated, message: `位号重复：${some(repeated)}` })
  const bare = sorted(parts.filter(item => item.footprint === '').map(item => item.ref || '（空）'))
  if (bare.length > 0) out.push(noFootprint(bare))
  return out
}

/** 编辑器检查的结果按规则归成一类一条。count 是这条规则报了几处。 */
export function ercItems(erc) {
  return [...groupBy(erc, item => item.rule)].map(([rule, group]) => {
    const where = sorted(group.flatMap(item => (item.primitives ?? []).map(({ designator, name }) => (designator ? `${designator}.${name}` : String(name ?? '')))).filter(Boolean))
    return { kind: 'erc', rule, level: group.some(item => item.type !== 'warn') ? 'error' : 'warn', count: group.length, refs: where, message: `编辑器检查 ${rule}${RULES[rule] ? `（${RULES[rule]}）` : ''}${where.length > 0 ? `：${some(where)}` : ` ${group.length} 处`}` }
  })
}

/** 网表里的器件整理成连接关系：{components, nets, no_connect}。网络名照用户写的，不改大小写。 */
export function toCircuit(components) {
  const nets = new Map()
  const idle = []
  for (const item of components) for (const [number, , net] of item.pins) {
    if (net === '') idle.push(`${item.ref}.${number}`)
    else nets.set(net, [...(nets.get(net) ?? []), `${item.ref}.${number}`])
  }
  return {
    components: components.map(({ ref, lcsc, mpn, value, footprint, bom }) => ({ ref, lcsc, ...(mpn ? { mpn } : {}), ...(value ? { value } : {}), footprint, ...(bom ? {} : { no_bom: true }) })).sort((a, b) => inOrder(a.ref, b.ref)),
    nets: [...nets].map(([name, pins]) => ({ name, kind: kindOf(name), pins: pins.sort(inOrder) })).sort((a, b) => inOrder(a.name, b.name)),
    no_connect: idle.sort(inOrder),
  }
}

/**
 * 把编辑器读回的东西整理成连接关系，并把问题分成两类。
 * read：{placed, footprints: {封装编号: readFootprint 的结果或 {error}}, components: [{key, ref, lcsc, mpn, value, footprint, bom, pins: [[号, 名, 网络]]}], erc,
 *        imported: 导入 PCB 成不成, board: [{ref, pads: [[号, 网络]]}]}
 * 返回 {circuit, mustFix, confirm, summary}，问题都是 {kind, message, refs?}。
 */
export function readCircuit({ placed, components, footprints = {}, erc, imported, board }) {
  const mustFix = []
  const confirm = []
  const stop = (kind, refs, message) => { if (refs.length > 0) mustFix.push({ kind, refs, message }) }
  const ask = (kind, refs, message) => { if (refs.length > 0) confirm.push({ kind, refs, message }) }

  // 图上的位号已经查过（placedProblems），这里查网表里的。
  const parts = placed.filter(item => item.type === 'part')
  const duplicate = sorted([...groupBy(components, item => item.ref)].filter(([, group]) => group.length > 1).map(([ref]) => ref))
  stop('duplicate', duplicate, `位号重复：${some(duplicate)}`)
  // 网表里冒出图上没有的位号：要么是复用模块里的器件，要么是被编辑器改过。
  const known = new Set(parts.map(item => item.ref))
  const unseen = sorted(components.map(item => item.ref).filter(ref => !known.has(ref)))
  if (placed.some(item => item.type === 'block_symbol')) ask('in_block', unseen, `这些器件在复用模块里：${some(unseen)}。模块里面没有编号或重复的位号，编辑器会自己改掉，程序查不出来，请用户对一下位号和原工程是否一致`)
  else stop('renamed', unseen, `网表里的 ${some(unseen)} 在图上找不到，位号可能被编辑器自动改过。请检查位号`)
  if (components.every(item => item.pins.every(pin => pin[2] === ''))) mustFix.push({ kind: 'empty', message: '这块板子的原理图里没有器件，或者器件之间没有任何连线' })

  const odd = sorted(components.flatMap(item => (WORD.test(item.ref) ? item.pins.filter(([number]) => !WORD.test(number)).map(([number]) => `${item.ref} 的引脚“${number}”`) : [`“${item.ref}”`])))
  stop('naming', odd, `位号、引脚号里只能有字母、数字、下划线和加减号：${some(odd)}`)

  const bare = sorted(components.filter(item => item.footprint === '').map(item => item.ref))
  if (bare.length > 0) mustFix.push(noFootprint(bare))

  // 封装本身的毛病：画完板才报，那时已经改不了。自己画图的工程在选型时查，这里没有选型，开工前就查。
  const unread = []
  for (const [id, group] of groupBy(components.filter(item => item.footprintId), item => item.footprintId)) {
    const refs = sorted(group.map(item => item.ref))
    if (footprints[id] === undefined || footprints[id].error !== undefined) { unread.push(...refs); continue }
    for (const { what, then } of footprintFaults(footprints[id])) stop('footprint', refs, `${some(refs)} 的${what}：${then}。请换一个封装，或者在封装里改好（封装 ${group[0].footprint}）`)
  }
  ask('footprint_unread', sorted(unread), `读不到封装的内容：${some(sorted(unread))}。封装丝印太细、焊盘离槽孔太近这两样没有查，要到画完板才知道`)

  // 导进 PCB 之后逐脚对。没有封装的上面已经报过。
  const pads = new Map(board.map(item => [item.ref, item.pads]))
  const lost = sorted(components.map(item => item.ref).filter(ref => !pads.has(ref) && !bare.includes(ref)))
  // 一个都没进去的，是这次导入没成，不是哪个器件有问题。
  const none = !imported && bare.length === 0 && components.every(item => !pads.has(item.ref))
  if (!none) stop('not_imported', lost, `导不进 PCB：${some(lost)}`)
  if (!imported && (none || lost.length === 0) && bare.length === 0) mustFix.push({ kind: 'import_failed', message: '编辑器从原理图导入变更失败，没有说原因。先原样再运行一次；还是这样，就请用户在原工程里手动做一次“从原理图导入变更”，看它报什么' })
  const padless = []
  const crossed = []
  const spare = []
  for (const item of components) {
    const mine = pads.get(item.ref)
    if (mine === undefined) continue
    const nets = groupBy(mine.filter(([number]) => number !== ''), ([number]) => number)
    for (const [number, , net] of item.pins) {
      const found = nets.get(number)
      if (found === undefined) { if (net !== '') padless.push(`${item.ref}.${number}（${net}）`) } else if (found.some(pad => pad[1] !== net)) crossed.push(`${item.ref}.${number}`)
    }
    const drawn = new Set(item.pins.map(([number]) => number))
    const extra = sorted([...nets.keys()].filter(number => !drawn.has(number)))
    if (extra.length > 0) spare.push({ pads: extra.map(number => `${item.ref}.${number}`), text: `${item.ref} 的 ${some(extra, 8)}` })
  }
  stop('no_pad', padless.sort(inOrder), `原理图上接了线的引脚，封装里没有对应的焊盘：${some(padless)}。符号和封装的引脚编号要一致`)
  if (imported) stop('net_mismatch', crossed.sort(inOrder), `导入后焊盘的网络和原理图不一致：${some(crossed)}`)

  // 以下确认一次就继续。
  ask('spare_pads', spare.flatMap(item => item.pads), `封装里有焊盘，原理图上没有对应的引脚，画出来是悬空的：${some(spare.map(item => item.text), 8)}。可能是固定脚；也可能是分单元画的器件漏画了一个单元`)
  const noCode = sorted(components.filter(item => item.bom && item.lcsc === '').map(item => item.ref))
  ask('no_lcsc', noCode, `没有立创 C 编号：${some(noCode)}。照常画板，BOM 里这几行的编号是空的，导出时另附一份清单 self-supplied.csv，由用户自备或不贴`)
  const noBom = sorted(components.filter(item => !item.bom).map(item => item.ref))
  ask('no_bom', noBom, `原理图里设成不进 BOM：${some(noBom)}。照常画板，不贴`)
  const skipped = sorted(parts.filter(item => !item.pcb).map(item => item.ref || '（空）'))
  ask('not_on_board', skipped, `原理图里设成不转到 PCB：${some(skipped)}。不会放到板上，它们的连接不算，BOM 和贴片坐标里也没有`)
  confirm.push(...ercItems(erc))

  const circuit = toCircuit(components)
  const list = wanted => circuit.nets.filter(net => wanted(net)).map(net => net.name)
  const maybe = list(net => net.kind === 'signal' && net.pins.length > 1 && [POWER_NET, MAYBE].some(rule => rule.test(net.name.split(/[\\/]/u).pop())))
  return { circuit, mustFix, confirm, summary: { components: circuit.components.length, nets: circuit.nets.length, power: list(net => net.kind === 'power'), ground: list(net => net.kind.endsWith('ground')), ...(maybe.length > 0 ? { maybe_power: maybe } : {}) } }
}

/** 连接关系换成 diffNetlist 要的样子。 */
export function asNetlist({ components, nets, no_connect: idle }) {
  const pins = new Map(components.map(item => [item.ref, {}]))
  // 副本里的位号可能被改成带点的（R1.A），从后往前找认得的位号来切。
  const put = (pin, net) => { let cut = pin.lastIndexOf('.'); while (cut > 0 && !pins.has(pin.slice(0, cut))) cut = pin.lastIndexOf('.', cut - 1); pins.get(pin.slice(0, cut))[pin.slice(cut + 1)] = net }
  for (const net of nets) for (const pin of net.pins) put(pin, net.name)
  for (const pin of idle) put(pin, '')
  return components.map(({ ref, lcsc }) => ({ ref, lcsc, pins: pins.get(ref) }))
}

const FIELDS = { footprint: '封装', mpn: '型号', value: '数值', no_bom: '进不进 BOM' }
/** 两份连接关系差在哪，一条一句，没有差别时是空的。自动命名的网络（$ 开头）只是名字变了不算。 */
export function circuitChanges(before, after) {
  const [old, fresh] = [asNetlist(before), asNetlist(after)]
  const { components: { added, removed, changed }, nets } = diffNetlist(old, fresh)
  // 没接线的引脚多了少了，网络上看不出来。
  const pinsOf = new Map(fresh.map(item => [item.ref, Object.keys(item.pins).sort().join(' ')]))
  const pins = old.filter(item => pinsOf.has(item.ref) && pinsOf.get(item.ref) !== Object.keys(item.pins).sort().join(' ')).map(item => `${item.ref} 的引脚变了`)
  const now = new Map(after.components.map(item => [item.ref, item]))
  const fields = before.components.flatMap(old => Object.entries(FIELDS).filter(([key]) => now.has(old.ref) && old[key] !== now.get(old.ref)[key]).map(([, name]) => `${old.ref} 的${name}变了`))
  return [...added.map(item => `多了 ${item.ref}`), ...removed.map(item => `少了 ${item.ref}`), ...changed.map(item => `${item.ref} 换了料`), ...fields, ...pins, ...nets.map(net => `网络 ${net.was ? `${net.was}（现在叫 ${net.name}）` : net.name} 变了`)]
}

/**
 * 板上焊盘的网络和连接关系差在哪，一条一句。板子每次都从副本现在的原理图导入，副本被人改过，只有这里看得出来。
 * parts：{位号: {ref, footprint?, pads: [{number, net}]}}。封装里多出来的焊盘不管。footprints：读原理图时板上的封装名 {位号: 名字}。
 */
export function boardChanges(circuit, parts, footprints = {}) {
  const want = asNetlist(circuit)
  const placed = new Map(Object.values(parts).map(part => [part.ref, part]))
  const clash = []
  const got = want.filter(item => placed.has(item.ref)).map(({ ref, lcsc, pins }) => ({ ref, lcsc, pins: Object.fromEntries(Object.keys(pins).map((number) => {
    const nets = [...new Set(placed.get(ref).pads.filter(pad => pad.number === number).map(pad => pad.net))]
    if (nets.length > 1) clash.push(`${ref}.${number} 的几个焊盘接了不同的网络`)
    return [number, nets[0] ?? '']
  })) }))
  const known = new Set(want.map(item => item.ref))
  const swapped = [...placed.values()].filter(({ ref, footprint }) => footprint && footprints[ref] && footprint !== footprints[ref]).map(({ ref }) => `${ref} 的封装变了`)
  const { components: { removed }, nets } = diffNetlist(want, got)
  return [...removed.map(item => `板上没有 ${item.ref}`), ...[...placed.keys()].filter(ref => !known.has(ref)).map(ref => `板上多了 ${ref}`), ...swapped, ...clash, ...nets.map(net => `网络 ${net.was ? `${net.was}（现在叫 ${net.name}）` : net.name} 变了：${[...net.added.map(pin => `多了 ${pin}`), ...net.removed.map(pin => `少了 ${pin}`)].slice(0, 6).join('、')}`)]
}

const readJson = async (dir, name) => { const raw = await readFile(join(dir, 'wish', name), 'utf8').catch(() => undefined); return raw === undefined ? undefined : JSON.parse(raw) }
async function writeJson(dir, name, value) {
  await mkdir(join(dir, 'wish'), { recursive: true })
  await writeFile(join(dir, 'wish', name), `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

const short = ({ refs, ...item }) => item

/**
 * 命令 `wishproof layout`：绑定（见 layout-bind.js），再读原理图。在绑定的几种 state 之外返回：
 * - must_fix：原理图要用户先改；
 * - needs_confirm：列给用户看，同意后带 --confirm "<用户原话>" 再运行；
 * - ready：连接关系写好了。
 */
export async function runLayout({ confirm: words, ...args }, { editor = editorLayout() } = {}) {
  const given = words?.trim()
  if (given === '') throw new LedgerError('BAD_ARGS', '--confirm 要写用户同意的原话')
  const { state, already, copied, ...bound } = await bindLayout(args, { editor })
  if (state !== 'bound') return { state, ...bound }

  const { dir } = args
  const before = await readJson(dir, SCHEMATIC)
  const placed = await editor.placed(dir)
  const early = placedProblems(placed)
  // 位号不对就不读网表，也就还没有连接关系；别的问题等用户改好再查。
  const got = early.length > 0 ? undefined : { placed, ...(await editor.netlist(dir)), ...(await editor.board(dir)) }
  const { circuit, mustFix, confirm, summary } = got === undefined ? { mustFix: early, confirm: [], summary: { components: placed.filter(item => item.type === 'part' && item.pcb).length, note: '还没有读网表：先改好这些，别的问题下一次再查' } } : readCircuit(got)
  // 同一个副本，连接关系却和上次读的不一样：有人改了副本里的原理图。以原工程为准，不能悄悄照着改过的画。
  // 没读好就停下来的那几次也留着底（layout-read.json 里的 circuit），用户在副本里改了照样看得出来。
  const last = await readJson(dir, REPORT)
  const again = before?.source === 'user' && before.project.uuid === bound.copy.uuid
  const seen = last?.project?.uuid === bound.copy.uuid
  const base = again ? before.circuit : seen ? last.circuit : undefined
  // 没读好：上次的连接关系先不能用。同一个副本的留着做对比，标上 pending；上一个副本留下的删掉。契约也记一笔。
  const hold = async () => {
    if (again) await writeJson(dir, SCHEMATIC, { ...before, pending: true })
    else if (before?.source === 'user') await rm(join(dir, 'wish', SCHEMATIC))
    await suspendProvided(dir)
  }
  // 上次必须停的问题，同一个副本里却没有了：是在副本里改的，原工程还没改。
  // 编辑器偶尔导入失败、读不到封装，那次报的和这次没法核对的不能拿来说用户改过。
  const IMPORTING = ['import_failed', 'not_imported', 'no_pad', 'net_mismatch']
  const unsure = old => (IMPORTING.includes(old.kind) && (last.imported === false || got?.imported === false)) || (old.kind === 'footprint' && confirm.some(item => item.kind === 'footprint_unread'))
  // 读好过一次的不看这个：下面拿核对过的那份逐项比，副本改坏了又改回来照样能过。
  const gone = seen && !again ? (last.must_fix ?? []).filter(old => old.kind !== 'import_failed' && !unsure(old) && !mustFix.some(item => item.kind === old.kind)) : []
  if (gone.length > 0) {
    await hold()
    throw new LedgerError('COPY_CHANGED', `上次要改的问题（${gone.map(item => item.message).join('；')}）在副本“${bound.copy.name}”里没有了，说明改的是副本。原理图以原工程为准：在原工程里照样改好、保存后带 --fresh 重新运行`)
  }
  if (circuit !== undefined && base !== undefined) {
    const what = circuitChanges(base, circuit)
    if (what.length > 0) {
      await hold()
      throw new LedgerError('COPY_CHANGED', `副本“${bound.copy.name}”里的原理图被改过：${some(what)}。原理图以原工程为准：问用户是谁改的；想要这些改动，就在原工程里照样改好、保存后带 --fresh 重新运行；不想要，就在副本里撤销、保存后再运行一次`)
    }
  }

  const digest = createHash('sha256').update(JSON.stringify(confirm)).digest('hex').slice(0, 16)
  const at = new Date().toISOString()
  // 只有上次列给用户看过的、一字没变的问题，才收这句同意。
  let accepted = last?.accepted?.digest === digest ? last.accepted : undefined
  if (accepted === undefined && given !== undefined && confirm.length > 0 && mustFix.length === 0 && last?.digest === digest) accepted = { digest, words: given, at }
  await writeJson(dir, REPORT, { at, project: bound.copy, board: bound.board.name, ...(got ? { imported: got.imported } : {}), digest, must_fix: mustFix, confirm, ...(accepted ?? last?.accepted ? { accepted: accepted ?? last.accepted } : {}), summary, ...(base ?? circuit ? { circuit: base ?? circuit } : {}) })

  const file = `wish/${REPORT}`
  // 副本不是这次复制的，又没有底稿可比：这段时间有没有人改过它，看不出来。
  if (circuit !== undefined && base === undefined && !copied) bound.warning = [bound.warning, `副本是 ${bound.source.copiedAt} 复制的，这次才第一次读，中间有没有被改过程序看不出来：请用户确认没有动过副本，动过就带 --fresh 重新运行`].filter(Boolean).join('。')
  const waiting = mustFix.length > 0 || (confirm.length > 0 && accepted === undefined)
  if (waiting) {
    await hold()
    return mustFix.length > 0
      ? { state: 'must_fix', ...bound, summary, problems: mustFix.map(short), ...(confirm.length > 0 ? { also: confirm.map(short) } : {}), file, hint: '原理图要用户先改，程序不改它。把 problems 列给用户，在原工程（不是副本）里改好、保存后带 --fresh 重新运行。also 里的不影响画板，可以顺便告诉用户' }
      : { state: 'needs_confirm', ...bound, summary, confirm: confirm.map(short), file, ...(given !== undefined ? { rejected: '这些问题还没有列给用户看过，或者和上次列的不一样，这句同意不算数' } : {}), hint: '把 confirm 逐条列给用户，不要替用户答应。用户同意就带 --confirm "<用户的原话>" 再运行；用户要改就在原工程里改好、保存后带 --fresh 重新运行' }
  }
  // 同一个副本再读一遍、连接没变：沿用原来那份。自动命名的网络名字可能变，换掉会让照它得出的结论白白作废。
  await writeJson(dir, SCHEMATIC, { source: 'user', at, project: bound.copy, board: bound.board.name, circuit: base ?? circuit, board_footprints: Object.fromEntries(got.board.filter(item => item.footprint).map(item => [item.ref, item.footprint])), confirmed: confirm, ...(accepted ? { accepted } : {}) })
  await syncProvided(dir)
  return { state: 'ready', ...bound, summary, file: `wish/${SCHEMATIC}`, ...(accepted ? { accepted: accepted.words } : {}) }
}
