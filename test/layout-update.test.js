import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { EdaError } from '../src/eda.js'
import { openLayout } from '../src/layout-read.js'
import { readContract, runLedger } from '../src/ledger.js'
import { layoutIntake, runWish } from '../src/run.js'
import { uncoveredPower, userSchematic } from '../src/user-schematic.js'

const SOURCE = 'a'.repeat(32)
const PAD = { num: '1', x: 0, y: 0, angle: 0, shape: { padType: 'RECT', width: 20, height: 20 } }
/** 一份原理图：parts 是 {位号: {引脚: 网络}}。 */
const sheet = (parts, { erc = [], pad = PAD, items = {} } = {}) => ({
  placed: Object.keys(parts).map(ref => ({ type: 'part', ref, unit: `${ref}.1`, footprint: 'R0603', pcb: true })),
  components: Object.entries(parts).map(([ref, pins]) => ({ key: ref, ref, lcsc: 'C1', mpn: 'M', value: '', footprint: 'R0603', footprintId: 'f', bom: true, pins: Object.entries(pins).map(([number, net]) => [number, '', net]) })),
  footprints: { f: { silk: [10], pads: [pad] } },
  erc,
  had: items,
})
const BASE = { R1: { 1: 'VCC', 2: 'GND' }, R2: { 1: 'VCC', 2: 'GND' } }

async function setup(t, { items } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-sync-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // 每个副本是复制时原工程的样子；source 是原工程现在的样子。
  const world = { source: sheet(BASE, { items }), copies: {}, cleared: [], released: 0, board: 'Board1' }
  const uuidOf = async place => JSON.parse(await readFile(join(place, 'wish', 'eda.json'), 'utf8')).projectUuid
  const at = async (place) => { const copy = world.copies[await uuidOf(place)]; if (copy === undefined) throw new EdaError('工程打不开'); return copy }
  const editor = {
    async copy({ uuid, name }) { const id = String(Object.keys(world.copies).length + 1).repeat(32); world.copies[id] = structuredClone(world.source); return { uuid: id, name: `${name}-${id[0]}`, source: { uuid, name: '板子', team: 't' } } },
    async boards() { return { boards: [{ name: world.board, schematic: { type: 'Schematic', uuid: 's1', name: 's', pages: 1 }, pcb: { type: 'PCB', uuid: 'p1', name: 'p' } }, { name: 'Other', schematic: { type: 'Schematic', uuid: 's2', name: 's', pages: 1 }, pcb: { type: 'PCB', uuid: 'p2', name: 'p' } }] } },
    async release() { world.released++ },
    async openByUser() { return world.open ?? false },
    async placed(place) { return (await at(place)).placed },
    async netlist(place) { const { components, footprints, erc } = await at(place); return { components, footprints, erc } },
    async board(place) { const { components, had } = await at(place); return { imported: true, had, board: components.map(item => ({ ref: item.ref, footprint: item.footprint, pads: item.pins.map(([number, , net]) => [number, net]) })) } },
    async clear(place, listed) { const copy = await at(place); world.cleared.push((await uuidOf(place))[0]); copy.had = {}; return { cleared: listed } },
  }
  const layout = args => openLayout({ dir, ...args }, { editor })
  await layout({ project: SOURCE, board: 'Board1' })
  assert.equal((await layout({ confirm: '都对' })).state, 'ready')
  const json = async name => JSON.parse(await readFile(join(dir, 'wish', name), 'utf8'))
  // 用户在副本里把原理图改成 next，板上原来有什么不变
  const edit = (next) => { const id = Object.keys(world.copies).at(-1); world.copies[id] = { ...next, had: world.copies[id].had } }
  return { dir, world, layout, json, edit }
}
const CONTRACT = [{ id: 'M1', kind: 'mechanical', role: 'board', source: 'user', text: '板子尺寸', value: '40x30mm' }, { id: 'E1', kind: 'electrical', source: 'user', text: '网络 VCC 的最大电流', value: '500mA' }]
async function start(dir) {
  await runLedger('init', { project_dir: dir, wish: '只画板', items: CONTRACT })
  const pass = async () => ({ status: 'pass', evidence: 'x' })
  await runWish({ project_dir: dir, runners: { erc: pass, netlist: pass, drc: pass, geometry: pass } })
}

