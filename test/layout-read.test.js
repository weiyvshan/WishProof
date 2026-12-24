import assert from 'node:assert/strict'
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CIRCUIT_CODE, IMPORT_CODE, PLACED_CODE } from '../src/eda-layout.js'
import { guarded } from '../src/eda-schematic.js'
import { boardChanges, circuitChanges, kindOf, placedProblems, readCircuit, runLayout, toCircuit } from '../src/layout-read.js'

const SOURCE = 'a'.repeat(32)
const on = (ref, unit = `${ref}型号.1`, more = {}) => ({ type: 'part', ref, unit, footprint: 'SOP', pcb: true, ...more })
const comp = (ref, pins, more = {}) => ({ key: `k${ref}`, ref, lcsc: 'C1', mpn: 'M', value: '', footprint: 'SOP', bom: true, pins: Object.entries(pins).map(([number, net]) => [number, '', net]), ...more })
/** 一份没问题的读数：U1 和 R1 接 VCC、GND，U1.3 悬空。more 里的函数用来改坏它。 */
function reading(change = () => {}) {
  const read = {
    placed: [on('U1'), on('R1')],
    components: [comp('U1', { 1: 'VCC', 2: 'GND', 3: '' }), comp('R1', { 1: 'VCC', 2: 'GND' })],
    erc: [],
    imported: true,
  }
  read.board = read.components.map(item => ({ ref: item.ref, pads: item.pins.map(([number, , net]) => [number, net]) }))
  change(read)
  return read
}
const kinds = list => list.map(item => item.kind)

test('没问题的原理图：写出器件、网络和悬空的引脚', () => {
  const { circuit, mustFix, confirm, summary } = readCircuit(reading())
  assert.deepEqual([mustFix, confirm], [[], []])
  assert.deepEqual(circuit.components[0], { ref: 'R1', lcsc: 'C1', mpn: 'M', footprint: 'SOP' })
  assert.deepEqual(circuit.nets, [{ name: 'GND', kind: 'ground', pins: ['R1.2', 'U1.2'] }, { name: 'VCC', kind: 'power', pins: ['R1.1', 'U1.1'] }])
  assert.deepEqual(circuit.no_connect, ['U1.3'])
  assert.deepEqual([summary.power, summary.ground, summary.maybe_power], [['VCC'], ['GND'], undefined])
})

test('网络种类：大小写、子图里的名字都认；像电源又没认出来的另列', () => {
  assert.deepEqual(['gnd', '$1I5\\VCC', '$1N7', 'SDA', '3V3'].map(kindOf), ['ground', 'power', 'signal', 'signal', 'power'])
  const { summary } = readCircuit(reading((read) => { for (const list of [read.components.flatMap(item => item.pins), read.board.flatMap(item => item.pads)]) for (const pin of list) if (pin.at(-1) === 'VCC') pin[pin.length - 1] = '5V_USB' }))
  assert.deepEqual([summary.power, summary.maybe_power], [[], ['5V_USB']])
})

test('读网表之前查位号：没编号、重复、没封装都停；分单元画的共用位号不算重复；不转 PCB 的不管', () => {
  assert.deepEqual(placedProblems([on('U1', 'NE5532.1'), on('U1', 'NE5532.2'), on('R1'), on('R1', 'x.1', { pcb: false }), on('', 'x.1', { pcb: false }), { type: 'block_symbol', ref: '', unit: '' }]), [])
  assert.deepEqual(kinds(placedProblems([on('R?'), on(''), on('R1'), on('R1')])), ['unnumbered', 'duplicate'])
  assert.deepEqual(placedProblems([on('U1', 'NE5532.1'), on('U1', 'NE5532.1')])[0].refs, ['U1'], '同一个单元放了两次')
  assert.deepEqual(placedProblems([on('U1', 'NE5532.1'), on('U1', 'LM358.2')])[0].refs, ['U1'], '两种器件用了一个位号')
  assert.deepEqual(placedProblems([on('U1', 'x.1', { footprint: '' })]).map(item => [item.kind, item.refs]), [['no_footprint', ['U1']]])
})

