import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkModule } from '../src/library.js'
import { checkFolder, compareSource, cutDraft, cutModule, packageOf, readValue } from '../src/module-cut.js'

const COMMIT = 'a'.repeat(40)
const part = (ref, value, footprint, pins, more = {}) => ({ ref, value, footprint, side: 'top', ...more, pins: pins.map(([number, net, name = '~', type]) => ({ number, name, net, ...(type ? { type } : {}) })) })
const R = 'Resistor_SMD:R_0402_1005Metric'
const C = 'Capacitor_SMD:C_0603_1608Metric'
/** 编造的板子：U1 充电，U2 用电，J1 插座，TP1 测试点。 */
const board = () => ({
  format: 2,
  source: { name: 'demo', type: 'github', repo: 'https://github.com/a/b', commit: COMMIT, project: 'hw/demo' },
  verified: true,
  ok: true,
  areas: [{ texts: ['Charger', 'Red LED 0603'], refs: ['C1', 'D1', 'R1', 'R2', 'U1'] }, { texts: ['MCU'], refs: ['C2', 'C3', 'TP1', 'U2'] }],
  parts: [
    part('U1', 'CHG4054', 'Package_TO_SOT_SMD:SOT-23-6', [['1', 'Net-(D1-Pad1)', 'STAT', 'open_collector'], ['2', 'GND', 'VSS', 'power_in'], ['3', '+BATT', 'BAT', 'power_out'], ['4', '/vbus', 'VDD', 'power_in'], ['5', 'Net-(R1-Pad2)', 'PROG', 'input'], ['6', '', 'NC', 'no_connect']]),
    part('R1', '10kR 1%', R, [['1', 'GND'], ['2', 'Net-(R1-Pad2)']]),
    part('R2', '1k 1%', R, [['1', 'Net-(D1-Pad1)'], ['2', 'Net-(D1-Pad2)']]),
    part('D1', 'LED', 'LED_SMD:LED_0603_1608Metric', [['1', 'Net-(D1-Pad2)', 'K'], ['2', '/vbus', 'A']]),
    part('C1', '4.7uF 16V', C, [['1', '/vbus'], ['2', 'GND']]),
    part('C2', 'DNP', C, [['1', '+BATT'], ['2', 'GND']], { dnp: true }),
    part('C3', '1nF', C, [['1', '+BATT'], ['2', 'GND']], { no_bom: true }),
    part('D2', 'B5819W', 'Diode_SMD:D_SOD-123', [['1', '/vbus', 'K'], ['2', 'Net-(D2-Pad2)', 'A']]),
    part('J1', 'USB', 'Lib:USB', [['A4', 'Net-(D2-Pad2)', 'VBUS', 'power_in'], ['A1', 'GND', 'GND', 'power_in']]),
    part('U2', 'MCU', 'Lib:QFN', [['1', '+BATT', 'VDD', 'power_in'], ['2', 'GND', 'VSS', 'power_in'], ['3', 'IO1', 'IO1', 'bidirectional'], ['4', 'INT', 'INT', 'output'], ['5', '', 'IO2', 'bidirectional']]),
    part('TP1', '', 'TestPoint:TP', [['1', 'IO1']], { no_bom: true }),
  ],
})
const charger = () => ({ id: 'charger-chg4054', category: '充电', function: '单节锂电充电', core: 'U1', refs: ['U1', 'R1', 'R2', 'D1', 'C1'], nets: [{ source: '+BATT', name: 'VBAT' }, { source: 'Net-(D1-Pad2)', name: 'LED_K' }], excluded: ['C2', 'C3', 'J1', 'D2'].map(ref => ({ ref, why: `${ref} 归别处` })) })
const change = (make, edit) => { const value = make(); edit(value); return value }
const refuses = (request, pattern, netlist = board()) => assert.throws(() => cutModule(netlist, request), (error) => { assert.equal(error.code, 'BAD_MODULE'); assert.match(error.message, pattern); return true })

