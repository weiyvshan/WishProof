import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isLightBranch, lightRefs, ohms } from '../src/pcb-branch.js'
import { checkBoard, PCB_RULES } from '../src/pcb-check.js'
import { checkDecaps } from '../src/pcb-decap.js'
import { zoomTiles } from '../src/gates/pcb.js'
import { tidyTracks } from '../src/pcb-tidy.js'

const pad = (id, net, x, y, more = {}) => ({ id, ref: id.split('.')[0], number: id.split('.')[1], net, layer: 1, x, y, rot: 0, shape: 'RECT', w: 30, h: 30, ...more })
const base = more => ({ width: 2000, height: 1000, comps: [], pads: [], vias: [], pours: [], keepouts: [], slots: [], tracks: [], ...more })
const line = (net, ...points) => ({ net, layer: 1, width: 8, points })
const tidy = (tracks, board) => tidyTracks(tracks, base(board), { rules: PCB_RULES })
const ZIG = [[130, 101], [131, 102], [160, 102], [165, 107], [300, 107], [305, 102], [370, 102], [372, 100]]

test('拉直：两个焊盘之间一串小弯变成一条直线，头尾照原来写的', () => {
  const pads = [pad('R1.1', 'A', 100, 100), pad('R2.1', 'A', 400, 100)]
  const got = tidy([line('A', 'R1.1', [129, 100], ...ZIG, 'R2.1')], { pads })
  assert.deepEqual([got.tracks[0].points, got.after], [['R1.1', 'R2.1'], 1])
  const shifted = tidy([line('A', 'R1.1', ...ZIG, 'R2.1')], { pads: [pads[0], pad('R2.1', 'A', 400, 130)] })
  assert.ok(shifted.after <= 3, '错开的只留一段 45°')
})

test('拉直：挡着别的焊盘就绕着，不为了直而碰上', () => {
  const pads = [pad('R1.1', 'A', 100, 100), pad('R2.1', 'A', 400, 100), pad('C1.1', 'B', 250, 100)]
  const [track] = tidy([line('A', 'R1.1', [120, 100], [160, 140], [340, 140], [380, 100], 'R2.1')], { pads }).tracks
  assert.ok(track.points.length > 2)
})

test('拉直：支线搭着的、从焊盘和过孔中心穿过去的地方不动', () => {
  const pads = [pad('R1.1', 'A', 100, 100), pad('R2.1', 'A', 400, 100), pad('R3.1', 'A', 250, 200)]
  const through = line('A', 'R1.1', [150, 100], [250, 200], [350, 100], 'R2.1')
  assert.ok(tidy([through], { pads }).tracks[0].points.some(point => point[0] === 250 && point[1] === 200), '中间那个焊盘还接着')
  const via = { net: 'A', x: 250, y: 200, hole: 12, diameter: 24 }
  assert.ok(tidy([through], { pads: pads.slice(0, 2), vias: [via] }).tracks[0].points.some(point => point[1] === 200))
  const trunk = line('A', 'R1.1', [150, 100], [170, 120], [330, 120], [350, 100], 'R2.1')
  const got = tidy([trunk, line('A', [250, 120], [250, 300])], { pads: pads.slice(0, 2) })
  assert.deepEqual(got.tracks[0].points, trunk.points)
})

test('拉直：细长焊盘仍沿长轴出线，拐弯留在焊盘外面', () => {
  const pads = [pad('U1.1', 'A', 100, 100, { w: 50, h: 12 }), pad('R2.1', 'A', 160, 300)]
  const [track] = tidy([line('A', 'U1.1', [135, 100], [137, 102], [160, 125], [160, 200], [158, 202], [158, 250], [160, 252], 'R2.1')], { pads }).tracks
  assert.equal(track.points[1][1], 100)
  assert.ok(track.points[1][0] > 125)
})

test('阻值写法：带不带 Ω、4K7 都认，毫欧不认；1 kΩ 以上才算小电流', () => {
  assert.deepEqual(['10K', '5.1kΩ', '330', '4K7', '1M', '0', '10m', 'NC', undefined].map(ohms), [10000, 5100, 330, 4700, 1000000, 0, undefined, undefined, undefined])
  assert.deepEqual([...lightRefs([{ ref: 'R1', value: '10K' }, { ref: 'R2', value: '330' }, { ref: 'C1', value: '10K' }, { ref: 'R3' }])], ['R1'])
})

