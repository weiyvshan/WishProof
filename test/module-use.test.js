import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { EdaError } from '../src/eda.js'
import { createCoreRunner } from '../src/gates/core.js'
import { createErcRunner } from '../src/gates/schematic.js'
import { createSelectionRunner } from '../src/gates/selection.js'
import { readContract, runLedger } from '../src/ledger.js'
import { checkModule, moduleDigest } from '../src/library.js'
import { circuitDigest } from '../src/module-bind.js'
import { assignRefs, checkNeeds, matchModules, mergeModules, misfit, moduleNotes, moduleTexts, outgrown, moduleWarnings, setUpModules } from '../src/module-use.js'
import { agentLedger, runWish } from '../src/run.js'

/** 编造的充电模块：充电电流由 R9 调，发光管可以不放，立创符号的正负极编号和模块相反。 */
const charger = () => ({
  format: 1, id: 'charger-x', version: 2, status: 'usable', trust: 'reference',
  card: { category: '充电', function: '单节锂电充电', core: 'U6', not_for: ['边充边用'], notes: [{ text: '没标步骤的' }, { text: 'USB 要 1A', stage: ['choose'] }, { text: 'U6 的热从 R9 旁边走，别学 U61', when: '画板时', stage: ['layout'] }] },
  parts: [
    { ref: 'U6', kind: 'ic', mpn: 'X831', package: 'SOT-23-5', source_ref: 'U6' },
    { ref: 'R9', kind: 'resistor', value: '10kΩ', tolerance: '1%', package: '0402', source_ref: 'R9' },
    { ref: 'D3', kind: 'led', color: '红', package: '0603', source_ref: 'D3', optional: '不要指示灯时不放' },
  ],
  nets: [
    { name: 'VBUS', kind: 'power', pins: ['U6.1(VDD)', 'D3.2(A)'] }, { name: 'GND', kind: 'ground', pins: ['U6.2(VSS)', 'R9.1'] },
    { name: 'VBAT', kind: 'power', pins: ['U6.3(VBAT)'] }, { name: 'PROG', kind: 'signal', pins: ['U6.4(PROG)', 'R9.2'] },
    { name: 'STAT', kind: 'signal', pins: ['U6.5(STAT)', 'D3.1(K)'] }, { name: 'SENSE', kind: 'signal', pins: ['U6.6(NTC)'] },
  ],
  no_connect: ['U6.7(NC)'],
  ports: [
    { net: 'VBUS', role: 'power_in', required: true, min_v: 4.5, max_v: 6, max_ma: { param: 'charge_ma' }, needs: ['插座处加瞬态抑制管'], basis: 'x' },
    { net: 'VBAT', role: 'power_out', required: true, min_v: 0, max_v: 4.232, max_ma: { param: 'charge_ma' }, basis: 'x' },
    { net: 'GND', role: 'ground', required: true },
    { net: 'STAT', role: 'signal_out', required: false, min_v: 0, max_v: 6, interfaces: ['gpio'], basis: 'x' },
    { net: 'SENSE', role: 'signal_in', required: false, min_v: 0, max_v: 6, basis: 'x' },
  ],
  params: [{ id: 'charge_ma', unit: 'mA', expr: '1000*1000/R9', default: 100, min: 15, max: 500, basis: 'x' }],
  texts: [{ id: 'i', kind: 'formula', text: '{R9}：1000V / {R9.value} = {charge_ma}' }],
  sources: [{ id: 'ds', role: 'primary', type: 'datasheet', mpn: 'X831', version: 'G', pages: [17] }], changes: [],
})
const same = (...numbers) => numbers.map(number => ({ module: String(number), library: String(number) }))
const binding = () => ({ format: 1, circuit: circuitDigest(charger()), parts: [
  { ref: 'U6', lcsc: 'C1', mpn: 'X831', pins: same(1, 2, 3, 4, 5, 6, 7), extra: [{ library: '8', net: 'GND' }, { library: '9', net: 'NC' }] },
  { ref: 'R9', lcsc: 'C2', mpn: 'R10K', pins: same(1, 2) },
  { ref: 'D3', lcsc: 'C3', mpn: 'KT', pins: [{ module: '1', library: '2' }, { module: '2', library: '1' }] },
] })
const entry = (edit = () => {}) => { const data = charger(); edit(data); return { id: data.id, dir: 'none', private: false, data, drawing: undefined, binding: binding() } }
const change = (make, edit) => { const value = make(); edit(value); return value }
const budget = () => ({
  revision: 1,
  blocks: [{ name: '充电', function: '充电' }, { name: 'USB/插座', function: '取电' }],
  rails: [{ name: 'VBUS', min_v: 4.75, max_v: 5.25, source: 'input' }, { name: 'VBAT', min_v: 3, max_v: 4.2, source: 'input' }],
  loads: [{ block: '充电', rail: 'VBUS', max_ma: 310 }, { block: '充电', rail: 'VBAT', max_ma: 0.01 }],
})
const need = (more = {}) => ({ block: '充电', category: '充电', power: [{ role: 'power_in', rail: 'VBUS', max_ma: 310 }, { role: 'power_out', rail: 'VBAT', max_ma: 300 }], interfaces: [], ...more })
const rails = () => new Map(budget().rails.map(rail => [rail.name, rail]))

test('测试用的模块本身成立', () => assert.deepEqual(checkModule(change(charger, (data) => { data.status = 'draft' })), { errors: [], gaps: [] }))

test('筛模块：电流看能不能调到，电池只比最高电压；不合适的说明原因', () => {
  assert.deepEqual(misfit(need(), charger(), rails()), [])
  const why = (edit, change2 = () => {}) => { const item = need(); edit(item); const data = charger(); change2(data); return misfit(item, data, rails()).join() }
  assert.match(why((item) => { item.power[1].max_ma = 585 }), /VBAT 最多 500mA，要 585mA/u)
  assert.match(why((item) => { item.power[0].rail = 'VBAT' }), /VBUS 最低要 4\.5V，VBAT 会低到 3V/u)
  assert.match(why(() => {}, (data) => { data.ports[0].max_v = 5 }), /最高 5V，VBUS 会到 5\.25V/u)
  assert.match(why(() => {}, (data) => { data.ports[1].max_v = 8.4 }), /VBAT 输出最高 8\.4V，VBAT 要 3～4\.2V/u)
  assert.match(why((item) => { item.interfaces = ['i2c', 'gpio'] }), /^没有 i2c 接口$/u)
  assert.match(why(() => {}, (data) => { data.status = 'retired'; data.retired = { reason: '停产' } }), /已停用：停产/u)
  assert.match(why((item) => { item.power[1].role = 'power_out' }, (data) => { data.ports = data.ports.filter(port => port.role !== 'power_out') }), /没有电源输出，供不了 VBAT/u)
  // 输出电压能调的，看调不调得到。
  const buck = change(charger, (data) => { data.params.push({ id: 'vout', unit: 'V', expr: 'R9', default: 3.3, min: 1.2, max: 3.32 }); Object.assign(data.ports[1], { min_v: { param: 'vout' }, max_v: { param: 'vout' } }) })
  const at = (low, high) => misfit(need(), buck, new Map([...rails(), ['VBAT', { min_v: low, max_v: high }]]))
  assert.deepEqual([at(3.2, 3.4), at(1.75, 1.85)], [[], []])
  assert.match(at(4.9, 5.1).join(), /能调 1\.2～3\.32V，VBAT 要 4\.9～5\.1V/u)
})

