// 给模块的每个器件对上一颗立创的料，逐脚核对引脚号和引脚名。料由 AI 选，程序只核对，对不上就停下，不猜。
//
// 结果写在 binding.json，不进 module.json：模块只认型号，换一颗料引脚编号就可能变。
// 例如同样是 0603 的红灯，KiCad 的 1 脚是负极，立创 C2286 的 1 脚是正极，照编号接就装反了。
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { inferNetKind } from './circuit-schema.js'
import { editorLibrary } from './eda.js'
import { checkModule, checkValue, parseValue, splitPin } from './library.js'
import { bad, readJson, readNetlist, readValue } from './module-cut.js'
import { checkPackages } from './package-check.js'

const TEXT = { type: 'string', minLength: 1 }
const list = (required, properties, description) => ({ type: 'array', description, items: { type: 'object', additionalProperties: false, required, properties } })
export const BIND_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['parts'],
  properties: {
    parts: list(['ref', 'lcsc', 'why'], {
      ref: { ...TEXT, description: '模块里的位号' },
      lcsc: { type: 'string', pattern: '^C\\d+$', description: '立创 C 编号' },
      why: { ...TEXT, description: '为什么选这颗' },
      pins: list(['from', 'to'], { from: { ...TEXT, description: '模块里的引脚号' }, to: { ...TEXT, description: '立创符号的引脚号' } }, '引脚号或引脚名对不上时才写：每个引脚一条，写全'),
      extra: list(['pin', 'net'], { pin: { ...TEXT, description: '立创符号上多出来的引脚号' }, net: { ...TEXT, description: '接模块的哪个网络；悬空写 NC' } }, '立创符号比模块多出来的引脚怎么接'),
      pins_why: { ...TEXT, description: '写了 pins 或 extra 时必填：手册第几页怎么说的' },
    }, '要贴的器件每个一条；不贴的选一颗同类同封装的，画图要用它的符号'),
  },
}

const INSTRUCTIONS = `给每个要贴的器件选一颗立创的料，写 lcsc 和 why。
- 有完整型号的（芯片、二极管等）：用型号完全相同的那颗，candidates 里列着搜到的。没有就停下来问用户，不要换相近的型号。
- 阻容：按系列料号搜（如厚声 0402WGF1002TCE），不要按值搜。取值、封装要相同，精度不能更差，耐压不能更低。
- 发光管：颜色、封装相同。
- 规格相同时优先基础库（partClass 是 Basic Part）。hint 是原作者填的编号，可能填错，只当线索。
- 不要凭记忆写 C 编号，用 wishproof lib search / get 查。
- 程序会逐脚核对引脚号和引脚名。对不上时会列出来：打开手册看清楚，再写 pins、extra 和 pins_why，不要只按编号对。`

// 小数点要留着：SMBJ5.0A 和 SMBJ50A 是两颗耐压差十倍的管子。
const plain = text => String(text ?? '').toUpperCase().replace(/[^A-Z0-9.+-]/gu, '').replace(/^NP0$/u, 'C0G')
const same = (a, b) => plain(a) !== '' && plain(a) === plain(b)
/** 没有名字的引脚：空的、~，或者名字就是编号。 */
const nameOf = pin => (['', '~', pin.number].includes(String(pin.name ?? '').trim()) ? undefined : pin.name)
const percent = text => Number(/^±?([\d.]+)%$/u.exec(text ?? '')?.[1])
const volts = (text) => { const [, value, kilo] = /^([\d.]+)\s*(k?)V/iu.exec(text ?? '') ?? []; return value === undefined ? NaN : Number(value) * (kilo ? 1000 : 1) }
const listed = items => items.join('、')

/** 二极管、发光管的正负极有几种叫法，算同一个。瞬态抑制管反着用，+、- 标在哪头各家不同，只认字母。 */
const POLES = { C: 'K', CATHODE: 'K', ANODE: 'A' }
const pole = (name, kind) => {
  const text = plain(name)
  if (!['diode', 'led', 'protection'].includes(kind)) return text
  return POLES[text] ?? (kind === 'protection' ? undefined : { '-': 'K', '+': 'A' }[text]) ?? text
}

