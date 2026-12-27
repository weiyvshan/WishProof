import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { contractInfoOf } from '../dsh-plugin/client/projects.js'
import { createBomRunner, createExportRunner } from '../src/gates/manufacture.js'
import { createUserErcRunner, createUserNetlistRunner } from '../src/gates/user-schematic.js'
import { circuitChanges, toCircuit } from '../src/layout-read.js'
import { GATES, PROVIDED_GATES, readContract, runLedger } from '../src/ledger.js'
import { checkBom } from '../src/manufacture.js'
import { PCB_RULES, checkBoard } from '../src/pcb-check.js'
import { checkDecaps } from '../src/pcb-decap.js'
import { fixedPlaces } from '../src/fixed.js'
import { boardSides } from '../src/sides.js'
import { agentLedger, checkWish, defaultRunners, runWish } from '../src/run.js'
import { createDrcRunner } from '../src/gates/pcb.js'
import { suspendProvided, syncProvided, userSchematic } from '../src/user-schematic.js'

const comp = (ref, pins, more = {}) => ({ key: ref, ref, lcsc: 'C1', mpn: 'M', value: '10k', footprint: 'R0603', bom: true, pins: Object.entries(pins).map(([number, net]) => [number, '', net]), ...more })
// 网络名有小写；R2 没有 C 编号，H1 不进 BOM。
const COMPONENTS = () => [comp('R1', { 1: 'Vcc', 2: 'sda' }), comp('R2', { 1: 'Vcc', 2: 'sda' }, { lcsc: '', mpn: '' }), comp('H1', { 1: 'Vcc' }, { bom: false })]
const WARN = { type: 'warn', rule: 'CHECKFLOATPIN', primitives: [{ designator: 'R1', name: '3' }] }
const CONFIRMED = [{ kind: 'erc', rule: 'CHECKFLOATPIN', level: 'warn', count: 1, refs: ['R1.3'], message: '悬空' }]

async function setup(t, { schematic = {}, record = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-user-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'wish'))
  const put = (name, value) => writeFile(join(dir, 'wish', name), JSON.stringify(value))
  const saved = { source: 'user', project: { uuid: 'copy', name: 'wishproof-x' }, board: 'B1', circuit: toCircuit(COMPONENTS()), confirmed: [], ...schematic }
  await put('eda.json', { projectUuid: 'copy', projectName: 'wishproof-x', schematic: 'user', source: { uuid: 'src', name: '板子' }, board: { name: 'B1', schematic: 's', pcb: 'p' }, ...record })
  await put('schematic.json', saved)
  await runLedger('init', { project_dir: dir, wish: '只画板', items: [{ id: 'MF1', kind: 'manufacturing', source: 'user', text: '层数', value: '2' }] })
  return { dir, put, saved, read: name => readFile(join(dir, 'wish', name), 'utf8') }
}
const placed = COMPONENTS().map(({ ref }) => ({ type: 'part', ref, unit: `${ref}.1`, footprint: 'R0603', pcb: true }))
function layout({ components = COMPONENTS(), erc = [], parts = placed } = {}) {
  const calls = []
  return { calls, async placed() { calls.push('placed'); return parts }, async netlist() { calls.push('netlist'); return { components, erc } } }
}
const pass = async () => ({ status: 'pass', evidence: 'x' })
const boardRunners = { drc: pass, geometry: pass, dfm: pass, bom: pass, export: pass }
const runnersFor = fake => ({ erc: createUserErcRunner({ layout: fake }), netlist: createUserNetlistRunner({ layout: fake }), ...boardRunners })

test('从头跑到尾：六项登记成用户提供，不算通过；ERC 和网表真的查；汇报时单独列出', async (t) => {
  const { dir, read } = await setup(t)
  const done = await runWish({ project_dir: dir, runners: runnersFor(layout()) })
  assert.equal(done.state, 'done')
  assert.deepEqual(done.provided, PROVIDED_GATES)
  assert.match(done.provided_note, /6 项没有检查：系统预算（budget）.*不要说成通过/u)
  assert.deepEqual(done.passed.map(item => item.gate), ['erc', 'netlist', 'drc', 'geometry', 'dfm', 'bom', 'export'])
  const markdown = await read('contract.md')
  assert.match(markdown, /原理图由用户提供，这 6 项没有检查/u)
  assert.match(markdown, /\| budget \| provided（用户提供，没有检查） \|/u)
  const { gates } = await readContract(dir)
  assert.ok(PROVIDED_GATES.every(gate => gates[gate].status === 'provided'))
})