test('筛传感器：要测的它测不了就不合适；没写测什么的提醒去看手册', () => {
  const sensor = measures => change(charger, (data) => { data.card.category = '传感器'; if (measures) data.card.measures = measures; data.ports = data.ports.filter(port => port.role !== 'power_out'); data.params = []; data.ports[0].max_ma = 1 })
  const want = { block: '充电', category: '传感器', measures: ['温度', '湿度'], power: [{ role: 'power_in', rail: 'VBUS', max_ma: 1 }], interfaces: [] }
  assert.deepEqual(misfit(want, sensor(['温度', '湿度']), rails()), [])
  assert.deepEqual(misfit(want, sensor(['加速度', '角速度']), rails()), ['测的是加速度、角速度，不测温度、湿度'])
  assert.deepEqual(misfit(want, sensor(['温度']), rails()), ['测的是温度，不测湿度'])
  const [{ fits }] = matchModules([want], [{ id: 'old', data: sensor() }], budget())
  assert.match(fits[0].cautions.join(), /没写测什么，对着手册确认能测温度、湿度/u)
  const problems = (needs, options) => checkNeeds({ module_needs: [needs, { block: 'USB/插座', category: null, why: 'x', power: [], interfaces: [] }] }, budget(), options).join()
  assert.match(problems({ ...want, measures: undefined }), /measures/u)
  const { measures: _measures, ...silent } = want
  assert.match(problems(silent), /“充电”是传感器，要写 measures/u)
  assert.match(problems(need({ measures: ['温度'] })), /不是传感器，不写 measures/u)
  // 以前挑好的没有这一项，重过选型时不为它退回。
  assert.doesNotMatch(outgrown([{ block: '充电' }], new Map([['充电', silent]]), budget()).join(), /measures/u)
})

test('需求要写全：每个功能块、预算里接着的每条轨', () => {
  const data = () => ({ module_needs: [need(), { block: 'USB/插座', category: null, why: '只有插座', power: [], interfaces: [] }] })
  assert.deepEqual(checkNeeds(data(), budget()), [])
  for (const [edit, pattern] of [
    [value => { value.module_needs.pop() }, /没有写：USB\/插座/u],
    [value => { value.module_needs[0].power.shift() }, /还接着 VBUS，power 里没有写/u],
    [value => { delete value.module_needs[1].why }, /没有分类，要写 why/u],
    [value => { value.module_needs[0].category = '供电' }, /只能是/u],
    [value => { value.module_needs[0].power[0].rail = '5V' }, /电源轨 5V 不在系统预算里/u],
    [value => { value.module_needs[1].block = '充电' }, /没有写：USB\/插座.*写了两次/u],
  ]) assert.match(checkNeeds(change(data, edit), budget()).join('；'), pattern)
  const [first, second] = matchModules(data().module_needs, [entry(), entry((item) => { item.id = 'charger-y'; item.status = 'draft' }), entry((item) => { item.id = 'buck'; item.card.category = '降压' })], budget())
  assert.deepEqual([first.fits.map(item => item.id), first.misses, second.fits], [['charger-x'], [{ id: 'charger-y', why: ['还没批准'] }], []])
  assert.deepEqual([first.fits[0].needs, first.fits[0].params], [['VBUS：插座处加瞬态抑制管'], ['charge_ma 现在 100mA，能调 15～500mA']])
})

const kept = (block = '充电') => ({ block, id: 'charger-x', version: 2, data: charger(), binding: binding() })
const answered = [{ need: 'VBUS：插座处加瞬态抑制管', how: 'USB/插座 的 D1' }]
const STOCK = [{ lcsc: 'C9', mpn: 'R3K3', footprint: '0402', flags: [], value: '3.3kΩ', tolerance: '±1%' }]

test('选型时的设定：调参数重算并查范围；要求逐条答复；不能调的不让动', () => {
  const good = setUpModules([kept()], [{ block: '充电', values: [{ ref: 'R9', value: '3.3kΩ', lcsc: 'C9' }], omit: [{ ref: 'D3', why: '不要灯' }], needs: answered }], STOCK)
  assert.deepEqual(good.problems, [])
  assert.deepEqual([good.used[0].parts, good.used[0].params], [[{ ref: 'U6', lcsc: 'C1' }, { ref: 'R9', lcsc: 'C9', value: '3.3kΩ' }], [{ id: 'charge_ma', value: 303, unit: 'mA' }]])
  const bad = (setup, stock = STOCK) => setUpModules([kept()], setup, stock).problems.join('；')
  assert.match(bad(undefined), /要求外部满足这些.*插座处加瞬态抑制管/u)
  assert.match(bad([{ block: '充电', needs: answered, values: [{ ref: 'R9', value: '1kΩ', lcsc: 'C9' }] }]), /取值是 3\.3kΩ，模块要 1kΩ.*charge_ma 算出来是 1000mA，超出 15～500mA/u)
  assert.match(bad([{ block: '充电', needs: answered, values: [{ ref: 'U6', value: 'x', lcsc: 'C9' }] }]), /U6 不能调，只有 R9 可以/u)
  assert.match(bad([{ block: '充电', needs: answered, values: [{ ref: 'R9', value: '3.3kΩ', lcsc: 'C404' }] }]), /系统库里没有 C404/u)
  assert.match(bad([{ block: '充电', needs: answered, omit: [{ ref: 'R9', why: 'x' }] }]), /R9 不是可选的器件/u)
  assert.match(bad([{ block: '别的' }, { block: '充电', needs: answered }]), /“别的”没有用模块/u)
})

test('选型后再核对：调到的值对着轨和需求再查一次，不只是调得到就行', () => {
  const setUp = (max, values = [], extra = {}) => setUpModules([kept()], [{ block: '充电', needs: answered, values }], STOCK, { needs: new Map([['充电', need({ power: [{ role: 'power_in', rail: 'VBUS', max_ma: 310 }, { role: 'power_out', rail: 'VBAT', max_ma: max }] })]]), rails: rails(), ...extra }).problems.join('；')
  assert.match(setUp(300), /VBAT 最多 100mA，要 300mA。在 values 里调 R9/u, '没有调，还是默认的 100mA')
  assert.equal(setUp(300, [{ ref: 'R9', value: '3.3kΩ', lcsc: 'C9' }]), '')
  assert.match(setUp(50), /充电电流有 100mA，只要 50mA，电池会过流/u)
  assert.equal(setUp(100), '')
  // 能调的稳压输出：调得到 1.8V，但没有调。
  const buck = change(charger, (data) => { data.card.category = '降压'; data.params[0] = { id: 'vout', unit: 'V', expr: '0.33*R9/1000', default: 3.3, min: 1.2, max: 3.4 }; Object.assign(data.ports[1], { min_v: { param: 'vout' }, max_v: { param: 'vout' }, max_ma: 1000 }); data.ports[0].max_ma = 500 })
  const low = need({ category: '降压', power: [{ role: 'power_out', rail: '1V8', max_ma: 300 }] })
  const only = new Map([['1V8', { min_v: 1.75, max_v: 1.85 }]])
  assert.deepEqual(misfit(low, buck, only), [])
  assert.match(setUpModules([{ ...kept(), data: buck }], [{ block: '充电', needs: answered }], [], { needs: new Map([['充电', low]]), rails: only }).problems.join(), /VBAT 输出现在是 3\.3V，1V8 要 1\.75～1\.85V/u)
  assert.match(setUpModules([kept()], [{ block: '充电', needs: answered }, { block: '充电', needs: answered }], []).problems.join(), /写了两次/u)
  // 展开时按实际调到的值比，不按能调的范围比。
  const wired = merge({ items: [{ ...kept(), data: buck }], ports: [{ block: '充电', ports: { VBUS: 'VBUS', VBAT: '1V8', GND: 'GND' } }], rail: new Map([...rails(), ...only]) })
  assert.match(wired.problems.join(), /VBAT 输出现在是 3\.3V，1V8 要/u)
})

