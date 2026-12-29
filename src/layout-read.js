// “只做 Layout”读用户的原理图：核对它能不能拿来画板，把连接关系写进 wish/schematic.json（PCB 那几步照旧读它）。
// 程序不改原理图。问题分两类：
// - 必须停（must_fix）：画不了，或者画出来会和用户的图对不上。由用户在副本里改好、保存，再读一次；
// - 确认一次就继续（confirm）：用户看过、同意就行。同意记在 wish/layout-read.json，问题没变就不再问。
// 复制之后只认副本，不再看原工程。用户在副本里改过原理图的，再读一次就更新，只重做受影响的部分。
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { inferNetKind, NET_KINDS } from './circuit-schema.js'
import { editorLayout } from './eda-layout.js'
import { diffNetlist } from './gates/schematic.js'
import { readJson, writeWish } from './json-file.js'
import { POWER_NET } from './kicad-import.js'
import { bindLayout } from './layout-bind.js'
import { LedgerError, PROVIDED_GATES, readContract, runLedger } from './ledger.js'
import { filmed } from './film.js'
import { modelsBackup } from './film-backup.js'
import { footprintFaults } from './package-check.js'
import { skillGuide } from './skill-guide.js'
import { contractOf, suspendProvided, syncProvided, uncoveredPower } from './user-schematic.js'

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
  if (placed.some(item => item.type === 'block_symbol')) ask('in_block', unseen, `这些器件在复用模块里：${some(unseen)}。模块里面没有编号或重复的位号，编辑器会自己改掉，程序查不出来，请用户对一下位号`)
  else stop('renamed', unseen, `网表里的 ${some(unseen)} 在图上找不到，位号可能被编辑器自动改过。请检查位号`)
  if (components.every(item => item.pins.every(pin => pin[2] === ''))) mustFix.push({ kind: 'empty', message: '这块板子的原理图里没有器件，或者器件之间没有任何连线' })

  const odd = sorted(components.flatMap(item => (WORD.test(item.ref) ? item.pins.filter(([number]) => !WORD.test(number)).map(([number]) => `${item.ref} 的引脚“${number}”`) : [`“${item.ref}”`])))
  stop('naming', odd, `位号、引脚号里只能有字母、数字、下划线和加减号：${some(odd)}`)

  const bare = sorted(components.filter(item => item.footprint === '').map(item => item.ref))
  if (bare.length > 0) mustFix.push(noFootprint(bare))

  // 封装本身的毛病：画完板才报，那时已经改不了。自己画图的工程在选型时查，这里没有选型，开工前就查。
  const unread = []
  const faint = []
  for (const [id, group] of groupBy(components.filter(item => item.footprintId), item => item.footprintId)) {
    const refs = sorted(group.map(item => item.ref))
    if (footprints[id] === undefined || footprints[id].error !== undefined) { unread.push(...refs); continue }
    for (const { kind, what, then, thinnest, listed } of footprintFaults(footprints[id])) {
      // 丝印细只是印得淡，立创的封装里很常见，不为它拦下用户的工程；焊盘离槽孔太近是真的画不了。
      if (kind === 'silk') faint.push({ refs, thinnest, listed })
      else stop('footprint', refs, `${some(refs)} 的${what}：${then}。请换一个封装，或者在封装里改好（封装 ${group[0].footprint}）`)
    }
  }
  // thinnest 是用户同意的最细线宽（毫米），导出核对时照它放宽。
  if (faint.length > 0) {
    faint.sort((a, b) => inOrder(a.refs[0], b.refs[0]))
    confirm.push({ kind: 'thin_silk', refs: sorted(faint.flatMap(item => item.refs)), thinnest: Math.min(...faint.map(item => item.thinnest)), message: `封装里的丝印线太细：${faint.map(item => `${some(item.refs, 6)}（${item.listed}）`).join('、')}，低于 0.15 mm 的下限，印出来可能淡或断线，不影响电路。介意就在副本里换封装或改封装` })
  }
  ask('footprint_unread', sorted(unread), `读不到封装的内容：${some(sorted(unread))}。封装丝印太细、焊盘离槽孔太近这两样没有查，要到画完板才知道`)

  // 导进 PCB 之后逐脚对。没有封装的上面已经报过。
  const pads = new Map(board.map(item => [item.ref, item.pads]))
  const lost = sorted(components.map(item => item.ref).filter(ref => !pads.has(ref) && !bare.includes(ref)))
  // 一个都没进去的，是这次导入没成，不是哪个器件有问题。
  const none = !imported && bare.length === 0 && components.every(item => !pads.has(item.ref))
  if (!none) stop('not_imported', lost, `导不进 PCB：${some(lost)}`)
  if (!imported && (none || lost.length === 0) && bare.length === 0) mustFix.push({ kind: 'import_failed', message: '编辑器从原理图导入变更失败，没有说原因。先原样再运行一次；还是这样，就请用户在副本里手动做一次“从原理图导入变更”，看它报什么' })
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
  return { circuit, mustFix, confirm, summary: summaryOf(circuit) }
}