test('读取值：几种常见写法都认，换成同一种；读不懂的留给人', () => {
  const cases = [
    ['resistor', '10kR 1%', { value: '10kΩ', tolerance: '1%' }], ['resistor', '22k1R 1%', { value: '22.1kΩ', tolerance: '1%' }], ['resistor', '4R7', { value: '4.7Ω' }],
    ['resistor', '0R 1%', { value: '0Ω', tolerance: '1%' }], ['resistor', '0', { value: '0Ω' }], ['resistor', '1M', { value: '1MΩ' }], ['resistor', '5mR', { value: '5mΩ' }], ['resistor', 'R005', { value: '0.005Ω' }],
    ['resistor', '4K7', { value: '4.7kΩ' }], ['resistor', '10 k\u2126 ±5%', { value: '10kΩ', tolerance: '5%' }], ['resistor', '470 ohm', { value: '470Ω' }],
    ['capacitor', '4.7uF 16V', { value: '4.7uF', voltage_v: 16 }], ['capacitor', '100n/50V/X7R/10%', { value: '100nF', voltage_v: 50, dielectric: 'X7R', tolerance: '10%' }],
    ['capacitor', '4u7 6V3', { value: '4.7uF', voltage_v: 6.3 }], ['capacitor', '10 \u00B5F', { value: '10uF' }], ['capacitor', '10pF ±0.25pF C0G', { value: '10pF', tolerance: '0.25pF', dielectric: 'C0G' }],
    ['inductor', '2u2', { value: '2.2uH' }],
    ['resistor', '4,7k 0,1%', { value: '4.7kΩ', tolerance: '0.1%' }], ['capacitor', '0,1uF 6,3V', { value: '0.1uF', voltage_v: 6.3 }], ['resistor', '10k,1%', { value: '10kΩ', tolerance: '1%' }],
    ['capacitor', '4u7,10V，X5R', { value: '4.7uF', voltage_v: 10, dielectric: 'X5R' }], ['capacitor', '100NF 16 V', { value: '100nF', voltage_v: 16 }],
  ]
  for (const [kind, text, want] of cases) assert.deepEqual(readValue(kind, text), { ...want, rest: [] }, text)
  assert.deepEqual(readValue('inductor', 'SPH4018H2R2MT (2.2uH 2.2A)'), { value: '2.2uH', rest: ['SPH4018H2R2MT', '2.2A'] })
  assert.deepEqual(readValue('resistor', '103'), { rest: ['103'] }, '103 可能是代码，不猜')
  for (const text of ['1,000R', 'R1', '47,5%']) assert.deepEqual(readValue('resistor', text).value, undefined, `${text} 说不准`)
  assert.deepEqual(readValue('capacitor', '100nF,0402,50V'), { value: '100nF', voltage_v: 50, rest: ['0402'] })
  assert.deepEqual(readValue('resistor', '10k 0402'), { value: '10kΩ', rest: ['0402'] })
  assert.deepEqual(readValue('capacitor', '1uF 10uF'), { rest: ['1uF', '10uF'] }, '两个取值不知道取哪个')
  assert.deepEqual(readValue('resistor', '1m'), { rest: ['1m'] }, '可能是毫欧，也可能是兆欧')
  assert.deepEqual(readValue('ic', 'SY8088'), { rest: ['SY8088'] })
  assert.deepEqual([packageOf(R), packageOf('Package_TO_SOT_SMD:SOT-23-5'), packageOf('')], ['0402', 'SOT-23-5', ''])
})

test('切模块：器件、内部网络、端口、悬空引脚各归各的，引脚和原网表一致', () => {
  const { data, ports, todo, notes } = cutModule(board(), charger(), { today: new Date(2026, 0, 5) })
  assert.deepEqual(data.nets, [
    { name: 'STAT', kind: 'signal', source_net: 'Net-(D1-Pad1)', pins: ['U1.1(STAT)', 'R2.1'] },
    { name: 'GND', kind: 'ground', source_net: 'GND', pins: ['U1.2(VSS)', 'R1.1', 'C1.2'] },
    { name: 'VBAT', kind: 'power', source_net: '+BATT', pins: ['U1.3(BAT)'] },
    { name: 'VBUS', kind: 'power', source_net: '/vbus', pins: ['U1.4(VDD)', 'D1.2(A)', 'C1.1'] },
    { name: 'PROG', kind: 'signal', source_net: 'Net-(R1-Pad2)', pins: ['U1.5(PROG)', 'R1.2'] },
    { name: 'LED_K', kind: 'signal', source_net: 'Net-(D1-Pad2)', pins: ['R2.2', 'D1.1(K)'] },
  ])
  assert.deepEqual(data.no_connect, ['U1.6(NC)'])
  assert.deepEqual(data.ports, [{ net: 'GND', role: 'ground', required: true }, { net: 'VBAT', role: 'power_out', required: true }, { net: 'VBUS', role: 'power_in', required: true }])
  assert.match(ports.find(port => port.net === 'VBUS').outside, /^D2\.1\(K\)$/u)
  assert.deepEqual(data.parts.slice(0, 2), [{ ref: 'U1', kind: 'ic', package: 'SOT-23-6', source_ref: 'U1' }, { ref: 'R1', kind: 'resistor', tolerance: '1%', value: '10kΩ', package: '0402', source_ref: 'R1' }])
  assert.deepEqual([data.parts[3].kind, data.parts[4].voltage_v], ['led', 16])
  assert.deepEqual(todo, ['U1 原图还写了“CHG4054”', 'D1 原图还写了“LED”'], '数值栏的型号可能不全，不直接当完整型号')
  assert.match(notes.join(), /Net-\(R1-Pad2\) 没有起名，按芯片引脚叫 PROG/u)
  assert.deepEqual(data.sources, [{ id: 'board', role: 'primary', type: 'project', title: 'hw/demo', url: 'https://github.com/a/b', commit: COMMIT }])
  assert.equal(data.changes[0].date, '2026-01-05')
  assert.deepEqual([data.status, data.trust, checkModule(data).errors], ['draft', 'reference', []])
  assert.deepEqual(compareSource(data, board()), { pins: 14, differences: [], recorded: [], notes: [] })
  // 只记像属于它的：C2、C3 全接在它的网络上，J1、D2 不像。
  assert.deepEqual(data.excluded, [{ ref: 'C2', why: 'C2 归别处' }, { ref: 'C3', why: 'C3 归别处' }])
  assert.deepEqual(data.source_texts, ['Charger', 'Red LED 0603'])
  refuses(change(charger, (value) => { value.excluded = [value.excluded[0]] }), /C3 看着像属于这个模块，没有收也没有写原因/u)
  // 接法上看不出来、但和它画在一起的，也要写原因。
  const drawn = change(board, (netlist) => { netlist.areas[0].refs.push('D2', 'U2') })
  refuses(charger(), /^U2 看着像/u, drawn)
  assert.deepEqual(cutModule(drawn, change(charger, (value) => { value.excluded.push({ ref: 'U2', why: 'x' }) })).data.excluded.map(item => item.ref), ['C2', 'C3', 'D2', 'U2'])
})