test('筛模块：路数不够、方向和电流对不上预算、主控的通用引脚', () => {
  const two = new Map([['A', { min_v: 5, max_v: 5 }], ['B', { min_v: 5, max_v: 5 }]])
  const both = need({ power: [{ role: 'power_in', rail: 'A', max_ma: 1 }, { role: 'power_in', rail: 'B', max_ma: 1 }] })
  assert.match(misfit(both, charger(), two).join(), /只有 1 路电源输入，这块要接 2 条轨/u)
  assert.match(misfit(need({ power: [{ role: 'power_in', rail: 'X', max_ma: 1 }] }), charger(), rails()).join(), /系统预算里没有 X/u)
  assert.match(misfit(need({ interfaces: ['i2c'] }), charger(), rails()).join(), /没有 i2c/u, '状态脚的 gpio 不算')
  // 两路电源的芯片只给一路：另一路没有着落。
  const pair = change(charger, (data) => { data.ports[4] = { net: 'SENSE', role: 'power_in', required: true, min_v: 2.8, max_v: 3.6, basis: 'x' } })
  const one = [{ role: 'power_in', rail: 'VBUS', max_ma: 310 }]
  assert.match(misfit(need({ power: one }), pair, rails()).join(), /SENSE 必须接 2\.8～3\.6V，这块接的轨里没有合适的/u)
  assert.deepEqual(misfit(need({ power: [...one, { role: 'power_in', rail: 'IO', max_ma: 1 }] }), pair, new Map([...rails(), ['IO', { min_v: 3.2, max_v: 3.4 }]])), [])
  const mcu = change(charger, (data) => { data.card.category = '主控'; data.ports[0].max_ma = 500 })
  const [match] = matchModules([need({ category: '主控', power: [{ role: 'power_in', rail: 'VBUS', max_ma: 310 }], interfaces: ['i2c', 'gpio'] })], [{ id: 'm', data: mcu }], budget())
  assert.match(match.fits[0].cautions.join('；'), /没有专门列 i2c.*VBUS 要求电源能供 500mA，需求里写的是 310mA/u)
  const inlet = change(charger, (data) => { data.card.category = '取电'; Object.assign(data.ports[1], { min_v: 3.4, max_v: 5.5, max_ma: 500 }) })
  const supply = max => misfit(need({ category: '取电', power: [{ role: 'power_out', rail: 'VBUS', max_ma: 100 }] }), inlet, new Map([['VBUS', { min_v: 4.75, max_v: max }]]))
  assert.deepEqual([supply(5.25), supply(9).length], [[], 1], '取电模块的输出跟着插座走')
  assert.equal(misfit(need({ category: '取电', power: [{ role: 'power_out', rail: 'VBAT', max_ma: 100 }] }), inlet, new Map([['VBAT', { min_v: 3.4, max_v: 4.2 }]])).length, 1, '5V 不能直接接到锂电池轨上')
  assert.match(misfit(need({ category: '主控', interfaces: ['can'] }), mcu, rails()).join(), /没有 can 接口（模块里没有列.*要查手册/u)
  const made = change(budget, (value) => { value.rails[1].block = '充电'; value.rails[1].total_ma = 200 })
  const ask = (...power) => checkNeeds({ module_needs: [need({ power }), { block: 'USB/插座', category: null, why: 'x', power: [], interfaces: [] }] }, made).join('；')
  const vbus = { role: 'power_in', rail: 'VBUS', max_ma: 310 }
  assert.equal(ask(vbus, { role: 'power_out', rail: 'VBAT', max_ma: 200 }), '')
  assert.match(ask(vbus, { role: 'power_in', rail: 'VBAT', max_ma: 1 }), /VBAT 是“充电”产生的，要写 power_out/u)
  assert.match(ask(vbus, { role: 'power_out', rail: 'VBAT', max_ma: 100 }), /往 VBAT 供 100mA，系统预算里这条轨要 200mA/u)
  assert.match(ask({ ...vbus, max_ma: 1 }, { role: 'power_out', rail: 'VBAT', max_ma: 200 }), /从 VBUS 取 1mA，系统预算里写的是 310mA/u)
  made.loads[1].max_ma = 0.9
  delete made.rails[1].block
  assert.match(ask(vbus), /还接着 VBAT/u, '不到 1mA 的也要写')
})

test('位号：避开用掉的，分过的不变', () => {
  const { used } = setUpModules([kept(), kept('备用充电')], [{ block: '充电', needs: answered }, { block: '备用充电', needs: answered }], [])
  const refs = assignRefs(used, {}, ['U1'])
  assert.deepEqual(refs, { '充电 U6': 'U2', '充电 R9': 'R1', '充电 D3': 'D1', '备用充电 U6': 'U3', '备用充电 R9': 'R2', '备用充电 D3': 'D2' })
  assert.deepEqual(assignRefs(used.slice(1), refs), { '备用充电 U6': 'U3', '备用充电 R9': 'R2', '备用充电 D3': 'D2' }, '去掉一块，另一块的位号不动')
})

const PORTS = () => [{ block: '充电', ports: { VBUS: 'VBUS', VBAT: 'VBAT', GND: 'GND' } }]
const rest = () => ({ components: [{ ref: 'J1', lcsc: 'C5' }], nets: [{ name: 'VBUS', pins: ['J1.1'] }, { name: 'GND', pins: ['J1.2'] }, { name: 'VBAT', kind: 'power', pins: ['J1.3'] }], no_connect: [] })
function merge({ ports = PORTS(), given = rest(), items = [kept()], setup, rail = rails() } = {}) {
  const { used } = setUpModules(items, setup ?? items.map(item => ({ block: item.block, needs: answered })), [])
  return mergeModules(given, items, used, ports, assignRefs(used), rail)
}

test('展开：引脚换成立创编号，内部网络带上芯片位号，多出来的脚也接好', () => {
  const { problems, circuit, blocks } = merge()
  assert.deepEqual(problems, [])
  const net = name => circuit.nets.find(item => item.name === name)?.pins
  assert.deepEqual(circuit.components.map(item => item.ref), ['J1', 'U1', 'R1', 'D1'])
  assert.deepEqual(net('VBUS'), ['J1.1', 'U1.1', 'D1.1'], '发光管正极在模块里是 2 脚，立创是 1 脚')
  assert.deepEqual([net('GND'), net('U1_PROG'), net('U1_STAT')], [['J1.2', 'U1.2', 'U1.8', 'R1.1'], ['U1.4', 'R1.2'], ['U1.5', 'D1.2']])
  assert.deepEqual(circuit.no_connect, ['U1.6', 'U1.7', 'U1.9'], '没接的可选端口只剩一个引脚时悬空')
  assert.deepEqual(blocks, { 充电: ['U1', 'R1', 'D1'] })
  const skipped = merge({ ports: change(PORTS, (value) => { value[0].ports.SENSE = null }) })
  assert.deepEqual([skipped.problems, skipped.circuit], [[], circuit], '写 null 等于不接')
  const omitted = merge({ setup: [{ block: '充电', needs: answered, omit: [{ ref: 'D3', why: 'x' }] }] }).circuit
  assert.ok(omitted.no_connect.includes('U1.5'), '不放发光管，STAT 只剩一个引脚')
  const two = merge({ items: [kept(), kept('备用')], ports: [...PORTS(), { block: '备用', ports: { VBUS: 'VBUS', VBAT: 'VBAT2', GND: 'GND' }, rails: { VBAT: 'VBAT' } }] })
  assert.deepEqual([two.problems, two.circuit.nets.filter(item => /PROG/u.test(item.name)).map(item => item.name)], [[], ['U1_PROG', 'U2_PROG']])
})