test('必须停：每种问题各报各的', () => {
  const stops = change => readCircuit(reading(change)).mustFix
  const cases = {
    duplicate: read => read.components.push({ ...comp('R1', { 1: 'VCC' }), key: 'k2' }),
    renamed: read => { read.placed[1].ref = 'R9' },
    no_footprint: (read) => { read.components[1].footprint = ''; read.board.pop(); read.imported = false },
    not_imported: (read) => { read.board.pop(); read.imported = false },
    import_failed: (read) => { read.imported = false; read.board = [] },
    no_pad: read => read.board[0].pads.splice(1, 1),
    net_mismatch: (read) => { read.board[0].pads[1][1] = 'VCC' },
    empty: read => { for (const item of read.components) for (const pin of item.pins) pin[2] = ''; for (const item of read.board) for (const pad of item.pads) pad[1] = '' },
  }
  for (const [kind, change] of Object.entries(cases)) assert.deepEqual(kinds(stops(change)), [kind], kind)
  const dotted = stops((read) => { read.placed[0].ref = read.components[0].ref = read.board[0].ref = 'U1.A' })
  assert.deepEqual(kinds(dotted), ['naming'])
  assert.deepEqual(stops((read) => { read.placed[0].ref = read.components[0].ref = read.board[0].ref = 'LED_1' }), [], '不是字母加数字的位号也收')
})

test('悬空的引脚没有焊盘不算问题；同号的几个焊盘都要对', () => {
  assert.deepEqual(readCircuit(reading(read => read.board[0].pads.pop())).mustFix, [])
  assert.deepEqual(kinds(readCircuit(reading(read => read.board[0].pads.push(['2', '']))).mustFix), ['net_mismatch'])
  assert.deepEqual(readCircuit(reading(read => read.board[0].pads.push(['2', 'GND'], ['', '']))).mustFix, [])
})

test('确认一次就继续：没有料号、不进 BOM、不转 PCB、多出的焊盘、编辑器检查；复用模块里的位号查不了要说', () => {
  const { circuit, mustFix, confirm } = readCircuit(reading((read) => {
    read.components[0].lcsc = ''
    Object.assign(read.components[1], { bom: false, lcsc: '' })
    read.placed.push(on('H1', 'x.1', { pcb: false }))
    read.board[0].pads.push(['EP', ''])
    read.erc = [{ type: 'warn', rule: 'CHECKFLOATPIN', primitives: [{ designator: 'U1', name: '3' }] }, { type: 'error', rule: 'OTHER', primitives: [] }]
  }))
  assert.deepEqual(mustFix, [])
  assert.deepEqual(confirm.map(item => [item.kind, item.refs]), [['spare_pads', ['U1.EP']], ['no_lcsc', ['U1']], ['no_bom', ['R1']], ['not_on_board', ['H1']], ['erc', ['U1.3']], ['erc', []]])
  assert.deepEqual(confirm.slice(4).map(item => item.level), ['warn', 'error'])
  assert.equal(circuit.components.find(item => item.ref === 'R1').no_bom, true)
  const block = readCircuit(reading((read) => { read.placed = [on('U1'), { type: 'block_symbol', ref: '', unit: '' }] }))
  assert.deepEqual([block.mustFix, block.confirm.map(item => [item.kind, item.refs])], [[], [['in_block', ['R1']]]])
})

async function setup(t, read) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-layout-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const state = { read, copies: 0, circuits: 0 }
  const editor = {
    async copy({ uuid, name }) { state.copies++; return { uuid: String(state.copies).repeat(32), name, source: { uuid, name: '板子', team: 't' } } },
    async boards() { return { boards: [1, 2].map(n => ({ name: `Board${n}`, schematic: { type: 'Schematic', uuid: `s${n}`, name: 's', pages: 1 }, pcb: { type: 'PCB', uuid: `p${n}`, name: 'p' } })) } },
    async openByUser() { return false },
    async placed() { return state.read.placed },
    async netlist() { state.circuits++; return { components: state.read.components, footprints: state.read.footprints, erc: state.read.erc } },
    async board() { return { imported: state.read.imported, board: state.read.board } },
  }
  const file = name => join(dir, 'wish', name)
  return { state, run: args => runLayout({ dir, project: SOURCE, board: 'Board1', ...args }, { editor }), json: async name => JSON.parse(await readFile(file(name), 'utf8')), exists: name => access(file(name)).then(() => true, () => false) }
}
const warned = read => { read.components[0].lcsc = '' }

