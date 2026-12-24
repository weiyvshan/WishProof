// 从导入核对过的整板网表里切出一个模块，写成草稿（library-draft/<id>/module.json）；草稿补写以后，再逐引脚核对回原网表。
//
// 切的时候只抄原图有的东西：器件、连接、引脚名、读得懂的取值。看不出来的（二极管是不是保护管、
// 没起名的网络叫什么、电源从哪边来）一次列全，由调用者定，不猜。型号、电压、出处留成缺口，对着手册补。
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { CIRCUIT_SCHEMA, inferNetKind, NET_KINDS } from './gates/schematic.js'
import { NETLIST_FORMAT, POWER_NET, samePart } from './kicad-import.js'
import { isAutoNet } from './kicad.js'
import { LedgerError } from './ledger.js'
import { CATEGORIES, checkModule, checkValue, MODULE_FILE_SCHEMA, parseValue, PART_KINDS, PORT_ROLES, splitPin } from './library.js'

export const bad = message => new LedgerError('BAD_MODULE', message)
const REF = { type: 'string', minLength: 1 }
const NET_NAME = CIRCUIT_SCHEMA.properties.nets.items.properties.name.pattern

const list = (required, properties) => ({ type: 'array', items: { type: 'object', additionalProperties: false, required, properties } })
/** 切模块要给的内容。位号、网络名都照原图写。 */
export const CUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'category', 'function', 'refs'],
  properties: {
    id: { ...MODULE_FILE_SCHEMA.properties.id },
    category: { type: 'string', enum: CATEGORIES },
    function: { type: 'string', minLength: 1, description: '一句话说明做什么，带上接法' },
    core: { ...REF, description: '核心芯片在原图里的位号，只写芯片或模组；核心是 MOS 管、二极管的不写' },
    refs: { type: 'array', minItems: 1, items: REF, description: '这个模块的器件' },
    excluded: list(['ref', 'why'], { ref: REF, why: REF }),
    parts: { ...list(['ref'], {
      ref: REF,
      kind: { type: 'string', enum: PART_KINDS },
      dnp: { type: 'boolean', description: '原图只勾了“不进 BOM”的，看过原图后写明是不是不贴' },
      as: { ...REF, description: '模块里用的位号；原图的位号画图时不能用（如 C1001）才要改' },
    }), description: '程序看不出来的器件' },
    nets: { ...list(['source'], {
      source: { ...REF, description: '原图里的网络名' },
      name: { type: 'string', pattern: NET_NAME, description: '模块里的名字，大写字母、数字和 _ + - . /' },
      kind: { type: 'string', enum: NET_KINDS },
      role: { type: 'string', enum: PORT_ROLES, description: '端口类型；写在没有外部连接的网络上，就把它引出成端口' },
      required: { type: 'boolean', description: '这个端口是不是必须接' },
    }), description: '程序看不出来的网络' },
  },
}

// ---- 读原图写的取值 ----

const UNIT = { resistor: 'Ω', capacitor: 'F', inductor: 'H' }
const PLAIN = {
  resistor: /^(\d+(?:\.\d+)?)(?:([kKM])(?:R|Ω|ohms?)?|(m?)(?:R|Ω|ohms?))$/u,
  capacitor: /^(\d+(?:\.\d+)?)(?:([pnum])F?|F)$/u,
  inductor: /^(\d+(?:\.\d+)?)(?:([pnum])H?|H)$/u,
}
/** 4k7、22k1R、4R7、4u7：前缀写在小数点的位置。 */
const INFIX = { resistor: /^(\d+)([kKMR])(\d+)(?:R|Ω)?$/u, capacitor: /^(\d+)([pnu])(\d+)F?$/u, inductor: /^(\d+)([pnu])(\d+)H?$/u }

function readQuantity(kind, token) {
  const infix = INFIX[kind].exec(token)
  const plain = PLAIN[kind].exec(token)
  const [digits, prefix] = infix ? [`${infix[1]}.${infix[3]}`, infix[2]] : plain ? [plain[1], plain[2] ?? plain[3] ?? ''] : /^R\d{2,}$/u.test(token) && kind === 'resistor' ? [token.replace('R', '0.'), ''] : []
  // 不带单位的数（100、103）可能是阻值，也可能是代码，不认；0 没有歧义。
  if (digits === undefined) return kind === 'resistor' && token === '0' ? '0Ω' : undefined
  return `${Number(digits)}${prefix === 'K' ? 'k' : prefix === 'R' ? '' : prefix}${UNIT[kind]}`
}

/**
 * 从原图的数值栏里读出取值、精度、耐压、介质：'4.7uF 16V' → {value: '4.7uF', voltage_v: 16, rest: []}。
 * 读不懂的词放进 rest；有两个不同的取值时都不认。
 */