test('展开：端口漏接、接错、短接、电压不对、位号撞了都报', () => {
  for (const [options, pattern] of [
    [{ ports: change(PORTS, (value) => { delete value[0].ports.VBAT }) }, /端口 VBAT 必须接/u],
    [{ ports: change(PORTS, (value) => { value[0].ports.VBAT = 'VBUS' }) }, /端口 VBUS、VBAT 接到了同一个网络，等于短接/u],
    [{ ports: change(PORTS, (value) => { value[0].ports.OUT = 'X' }) }, /没有端口 OUT/u],
    [{ ports: change(PORTS, (value) => { value[0].ports.VBUS = 'VBAT'; value[0].ports.VBAT = 'B' }) }, /VBUS 最低要 4\.5V，VBAT 会低到 3V/u],
    [{ given: change(rest, (value) => { value.nets[2].kind = 'signal' }) }, /VBAT 是 power，网络 VBAT 写的是 signal/u],
    [{ given: change(rest, (value) => { value.components[0].ref = 'U1' }) }, /位号 U1 分给了模块里的器件/u],
    [{ ports: [...PORTS(), { block: '别的', ports: {} }] }, /“别的”没有用模块/u],
    [{ ports: [...PORTS(), ...PORTS()] }, /“充电”写了两次/u],
    [{ ports: change(PORTS, (value) => { value[0].ports.STAT = 'NC' }) }, /端口 STAT 写成了 "NC"：要写网络名/u],
    [{ ports: change(PORTS, (value) => { value[0].ports.STAT = 5 }) }, /端口 STAT 写成了 5/u],
    [{ ports: change(PORTS, (value) => { value[0].ports.VBAT = 'VSYS' }) }, /VBAT 接到 VSYS，系统预算里没有这条电源轨（有 VBUS、VBAT）/u],
    [{ ports: change(PORTS, (value) => { value[0].ports.VBUS = 'GND'; value[0].ports.GND = 'VBUS' }) }, /VBUS 是电源，GND 看名字是地：正负接反了/u],
    // 充电电流设定脚不是端口，外面写它的内部网络名也接不上去。
    [{ given: change(rest, (value) => { value.nets.push({ name: 'U1_PROG', pins: ['J1.4'] }) }) }, /U1_PROG 是“充电”的模块的内部网络，外面不能接/u],
    [{ items: [kept(), kept('备用')], ports: [...PORTS(), { ...PORTS()[0], block: '备用' }] }, /VBAT 上有两个输出顶在一起/u],
    [{ items: [kept('备用'), kept()], ports: [{ ...PORTS()[0], block: '备用', ports: { ...PORTS()[0].ports, STAT: 'U2_PROG' } }, ...PORTS()] }, /U2_PROG 是“充电”的模块的内部网络/u],
  ]) assert.match(merge(options).problems.join('；'), pattern)
})

test('展开：信号脚、地脚接到电源轨上都查；网络是哪条轨不能乱说', () => {
  const real = [...rails(), ['5V', { min_v: 4.75, max_v: 5.25 }], ['USB_5V', { min_v: 4.75, max_v: 5.25 }]]
  const go = (edit, more = {}) => merge({ ports: change(PORTS, edit), rail: new Map(real), given: { components: [], nets: [{ name: 'VBUS', pins: ['J1.1'] }], no_connect: [] }, ...more }).problems.join('；')
  assert.equal(go(() => {}), '')
  // 输入脚可以直接接电源、接地，电压不能超；会输出的脚不行。
  const pin = (role, max) => [{ ...kept(), data: change(charger, (data) => { Object.assign(data.ports[4], { role, max_v: max }) }) }]
  assert.equal(go((value) => { value[0].ports.SENSE = 'GND' }), '')
  assert.equal(go((value) => { value[0].ports.SENSE = 'VBUS' }, { items: pin('signal_in', 6) }), '')
  assert.match(go((value) => { value[0].ports.SENSE = '5V' }, { items: pin('signal_in', 3.6) }), /SENSE 最高 3\.6V，5V 会到 5\.25V/u)
  assert.match(go((value) => { value[0].ports.SENSE = '5V' }, { items: pin('signal_bidir', 6) }), /SENSE 直接接到了电源 5V 上/u)
  assert.match(go((value) => { value[0].ports.STAT = 'GND' }), /GND、STAT 接到了同一个网络/u)
  assert.match(go((value) => { value[0].ports.SENSE = 'X' }, { items: pin('signal_bidir', 6), given: { components: [], nets: [{ name: 'X', kind: 'ground', pins: ['J1.1'] }], no_connect: [] } }), /SENSE 直接接到了地 X 上/u)
  const wired = merge({ ports: change(PORTS, (value) => { value[0].ports.SENSE = '5V' }), items: pin('signal_in', 6), rail: new Map(real), given: { components: [], nets: [{ name: '5V', pins: ['J1.1'] }], no_connect: [] } })
  assert.equal(wired.circuit.nets.find(net => net.name === '5V').kind, 'power', '接了信号脚的电源轨还是电源')
  // 名字认不出是电源的轨，地接上去也要报。
  assert.match(go((value) => { value[0].ports.GND = 'USB_5V' }), /GND 是地，USB_5V 是电源：正负接反了/u)
  assert.match(go((value) => { value[0].ports = { VBUS: 'VBUS', VBAT: 'N1', GND: 'VBUS' }; value[0].rails = { VBAT: 'VBAT' } }), /接到了同一个网络/u)
  const cross = merge({ items: [kept(), kept('备用')], ports: [PORTS()[0], { block: '备用', ports: { VBUS: 'VBUS', VBAT: 'N2', GND: 'VBAT' }, rails: { VBAT: 'VBAT' } }] })
  assert.match(cross.problems.join(), /VBAT 上既有电源又有地/u)
  // rails 只给名字对不上的网络用。
  assert.match(go((value) => { value[0].ports.VBUS = '5V'; value[0].rails = { VBUS: 'VBUS' } }), /把 VBUS 接的 5V 说成 VBUS，它是 5V/u)
  const two = merge({ items: [kept(), kept('备用')], rail: new Map(real), ports: [{ block: '充电', ports: { VBUS: 'MID', VBAT: 'VBAT', GND: 'GND' }, rails: { VBUS: '5V' } }, { block: '备用', ports: { VBUS: 'MID', VBAT: 'N3', GND: 'GND' }, rails: { VBUS: 'USB_5V', VBAT: 'VBAT' } }] })
  assert.match(two.problems.join(), /把 VBUS 接的 MID 说成 USB_5V，它是 5V/u)
  // 两路电源输入可以并在一条轨上。
  const io = [{ ...kept(), data: change(charger, (data) => { data.ports[4] = { net: 'SENSE', role: 'power_in', required: true, min_v: 2.8, max_v: 5.5, basis: 'x' }; data.nets[5].kind = 'power' }) }]
  assert.equal(go((value) => { value[0].ports.SENSE = 'VBUS' }, { items: io }), '')
})

