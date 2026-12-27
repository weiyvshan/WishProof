import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { EdaError } from '../src/eda.js'
import { openLayout } from '../src/layout-sync.js'
import { readContract, runLedger } from '../src/ledger.js'
import { layoutIntake, runWish } from '../src/run.js'
import { askBeforeExport } from '../src/gates/user-schematic.js'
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
  const world = { source: sheet(BASE, { items }), copies: {}, cleared: [], board: 'Board1' }
  const uuidOf = async place => JSON.parse(await readFile(join(place, 'wish', 'eda.json'), 'utf8')).projectUuid
  const at = async (place) => { const copy = world.copies[await uuidOf(place)]; if (copy === undefined) throw new EdaError('工程打不开'); return copy }
  const editor = {
    async copy({ uuid, name }) { const id = String(Object.keys(world.copies).length + 1).repeat(32); world.copies[id] = structuredClone(world.source); return { uuid: id, name: `${name}-${id[0]}`, source: { uuid, name: '板子', team: 't' } } },
    async boards() { return { boards: [{ name: world.board, schematic: { type: 'Schematic', uuid: 's1', name: 's', pages: 1 }, pcb: { type: 'PCB', uuid: 'p1', name: 'p' } }, { name: 'Other', schematic: { type: 'Schematic', uuid: 's2', name: 's', pages: 1 }, pcb: { type: 'PCB', uuid: 'p2', name: 'p' } }] } },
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
  return { dir, world, layout, json, staged: () => access(join(dir, 'wish', 'sync')).then(() => true, () => false) }
}
const CONTRACT = [{ id: 'M1', kind: 'mechanical', role: 'board', source: 'user', text: '板子尺寸', value: '40x30mm' }, { id: 'E1', kind: 'electrical', source: 'user', text: '网络 VCC 的最大电流', value: '500mA' }]
async function start(dir) {
  await runLedger('init', { project_dir: dir, wish: '只画板', items: CONTRACT })
  const pass = async () => ({ status: 'pass', evidence: 'x' })
  await runWish({ project_dir: dir, runners: { erc: pass, netlist: pass, drc: pass, geometry: pass, dfm: pass, bom: pass, export: pass } })
}

test('同步：原理图没变就只更新记录，旧副本、契约都不动', async (t) => {
  const { dir, layout, json, staged } = await setup(t)
  await start(dir)
  const same = await layout({ sync: true })
  assert.equal(same.state, 'unchanged')
  assert.match(same.unused.join(), /-2$/u)
  const record = await json('eda.json')
  assert.deepEqual([record.projectUuid, typeof record.source.checkedAt, await staged()], ['1'.repeat(32), 'string', false])
  assert.equal((await runLedger('status', { project_dir: dir })).summary.deliverable, true)
})

test('同步：改了一处连接，列出差异，换副本、开新版本，从 erc 起重跑；用户提供的六项还带着', async (t) => {
  const { dir, world, layout, json, staged } = await setup(t, { items: { 走线: 3 } })
  await start(dir)
  world.source = sheet({ ...BASE, R2: { 1: 'VCC', 2: 'SDA' }, R3: { 1: 'SDA', 2: 'GND' } }, { items: { 走线: 3 } })
  const synced = await layout({ sync: true })
  assert.equal(synced.state, 'synced', JSON.stringify(synced))
  assert.match(synced.changes.join('\n'), /多了 R3[\s\S]*网络 GND 变了：多了 R3\.2、少了 R2\.2[\s\S]*网络 SDA 变了/u)
  assert.deepEqual([synced.revision, synced.replaced, world.cleared, await staged()], [2, (await json('eda.json')).replaced[0], ['1', '2'], false])
  const { summary } = await runLedger('status', { project_dir: dir })
  assert.deepEqual([summary.nextGate, summary.providedGates.length, summary.revision], ['erc', 6, 2])
  assert.ok(summary.gates.filter(gate => gate.state === 'stale').length === 7)
  assert.match((await readContract(dir)).history.at(-1).reason, /重新同步：多了 R3/u)
  assert.equal((await userSchematic(dir)).circuit.components.length, 3)
  assert.deepEqual((await json('sync-r2.json')).changes, synced.changes)
  // 换上以后单独再读，不重新问。
  assert.equal((await layout({})).state, 'ready')
})