test('电源网络的名字：用户常用的写法认得出；检测、使能这类信号线不当成电源；拿不准的列出来', () => {
  const expected = { AVDD: 'power', DVDD_1V8: 'power', IOVDD: 'power', VDDA: 'power', AVSS: 'analog_ground', DVSS: 'ground', '0V': 'ground', '0V8': 'power', VBUS_DET: 'signal', VINP: 'signal', VCC_EN: 'signal', VCC_SENSOR: 'power', VBUS_DETECT: 'signal', VBAT_ADC1: 'signal', VSYS_PGOOD: 'signal', 'VIN+': 'power', '$1I5\\AVDD': 'power' }
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map(name => [name, kindOf(name)])), expected)
  const names = ['VBUS_DET', 'VM', 'PVIN', 'VOUT', '+BATT', 'XVDD', 'SDA', 'VSYNC']
  const { summary } = readCircuit(reading((read) => { read.components = names.map((name, i) => comp(`R${i + 1}`, { 1: name, 2: name })); read.placed = read.components.map(item => on(item.ref)); read.board = read.components.map(item => ({ ref: item.ref, pads: item.pins.map(pin => [pin[0], pin[2]]) })) }))
  assert.deepEqual(summary.maybe_power, ['+BATT', 'VBUS_DET', 'VM', 'VOUT', 'XVDD'].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })))
})

test('封装本身的毛病开工前就停：丝印太细、焊盘离槽孔太近；读不到的要说', () => {
  const pad = { num: '1', x: 0, y: 0, angle: 0, shape: { padType: 'RECT', width: 20, height: 20 } }
  const check = footprint => readCircuit(reading((read) => { for (const item of read.components) item.footprintId = 'f'; read.footprints = { f: footprint } }))
  const thin = check({ silk: [3.937, 10] })
  assert.deepEqual(thin.mustFix.map(item => [item.kind, item.refs]), [['footprint', ['R1', 'U1']]])
  assert.match(thin.mustFix[0].message, /丝印太细（1 段 0\.1 mm.*在封装里改好/u)
  assert.match(check({ silk: [], pads: [pad], slots: [['CIRCLE', 14, 0, 3]] }).mustFix[0].message, /焊盘 1 离槽孔 1 mil/u)
  assert.deepEqual(check({ silk: [10], pads: [pad], slots: [['CIRCLE', 40, 0, 3]] }).mustFix, [])
  assert.deepEqual(kinds(check({ error: 'x' }).confirm), ['footprint_unread'])
})

test('连接关系对比：没接线的引脚、子图里起了名字的网络变了都看得出；带点的位号不会出错', () => {
  const circuit = pins => toCircuit([comp('R1', pins), comp('R2', { 1: pins[1] })])
  const change = (a, b) => circuitChanges(circuit(a), circuit(b))
  assert.deepEqual(change({ 1: 'A', 2: '' }, { 1: 'A', 2: '', 3: '' }), ['R1 的引脚变了'])
  assert.match(change({ 1: '$1I5\\VCC' }, { 1: '$1I5\\VBUS' })[0], /现在叫/u)
  assert.deepEqual(change({ 1: '$1I5\\$2N1' }, { 1: '$1I5\\$2N7' }), [])
  assert.match(circuitChanges(circuit({ 1: 'A' }), toCircuit([comp('R1.A', { 1: 'A' }), comp('R2', { 1: 'A' })])).join(), /多了 R1\.A,少了 R1/u)
})