test('展开：没有供电来源、地没连上、信号输出相顶、输出电平超过对面的脚都报', () => {
  const real = new Map([...rails(), ['5V', { min_v: 4.75, max_v: 5.25 }], ['3V3', { min_v: 3.2, max_v: 3.4 }]])
  /** 主控：3V3 供电，一个只耐 3.6V 的脚。收发器：两路供电，一个推挽输出。 */
  const mcu = change(charger, (data) => { data.id = 'mcu-x'; data.card.category = '主控'; Object.assign(data.ports[0], { min_v: 3, max_v: 3.6, max_ma: 500 }); data.ports[1] = { net: 'VBAT', role: 'signal_bidir', required: false, min_v: 0, max_v: 3.6, basis: 'x' }; data.nets[2].kind = 'signal' })
  const can = change(charger, (data) => { data.id = 'can-x'; data.card.category = '通信'; data.ports[1] = { net: 'VBAT', role: 'power_in', required: true, min_v: 2.8, max_v: 5.5, max_ma: 1, basis: 'x' }; data.ports[3].max_v = 5.5 })
  const items = [{ ...kept('主控'), data: mcu }, { ...kept('收发'), data: can }]
  const run = (edit = () => {}, outside = [{ name: '5V', pins: ['J1.1'] }, { name: '3V3', pins: ['J1.2'] }, { name: 'GND', pins: ['J1.3'] }], list = items) => {
    const ports = { 主控: { VBUS: '3V3', GND: 'GND', VBAT: 'RX' }, 收发: { VBUS: '5V', VBAT: '3V3', GND: 'GND', STAT: 'RX' }, 收发2: { VBUS: '5V', VBAT: '3V3', GND: 'GND', STAT: 'RX' } }
    const named = { 主控: {}, 收发: {}, 收发2: {} }
    edit(ports, named)
    return merge({ items: list, rail: real, given: { components: [], nets: outside, no_connect: [] }, ports: list.map(({ block }) => ({ block, ports: ports[block], rails: named[block] })) }).problems.join('；')
  }
  assert.equal(run(), '', '收发器的 IO 供电接 3V3，输出跟着是 3.3V')
  assert.match(run((ports) => { ports.收发.VBAT = '5V' }), /VBAT 最高 3\.6V，“收发”的模块 charger-x 的 STAT 会输出到 5\.25V/u)
  assert.match(run((ports, named) => { ports.主控.VBUS = 'VDD33'; named.主控.VBUS = '3V3' }), /VDD33 上只有 “主控”的模块 charger-x 的 VBUS 用电，没有供电来源/u)
  assert.match(run((ports) => { ports.主控.GND = 'DGND' }), /DGND 没有和别的地（GND）连起来/u)
  assert.equal(run((ports) => { ports.主控.GND = 'DGND' }, [{ name: '5V', pins: ['J1.1'] }, { name: '3V3', pins: ['J1.2'] }, { name: 'GND', pins: ['J1.3', 'R9.1'] }, { name: 'DGND', pins: ['R9.2'] }]), '', '用 0Ω 连上的放行')
  const split = [items[0], { ...items[1], data: change(() => structuredClone(can), (data) => { data.ports[4] = { net: 'SENSE', role: 'ground', required: false }; data.nets[5].kind = 'ground' }) }]
  assert.equal(run((ports) => { ports.收发.SENSE = 'GND_ISO' }, undefined, split), '', '隔离的模块自己带两块地')
  assert.match(run(() => {}, undefined, [...items, { ...items[1], block: '收发2' }]), /RX 上有两个输出顶在一起/u)
  // 由别的模块供电的网络，外面不用再接东西。
  const fed = merge({ items: [kept(), { ...items[0], data: change(() => structuredClone(mcu), (data) => { data.ports[0].max_v = 4.3 }) }], given: { components: [], nets: [{ name: 'VBUS', pins: ['J1.1'] }, { name: 'GND', pins: ['J1.2'] }], no_connect: [] }, ports: [PORTS()[0], { block: '主控', ports: { VBUS: 'VBAT', GND: 'GND' } }] })
  assert.deepEqual(fed.problems, [])
  // +5V 和 5V 是同一条轨。
  assert.match(run((ports) => { ports.主控.VBAT = '+5V' }, [{ name: '5V', pins: ['J1.1'] }, { name: '+5V', pins: ['J1.4'] }, { name: '3V3', pins: ['J1.2'] }, { name: 'GND', pins: ['J1.3'] }]), /VBAT 直接接到了电源 \+5V 上/u)
})

test('需求：转换来的上级轨、取电和充电供多少都要写', () => {
  const made = change(budget, (value) => { Object.assign(value.rails[1], { block: '充电', from: 'VBUS', total_ma: 100 }); value.rails[0].total_ma = 400; value.loads = [{ block: '充电', rail: 'VBAT', max_ma: 0.01 }] })
  const plug = (power = [], category = null) => ({ block: 'USB/插座', category, why: 'x', power, interfaces: [] })
  const ask = (power, other = plug(), category = '充电') => checkNeeds({ module_needs: [need({ power, category }), other] }, made).join('；')
  const [input, output] = [{ role: 'power_in', rail: 'VBUS', max_ma: 310 }, { role: 'power_out', rail: 'VBAT', max_ma: 100 }]
  assert.equal(ask([input, output]), '')
  assert.match(ask([output]), /还接着 VBUS，power 里没有写/u)
  assert.match(ask([input]), /是充电，要写一条 power_out/u)
  assert.match(ask([input, output], plug([], '取电')), /是取电，要写一条 power_out/u)
  assert.match(ask([input, output], plug([{ role: 'power_out', rail: 'VBUS', max_ma: 100 }], '取电')), /“USB\/插座”往 VBUS 供 100mA，系统预算里这条轨要 400mA/u)
  assert.equal(ask([input, output], plug([{ role: 'power_out', rail: 'VBUS', max_ma: 400 }], '取电')), '')
})

test('模块自带的文字换成工程里的位号和取值', () => {
  const { used } = setUpModules([kept()], [{ block: '充电', needs: answered, values: [{ ref: 'R9', value: '3.3kΩ', lcsc: 'C9' }] }], STOCK)
  assert.deepEqual(moduleTexts([kept()], { modules: used, refs: { '充电 R9': 'R5' } }), [{ block: '充电', kind: 'formula', text: 'R5：1000V / 3.3kΩ = 303mA' }])
})

test('提醒：停用、有新版、找不到、代审、私有各说各的', async () => {
  const contract = { modules: [{ block: '充电', id: 'charger-x', version: 2 }] }
  const warn = (edit, more = {}) => moduleWarnings({ modules: [{ ...contract.modules[0], ...more }] }, async () => ({ modules: edit === undefined ? [] : [entry(edit)] }))
  assert.deepEqual(await warn(() => {}), [])
  assert.match((await warn((data) => { data.status = 'retired'; data.retired = { reason: '芯片停产' } }))[0], /已停用：芯片停产/u)
  assert.match((await warn((data) => { data.version = 3 }))[0], /是模块 charger-x 第 2 版，库里有第 3 版/u)
  assert.match((await warn())[0], /现在的库里找不到.*没法知道有没有停用/u)
  assert.match((await warn((data) => { data.approval = { delegated: true } }, { delegated: true }))[0], /代审通过的/u)
  assert.deepEqual(await warn(() => {}, { delegated: true }), [], '用户后来确认过就不提了')
  assert.match((await warn(() => {}, { private: true }))[0], /私有模块/u)
  assert.deepEqual(await moduleWarnings({}, () => assert.fail('没用模块时不扫库')), [])
})