test('接插件不收，它接着的网络是端口；测试点也算外面的', () => {
  const { data, ports } = cutModule(board(), { id: 'input-usb', category: '取电', function: 'USB 取电', refs: ['D2', 'C1'], excluded: ['J1', 'U1', 'R1', 'R2', 'D1', 'C2', 'C3'].map(ref => ({ ref, why: 'x' })), parts: [{ ref: 'D2', kind: 'diode' }], nets: [{ source: 'Net-(D2-Pad2)', name: 'VBUS_CONN', kind: 'power', role: 'power_in' }, { source: '/vbus', role: 'power_out' }] })
  assert.deepEqual(data.parts.map(item => item.ref), ['D2', 'C1'])
  assert.equal(ports.find(port => port.net === 'VBUS_CONN').outside, 'J1.A4(VBUS)')
  const mcu = { id: 'mcu-demo', category: '主控', function: '最小系统', refs: ['U2'], excluded: ['C2', 'C3', 'TP1', 'J1'].map(ref => ({ ref, why: 'x' })), nets: [{ source: '+BATT', name: 'VDD' }, { source: 'INT', role: 'signal_out', required: true }] }
  const made = cutModule(board(), mcu)
  assert.deepEqual(made.data.ports.map(port => [port.net, port.role, port.required]), [['VDD', 'power_in', true], ['GND', 'ground', true], ['IO1', 'signal_bidir', false], ['INT', 'signal_out', true]])
  assert.equal(made.ports[2].outside, 'TP1.1')
  assert.match(made.notes.join(), /端口 IO1 先写成不是必接的/u)
  refuses(change(() => mcu, (request) => { request.nets = [request.nets[0]] }), /网络 INT（U2\.4\(INT\)）只接了一个引脚：要引出成端口/u)
})

test('看不出来的一次问全，不猜', () => {
  const request = { id: 'x-y', category: '取电', function: 'x', refs: ['J1', 'D2', 'C1', 'C3'] }
  assert.throws(() => cutModule(board(), request), (error) => {
    for (const pattern of [/^有 6 处要你定/u, /J1（USB，USB，2 脚）看不出是哪种器件/u, /D2（B5819W.*看不出是哪种器件/u, /C3（1nF，0603，2 脚）原图勾了不进 BOM/u, /Net-\(D2-Pad2\)（J1\.A4\(VBUS\)、D2\.2\(A\)）没有起名/u, /网络 \/vbus（.*看不出方向/u, /网络 \+BATT（.*看不出方向/u, /role 可以写 power_in、/u]) assert.match(error.message, pattern)
    return true
  })
  // 芯片引脚名有两个时不挑一个。
  const two = change(board, (netlist) => { netlist.parts[0].pins[5].net = 'Net-(R1-Pad2)' })
  refuses(charger(), /Net-\(R1-Pad2\)（U1\.5\(PROG\)、U1\.6\(NC\)、R1\.2）没有起名/u, two)
  // 名字像信号，芯片引脚却是电源。
  refuses(change(charger, (value) => { value.nets[0].name = 'CELL' }), /\+BATT（.*像是电源或地，但说不准：在 nets 里写 kind 和 role.*role 可以写/u)
  assert.equal(cutModule(board(), change(charger, (value) => { Object.assign(value.nets[0], { name: 'CELL', kind: 'power' }) })).data.nets[2].kind, 'power')
  // 电源进出都有的不猜方向。
  refuses(change(charger, (value) => { value.refs.push('U2'); value.nets.push({ source: 'INT', role: 'signal_out' }) }), /^有 1 处要你定：网络 \+BATT（.*看不出方向/u, change(board, (netlist) => { netlist.parts.push(part('U9', 'x', 'L:x', [['1', '+BATT', 'V', 'power_in']])) }))
})

