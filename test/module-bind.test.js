import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { normalizeDetails } from '../src/eda.js'
import { bindModule, checkBinding, matchPins, modulePins, readBinding, renumbered } from '../src/module-bind.js'

/** 编造的模块：芯片、电阻、电容、发光管，另有一颗不贴的电容。 */
const module = () => ({
  format: 1, id: 'charger-xc100', version: 1, status: 'draft', trust: 'reference',
  card: { category: '充电', function: '充电', core: 'U1', not_for: [], notes: [] },
  parts: [
    { ref: 'U1', kind: 'ic', mpn: 'XC100-42/OT', package: 'SOT-23-5', source_ref: 'U1' },
    { ref: 'R1', kind: 'resistor', value: '10kΩ', tolerance: '1%', package: '0402', source_ref: 'R1' },
    { ref: 'C1', kind: 'capacitor', value: '4.7uF', tolerance: '10%', voltage_v: 10, dielectric: 'X5R', package: '0603', source_ref: 'C1' },
    { ref: 'D1', kind: 'led', color: '红', package: '0603', source_ref: 'D1' },
    { ref: 'C2', kind: 'capacitor', dnp: true, package: '0603', source_ref: 'C2' },
  ],
  nets: [
    { name: 'VIN', kind: 'power', source_net: 'a', pins: ['U1.1(VDD)', 'C1.1', 'D1.2(A)', 'C2.1'] },
    { name: 'GND', kind: 'ground', source_net: 'b', pins: ['U1.2(VSS)', 'C1.2', 'R1.1', 'C2.2'] },
    { name: 'PROG', kind: 'signal', source_net: 'c', pins: ['U1.3(PROG)', 'R1.2'] },
    { name: 'STAT', kind: 'signal', source_net: 'd', pins: ['U1.4(~{STAT})', 'D1.1(K)'] },
  ],
  no_connect: ['U1.5(NC)'],
  ports: [{ net: 'VIN', role: 'power_in', required: true }, { net: 'GND', role: 'ground', required: true }],
  params: [], texts: [], excluded: [], changes: [],
  sources: [{ id: 'own', role: 'primary', type: 'own', title: 'x', ai_generated: false }],
})
const pins = text => text.split(' ').map((item) => { const [number, name = number] = item.split(':'); return { number, name } })
const device = (lcsc, mpn, footprint, text, more = {}) => ({ lcsc, mpn, footprint, manufacturer: 'X', partClass: 'Basic Part', lcscName: '', flags: [], pins: pins(text), ...more })
const library = () => ({
  C1: device('C1', 'XC100-42/OT', 'SOT-23-5', '1:VDD 2:VSS 3:PROG 4:STAT 5:NC'),
  C2: device('C2', '0402WGF1002TCE', '0402', '2 1', { value: '10kΩ', tolerance: '±1%', voltage: '50V' }),
  C3: device('C3', 'CL10A475', '0603', '1 2', { value: '4.7uF', tolerance: '±10%', voltage: '16V', dielectric: 'X5R' }),
  C4: device('C4', 'KT-0603R', '0603', '2:K 1:A', { color: '红色' }),
})
const choices = () => ({ parts: [
  { ref: 'U1', lcsc: 'C1', why: 'x' }, { ref: 'R1', lcsc: 'C2', why: 'x' }, { ref: 'C1', lcsc: 'C3', why: 'x' },
  { ref: 'D1', lcsc: 'C4', why: 'x', pins: [{ from: '1', to: '2' }, { from: '2', to: '1' }], pins_why: '手册第 2 页：1 脚是正极' },
] })
const change = (make, edit) => { const value = make(); edit(value); return value }
const check = (edit = () => {}, stock = library(), data = module()) => checkBinding(data, change(choices, edit), Object.values(stock))

test('全对时：每个要贴的器件一条，记下料和逐脚对照；不贴的不用选', () => {
  const { problems, parts } = check()
  assert.deepEqual(problems, [])
  assert.deepEqual(parts.map(part => part.ref), ['U1', 'R1', 'C1', 'D1'])
  assert.deepEqual(parts[3].pins, [{ module: '1', library: '2', name: 'K' }, { module: '2', library: '1', name: 'A' }])
  assert.deepEqual(modulePins(module(), 'U1').map(pin => [pin.number, pin.name, pin.net]), [['1', 'VDD', 'VIN'], ['2', 'VSS', 'GND'], ['3', 'PROG', 'PROG'], ['4', '~{STAT}', 'STAT'], ['5', 'NC', 'NC']])
})