/** 模块里这个器件的引脚：[{number, name?}]。 */
export function modulePins(data, ref) {
  return [...data.nets.flatMap(net => net.pins.map(pin => ({ pin, net: net.name }))), ...data.no_connect.map(pin => ({ pin, net: 'NC' })), ...(data.unspecified ?? []).map(pin => ({ pin, net: 'NC' }))]
    .map(({ pin, net }) => ({ ...splitPin(pin), net })).filter(pin => pin.ref === ref)
    .map(({ pin, name, net }) => ({ number: pin, net, ...(name === undefined ? {} : { name }) }))
    .sort((a, b) => a.number.localeCompare(b.number, 'en', { numeric: true }))
}

/** 规格对不对：返回问题。 */
export function checkSpec(part, device) {
  const problems = []
  if (device.flags.includes('community')) problems.push('是 C99 开头的社区器件，换系统库里的')
  if (device.flags.includes('discontinued')) problems.push(`已停产（${device.lcscName}）`)
  // 型号要一模一样：后缀不同可能是另一种电压、封装。
  if (part.mpn !== undefined && !same(part.mpn, device.mpn)) problems.push(`型号是 ${device.mpn}，模块要 ${part.mpn}`)
  if (part.package !== undefined && part.mpn === undefined && !same(part.package.replace(/^[RCL](?=\d{4}$)/u, ''), device.footprint)) problems.push(`封装是 ${device.footprint || '（库里没写）'}，模块要 ${part.package}`)
  if (['resistor', 'capacitor'].includes(part.kind)) {
    const [want, got] = [parseValue(part.value), parseValue(readValue(part.kind, device.value ?? '').value)]
    if (want === undefined) { if (!part.dnp) problems.push('模块里没有写取值，没法核对') }
    else if (got === undefined || Math.abs(got.value - want.value) > want.value * 1e-6) problems.push(`取值是 ${device.value ?? '（库里没写）'}，模块要 ${part.value}`)
    const [wantTolerance, gotTolerance] = [percent(part.tolerance), percent(device.tolerance)]
    if (Number.isFinite(wantTolerance) && !(gotTolerance <= wantTolerance)) problems.push(`精度是 ${device.tolerance ?? '（库里没写）'}，模块要 ${part.tolerance} 以内`)
    else if (part.tolerance?.endsWith('pF') && plain(device.tolerance) !== plain(part.tolerance)) problems.push(`精度是 ${device.tolerance ?? '（库里没写）'}，模块要 ±${part.tolerance}`)
  }
  if (part.voltage_v !== undefined && !(volts(device.voltage) >= part.voltage_v)) problems.push(`耐压是 ${device.voltage ?? '（库里没写）'}，模块要不低于 ${part.voltage_v}V`)
  if (part.dielectric !== undefined && !same(part.dielectric, device.dielectric)) problems.push(`介质是 ${device.dielectric ?? '（库里没写）'}，模块要 ${part.dielectric}`)
  if (part.kind === 'led' && part.color !== undefined && part.color.replace(/色$/u, '') !== (device.color ?? '').replace(/色$/u, '')) problems.push(`颜色是 ${device.color ?? '（库里没写）'}，模块要 ${part.color}`)
  return problems
}

/** 引脚名都不重复、两边正好一样时，按名字给出对照，供 AI 对着手册确认。 */
function byName(mine, theirs) {
  const names = pins => pins.map(pin => plain(nameOf(pin)))
  const [a, b] = [names(mine), names(theirs)]
  if (a.includes('') || new Set(a).size !== a.length || new Set(b).size !== b.length || !a.every(name => b.includes(name))) return undefined
  return mine.map((pin, i) => ({ from: pin.number, to: theirs[b.indexOf(a[i])].number }))
}

const arrows = pairs => listed(pairs.map(({ from, to }) => `${from}→${to}`))

/**
 * 逐脚核对。返回 {pins, extra, problems}：pins 是 [{module, library, name?}]。
 * 编号相同、名字也相同才算对上；阻容这类没有引脚名、两脚通用的，编号相同就行。
 */