export function readValue(kind, text) {
  const out = { rest: [] }
  if (UNIT[kind] === undefined) return { rest: text.trim() === '' ? [] : [text.trim()] }
  const tokens = text.replace(/[\u00B5\u03BC]/gu, 'u').replace(/\u2126/gu, 'Ω').replace(/\+\/?-|±/gu, ' ±')
    .replace(/(\d)\s+(?=([pnumkKM]?(F|H|Ω|R|ohms?)|[kKMV])(?![A-Za-z0-9]))/gu, '$1').replace(/±\s+/gu, '±')
    .replace(/(\d)([PNU])F(?![A-Za-z0-9])/gu, (_, digit, prefix) => `${digit}${prefix.toLowerCase()}F`)
    // 欧洲的写法用逗号当小数点：4,7k、0,1uF。1,000R 可能是一千，也可能是一点零，留着整个词不认。
    .replace(/，/gu, ',').replace(/(?<![\w.,])(\d{1,3}),(?=\d{1,2}(?!\d))/gu, '$1.').replace(/(?<![\w.,])(\d{1,3}),(?=\d{3})/gu, '$1\u0001')
    .split(/[\s,;|()/]+/u).filter(Boolean).map(token => token.replace('\u0001', ','))
  const values = []
  for (const token of tokens) {
    const quantity = token.startsWith('±') ? undefined : readQuantity(kind, token)
    const tolerance = /^±?(\d+(?:\.\d+)?)%$/u.exec(token)?.[1] ?? undefined
    const volts = kind === 'capacitor' ? /^(\d+)(?:\.(\d+))?V(?:DC)?$|^(\d+)V(\d+)$/iu.exec(token) : null
    if (quantity !== undefined) values.push([quantity, token])
    // 精度超过 20% 的多半是两个数连在一起了，如“47,5%”。
    else if (tolerance <= 20 && out.tolerance === undefined) out.tolerance = `${Number(tolerance)}%`
    else if (/^±\d+(\.\d+)?pF$/u.test(token) && out.tolerance === undefined) out.tolerance = token.slice(1)
    else if (volts && out.voltage_v === undefined) out.voltage_v = Number(`${volts[1] ?? volts[3]}.${volts[2] ?? volts[4] ?? 0}`)
    else if (kind === 'capacitor' && /^([XYZ][5-8][A-Z]|C0G|NP0)$/iu.test(token) && out.dielectric === undefined) out.dielectric = token.toUpperCase()
    else out.rest.push(token)
  }
  if (new Set(values.map(([value]) => value)).size === 1) out.value = values[0][0]
  else out.rest.unshift(...values.map(([, token]) => token))
  return out
}

/** 封装：阻容写成 0402 这样的尺寸，其余用 KiCad 封装名（去掉库名）。 */
export const packageOf = footprint => /_(\d{4})_\d{4}Metric/u.exec(footprint)?.[1] ?? footprint.split(':').at(-1)

// ---- 原图看得出来的，和看不出来的 ----

const KIND_BY_PREFIX = { R: 'resistor', C: 'capacitor', L: 'inductor', FB: 'bead', U: 'ic', IC: 'ic', Q: 'transistor', F: 'fuse', Y: 'crystal', SW: 'switch' }
export function kindOf(part) {
  // 位号都是 D 的，可能是二极管、保护管、发光管，还有带驱动芯片的灯珠；只有两脚、封装写明是 LED 的认得出来。
  if (/^LED/iu.test(part.footprint) && part.pins.length === 2) return 'led'
  return KIND_BY_PREFIX[/^[A-Za-z]+/u.exec(part.ref)?.[0].toUpperCase()]
}