test('发光管正负极编号相反：不写对照就停下，给出按名字的对照；没有依据也不行', () => {
  const plain = check((value) => { delete value.parts[3].pins; delete value.parts[3].pins_why }).problems
  assert.equal(plain.length, 1)
  assert.match(plain[0], /^D1（C4 KT-0603R）：引脚对不上：模块是 1\(K\)、2\(A\)；立创符号是 2\(K\)、1\(A\)。按名字应该是 1→2、2→1，对着手册确认/u)
  assert.match(check((value) => { delete value.parts[3].pins_why }).problems.join(), /要在 pins_why 里写手册依据/u)
})

test('规格不对的都拦下', () => {
  for (const [id, edit, pattern] of [
    ['C1', { mpn: 'XC100-43/OT' }, /型号是 XC100-43\/OT，模块要 XC100-42\/OT/u],
    ['C2', { value: '1kΩ' }, /取值是 1kΩ，模块要 10kΩ/u],
    ['C2', { value: undefined }, /取值是 （库里没写）/u],
    ['C2', { tolerance: '±5%' }, /精度是 ±5%，模块要 1% 以内/u],
    ['C2', { tolerance: undefined }, /精度是 （库里没写）/u],
    ['C2', { footprint: '0603' }, /封装是 0603，模块要 0402/u],
    ['C3', { voltage: '6.3V' }, /耐压是 6\.3V，模块要不低于 10V/u],
    ['C3', { voltage: undefined }, /耐压是 （库里没写）/u],
    ['C3', { dielectric: 'Y5V' }, /介质是 Y5V，模块要 X5R/u],
    ['C4', { color: '绿色' }, /颜色是 绿色，模块要 红/u],
    ['C1', { flags: ['discontinued'], lcscName: '停产' }, /已停产/u],
    ['C1', { flags: ['community'] }, /社区器件/u],
    ['C1', { pins: undefined, pinsError: '没有符号' }, /读不到立创符号的引脚：没有符号/u],
  ]) {
    const stock = library()
    Object.assign(stock[id], edit)
    const { problems } = check(undefined, stock)
    assert.equal(problems.length, 1, problems.join('\n'))
    assert.match(problems[0], pattern)
  }
  const stock = library()
  Object.assign(stock.C2, { value: '10KΩ', tolerance: '±0.5%' })
  Object.assign(stock.C3, { voltage: '2kV' })
  assert.deepEqual(check(undefined, stock).problems, [], '更好的精度、更高的耐压可以')
})

test('选料清单本身要对', () => {
  for (const [edit, pattern] of [
    [value => { value.parts.pop() }, /D1 还没有选料/u],
    [value => { value.parts.push(value.parts[0]) }, /U1 选了两次/u],
    [value => { value.parts.push({ ref: 'C9', lcsc: 'C3', why: 'x' }) }, /模块里没有 C9/u],
    [value => { value.parts[0].lcsc = 'C99' }, /U1：系统库里没有 C99/u],
    [value => { value.parts[0].lcsc = 'LM358' }, /写法不对/u],
    [value => { delete value.parts[0].why }, /why 没有写/u],
  ]) assert.match(check(edit).problems.join(), pattern)
  // 不贴的可以不选；要画图时选一颗，取值没写也行，封装还是要对。
  assert.equal(check((value) => { value.parts.push({ ref: 'C2', lcsc: 'C3', why: '借符号' }) }).parts.length, 5)
  assert.match(check((value) => { value.parts.push({ ref: 'C2', lcsc: 'C2', why: 'x' }) }).problems.join(), /C2（C2 .*封装是 0402，模块要 0603/u)
})