export function matchPins(mine, theirs, choice, nets, kind) {
  const problems = []
  const numbers = theirs.map(pin => pin.number)
  const repeated = [...new Set(numbers.filter((number, i) => numbers.indexOf(number) !== i))]
  if (repeated.length > 0) return { problems: [`立创符号上有几个引脚共用编号 ${listed(repeated)}，画图时分不清，换一颗料`] }
  const at = new Map(theirs.map(pin => [pin.number, pin]))
  const show = pin => `${pin.number}${nameOf(pin) === undefined ? '' : `(${pin.name})`}`
  let pairs
  if (choice.pins !== undefined) {
    const [from, to] = [choice.pins.map(item => item.from), choice.pins.map(item => item.to)]
    const missing = mine.filter(pin => !from.includes(pin.number)).map(show)
    const unknown = [...from.filter(number => !mine.some(pin => pin.number === number)).map(number => `模块没有 ${number} 脚`), ...to.filter(number => !at.has(number)).map(number => `立创符号没有 ${number} 脚`)]
    if (new Set(from).size !== from.length || new Set(to).size !== to.length) problems.push('pins 里有引脚写了两次')
    if (missing.length > 0) problems.push(`pins 漏了 ${listed(missing)}`)
    problems.push(...unknown)
    pairs = choice.pins
    // 名字在立创符号上找得到，却接到了别的脚：就是接反、接错了，写什么依据都不行。
    for (const { from: number, to: other } of problems.length > 0 ? [] : pairs) {
      const [pin, target] = [mine.find(item => item.number === number), at.get(other)]
      const want = nameOf(pin) === undefined ? '' : pole(nameOf(pin), kind)
      const right = want === '' ? [] : theirs.filter(item => pole(nameOf(item), kind) === want)
      if (right.length > 0 && !right.includes(target)) problems.push(`pins 把模块的 ${show(pin)} 接到了立创的 ${show(target)}，叫这个名字的是 ${listed(right.map(show))}`)
    }
  } else {
    // 只有一边有名字也不算对上：立创的钽电容标了 +、-，模块里只有 1、2，照编号接可能正负接反。
    const off = mine.filter((pin) => { const other = at.get(pin.number); return other === undefined || ((nameOf(pin) ?? nameOf(other)) !== undefined && !same(nameOf(pin), nameOf(other))) })
    if (off.length > 0) {
      const guess = byName(mine, theirs)
      problems.push(`引脚对不上：模块是 ${listed(mine.map(show))}；立创符号是 ${listed(theirs.map(show))}。${guess ? `按名字应该是 ${arrows(guess)}，` : ''}对着手册确认后写 pins 和 pins_why`)
    }
    pairs = mine.map(pin => ({ from: pin.number, to: pin.number }))
  }
  const used = new Set(pairs.map(pair => pair.to))
  const spare = theirs.filter(pin => !used.has(pin.number))
  const extra = choice.extra ?? []
  const unsaid = spare.filter(pin => !extra.some(item => item.pin === pin.number))
  if (problems.length === 0 && unsaid.length > 0) problems.push(`立创符号多出 ${listed(unsaid.map(show))}，模块里没有：对着手册写进 extra，接哪个网络或 NC`)
  for (const [i, { pin, net }] of extra.entries()) {
    if (extra.findIndex(item => item.pin === pin) !== i) problems.push(`extra 里 ${pin} 脚写了两次`)
    if (!spare.some(item => item.number === pin)) problems.push(`extra 里的 ${pin} 脚不是多出来的引脚`)
    if (net !== 'NC' && !nets.includes(net)) problems.push(`extra 里 ${pin} 脚接的 ${net} 不是模块的网络`)
  }
  if ((choice.pins !== undefined || extra.length > 0) && choice.pins_why === undefined) problems.push('写了 pins 或 extra，要在 pins_why 里写手册依据')
  if (problems.length > 0) return { problems }
  return {
    problems,
    pins: pairs.map(({ from, to }) => {
      const [name, other] = [nameOf(mine.find(pin => pin.number === from)), nameOf(at.get(to))]
      return { module: from, library: to, ...(name === undefined ? {} : { name }), ...(other === undefined || same(name, other) ? {} : { library_name: other }) }
    }),
    ...(extra.length > 0 ? { extra: extra.map(({ pin, net }) => ({ library: pin, net })) } : {}),
  }
}