test('用户提供的状态不能手工登记，也不能改成别的；预检和交数据都不收', async (t) => {
  const { dir } = await setup(t)
  await assert.rejects(agentLedger('gate', { project_dir: dir, gate: 'budget', status: 'provided', evidence: 'x' }), { code: 'BAD_ARGS' })
  await assert.rejects(agentLedger('provide', { project_dir: dir, basis: 'x', evidence: 'x' }), { code: 'BAD_ACTION' })
  await syncProvided(dir)
  for (const status of ['fail', 'waived']) await assert.rejects(agentLedger('gate', { project_dir: dir, gate: 'review', status, evidence: 'x', note: '用户说可以' }), { code: 'PROVIDED' })
  const runners = runnersFor(layout())
  assert.equal((await runWish({ project_dir: dir, data: { erc: { components: [] } }, runners })).state, 'blocked')
  assert.equal((await checkWish({ project_dir: dir, data: { erc: {} }, runners: { erc: Object.assign(runners.erc, { check: true }) } })).state, 'blocked')
  await assert.rejects(runWish({ project_dir: dir, data: { budget: {} }, runners }), { code: 'BAD_ARGS' })
})

test('改版时六项一直带着，不用重新登记；受影响的照常重跑', async (t) => {
  const { dir } = await setup(t)
  await runWish({ project_dir: dir, runners: runnersFor(layout()) })
  const { summary } = await runLedger('revise', { project_dir: dir, reason: '板子改大' })
  assert.deepEqual([summary.providedGates, summary.nextGate], [PROVIDED_GATES, 'erc'])
  const board = await runLedger('revise', { project_dir: dir, reason: '再改大', affects: ['drc', 'geometry', 'dfm', 'bom', 'export'] })
  assert.deepEqual(board.summary.providedGates, PROVIDED_GATES)
})

test('重新读过的原理图不一样：照旧图得出的结论作废；一样就不动', async (t) => {
  const { dir, put, saved, read } = await setup(t)
  await runWish({ project_dir: dir, runners: runnersFor(layout()) })
  assert.equal(await syncProvided(dir), false)
  await put('schematic.json', { ...saved, at: '换个时间', confirmed: CONFIRMED })
  assert.equal(await syncProvided(dir), false, '连接没变')
  await put('schematic.json', { ...saved, circuit: toCircuit(COMPONENTS().slice(0, 2)) })
  assert.equal(await syncProvided(dir), true)
  const { summary } = await runLedger('status', { project_dir: dir })
  assert.deepEqual([summary.nextGate, summary.gates.filter(gate => gate.state === 'stale').length, summary.providedGates.length], ['erc', GATES.length - 6, 6])
  assert.match(await read('contract.md'), /原理图重新读过，要重跑/u)
})

test('没读好就不往下走：没选板子、待确认、读的是另一个副本或另一块板', async (t) => {
  const cases = [{ record: { board: undefined } }, { schematic: { pending: true } }, { schematic: { project: { uuid: 'old', name: 'x' } } }, { schematic: { board: 'B2' } }, { schematic: { source: undefined } }]
  for (const change of cases) {
    const { dir } = await setup(t, change)
    assert.equal((await userSchematic(dir)).ready, false)
    const result = await runWish({ project_dir: dir, runners: runnersFor(layout()) })
    assert.deepEqual([result.state, /wishproof layout/u.test(result.reason)], ['blocked', true])
    assert.deepEqual((await readContract(dir)).gates, {}, '没读好时不登记')
  }
})

test('走完之后又要重新读原理图：不再算可以交付，契约、工程页、预检都一致；读好就恢复', async (t) => {
  const { dir, put, saved, read } = await setup(t)
  await runWish({ project_dir: dir, runners: runnersFor(layout()) })
  await put('schematic.json', { ...saved, pending: true })
  await suspendProvided(dir)
  assert.equal((await runLedger('status', { project_dir: dir })).summary.deliverable, false)
  assert.match(await read('contract.md'), /尚不能交付[\s\S]*还没读好/u)
  assert.equal(contractInfoOf(await read('contract.json')).complete, false)
  assert.equal((await checkWish({ project_dir: dir, data: { drc: {} }, runners: {} })).state, 'blocked')
  await put('schematic.json', saved)
  assert.equal((await runWish({ project_dir: dir, runners: {} })).state, 'done', '连接没变，结论都还在')
  await assert.rejects(agentLedger('suspend', { project_dir: dir }), { code: 'BAD_ACTION' })
})