// L1 → C1 是主干，中间引一条线去 R1（反馈）。
const seg = (x1, y1, x2, y2, width, id) => ({ net: 'VOUT', layer: 1, x1, y1, x2, y2, width, id })
const feed = more => base({ pads: [pad('L1.1', 'VOUT', 100, 100), pad('C1.1', 'VOUT', 500, 100), pad('R1.1', 'VOUT', 300, 300)], currents: { VOUT: 2 }, tracks: [seg(100, 100, 500, 100, 40, 't0'), seg(300, 100, 300, 200, 8, 't1'), seg(300, 200, 300, 300, 8, 't2')], ...more })
const thin = (board, light = new Set(['R1'])) => checkBoard(board, { nets: { VOUT: { kind: 'power', pads: [] } }, light }).filter(issue => issue.kind === 'power_width').map(issue => issue.message.slice(0, 2))

test('电源网络的取样支路：末端只有大电阻的可以细，主干不行', () => {
  assert.deepEqual(thin(feed()), [])
  assert.deepEqual(thin(feed(), new Set()), ['t1', 't2'], '不知道是大电阻就照满电流算')
  assert.deepEqual(thin(feed({ tracks: [seg(100, 100, 500, 100, 8, 't0'), ...feed().tracks.slice(1)] })), ['t0'])
  assert.deepEqual(thin(feed({ pads: [...feed().pads, pad('U1.1', 'VOUT', 300, 200)] })), ['t1'], '支路半路上接了芯片，前半段要走它的电流')
  const loop = feed({ tracks: [...feed().tracks, seg(300, 300, 500, 100, 8, 't3')] })
  assert.deepEqual(thin(loop), ['t1', 't2', 't3'], '绕成环的分不清走多少')
  assert.equal(isLightBranch(feed({ pours: [{ net: 'VOUT', layer: 1 }] }), 1, new Set(['R1'])), false)
})

test('开关电源的输入电容：电源脚近、地脚远的报回路太大；转过来就好；不是开关电源的不管', () => {
  const nets = { VIN: { kind: 'power' }, GND: { kind: 'ground' }, SW: { kind: 'signal' }, VOUT: { kind: 'power' } }
  const pads = (cold, coil = 'L1') => [pad('U1.1', 'VIN', 0, 50), pad('U1.2', 'SW', 0, 0), pad('U1.3', 'GND', 0, -50), pad(`${coil}.1`, 'SW', 80, 0), pad(`${coil}.2`, 'VOUT', 160, 0), pad('C1.1', 'VIN', 120, 50), pad('C1.2', 'GND', ...cold)]
  const look = list => checkDecaps({ board: { pads: list, vias: [], pours: [] }, nets, rules: PCB_RULES, padToPoint: () => 0, joined: () => false }).map(issue => issue.kind)
  assert.deepEqual(look(pads([200, 100])), ['decap_loop'])
  assert.deepEqual(look(pads([120, -30])), [])
  assert.deepEqual(look(pads([200, 100], 'R9')), [])
})

test('插座旁的网络名：标在另一排脚旁边的报出来；标对的、不是网络名的不管', () => {
  const pins = [pad('J1.1', 'VCC', 500, 100, { layer: 12 }), pad('J1.2', 'GND', 500, 200, { layer: 12 })]
  const text = (word, y) => ({ text: word, layer: 1, x: 500, y, rotation: 0, size: 40, box: [470, y - 20, 530, y + 20] })
  const look = (...texts) => checkBoard(base({ pads: pins, texts, labels: [] }), { nets: { VCC: { kind: 'power', pads: [] }, GND: { kind: 'ground', pads: [] } } }).filter(issue => issue.kind === 'text_wrong_pin').map(issue => issue.message)
  assert.match(look(text('VCC', 260))[0], /“VCC”离 J1\.2（GND）最近，J1\.1 才是 VCC/u)
  assert.deepEqual(look(text('VCC', 40), text('GND', 260), text('RST', 260)), [])
})

test('放大的分块图：按板框在图里的位置裁，块数跟着板子大小走，小板不分', () => {
  assert.deepEqual(zoomTiles({ width: 1200, height: 900 }, [0, 0, 100, 80]), [])
  const tiles = zoomTiles({ width: 2900, height: 1900 }, [100, 50, 900, 600])
  assert.equal(tiles.length, 6)
  assert.deepEqual([tiles[0], tiles[4]], [[91, 41, 318, 318], [391, 341, 318, 318]])
  assert.equal(zoomTiles({ width: 9000, height: 9000 }, [0, 0, 900, 900]).length, 9)
})