const started = async (t, options) => { const all = await setup(t, options); await start(all.dir); return all }
const status = async dir => (await runLedger('status', { project_dir: dir })).summary

test('再读一次：副本没变就什么都不动，也不看原工程', async (t) => {
  const { dir, world, layout } = await started(t)
  world.source = sheet({ R9: { 1: 'A', 2: 'B' } })
  const same = await layout({})
  assert.deepEqual([same.state, same.changes, Object.keys(world.copies).length], ['ready', undefined, 1])
  assert.deepEqual([(await status(dir)).deliverable, (await status(dir)).revision], [true, 1])
})

test('副本里改了一处连接：列出差异、开新版本，从 erc 起重跑；板子不清，用户提供的六项还带着', async (t) => {
  const { dir, world, layout, json, edit } = await started(t, { items: { 走线: 3 } })
  edit(sheet({ ...BASE, R2: { 1: 'VCC', 2: 'SDA' }, R3: { 1: 'SDA', 2: 'GND' } }))
  const updated = await layout({})
  assert.equal(updated.state, 'updated', JSON.stringify(updated))
  assert.match(updated.changes.join('\n'), /多了 R3[\s\S]*网络 GND 变了：多了 R3\.2、少了 R2\.2[\s\S]*网络 SDA 变了/u)
  assert.deepEqual([updated.revision, world.cleared, Object.keys(world.copies).length], [2, ['1'], 1])
  const summary = await status(dir)
  assert.deepEqual([summary.nextGate, summary.providedGates.length, summary.gates.filter(gate => gate.state === 'stale').length], ['erc', 6, 4])
  assert.match((await readContract(dir)).history.at(-1).reason, /副本里的原理图改过：多了 R3/u)
  assert.equal((await userSchematic(dir)).circuit.components.length, 3)
  assert.deepEqual((await json('schematic-changes-r2.json')).changes, updated.changes)
  assert.equal((await layout({})).state, 'ready', '改过的已经读好，不重新问')
})

test('副本里改过：只问新冒出来的问题；多出来的电源网络要补电流', async (t) => {
  const { dir, layout, json, edit } = await started(t)
  edit(sheet({ ...BASE, R3: { 1: 'VBAT', 2: 'VBAT' } }, { erc: [{ type: 'warn', rule: 'X', primitives: [] }] }))
  const asked = await layout({})
  assert.deepEqual([asked.confirm.map(item => item.kind), asked.ask], [['nets', 'erc'], undefined], '板子的要求不再问')
  assert.equal((await status(dir)).deliverable, false, '没点头之前不算可以交付')
  const done = await layout({ confirm: '行' })
  assert.deepEqual([done.state, done.needs_current], ['updated', ['VBAT']])
  const saved = await json('schematic.json')
  assert.deepEqual([saved.accepted.words, saved.confirmed.map(item => item.kind)], ['都对；行', ['nets', 'erc']])
  assert.equal((await layout({})).state, 'ready')
})

test('副本里改坏了就停，说清楚在副本里改；改回原样就当没改过，不开新版本', async (t) => {
  const { dir, world, layout, edit } = await started(t)
  const broken = sheet(BASE)
  broken.placed[0].ref = 'R?'
  edit(broken)
  const before = world.released
  const stop = await layout({})
  assert.equal(stop.state, 'must_fix')
  assert.match(stop.hint, /在副本“.*”（不是原工程）里改好/u)
  assert.equal(world.released, before + 1, '要用户去改的，先把副本让出来')
  assert.equal((await status(dir)).deliverable, false)
  edit(sheet(BASE))
  assert.equal((await layout({})).state, 'ready')
  assert.deepEqual([(await status(dir)).deliverable, (await status(dir)).revision], [true, 1])
})

