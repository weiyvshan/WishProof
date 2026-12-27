import assert from 'node:assert/strict'
import { test } from 'node:test'
import { netPads, priorPlacement, priorRouting } from '../src/pcb-previous.js'

const pads = list => netPads({ pads: list.map(([id, net, x, y, layer = 1]) => ({ id, net, x, y, layer })) })
const BEFORE = [['R1.1', 'VCC', 0, 0], ['R2.1', 'VCC', 100, 0], ['C1.1', 'VCC', 200, 0], ['R1.2', 'SDA', 0, 50], ['U1.3', 'SDA', 100, 50], ['R2.2', '$1N7', 100, 90], ['U1.4', '$1N7', 200, 90], ['U1.9', '', 300, 90]]
const PLAN = {
  tracks: [
    { net: 'VCC', layer: 1, width: 20, points: ['R1.1', 'R2.1'] },
    { net: 'VCC', layer: 1, width: 20, points: ['R2.1', [200, 0]] },
    { net: 'SDA', layer: 1, width: 10, points: ['R1.2', 'U1.3'] },
    { net: '$1N7', layer: 1, width: 10, points: ['R2.2', 'U1.4'] },
  ],
  vias: [{ net: 'VCC', x: 150, y: 20 }],
  pours: [{ net: 'VCC', layer: 1 }],
  currents: { VCC: { amps: 1, from: 'E1' }, SDA: { amps: 0.1, from: 'E2' } },
}
const change = (list, more = []) => pads([...BEFORE.map(pad => list[pad[0]] ?? pad), ...more])
const prior = now => priorRouting(PLAN, pads(BEFORE), now)

test('上一版的走线：焊盘都没动就原样给，差 0.1 mil 不算动', () => {
  assert.deepEqual(prior(pads(BEFORE)), PLAN)
  assert.deepEqual(prior(change({ 'R1.1': ['R1.1', 'VCC', 0.1, 0] })), PLAN)
})

test('上一版的走线：挪了一个器件，只有接在它上面的要重接，同一个网络的其余线照用', () => {
  const got = prior(change({ 'C1.1': ['C1.1', 'VCC', 200, 300] }))
  assert.deepEqual(got.tracks, [PLAN.tracks[0], PLAN.tracks[2], PLAN.tracks[3]])
  assert.deepEqual([got.redo.open, got.redo.tracks], [{ VCC: ['C1.1'] }, [PLAN.tracks[1]]])
  assert.deepEqual([got.vias, got.pours, got.currents], [PLAN.vias, PLAN.pours, PLAN.currents])
  assert.deepEqual(prior(change({ 'C1.1': ['C1.1', 'VCC', 200, 0, 2] })).redo.open, { VCC: ['C1.1'] }, '翻到底面也算动')
})

test('上一版的走线：原理图改了连接、加了器件、去掉网络', () => {
  const moved = prior(change({ 'U1.3': ['U1.3', 'SCL', 100, 50] }, [['R9.1', 'SCL', 400, 0], ['R9.2', 'VCC', 450, 0]]))
  assert.deepEqual(moved.redo.open, { VCC: ['R9.2'], SCL: ['R9.1', 'U1.3'] })
  assert.deepEqual(moved.redo.tracks, [PLAN.tracks[2]], 'U1.3 换了网络，原来那根不能照用')
  const gone = prior(pads(BEFORE.filter(pad => pad[1] !== 'SDA')))
  assert.deepEqual([gone.redo.tracks, gone.redo.open, gone.currents], [[PLAN.tracks[2]], {}, { VCC: PLAN.currents.VCC }])
})

test('上一版的走线：串在中间的器件去掉了，两头断开的焊盘也要重接', () => {
  const before = pads([['R1.1', 'A', 0, 0], ['R2.1', 'A', 100, 0], ['R3.1', 'A', 200, 0]])
  const got = priorRouting({ tracks: [{ net: 'A', layer: 1, width: 8, points: ['R1.1', 'R2.1'] }, { net: 'A', layer: 1, width: 8, points: [[100, 0], [200, 0]] }] }, before, pads([['R1.1', 'A', 0, 0], ['R3.1', 'A', 200, 0]]))
  assert.deepEqual([got.tracks, got.redo.tracks.length, got.redo.open], [[], 2, { A: ['R1.1', 'R3.1'] }])
})

test('上一版的走线：自动命名的网络改了名照样认得出；名字被别的网络用掉了不混', () => {
  const rename = prior(change({ 'R2.2': ['R2.2', '$1N9', 100, 90], 'U1.4': ['U1.4', '$1N9', 200, 90] }))
  assert.equal(rename.redo, undefined)
  assert.deepEqual(rename.tracks.at(-1), { ...PLAN.tracks[3], net: '$1N9' })
  const swapped = prior(change({ 'R1.2': ['R1.2', '$1N7', 0, 50], 'U1.3': ['U1.3', '$1N7', 100, 50], 'R2.2': ['R2.2', 'SDA', 100, 90], 'U1.4': ['U1.4', 'SDA', 200, 90] }))
  assert.equal(swapped.tracks.filter(track => track.net !== 'VCC').length, 0, '分不清时宁可重接')
  assert.equal(swapped.redo.tracks.length, 2)
})

test('上一版的摆放：没有了的器件去掉，新增的列出来', () => {
  const old = { board: { width: 1, height: 1, overhang: ['J1', 'J2'], fixed: [{ ref: 'J2' }] }, components: [{ ref: 'J1' }, { ref: 'J2' }, { ref: 'R1' }], texts: [{ text: '+' }] }
  assert.deepEqual(priorPlacement(old, { J1: {}, R1: {}, R10: {}, R2: {} }), { board: { width: 1, height: 1, overhang: ['J1'], fixed: [] }, components: [{ ref: 'J1' }, { ref: 'R1' }], texts: [{ text: '+' }], added: ['R2', 'R10'], removed: ['J2'] })
  assert.deepEqual(priorPlacement(old, { J1: {}, J2: {}, R1: {} }), old)
})