/** 只有几个器件的小板子，J1 在模块外面。 */
const small = (...parts) => ({ ...board(), areas: [], parts: [...parts, part('J1', 'J', 'L:J', [...new Set(parts.flatMap(item => item.pins.map(pin => pin.net)))].filter(net => net && !net.startsWith('Net-') && !net.startsWith('IN_')).map((net, index) => [String(index + 1), net]))] })
const chip = (ref, ...pins) => part(ref, 'X100', 'L:X', pins)
const cutSmall = (netlist, more = {}) => cutModule(netlist, { id: 'x-y', category: '降压', function: 'x', refs: netlist.parts.slice(0, -1).map(item => item.ref), excluded: [{ ref: 'J1', why: 'x' }], ...more })
const portOf = (netlist, net, more) => { const { data } = cutSmall(netlist, more); return [data.nets.find(item => item.name === net).kind, data.ports.find(port => port.net === net)?.role] }
const asks = (netlist, pattern, more) => assert.throws(() => cutSmall(netlist, more), error => error.code === 'BAD_MODULE' && pattern.test(error.message) || assert.fail(error.message))

test('端口方向：说不准是用电还是供电、谁在驱动的，都要问', () => {
  const ground = ['9', 'GND', 'GND', 'power_in']
  const load = chip('U2', ['1', '+3V3', 'VDD', 'power_in'], ground)
  assert.deepEqual(portOf(small(load), '+3V3'), ['power', 'power_in'])
  const coil = part('L1', '2.2uH', 'L:L', [['1', 'IN_A'], ['2', '+3V3']])
  asks(small(load, coil, part('C1', '1uF', C, [['1', 'IN_A'], ['2', 'GND']])), /网络 \+3V3（.*看不出方向/u)
  // MOS 管的栅极接在电源上不算供电。
  const gate = net => part('Q1', 'NMOS', 'L:Q', [['1', net, 'G', 'input'], ['2', 'GND', 'S', 'passive'], ['3', 'OUT', 'D', 'passive']])
  assert.deepEqual(portOf(small(load, gate('+3V3')), '+3V3', { nets: [{ source: 'OUT', role: 'open_drain' }] }), ['power', 'power_in'])
  // 不贴的芯片说明不了方向。
  asks(small({ ...chip('U1', ['1', '+3V3', 'VO', 'power_out'], ground), dnp: true }, part('C1', '1uF', C, [['1', '+3V3'], ['2', 'GND']])), /网络 \+3V3（.*看不出方向/u)

  const clock = (out, input) => small(chip('U1', ['1', '/CLK', 'CLKO', out], ground), chip('U2', ['1', '/CLK', 'CLKI', input], ground))
  assert.deepEqual(portOf(clock('output', 'input'), 'CLK'), ['signal', 'signal_out'])
  assert.deepEqual(portOf(clock('bidirectional', 'input'), 'CLK'), ['signal', 'signal_bidir'])
  asks(clock('output', 'output'), /网络 \/CLK（.*看不出方向/u)
  const enable = chip('U1', ['1', 'OUT', 'EN', 'input'], ground)
  assert.deepEqual(portOf(small(enable), 'OUT'), ['signal', 'signal_in'])
  asks(small(enable, gate('CTRL')), /网络 OUT（.*看不出方向/u)
})

test('网络类型：像电源的不悄悄当信号，像信号的不悄悄当电源', () => {
  const ground = ['9', 'GND', 'GND', 'power_in']
  assert.deepEqual(portOf(small(chip('U1', ['1', '/Power/VIN', 'VIN', 'power_in'], ground)), 'POWER/VIN'), ['power', 'power_in'], '层次网络名看最后一段')
  for (const net of ['/VOUT', '/5V_USB', '-BATT']) asks(small(chip('U1', ['1', net, 'A', net === '-BATT' ? 'power_in' : 'input'], ground)), /像是电源或地，但说不准/u)
  assert.deepEqual(portOf(small(chip('U1', ['1', '/VOUT', 'FB', 'input'], ground)), 'VOUT', { nets: [{ source: '/VOUT', role: 'power_out' }] }), ['power', 'power_out'], 'role 写了电源，不用再写 kind')
  // 运放的输入脚叫 +，不是电源；两路运放撞名时说清是哪两个网络。
  const opamp = pin => part('R1', '1k', R, [['1', `Net-(U1-${pin})`], ['2', 'GND']])
  assert.equal(cutSmall(small(chip('U1', ['1', 'Net-(U1-+)', '+', 'input'], ground), opamp('+'))).data.nets[0].kind, 'signal')
  asks(small(chip('U1', ['1', 'Net-(U1A--)', '-', 'input'], ['2', 'Net-(U1B--)', '-', 'input'], ground)), /网络 Net-\(U1A--\) 和 Net-\(U1B--\) 都会叫 -：/u)
  // 模块里面的检测脚名字像电源。
  const sense = small(chip('U1', ['1', 'IN_VBAT', 'PA0', 'bidirectional'], ground), part('R1', '1k', R, [['1', 'IN_VBAT'], ['2', 'GND']]))
  asks(sense, /名字像电源，接的却是芯片的信号引脚：在 nets 里写 kind/u, { nets: [{ source: 'IN_VBAT', name: 'VBAT_ADC' }] })
  assert.equal(cutSmall(sense, { nets: [{ source: 'IN_VBAT', name: 'VBAT_ADC', kind: 'signal' }] }).data.nets[0].kind, 'signal')
  // 隔着采样电阻的 PGND 不是地。
  asks(small(chip('U1', ['1', 'Net-(R1-Pad1)', 'PGND', 'power_in'], ground), part('R1', '0.1R', R, [['1', 'Net-(R1-Pad1)'], ['2', 'GND']])), /Net-\(R1-Pad1\)（.*没有起名/u)
})