test('同步：只问新冒出来的问题；没点头之前旧的一样不动，点头后接着用同一个新副本', async (t) => {
  const { dir, world, layout, json, staged } = await setup(t)
  await start(dir)
  world.source = sheet({ ...BASE, R3: { 1: 'VBAT', 2: 'VBAT' } }, { erc: [{ type: 'warn', rule: 'X', primitives: [] }] })
  const asked = await layout({ sync: true })
  assert.deepEqual([asked.state, asked.confirm.map(item => item.kind), asked.ask], ['needs_confirm', ['nets', 'erc'], undefined])
  assert.match(asked.hint, /--sync/u)
  assert.deepEqual([(await json('eda.json')).projectUuid[0], (await readContract(dir)).revision, await staged()], ['1', 1, true])
  assert.equal((await runLedger('status', { project_dir: dir })).summary.deliverable, true)
  const done = await layout({ sync: true, confirm: '行' })
  assert.deepEqual([done.state, done.copy.uuid[0], Object.keys(world.copies).length], ['synced', '2', 2])
  assert.deepEqual(done.needs_current, ['VBAT'])
  const saved = await json('schematic.json')
  assert.deepEqual([saved.accepted.words, saved.confirmed.map(item => item.kind)], ['都对；行', ['nets', 'erc']])
  assert.equal((await layout({})).state, 'ready')
})

test('同步：等点头时用户又改了原工程，不带回答再跑就重新复制', async (t) => {
  const { world, layout } = await setup(t)
  world.source = sheet({ ...BASE, R3: { 1: 'VBAT', 2: 'GND' } })
  assert.equal((await layout({ sync: true })).state, 'needs_confirm')
  world.source = sheet(BASE)
  assert.equal((await layout({ sync: true })).state, 'unchanged')
  assert.equal(Object.keys(world.copies).length, 3)
})

test('同步：中间白建的副本要告诉用户；原工程正开着时提醒可能没保存', async (t) => {
  const { world, layout } = await setup(t)
  world.open = true
  world.source = sheet({ ...BASE, R3: { 1: 'VBAT', 2: 'GND' } })
  await layout({ sync: true })
  await layout({ sync: true })
  const done = await layout({ sync: true, confirm: '行' })
  assert.deepEqual([done.state, done.unused.map(name => name.at(-1))], ['synced', ['2']])
  assert.match(done.warning, /没保存的改动/u)
  const same = await layout({ sync: true })
  assert.deepEqual([same.state, /没保存的改动/u.test(same.warning)], ['unchanged', true])
})

test('同步：换副本换到一半断了，契约不算可以交付，run 停住；再运行接着做完，只开一个新版本', async (t) => {
  // before：断在开新版本之前；after：新版本开了，临时目录还没删。
  for (const cut of ['before', 'after']) {
    const { dir, world, layout, json, staged } = await setup(t)
    await start(dir)
    world.source = sheet({ ...BASE, R3: { 1: 'VCC', 2: 'GND' } })
    const contract = join(dir, 'wish', 'contract.json')
    const original = await readFile(contract, 'utf8')
    assert.equal((await layout({ sync: true })).state, 'synced')
    // 把换的过程中才有的文件放回去，就是断在半路的样子。
    const stage = join(dir, 'wish', 'sync', 'wish')
    await mkdir(stage, { recursive: true })
    for (const name of ['eda.json', 'schematic.json', 'layout-read.json']) await writeFile(join(stage, name), await readFile(join(dir, 'wish', name), 'utf8'))
    const record = await json('sync-r2.json')
    await writeFile(join(stage, 'swap.json'), JSON.stringify({ ...record, before: 1, replaced: ['x'], unused: [], board: {}, summary: {} }))
    if (cut === 'before') await writeFile(contract, original)
    const stopped = await runWish({ project_dir: dir, runners: {} })
    assert.deepEqual([stopped.state, /换到一半/u.test(stopped.reason)], ['blocked', true])
    const done = await layout(cut === 'before' ? { sync: true } : {})
    assert.deepEqual([done.state, done.revision, done.changes, await staged()], ['synced', 2, record.changes, false])
    assert.equal((await runLedger('status', { project_dir: dir })).summary.nextGate, 'erc')
  }
})