test('板上的焊盘和连接关系逐脚比', () => {
  const circuit = toCircuit([comp('R1', { 1: 'A', 2: 'B' }), comp('R2', { 1: 'A', 2: '' })])
  const part = (ref, pads) => ({ ref, pads: pads.map(([number, net]) => ({ number, net })) })
  const parts = (r1, more = {}) => ({ R1: part('R1', r1), R2: part('R2', [['1', 'A'], ['2', '']]), ...more })
  assert.deepEqual(boardChanges(circuit, parts([['1', 'A'], ['2', 'B'], ['EP', '']])), [])
  assert.match(boardChanges(circuit, parts([['1', 'B'], ['2', 'B']])).join(), /少了 R1\.1/u)
  assert.match(boardChanges(circuit, parts([['1', 'A'], ['1', 'B'], ['2', 'B']])).join(), /R1\.1 的几个焊盘/u)
  const same = parts([['1', 'A'], ['2', 'B']]); same.R1.footprint = 'R0805'
  assert.deepEqual(boardChanges(circuit, same, { R1: 'R0603' }), ['R1 的封装变了'])
  assert.deepEqual(boardChanges(circuit, same, {}), [], '没有底稿时不比')
  assert.deepEqual(boardChanges(circuit, { R1: part('R1', [['1', 'A'], ['2', 'B']]), R9: part('R9', []) }).slice(0, 2), ['板上没有 R2', '板上多了 R9'])
})

test('流程：要改的问题在副本里改掉了，不算读好；改原工程、重新复制才行', async (t) => {
  const { state, run } = await setup(t, reading((read) => { read.placed[1].ref = 'R?' }))
  assert.equal((await run()).state, 'must_fix')
  state.read = reading()
  for (let i = 0; i < 2; i++) await assert.rejects(run(), { code: 'COPY_CHANGED', message: /改的是副本/u })
  assert.equal((await run({ fresh: true })).state, 'ready')
})

test('流程：空的 PCB 上导入偶尔失败、偶尔读不到封装，都不说成用户改过副本', async (t) => {
  const failed = reading((read) => { read.imported = false; read.board = [] })
  const { state, run } = await setup(t, failed)
  assert.deepEqual(kinds((await run()).problems), ['import_failed'])
  state.read = reading()
  assert.equal((await run()).state, 'ready')

  const thin = { f: { silk: [2] } }
  const other = await setup(t, reading((read) => { for (const item of read.components) item.footprintId = 'f'; read.footprints = thin }))
  assert.deepEqual(kinds((await other.run()).problems), ['footprint'])
  other.state.read = reading((read) => { for (const item of read.components) item.footprintId = 'f'; read.footprints = { f: { error: 'x' } } })
  assert.equal((await other.run()).state, 'needs_confirm')
})

test('流程：副本放了一阵才第一次读，提醒用户确认没动过；刚复制的不提醒', async (t) => {
  const { run } = await setup(t, reading())
  await run({ board: undefined })
  const late = await run()
  assert.deepEqual([late.state, /第一次读/u.test(late.warning), 'copied' in late], ['ready', true, false])
  assert.equal((await run({ fresh: true })).warning, undefined)
})

test('流程：多出的焊盘列不下时，没列出来的那些变了也要重新问', async (t) => {
  const many = last => reading((read) => {
    read.components = Array.from({ length: 9 }, (_, i) => comp(`R${i + 1}`, { 1: 'VCC', 2: 'GND' }))
    read.placed = read.components.map(item => on(item.ref))
    read.board = read.components.map((item, i) => ({ ref: item.ref, pads: [['1', 'VCC'], ['2', 'GND'], [i === 8 ? last : 'EP', '']] }))
  })
  const { state, run } = await setup(t, many('EP'))
  await run()
  assert.equal((await run({ confirm: '没关系' })).state, 'ready')
  state.read = many('7')
  assert.equal((await run({ fresh: true })).state, 'needs_confirm')
})

test('流程：等用户确认时改了副本的连接也看得出；读好过的副本改坏了又改回来照样能过', async (t) => {
  const { state, run, json } = await setup(t, reading(warned))
  await run()
  const broken = reading((read) => { warned(read); read.components[1].pins[1][2] = 'VCC'; read.board[1].pads[1][1] = 'VCC' })
  state.read = broken
  await assert.rejects(run({ confirm: '好' }), { code: 'COPY_CHANGED' })
  state.read = reading(warned)
  assert.equal((await run({ confirm: '好' })).state, 'ready')
  state.read = broken
  await assert.rejects(run(), { code: 'COPY_CHANGED' })
  assert.equal((await json('schematic.json')).pending, true, '没恢复之前 run 要停住')
  state.read = reading((read) => { warned(read); read.placed[0].ref = 'U?' })
  assert.equal((await run()).state, 'must_fix')
  state.read = reading(warned)
  assert.equal((await run()).state, 'ready')
})