/** 定料、画图只对草稿做：批准过的模块要改，先拷一份出来。 */
export function onlyDraft(data) {
  if (['usable', 'retired'].includes(data.status)) throw bad(`${data.id} 是批准过的模块，不能直接改：先跑 wishproof module edit --id ${data.id}，拷一份草稿出来改，改好再批准`)
}

/** 定料依据的内容：器件和连接变了，定过的料就不算数。 */
export const circuitDigest = data => createHash('sha256').update(JSON.stringify([data.parts, data.nets, data.no_connect, data.unspecified ?? []])).digest('hex')

/** 核对选好的料。devices 是 editorLibrary().details 的结果。 */
export function checkBinding(data, choices, devices) {
  const problems = []
  checkValue(choices, BIND_SCHEMA, '', problems)
  if (problems.length > 0) return { problems }
  // 不贴的器件可以不选；要画图就得选一颗，不然没有符号。
  const placed = data.parts.filter(part => !part.dnp)
  const found = new Map(devices.map(device => [device.lcsc, device]))
  const chosen = choices.parts.map(item => item.ref)
  for (const ref of new Set(chosen.filter((ref, i) => chosen.indexOf(ref) !== i))) problems.push(`${ref} 选了两次`)
  for (const ref of chosen) if (!data.parts.some(part => part.ref === ref)) problems.push(`模块里没有 ${ref}`)
  const without = placed.filter(part => !chosen.includes(part.ref)).map(part => part.ref)
  if (without.length > 0) problems.push(`${listed(without)} 还没有选料`)
  const parts = []
  for (const choice of choices.parts) {
    const part = data.parts.find(item => item.ref === choice.ref)
    if (part === undefined) continue
    const device = found.get(choice.lcsc)
    if (device === undefined) { problems.push(`${part.ref}：系统库里没有 ${choice.lcsc}`); continue }
    const at = `${part.ref}（${choice.lcsc} ${device.mpn}）`
    if (device.pins === undefined) { problems.push(`${at}：读不到立创符号的引脚：${device.pinsError ?? '原因不明'}`); continue }
    const { problems: wrong, pins, extra } = matchPins(modulePins(data, part.ref), device.pins, choice, data.nets.map(net => net.name), part.kind)
    // 多出来的脚和别的脚同名（如散热片就是输出脚），只能接同一个网络；名字就叫地的，不能接到别的网络上。
    for (const item of extra ?? []) {
      const { name } = device.pins.find(pin => pin.number === item.library)
      const twins = pins.filter(pin => same(pin.name, name) || same(pin.library_name, name)).map(pin => modulePins(data, part.ref).find(own => own.number === pin.module).net).filter(net => net !== 'NC')
      if (item.net !== 'NC' && twins.length > 0 && !twins.includes(item.net)) wrong.push(`多出的 ${item.library} 脚叫 ${name}，同名的脚接 ${listed([...new Set(twins)])}，不能接到 ${item.net}`)
      else if (item.net !== 'NC' && /ground/u.test(inferNetKind(plain(name))) && !/ground/u.test(data.nets.find(net => net.name === item.net).kind)) wrong.push(`多出的 ${item.library} 脚叫 ${name}，不能接到 ${item.net}`)
    }
    problems.push(...[...checkSpec(part, device), ...wrong].map(problem => `${at}：${problem}`))
    if (wrong.length > 0) continue
    parts.push({
      ref: part.ref, lcsc: device.lcsc, mpn: device.mpn, manufacturer: device.manufacturer, package: device.footprint, class: device.partClass,
      // 库里电阻的温度系数和电容的介质是同一个字段。
      ...Object.fromEntries(['value', 'tolerance', 'voltage', ...(part.kind === 'capacitor' ? ['dielectric'] : []), 'color'].filter(key => device[key]).map(key => [key, device[key]])),
      why: choice.why, pins, ...(extra ? { extra } : {}), ...(choice.pins_why ? { pins_why: choice.pins_why } : {}),
    })
  }
  return { problems, parts }
}