test('画板前逐脚核对：副本在网表通过之后被改过，drc 停住', async (t) => {
  const { dir } = await setup(t)
  const pads = net => ({ R1: { ref: 'R1', lcsc: 'C1', footprint: 'R0603', bbox: [-40, -20, 40, 20], pads: [['1', 'Vcc'], ['2', net]].map(([number, name], i) => ({ number, net: name, layer: 1, x: i * 60 - 30, y: 0, rot: 0, shape: 'RECT', w: 30, h: 30, hole: false })), slots: [] } })
  const drc = (net) => { const parts = pads(net); for (const ref of ['R2', 'H1']) parts[ref] = { ...pads('sda').R1, ref }; parts.H1.pads = parts.H1.pads.slice(0, 1); return createDrcRunner({ editor: { outline: async () => undefined, footprints: async () => parts } })({ projectDir: dir, contract: { revision: 1, items: { M1: { id: 'M1', kind: 'mechanical', role: 'board', source: 'user', text: '板子尺寸', value: '40x30mm' } } } }) }
  assert.equal((await drc('sda')).needs?.stage, 'profile')
  assert.match((await drc('Vcc')).blocked, /副本里的原理图和读的时候不一样.*R1\.2/u)
})

test('自己画原理图的工程照旧：不登记用户提供，erc 走原来那套', async (t) => {
  const { dir } = await setup(t, { record: { schematic: undefined } })
  assert.equal(await userSchematic(dir), undefined)
  assert.equal(await syncProvided(dir), false)
  assert.match((await defaultRunners().erc({ projectDir: dir, contract: await readContract(dir) })).blocked, /selection\.json/u)
  assert.equal(defaultRunners().erc.check, true)
})

test('ERC：没同意过的问题不过；同意过的写明原话；多了引脚、变成错误都要重新问', async (t) => {
  const { dir, read } = await setup(t, { schematic: { confirmed: CONFIRMED, accepted: { words: '悬空没关系' } } })
  const erc = fake => createUserErcRunner({ layout: fake })({ projectDir: dir, contract: { revision: 1 } })
  const good = await erc(layout({ erc: [WARN] }))
  assert.equal(good.status, 'pass')
  assert.match(good.note, /悬空没关系.*没有检查/u)
  assert.equal((await erc(layout())).status, 'pass', '问题少了也行')
  const worse = [[{ ...WARN, primitives: [{ designator: 'R1', name: '4' }] }], [{ ...WARN, type: 'error' }], [WARN, WARN], [{ type: 'warn', rule: 'OTHER', primitives: [] }]]
  for (const found of worse) assert.match((await erc(layout({ erc: found }))).note, /没有同意过/u)
  const renamed = layout({ parts: [...placed, { type: 'part', ref: 'R?', unit: 'x.1', footprint: 'x', pcb: true }] })
  const bad = await erc(renamed)
  assert.deepEqual([bad.status, renamed.calls], ['fail', ['placed']], '位号有问题就不读网表')
  assert.equal(JSON.parse(await read('erc-r1.json')).source, 'user')
})

test('网表：网络名有小写不误报；差一个引脚、改了封装都不过；自动命名的网络改名不算', async (t) => {
  const { dir } = await setup(t)
  const netlist = components => createUserNetlistRunner({ layout: layout({ components }) })({ projectDir: dir, contract: { revision: 1 } })
  assert.equal((await netlist(COMPONENTS())).status, 'pass')
  const moved = COMPONENTS(); moved[2].pins[0][2] = 'sda'
  assert.equal((await netlist(moved)).status, 'fail')
  const recased = COMPONENTS(); for (const item of recased) for (const pin of item.pins) if (pin[2] === 'sda') pin[2] = 'SDA'
  assert.match((await netlist(recased)).note, /sda（现在叫 SDA）/u)
  const swapped = COMPONENTS(); swapped[0].footprint = 'R0402'
  assert.match((await netlist(swapped)).note, /R1 的封装变了/u)
  const auto = name => toCircuit([comp('R1', { 1: name }), comp('R2', { 1: name })])
  assert.deepEqual(circuitChanges(auto('$1N5'), auto('$1N9')), [])
})

const HEAD = 'No.\tQuantity\tComment\tDesignator\tFootprint\tValue\tManufacturer Part\tManufacturer\tSupplier Part\tSupplier'
const bomFile = rows => Buffer.from([HEAD, ...rows.map(([refs, mpn, part], i) => `${i + 1}\t${refs.split(',').length}\t\t${refs}\t\t\t${mpn}\t\t${part}\tLCSC`)].join('\n')).toString('base64')
const manufacture = files => ({ async manufacture(_dir, want) { return Object.fromEntries(want.map(name => [name, { name, base64: files[name] }])) } })