test('还没开工时在副本里改：照新的读，不开新版本；封装内容改了也看得出', async (t) => {
  const { dir, layout, json, edit } = await setup(t)
  edit(sheet({ ...BASE, R3: { 1: 'VCC', 2: 'GND' } }))
  const ready = await layout({})
  assert.deepEqual([ready.state, (await json('schematic.json')).circuit.components.length], ['ready', 3])
  await start(dir)
  edit(sheet({ ...BASE, R3: { 1: 'VCC', 2: 'GND' } }, { pad: { ...PAD, x: 5 } }))
  const updated = await layout({})
  assert.deepEqual([updated.state, updated.changes], ['updated', ['R1 的封装内容改过', 'R2 的封装内容改过', 'R3 的封装内容改过']])
})

test('开新版本之前断了：照旧图得出的结论也作废，不会当成做完', async (t) => {
  const { dir, layout, edit } = await started(t)
  const contract = join(dir, 'wish', 'contract.json')
  const original = await readFile(contract, 'utf8')
  edit(sheet({ ...BASE, R3: { 1: 'VCC', 2: 'GND' } }))
  assert.equal((await layout({})).state, 'updated')
  await writeFile(contract, original)
  const stopped = await runWish({ project_dir: dir, runners: { erc: async () => ({ blocked: '停' }) } })
  assert.deepEqual([stopped.state, stopped.gate], ['blocked', 'erc'])
})

test('拆约束：用户提供原理图时只问板子，每个电源网络都要写电流；没读好先不拆', async (t) => {
  const { dir } = await setup(t)
  const asked = await runWish({ project_dir: dir, wish: '只画板' })
  assert.equal(asked.state, 'needs_items')
  assert.match(asked.instructions, /只做布局布线[\s\S]*要写的网络：VCC。[\s\S]*role 写 sides/u)
  assert.doesNotMatch(asked.instructions, /供电电压范围/u)
  const missing = await runWish({ project_dir: dir, wish: '只画板', items: CONTRACT.slice(0, 1) })
  assert.match(missing.rejected.reason, /电源网络 VCC 没有写最大电流/u)
  assert.equal((await runWish({ project_dir: dir, wish: '只画板', items: CONTRACT, runners: {} })).gate, 'erc')
  assert.match(layoutIntake([]), /没有认出电源网络/u)

  const other = await setup(t)
  await writeFile(join(other.dir, 'wish', 'schematic.json'), JSON.stringify({ ...(await other.json('schematic.json')), pending: true }))
  assert.equal((await runWish({ project_dir: other.dir, wish: '只画板' })).state, 'blocked')
})

test('电源网络的电流：名字要整个对上，取值里有就不看依据里的数', () => {
  const circuit = { nets: [['VCC', 2], ['VCC_IO', 2], ['$1I5\\VCC', 2], ['VONE', 1], ['SDA', 2, 'signal']].map(([name, count, kind = 'power']) => ({ name, kind, pins: Array(count).fill('x') })) }
  const said = (...texts) => uncoveredPower(circuit, texts.map(text => ({ kind: 'electrical', text, value: '1A' })))
  assert.deepEqual(said(), ['VCC', 'VCC_IO', '$1I5\\VCC'])
  assert.deepEqual(said('网络 VCC_IO 的最大电流'), ['VCC', '$1I5\\VCC'])
  assert.deepEqual(said('网络 $1I5\\VCC 的最大电流', 'VCC的最大电流'), ['VCC_IO'])
  assert.equal(uncoveredPower(circuit, [{ kind: 'electrical', text: '网络 VCC 供电' }]).length, 3, '没写数的不算')
})