/** 给用户看的概况。maybe_power 是名字像电源、又没认成电源的。 */
function summaryOf(circuit, kinds = {}) {
  const list = wanted => circuit.nets.filter(net => wanted(net)).map(net => net.name)
  const maybe = list(net => net.kind === 'signal' && kinds[net.name] === undefined && net.pins.length > 1 && [POWER_NET, MAYBE].some(rule => rule.test(net.name.split(/[\\/]/u).pop())))
  return { components: circuit.components.length, nets: circuit.nets.length, power: list(net => net.kind === 'power'), ground: list(net => net.kind.endsWith('ground')), ...(maybe.length > 0 ? { maybe_power: maybe } : {}) }
}

// ---------- 开工前问一次 ----------

const MANY = 60 // 没有画过比这更多器件的板子
const KIND_NAMES = { power: '电源', ground: '地', analog_ground: '模拟地', signal: '信号' }
const counted = items => Object.entries(items).map(([name, count]) => `${name} ${count}`).join('、')

/** 开工前要用户点头的几件事：网络认得对不对、副本 PCB 上的东西清掉、器件太多。pcb.items 是原来的东西各几个。 */
function startItems(circuit, summary, pcb) {
  const names = list => (list.length > 0 ? some(list, 30) : '没有')
  const out = [{ kind: 'nets', refs: [], message: `哪些网络是电源、地，是按名字认的，线宽和去耦电容照它查。电源：${names(summary.power)}；地：${names(summary.ground)}${summary.maybe_power ? `；名字像电源、当成了信号的：${names(summary.maybe_power)}` : ''}；其余都当信号。请用户核对，认错的说出来` }]
  if (Object.keys(pcb.items).length > 0) out.push({ kind: 'pcb_content', refs: [], message: `副本的 PCB 上原来有${counted(pcb.items)}：会全部清掉，从空板开始，器件也重新摆。原工程的 PCB 不动。板框、安装孔和要固定的连接器想照原来的，要说出尺寸和坐标` })
  if (circuit.components.length > MANY) out.push({ kind: 'many_parts', refs: [], message: `有 ${circuit.components.length} 个器件，超过 ${MANY} 个的板子还没有验证过，摆放和布线可能要来回改很多次，也可能布不通。用户同意才继续` })
  return out
}

/** 画板要知道、原理图上看不出来的，和要确认的一起问，免得来回问几次。 */
const startAsk = summary => [
  '板子多大、什么形状；有结构图（DXF）就给文件，不用报尺寸',
  '几层板（只能做两层、四层）',
  '元件只放顶面，还是两面都可以放',
  '哪些连接器、按键、指示灯要固定在哪、朝哪边，安装孔的孔径和位置，哪些地方不能放元件；都没有要求就说没有',
  ...(summary.power.length + (summary.maybe_power?.length ?? 0) > 0 ? [`这些网络各自最大多少电流：${[...summary.power, ...(summary.maybe_power ?? [])].join('、')}。用户不清楚的，由你按器件手册估、写明依据，请用户确认`] : []),
]