test('原理图和 PCB 不同步的，切的时候说明用的是哪一边', () => {
  const { todo } = cutModule(change(board, (value) => { value.parts[4].schematic_value = '22uF'; value.parts[5].dnp_only_pcb = true }), change(charger, (value) => { value.refs.push('C2') }))
  assert.ok(todo.includes('C1 原理图写的是“22uF”，PCB 写的是“4.7uF 16V”，草稿用的是 PCB 的'), todo.join())
  assert.ok(todo.includes('C2 只有 PCB 标了不贴，原理图没有标'))
})

test('不贴的：写明的照记，只勾了不进 BOM 的要人看过再定', () => {
  const cut = (refs, parts) => cutModule(board(), change(charger, (value) => { value.refs.push(...refs); value.parts = parts }))
  const parts = cut(['C2', 'C3'], [{ ref: 'C3', dnp: true }]).data.parts
  assert.deepEqual(parts.slice(-2), [{ ref: 'C2', kind: 'capacitor', package: '0603', dnp: true, source_ref: 'C2' }, { ref: 'C3', kind: 'capacitor', value: '1nF', package: '0603', dnp: true, source_ref: 'C3' }])
  const kept = cut(['C3'], [{ ref: 'C3', dnp: false }]).data
  assert.equal(kept.parts.at(-1).dnp, undefined)
  assert.match(compareSource(kept, board()).notes[0], /C3 原图勾了不进 BOM，模块里按要贴的算/u)
  assert.match(compareSource(change(() => kept, (data) => { data.parts.at(-1).dnp = true }), board()).notes[0], /模块里按不贴的算/u)
  const lost = change(() => cut(['C2'], []).data, (data) => { delete data.parts.at(-1).dnp })
  assert.deepEqual(compareSource(lost, board()).differences, ['C2 原图写明不贴，模块里没有写 dnp'])
  assert.throws(() => cut(['C2'], [{ ref: 'C2', dnp: false }]), /C2 原图写明了不贴/u)
  assert.throws(() => cut(['C3'], []), /C3（.*原图勾了不进 BOM/u)
})

test('参数写错、网表没核对过的都不切', () => {
  for (const [edit, pattern] of [
    [value => { delete value.refs }, /refs 没有写/u],
    [value => { value.mpn = 'x' }, /mpn 是不认识的字段/u],
    [value => { value.id = '../x' }, /id 的 "\.\.\/x" 写法不对/u],
    [value => { value.refs.push('U7') }, /原图里没有 U7/u],
    [value => { value.refs.push('R1') }, /refs 里 R1 写了两次/u],
    [value => { value.core = 'U2' }, /core U2 不是这个模块的器件/u],
    [value => { value.parts = [{ ref: 'U2', kind: 'ic' }] }, /parts 里的 U2 不是这个模块的器件/u],
    [value => { value.nets.push({ source: 'IO1', name: 'A' }) }, /nets 里的 IO1 不是这个模块的网络/u],
    [value => { value.nets.push({ source: '+BATT', name: 'A' }) }, /\+BATT 写了两次/u],
    [value => { value.nets.push({ source: 'Net-(D1-Pad1)', required: true }) }, /没有接到外面，不是端口，写了 required/u],
    [value => { value.nets[1].name = 'VBUS' }, /网络 \/vbus 和 Net-\(D1-Pad2\) 都会叫 VBUS：在 nets 里给其中一个另写 name/u],
    [value => { value.nets[0].role = 'signal_in' }, /端口 VBAT 是 signal_in，但网络的 kind 是 power/u],
  ]) refuses(change(charger, edit), pattern)
  for (const [edit, pattern] of [
    [value => { value.verified = false; value.ok = false }, /没有和 KiCad 的 PCB 核对过/u],
    [value => { value.ok = false }, /没有完全对上/u],
    [value => { delete value.format }, /重跑一次 wishproof kicad/u],
    [value => { delete value.parts[1].side }, /R1 只画在原理图里/u],
    [value => { value.parts.push(value.parts[1]) }, /原图里有 2 个 R1/u],
  ]) refuses(charger(), pattern, change(board, edit))
})