test('BOM：按用户的 C 编号核对，没有编号的不算错、单独列出；编号变了、设成不进 BOM 的冒出来都报', async (t) => {
  const { dir, put, saved, read } = await setup(t)
  const bom = rows => createBomRunner({ editor: manufacture({ bom: bomFile(rows) }) })({ projectDir: dir, contract: { revision: 1 } })
  const good = await bom([['R1', 'M', 'C1'], ['R2', '', '']])
  assert.equal(good.status, 'pass', good.note)
  assert.match(good.note, /R2 没有立创 C 编号，自备或不贴；H1 在原理图里设成不进 BOM，不贴/u)
  assert.doesNotMatch(good.note, /选型表/u)
  assert.deepEqual(JSON.parse(await read('bom-r1.json')).aside.map(item => item.ref), ['H1', 'R2'])
  await put('schematic.json', { ...saved, confirmed: [{ kind: 'not_on_board', refs: ['U9'] }] })
  assert.match((await bom([['R1', 'M', 'C1'], ['R2', '', '']])).note, /U9 不在板上，BOM 和贴片坐标里都没有/u)
  assert.equal((await bom([['R1', 'M', 'C1'], ['R2', '', 'DK-296-1']])).status, 'pass', '别家的料号当作没有 C 编号')
  const wrong = { 'R1 在 BOM 里是 C9': [['R1', 'M', 'C9'], ['R2', '', '']], 'R1 在 BOM 里是 无 C 编号': [['R1', 'M', ''], ['R2', '', '']], 'R2 在 BOM 里是 C1，原理图里是 无 C 编号': [['R1', 'M', 'C1'], ['R2', '', 'C1']], '型号是 X': [['R1', 'X', 'C1'], ['R2', '', '']], '的 R2 不在 BOM': [['R1', 'M', 'C1']], 'H1 不在原理图': [['R1', 'M', 'C1'], ['R2', '', ''], ['H1', 'M', 'C1']] }
  for (const [text, rows] of Object.entries(wrong)) { const result = await bom(rows); assert.equal(result.status, 'fail', text); assert.ok(result.note.includes(text), `${text} ← ${result.note}`) }
  assert.deepEqual(checkBom([], [], undefined).problems, [], '整块板都不进 BOM')
})

test('导出：坐标文件里要有不进 BOM 的器件；自备的清单另存一份', async (t) => {
  const { dir, put, read } = await setup(t)
  await put('geometry-r1.json', { board: { width: 787.4, height: 393.7 } })
  const position = refs => Buffer.from(['Designator\tMid X\tMid Y\tLayer\tRotation', ...refs.map((ref, i) => `${ref}\t${i + 1}mm\t1mm\tT\t0`)].join('\n')).toString('base64')
  const run = refs => createExportRunner({ editor: manufacture({ gerber: Buffer.from('x').toString('base64'), bom: bomFile([['R1', 'M', 'C1'], ['R2', '', '']]), pickAndPlace: position(refs) }) })({ projectDir: dir, contract: { revision: 1, items: {} } })
  await run(['R1', 'R2', 'H1'])
  const problems = async () => JSON.parse(await read('export-r1.json')).problems.filter(text => !/Gerber/u.test(text))
  assert.deepEqual(await problems(), [])
  const table = await read('out-r1/self-supplied.csv')
  assert.match(table, /"R2","10k","","R0603","没有立创 C 编号，自备或不贴"/u)
  assert.match(table, /"H1".*不进 BOM/u)
  await run(['R1', 'R2'])
  assert.deepEqual(await problems(), ['H1 不在贴片坐标里'])
})

test('工程页：用户提供的不挡进度，也不当成通过；打包产物同步改过', async (t) => {
  const { dir, read } = await setup(t)
  await syncProvided(dir)
  assert.deepEqual([contractInfoOf(await read('contract.json')).passed, contractInfoOf(await read('contract.json')).complete], [null, false])
  await runWish({ project_dir: dir, runners: runnersFor(layout()) })
  const info = contractInfoOf(await read('contract.json'))
  assert.deepEqual([info.passed, info.complete, info.provided], ['export', true, 6])
  const redo = JSON.parse(await read('contract.json')); redo.gates.netlist.redo = { gate: 'erc' }
  assert.equal(contractInfoOf(JSON.stringify(redo)).passed, 'erc', '作废的不算过')
  assert.equal((await readFile(new URL('../dsh-plugin/client.js', import.meta.url), 'utf8')).split('"provided"').length, 3)
})