/** 引脚编号或名字和模块不一样的器件：[{ref, map}]。最容易接错的地方，单独列给人看。 */
export const renumbered = parts => parts.filter(part => part.pins.some(pin => pin.module !== pin.library || pin.library_name) || part.extra).map(part => ({ ref: part.ref, map: [part.pins.filter(pin => pin.module !== pin.library || pin.library_name).map(pin => (pin.library_name ? `${pin.module}${pin.name ? `(${pin.name})` : ''}→${pin.library}(${pin.library_name})` : `${pin.module}→${pin.library}${pin.name ? `(${pin.name})` : ''}`)).join('、'), ...[...new Set((part.extra ?? []).map(item => item.net))].map(net => `多出的 ${part.extra.filter(item => item.net === net).map(item => item.library).join('、')} ${net === 'NC' ? '悬空' : `接 ${net}`}`)].filter(Boolean).join('；') }))

/** 定料结果的内容，不含时间。 */
export const bindingDigest = binding => createHash('sha256').update(JSON.stringify(binding.parts)).digest('hex')

/** 模块文件夹里的定料记录。没有时是 undefined；模块的器件或连接改过以后带 stale。 */
export async function readBinding(folder, data) {
  const text = await readFile(join(folder, 'binding.json'), 'utf8').catch((error) => { if (error.code !== 'ENOENT') throw error })
  if (text === undefined) return undefined
  const binding = JSON.parse(text)
  return binding.circuit === circuitDigest(data) ? binding : { ...binding, stale: true }
}

/**
 * 给模块定料。不给 choices 时返回要求和按型号搜到的候选；给了就到库里核对，全对才写 binding.json。
 * @param {{dir: string, choices?: object, from?: string}} options from 是 wishproof kicad 的结果目录，给了就带上原作者填的编号当线索
 */
export async function bindModule({ dir, choices, from }, { library = editorLibrary(), now = new Date() } = {}) {
  const folder = resolve(dir)
  const data = await readJson(join(folder, 'module.json'))
  onlyDraft(data)
  const { errors } = checkModule(data)
  if (errors.length > 0) throw bad(`module.json 有错，先改好：${errors.join('；')}`)
  const placed = data.parts
  // 芯片、二极管这类只认完整型号，没补上之前选不了。
  const nameless = checkModule(data).gaps.filter(gap => /缺(.*、)?(完整型号|取值|颜色)/u.test(gap))
  if (nameless.length > 0) throw bad(`先把这些补进 module.json 再定料：${nameless.join('；')}`)
  if (choices === undefined || Object.keys(choices).length === 0) {
    const hints = new Map((from === undefined ? [] : (await readNetlist(from)).parts).map(part => [part.ref, part.lcsc]))
    const parts = []
    for (const part of placed) {
      const { source_ref: source, added: _added, assumed: _assumed, optional: _optional, ...wanted } = part
      const candidates = part.mpn === undefined ? undefined : (await library.search(part.mpn, { size: 20 })).items.filter(item => same(item.mpn, part.mpn)).map(({ lcsc, mpn, footprint, partClass, flags }) => ({ lcsc, mpn, footprint, partClass, flags }))
      parts.push({ ...wanted, ...(hints.get(source) ? { hint: hints.get(source) } : {}), ...(candidates ? { candidates } : {}) })
    }
    return { state: 'needs_parts', instructions: INSTRUCTIONS, schema: BIND_SCHEMA, parts }
  }
  const ids = [...new Set((Array.isArray(choices.parts) ? choices.parts : []).map(item => item?.lcsc).filter(id => typeof id === 'string'))]
  const { problems, parts } = checkBinding(data, choices, ids.length === 0 ? [] : await library.details(ids))
  // 选型闸门会查封装，模块的料又不许换：这里不查，用到模块的工程就会在那一步卡死。
  const packages = await checkPackages(library, ids)
  for (const choice of Array.isArray(choices.parts) ? choices.parts : []) for (const problem of packages.get(choice?.lcsc) ?? []) problems.push(`${choice.ref}（${choice.lcsc}）：${problem}`)
  if (problems.length > 0) return { state: 'rejected', problems }
  await writeFile(join(folder, 'binding.json'), `${JSON.stringify({ format: 1, at: now.toISOString(), circuit: circuitDigest(data), parts }, null, 2)}\n`)
  return { state: 'bound', file: join(folder, 'binding.json'), parts: parts.map(({ ref, lcsc, mpn, class: level }) => ({ ref, lcsc, mpn, class: level })), renumbered: renumbered(parts) }
}