/** 核对用户改的网络种类：{网络名: 种类}。 */
function checkKinds(kinds, circuit) {
  if (kinds === null || typeof kinds !== 'object' || Array.isArray(kinds)) throw new LedgerError('BAD_ARGS', 'kinds 要写成 {"网络名":"power"}')
  const known = new Set(circuit.nets.map(net => net.name))
  for (const [name, kind] of Object.entries(kinds)) {
    if (!known.has(name)) throw new LedgerError('BAD_ARGS', `kinds 里的网络 ${name} 不在原理图里，名字要一字不差`)
    if (!NET_KINDS.includes(kind)) throw new LedgerError('BAD_ARGS', `kinds 里 ${name} 的种类只能是 ${NET_KINDS.join('、')}`)
  }
  return kinds
}
const withKinds = (circuit, kinds) => ({ ...circuit, nets: circuit.nets.map(net => ({ ...net, kind: kinds[net.name] ?? kindOf(net.name) })) })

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
  const text = value => (value === undefined || value === '' ? '无' : String(value))
  const fields = before.components.flatMap(old => Object.entries(FIELDS).filter(([key]) => now.has(old.ref) && old[key] !== now.get(old.ref)[key]).map(([key, name]) => `${old.ref} 的${name}变了${key === 'no_bom' ? `（现在${now.get(old.ref).no_bom ? '不进' : '进'}）` : `（${text(old[key])} → ${text(now.get(old.ref)[key])}）`}`))
  return [...added.map(item => `多了 ${item.ref}`), ...removed.map(item => `少了 ${item.ref}`), ...changed.map(item => `${item.ref} 换了料（${text(item.from)} → ${text(item.to)}）`), ...fields, ...pins, ...nets.map(netChange)]
}

/** 一个网络变了什么：改了名、多了少了哪些引脚。 */
const netChange = net => `网络 ${net.was ? `${net.was}（现在叫 ${net.name}）` : net.name} 变了${net.added.length + net.removed.length > 0 ? `：${[...net.added.map(pin => `多了 ${pin}`), ...net.removed.map(pin => `少了 ${pin}`)].slice(0, 6).join('、')}` : ''}`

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
  return [...removed.map(item => `板上没有 ${item.ref}`), ...[...placed.keys()].filter(ref => !known.has(ref)).map(ref => `板上多了 ${ref}`), ...swapped, ...clash, ...nets.map(netChange)]
}


const short = ({ refs, ...item }) => item
const sameItem = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const digestOf = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)

/** 每个器件用的封装长什么样（焊盘和槽孔）的摘要：封装名没变、内容改了，同步时靠它看出来。 */
function footprintDigests({ components, footprints = {} }) {
  return Object.fromEntries(components.filter(item => footprints[item.footprintId]?.pads !== undefined).map(item => [item.ref, digestOf([footprints[item.footprintId].pads, footprints[item.footprintId].slots ?? []])]))
}

/** 两次读到的差在哪，一条一句。封装名没变、焊盘或槽孔改了的，和网络种类改了的也算。 */
function changesOf(old, fresh) {
  const names = new Map(old.circuit.components.map(item => [item.ref, item.footprint]))
  const redrawn = fresh.circuit.components.filter(({ ref, footprint }) => names.get(ref) === footprint && old.footprint_digests?.[ref] !== undefined && fresh.footprint_digests?.[ref] !== undefined && old.footprint_digests[ref] !== fresh.footprint_digests[ref]).map(({ ref }) => `${ref} 的封装内容改过`)
  const kinds = new Map(old.circuit.nets.map(net => [net.name, net.kind]))
  const regarded = fresh.circuit.nets.filter(net => kinds.has(net.name) && kinds.get(net.name) !== net.kind).map(net => `网络 ${net.name} 的种类变了（${kinds.get(net.name)} → ${net.kind}）`)
  return [...circuitChanges(old.circuit, fresh.circuit), ...redrawn, ...regarded]
}
const short20 = list => `${list.slice(0, 20).join('；')}${list.length > 20 ? ` 等 ${list.length} 处` : ''}`