test('原图的位号画图不能用时改名，source_ref 记原来的；只在符号上的引脚不收', () => {
  const netlist = change(board, (value) => { value.parts[4].ref = 'C1001'; value.parts[0].pins.push({ number: '7', name: 'EP', net: 'GND', no_pad: true }) })
  const request = change(charger, (value) => { value.refs[4] = 'C1001' })
  refuses(request, /parts\[4\]\.ref 的 "C1001" 写法不对/u, netlist)
  request.parts = [{ ref: 'C1001', as: 'C1' }]
  const { data, notes } = cutModule(netlist, request)
  assert.deepEqual([data.parts[4].ref, data.parts[4].source_ref], ['C1', 'C1001'])
  assert.ok(data.nets.find(net => net.name === 'GND').pins.includes('C1.2'))
  assert.match(notes.join(), /U1 的引脚 U1\.7\(EP\) 只在原理图符号上有/u)
  assert.deepEqual(compareSource(data, netlist).differences, [])
})

test('核对回原网表：连接、取值、型号改了都报；写进 changes 的另外列', () => {
  const cut = () => cutModule(board(), charger()).data
  const net = (data, name) => data.nets.find(item => item.name === name)
  const cases = [
    [data => { net(data, 'PROG').pins[1] = 'R1.1'; net(data, 'GND').pins[1] = 'R1.2' }, [/R1\.1 原图接 GND，模块里接 Net-\(R1-Pad2\)/u, /R1\.2 原图接 Net-\(R1-Pad2\)，模块里接 GND/u]],
    [data => { net(data, 'GND').pins.push(data.no_connect.pop()) }, [/U1\.6 原图悬空，模块里接 GND/u]],
    [data => { data.no_connect.pop() }, [/少了引脚 U1\.6，原图悬空/u]],
    [data => { data.no_connect.push('R1.3') }, [/多了引脚 R1\.3/u]],
    [data => { data.ports.pop() }, [/网络 VBUS 在原图里还接着 D2\.1\(K\)，没有写成端口/u]],
    [data => { data.parts[1].value = '2kΩ' }, [/R1 的取值原图是 10kΩ，模块里是 2kΩ/u]],
    [data => { data.parts[1].value = '10000Ω' }, []],
    [data => { data.parts[4].tolerance = '10%' }, [/C1 的精度 10% 原图没有写.*assumed/u]],
    [data => { Object.assign(data.parts[4], { tolerance: '10%', assumed: ['tolerance'] }) }, []],
    [data => { data.parts[4].voltage_v = 10 }, [/C1 的耐压原图是 16V，模块里是 10V/u]],
    [data => { data.parts[4].package = '0805' }, [/C1 的封装原图是 0603/u]],
    [data => { data.parts[0].mpn = 'CHG4054ES' }, []],
    [data => { data.parts[0].mpn = 'CHG9999' }, [/U1 的型号原图是 CHG4054，模块里是 CHG9999/u]],
    [data => { data.parts[4].dnp = true }, [/C1 模块里写了不贴，原图没有这样标/u]],
    [data => { net(data, 'VBUS').pins[0] = 'U1.4(VCC)' }, [/U1\.4 的引脚名原图是 VDD，模块里是 VCC/u]],
    [data => { data.parts[4].source_ref = 'C9' }, [/C1：原图里没有 C9/u, /C1 看着像/u]],
    [data => { data.sources[0].commit = 'b'.repeat(40) }, [/出处写的是 .*b{40}，网表来自/u]],
    [data => { data.parts.pop(); net(data, 'GND').pins.pop(); net(data, 'VBUS').pins.pop() }, [/C1 看着像属于这个模块，没有收也没有在 excluded 里写原因/u]],
    [data => { data.parts[4].package = 'C0603' }, []],
    [data => { data.parts[4].voltage_v = 25 }, [/C1 的耐压原图是 16V，模块里是 25V/u]],
    [data => { data.parts[1].tolerance = '5%' }, [/R1 的精度原图是 1%，模块里是 5%/u]],
    [data => { Object.assign(data.parts[1], { value: '2kΩ', assumed: ['value'] }) }, [/R1 的取值原图是 10kΩ/u]],
    [data => { net(data, 'VBUS').pins[0] = 'U1.4' }, [/U1\.4 的引脚名原图是 VDD，模块里没写/u]],
    [data => { data.parts[2].source_ref = 'R1' }, [/两个器件的 source_ref 都是 R1/u, /R2\.1 原图/u, /R2\.2 原图/u, /R2 的取值/u, /STAT .*没有写成端口/u, /LED_K .*没有写成端口/u, /R2 看着像/u]],
    [data => { data.nets.push({ name: 'EN', kind: 'signal', added: 'x', pins: [data.no_connect.pop()] }) }, [/U1\.6 原图悬空，模块里接 新增的 EN/u]],
    [data => { net(data, 'PROG').source_net = 'NOPE' }, [/PROG 的 source_net 写的是 NOPE，原图里没有/u, /U1\.5 原图/u, /R1\.2 原图/u]],
    [data => { data.sources[0].url = 'https://github.com/x/y' }, [/出处写的是 https:\/\/github\.com\/x\/y/u]],
    [data => { data.sources[0].type = 'own' }, [/主来源不是开源工程/u]],
  ]
  for (const [edit, patterns] of cases) {
    const { differences } = compareSource(change(cut, edit), board())
    assert.equal(differences.length, patterns.length, differences.join('\n') || String(edit))
    patterns.forEach((pattern, index) => assert.match(differences[index], pattern))
  }
  // 一个网络拆成两个，每个引脚的原名都还对，也要报。
  const split = change(cut, (data) => { net(data, 'VBUS').pins.pop(); data.nets.push({ name: 'VBUS2', kind: 'power', source_net: '/vbus', pins: ['C1.1'] }) })
  assert.match(compareSource(split, board()).differences.join(), /网络 VBUS 和 VBUS2 在原图里是同一个/u)
  assert.throws(() => compareSource(cut(), change(board, (value) => { value.verified = false })), /没有和 KiCad 的 PCB 核对过/u)
  // 网表里单独有型号字段时，只跟它比。
  const typed = change(board, (value) => { value.parts[0].mpn = 'CHG4054-42' })
  assert.match(compareSource(change(cut, (data) => { data.parts[0].mpn = 'CHG4054-99' }), typed).differences.join(), /型号原图是 CHG4054-42/u)
  // 写进了 changes 的不算没交代，但要说到点上：提到 R10 不等于提到 R1，说补了型号不等于说了引脚对调。
  const noted = what => change(cut, (data) => { data.parts[1].value = '2kΩ'; data.changes.push({ date: '2026-01-06', what, why: 'x' }) })
  assert.deepEqual([compareSource(noted('R1 改成 2kΩ'), board()).differences.length, compareSource(noted('R1 改成 2kΩ'), board()).recorded.length], [0, 1])
  for (const what of ['R10 改成 2kΩ', 'R1 没有改动', '用 2kΩ']) assert.equal(compareSource(noted(what), board()).differences.length, 1, what)
  const swapped = what => compareSource(change(cut, (data) => { net(data, 'VBAT').pins[0] = 'U1.4(VDD)'; net(data, 'VBUS').pins[0] = 'U1.3(BAT)'; data.changes.push({ what, why: 'x' }) }), board())
  assert.deepEqual([swapped('U1 补上完整型号').differences.length, swapped('U1.3 和 U1.4 对调').recorded.length], [2, 2])
  const unported = what => compareSource(change(cut, (data) => { data.ports.pop(); data.changes.push({ what, why: 'x' }) }), board()).differences.length
  assert.deepEqual([unported('不用 VBUS-DET'), unported('VBUS 不引出')], [1, 0])
  // 后来补的器件不拿原图比，但接在哪里要列出来：0Ω 能把电源短接。
  const added = change(cut, (data) => { data.parts.push({ ref: 'C9', kind: 'capacitor', value: '1uF', package: '0402', added: '手册要求' }); net(data, 'VBAT').pins.push('C9.1'); net(data, 'GND').pins.push('C9.2') })
  assert.deepEqual([compareSource(added, board()).differences, compareSource(added, board()).recorded], [[], ['C9 是补上的（手册要求）：1uF，接 GND、VBAT']])
  // 删掉的去耦电容会提醒。
  const lost = change(cut, (data) => { data.parts.pop(); net(data, 'GND').pins.pop(); net(data, 'VBUS').pins.pop() })
  assert.deepEqual(compareSource(lost, board()).differences, ['C1 看着像属于这个模块，没有收也没有在 excluded 里写原因'])
  assert.deepEqual(compareSource(change(() => lost, (data) => { data.excluded.push({ ref: 'C1', why: 'x' }, { ref: 'C99', why: 'x' }) }), board()).differences, ['excluded 里的 C99 原图里没有'])
})