test('用户图里的位号写法：契约里点名的整段认，去耦检查也认得', () => {
  const items = Object.fromEntries([['M1', 'J1001 背面可以放元件'], ['M2', 'CN_J1 背面可以放元件'], ['M3', 'U1001 的输入电容可以放另一面'], ['M4', 'LS_1 放底面']].map(([id, text]) => [id, { id, kind: 'mechanical', role: 'other', source: 'user', text }]))
  const sides = boardSides({ items }, { width: 2000, height: 2000 })
  assert.deepEqual([sides.backs, sides.waived], [{ J1001: 'M1', CN_J1: 'M2' }, { U1001: 'M3' }])
  assert.deepEqual(fixedPlaces({ items: { S: { id: 'S', kind: 'mechanical', role: 'board', source: 'user', text: '板子尺寸', value: '50x50mm' }, M4: items.M4 } }).ports.map(port => port.layer), [2])

  // 型号写在位号前面时认位号；指定放哪面的不是放宽；电池、外壳的型号不是板上的器件。
  const one = (text) => { const item = { id: 'M9', kind: 'mechanical', role: 'other', source: 'user', text }; const s = boardSides({ items: { M9: item } }, { width: 2000, height: 2000 }); return [Object.keys(s.waived)[0], Object.keys(s.backs)[0], fixedPlaces({ items: { S: { id: 'S', kind: 'mechanical', role: 'board', source: 'user', text: '板子尺寸', value: '50x50mm' }, M9: item } }).ports[0]?.layer] }
  const texts = { 'SY8088（U2）的输入电容可以放另一面': ['U2', undefined, undefined], 'KF2510（J1）背面可以放元件': [undefined, 'J1', undefined], 'CN1001 背面可以放元件': [undefined, 'CN1001', undefined], 'AMS1117 的输入电容放底面': [undefined, undefined, 2], 'VCC_3V3 的滤波电容放底面': [undefined, undefined, 2], 'LP503450 锂电池贴在背面': [undefined, undefined, undefined], 'CR2032 电池装在背面': [undefined, undefined, undefined], 'J1001 放底面': [undefined, undefined, 2] }
  for (const [text, expected] of Object.entries(texts)) assert.deepEqual(one(text), expected, text)

  const pad = (id, net, x, layer = 1) => ({ id, ref: id.split('.')[0], net, x, y: 0, layer, w: 20, h: 20 })
  const nets = { VCC: { kind: 'power' }, GND: { kind: 'ground' } }
  const far = (chip, cap) => checkDecaps({ board: { pads: [pad(`${chip}.1`, 'VCC', 0), pad(`${chip}.2`, 'GND', 50), pad(`${cap}.1`, 'VCC', 900), pad(`${cap}.2`, 'GND', 950)], vias: [], pours: [] }, nets, rules: PCB_RULES, padToPoint: () => 0, joined: () => false }).map(issue => issue.kind)
  for (const [chip, cap] of [['U1', 'C1'], ['IC1', 'C1'], ['u1', 'c1'], ['U_1', 'C_1']]) assert.deepEqual(far(chip, cap), ['decap_far'], `${chip} ${cap}`)
  assert.deepEqual(far('U1', 'CN1'), [], '插座不是电容')
})

test('线宽：名字看不出是电源的网络，写明了电流就照电流核对；没写的、地不管', () => {
  const board = currents => ({ width: 1000, height: 1000, comps: [], pads: [], vias: [], pours: [], keepouts: [], labels: [], currents, tracks: [{ id: 't1', net: '5V_USB', layer: 1, x1: 100, y1: 100, x2: 300, y2: 100, width: 8 }, { id: 't2', net: 'GND', layer: 1, x1: 100, y1: 500, x2: 300, y2: 500, width: 8 }] })
  const wide = currents => checkBoard(board(currents), { nets: { '5V_USB': { kind: 'signal', pads: [] }, GND: { kind: 'ground', pads: [] } } }).filter(issue => issue.kind === 'power_width').map(issue => issue.message)
  assert.match(wide({ '5V_USB': 3, GND: 3 }).join(), /^t1（5V_USB，3 A）线宽 8 mil，这个电流至少要 \d+ mil/u)
  assert.equal(wide({ '5V_USB': 3, GND: 3 }).length, 1)
  assert.deepEqual(wide({}), [])
})