/** 命令行和插件用的入口：记进演示素材，带上说明文件。 */
export async function openLayout({ dir, ...args }, options) {
  // 上次拍空板没还原好的，先还原，不然读到的封装是缺的
  if (existsSync(modelsBackup(dir))) throw new LedgerError('NOT_READY', '上次补拍空板时中断了，板上器件的 3D 模型还没有还原：先跑一次 wishproof film，它会先还原，再来读原理图')
  const given = Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined && value !== false))
  return filmed('layout', dir, { given }, async () => ({ ...await runLayout({ dir, ...args }, options), guide: skillGuide('layout') }))
}

/**
 * 命令 `wishproof layout`：绑定（见 layout-bind.js），再读原理图。在绑定的几种 state 之外返回：
 * - must_fix：原理图要用户先改；
 * - needs_confirm：连同 ask 一起列给用户看，同意后带 --confirm "<用户原话>" 再运行；
 * - ready：连接关系写好了，副本的 PCB 也清空了；
 * - updated：开工以后副本里的原理图改过，照新的读好了，开了新版本，从 erc 起重跑。
 *
 * confirm 是用户同意的原话；kinds 是用户改的网络种类 {网络名: 种类}，和 confirm 一起给。
 */
export async function runLayout(args, { editor = editorLayout() } = {}) {
  let result
  try {
    result = await read(args, editor)
    return result
  } finally {
    // 接下来要用户在副本里看、改的，先关掉程序的窗口，不然他打不开这份原理图。
    if (!['ready', 'updated'].includes(result?.state)) await editor.release?.()
  }
}