test('同步：不能借 --board 换到另一块板；改好必须停的问题以后，带着 confirm 也会重新复制', async (t) => {
  const { world, layout } = await setup(t)
  world.source = sheet({ ...BASE, R3: { 1: 'VCC', 2: 'GND' } })
  await assert.rejects(layout({ sync: true, board: 'Other' }), { code: 'EXISTS', message: /不能换成“Other”/u })
  world.source.placed[0].ref = 'R?'
  assert.equal((await layout({ sync: true })).state, 'must_fix')
  world.source = sheet({ ...BASE, R3: { 1: 'VCC', 2: 'GND' } })
  assert.equal((await layout({ sync: true, confirm: '改好了' })).state, 'synced')
})

test('同步：旧副本被人改过要说；连接没变也换掉它。旧副本读不到时也说', async (t) => {
  const { world, layout } = await setup(t)
  world.copies['1'.repeat(32)] = sheet({ ...BASE, R1: { 1: 'VCC', 2: 'VCC' } })
  const asked = await layout({ sync: true })
  assert.deepEqual(asked.confirm.map(item => item.kind), ['old_copy_edited'])
  assert.match(asked.confirm[0].message, /网络 GND 变了：少了 R1\.2/u)
  const done = await layout({ sync: true, confirm: '不要了' })
  assert.deepEqual([done.state, done.changes, done.revision], ['synced', [], undefined])
  assert.equal((await layout({})).state, 'ready', '旧副本的事以后不再提')
  delete world.copies['2'.repeat(32)]
  assert.deepEqual((await layout({ sync: true })).confirm.map(item => item.kind), ['old_copy_unread'])
})

test('同步：封装名没变、焊盘改了也看得出；板子改了名照样认得', async (t) => {
  const { world, layout } = await setup(t)
  world.source = sheet(BASE, { pad: { ...PAD, x: 5 } })
  world.board = '改名了'
  const synced = await layout({ sync: true })
  assert.deepEqual([synced.state, synced.changes, synced.board.name], ['synced', ['R1 的封装内容改过', 'R2 的封装内容改过'], '改名了'])
})

test('同步：原工程有必须改的问题就停，旧的不动；没绑定、没读好过、参数混用都说清楚', async (t) => {
  const { dir, world, layout, json } = await setup(t)
  world.source = sheet(BASE); world.source.placed[0].ref = 'R?'
  const stop = await layout({ sync: true })
  assert.deepEqual([stop.state, stop.file], ['must_fix', 'wish/sync/wish/layout-read.json'])
  assert.match(stop.hint, /--sync/u)
  assert.equal((await json('schematic.json')).pending, undefined)
  await assert.rejects(layout({ sync: true, fresh: true }), { code: 'BAD_ARGS' })
  await assert.rejects(openLayout({ dir: join(dir, 'none'), sync: true }, { editor: {} }), { code: 'BAD_ARGS', message: /没有绑定/u })
  await rm(join(dir, 'wish', 'schematic.json'))
  await assert.rejects(layout({ sync: true }), { code: 'BAD_ARGS', message: /还没有读好过/u })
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

test('导出前问一句：没问过不导出；同一块板只问一次，重画过、换过副本重新问', async (t) => {
  const { dir } = await setup(t)
  const calls = []
  const dfm = askBeforeExport(async (args) => { calls.push(args.data); return { status: 'pass', evidence: 'x' } })
  const at = (time, revision = 1) => ({ projectDir: dir, contract: { revision, gates: { drc: { at: time } } } })
  const asked = await dfm(at('1'))
  assert.match(asked.needs.instructions, /“板子”的原理图在 .* 复制之后改过没有/u)
  assert.match((await dfm({ ...at('1'), data: { schematic_unchanged: ' ' } })).needs.rejected[0], /原话/u)
  assert.match((await dfm({ ...at('1'), data: { ok: true, schematic_unchanged: 'x' } })).needs.rejected[0], /不认识/u)
  assert.equal(calls.length, 0)
  assert.equal((await dfm({ ...at('1'), data: { schematic_unchanged: '没改过' } })).status, 'pass')
  assert.equal((await dfm(at('1'))).status, 'pass')
  assert.deepEqual(calls, [undefined, undefined])
  assert.ok((await dfm(at('2'))).needs)
  assert.ok((await dfm(at('1', 2))).needs)
})