// ---- 走一遍闸门 ----

const raw = (lcsc, mpn, designator, more = {}) => ({ lcsc, mpn, manufacturer: '某厂', footprint: 'X', partClass: 'Basic Part', lcscName: '', value: undefined, datasheet: '', designator, key: false, needsDatasheet: designator === 'U', flags: [], ...more })
const SHELF = [raw('C1', 'X831', 'U'), raw('C2', 'R10K', 'R', { value: '10kΩ' }), raw('C3', 'KT', 'LED'), raw('C5', 'USB-C', 'USB'), raw('C6', 'USB-A', 'USB'), { ...raw('C9', 'R3K3', 'R'), ...STOCK[0] }]
const library = { getByLcscIds: async ids => SHELF.filter(item => ids.includes(item.lcsc)), details: async ids => SHELF.filter(item => ids.includes(item.lcsc)) }

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), 'wishproof-use-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'board')
  const store = join(root, 'library', 'charger-x')
  await mkdir(store, { recursive: true })
  await mkdir(dir)
  await writeFile(join(store, 'module.json'), JSON.stringify(charger()))
  await writeFile(join(store, 'binding.json'), JSON.stringify(binding()))
  await writeFile(join(store, 'LICENSE'), 'x')
  await runWish({ project_dir: dir, wish: '充电板', items: [{ id: 'F1', kind: 'function', source: 'user', text: '充电' }], runners: {} })
  await runLedger('gate', { project_dir: dir, gate: 'budget', status: 'pass', evidence: 'x', by: 'program' })
  await writeFile(join(dir, 'wish', 'budget.json'), JSON.stringify(budget()))
  const stock = { ...entry(), dir: store }
  const runners = { core: createCoreRunner({ library, modules: async () => ({ modules: [stock] }) }), selection: createSelectionRunner({ library }) }
  const run = data => runWish({ project_dir: dir, runners, data, scan: async () => ({ modules: [stock] }) })
  return { dir, run, stock, runners }
}
const NEEDS = { module_needs: [need(), { block: 'USB/插座', category: null, why: '只有插座', power: [], interfaces: [] }] }

test('core 闸门：先挑模块，用户选定后不再问它的芯片；剩下的照旧给候选；副本和记录进工程', async (t) => {
  const { dir, run } = await project(t)
  assert.equal((await run()).stage, 'modules')
  assert.match((await run({ core: { candidates: [] } })).rejected.join(), /先看模块库/u)
  const pick = await run({ core: NEEDS })
  assert.deepEqual([pick.stage, pick.matches[0].fits[0].id], ['choose_module', 'charger-x'])
  assert.deepEqual(pick.matches[0].fits[0].notes, ['USB 要 1A'])
  assert.equal((await run()).stage, 'choose_module', '等用户的时候再跑还停在这里')
  for (const [choices, pattern] of [[[], /还没有选/u], [[{ block: '充电', module: 'nope', approved_by: 'x' }], /合适的有 charger-x/u], [[{ block: 'USB/插座', module: null, approved_by: 'x' }], /没有可选的模块/u]]) assert.match((await run({ core: { module_choices: choices } })).rejected.join(), pattern)
  const next = await run({ core: { module_choices: [{ block: '充电', module: 'charger-x', approved_by: '用库里的' }] } })
  assert.equal(next.stage, 'candidates')
  assert.match(next.hint, /已经用了模块库里的：充电（charger-x）/u)
  assert.equal((await run({ core: { candidates: [{ block: 'USB/插座', role: '插座', recommend: 'C5', options: [{ lcsc: 'C5', mpn: 'USB-C', reason: 'x', limits: [], no_limit: 'x' }, { lcsc: 'C6', mpn: 'USB-A', reason: 'x', limits: [], no_limit: 'x' }] }] } })).stage, 'choose')
  const done = await run({ core: { choices: [{ block: 'USB/插座', role: '插座', lcsc: 'C5', approved_by: '行' }] } })
  assert.equal(done.gate, 'selection')
  assert.match(done.passed[0].note, /用了模块库里的 1 个模块：充电 用 charger-x 第 2 版/u)
  const core = JSON.parse(await readFile(join(dir, 'wish', 'core.json'), 'utf8'))
  assert.deepEqual(core.parts.map(part => [part.lcsc, part.from_module, part.approvedBy]), [['C5', undefined, '行'], ['C1', 'charger-x', '用库里的']])
  const contract = await readContract(dir)
  assert.deepEqual([contract.modules[0].id, contract.modules[0].version, contract.modules[0].sha256, contract.modules[0].dir], ['charger-x', 2, moduleDigest(charger()), 'wish/modules/1-charger-x'])
  assert.equal(await readFile(join(dir, 'wish/modules/1-charger-x/LICENSE'), 'utf8'), 'x')
  assert.match(await readFile(join(dir, 'wish', 'contract.md'), 'utf8'), /\| 充电 \| charger-x \| 第 2 版 \|/u)
  await assert.rejects(agentLedger('modules', { project_dir: dir, modules: [] }), { code: 'BAD_ACTION' })
})

test('core 闸门：全用模块时交空的候选就过；不用库里的、没有合适的照旧', async (t) => {
  const { dir, run } = await project(t)
  await run({ core: NEEDS })
  await run({ core: { module_choices: [{ block: '充电', module: null, approved_by: '自己选' }] } })
  assert.match((await run({ core: { candidates: [] } })).rejected.join(), /至少一个核心器件/u)
  // 改主意，重挑。
  assert.equal((await run({ core: NEEDS })).stage, 'choose_module')
  await run({ core: { module_choices: [{ block: '充电', module: 'charger-x', approved_by: '还是用吧' }] } })
  assert.equal((await run({ core: { candidates: [] } })).gate, 'selection')
  assert.equal((await readContract(dir)).modules.length, 1)
  const none = await project(t)
  const big = structuredClone(NEEDS)
  big.module_needs[0].power[1].max_ma = 900
  const stage = await none.run({ core: big })
  assert.equal(stage.stage, 'candidates', '没有合适的，直接回到给候选')
  assert.doesNotMatch(stage.hint, /模块库/u)
})