test('引脚对照：漏写、写重、写错都报；多出来的引脚要交代；共用编号的不收', () => {
  const mine = [{ number: '1', name: 'A' }, { number: '2', name: 'B' }]
  const match = (text, choice = {}) => matchPins(mine, pins(text), { pins_why: 'x', ...choice }, ['GND'])
  assert.match(match('1:B 2:A', { pins: [{ from: '1', to: '2' }] }).problems.join(), /pins 漏了 2\(B\)/u)
  assert.match(match('1:B 2:A', { pins: [{ from: '1', to: '2' }, { from: '2', to: '2' }] }).problems.join(), /写了两次/u)
  assert.match(match('1:B 2:A', { pins: [{ from: '1', to: '2' }, { from: '2', to: '7' }] }).problems.join(), /立创符号没有 7 脚/u)
  assert.match(match('1:B 2:A', { pins: [{ from: '1', to: '2' }, { from: '9', to: '1' }] }).problems.join(), /漏了 2\(B\).*模块没有 9 脚/u)
  assert.match(match('1:X 2:B').problems.join(), /^(?!.*按名字).*对着手册确认/u, '名字不一样时不给建议')
  assert.match(match('1:A').problems.join(), /引脚对不上/u)
  assert.match(match('1:A 2:B 3:EP').problems.join(), /立创符号多出 3\(EP\)，模块里没有/u)
  assert.deepEqual(match('1:A 2:B 3:EP', { extra: [{ pin: '3', net: 'GND' }] }).extra, [{ library: '3', net: 'GND' }])
  assert.deepEqual(match('1:A 2:B 3:EP', { extra: [{ pin: '3', net: 'NC' }] }).problems, [])
  assert.match(match('1:A 2:B 3:EP', { extra: [{ pin: '3', net: 'VCC' }] }).problems.join(), /VCC 不是模块的网络/u)
  assert.match(match('1:A 2:B', { extra: [{ pin: '2', net: 'GND' }] }).problems.join(), /2 脚不是多出来的引脚/u)
  assert.match(match('1:A 2:B 2:B').problems.join(), /共用编号 2/u)
  assert.deepEqual(matchPins([{ number: '1' }, { number: '2' }], pins('2 1'), {}, []).pins, [{ module: '1', library: '1' }, { module: '2', library: '2' }], '阻容没有引脚名')
})

test('库里的字段整理成规格；没写的不当成有', () => {
  const raw = { name: 'x', otherProperty: { 'Supplier Part': 'C19666', 'Manufacturer Part': 'CL10', Value: '4.7uF', Tolerance: '±10%', 'Voltage Rating': '16V', 'Temperature Coefficient': 'X5R', 'Illumination Color': '-', 'Supplier Footprint': '0603' }, pins: pins('1 2') }
  const { lcsc, tolerance, voltage, dielectric, color, pins: read } = normalizeDetails(raw)
  assert.deepEqual([lcsc, tolerance, voltage, dielectric, color, read.length], ['C19666', '±10%', '16V', 'X5R', undefined, 2])
})

test('整个流程：先给要求和候选，核对通过才写 binding.json；模块改了定料就作废', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-bind-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const save = data => writeFile(join(dir, 'module.json'), JSON.stringify(data))
  await save(module())
  const stock = library()
  const fake = { search: async key => ({ items: Object.values(stock).filter(item => item.mpn.startsWith(key.slice(0, 5))).concat(device('C8', 'XC100-43/OT', 'SOT-23-5', '1')) }), details: async ids => ids.map(id => stock[id]).filter(Boolean) }
  const brief = await bindModule({ dir }, { library: fake })
  assert.deepEqual([brief.state, brief.parts.map(part => part.ref), brief.parts[0].candidates.map(item => item.lcsc), brief.parts[1].candidates], ['needs_parts', ['U1', 'R1', 'C1', 'D1', 'C2'], ['C1'], undefined], '只列型号完全相同的')
  const wrong = await bindModule({ dir, choices: change(choices, (value) => { value.parts[1].lcsc = 'C3' }) }, { library: fake })
  assert.equal(wrong.state, 'rejected')
  assert.deepEqual(await readdir(dir), ['module.json'], '没过不写')
  const thin = await bindModule({ dir, choices: choices() }, { library: { ...fake, packages: async ids => Object.fromEntries(ids.map(id => [id, id === 'C2' ? { silk: [3.937] } : { silk: [10] }])) } })
  assert.equal(thin.state, 'rejected')
  assert.deepEqual([thin.problems.length, /^R1（C2）：库里的封装丝印太细/u.test(thin.problems[0])], [1, true], '选型闸门会退的封装，定料时就退')
  assert.deepEqual(await readdir(dir), ['module.json'])
  const done = await bindModule({ dir, choices: choices() }, { library: fake })
  assert.deepEqual([done.state, done.renumbered], ['bound', [{ ref: 'D1', map: '1→2(K)、2→1(A)' }]])
  assert.equal((await readBinding(dir, module())).stale, undefined)
  assert.equal((await readBinding(dir, change(module, (value) => { value.parts[1].value = '20kΩ' }))).stale, true)
  assert.equal((await readBinding(dir, change(module, (value) => { value.card.function = '别的说明' }))).stale, undefined, '只改说明不影响')
  assert.equal(JSON.parse(await readFile(join(dir, 'binding.json'), 'utf8')).parts.length, 4)
  await save(change(module, (value) => { delete value.parts[0].mpn }))
  await assert.rejects(bindModule({ dir }, { library: fake }), /先把这些补进 module\.json 再定料：U1 缺完整型号/u)
  await rm(join(dir, 'binding.json'))
  assert.equal(await readBinding(dir, module()), undefined)
})