test('核对回原网表：对得上的型号不误报，读不懂的让人看原文', () => {
  const check = (value, kind, field, written) => {
    const netlist = small(part('U1', value, 'L:SOT-23', [['1', '/A', 'A', 'input'], ['2', '/B', 'B', 'input']]))
    const { data } = cutSmall(netlist, { parts: [{ ref: 'U1', kind }], nets: ['/A', '/B'].map(source => ({ source, role: 'passive' })) })
    data.parts[0][field] = written
    return compareSource(data, netlist)
  }
  for (const [value, kind, mpn] of [['32.768Hz', 'crystal', 'FC-135'], ['12MHz 20pF', 'crystal', 'X322512MSB4SI'], ['2.2uH/3A', 'inductor', 'SPH4018H2R2MT'], ['600R@100MHz', 'bead', 'BLM18AG601SN1D'], ['500mA', 'fuse', 'MF-NSMF050-2'], ['SY8088 1A Buck', 'ic', 'SY8088AAC'], ['SY8088 (SOT23-5)', 'ic', 'SY8088AAC'], ['MCP73831T-2ACI/OT', 'ic', 'MCP73831T-2ACI/OT']]) assert.deepEqual(check(value, kind, 'mpn', mpn).differences, [], value)
  assert.match(check('1N4148', 'diode', 'mpn', 'B5819W').differences.join(), /型号原图是 1N4148/u)
  for (const [value, kind, field, written] of [['103', 'resistor', 'value', '22kΩ'], ['49.9 1%', 'resistor', 'value', '49.9Ω'], ['2.2nF 2kV', 'capacitor', 'voltage_v', 2000]]) {
    const { differences, notes } = check(value, kind, field, written)
    assert.deepEqual(differences, [], value)
    assert.ok(notes.some(note => note.includes(`程序读不懂：原图写的是“${value}”`)), notes.join())
  }
  assert.match(check('X1', 'ic', 'package', 'DFN-8').notes.join(), /封装原图是 SOT-23，模块里是 DFN-8：确认是同一种/u)
  assert.match(check('10k', 'switch', 'pin_count', 2).notes.join(), /像是 ic，模块里是 switch（原图写的是“10k”）/u)
})