test('流程：要用户选板子时不读；没问题直接写好连接关系', async (t) => {
  const { state, run, json } = await setup(t, reading())
  assert.equal((await run({ board: undefined })).state, 'needs_board')
  assert.equal(state.circuits, 0)
  const ready = await run()
  assert.deepEqual([ready.state, ready.summary.components], ['ready', 2])
  const written = await json('schematic.json')
  assert.deepEqual([written.source, written.board, written.project.uuid, written.circuit.nets.length], ['user', 'Board1', '1'.repeat(32), 2])
})

test('流程：位号有问题时不读网表，再跑还是停', async (t) => {
  const { state, run, exists } = await setup(t, reading((read) => { read.placed[1].ref = 'R?' }))
  for (let i = 0; i < 2; i++) assert.deepEqual(kinds((await run()).problems), ['unnumbered'])
  assert.deepEqual([state.circuits, await exists('schematic.json')], [0, false])
})

test('流程：要确认的问题没列给用户看过，同意不算；同意后不再问；问题变了重新问', async (t) => {
  const { state, run, json, exists } = await setup(t, reading(warned))
  const early = await run({ confirm: '都行' })
  assert.deepEqual([early.state, typeof early.rejected, await exists('schematic.json')], ['needs_confirm', 'string', false])
  await assert.rejects(run({ confirm: ' ' }), { code: 'BAD_ARGS' })
  assert.equal((await run()).state, 'needs_confirm')
  assert.deepEqual([(await run({ confirm: '没编号的我自己备' })).state, (await run()).accepted], ['ready', '没编号的我自己备'])
  assert.equal((await json('schematic.json')).accepted.words, '没编号的我自己备')
  state.read = reading((read) => { warned(read); read.erc = [{ type: 'warn', rule: 'X', primitives: [] }] })
  assert.equal((await run()).state, 'needs_confirm')
  assert.equal((await json('schematic.json')).pending, true, '没确认之前，旧的连接关系不能用，但留着做对比')
  state.read.components[1].bom = false
  await assert.rejects(run(), { code: 'COPY_CHANGED', message: /R1 的进不进 BOM变了/u })
  state.read.components[1].bom = true
  assert.equal((await run({ confirm: '也行' })).state, 'ready')
  assert.equal((await json('schematic.json')).pending, undefined)
})

test('流程：副本里的原理图被改过就停；从原工程重新复制后照新的来，板子不用再选', async (t) => {
  const { state, run, json } = await setup(t, reading())
  await run()
  state.read = reading((read) => { read.components[1].pins[1][2] = 'VCC'; read.board[1].pads[1][1] = 'VCC' })
  await assert.rejects(run(), { code: 'COPY_CHANGED', message: /副本/u })
  const again = await run({ fresh: true, board: undefined })
  assert.deepEqual([again.state, again.board.name, state.copies], ['ready', 'Board1', 2])
  assert.deepEqual((await json('schematic.json')).circuit.nets.map(net => [net.name, net.pins.length]), [['GND', 1], ['VCC', 3]])
})