test('型号里的小数点算数：5V 的管子不能拿 50V 的顶', () => {
  const data = change(module, (value) => { value.parts[0].mpn = 'SMBJ5.0A' })
  const stock = mpn => change(library, (value) => { value.C1.mpn = mpn })
  assert.match(check(undefined, stock('SMBJ50A'), data).problems.join(), /型号是 SMBJ50A，模块要 SMBJ5\.0A/u)
  assert.deepEqual(check(undefined, stock('smbj5.0a'), data).problems, [])
  const pf = change(module, (value) => { value.parts[2].tolerance = '1.0pF' })
  assert.match(check(undefined, change(library, (value) => { value.C3.tolerance = '±10pF' }), pf).problems.join(), /精度是 ±10pF，模块要 ±1\.0pF/u)
})

test('只有立创那边标了正负极，也要对着手册确认，并列给人看', () => {
  const polar = change(library, (value) => { value.C3.pins = pins('1:- 2:+') })
  assert.match(check(undefined, polar).problems.join(), /C1（C3 CL10A475）：引脚对不上：.*立创符号是 1\(-\)、2\(\+\)/u)
  const { problems, parts } = check((value) => { Object.assign(value.parts[2], { pins: [{ from: '1', to: '2' }, { from: '2', to: '1' }], pins_why: '第 1 页' }) }, polar)
  assert.deepEqual([problems, renumbered(parts).map(item => item.map)], [[], ['1→2(+)、2→1(-)', '1→2(K)、2→1(A)']])
})

test('写了对照也不能把 K 接到 A；编号没变、名字变了的也列给人看', () => {
  const straight = (value) => { value.parts[3].pins = [{ from: '1', to: '1' }, { from: '2', to: '2' }] }
  assert.match(check(straight).problems.join(), /pins 把模块的 1\(K\) 接到了立创的 1\(A\)，叫这个名字的是 2\(K\)/u)
  const other = change(library, (value) => { value.C4.pins = pins('1:C 2:P') })
  const { problems, parts } = check(straight, other)
  assert.deepEqual([problems, renumbered(parts)], [[], [{ ref: 'D1', map: '1(K)→1(C)、2(A)→2(P)' }]])
  const twice = matchPins([{ number: '1' }], pins('1 2'), { extra: [{ pin: '2', net: 'GND' }, { pin: '2', net: 'VIN' }], pins_why: 'x' }, ['GND', 'VIN'])
  assert.match(twice.problems.join(), /2 脚写了两次/u)
  const pad = change(library, (value) => { value.C1.pins = pins('1:VDD 2:VSS 3:PROG 4:STAT 5:NC 6:GND') })
  const spare = net => check((value) => { Object.assign(value.parts[0], { extra: [{ pin: '6', net }], pins_why: '第 1 页' }) }, pad).problems
  assert.match(spare('VIN').join(), /多出的 6 脚叫 GND，不能接到 VIN/u)
  assert.deepEqual(spare('GND'), [])
})

test('正负极换了叫法也认得：+、- 写反要拦；瞬态抑制管只认字母', () => {
  const flipped = (value) => { value.parts[3].pins = [{ from: '1', to: '2' }, { from: '2', to: '1' }] }
  const named = text => change(library, (value) => { value.C4.pins = pins(text) })
  for (const text of ['1:- 2:+', '1:C 2:A', '1:Cathode 2:Anode']) assert.match(check(flipped, named(text)).problems.join(), /pins 把模块的 1\(K\) 接到了立创的 2/u, text)
  assert.deepEqual(check(flipped, named('1:+ 2:-')).problems, [])
  const tvs = change(module, (value) => { Object.assign(value.parts[3], { kind: 'protection', mpn: 'KT-0603R' }) })
  assert.match(check(flipped, named('1:C 2:A'), tvs).problems.join(), /pins 把模块的 1\(K\)/u)
  assert.deepEqual(check(flipped, named('1:- 2:+'), tvs).problems, [], '管子反着用，+、- 标在哪头说不准')
})

test('多出来的脚和别的脚同名：只能接同一个网络', () => {
  const tab = change(library, (value) => { value.C1.pins = pins('1:VDD 2:VSS 3:PROG 4:STAT 5:NC 6:PROG') })
  const wire = net => check((value) => { Object.assign(value.parts[0], { extra: [{ pin: '6', net }], pins_why: '第 1 页' }) }, tab).problems.join()
  assert.match(wire('GND'), /多出的 6 脚叫 PROG，同名的脚接 PROG，不能接到 GND/u)
  assert.match(wire('VIN'), /不能接到 VIN/u)
  assert.equal(wire('PROG') + wire('NC'), '')
})