test('选型和连接：模块的料一样不能少，端口接好后程序展开', async (t) => {
  const { dir, run, runners, stock } = await project(t)
  await run({ core: change(() => structuredClone(NEEDS), (value) => { value.module_needs[0].power[1].max_ma = 100 }) })
  await run({ core: { module_choices: [{ block: '充电', module: 'charger-x', approved_by: '行' }] } })
  await run({ core: { candidates: [] } })
  const row = (lcsc, mpn, more = {}) => ({ block: '充电', role: lcsc, lcsc, mpn, qty: 1, constraints: ['F1'], basis: 'x', ...more })
  await writeFile(join(dir, 'x.pdf'), '%PDF-1')
  const parts = [row('C1', 'X831', { datasheet: { file: 'x.pdf', pages: 'p.17' } }), row('C2', 'R10K', { value: '10kΩ' }), row('C3', 'KT'), { ...row('C5', 'USB-C'), block: 'USB/插座' }]
  const setup = [{ block: '充电', needs: answered }]
  const asked = await run()
  const needsFile = JSON.parse(await readFile(join(dir, 'wish', 'needs-selection.json'), 'utf8'))
  assert.deepEqual([asked.gate, needsFile.module_parts[0].parts.length, needsFile.schema.properties.modules !== undefined], ['selection', 3, true])
  // 注意事项各在各的步骤带出来：没标的算选型和原理图这一步。
  assert.deepEqual(needsFile.module_parts[0].notes, ['没标步骤的'])
  assert.match((await run({ selection: { parts: parts.slice(0, 2), modules: setup } })).rejected.join(), /D3 是 C3，要 1 个，选型表里有 0 个/u)
  assert.match((await run({ selection: { parts } })).rejected.join(), /要求外部满足这些/u)
  const erc = createErcRunner({ editor: { symbols: async () => Object.fromEntries([['C1', 9], ['C2', 2], ['C3', 2], ['C5', 3]].map(([id, n]) => [id, { pins: Array.from({ length: n }, (_, i) => ({ number: String(i + 1), name: '', side: 'left', x: 0, y: i * 10 })), bbox: { minX: 0, minY: 0, maxX: 1, maxY: 1 } }])) } })
  Object.assign(runners, { erc })
  const go = data => runWish({ project_dir: dir, runners, data, scan: async () => ({ modules: [stock] }) })
  const passed = await go({ selection: { parts, modules: setup } })
  assert.equal(passed.gate, 'erc')
  const brief = JSON.parse(await readFile(join(dir, 'wish', 'needs-erc.json'), 'utf8'))
  // 布局那一步的位号换成工程里的；不是模块里的位号不动。
  assert.deepEqual(await moduleNotes(dir, await readContract(dir), 'layout'), [{ block: '充电', module: 'charger-x 第 2 版', notes: ['画板时：U1 的热从 R1 旁边走，别学 U61'] }])
  assert.deepEqual(await moduleNotes(dir, await readContract(dir), 'deliver'), [])
  assert.deepEqual([brief.modules[0].refs, brief.modules[0].ports.length], [{ U6: 'U1', R9: 'R1', D3: 'D1' }, 5])
  assert.deepEqual(brief.module_notes, [{ block: '充电', module: 'charger-x 第 2 版', notes: ['没标步骤的'] }], '连接关系这一步也带')
  assert.match((await go({ erc: rest() })).rejected.join(), /modules/u)
  // 写了不放、选型表里却还留着的：说清楚要从选型表里删，不是补到图上。
  const useFile = join(dir, 'wish', 'module-use.json')
  const whole = await readFile(useFile, 'utf8')
  await writeFile(useFile, JSON.stringify(change(() => JSON.parse(whole), (value) => { value.modules[0].parts = value.modules[0].parts.filter(part => part.ref !== 'D3') })))
  assert.match((await go({ erc: { ...rest(), modules: PORTS() } })).rejected.join('；'), /“充电”的 D3（C3）选型时写了不放或换了料.*从 parts 里删掉，不要补到图上/u)
  // 没放的器件不能留着模块里的位号：板上可能另有一颗同名的。
  await writeFile(useFile, JSON.stringify(change(() => JSON.parse(whole), (value) => { value.modules[0].parts = value.modules[0].parts.filter(part => part.ref !== 'R9') })))
  assert.match((await moduleNotes(dir, await readContract(dir), 'layout'))[0].notes[0], /U1 的热从 （没放的 R9） 旁边走/u)
  await writeFile(useFile, whole)
  assert.match((await go({ erc: { ...rest(), modules: [{ block: '充电', ports: { VBUS: 'VBUS' } }] } })).rejected.join(), /VBAT、GND 必须接/u)
  const drawn = await go({ erc: { ...rest(), modules: PORTS() } })
  assert.equal(drawn.stage, 'drawing')
  const saved = JSON.parse(await readFile(join(dir, 'wish', 'schematic-connections.json'), 'utf8'))
  assert.deepEqual([saved.components.length, saved.nets.find(net => net.name === 'U1_PROG').pins, saved.module_blocks], [4, ['U1.4', 'R1.2'], { 充电: ['U1', 'R1', 'D1'] }])
  // 工程里的副本改了、丢了都不能用。
  const copy = join(dir, 'wish/modules/1-charger-x/binding.json')
  const before = await readFile(copy, 'utf8')
  await writeFile(copy, before.replace('"library":"1"', '"library":"3"'))
  assert.match((await go()).reason, /模块副本 wish\/modules\/1-charger-x 缺文件或被改过/u)
  await rm(copy)
  assert.match((await go()).reason, /缺文件或被改过/u)
  await writeFile(copy, JSON.stringify(JSON.parse(before), null, 4))
  assert.equal((await go()).stage, 'drawing', '只是换行、缩进变了不算改')
  // 选型以后换过模块，旧的展开记录不能用。
  const use = join(dir, 'wish', 'module-use.json')
  const kept = await readFile(use, 'utf8')
  await writeFile(use, kept.replace('"version": 2', '"version": 1'))
  assert.match((await go()).reason, /和契约里的模块对不上/u)
  await writeFile(use, kept)
  // 停用后，不管停在哪一步都提醒。
  stock.data.status = 'retired'
  stock.data.retired = { reason: '停产' }
  assert.match((await go()).module_warnings[0], /已停用：停产/u)
})

test('改版重过选型：调过的取值带在 previous 里，Agent 自己用过的位号让开', async (t) => {
  const { dir, run } = await project(t)
  await run({ core: NEEDS })
  await run({ core: { module_choices: [{ block: '充电', module: 'charger-x', approved_by: '行' }] } })
  await run({ core: { candidates: [] } })
  await writeFile(join(dir, 'x.pdf'), '%PDF-1')
  const row = (lcsc, mpn, more = {}) => ({ block: '充电', role: lcsc, lcsc, mpn, qty: 1, constraints: ['F1'], basis: 'x', ...more })
  const parts = [row('C1', 'X831', { datasheet: { file: 'x.pdf', pages: 'p.17' } }), row('C9', 'R3K3', { value: '3.3kΩ' }), row('C3', 'KT')]
  const setup = [{ block: '充电', values: [{ ref: 'R9', value: '3.3kΩ', lcsc: 'C9' }], needs: answered }]
  assert.match((await run({ selection: { parts: [parts[0], row('C2', 'R10K', { value: '10kΩ' }), parts[2]], modules: [{ block: '充电', needs: answered }] } })).rejected.join(), /VBAT 最多 100mA，要 300mA/u)
  await writeFile(join(dir, 'wish', 'schematic-connections.json'), JSON.stringify({ components: [{ ref: 'R1' }, { ref: 'D1' }], module_blocks: { 别的: ['D1'] } }))
  assert.equal((await run({ selection: { parts, modules: setup } })).gate, 'erc')
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'wish', 'module-use.json'), 'utf8')).refs, { '充电 U6': 'U1', '充电 R9': 'R2', '充电 D3': 'D1' })
  await runLedger('gate', { project_dir: dir, gate: 'selection', status: 'fail', evidence: 'x' })
  await run()
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'wish', 'needs-selection.json'), 'utf8')).previous.modules, setup)
})