const get = values => Object.fromEntries(Object.entries(values).map(([key, value]) => [`getState_${key}`, () => value]))
function editor({ pages = {}, netlist = {}, imported = true, pcb = [] } = {}) {
  let current
  const steps = []
  const line = (head, body) => `${JSON.stringify(head)}||${JSON.stringify(body)}|`
  const source = [line({ type: 'POLY' }, { layerId: 3, width: 4 }), line({ type: 'POLY' }, { layerId: 1, width: 2 }), line({ type: 'PAD' }, { num: 1, centerX: 1, centerY: 2, defaultPad: { padType: 'RECT' } }), line({ type: 'FILL' }, { layerId: 12, path: ['CIRCLE', 0, 0, 5] })].join('\n')
  const eda = {
    lib_LibrariesList: { getProjectLibraryUuid: async () => 'project' },
    lib_Footprint: { getDocumentSource: async (id, library) => (id === 'id' && library === 'project' ? source : undefined) },
    dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: 'copy', data: [{ itemType: 'Board', name: 'B', schematic: { uuid: 's', name: 'S', page: Object.keys(pages).map(uuid => ({ uuid })) }, pcb: { uuid: 'p' } }] }) },
    dmt_EditorControl: { openDocument: async (uuid) => { current = uuid; steps.push(uuid); return uuid }, waitForDocumentReady: async () => true },
    sch_PrimitiveComponent: { getAll: async () => (pages[current] ?? []).map(get) },
    sch_Document: { waitForAllDocsConsistent: async () => true },
    sch_Netlist: { getNetlist: async () => { steps.push('netlist'); return JSON.stringify({ components: netlist }) } },
    sch_Drc: { check: async () => [{ type: 'warn', rule: 'X' }] },
    pcb_PrimitiveComponent: { getAllPrimitiveId: async () => [], getAll: async () => pcb.map(get) },
    pcb_Document: { importChanges: async () => imported },
  }
  const AsyncFunction = (async () => {}).constructor
  return { steps, run: code => new AsyncFunction('eda', 'ARGS', guarded(code))(eda, { projectUuid: 'copy', board: { name: 'B', schematic: 's', pcb: 'p' } }) }
}

test('编辑器脚本：逐页列器件，不碰网表', async () => {
  const part = (Designator, more = {}) => ({ ComponentType: 'part', Designator, SubPartName: 'x.1', Footprint: { name: 'R0603' }, AddIntoPcb: true, ...more })
  const fake = editor({ pages: { a: [part('R1'), { ComponentType: 'netflag' }], b: [part(null, { Footprint: undefined, AddIntoPcb: false }), { ...part('X1'), ComponentType: 'block_symbol' }] } })
  const { placed } = await fake.run(PLACED_CODE)
  assert.deepEqual(placed.map(item => [item.type, item.ref, item.footprint, item.pcb]), [['part', 'R1', 'R0603', true], ['part', '', '', false], ['block_symbol', 'X1', 'R0603', true]])
  assert.deepEqual(fake.steps, ['a', 'b'])
})

test('编辑器脚本：网表里取料号、封装、进不进 BOM；导入 PCB 读回焊盘的网络', async () => {
  const props = { Designator: 'R1', 'Supplier Part': 'C25804', 'Manufacturer Part': 'M', Value: '10k', Footprint: 'id', FootprintName: 'R0603', 'Add into BOM': 'yes' }
  const netlist = { g1: { props, pinInfoMap: { 1: { number: '1', name: 'A', net: 'VCC' }, 2: { number: '2' } } }, g2: { props: { Designator: 'J1', 'Supplier Part': '自备', 'Add into BOM': 'no' }, pinInfoMap: {} } }
  netlist.g3 = { props: { Designator: 'R2', 'Supplier Part': ' c77 ', Footprint: 'gone' }, pinInfoMap: {} }
  const { components, footprints: { gone, ...footprints }, erc } = await editor({ pages: { a: [] }, netlist }).run(CIRCUIT_CODE)
  assert.deepEqual(components[0], { key: 'g1', ref: 'R1', lcsc: 'C25804', mpn: 'M', value: '10k', footprint: 'R0603', footprintId: 'id', bom: true, pins: [['1', 'A', 'VCC'], ['2', '', '']] })
  assert.deepEqual(footprints, { id: { silk: [4], pads: [{ num: '1', x: 1, y: 2, angle: 0, shape: { padType: 'RECT' } }], slots: [['CIRCLE', 0, 0, 5]] } })
  assert.equal(components[2].lcsc, 'C77', '小写、带空格的料号')
  assert.deepEqual([components[1].lcsc, components[1].footprint, components[1].bom, erc.length], ['', '', false, 1])
  const pcb = [{ Designator: 'R1', Footprint: { name: 'R0603' }, Pads: [{ padNumber: '1', net: 'VCC' }, { padNumber: '2' }] }]
  assert.deepEqual(await editor({ pages: { a: [] }, imported: false, pcb }).run(IMPORT_CODE), { imported: false, board: [{ ref: 'R1', footprint: 'R0603', pads: [['1', 'VCC'], ['2', '']] }] })
})
