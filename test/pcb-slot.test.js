import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DRAW_CODE, FOOTPRINTS_CODE, LIBRARY_CODE, MANUFACTURE_CODE, OUTLINE_CODE, READ_CODE, slotsOf, toBoard, toParts } from '../src/eda-pcb.js'
import { boardNets, createDrcRunner, steady } from '../src/gates/pcb.js'
import { checkBoard, placeSlots, resolvePlan } from '../src/pcb-check.js'

const AsyncFunction = (async () => {}).constructor
const chip = (ref, nets) => ({ ref, lcsc: 'C1', footprint: '0603', bbox: [-58, -29, 58, 29], slots: [], pads: [-30, 30].map((x, i) => ({ number: String(i + 1), net: nets[i], layer: 1, x, y: 0, rot: 0, shape: 'RECT', w: 32, h: 34, hole: false })) })
// J1 在 (300, 250)，右侧 100 mil 处有一个半径 12.8 的定位孔。
const socket = slots => ({ ref: 'J1', lcsc: 'C3020560', footprint: 'TYPE-C', bbox: [-60, -60, 130, 60], slots, pads: [{ number: '1', net: 'A', layer: 1, x: -40, y: 0, rot: 0, shape: 'RECT', w: 20, h: 20, hole: false }, { number: '2', net: 'GND', layer: 1, x: 40, y: 0, rot: 0, shape: 'RECT', w: 20, h: 20, hole: false }] })
const HOLE = { x: 100, y: 0, r: 12.8 }
const PARTS = { J1: socket([HOLE]), R1: chip('R1', ['A', 'GND']) }
const CIRCUIT = { nets: [{ name: 'A', pins: ['J1.1', 'R1.1'] }, { name: 'GND', pins: ['J1.2', 'R1.2'] }] }
const NETS = boardNets(PARTS, CIRCUIT)
const place = (extra = {}, parts = PARTS, at = {}) => {
  const { board, problems } = resolvePlan({ board: { width: 600, height: 500 }, components: [{ ref: 'J1', x: 300, y: 250, ...at }, { ref: 'R1', x: 150, y: 100 }], ...extra }, parts, NETS)
  assert.deepEqual(problems, [])
  return board
}
const slotIssues = board => checkBoard(board, { nets: NETS }).filter(issue => issue.kind.startsWith('slot'))
const line = (x, layer = 1, net = 'GND') => ({ tracks: [{ net, layer, width: 10, points: [[x, 150], [x, 350]] }] })

test('库里的封装没有槽孔、但和板上的对不上：板上用的是别的封装，要说读不到', () => {
  const library = { pads: [['1', 0, 0]], slots: [] }
  assert.match(slotsOf(library, [{ number: '1', x: 50, y: 0 }]).error, /对不上/u)
  assert.deepEqual(slotsOf(library, [{ number: '1', x: 0, y: 0 }]), { slots: [] })
})

test('槽孔：走线离它不到 12 mil 就报，两层、哪个网络都一样；够远不报', () => {
  // 孔心在 (400, 250)：线中心离孔心 12.8 + 5 + 12 = 29.8 才够。
  assert.deepEqual(slotIssues(place(line(430))), [])
  const [near] = slotIssues(place(line(425)))
  assert.match(near.message, /tracks\[0\] 第 1 段（GND）离 J1 的槽孔 1（圆心 \(400, 250\)、半径 12\.8）只有 7\.2 mil，要 12 mil/)
  assert.match(slotIssues(place(line(400, 2, 'A')))[0].message, /（A）压到了 J1 的槽孔 1/)
})

test('槽孔：跟着器件转；过孔和别的器件的焊盘也查，自己的焊盘不在这里查', () => {
  assert.deepEqual(place({}, PARTS, { rotation: 90 }).slots.map(({ x, y, r }) => [x, y, r]), [[300, 350, 12.8]])
  assert.match(slotIssues(place({ vias: [{ net: 'GND', x: 400, y: 280 }] }))[0].message, /vias\[0\]（GND）离 J1 的槽孔 1.*只有 5\.2 mil/)
  const beside = { ...PARTS, J1: socket([{ x: -150 + 50, y: -150, r: 12 }]) } // 落在 (200, 100)，R1.2 的右边沿是 196
  const [pad] = slotIssues(place({}, beside))
  assert.equal(pad.kind, 'slot_pad')
  assert.match(pad.message, /焊盘 R1\.2 压到了 J1 的槽孔 1/)
  assert.deepEqual(slotIssues(place({}, { ...PARTS, J1: socket([{ x: 55, y: 0, r: 4 }]) })), [])
  const square = { points: [[90, -10], [110, -10], [110, 10], [90, 10]] }
  assert.match(slotIssues(place(line(420), { ...PARTS, J1: socket([square]) }))[0].message, /x 390～410、y 240～260）只有 5 mil/)
  assert.deepEqual(placeSlots({ ref: 'X' }, { x: 0, y: 0 }), [])
})