test('core 闸门：选定以后库、预算、模块变了都重新问；退回后不悄悄用回同一个', async (t) => {
  const choose = { core: { module_choices: [{ block: '充电', module: 'charger-x', approved_by: '行' }] } }
  const start = async () => { const item = await project(t); await item.run({ core: NEEDS }); await item.run(choose); return item }

  const newer = await start()
  newer.stock.data.version = 3
  const again = await newer.run({ core: { candidates: [] } })
  assert.deepEqual([again.stage, again.matches[0].fits[0].version], ['choose_module', 3])
  assert.match(again.rejected.join(), /是第 2 版，库里现在是第 3 版/u)
  assert.equal((await newer.run({ core: { candidates: [] } })).stage, 'choose_module', '没重新选之前过不去')

  const gone = await start()
  gone.stock.data.status = 'retired'
  gone.stock.data.retired = { reason: '芯片停产' }
  const back = await gone.run({ core: { candidates: [] } })
  assert.deepEqual([back.stage, back.gate], ['candidates', 'core'])
  assert.match(back.rejected.join(), /现在不能用了：芯片停产/u)
  assert.match((await gone.run({ core: { candidates: [] } })).rejected.join(), /至少一个核心器件/u, '少了的那块要补芯片')

  const rebudget = await start()
  await writeFile(join(rebudget.dir, 'wish', 'budget.json'), JSON.stringify(change(budget, (value) => { Object.assign(value.rails[0], { min_v: 11.4, max_v: 12.6 }) })))
  const over = await rebudget.run({ core: { candidates: [] } })
  assert.equal(over.stage, 'candidates')
  assert.match(over.rejected.join(), /VBUS 最高 6V，VBUS 会到 12\.6V/u)
  assert.equal(over.module_misses[0].misses[0].id, 'charger-x', '全筛掉时原因也带回来')

  const failed = await start()
  await failed.run({ core: { candidates: [] } })
  await runLedger('gate', { project_dir: failed.dir, gate: 'core', status: 'fail', evidence: 'x', note: '充电芯片过热，换一个' })
  const retry = await failed.run({ core: { candidates: [] } })
  assert.deepEqual([retry.stage, retry.returned], ['choose_module', '充电芯片过热，换一个'])
})

test('预算重做过：需求重新写；没重写就去选型的，退回时说清出路', async (t) => {
  const { dir, run } = await project(t)
  const write = (at, max) => writeFile(join(dir, 'wish', 'budget.json'), JSON.stringify({ ...change(budget, (value) => { value.loads[0].max_ma = max }), at }))
  await write('一', 310)
  await run({ core: NEEDS })
  await run({ core: { module_choices: [{ block: '充电', module: 'charger-x', approved_by: '行' }] } })
  await write('二', 110)
  const again = await run({ core: { candidates: [] } })
  assert.equal(again.stage, 'modules')
  assert.match(again.rejected.join(), /系统预算重做过/u)
  assert.equal(JSON.parse(await readFile(join(dir, 'wish', 'needs-core.json'), 'utf8')).previous.module_needs[0].power[1].max_ma, 300)
  await run({ core: NEEDS })
  await run({ core: { module_choices: [{ block: '充电', module: 'charger-x', approved_by: '行' }] } })
  assert.equal((await run({ core: { candidates: [] } })).gate, 'selection')
  // 预算又调大了，core 没重做。
  await write('三', 510)
  await writeFile(join(dir, 'x.pdf'), '%PDF-1')
  const row = (lcsc, mpn, more = {}) => ({ block: '充电', role: lcsc, lcsc, mpn, qty: 1, constraints: ['F1'], basis: 'x', ...more })
  const parts = [row('C1', 'X831', { datasheet: { file: 'x.pdf', pages: 'p.17' } }), row('C2', 'R10K', { value: '10kΩ' }), row('C3', 'KT')]
  assert.match((await run({ selection: { parts, modules: [{ block: '充电', needs: answered }] } })).rejected.join(), /和现在的预算对不上：“充电”从 VBUS 取 310mA，系统预算里写的是 510mA。把 core 登记为 fail/u)
  await write('四', 310)
  assert.match((await run({ selection: { parts, modules: [{ block: '充电', needs: answered }] } })).rejected.join(), /在 values 里调 R9；.*用户改了需求的话不要调回去：把 core 登记为 fail/u)
})

test('模块的外围料停产：在 core 就说清楚，选型也不让单独换', async (t) => {
  const { dir, run, runners, stock } = await project(t)
  await run({ core: NEEDS })
  await run({ core: { module_choices: [{ block: '充电', module: 'charger-x', approved_by: '行' }] } })
  const dead = { getByLcscIds: async ids => (await library.getByLcscIds(ids)).map(item => (item.lcsc === 'C3' ? { ...item, flags: ['discontinued'], lcscName: '停产' } : item)), details: library.details }
  const go = (more, data) => runWish({ project_dir: dir, runners: { ...runners, ...more }, data, scan: async () => ({ modules: [stock] }) })
  assert.match((await go({ core: createCoreRunner({ library: dead, modules: async () => ({ modules: [stock] }) }) }, { core: { candidates: [] } })).rejected.join(), /D3（C3）在系统库里没有了或已停产.*重交 module_needs/u)
  await run({ core: { candidates: [] } })
  await writeFile(join(dir, 'x.pdf'), '%PDF-1')
  const row = (lcsc, mpn, more = {}) => ({ block: '充电', role: lcsc, lcsc, mpn, qty: 1, constraints: ['F1'], basis: 'x', ...more })
  const parts = [row('C1', 'X831', { datasheet: { file: 'x.pdf', pages: 'p.17' } }), row('C9', 'R3K3', { value: '3.3kΩ' }), row('C3', 'KT')]
  const setup = [{ block: '充电', values: [{ ref: 'R9', value: '3.3kΩ', lcsc: 'C9' }], needs: answered }]
  assert.match((await go({ selection: createSelectionRunner({ library: dead }) }, { selection: { parts, modules: setup } })).rejected.join(), /是模块带来的，不能单独换：把 core 登记为 fail/u)
  const thin = { ...library, packages: async () => ({ C3: { pins: ['1', '2'], silk: [3.937] } }) }
  assert.match((await go({ selection: createSelectionRunner({ library: thin }) }, { selection: { parts, modules: setup } })).rejected.join(), /丝印太细.*是模块带来的，不能单独换/u)
})

test('core 闸门：编辑器没连上时停下说明；重挑模块后选型要重过', async (t) => {
  const { dir, run, runners, stock } = await project(t)
  await run({ core: NEEDS })
  await run({ core: { module_choices: [{ block: '充电', module: 'charger-x', approved_by: '行' }] } })
  const offline = createCoreRunner({ library: { getByLcscIds: async () => { throw new EdaError('编辑器没有连上') } }, modules: async () => ({ modules: [stock] }) })
  const down = await runWish({ project_dir: dir, runners: { ...runners, core: offline }, data: { core: { candidates: [] } }, scan: async () => ({ modules: [stock] }) })
  assert.deepEqual([down.state, /编辑器没有连上/u.test(down.reason)], ['blocked', true])
  await runLedger('gate', { project_dir: dir, gate: 'selection', status: 'pass', evidence: 'x', by: 'program' })
  await run({ core: { candidates: [] } })
  assert.equal((await readContract(dir)).gates.selection.redo.gate, 'core')
})