async function read({ confirm: words, kinds: given, ...args }, editor) {
  const said = words?.trim()
  if (said === '') throw new LedgerError('BAD_ARGS', '--confirm 要写用户同意的原话')
  if (given !== undefined && said === undefined) throw new LedgerError('BAD_ARGS', 'kinds 是用户说网络认错了才给的，要和 confirm（用户的原话）一起给')
  const { state, already: _, copied: __, ...bound } = await bindLayout(args, { editor })
  if (state !== 'bound') return { state, ...bound }

  const { dir } = args
  const before = await readJson(dir, `wish/${SCHEMATIC}`)
  const placed = await editor.placed(dir)
  const early = placedProblems(placed)
  // 位号不对就不读网表，也就还没有连接关系；别的问题等用户改好再查。
  const got = early.length > 0 ? undefined : { placed, ...(await editor.netlist(dir)), ...(await editor.board(dir)) }
  const { circuit, mustFix, confirm: found, summary } = got === undefined ? { mustFix: early, confirm: [], summary: { components: placed.filter(item => item.type === 'part' && item.pcb).length, note: '还没有读网表：先改好这些，别的问题下一次再查' } } : readCircuit(got)
  const last = await readJson(dir, `wish/${REPORT}`)
  const reread = before?.source === 'user' && before.project.uuid === bound.copy.uuid
  const seen = last?.project?.uuid === bound.copy.uuid
  // 上次读的那份。连接没变就接着用它：自动命名的网络名字会变，换掉会让照它得出的结论白白作废。
  const base = reread ? before.circuit : seen ? last.circuit : undefined
  // 没读好：上次的连接关系先不能用。同一个副本的留着做对比，标上 pending；上一个副本留下的删掉。契约也记一笔。
  const hold = async () => {
    if (reread) await writeWish(dir, SCHEMATIC, { ...before, pending: true })
    else if (before?.source === 'user') await rm(join(dir, 'wish', SCHEMATIC))
    await suspendProvided(dir)
  }
  const altered = circuit !== undefined && base !== undefined && circuitChanges(base, circuit).length > 0
  // 读好过的副本又改了：上次同意过、一字没变的不再问。
  const carry = altered && reread ? { confirmed: before.confirmed ?? [], accepted: before.accepted ?? { words: '' } } : {}

  // 副本的 PCB 原来有什么：清空以后就认当时那份，之后板上的是程序画的。记录丢了也不能把画好的板当成原来就有的清掉。
  const drawn = (await readJson(dir, 'wish/pcb.json'))?.project?.uuid === bound.copy.uuid
  const pcb = seen && last.pcb?.cleared_at ? last.pcb : got && (drawn ? { items: {}, cleared_at: new Date().toISOString() } : { items: got.had })
  const confirm = got === undefined ? found : [...startItems(circuit, summary, pcb), ...found]
  const asking = carry.accepted === undefined ? confirm : confirm.filter(item => !carry.confirmed.some(old => sameItem(old, item)))
  const digest = digestOf(asking)
  const at = new Date().toISOString()
  // 只有上次列给用户看过的、一字没变的问题，才收这句同意。
  let accepted = last?.accepted?.digest === digest ? last.accepted : asking.length === 0 ? carry.accepted : undefined
  const listed = last?.digest === digest && mustFix.length === 0
  if (accepted === undefined && said !== undefined && listed) accepted = { digest, words: said, at }
  // 用户改的网络种类：这次给的加在以前给的上面；原理图改过以后，还有的网络接着用。
  const rejected = said !== undefined && accepted === undefined
  const earlier = Object.fromEntries(Object.entries({ ...last?.kinds }).filter(([name]) => circuit?.nets.some(net => net.name === name)))
  const kinds = circuit === undefined ? { ...last?.kinds } : given !== undefined && !rejected ? { ...earlier, ...checkKinds(given, circuit) } : earlier
  const kindsWords = given !== undefined && !rejected ? said : last?.kinds_words
  const settled = circuit && withKinds(altered ? circuit : base ?? circuit, kinds)
  const overview = settled ? summaryOf(settled, kinds) : summary
  const changedKinds = Object.entries(kinds).filter(([name, kind]) => kind !== kindOf(name)).map(([name, kind]) => `${name} 是${KIND_NAMES[kind]}`)
  const report = {
    at, project: bound.copy, board: bound.board.name, ...(got ? { imported: got.imported } : {}), digest, must_fix: mustFix, confirm,
    ...(accepted ?? last?.accepted ? { accepted: accepted ?? last.accepted } : {}),
    ...(Object.keys(kinds).length > 0 ? { kinds, ...(kindsWords ? { kinds_words: kindsWords } : {}) } : {}),
    ...(pcb ?? (seen && last.pcb) ? { pcb: pcb ?? last.pcb } : {}),
    summary: overview, ...(settled ?? base ? { circuit: settled ?? base } : {}),
  }
  await writeWish(dir, REPORT, report)

  const file = `wish/${REPORT}`
  if (mustFix.length > 0) {
    await hold()
    return { state: 'must_fix', ...bound, summary: overview, problems: mustFix.map(short), ...(found.length > 0 ? { also: found.map(short) } : {}), file, hint: `原理图要用户先改，程序不改它。把 problems 列给用户，在副本“${bound.copy.name}”（不是原工程）里改好，再运行一次（窗口不用关；关掉的话要先保存）。also 里的不影响画板，可以顺便告诉用户` }
  }
  if (accepted === undefined) {
    await hold()
    // 已经有契约的，板子的要求早就问过了。
    const ask = carry.accepted === undefined && (await contractOf(dir)) === undefined ? startAsk(overview) : undefined
    return {
      state: 'needs_confirm', ...bound, summary: overview, confirm: asking.map(short), ...(ask ? { ask } : {}), ...(changedKinds.length > 0 ? { kinds: changedKinds } : {}), file,
      ...(rejected ? { rejected: '这些问题还没有列给用户看过，或者和上次列的不一样，这句同意不算数' } : {}),
      hint: `把 confirm 逐条列给用户，不要替用户答应${ask ? '；ask 里的一起问，一次问完，答案留着下一步用 run 拆成约束' : ''}。用户同意就带 confirm（用户的原话）再运行；说哪个网络认错了的，连同 kinds 一起给：--args 文件里写 {"confirm":"<用户的原话>","kinds":{"5V_USB":"power"}}。用户要改原理图的，在副本“${bound.copy.name}”里改好，再运行一次（窗口不用关；关掉的话要先保存）`,
    }
  }

  // 用户同意了才清。清完马上记下来，以后再读就不会把程序画的当成原来就有的。
  const clearing = !pcb.cleared_at && Object.keys(pcb.items).length > 0
  if (!pcb.cleared_at) {
    if (clearing) {
      const done = await editor.clear(dir, pcb.items)
      if (done.changed !== undefined) throw new LedgerError('COPY_CHANGED', `副本“${bound.copy.name}”的 PCB 刚刚还在变（现在有${counted(done.changed) || '空板'}），没有清。请用户不要动副本，再运行一次重新确认`)
    }
    await writeWish(dir, REPORT, { ...report, pcb: { ...pcb, cleared_at: new Date().toISOString() } })
  }
  // 以后再读这个副本，问的是同样这些事：同意要记在整份清单上，不能只记这次新问的几条。
  if (carry.accepted !== undefined) {
    accepted = { ...accepted, digest: digestOf(confirm), words: [...new Set([carry.accepted.words, accepted.words])].filter(Boolean).join('；') }
    await writeWish(dir, REPORT, { ...(await readJson(dir, `wish/${REPORT}`)), digest: accepted.digest, confirm, accepted })
  }
  const next = { source: 'user', at, project: bound.copy, board: bound.board.name, circuit: settled, board_footprints: Object.fromEntries(got.board.filter(item => item.footprint).map(item => [item.ref, item.footprint])), footprint_digests: footprintDigests(got), confirmed: confirm, ...(accepted ? { accepted } : {}) }
  await writeWish(dir, SCHEMATIC, next)
  const contract = await contractOf(dir)
  const begun = contract !== undefined
  const changes = reread ? changesOf(before, next) : []
  // 已经开工的开一个新版本：没受影响的摆放和走线接着用。写在 schematic.json 之后：中途断了，那几个闸门也会因为原理图换了而重跑。
  if (changes.length > 0 && Object.keys(contract?.gates ?? {}).some(gate => !PROVIDED_GATES.includes(gate))) {
    await runLedger('revise', { project_dir: dir, reason: `副本里的原理图改过：${short20(changes)}`, affects: ['erc', 'drc'] })
    const { revision, items } = await readContract(dir)
    await writeWish(dir, `schematic-changes-r${revision}.json`, { at, revision, changes })
    await syncProvided(dir)
    const uncovered = uncoveredPower(settled, Object.values(items))
    return {
      state: 'updated', revision, ...bound, summary: overview, changes, file: `wish/schematic-changes-r${revision}.json`, ...(changedKinds.length > 0 ? { kinds: changedKinds } : {}),
      ...(uncovered.length > 0 ? { needs_current: uncovered, needs_current_note: '这些电源网络在契约里没有写最大电流：问用户，或按手册估了请用户确认，用 contract upsert 各写一条 electrical 约束，加上 "scope":"drc"' } : {}),
      hint: '把 changes 念给用户核对。用 run 接着做：摆放和布线都带着上一版的，没受影响的照用，只改受影响的部分',
    }
  }
  await syncProvided(dir)
  return {
    state: 'ready', ...bound, summary: overview, ...(changedKinds.length > 0 ? { kinds: changedKinds } : {}), ...(clearing ? { cleared: `副本的 PCB 清空了，原来有${counted(pcb.items)}` } : {}), file: `wish/${SCHEMATIC}`, ...(accepted ? { accepted: accepted.words } : {}),
    hint: begun ? '原理图读好了，用 run 接着做' : '原理图读好了。用 run 开始，wish 写用户的原话，按返回的说明把用户对板子的要求拆成约束',
  }
}