test('槽孔：编辑器脚本语法都对；读库的脚本取出焊盘位置和槽孔，读不到时记原因', async () => {
  for (const code of [DRAW_CODE, FOOTPRINTS_CODE, READ_CODE, OUTLINE_CODE, MANUFACTURE_CODE]) assert.doesNotThrow(() => new AsyncFunction('eda', 'ARGS', '__aborted', '__eda', code))
  const source = [
    '{"type":"PAD","id":"e1"}||{"num":"1","centerX":-40,"centerY":0}|',
    '{"type":"FILL","id":"e2"}||{"layerId":12,"path":[["CIRCLE",100,0,12.8]]}|  ',
    '{"type":"FILL","id":"e3"}||{"layerId":50,"path":[["CIRCLE",1,1,1]]}|',
    '坏的一行||{',
  ].join('\n')
  const reads = []
  const eda = {
    lib_Footprint: { async getDocumentSource(uuid, library) { reads.push(uuid); return uuid === 'ok' && library === 'project' ? source : undefined } },
  }
  const attach = new AsyncFunction('eda', 'components', '__aborted', `${LIBRARY_CODE}\nreturn attachLibrary(components);`)
  const from = uuid => ({ uuid, libraryUuid: 'project' })
  const [good, bare, bad, absent] = await attach(eda, [{ lcsc: 'C3020560', source: from('ok') }, { lcsc: '', source: from('ok') }, { lcsc: 'C2', source: from('bad') }, { lcsc: 'C4' }], false)
  assert.deepEqual(good.library, { pads: [['1', -40, 0]], slots: [[['CIRCLE', 100, 0, 12.8]]] })
  assert.deepEqual([bare.library, reads], [good.library, ['ok', 'bad']], '没有 C 编号的照样读得到，同一个封装只读一次')
  assert.match(bad.library.error, /读不到封装源码/)
  assert.match(absent.library.error, /没有带封装的编号/)
})

test('槽孔：库里的焊盘和板上对不上、形状读不懂时不敢用；读回的板按器件位置换算', () => {
  const pads = [{ number: '1', x: -40, y: 0 }]
  const library = { pads: [['1', -40.02, 0.01]], slots: [['CIRCLE', 100, 0, 12.8]] }
  assert.deepEqual(slotsOf(library, pads), { slots: [HOLE] })
  assert.match(slotsOf({ ...library, pads: [['1', -45, 0]] }, pads).error, /对不上/)
  assert.match(slotsOf({ ...library, slots: [['ARC?', 1]] }, pads).error, /读不懂/)
  assert.deepEqual(slotsOf({ pads: [], slots: [] }, pads), { slots: [] }, '没有槽孔的不用核对位置')

  const raw = { ref: 'J1', lcsc: 'C3020560', footprint: 'X', x: 310, y: 260, rotation: 90, bbox: { minX: 250, minY: 200, maxX: 370, maxY: 390 }, pads: [{ number: '1', net: 'A', layer: 1, x: 310, y: 220, rotation: 90, pad: ['RECT', 20, 20] }], library }
  assert.deepEqual(toParts([raw]).J1.slots, [HOLE])
  const copper = { lines: [], arcs: 0, vias: [], pours: [], polylines: [{ layer: 11, width: 10, bbox: { minX: 5, minY: 5, maxX: 615, maxY: 515 } }] }
  const board = toBoard({ components: [raw, { ...raw, ref: 'J2', library: { error: '断了' } }], copper })
  assert.deepEqual(board.slots.map(({ id, x, y }) => [id, x, y]), [['J1 的槽孔 1', 300, 350]])
  assert.deepEqual(board.slotsUnknown, ['J2'])
})

test('槽孔：drc 下发位置、退回太近的走线；旧的封装缓存没有槽孔时重新读', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-slot-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'wish'))
  await writeFile(join(dir, 'wish', 'schematic.json'), JSON.stringify({ circuit: CIRCUIT }))
  let reads = 0
  let parts = PARTS
  const run = createDrcRunner({ editor: { async outline() {}, async state() { return { components: [], copper: { lines: [], vias: [], polylines: [], pours: [] } } }, async footprints() { reads += 1; return JSON.parse(JSON.stringify(parts)) } } })
  const contract = { revision: 1, items: {} }
  const call = (data, check = false) => run({ projectDir: dir, contract, data, check })
  await call({ profile: { features: [] } })
  const placed = await call({ board: { width: 600, height: 500 }, components: [{ ref: 'J1', x: 300, y: 250 }, { ref: 'R1', x: 150, y: 100 }] })
  assert.equal(placed.needs.stage, 'routing')
  assert.deepEqual(placed.needs.slots, [{ id: 'J1 的槽孔 1', at: '圆心 (400, 250)、半径 12.8' }])
  assert.match(placed.needs.instructions, /离槽孔（slots）至少 12 mil/)
  const routes = x => ({ tracks: [{ net: 'A', layer: 1, width: 10, points: ['J1.1', [260, 160], [200, 100 + 0], [120, 100]] }, ...line(x).tracks], pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }] })
  const before = reads
  assert.ok((await call(routes(425), true)).needs.rejected.some(message => /J1 的槽孔 1/.test(message)))
  assert.equal(reads, before, '缓存齐全时预检不碰编辑器')

  // 加这项检查之前存下的缓存没有 slots：预检不能当成没有槽孔。
  const file = join(dir, 'wish', 'pcb-parts.json')
  const cached = JSON.parse(await readFile(file, 'utf8'))
  for (const part of Object.values(cached.parts)) delete part.slots
  await writeFile(file, JSON.stringify(cached))
  assert.ok((await call(routes(425), true)).needs.rejected.some(message => /J1 的槽孔 1/.test(message)))
  assert.equal(reads, before + 1)
  assert.deepEqual(steady(PARTS, cached.parts).J1.slots, [HOLE], '焊盘没变沿用旧读数时，槽孔用新读到的')
  parts = { ...PARTS, J1: { ...PARTS.J1, slots: undefined, slotsUnknown: '读不到封装源码' } }
  assert.deepEqual(place({}, parts).slotsUnknown, ['J1'])
})