export const isChip = kind => ['ic', 'module'].includes(kind)
const pinName = pin => (['', '~', pin.number].includes(pin.name.trim()) ? undefined : pin.name)
const label = (ref, pin) => `${ref}.${pin.number}${pinName(pin) === undefined ? '' : `(${pin.name})`}`
const listed = (items, max = 6) => `${items.slice(0, max).join('、')}${items.length > max ? ` 等 ${items.length} 个` : ''}`
const plainName = name => name.replace(/^\//u, '').toUpperCase()

/** 能把电从别处送过来的器件：电源网络上有它们，就说不准是模块用电还是模块供电。 */
const PASSES_POWER = new Set(['inductor', 'bead', 'diode', 'transistor', 'fuse', 'switch', 'other'])
/** 按模块里芯片引脚的电气类型认端口方向；没有依据、或说不准时返回 undefined。pins 不含不贴的器件。 */
function roleOf(net, pins) {
  if (net === 'ground' || net === 'analog_ground') return 'ground'
  const types = chipTypes(pins)
  const all = (...allowed) => types.length > 0 && types.every(type => allowed.includes(type))
  // 晶体管的栅极、基极标的是 input，只有另外两脚才会送电、拉低信号。
  const driven = kinds => pins.some(({ kind, pin }) => kinds.has(kind) && pin.type !== 'input')
  if (net === 'power') return driven(PASSES_POWER) ? undefined : all('power_in') ? 'power_in' : all('power_out') ? 'power_out' : undefined
  if (driven(new Set(['transistor']))) return undefined
  if (all('open_collector')) return 'open_drain'
  if (!all('input', 'output', 'bidirectional', 'tri_state')) return undefined
  if (!all('input', 'output')) return 'signal_bidir'
  return ['signal_in', 'signal_out'][types.filter(type => type === 'output').length]
}
const chipTypes = pins => pins.filter(({ kind }) => isChip(kind)).map(({ pin }) => pin.type ?? '')
const SIGNAL_TYPES = new Set(['input', 'output', 'bidirectional', 'tri_state', 'open_collector'])

/** 只留板上真有焊盘的引脚：原理图符号上多出来的，没有实物可接，也没有对照。 */
const solid = part => part.pins.filter(pin => !pin.no_pad)

function readable(netlist) {
  if (netlist?.format !== NETLIST_FORMAT || !Array.isArray(netlist.parts) || !Array.isArray(netlist.areas)) throw bad('netlist.json 不是现在这版导入写出来的，缺不贴标记、引脚类型或原图的分块：用原来的参数重跑一次 wishproof kicad，不会再建工程')
  if (netlist.verified !== true || netlist.ok !== true) throw bad(netlist.verified === true ? '这次导入和 KiCad 原工程没有完全对上（ok 为 false），不能用来切模块：先看 report.md 里的不一致' : '这份网表没有和 KiCad 的 PCB 核对过（verified 为 false），不能用来切模块')
}

/**
 * 切出一个模块。
 * @param {object} netlist wishproof kicad 写的 netlist.json
 * @param {object} request 写法见 CUT_SCHEMA，由分配表得来（见 module-plan.js）
 * @returns {{data: object, ports: object[], todo: string[], notes: string[]}} data 是 module.json 的内容；
 *   ports 列出每个端口在原图里还接着谁；todo 是原图写了、要人对着手册补进去的；notes 是程序替你定的、要过目的
 * @throws {LedgerError} 有看不出来的，或者切出来的数据不成立。问题一次列全
 */
export function cutModule(netlist, request, { today = new Date() } = {}) {
  const problems = []
  checkValue(request, CUT_SCHEMA, '', problems)
  if (problems.length > 0) throw bad(`参数不对：${problems.join('；')}`)
  readable(netlist)

  const named = (items, key) => {
    const table = new Map()
    for (const item of items ?? []) {
      if (table.has(item[key])) problems.push(`${item[key]} 写了两次`)
      table.set(item[key], item)
    }
    return table
  }
  const wantParts = named(request.parts, 'ref')
  const wantNets = named(request.nets, 'source')
  for (const [index, ref] of request.refs.entries()) if (request.refs.indexOf(ref) !== index) problems.push(`refs 里 ${ref} 写了两次`)
  const refs = [...new Set(request.refs)]
  for (const ref of wantParts.keys()) if (!refs.includes(ref)) problems.push(`parts 里的 ${ref} 不是这个模块的器件`)
  if (request.core !== undefined && !refs.includes(request.core)) problems.push(`core ${request.core} 不是这个模块的器件`)

  const known = new Map()
  for (const part of netlist.parts) known.set(part.ref, [...(known.get(part.ref) ?? []), part])
  for (const ref of request.refs) {
    const found = known.get(ref) ?? []
    if (found.length === 0) problems.push(`原图里没有 ${ref}`)
    else if (found.length > 1) problems.push(`原图里有 ${found.length} 个 ${ref}，分不清是哪个`)
    else if (found[0].side === undefined) problems.push(`${ref} 只画在原理图里，PCB 上没有，连接没有核对过`)
  }
  if (problems.length > 0) throw bad(problems.join('；'))

  // 器件
  const todo = []
  const notes = []
  const chosen = refs.map((ref) => {
    const [part] = known.get(ref)
    const want = wantParts.get(ref) ?? {}
    const kind = want.kind ?? kindOf(part)
    const shown = `${ref}（${[part.value, packageOf(part.footprint), `${solid(part).length} 脚`].filter(Boolean).join('，')}）`
    if (kind === undefined) problems.push(`${shown}看不出是哪种器件：在 parts 里写 kind，接插件不收`)
    if (part.dnp && want.dnp === false) problems.push(`${ref} 原图写明了不贴。要改成贴的，先切出来，再改草稿并写进 changes`)
    if (part.no_bom && want.dnp === undefined) problems.push(`${shown}原图勾了不进 BOM，看不出是不是不贴：对着原图看清楚，在 parts 里写 dnp`)
    return { part, kind, ref: want.as ?? ref, dnp: part.dnp === true || want.dnp === true, pins: solid(part) }
  })
  const parts = chosen.map(({ part, kind, ref, dnp }) => {
    const { rest, ...read } = readValue(kind, part.value)
    const size = packageOf(part.footprint)
    if (part.mpn) read.mpn = part.mpn
    // 数值栏里写的型号可能不全（SY8088、LED），不直接当成完整型号。
    const left = rest.filter(word => word !== part.mpn && !(dnp && /^DN[PIFMS]$/iu.test(word)))
    if (left.length > 0) todo.push(`${ref} 原图还写了“${left.join(' ')}”`)
    if (part.schematic_value !== undefined) todo.push(`${ref} 原理图写的是“${part.schematic_value}”，PCB 写的是“${part.value}”，草稿用的是 PCB 的`)
    if (part.dnp_only_pcb) todo.push(`${ref} 只有 PCB 标了不贴，原理图没有标`)
    return { ref, kind, ...read, ...(size ? { package: size } : {}), ...(dnp ? { dnp: true } : {}), source_ref: part.ref }
  })

  // 连接。端口用整板网表判断：网络上还有模块外的引脚，就是端口，接插件也算外面的。
  const inside = new Map()
  const no_connect = []
  for (const { ref, pins, part, kind, dnp } of chosen) {
    for (const pin of pins) {
      if (pin.net === '') no_connect.push(label(ref, pin))
      else inside.set(pin.net, [...(inside.get(pin.net) ?? []), { ref, pin, kind, dnp }])
    }
    const loose = part.pins.filter(pin => pin.no_pad)
    if (loose.length > 0) notes.push(`${ref} 的引脚 ${listed(loose.map(pin => label(ref, pin)))} 只在原理图符号上有，封装上没有焊盘，没有收进来`)
  }
  const outside = outsidePins(netlist, new Set(refs))
  for (const source of wantNets.keys()) if (!inside.has(source)) problems.push(`nets 里的 ${source} 不是这个模块的网络`)
  const nets = []
  const ports = []
  const optional = []
  for (const [source, pins] of inside) {
    const want = wantNets.get(source) ?? {}
    const others = outside.get(source) ?? []
    const where = `网络 ${source}（${listed([...pins.map(({ ref, pin }) => label(ref, pin)), ...others])}）`
    // 没起名的网络用它上面唯一的芯片引脚名，如 PROG；几个名字或没有芯片时要人起。
    // 引脚叫 PGND、网络却单独没起名的，中间多半隔着采样电阻，不能就叫地。
    const hints = [...new Set(pins.filter(({ kind }) => isChip(kind)).map(({ pin }) => pinName(pin)?.toUpperCase()))]
    const name = want.name ?? (isAutoNet(source) ? (hints.length === 1 && !inferNetKind(hints[0] ?? '').endsWith('ground') ? hints[0] : undefined) : plainName(source))
    if (name === undefined || !new RegExp(NET_NAME, 'u').test(name)) {
      problems.push(`${where}${isAutoNet(source) ? '没有起名' : '的名字画图时不能用'}：在 nets 里写 name`)
      continue
    }
    const same = nets.find(net => net.name === name)
    if (same) { problems.push(`网络 ${same.source_net} 和 ${source} 都会叫 ${name}：在 nets 里给其中一个另写 name`); continue }
    if (want.name === undefined && isAutoNet(source)) notes.push(`${source} 没有起名，按芯片引脚叫 ${name}`)
    const present = pins.filter(pin => !pin.dnp)
    const types = chipTypes(present)
    const guess = guessKind(name, want.name === undefined && isAutoNet(source), want.role)
    const kind = want.kind ?? guess
    nets.push({ name, kind, source_net: source, pins: pins.map(({ ref, pin }) => label(ref, pin)) })
    if (others.length === 0 && want.role === undefined) {
      if (want.required !== undefined) problems.push(`${where}在原图里没有接到外面，不是端口，写了 required：要引出就同时写 role`)
      if (pins.length === 1) problems.push(`${where}只接了一个引脚：要引出成端口就在 nets 里写 role`)
      else if (want.kind === undefined && kind === 'power' && types.length > 0 && types.every(type => SIGNAL_TYPES.has(type))) problems.push(`${where}名字像电源，接的却是芯片的信号引脚：在 nets 里写 kind`)
      continue
    }
    // 照信号写就不查电流了，所以有一点像电源的都要问。
    const unsure = want.kind === undefined && kind === 'signal' && (types.some(type => type.startsWith('power')) || (want.role === undefined && POWER_NET.test(source)))
    if (unsure) problems.push(`${where}像是电源或地，但说不准：在 nets 里写 kind 和 role`)
    const role = want.role ?? roleOf(kind, present)
    if (role === undefined) { if (!unsure) problems.push(`${where}是端口，看不出方向：在 nets 里写 role`); continue }
    const power = role.startsWith('power') || role === 'ground'
    ports.push({ net: name, role, required: want.required ?? power, outside: listed(others, 8) })
    if (!power && want.required === undefined) optional.push(name)
  }
  if (problems.length > 0) {
    const text = problems.join('；')
    const choices = [['写 kind，', `器件的 kind 可以写 ${PART_KINDS.join('、')}`], ['写 role', `role 可以写 ${PORT_ROLES.join('、')}`]].filter(([key]) => text.includes(key) || (key === '写 role' && text.includes('和 role'))).map(([, line]) => line)
    throw bad([`有 ${problems.length} 处要你定：${text}`, ...choices].join('。'))
  }
  if (optional.length > 0) notes.push(`端口 ${optional.join('、')} 先写成不是必接的`)

  const { source } = netlist
  const area = homeArea(netlist, new Set(refs), request.core)
  const reasons = new Map((request.excluded ?? []).map(({ ref, why }) => [ref, why]))
  const silent = suspects(netlist, new Set(refs), request.core, new Set(inside.keys())).filter(ref => !reasons.has(ref))
  if (silent.length > 0) throw bad(`${silent.join('、')} 看着像属于这个模块，没有收也没有写原因：写进 excluded`)
  const day = [today.getFullYear(), today.getMonth() + 1, today.getDate()].map(part => String(part).padStart(2, '0')).join('-')
  const data = {
    format: 1,
    id: request.id,
    version: 1,
    status: 'draft',
    trust: 'reference',
    card: { category: request.category, function: request.function, ...(request.core === undefined ? {} : { core: chosen.find(item => item.part.ref === request.core).ref }), not_for: [], notes: [] },
    parts,
    nets,
    no_connect,
    // 不像属于这个模块的不用写，免得把整块板列一遍。
    excluded: suspects(netlist, new Set(refs), request.core, new Set(inside.keys())).map(ref => ({ ref, why: reasons.get(ref) ?? '' })),
    ...(area?.texts.length > 0 ? { source_texts: area.texts } : {}),
    ports: ports.map(({ outside: _outside, ...port }) => port),
    params: [],
    texts: [],
    // 本机的工程只记名字：路径是使用者电脑上的，不写进要公开的文件。
    sources: [{ id: 'board', role: 'primary', type: 'project', title: source.project ?? source.name, ...(source.type === 'github' ? { url: source.repo, commit: source.commit } : {}) }],
    changes: [{ date: day, what: `从${source.commit ? `提交 ${source.commit} ` : '原工程'}切出，原理图重新排版`, why: '做成单独的模块' }],
  }
  const { errors } = checkModule(data, { folder: request.id })
  if (errors.length > 0) throw bad(`切出来的数据不成立：${errors.join('；')}`)
  // 切出来的必须能原样对回去；对不上是程序的错，不能写成草稿。
  const checked = compareSource(data, netlist)
  if (checked.differences.length > 0) throw bad(`切出来的和原网表对不上：${checked.differences.join('；')}`)
  return { data, ports, todo, notes: [...notes, ...checked.notes] }
}

/** 按名字和调用者说的端口类型认网络类型。层次网络名 /Power/VIN 只看最后一段。 */
function guessKind(name, unnamed, role) {
  const kind = inferNetKind(name.split('/').at(-1))
  if (kind !== 'signal') return kind
  if (role === 'ground') return 'ground'
  // 运放的输入脚就叫 +，没起名的网络不能因此算电源；-BATT、-12V 可能是地也可能是负电源，留着问。
  return role?.startsWith('power') || (!unnamed && /^\+/u.test(name)) ? 'power' : 'signal'
}

// ---- 核对回原网表 ----

const on = net => (net === '' ? '悬空' : `接 ${net}`)

/** 模块在原图里画在哪一块：核心芯片所在的框，没有核心芯片时取器件最多的。原图没有分块时是 undefined。 */
export function homeArea(netlist, refs, core) {
  const count = area => area.refs.filter(ref => refs.has(ref)).length
  const best = netlist.areas.filter(area => core === undefined || area.refs.includes(core)).sort((a, b) => count(b) - count(a))[0]
  return best !== undefined && count(best) > 0 ? best : undefined
}

/**
 * 看着像属于这个模块、却没有收的器件：引脚全接在模块的网络上，或者和模块画在同一块里。
 * 多数是别处的去耦电容，但漏选、误删的也在里面，所以每个都要有交代。
 */
export function suspects(netlist, refs, core, nets) {
  const near = new Set(homeArea(netlist, refs, core)?.refs)
  return [...new Set(netlist.parts.filter((part) => {
    const used = solid(part).map(pin => pin.net).filter(Boolean)
    return !refs.has(part.ref) && (near.has(part.ref) || (used.length > 1 && used.every(net => nets.has(net))))
  }).map(part => part.ref))]
}

/** 每个网络上、模块以外的引脚。 */
function outsidePins(netlist, refs) {
  const out = new Map()
  for (const part of netlist.parts) {
    if (refs.has(part.ref)) continue
    for (const pin of solid(part)) if (pin.net !== '') out.set(pin.net, [...(out.get(pin.net) ?? []), label(part.ref, pin)])
  }
  return out
}

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
/** 这句话里有没有提到 key：R1 不算提到 R10，VBUS-DET 不算提到 VBUS。 */
const mentions = (text, key) => new RegExp(`(?<![A-Za-z0-9_])${escape(key)}(?![A-Za-z0-9_]|[-+][A-Za-z0-9_])`, 'u').test(text)

/**
 * 拿模块和原网表逐引脚核对，再对取值、型号、不贴。
 * - differences：和原图不一样、又没有交代的。
 * - recorded：交代过的。交代要写在同一条 changes 的 what 里，而且说得具体：接法写到引脚（U6.3），
 *   取值、型号、封装写位号和新值。只说“U6 补上型号”，不能把 U6 接错的引脚也带过去。补上的器件由 added 交代，也列在这里。
 * - notes：程序判断不了对错、要人看一眼的。
 * @returns {{pins: number, differences: string[], recorded: string[], notes: string[]}}
 */
export function compareSource(data, netlist) {
  readable(netlist)
  const differences = []
  const recorded = []
  const notes = []
  const differ = (text, ...keys) => (data.changes.some(change => keys.every(key => mentions(change.what, key))) ? recorded : differences).push(text)

  const primary = data.sources.find(source => source.role === 'primary')
  if (primary?.type !== 'project') return { pins: 0, differences: ['主来源不是开源工程，没有原网表可对'], recorded, notes }
  // 出处不对，后面对得再好也没有意义，写进 changes 也不行。
  if (netlist.source.type === 'github' && (primary.url !== netlist.source.repo || primary.commit !== netlist.source.commit)) differences.push(`出处写的是 ${primary.url ?? '（没写链接）'} 的 ${primary.commit ?? '（没写提交号）'}，网表来自 ${netlist.source.repo} 的 ${netlist.source.commit}`)

  const origin = new Map(netlist.parts.map(part => [part.ref, part]))
  const real = new Set(netlist.parts.flatMap(part => part.pins.map(pin => pin.net)))
  const taken = new Map()
  const placed = new Map()
  for (const net of data.nets) {
    for (const text of net.pins) placed.set(splitPin(text).id, { net, text })
    if (net.source_net === undefined) continue
    if (!real.has(net.source_net)) differences.push(`网络 ${net.name} 的 source_net 写的是 ${net.source_net}，原图里没有；补器件时多出来的网络写 added`)
    if (taken.has(net.source_net)) differ(`网络 ${taken.get(net.source_net)} 和 ${net.name} 在原图里是同一个 ${net.source_net}`, taken.get(net.source_net), net.name)
    else taken.set(net.source_net, net.name)
  }
  for (const text of [...data.no_connect, ...(data.unspecified ?? [])]) placed.set(splitPin(text).id, { text })

  let pins = 0
  const refs = new Set()
  for (const part of data.parts) {
    if (part.added !== undefined) {
      const nets = data.nets.filter(net => net.pins.some(text => splitPin(text).ref === part.ref)).map(net => net.name)
      recorded.push(`${part.ref} 是补上的（${part.added}）：${part.value ?? part.mpn ?? part.kind}，接 ${nets.join('、')}`)
      continue
    }
    const source = origin.get(part.source_ref)
    if (source === undefined) { differ(`${part.ref}：原图里没有 ${part.source_ref ?? '它，source_ref 也没写'}`, part.ref); continue }
    if (refs.has(source.ref)) differ(`有两个器件的 source_ref 都是 ${source.ref}`, part.ref)
    refs.add(source.ref)
    const wanted = new Map(solid(source).map(pin => [`${part.ref}.${pin.number}`, pin]))
    for (const [id, pin] of wanted) {
      const got = placed.get(id)
      pins++
      if (got === undefined) { differ(`少了引脚 ${id}，原图${on(pin.net)}`, id); continue }
      const net = got.net?.source_net ?? (got.net === undefined ? '' : `新增的 ${got.net.name}`)
      if (net !== pin.net) differ(`${id} 原图${on(pin.net)}，模块里${on(net)}`, id)
      const name = splitPin(got.text).name
      if (pinName(pin) !== undefined && name !== pin.name) differ(`${id} 的引脚名原图是 ${pin.name}，模块里${name === undefined ? '没写' : `是 ${name}`}`, id)
    }
    for (const id of placed.keys()) if (id.startsWith(`${part.ref}.`) && !wanted.has(id)) differ(`多了引脚 ${id}，原图没有`, id)
    compareValue(part, source, differ, notes)
  }

  const outside = outsidePins(netlist, refs)
  const ports = new Set(data.ports.map(port => port.net))
  for (const [source, name] of taken) if (outside.has(source) && !ports.has(name)) differ(`网络 ${name} 在原图里还接着 ${listed(outside.get(source))}，没有写成端口`, name)
  const core = data.parts.find(part => part.ref === data.card.core)?.source_ref
  const answered = new Set((data.excluded ?? []).map(item => item.ref))
  const silent = suspects(netlist, refs, core, new Set(taken.keys())).filter(ref => !answered.has(ref))
  if (silent.length > 0) differences.push(`${silent.join('、')} 看着像属于这个模块，没有收也没有在 excluded 里写原因`)
  for (const ref of answered) if (!origin.has(ref)) differences.push(`excluded 里的 ${ref} 原图里没有`)
  return { pins, differences, recorded, notes }
}

/** 数值栏里的参数，不是型号：2.2A、32.768Hz、600R@100MHz、10V/1A。 */
const isRating = word => word.split('/').every(piece => /^[\d.,]+(?:[pnumkM]?(?:Hz|A|V|W|F|H|R|Ω|ohms?)?|%|mm|ppm)(?:@.*)?$/iu.test(piece))
/** 读不出来时，数值栏里和这一项有关的词。 */
const RELATED = { value: /\d/u, tolerance: /%/u, voltage_v: /\dk?V/iu }

function compareValue(part, source, differ, notes) {
  const likely = kindOf(source)
  if (likely !== undefined && likely !== part.kind && !(isChip(likely) && isChip(part.kind))) notes.push(`${part.ref} 按原图的位号和封装像是 ${likely}，模块里是 ${part.kind}（原图写的是“${source.value}”）`)
  const read = readValue(part.kind, source.value)
  const same = (a, b, field) => (field === 'value' ? Math.abs(parseValue(a).value - parseValue(b).value) <= 1e-9 * parseValue(b).value : a === b)
  for (const [field, name, unit] of [['value', '取值', ''], ['tolerance', '精度', ''], ['voltage_v', '耐压', 'V'], ['dielectric', '介质', '']]) {
    if (UNIT[part.kind] === undefined || part[field] === undefined) continue
    const [now, was] = [`${part[field]}${unit}`, `${read[field]}${unit}`]
    if (read[field] !== undefined) { if (!same(part[field], read[field], field)) differ(`${part.ref} 的${name}原图是 ${was}，模块里是 ${now}`, part.ref, now) }
    else if (read.rest.some(word => RELATED[field]?.test(word))) notes.push(`${part.ref} 的${name}程序读不懂：原图写的是“${source.value}”，模块里是 ${now}，对着原图确认`)
    else if (!part.assumed?.includes(field)) differ(`${part.ref} 的${name} ${now} 原图没有写，是补上的就列进 assumed`, part.ref, now)
  }
  // 数值栏里可能还有参数和封装，任何一个词对得上就算同一个型号；没有像型号的词（LED、SW_Push）就没法比。
  const written = source.mpn ? [source.mpn] : UNIT[part.kind] !== undefined && part.kind !== 'inductor' ? []
    : source.value.split(/[\s,;|()]+/u).filter(word => /[A-Za-z]/u.test(word) && /\d/u.test(word) && !isRating(word))
  if (part.mpn !== undefined && written.length > 0 && !written.some(word => samePart(word, part.mpn))) differ(`${part.ref} 的型号原图是 ${written.join(' ')}，模块里是 ${part.mpn}`, part.ref, part.mpn)
  const size = packageOf(source.footprint)
  if (part.package !== undefined && size !== '' && part.package.replace(/^[RCL](?=\d{4}$)/u, '') !== size) {
    if (/^\d{4}$/u.test(size)) differ(`${part.ref} 的封装原图是 ${size}，模块里是 ${part.package}`, part.ref, part.package)
    else notes.push(`${part.ref} 的封装原图是 ${size}，模块里是 ${part.package}：确认是同一种`)
  }
  if (source.dnp && !part.dnp) differ(`${part.ref} 原图写明不贴，模块里没有写 dnp`, part.ref)
  if (!source.dnp && part.dnp && !source.no_bom) differ(`${part.ref} 模块里写了不贴，原图没有这样标`, part.ref)
  if (source.no_bom) notes.push(`${part.ref} 原图勾了不进 BOM，模块里按${part.dnp ? '不贴' : '要贴'}的算`)
}

// ---- 读写文件 ----

export async function readJson(file) {
  const text = await readFile(file, 'utf8').catch((error) => { throw error.code === 'ENOENT' ? bad(`找不到 ${file}`) : error })
  try { return JSON.parse(text) } catch { throw bad(`${file} 不是能读的 JSON`) }
}

export async function readNetlist(from) {
  if (typeof from !== 'string' || from === '') throw new LedgerError('BAD_ARGS', '缺少 --from（wishproof kicad 的结果目录）')
  const netlist = await readJson(join(resolve(from), 'netlist.json'))
  readable(netlist)
  return netlist
}

/**
 * 切出模块并写成草稿 <out>/<id>/module.json，原工程的许可证一起放进去。已经有同名草稿时不覆盖。
 * @param {{from: string, request: object, out?: string}} options from 是 wishproof kicad 的结果目录
 */
export async function cutDraft({ from, request, out = 'library-draft' }, options) {
  const { data, ports, todo, notes } = cutModule(await readNetlist(from), request, options)
  const licenses = (await readJson(join(resolve(from), 'import.json'))).source?.licenses ?? []
  // 要用的先读齐再建文件夹：半路失败留下的草稿会挡住下一次。
  const file = licenses.length === 1 ? join(resolve(from), 'source', licenses[0]) : undefined
  const license = file && await readFile(file).catch((error) => { throw error.code === 'ENOENT' ? bad(`找不到原工程的许可证 ${file}`) : error })
  const dir = join(resolve(out), data.id)
  await mkdir(resolve(out), { recursive: true })
  await mkdir(dir).catch((error) => { throw error.code === 'EEXIST' ? bad(`${dir} 已经有了，不覆盖：里面可能有补写的内容。要重切就先挪走`) : error })
  await writeFile(join(dir, 'module.json'), `${JSON.stringify(data, null, 2)}\n`)
  if (license) await writeFile(join(dir, 'LICENSE'), license)
  else notes.push(licenses.length === 0 ? '原工程没有许可证文件，没查清之前不能入库' : `原工程有 ${licenses.length} 个许可证文件（${licenses.join('、')}），看清硬件用的是哪一个，自己放成 LICENSE`)
  return {
    dir,
    parts: data.parts.length,
    pins: data.nets.reduce((sum, net) => sum + net.pins.length, 0) + data.no_connect.length,
    internal: data.nets.filter(net => !ports.some(port => port.net === net.name)).map(net => net.name),
    ports,
    todo,
    notes,
    gaps: checkModule(data).gaps,
  }
}

/**
 * 检查一个模块文件夹：格式和内容，给了 from 时再逐引脚核对回原网表。
 * @returns {Promise<object>} ok 为 true 表示数据成立、和原图不一样的地方都写进了 changes；gaps 不为空就还只能是草稿
 */
export async function checkFolder({ dir, from }) {
  const folder = resolve(dir)
  const data = await readJson(join(folder, 'module.json'))
  const drawing = await readFile(join(folder, 'drawing.json'), 'utf8').then(JSON.parse, (error) => { if (error.code === 'ENOENT') return undefined; throw bad(`${join(folder, 'drawing.json')} 读不了：${error.message}`) })
  const { errors, gaps } = checkModule(data, { folder: basename(folder), drawing })
  if (errors.length > 0) return { ok: false, errors, gaps }
  const result = { ok: true, errors, gaps }
  if (from === undefined) {
    if (data.sources.some(source => source.role === 'primary' && source.type === 'project')) result.notes = ['没有给 --from，没和原工程的网表核对']
    return result
  }
  const { pins, differences, recorded, notes } = compareSource(data, await readNetlist(from))
  return { ...result, ok: differences.length === 0, checked_pins: pins, differences, recorded, ...(notes.length > 0 ? { notes } : {}) }
}