async function folder(t, files = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-cut-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const [name, data] of Object.entries(files)) {
    await mkdir(join(dir, name, '..'), { recursive: true })
    await writeFile(join(dir, name), typeof data === 'string' ? data : JSON.stringify(data))
  }
  return dir
}
const imported = licenses => ({ 'netlist.json': board(), 'import.json': { source: { licenses } }, ...Object.fromEntries(licenses.map(name => [`source/${name}`, `${name} 原文`])) })

test('写草稿：带上许可证，不覆盖已有的；检查时读回来核对', async (t) => {
  const from = await folder(t, imported(['LICENSE-CERN-OHL']))
  const out = join(await folder(t), 'library-draft')
  const result = await cutDraft({ from, request: charger(), out })
  assert.deepEqual([result.parts, result.pins, result.internal], [5, 14, ['STAT', 'PROG', 'LED_K']])
  assert.ok(result.gaps.some(gap => /U1 缺完整型号/u.test(gap)))
  assert.deepEqual((await readdir(result.dir)).sort(), ['LICENSE', 'module.json'])
  assert.equal(await readFile(join(result.dir, 'LICENSE'), 'utf8'), 'LICENSE-CERN-OHL 原文')

  const file = join(result.dir, 'module.json')
  const checked = await checkFolder({ dir: result.dir, from })
  assert.deepEqual([checked.ok, checked.checked_pins, checked.differences], [true, 14, []])
  assert.match((await checkFolder({ dir: result.dir })).notes[0], /没有给 --from/u)
  const data = JSON.parse(await readFile(file, 'utf8'))
  data.parts[1].value = '2kΩ'
  await writeFile(file, JSON.stringify(data))
  assert.equal((await checkFolder({ dir: result.dir, from })).ok, false)
  data.changes.push({ date: '2026-01-06', what: 'R1 改成 2kΩ', why: 'x' })
  await writeFile(file, JSON.stringify(data))
  const recorded = await checkFolder({ dir: result.dir, from })
  assert.deepEqual([recorded.ok, recorded.recorded.length, recorded.notes], [true, 1, undefined])
  await assert.rejects(cutDraft({ from, request: charger(), out }), /已经有了，不覆盖/u)
  assert.match(await readFile(file, 'utf8'), /2kΩ/u, '补写过的草稿还在')
  data.id = 'other'
  await writeFile(file, JSON.stringify(data))
  assert.deepEqual([(await checkFolder({ dir: result.dir, from })).ok, (await checkFolder({ dir: result.dir, from })).errors.length], [false, 1])
  await writeFile(file, '{')
  await assert.rejects(checkFolder({ dir: result.dir }), /不是能读的 JSON/u)
})

test('写草稿：许可证没有或有几个时说明；切不出来时不留空文件夹', async (t) => {
  const out = await folder(t)
  assert.match((await cutDraft({ from: await folder(t, imported([])), request: charger(), out })).notes.at(-1), /没有许可证文件/u)
  const two = await cutDraft({ from: await folder(t, imported(['LICENSE', 'COPYING'])), request: change(charger, (value) => { value.id = 'b' }), out })
  assert.match(two.notes.at(-1), /有 2 个许可证文件（LICENSE、COPYING）/u)
  assert.deepEqual(await readdir(two.dir), ['module.json'])
  await assert.rejects(cutDraft({ from: await folder(t, imported([])), request: change(charger, (value) => { value.id = 'c'; value.refs.push('Z1') }), out }), { code: 'BAD_MODULE' })
  const from = await folder(t, imported(['LICENSE']))
  await rm(join(from, 'source'), { recursive: true })
  await assert.rejects(cutDraft({ from, request: change(charger, (value) => { value.id = 'd' }), out }), /找不到原工程的许可证/u)
  assert.deepEqual((await readdir(out)).sort(), ['b', 'charger-chg4054'])
  await assert.rejects(cutDraft({ from: out, request: charger() }), /找不到 .*netlist\.json/u)
  await assert.rejects(cutDraft({ request: charger() }), { code: 'BAD_ARGS' })
  // 本机工程的路径是使用者电脑上的，不写进草稿。
  const local = change(board, (value) => { value.source = { name: 'demo', type: 'local', path: 'D:/me/demo', project: 'demo' } })
  assert.ok(!JSON.stringify(cutModule(local, charger()).data).includes('D:/me'))
})
