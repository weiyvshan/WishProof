import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { EdaError } from '../src/eda.js'
import { existingOutlineProblem, toBoard, toParts } from '../src/eda-pcb.js'
import { PCB_SCHEMA, PLACEMENT_SCHEMA, ROUTING_SCHEMA, boardNets, boardProfile, boardSize, createDrcRunner, createGeometryRunner, currentProblems, guideFor, layerCount, loadPcbGuide, pcbInstructions, steady } from '../src/gates/pcb.js'
import { PCB_RULES, PLACEMENT_KINDS, batches, checkBoard, componentRows, copperLayers, labelLength, placePart, printedHeight, resolvePlan, rotate, widthForCurrent } from '../src/pcb-check.js'
import { checkPours, contourPoints, forgivePours, neckSides, predictMask, predictPours } from '../src/pcb-pour.js'
import { itemCurrents, readContract, runLedger } from '../src/ledger.js'
import { agentLedger, checkWish, runWish } from '../src/run.js'
import { exportBoard } from '../src/export.js'
import { recheckBoard } from '../src/recheck.js'

delete process.env.WISHPROOF_CAPTURE // 本机关掉了采集也照测

// 封装尺寸取自 V4.1.126 系统库：R0603、C0603、PH2.0 2P 插座。
const chip = (ref, nets, [w, h] = [32, 34], half = 30) => ({
  ref,
  lcsc: 'C1',
  footprint: '0603',
  bbox: [-58, -29, 58, 29],
  pads: [{ number: '1', net: nets[0], layer: 1, x: -half, y: 0, rot: 0, shape: 'RECT', w, h, hole: false }, { number: '2', net: nets[1], layer: 1, x: half, y: 0, rot: 0, shape: 'RECT', w, h, hole: false }],
})
const PARTS = {
  R1: chip('R1', ['VIN', 'MID']),
  R2: chip('R2', ['MID', 'GND']),
  C1: chip('C1', ['MID', 'GND'], [32, 35], 28),
  J1: {
    ref: 'J1',
    lcsc: 'C2',
    footprint: 'PH2.0',
    bbox: [-123, -72, 123, 115],
    pads: [{ number: '2', net: 'GND', layer: 12, x: -39, y: 0, rot: 0, shape: 'ELLIPSE', w: 63, h: 63, hole: true }, { number: '1', net: 'VIN', layer: 12, x: 39, y: 0, rot: 0, shape: 'ELLIPSE', w: 63, h: 63, hole: true }],
  },
}
const CIRCUIT = {
  nets: [
    { name: 'VIN', pins: ['J1.1', 'R1.1'] },
    { name: 'DIV', pins: ['R1.2', 'R2.1', 'C1.1'] }, // 原理图里起了名字，编辑器里叫 MID
    { name: 'GND', pins: ['J1.2', 'R2.2', 'C1.2'] },
  ],
}
const NETS = boardNets(PARTS, CIRCUIT)

// 一块 600 × 500 的板：J1 在上，R1、R2 排成一行，C1 竖放在两个电阻中间的下方。
// R1.2 在 (180, 200)，R2.1 在 (270, 200)，C1.1 在 (225, 137)，J1.1 在 (189, 330)，R1.1 在 (120, 200)。
const PLAN = {
  board: { width: 600, height: 500 },
  components: [
    { ref: 'J1', x: 150, y: 330 },
    { ref: 'R1', x: 150, y: 200 },
    { ref: 'R2', x: 300, y: 200 },
    { ref: 'C1', x: 225, y: 109, rotation: 270 },
  ],
  tracks: [
    { net: 'MID', layer: 1, width: 10, points: ['R1.2', 'R2.1'] },
    { net: 'MID', layer: 1, width: 10, points: ['C1.1', [225, 200]] },
    { net: 'VIN', layer: 1, width: 15, points: ['J1.1', [189, 269], 'R1.1'] },
  ],
  pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }],
  currents: { VIN: { amps: 0.5, from: 'E1' } },
}
const clone = value => JSON.parse(JSON.stringify(value))
const pickPlacement = ({ board, components }) => ({ board, components })
const kinds = (plan) => {
  const { board, problems } = resolvePlan(plan, PARTS, NETS)
  assert.deepEqual(problems, [])
  return checkBoard(board, { nets: NETS }).map(issue => issue.kind)
}

test('用户原理图里的位号不一定是字母加数字，走线照样能写到焊盘', () => {
  const rename = value => JSON.parse(JSON.stringify(value).replaceAll('"R1"', '"LED_1"').replaceAll('"R1.', '"LED_1.'))
  const parts = { ...PARTS, LED_1: rename(PARTS.R1) }
  delete parts.R1
  assert.deepEqual(resolvePlan(rename(PLAN), parts, boardNets(parts, rename(CIRCUIT))).problems, [])
})

test('旋转逆时针为正，焊盘按位置和朝向换算', () => {
  assert.deepEqual(rotate(30, 0, 90), [0, 30])
  assert.deepEqual(rotate(30, 0, 270), [0, -30])
  const placed = placePart(PARTS.C1, { x: 225, y: 112, rotation: 270 })
  assert.deepEqual(placed.pads.map(pad => [pad.number, pad.x, pad.y]), [['1', 225, 140], ['2', 225, 84]])
  assert.deepEqual(placed.box, [196, 54, 254, 170])
})

test('电流对应的线宽：1 A 约 12 mil', () => {
  assert.ok(Math.abs(widthForCurrent(1) - 11.8) < 0.3)
  assert.ok(widthForCurrent(2) > widthForCurrent(1) * 2)
})

test('网络名取编辑器里的，画法按原理图的同一引脚定', () => {
  assert.equal(NETS.VIN.kind, 'power')
  assert.equal(NETS.GND.kind, 'ground')
  assert.equal(NETS.MID.kind, 'signal')
  assert.equal(NETS.MID.schematic, 'DIV')
  assert.deepEqual(NETS.MID.pads, ['R1.2', 'R2.1', 'C1.1'])
})

test('合格的计划没有问题', () => {
  assert.deepEqual(kinds(PLAN), [])
})

test('写法上的错在展开计划时报出来', () => {
  const plan = clone(PLAN)
  plan.components.pop()
  plan.tracks[0].points[1] = 'R2.2' // GND 焊盘
  plan.tracks[2].net = 'VCC'
  plan.vias = [{ net: 'MID', x: 'a', y: 1 }]
  const { problems } = resolvePlan(plan, PARTS, NETS)
  assert.ok(problems.some(p => p.includes('C1 没有摆放')))
  assert.ok(problems.some(p => p.includes('R2.2') && p.includes('GND')))
  assert.ok(problems.some(p => p.includes('"VCC"')))
  assert.ok(problems.some(p => p.includes('vias[0]')))
})

test('直角拐弯、锐角、斜线、断头线', () => {
  const right = clone(PLAN)
  right.tracks[2].points = ['J1.1', [189, 200], 'R1.1'] // 竖下来再横过去：直角
  assert.ok(kinds(right).includes('right_angle'))

  const acute = clone(PLAN)
  acute.tracks[1].points = ['C1.1', [225, 170], [195, 200]] // 斜着接进横线：45° 锐角
  assert.ok(kinds(acute).includes('acute_angle'))

  const oblique = clone(PLAN)
  oblique.tracks[2].points = ['J1.1', 'R1.1']
  assert.ok(kinds(oblique).includes('direction'))
  // 焊盘坐标读出来就有 0.1 mil 的出入，这么一点不算斜
  for (const [by, wrong] of [[0.1, false], [0.4, true]]) {
    const slight = resolvePlan(clone(PLAN), PARTS, NETS).board
    const line = slight.tracks.find(({ x1, x2, y1, y2 }) => y1 === y2 && Math.abs(x1 - x2) > 5)
    line.y2 += by
    assert.equal(checkBoard(slight, { nets: NETS }).some(({ kind }) => kind === 'direction'), wrong, String(by))
  }

  // 短线段差 0.1 mil 就偏将近一度：悬空的直角照样认得出，也不会误认成锐角
  for (const y of [200, 200.1, 199.9]) {
    const short = clone(PLAN)
    short.tracks[2].points = ['J1.1', [189, 200], [197, y], [197, 260]]
    const found = kinds(short)
    assert.deepEqual([found.includes('right_angle'), found.includes('acute_angle'), found.includes('direction')], [true, false, false], String(y))
  }

  const dangling = clone(PLAN)
  dangling.tracks[1].points = ['C1.1', [225, 180]]
  const found = kinds(dangling)
  assert.ok(found.includes('dangling'))
  assert.ok(found.includes('unrouted'))
})

test('线头在焊盘里但不在中心', () => {
  const plan = clone(PLAN)
  plan.tracks[0].points = [[185, 200], 'R2.1']
  assert.ok(kinds(plan).includes('off_center'))
})

test('从细长焊盘斜着出线', () => {
  const parts = { ...PARTS, R1: chip('R1', ['VIN', 'MID'], [14, 65]) }
  const plan = clone(PLAN)
  plan.tracks[2].points = ['J1.1', [189, 269], 'R1.1'] // 45° 进 R1.1（14 × 65 的长条焊盘）
  const { board } = resolvePlan(plan, parts, NETS)
  assert.ok(checkBoard(board, { nets: NETS }).some(issue => issue.kind === 'oblique_exit'))
})

test('间距：走线压到别的网络的焊盘', () => {
  const plan = clone(PLAN)
  plan.tracks.push({ net: 'VIN', layer: 1, width: 15, points: ['R1.1', [120, 240], [330, 240]] })
  const { board } = resolvePlan(plan, PARTS, NETS)
  const issues = checkBoard(board, { nets: NETS })
  // (120,240) 处是直角，另外这条线头悬空；间距上它离 R1.2、R2 的焊盘只有 15.5 mil，不算违规。
  assert.ok(issues.some(issue => issue.kind === 'dangling'))
  plan.tracks.at(-1).points = ['R1.1', [120, 228], [330, 228]]
  const close = checkBoard(resolvePlan(plan, PARTS, NETS).board, { nets: NETS })
  assert.ok(close.some(issue => issue.kind === 'clearance' && issue.message.includes('R1.2')))
})

test('没有覆铜时地网络没布通', () => {
  const plan = clone(PLAN)
  plan.pours = []
  assert.deepEqual(kinds(plan), ['unrouted'])
})

test('电源线太细、没给电流', () => {
  const thin = clone(PLAN)
  thin.tracks[2].width = 10
  assert.ok(kinds(thin).includes('power_width'))
  const unknown = clone(PLAN)
  delete unknown.currents
  assert.deepEqual(kinds(unknown), ['current_unknown'])
  const heavy = clone(PLAN)
  heavy.currents.VIN.amps = 2
  assert.ok(kinds(heavy).includes('power_width'))
})

test('电源线：引脚比线宽要求还窄时，焊盘附近可以收窄；离远了、比焊盘还细的都不行', () => {
  const pad = (id, x, w) => ({ id, ref: id.split('.')[0], number: '1', net: 'VCC', layer: 1, x, y: 100, w, h: 40, rot: 0, shape: 'RECT' })
  const wide = (tracks, w = 8) => checkBoard({ width: 1000, height: 1000, comps: [], pads: [pad('U1.1', 100, w), pad('C1.1', 500, 40)], vias: [], pours: [], keepouts: [], labels: [], currents: { VCC: 1 }, tracks: tracks.map(([x1, x2, width], i) => ({ id: `t${i}`, net: 'VCC', layer: 1, x1, y1: 100, x2, y2: 100, width })) }, { nets: { VCC: { kind: 'power', pads: [] } } }).filter(issue => issue.kind === 'power_width').map(issue => issue.message.split('（')[0])
  assert.deepEqual(wide([[100, 160, 8], [160, 500, 15]]), [])
  assert.deepEqual(wide([[160, 100, 8], [160, 500, 15]]), [], '方向反过来画的一样')
  assert.deepEqual(wide([[100, 190, 8], [190, 500, 15]]), ['t0'], '太长')
  assert.deepEqual(wide([[100, 160, 6], [160, 500, 15]]), ['t0'], '比焊盘还细')
  assert.deepEqual(wide([[100, 140, 8], [140, 175, 8], [175, 500, 15]]), [], '收窄的地方可以分几段')
  assert.deepEqual(wide([[100, 160, 8], [160, 200, 8], [200, 500, 15]]), ['t1'], '第二段离远了')
  assert.deepEqual(wide([[440, 500, 10], [100, 440, 15]]), ['t0'], '焊盘够宽，不用收窄')
})

test('过孔：打在焊盘上、没起换层作用、离别的网络太近', () => {
  const inPad = clone(PLAN)
  inPad.vias = [{ net: 'GND', x: 330, y: 200 }]
  assert.ok(kinds(inPad).includes('via_in_pad'))

  const useless = clone(PLAN)
  useless.vias = [{ net: 'MID', x: 225, y: 240 }]
  assert.ok(kinds(useless).includes('useless_via'))

  const near = clone(PLAN)
  near.vias = [{ net: 'GND', x: 225, y: 222 }] // 离 MID 横线 22 − 5 − 12 = 5 mil
  assert.ok(kinds(near).includes('clearance'))

  const fine = clone(PLAN)
  fine.vias = [{ net: 'GND', x: 400, y: 200 }] // 两层都有 GND 覆铜
  assert.deepEqual(kinds(fine), [])
})

test('器件：外框重叠、压到别人的焊盘、伸出板框', () => {
  const overlap = clone(PLAN)
  overlap.components[2].x = 250 // R2 左移，外框和 R1 重叠 16
  assert.ok(kinds({ ...overlap, tracks: [] }).includes('body_overlap'))

  const off = clone(PLAN)
  off.components[0].y = 420 // J1 外框到 535
  assert.ok(kinds({ ...off, tracks: [] }).includes('off_board'))
  off.board.overhang = ['J1']
  assert.ok(!kinds({ ...off, tracks: [] }).includes('off_board'))
})

test('器件：外框之间不到 4 mil 就报，对角按直线距离；摆放这一步就查', () => {
  // R1 的外框是 [92, 171, 208, 229]，R2 宽 116、高 58。dx、dy 是两个外框在两个方向上的间隔。
  const issues = (dx, dy) => {
    const plan = { ...clone(PLAN), tracks: [] }
    plan.board.width = 700
    plan.components[2] = { ref: 'R2', x: 208 + dx + 58, y: 229 + dy + 29 }
    plan.components[0] = { ref: 'J1', x: 550, y: 330 }
    const { board, problems } = resolvePlan(plan, PARTS, NETS)
    assert.deepEqual(problems, [])
    return checkBoard(board, { nets: NETS }).filter(issue => issue.kind.startsWith('body'))
  }
  assert.deepEqual(issues(4, -58), [], '并排隔 4 mil 够了')
  // V4.1.140 实测：重叠和刚好贴着报 0，竖向隔 3.196、2.063、0.197 都报。
  const [close] = issues(3.2, -58)
  assert.equal(close.kind, 'body_gap')
  assert.match(close.message, /R1 和 R2 的外框只隔 3\.2 mil，外框（含丝印）之间至少留 4 mil/)
  assert.equal(issues(0, -58)[0].kind, 'body_gap', '贴着也不行')
  assert.equal(issues(-5.5, -58)[0].kind, 'body_overlap', '以前允许共用 6 mil 的丝印线')
  // 斜对着：各隔 2.7，直线距离 3.818，编辑器报；各隔 3，直线距离 4.243，编辑器不报。
  assert.match(issues(2.7, 2.7)[0].message, /只隔 3\.818 mil/)
  assert.deepEqual(issues(3, 3), [])
  assert.ok(PLACEMENT_KINDS.has('body_gap') && PLACEMENT_KINDS.has('body_overlap'))
  assert.match(pcbInstructions(PCB_RULES, '', undefined, 'placement'), /器件外框（bbox，含丝印）之间至少留 4 mil/)
})

test('分批：每批不超过上限，同一簇不拆开', () => {
  const { board } = resolvePlan(PLAN, PARTS, NETS)
  const one = batches(board, 25)
  assert.equal(one.length, 1)
  assert.equal(one[0].lines.length, 4)
  const split = batches(board, 2)
  assert.deepEqual(split.map(batch => batch.lines.length), [2, 2])
  // MID 的两段在一批，VIN 的两段在另一批。
  assert.deepEqual(split.map(batch => [...new Set(batch.lines.map(line => line.net))]), [['MID'], ['VIN']])
})

// 把一块板写成编辑器读回的样子（板框整体平移 offset，器件带旋转），用来测读回路径。
function rawFrom(plan, offset = [0, 0]) {
  const { board } = resolvePlan(plan, PARTS, NETS)
  const [ox, oy] = offset
  return {
    components: board.comps.map(comp => ({
      id: `id-${comp.ref}`,
      ref: comp.ref,
      lcsc: PARTS[comp.ref].lcsc,
      footprint: PARTS[comp.ref].footprint,
      layer: 1,
      x: comp.x + ox,
      y: comp.y + oy,
      rotation: comp.rotation,
      bbox: { minX: comp.box[0] + ox, minY: comp.box[1] + oy, maxX: comp.box[2] + ox, maxY: comp.box[3] + oy },
      pads: board.pads.filter(pad => pad.ref === comp.ref).map(pad => ({ number: pad.number, net: pad.net, layer: pad.layer, x: pad.x + ox, y: pad.y + oy, rotation: pad.rot, pad: [pad.shape, pad.w, pad.h], hole: pad.hole ? ['ROUND', 30] : null })),
    })),
    copper: {
      lines: board.tracks.map((track, index) => ({ id: `l${index}`, net: track.net, layer: track.layer, x1: track.x1 + ox, y1: track.y1 + oy, x2: track.x2 + ox, y2: track.y2 + oy, width: track.width })),
      arcs: 0,
      vias: board.vias.map((via, index) => ({ id: `v${index}`, net: via.net, x: via.x + ox, y: via.y + oy, hole: via.hole, diameter: via.diameter })),
      polylines: [{ id: 'outline', layer: 11, width: 10, bbox: { minX: ox - 5, minY: oy - 5, maxX: board.width + ox + 5, maxY: board.height + oy + 5 }, source: [ox, oy, 'L', board.width + ox, oy, board.width + ox, board.height + oy, ox, board.height + oy, ox, oy] }],
      pours: board.pours.map((pour, index) => ({ id: `p${index}`, ...pour })),
    },
    ratlines: { total: 0, items: [] },
  }
}

test('读回：器件换算回旋转 0 的封装；板框不在原点时整体平移', () => {
  const raw = rawFrom(PLAN, [1000, -200])
  const parts = toParts(raw.components)
  assert.deepEqual(parts.C1.bbox, PARTS.C1.bbox)
  assert.deepEqual(parts.C1.pads.map(pad => [pad.number, pad.x, pad.y, pad.rot]), [['1', -28, 0, 0], ['2', 28, 0, 0]])
  const board = toBoard(raw)
  assert.equal(board.width, 600)
  assert.equal(board.height, 500)
  assert.deepEqual(checkBoard({ ...board, currents: { VIN: 0.5 } }, { nets: NETS }), [])
})

test('读回：多边形焊盘取轮廓点，带圆弧的读不懂', () => {
  const component = { ref: 'J9', lcsc: '', footprint: '', x: 100, y: 100, rotation: 90, bbox: { minX: 80, minY: 80, maxX: 120, maxY: 120 }, pads: [
    { number: 'A', net: 'GND', layer: 1, x: 100, y: 110, rotation: 90, pad: ['POLYGON', [95, 105, 'L', 105, 105, 105, 115, 95, 115, 95, 105]], hole: null },
    { number: 'B', net: 'GND', layer: 1, x: 100, y: 90, rotation: 90, pad: ['POLYGON', [95, 85, 'ARC', 105, 85, 10]], hole: null },
  ] }
  const parts = toParts([component])
  assert.deepEqual(parts.J9.pads[0].points, [[5, 5], [5, -5], [15, -5], [15, 5]])
  assert.equal(parts.J9.pads[0].w, 10)
  assert.deepEqual(parts.J9.problems, ['J9.B 的焊盘形状读不懂'])
})

test('封装读数差 0.1 mil 时沿用第一次记下的，差得多才换', () => {
  const again = clone(PARTS)
  again.R1.pads[0].x = -30.1
  again.R1.pads[0].net = 'NEW'
  again.C1.pads[0].x = -20
  const kept = steady(again, PARTS)
  // 封装换了、位号又因为不印量不到大小时，沿用上次量的：长度只跟文字有关。
  assert.deepEqual(steady({ R1: { ...PARTS.R1, footprint: '0402' } }, { R1: LABELLED.R1 }).R1.label, LABELLED.R1.label)
  assert.equal(kept.R1.pads[0].x, -30)
  assert.equal(kept.R1.pads[0].net, 'NEW')
  assert.equal(kept.C1.pads[0].x, -20)
  assert.deepEqual(steady(again, undefined), again)
  // 焊盘没动、只是封装的丝印改了：外框用新读到的（位号离谁近按外框算），焊盘还用记下的
  const silk = clone(PARTS)
  silk.R1.pads[0].x = -30.1
  silk.R1.bbox = [-59.2, -30.2, 59.2, 30.2]
  const widened = steady(silk, PARTS)
  assert.deepEqual(widened.R1.bbox, [-59.2, -30.2, 59.2, 30.2])
  assert.equal(widened.R1.pads[0].x, -30)
  assert.deepEqual(widened.R2.bbox, PARTS.R2.bbox)
})

test('电流出处：要引用契约里写着这个电流的约束，数值对得上', () => {
  const contract = { items: {
    E1: { id: 'E1', text: '输入电流', value: '500mA' },
    E2: { id: 'E2', text: '电池 1200mAh，负载不超过 1.2A' },
    M1: { id: 'M1', text: '板子尺寸', value: '40x18mm' },
  } }
  assert.deepEqual(itemCurrents(contract.items.E1), [0.5])
  assert.deepEqual(itemCurrents(contract.items.E2), [1.2])
  const problems = (entry) => {
    const { board } = resolvePlan({ ...clone(PLAN), currents: { VIN: entry } }, PARTS, NETS)
    return currentProblems(board, contract)
  }
  assert.deepEqual(problems({ amps: 0.5, from: 'E1' }), [])
  assert.deepEqual(problems({ amps: 1.2, from: 'E2' }), [])
  assert.match(problems(0.5)[0], /没有写出处/u)
  assert.match(problems({ amps: 0.6, from: 'E1' })[0], /对不上/u)
  assert.match(problems({ amps: 0.5, from: 'M1' })[0], /没有写电流/u)
  assert.match(problems({ amps: 0.5, from: 'E9' })[0], /不在契约里/u)
})

// ---------- 闸门 ----------

const ITEMS = [
  { id: 'F1', kind: 'function', source: 'user', text: '分压' },
  { id: 'E1', kind: 'electrical', source: 'user', text: '输入电流', value: '500mA' },
  { id: 'M1', kind: 'mechanical', role: 'board', source: 'user', text: '板子尺寸', value: '15.24x12.7mm' },
  { id: 'MF1', kind: 'manufacturing', role: 'layers', source: 'user', text: '层数', value: '2' },
]

// 默认先把板型定下来（只有通用电路），多数测试从布局这一步开始；profile: false 时停在定板型之前。
async function project(items = ITEMS, { profile = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-pcb-'))
  await runLedger('init', { project_dir: dir, wish: '分压板', items })
  await mkdir(join(dir, 'wish'), { recursive: true })
  await writeFile(join(dir, 'wish', 'schematic.json'), JSON.stringify({ revision: 1, circuit: CIRCUIT }), 'utf8')
  if (profile && layerCount(await readContract(dir)) === 2) {
    const fixed = await createDrcRunner({ editor: fakeEditor() })({ projectDir: dir, contract: await readContract(dir), data: { profile: { features: [] } } })
    assert.equal(fixed.needs.stage, 'placement')
  }
  return dir
}

// 板上现在的样子：没有画过东西。
const BLANK = { components: [], copper: { lines: [], vias: [], polylines: [], pours: [] } }

function fakeEditor(overrides = {}) {
  const calls = { draw: [] }
  let shown = BLANK
  return {
    calls,
    async outline() { return undefined },
    async state() { return overrides.state ?? shown },
    async footprints() { return clone(PARTS) },
    async draw(projectDir, plan) {
      calls.draw.push(plan)
      const drawn = {
        project: { projectUuid: 'u', projectName: 'wishproof-test' },
        created: { lines: plan.batches.reduce((sum, batch) => sum + batch.lines.length, 0), vias: 0, pours: plan.pours.length },
        batches: plan.batches.map(batch => ({ lines: batch.lines.length, vias: batch.vias.length })),
        saved: true,
        drc: { state: 'passed', totalCount: 0, failedItems: 0, groups: [], violations: [] },
        ratlines: { total: 0, items: [] },
        png: Buffer.from('png').toString('base64'),
        epro2: Buffer.from('PK-pcb').toString('base64'),
        ...overrides.drawn,
      }
      if (drawn.components) shown = drawn
      return drawn
    },
    async read() { return overrides.read ?? rawFrom(PLAN) },
    ...overrides.methods,
  }
}

test('契约里的板子尺寸和层数', async () => {
  const dir = await project()
  const contract = await readContract(dir)
  const size = boardSize(contract)
  assert.equal(Math.round(size.width), 600)
  assert.equal(Math.round(size.height), 500)
  assert.equal(layerCount(contract), 2)
  await rm(dir, { recursive: true, force: true })
})

test('drc：没交数据时给出封装、网络和板子尺寸', async () => {
  const dir = await project()
  const result = await createDrcRunner({ editor: fakeEditor() })({ projectDir: dir, contract: await readContract(dir) })
  assert.equal(result.needs.stage, 'placement')
  assert.equal(result.needs.schema, PLACEMENT_SCHEMA)
  assert.deepEqual(result.needs.board, { width: 600, height: 500, from: 'M1 15.24x12.7mm' })
  assert.equal(result.needs.parts.length, 4)
  assert.deepEqual(result.needs.nets.find(net => net.name === 'MID').pads, ['R1.2', 'R2.1', 'C1.1'])
  assert.match(result.needs.instructions, /这一步先摆放/u)
  assert.match(result.needs.instructions, /板型：低速两层板（只有通用电路）/u)
  assert.match(result.needs.instructions, /板上没有.*晶振.*已经略去/u)
  assert.ok(!/### .*晶振|### .*开关电源|\[crystal\]/u.test(result.needs.instructions))
  assert.equal(result.needs.profile.features.length, 0)
  assert.match(result.needs.instructions, /从底层跳过去/u) // 规范文件里的条目跟着说明一起下发
  assert.ok(!result.needs.instructions.includes('## 布局布线规范'))
  await rm(dir, { recursive: true, force: true })
})

test('drc：预检不过就退回，不碰编辑器', async () => {
  const dir = await project()
  const editor = fakeEditor()
  const run = createDrcRunner({ editor })
  const bad = clone(PLAN)
  bad.tracks[2].points = ['J1.1', [189, 200], 'R1.1']
  const rejected = await run({ projectDir: dir, contract: await readContract(dir), data: bad })
  assert.ok(rejected.needs.rejected.some(message => message.includes('直角')))
  const wrongSize = await run({ projectDir: dir, contract: await readContract(dir), data: { ...clone(PLAN), board: { width: 700, height: 500 } } })
  assert.match(wrongSize.needs.rejected[0], /不等于契约 M1/u)
  assert.equal(editor.calls.draw.length, 0)
  await rm(dir, { recursive: true, force: true })
})

test('drc：过程图、最终截图和数字记进演示素材；中途出错的也记；关掉采集时不叫编辑器截', async (t) => {
  const take = async (editor) => {
    const dir = await project()
    t.after(() => rm(dir, { recursive: true, force: true }))
    await createDrcRunner({ editor })({ projectDir: dir, contract: await readContract(dir), data: clone(PLAN) })
    return readFile(join(dir, 'wish', 'film', 'r1', 'manifest.json'), 'utf8').then(text => JSON.parse(text).takes[0], () => undefined)
  }
  const film = [{ stage: 'routed', at: 'x', png: Buffer.from('布线').toString('base64') }]
  const editor = fakeEditor({ drawn: { film } })
  const good = await take(editor)
  assert.equal(editor.calls.draw[0].film, true)
  assert.deepEqual([good.gate, good.shots.map(shot => shot.stage)], ['drc', ['routed', 'final']])
  assert.deepEqual([good.numbers.走线, good.numbers['DRC 违规']], [{ value: 4, from: 'pcb-1/pcb.json' }, { value: 0, from: 'pcb-1/drc-r1.json' }])
  const failed = await take(fakeEditor({ drawn: { film: [{ ...film[0], stage: 'stopped' }], error: '覆铜：出错' } }))
  assert.deepEqual([failed.error, failed.shots.map(shot => shot.stage)], ['覆铜：出错', ['stopped']])
  assert.equal((await take(fakeEditor({ drawn: { saved: false } }))).error, '保存失败')

  const old = process.env.WISHPROOF_CAPTURE
  t.after(() => { if (old === undefined) delete process.env.WISHPROOF_CAPTURE; else process.env.WISHPROOF_CAPTURE = old })
  process.env.WISHPROOF_CAPTURE = '0'
  const quiet = fakeEditor()
  assert.equal(await take(quiet), undefined)
  assert.equal(quiet.calls.draw[0].film, undefined)
})

test('drc：逐步拍时按功能块排、走线分得细；有功能块之外的器件时退回平时的拍法', async (t) => {
  t.after(() => { delete process.env.WISHPROOF_CAPTURE })
  process.env.WISHPROOF_CAPTURE = 'full'
  const draw = async (edit) => {
    const dir = await project()
    t.after(() => rm(dir, { recursive: true, force: true }))
    const file = join(dir, 'wish', 'schematic.json')
    const schematic = JSON.parse(await readFile(file, 'utf8'))
    schematic.circuit.blocks = edit()
    await writeFile(file, JSON.stringify(schematic))
    const editor = fakeEditor()
    const result = await createDrcRunner({ editor })({ projectDir: dir, contract: await readContract(dir), data: clone(PLAN) })
    assert.equal(result.status, 'pass', result.note)
    return editor.calls.draw[0]
  }
  const refs = PLAN.components.map(({ ref }) => ref)
  const [last, ...others] = [...refs].reverse()
  const full = await draw(() => [{ name: '甲', refs: [last] }, { name: '乙', refs: others }])
  assert.deepEqual([full.film, full.components[0].ref, full.components[0].block, full.components.length], ['full', last, '甲', refs.length])
  const plain = await draw(() => [{ name: '甲', refs: [last] }])
  assert.deepEqual([plain.film, plain.components.length], [true, refs.length])
})

test('drc：同一版重画、这次没带回截图的，不留上一次的旧图，说明里写清楚', async (t) => {
  const dir = await project()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const draw = async drawn => createDrcRunner({ editor: fakeEditor({ drawn }) })({ projectDir: dir, contract: await readContract(dir), data: clone(PLAN) })
  assert.match((await draw({})).note, /截图在 wish\/pcb-r1\.png/u)
  const again = await draw({ png: undefined, pngError: '画完的数据太大' })
  assert.equal(again.status, 'pass')
  assert.match(again.note, /没有带回全图（画完的数据太大）/u)
  assert.doesNotMatch(again.note, /pcb-r1\.png/u)
  await assert.rejects(readFile(join(dir, 'wish', 'pcb-r1.png')), { code: 'ENOENT' })
})

test('drc：通过后落盘计划、DRC 结果和截图', async () => {
  const dir = await project()
  const editor = fakeEditor()
  const result = await createDrcRunner({ editor })({ projectDir: dir, contract: await readContract(dir), data: clone(PLAN) })
  assert.equal(result.status, 'pass')
  assert.equal(result.evidence, 'wish/drc-r1.json')
  const sent = editor.calls.draw[0]
  assert.deepEqual(sent.board, { width: 600, height: 500, inset: 12 })
  assert.deepEqual(sent.components.find(c => c.ref === 'C1').pads, [{ number: '1', x: 225, y: 137, net: 'MID' }, { number: '2', x: 225, y: 81, net: 'GND' }])
  assert.equal(sent.batches[0].lines.length, 4)
  const record = JSON.parse(await readFile(join(dir, 'wish', 'pcb.json'), 'utf8'))
  assert.deepEqual(record.plan, PLAN)
  assert.equal(JSON.parse(await readFile(join(dir, 'wish', 'drc-r1.json'), 'utf8')).drc.state, 'passed')
  assert.equal((await readFile(join(dir, 'wish', 'pcb-r1.png'))).toString(), 'png')
  assert.equal((await readFile(join(dir, 'wish', 'project-r1.epro2'))).toString(), 'PK-pcb')
  assert.equal(JSON.parse(await readFile(join(dir, 'wish', 'drc-r1.json'), 'utf8')).project_file, 'wish/project-r1.epro2')
  await rm(dir, { recursive: true, force: true })
})

test('drc：编辑器 DRC 有违规、有飞线、没保存、画到一半出错，都不算过', async () => {
  const cases = [
    [{ drc: { state: 'failed', totalCount: 2, failedItems: 0, groups: [], violations: [{ errorType: 'Clearance Error', obj1Type: 'Track', obj2Type: 'SMD Pad', position: { x: 1, y: 2 } }] } }, /2 项违规：Clearance Error（Track 与 SMD Pad）/u],
    [{ drc: { state: 'incomplete', totalCount: 0, failedItems: 1, groups: [], violations: [] } }, /结果不完整/u],
    [{ ratlines: { total: 1, items: [{ net: 'GND' }] } }, /1 条飞线没布通：GND/u],
    [{ saved: false }, /保存失败/u],
    [{ error: '走线和过孔：第 1 批提交失败', rolledBack: true }, /已回滚/u],
  ]
  for (const [drawn, expected] of cases) {
    const dir = await project()
    const result = await createDrcRunner({ editor: fakeEditor({ drawn }) })({ projectDir: dir, contract: await readContract(dir), data: clone(PLAN) })
    assert.equal(result.status, 'fail')
    assert.match(result.note, expected)
    // 存下了工程文件、账号信息又没清掉时，不通过的说明里也要写。
    assert.equal(/账号信息.*没有清掉/u.test(result.note), drawn.saved !== false && drawn.error === undefined)
    await rm(dir, { recursive: true, force: true })
  }
})

test('drc：编辑器连不上、不是两层板时 blocked', async () => {
  const dir = await project()
  const editor = fakeEditor({ methods: { async footprints() { throw new EdaError('没有打开的窗口') } } })
  assert.match((await createDrcRunner({ editor })({ projectDir: dir, contract: await readContract(dir) })).blocked, /没有打开的窗口/u)
  await rm(dir, { recursive: true, force: true })
  const six = await project(ITEMS.map(item => (item.id === 'MF1' ? { ...item, value: '6' } : item)))
  assert.match((await createDrcRunner({ editor: fakeEditor() })({ projectDir: six, contract: await readContract(six) })).blocked, /只做两层板和四层板/u)
  await rm(six, { recursive: true, force: true })
})

test('四层板：内层只铺平面不走线，两个内层都要铺；两层板不认内层', () => {
  const four = { layers: copperLayers(4) }
  assert.deepEqual(copperLayers(2), [1, 2])
  assert.deepEqual(four.layers, [1, 15, 16, 2])
  const planes = { ...PLAN, pours: [{ net: 'GND', layer: 15 }, { net: 'VIN', layer: 16 }] }
  assert.deepEqual(resolvePlan(planes, PARTS, NETS, four).problems, [])
  assert.deepEqual(resolvePlan(planes, PARTS, NETS, four).board.pours.map(pour => pour.layer), [15, 16])
  assert.match(resolvePlan(planes, PARTS, NETS).problems.join('；'), /pours\[0\] 的 layer 只能是 1、2/u)
  assert.match(resolvePlan({ ...PLAN, pours: [{ net: 'GND', layer: 15 }] }, PARTS, NETS, four).problems.join('；'), /内层 2（layer 16）要铺一整层平面/u)
  const inner = { ...planes, tracks: [...PLAN.tracks, { net: 'MID', layer: 15, width: 10, points: ['R1.2', 'R2.1'] }] }
  assert.match(resolvePlan(inner, PARTS, NETS, four).problems.join('；'), /四层板的两个内层整层做平面，不走线/u)
  assert.match(pcbInstructions(undefined, '', undefined, 'routing', 4), /给这块四层板布线[\s\S]*内层 1（15）铺 GND[\s\S]*四层板怎么读下面的规范/u)
  assert.doesNotMatch(pcbInstructions(undefined, '', undefined, 'routing'), /四层板/u)
})

test('geometry：读回的板没问题才过；断头线、飞线都拦下', async () => {
  const dir = await project()
  await writeFile(join(dir, 'wish', 'pcb.json'), JSON.stringify({ revision: 1, plan: PLAN }), 'utf8')
  const contract = await readContract(dir)
  const good = await createGeometryRunner({ editor: fakeEditor() })({ projectDir: dir, contract })
  assert.equal(good.status, 'pass')
  assert.equal(JSON.parse(await readFile(join(dir, 'wish', 'geometry-r1.json'), 'utf8')).checked.tracks, 4)

  const stub = rawFrom(PLAN)
  stub.copper.lines.push({ id: 'stub', net: 'MID', layer: 1, x1: 225, y1: 200, x2: 225, y2: 230, width: 10 })
  stub.ratlines = { total: 1, items: [{ net: 'GND' }] }
  const bad = await createGeometryRunner({ editor: fakeEditor({ read: stub }) })({ projectDir: dir, contract })
  assert.equal(bad.status, 'fail')
  const report = JSON.parse(await readFile(join(dir, 'wish', 'geometry-r1.json'), 'utf8'))
  assert.equal(report.counts.dangling, 1)
  assert.equal(report.counts.ratline, 1)
  await rm(dir, { recursive: true, force: true })
})

test('镀铜的安装孔走 drc 和 geometry：当成焊盘查间距和连通，走线能接，读回核对网络', async () => {
  const items = [...ITEMS, { id: 'M2', kind: 'mechanical', role: 'hole', source: 'user', text: '安装孔', value: '1mm @ (13.5,11)，焊盘 2mm，接 DIV' }]
  const dir = await project(items)
  const contract = await readContract(dir)
  const run = (editor, data, from = contract) => createDrcRunner({ editor })({ projectDir: dir, contract: from, data })
  const asked = await run(fakeEditor(), undefined)
  assert.deepEqual([asked.needs.fixed.holes[0].pad.id, asked.needs.fixed.holes[0].pad.net], ['WPH1.1', 'MID'], '原理图里叫 DIV，板上叫 MID')
  // 没有同网络的覆铜，不拉线就没布通
  assert.match((await run(fakeEditor(), clone(PLAN))).needs.rejected.join('；'), /网络 MID 没布通.*WPH1\.1/u)
  const plan = clone(PLAN)
  const [hx, hy] = [13.5 / 0.0254, 11 / 0.0254]
  plan.tracks.push({ net: 'MID', layer: 2, width: 10, points: ['WPH1.1', [hx, 270], [480, 270 - (hx - 480)], [225, 270 - (hx - 480)]] })
  plan.vias = [{ net: 'MID', x: 225, y: 270 - (hx - 480) }]
  plan.tracks.push({ net: 'MID', layer: 1, width: 10, points: [[225, 200], [225, 270 - (hx - 480)]] })
  const editor = fakeEditor({ drawn: { created: { lines: 9, vias: 1, pours: 2, holes: 1 } } })
  const good = await run(editor, clone(plan))
  assert.equal(good.status, 'pass', JSON.stringify(good.needs?.rejected ?? good.note))
  assert.match(good.note, /1 个安装孔（1 个镀铜、接网络）/u)
  const [hole] = editor.calls.draw[0].holes
  assert.deepEqual([hole.net, Math.round(hole.pad), Math.round(hole.diameter)], ['MID', 79, 39])
  assert.deepEqual(editor.calls.draw[0].keepouts, [])
  // 别的网络离焊盘太近
  const close = clone(plan)
  close.vias.push({ net: 'GND', x: hx - 45, y: hy })
  assert.match((await run(fakeEditor(), close)).needs.rejected.join('；'), /WPH1\.1（MID）间距/u)

  const geometry = async (change = {}) => {
    const raw = rawFrom(plan)
    const board = resolvePlan(plan, PARTS, NETS, { mounts: [{ id: 'WPH1.1', net: 'MID', layer: 12, x: hx, y: hy }] }).board
    raw.copper.lines = board.tracks.map((track, index) => ({ id: `l${index}`, net: track.net, layer: track.layer, x1: track.x1, y1: track.y1, x2: track.x2, y2: track.y2, width: track.width }))
    raw.copper.vias = board.vias.map((via, index) => ({ id: `v${index}`, net: via.net, x: via.x, y: via.y, hole: via.hole, diameter: via.diameter }))
    raw.copper.holes = [{ number: 'WPH1', x: hx, y: hy, diameter: hole.diameter, plated: true, net: 'MID', shape: ['ELLIPSE', 78.7, 78.7], ...change }]
    return createGeometryRunner({ editor: fakeEditor({ read: raw }) })({ projectDir: dir, contract })
  }
  const back = await geometry()
  assert.equal(back.status, 'pass', back.note)
  assert.match((await geometry({ net: 'GND' })).note, /接的是 GND，应接 MID/u)

  // 原理图里没有这个网络：停下来，不画
  const missing = { ...contract, items: { ...contract.items, M2: { ...contract.items.M2, value: '1mm @ (13.5,11)，焊盘 2mm，接 CHASSIS' } } }
  assert.match((await run(fakeEditor(), clone(plan), missing)).blocked, /要接 CHASSIS：原理图里没有网络 CHASSIS。原理图里有的网络：.*DIV/u)
  await rm(dir, { recursive: true, force: true })
})

test('异形板：外框、焊盘、走线、过孔、位号都按轮廓和开槽算', () => {
  const region = { outer: [[0, 0], [600, 0], [600, 300], [400, 300], [400, 500], [0, 500]], cutouts: [{ id: '开槽 M2 第 1 个', points: [[100, 100], [200, 100], [200, 140], [100, 140]] }] }
  const board = change => ({ width: 600, height: 500, region, comps: [], pads: [], tracks: [], vias: [], pours: [], ...change })
  const found = change => checkBoard(board(change)).map(issue => issue.kind).filter(kind => !['dangling', 'via_unused', 'open'].includes(kind))
  const comp = (x, y, extra) => ({ comps: [{ ref: 'R1', box: [x - 40, y - 20, x + 40, y + 20], ...extra }] })
  assert.deepEqual(found(comp(360, 400)), [], '贴着缺角的边')
  assert.deepEqual(found(comp(380, 400)), ['off_board'], '在外接矩形里、轮廓外')
  assert.deepEqual(found(comp(380, 400, { overhang: true })), [])
  assert.deepEqual(found(comp(150, 120)), [], '器件本体可以跨在开槽上')
  const pad = (x, y) => ({ pads: [{ id: 'R1.1', ref: 'R1', net: 'A', layer: 1, x, y, rot: 0, shape: 'RECT', w: 20, h: 20 }] })
  assert.deepEqual(found(pad(370, 400)), [])
  assert.deepEqual(found(pad(385, 400)), ['pad_edge'])
  assert.deepEqual(found(pad(215, 120)), ['slot_pad'])
  const via = (x, y) => ({ vias: [{ id: 'v', net: 'A', x, y, hole: 12, diameter: 24 }] })
  assert.ok(found(via(450, 400)).includes('via_edge'))
  assert.ok(found(via(150, 120)).includes('slot'))
  const track = (x1, y1, x2, y2) => ({ tracks: [{ id: 'tracks[0] 第 1 段', net: 'A', layer: 1, width: 10, x1, y1, x2, y2 }] })
  assert.ok(found(track(300, 400, 500, 200)).includes('track_edge'), '两头都在板内，中间从缺角外面穿过')
  assert.ok(!found(track(300, 400, 300, 200)).includes('track_edge'))
  assert.ok(found({ ...comp(300, 250), labels: [{ ref: 'R1', box: [150, 120, 250, 160], rotation: 0, size: 40, visible: true }] }).includes('label_off_board'), '位号压到开槽')
})

test('安装孔的避让圈：圆形的禁铺区按圆算；夹在板边和孔中间的细铜由契约定，不报', () => {
  const keepouts = [{ id: '安装孔 M2 第 1 个', circle: { x: 200, y: 200, r: 100 }, box: [100, 100, 300, 300] }]
  const board = change => ({ width: 600, height: 500, comps: [], pads: [], tracks: [], vias: [], pours: [], keepouts, ...change })
  const hit = change => checkBoard(board(change)).some(issue => issue.kind === 'keepout')
  const via = (x, y) => ({ vias: [{ id: 'v', net: 'A', x, y, hole: 12, diameter: 24 }] })
  assert.equal(hit(via(115, 115)), false, '在外接正方形的角上、圆外面')
  assert.equal(hit(via(140, 140)), true)
  assert.equal(hit({ tracks: [{ id: 'tracks[0] 第 1 段', net: 'A', layer: 1, width: 10, x1: 60, y1: 200, x2: 180, y2: 200 }] }), true)

  // 两大块铜之间只有 4 mil：旁边是走线时报，夹在板边和避让圈之间时不报
  const bar = (x0, x1) => [[x0, 16], [x0 + 80, 16], [x0 + 80, 16], [x1, 16], [x1 + 80, 16], [x1 + 80, 100], [x1, 100], [x1, 20], [x0 + 80, 20], [x0 + 80, 100], [x0, 100]]
  const necks = extra => checkPours({ width: 400, height: 300, comps: [], tracks: [], vias: [{ net: 'GND', x: 40, y: 60, diameter: 24 }], pads: [], slots: [], pours: [{ net: 'GND', layer: 1 }], fills: [{ layer: 1, net: 'GND', pieces: [[bar(16, 200)]], spokes: [] }], ...extra }).filter(issue => issue.kind === 'pour_neck').length
  assert.equal(necks({}), 1)
  assert.equal(necks({ keepouts: [{ id: '孔', circle: { x: 148, y: 72, r: 51 }, box: [97, 21, 199, 123] }] }), 0)
})

test('异形板的覆铜：离板边、开槽不够远报 pour_edge', () => {
  const region = { outer: [[0, 0], [300, 0], [300, 300], [0, 300]], cutouts: [{ id: '开槽 M2 第 1 个', points: [[100, 100], [200, 100], [200, 140], [100, 140]] }] }
  const check = contours => checkPours({ width: 300, height: 300, region, comps: [], tracks: [], vias: [], pads: [], slots: [], pours: [{ net: 'GND', layer: 1 }], fills: [{ layer: 1, net: 'GND', pieces: [contours], spokes: [] }] }).map(issue => issue.message)
  const outer = [[16, 16], [284, 16], [284, 284], [16, 284]]
  const hole = d => [[100 - d, 100 - d], [200 + d, 100 - d], [200 + d, 140 + d], [100 - d, 140 + d]]
  assert.deepEqual(check([outer, hole(14)]), [])
  assert.match(check([[[5, 16], ...outer.slice(1)], hole(14)])[0], /离板边只有 5 mil/u)
  assert.match(check([outer, hole(4)])[0], /离开槽 M2 第 1 个只有/u)
  assert.match(check([outer, hole(-4)])[0], /越过了开槽/u)
})

test('异形板走 drc 和 geometry：下发轮廓、画轮廓和开槽、记住画过的形状、读回对得上才过', async () => {
  // PLAN 的器件都离右上角远，倒掉这个角；开槽放在右下角的空处。
  const items = ITEMS.map(item => (item.id === 'M1' ? { ...item, value: '15.24x12.7mm，右上角圆角 2mm；开槽 2x2mm @ (12.5,2)' } : item))
  const dir = await project(items)
  const contract = await readContract(dir)
  const seen = []
  const editor = fakeEditor({ methods: { async outline(_, known) { seen.push(known); return undefined } }, drawn: { created: { lines: 4, vias: 0, pours: 2, cutouts: 1 } } })
  const run = data => createDrcRunner({ editor })({ projectDir: dir, contract, data })
  const asked = await run(undefined)
  assert.ok(asked.needs.outline.path.includes('ARC'))
  assert.equal(asked.needs.outline.cutouts[0].id, '开槽 M1 第 1 个')
  const good = await run(clone(PLAN))
  assert.equal(good.status, 'pass', JSON.stringify(good.needs?.rejected ?? good.note))
  assert.match(good.note, /异形板框和 1 个开槽/u)
  const { outline, cutouts } = editor.calls.draw[0].board
  assert.ok(outline.includes('ARC'))
  assert.equal(cutouts.length, 1)
  assert.equal(JSON.parse(await readFile(join(dir, 'wish', 'pcb.json'), 'utf8')).shapes.length, 1)
  // 契约改回矩形后重画：上次画的形状还在 known 里，认得出是程序画的
  const plainContract = { ...contract, items: { ...contract.items, M1: { ...contract.items.M1, value: '15.24x12.7mm' } } }
  await createDrcRunner({ editor })({ projectDir: dir, contract: plainContract, data: clone(PLAN) })
  assert.deepEqual(seen.at(-1).map(shape => shape.outer), [outline])
  assert.equal(JSON.parse(await readFile(join(dir, 'wish', 'pcb.json'), 'utf8')).shapes.length, 1)

  const geometry = async (change = () => {}) => {
    const raw = rawFrom(PLAN)
    raw.copper.polylines[0].source = outline
    raw.copper.cutouts = cutouts
    change(raw.copper)
    return createGeometryRunner({ editor: fakeEditor({ read: raw }) })({ projectDir: dir, contract })
  }
  assert.equal((await geometry()).status, 'pass')
  assert.match((await geometry((copper) => { copper.cutouts = [] })).note, /开槽 M1 第 1 个在板上没有/u)
  assert.match((await geometry((copper) => { copper.polylines[0].source = [0, 0, 'L', 600, 0, 600, 500, 0, 500, 0, 0] })).note, /形状不一样/u)
  // 程序画过的、契约要的都可以删；别的不行
  const existing = known => existingOutlineProblem({ lines: [], outlineArcs: 0, polylines: [{ layer: 11, source: outline }], cutouts }, known)
  assert.equal(existing([{ outer: outline, cutouts: [{ id: 'x', source: cutouts[0] }] }]), undefined)
  assert.match(existing([]), /开槽/u)
  await rm(dir, { recursive: true, force: true })
})

test('板框不是契约要的：画不出的 drc 不画；读回时外接尺寸对得上也报', async () => {
  const round = ITEMS.map(item => (item.id === 'M1' ? { ...item, value: '15.24x12.7mm，圆角 R20' } : item))
  const other = await project(round, { profile: false })
  const editor = fakeEditor()
  const refused = await createDrcRunner({ editor })({ projectDir: other, contract: await readContract(other), data: clone(PLAN) })
  assert.match(refused.blocked, /M1.*圆角或倒角太大.*板框的写法/u)
  assert.equal(editor.calls.draw.length, 0)
  await rm(other, { recursive: true, force: true })

  const dir = await project()
  await writeFile(join(dir, 'wish', 'pcb.json'), JSON.stringify({ revision: 1, plan: PLAN }), 'utf8')
  const contract = await readContract(dir)
  const check = async (change) => {
    const raw = rawFrom(PLAN)
    change(raw.copper)
    const result = await createGeometryRunner({ editor: fakeEditor({ read: raw }) })({ projectDir: dir, contract })
    assert.equal(result.status, 'fail')
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'wish', 'geometry-r1.json'), 'utf8')).counts, { outline_shape: 1 })
    return result.note
  }
  assert.match(await check((copper) => { copper.polylines[0].source = ['R', 0, 500, 600, 500, 0, 40] }), /板框带圆角（半径 40 mil）/u)
  assert.match(await check((copper) => { copper.polylines.push({ ...copper.polylines[0], id: 'slot' }) }), /有 2 条折线/u)
  assert.match(await check((copper) => { copper.outlineArcs = 2 }), /还有 2 段单独的直线或圆弧/u)
  assert.match(await check((copper) => { delete copper.polylines[0].source }), /读不到板框的形状/u)
  await rm(dir, { recursive: true, force: true })
})

test('drc：编辑器里已有用户画的异形板框时停下，不读封装、不画板；矩形的照常重画', async () => {
  const at = (copper) => existingOutlineProblem({ lines: [], outlineArcs: 0, polylines: [], ...copper })
  const lines = points => points.slice(1).map(([x2, y2], index) => ({ layer: 11, x1: points[index][0], y1: points[index][1], x2, y2 }))
  const rect = [[0, 0], [600, 0], [600, 500], [0, 500], [0, 0]]
  assert.equal(at({}), undefined, '还没有板框')
  assert.equal(at({ polylines: [{ layer: 11, source: ['R', 0, 500, 600, 500, 0, 0] }] }), undefined)
  assert.equal(at({ lines: lines(rect) }), undefined, '四段直线围成的矩形')
  assert.equal(at({ lines: [{ layer: 1, x1: 0, y1: 0, x2: 5, y2: 9 }] }), undefined, '别的层上的线不算')
  assert.match(at({ polylines: [{ layer: 11, source: ['CIRCLE', 0, 0, 300] }] }), /圆形/u)
  assert.match(at({ lines: lines([[0, 0], [500, 0], [600, 100], [600, 500], [0, 500], [0, 0]]) }), /不在外接矩形上/u)
  assert.match(at({ lines: lines(rect), outlineArcs: 1 }), /弧线/u)
  assert.match(at({ lines: lines(rect.slice(0, 2)) }), /围不成矩形/u)

  const dir = await project()
  let read = 0
  const editor = fakeEditor({ methods: { async outline() { return '板框是圆形' }, async footprints() { read += 1; return clone(PARTS) } } })
  const result = await createDrcRunner({ editor })({ projectDir: dir, contract: await readContract(dir), data: clone(PLAN) })
  assert.match(result.blocked, /已经有一个板框.*板框是圆形.*没有动它.*waived/u)
  assert.equal(read, 0)
  assert.equal(editor.calls.draw.length, 0)
  await rm(dir, { recursive: true, force: true })
})

test('安装孔和固定的连接器：说明里下发位置，摆放、画板、读回都核对', async () => {
  // PLAN 的 J1 在 (150, 330)、外框 y 258～445；孔放在右上角。
  const items = [...ITEMS, { id: 'M2', kind: 'mechanical', role: 'hole', source: 'user', text: '安装孔', value: '2mm @ (13,10.5)' }, { id: 'M3', kind: 'mechanical', role: 'place', source: 'user', text: '电源插座', value: '朝左，y=8.92mm' }]
  const dir = await project(items)
  const contract = await readContract(dir)
  const plan = clone(PLAN)
  plan.board.fixed = [{ constraint: 'M3', ref: 'J1', opening: 'left', because: '测试' }]
  const run = (editor, data) => createDrcRunner({ editor })({ projectDir: dir, contract, data })
  const asked = await run(fakeEditor(), undefined)
  assert.equal(asked.needs.fixed.holes.length, 1)
  assert.deepEqual([asked.needs.fixed.ports[0].constraint, asked.needs.fixed.ports[0].facing], ['M3', '朝左'])

  assert.match((await run(fakeEditor(), clone(PLAN))).needs.rejected.join('；'), /在 board.fixed 里写明/u)
  const swapped = clone(plan)
  swapped.board = { ...swapped.board, width: 500, height: 600 }
  assert.match((await run(fakeEditor(), swapped)).needs.rejected.join('；'), /长宽不能对调/u)
  const moved = clone(plan)
  moved.components[0].y += 30
  const off = (await run(fakeEditor(), moved)).needs
  assert.equal(off.stage, 'placement')
  assert.match(off.rejected.join('；'), /J1（契约 M3：朝左） 的中心 y/u)

  const editor = fakeEditor({ drawn: { created: { lines: 4, vias: 0, pours: 2, keepouts: 1, holes: 1 } } })
  const good = await run(editor, clone(plan))
  assert.equal(good.status, 'pass', JSON.stringify(good.needs?.rejected ?? good.note))
  assert.match(good.note, /1 个安装孔、固定位置的连接器（M3 对应 J1）/u)
  const [hole] = editor.calls.draw[0].holes
  assert.deepEqual([hole.number, Math.round(hole.x), Math.round(hole.y), Math.round(hole.diameter)], ['WPH1', 512, 413, 79])
  assert.equal(editor.calls.draw[0].keepouts.length, 1)
  assert.match((await run(fakeEditor(), clone(plan))).note, /1 个安装孔，编辑器里只画出 0 个/u)

  // 读回：孔对得上才过；少了、器件挪了都报
  const geometry = async (change) => {
    const raw = rawFrom(plan, [1000, -200])
    // 编辑器会把器件自己的通孔焊盘也一起返回，不能当成多出来的孔
    const own = raw.components.flatMap(component => component.pads).filter(pad => pad.hole).map(pad => ({ number: pad.number, x: pad.x, y: pad.y, diameter: 30, plated: true }))
    assert.ok(own.length > 0)
    raw.copper.holes = [...own, { number: 'WPH1', x: hole.x + 1000, y: hole.y - 200, diameter: hole.diameter, plated: false }]
    change(raw)
    return createGeometryRunner({ editor: fakeEditor({ read: raw }) })({ projectDir: dir, contract })
  }
  const back = await geometry(() => {})
  assert.equal(back.status, 'pass', back.note)
  assert.match(back.note, /固定的位置都对得上：1 个安装孔/u)
  assert.match((await geometry((raw) => { raw.copper.holes = [] })).note, /在板上没有/u)
  await rm(dir, { recursive: true, force: true })
})

test('geometry：没过 drc 时 blocked', async () => {
  const dir = await project()
  assert.match((await createGeometryRunner({ editor: fakeEditor() })({ projectDir: dir, contract: await readContract(dir) })).blocked, /先过 drc/u)
  await rm(dir, { recursive: true, force: true })
})

test('run：drc 要数据时停下，交回后接着往下走；没有执行器的闸门先问用户', async () => {
  const dir = await project()
  const editor = fakeEditor()
  const pass = gate => async () => ({ status: 'pass', evidence: `${gate} ok` })
  const runners = { budget: pass('budget'), core: pass('core'), selection: pass('selection'), erc: pass('erc'), netlist: pass('netlist'), module: pass('module'), integration: pass('integration'), review: pass('review'), drc: createDrcRunner({ editor }) }
  const first = await runWish({ project_dir: dir, runners })
  assert.equal(first.state, 'needs_data')
  assert.equal(first.gate, 'drc')
  const second = await runWish({ project_dir: dir, data: { drc: clone(PLAN) }, runners })
  assert.equal(second.state, 'blocked')
  assert.equal(second.gate, 'geometry')
  // 没自动化的闸门：标明 manual，并要求先问用户。
  assert.equal(second.manual, true)
  assert.match(second.hint, /问用户要不要由你手工核对 geometry/u)
  assert.equal(second.gates.find(gate => gate.gate === 'drc').manual, undefined, '程序核对的闸门不标手工')
  const gates = Object.fromEntries(second.gates.map(gate => [gate.gate, gate.state]))
  assert.equal(gates.drc, 'pass')
  const done = await runWish({ project_dir: dir, runners: { ...runners, geometry: createGeometryRunner({ editor }) } })
  assert.deepEqual([done.state, done.passed.map(item => item.gate)], ['done', ['geometry']])
  await rm(dir, { recursive: true, force: true })
})

// ---------- 孔环、去耦电容、覆铜填充 ----------

test('过孔环宽小于 6 mil（0.15 mm）不行', () => {
  const plan = clone(PLAN)
  plan.vias = [{ net: 'GND', x: 450, y: 300, diameter: 22 }]
  assert.ok(kinds(plan).includes('via_size'))
  plan.vias[0].diameter = 24
  assert.ok(!kinds(plan).includes('via_size'))
})

const pad = (ref, number, net, x, y) => ({ id: `${ref}.${number}`, ref, number, net, layer: 1, x, y, rot: 0, shape: 'RECT', w: 20, h: 20, hole: false })
const decap = (capX) => checkBoard({
  width: 1000, height: 600, comps: [], tracks: [], vias: [], pours: [],
  pads: [pad('U1', '1', 'VCC', 100, 100), pad('U1', '4', 'VCC', 100, 250), pad('U1', '2', 'GND', 100, 150), pad('U1', '3', 'SIG', 100, 200), pad('U2', '1', 'VBAT', 600, 300), pad('C1', '1', 'VCC', capX, 250), pad('C1', '2', 'GND', capX + 56, 250)],
}, { nets: { VCC: { kind: 'power' }, VBAT: { kind: 'power' }, GND: { kind: 'ground' }, SIG: { kind: 'signal' } } }).filter(issue => issue.kind === 'decap_far')

test('去耦电容：离芯片同网络的电源脚超过 200 mil 报出来；网络上没有电容的不管', () => {
  assert.deepEqual(decap(250), []) // 离 U1.4 150 mil
  const far = decap(400)
  assert.equal(far.length, 1)
  assert.match(far[0].message, /U1 的电源 VCC.*C1.*U1\.4.*300 mil/u)
})

test('覆铜轮廓：圆弧角为正是逆时针', () => {
  const points = contourPoints([12, 46, 'L', 10, 46, 'ARC', 180, 10, 38, 'L', 12, 38, 'ARC', 180, 12, 46])
  const xs = points.map(point => point[0])
  assert.ok(Math.abs(Math.min(...xs) - 6) < 0.01) // 左边的半圆朝左鼓
  assert.ok(Math.abs(Math.max(...xs) - 16) < 0.01)
  assert.equal(contourPoints([0, 0, 'C', 1, 1, 2, 2, 3, 3]), undefined)
})

const poured = (pieces, vias = [{ net: 'GND', x: 70, y: 70, hole: 12, diameter: 24, id: 'v0' }]) => checkPours({
  width: 400, height: 300, comps: [], pads: [], tracks: [], vias,
  pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }],
  fills: [{ layer: 1, net: 'GND', pieces, spokes: [] }, { layer: 2, net: 'GND', pieces: [[[[16, 16], [384, 16], [384, 284], [16, 284]]]], spokes: [] }],
}).map(issue => issue.kind)
const dumbbell = (from, to) => [[[20, 20], [120, 20], [120, from], [160, from], [160, 20], [260, 20], [260, 120], [160, 120], [160, to], [120, to], [120, 120], [20, 120]]]

test('覆铜：两大块只靠细铜条连着是细颈，够宽就不算', () => {
  assert.deepEqual(poured([dumbbell(68, 72)]), ['pour_neck'])
  assert.deepEqual(poured([dumbbell(60, 80)]), [])
})

test('覆铜细颈：退回里写出夹着它的是哪两样东西', () => {
  const board = {
    width: 400, height: 300, comps: [], pads: [],
    tracks: [
      { net: 'VIN', layer: 1, width: 10, x1: 125, y1: 60, x2: 155, y2: 60, id: 't0' },
      { net: 'SIG', layer: 1, width: 10, x1: 125, y1: 80, x2: 155, y2: 80, id: 't1' },
      { net: 'SIG', layer: 2, width: 10, x1: 125, y1: 72, x2: 155, y2: 72, id: 't2' }, // 另一层的不算
    ],
    vias: [{ net: 'GND', x: 70, y: 70, hole: 12, diameter: 24, id: 'v0' }],
    pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }],
    fills: [{ layer: 1, net: 'GND', pieces: [dumbbell(68, 72)], spokes: [] }, { layer: 2, net: 'GND', pieces: [[[[16, 16], [384, 16], [384, 284], [16, 284]]]], spokes: [] }],
  }
  const [neck] = checkPours(board)
  assert.equal(neck.kind, 'pour_neck')
  assert.deepEqual(neck.between.map(side => side.what).sort(), ['SIG 走线 (125, 80) → (155, 80)', 'VIN 走线 (125, 60) → (155, 60)'])
  assert.match(neck.message, /夹着它的是 .*走线.* 和 .*走线/u)
  // 旁边什么都没有时不硬凑。
  assert.deepEqual(neckSides({ ...board, tracks: [] }, board.pours[0], 140, 150), [])
  assert.deepEqual(neckSides({ ...board, tracks: [] }, board.pours[0], 20, 150).map(side => side.what), ['左板边'])
})

test('覆铜细颈：夹在同一个器件两个焊盘中间的不算，封装定死改不了；两个器件之间的照样报', () => {
  const pad = (id, y) => ({ id, ref: id.split('.')[0], net: 'SIG', layer: 1, x: 140, y, rot: 0, shape: 'RECT', w: 30, h: 10 })
  const necks = (a, b) => checkPours({ width: 400, height: 300, comps: [], tracks: [], vias: [{ net: 'GND', x: 70, y: 70, hole: 12, diameter: 24, id: 'v0' }], pads: [pad(a, 60), pad(b, 80)], pours: [{ net: 'GND', layer: 1 }], fills: [{ layer: 1, net: 'GND', pieces: [dumbbell(68, 72)], spokes: [] }] }).filter(issue => issue.kind === 'pour_neck')
  assert.deepEqual(necks('J1.1', 'J1.3'), [])
  const [neck] = necks('J1.1', 'R2.1')
  assert.deepEqual(Object.keys(neck.between[0]), ['what', 'gap'])
})

test('drc：走线碎成一串小弯时退回，拉直好的写成文件，直接交它就过', async () => {
  const dir = await project()
  const plan = clone(PLAN)
  const zigzag = [0, 1, 2].flatMap(i => [[198 + 6 * i, 200], [199 + 6 * i, 201], [201 + 6 * i, 201], [202 + 6 * i, 200]])
  plan.tracks[0].points = ['R1.2', ...zigzag, 'R2.1']
  const editor = fakeEditor()
  const run = async (data, check = true) => createDrcRunner({ editor })({ projectDir: dir, contract: await readContract(dir), data, check })
  const back = await run(plan)
  assert.match(back.needs.rejected.join(), /走线太碎：\d+ 段里有 1\d 段是多余的小弯.*wish\/pcb-tidy\.json/u)
  const { drc } = JSON.parse(await readFile(join(dir, 'wish', 'pcb-tidy.json'), 'utf8'))
  assert.deepEqual(drc.tracks[0].points, ['R1.2', 'R2.1'])
  assert.deepEqual(drc.currents, PLAN.currents, '别的照原样带着')
  assert.equal((await run({ ...pickPlacement(plan), ...drc })).checked.stage, 'routing')
  assert.equal((await run(PLAN)).checked.stage, 'routing', '本来就直的不管')
  assert.equal(editor.calls.draw.length, 0)
})

test('drc：覆铜有问题时把读回的填充存下来', async () => {
  const dir = await project()
  const raw = rawFrom(PLAN)
  raw.copper.fills = []
  const result = await createDrcRunner({ editor: fakeEditor({ drawn: { components: raw.components, copper: raw.copper } }) })({ projectDir: dir, contract: await readContract(dir), data: clone(PLAN) })
  assert.equal(result.status, 'fail')
  assert.match(result.note, /没有填充.*wish\/pour-r1\.json/u)
  const saved = JSON.parse(await readFile(join(dir, 'wish', 'pour-r1.json'), 'utf8'))
  assert.deepEqual(saved.board, { width: 600, height: 500 })
  assert.deepEqual(saved.fills.map(fill => fill.layer), [1, 2])
  assert.equal(saved.issues[0].kind, 'pour_empty')
  await rm(dir, { recursive: true, force: true })
})

test('覆铜：没有过孔接到另一层的一块是孤岛；没有填充也报', () => {
  const left = [[[20, 20], [120, 20], [120, 120], [20, 120]]]
  const right = [[[160, 20], [260, 20], [260, 120], [160, 120]]]
  assert.deepEqual(poured([left, right]), ['pour_island'])
  assert.deepEqual(poured([left, right], [{ net: 'GND', x: 70, y: 70, hole: 12, diameter: 24, id: 'v0' }, { net: 'GND', x: 210, y: 70, hole: 12, diameter: 24, id: 'v1' }]), [])
  assert.deepEqual(poured([]), ['pour_empty'])
})

test('读回：覆铜填充按 10 mil 一个单位换算，辐条另算；geometry 查到没填充就不过', async () => {
  const raw = rawFrom(PLAN)
  raw.copper.fills = [
    { pour: 'p0', layer: 1, solid: true, width: 0, source: [1.6, 1.6, 'L', 58.4, 1.6, 58.4, 48.4, 1.6, 48.4] },
    { pour: 'p0', layer: 1, solid: false, width: 1, source: [11.1, 33, 'L', 11.1, 36] },
    { pour: 'p1', layer: 2, solid: true, width: 0, source: [[1.6, 1.6, 'L', 58.4, 1.6, 58.4, 48.4, 1.6, 48.4], ['CIRCLE', 30, 30, 2]] },
  ]
  const board = toBoard(raw)
  assert.deepEqual(board.fills[0].pieces[0][0][1], [584, 16])
  assert.deepEqual(board.fills[0].spokes, [{ x1: 111, y1: 330, x2: 111, y2: 360, width: 10 }])
  assert.equal(board.fills[1].pieces[0].length, 2)
  assert.deepEqual(board.fillProblems, [])

  const dir = await project()
  const contract = await readContract(dir)
  await createDrcRunner({ editor: fakeEditor() })({ projectDir: dir, contract, data: clone(PLAN) })
  const empty = rawFrom(PLAN)
  empty.copper.fills = []
  const result = await createGeometryRunner({ editor: fakeEditor({ read: empty }) })({ projectDir: dir, contract })
  assert.equal(result.status, 'fail')
  assert.match(result.note, /没有填充/u)
  await rm(dir, { recursive: true, force: true })
})

test('布局布线规范：取规范一节的全文；文件没有这一节时 drc 报 blocked', async () => {
  const guide = loadPcbGuide()
  assert.match(guide, /^只做到连通/u)
  assert.match(guide, /看截图复查/u)
  const dir = await project()
  const other = join(dir, 'guide.md')
  await writeFile(other, '# 别的\n\n## 布局布线规范\n\n只走顶层。\n\n## 附录\n\n不要这段\n', 'utf8')
  assert.equal(loadPcbGuide(other), '只走顶层。')
  await writeFile(other, '# 空的\n', 'utf8')
  process.env.WISHPROOF_PCB_GUIDE = other
  try {
    assert.match((await createDrcRunner({ editor: fakeEditor() })({ projectDir: dir, contract: await readContract(dir) })).blocked, /没有.*布局布线规范/u)
  } finally {
    delete process.env.WISHPROOF_PCB_GUIDE
  }
  await rm(dir, { recursive: true, force: true })
})

test('板型：按原理图和封装判定板上有哪几类电路，规范只留适用的小节', () => {
  const parts = {
    J1: { ref: 'J1', footprint: 'USB-C_SMD-TYPE-C-31-M-12', pads: [{ number: '1', net: 'VBUS', w: 20, h: 40 }, { number: '2', net: '$1N5', w: 20, h: 40 }] },
    U1: { ref: 'U1', footprint: 'MSOP-8-EP', pads: [{ number: '9', net: 'GND', w: 70, h: 60 }] },
    U2: { ref: 'U2', footprint: 'SOIC-8', pads: [{ number: '1', net: 'GND', w: 20, h: 60 }] },
    Y1: { ref: 'Y1', footprint: 'SMD3225', pads: [{ number: '1', net: 'XI', w: 40, h: 40 }] },
  }
  const profile = boardProfile(parts, { VBUS: { kind: 'power' }, GND: { kind: 'ground' }, XI: { kind: 'signal' }, $1N5: { kind: 'signal', schematic: 'USB_DP' } })
  assert.deepEqual(profile.features.map(feature => feature.key), ['typec', 'usb_data', 'crystal', 'thermal'])
  assert.match(profile.name, /^含受控阻抗接口的两层板/u)
  assert.match(profile.notes[0], /USB 数据线.*由用户决定/u)
  assert.equal(profile.features.find(feature => feature.key === 'thermal').because, 'U1')
  assert.deepEqual(profile.absent.map(feature => feature.key), ['can', 'rf', 'esd', 'switcher'])

  const guide = loadPcbGuide()
  const text = guideFor(guide, profile)
  assert.match(text, /### 晶振/u)
  assert.match(text, /### USB 数据线/u)
  assert.ok(!/### 开关电源|### CAN|\[[a-z_]+\]/u.test(text))
  assert.match(text, /### 一、布局/u)
  assert.match(text, /### 五、交回之前自查/u)
  // 规范文件里每个按类型下发的小节，类型名都是程序认识的。
  const tags = [...guide.matchAll(/^### \[([a-z_]+)\] /gmu)].map(match => match[1])
  assert.deepEqual(tags.sort(), ['can', 'crystal', 'esd', 'rf', 'switcher', 'thermal', 'typec', 'usb_data'])
  assert.match(pcbInstructions(undefined, guide, profile), /判定依据：Type-C 接口——J1/u)
})

test('板型：Agent 先交板型，程序核对后固定；没定板型不收布局，同一版里不能改', async () => {
  const dir = await project(ITEMS, { profile: false })
  const contract = await readContract(dir)
  const run = createDrcRunner({ editor: fakeEditor() })
  const first = await run({ projectDir: dir, contract })
  assert.equal(first.needs.stage, 'profile')
  assert.deepEqual(first.needs.types.map(type => type.key), ['typec', 'usb_data', 'can', 'rf', 'esd', 'crystal', 'switcher', 'thermal'])
  assert.deepEqual(first.needs.hints, []) // 程序粗看的结果只是参考
  assert.equal(first.needs.parts.find(part => part.ref === 'R1').pads, '1:VIN 2:DIV')
  assert.equal(first.needs.instructions.includes('布局布线规范'), false)

  // 没定板型就交布局：不收。
  const early = await run({ projectDir: dir, contract, data: clone(PLAN) })
  assert.equal(early.needs.stage, 'profile')
  assert.match(early.needs.rejected[0], /还没有定板型/u)

  // 写法不对、依据里没有板上的位号或网络：退回。
  const bad = await run({ projectDir: dir, contract, data: { profile: { features: [{ key: 'ddr', because: 'U1' }, { key: 'thermal', because: '看起来会热' }] } } })
  assert.equal(bad.needs.stage, 'profile')
  assert.match(bad.needs.rejected[0], /"ddr" 不是认识的电路类型/u)
  assert.match(bad.needs.rejected[1], /依据要写出板上的位号或网络名/u)

  // 程序没看出来的类型，Agent 判断有就算有。
  const good = await run({ projectDir: dir, contract, data: { profile: { features: [{ key: 'thermal', because: 'J1 走 3 A，靠焊盘周围的铜皮散热' }] } } })
  assert.equal(good.needs.stage, 'placement')
  assert.equal(good.needs.profile.name, '低速两层板（带散热焊盘的芯片）')
  assert.match(good.needs.hint, /板型已固定/u)
  assert.match(good.needs.instructions, /### 带散热焊盘的芯片/u)
  assert.ok(!/### 晶振/u.test(good.needs.instructions))
  const saved = JSON.parse(await readFile(join(dir, 'wish', 'pcb-profile.json'), 'utf8'))
  assert.equal(saved.revision, 1)
  assert.deepEqual(saved.profile.features, [{ key: 'thermal', title: '带散热焊盘的芯片', because: 'J1 走 3 A，靠焊盘周围的铜皮散热' }])

  // 固定之后同一版里再交板型：不收，板型不变。
  const again = await run({ projectDir: dir, contract, data: { profile: { features: [] } } })
  assert.match(again.needs.rejected[0], /已在第 1 版固定.*contract revise/u)
  assert.equal(JSON.parse(await readFile(join(dir, 'wish', 'pcb-profile.json'), 'utf8')).profile.features.length, 1)

  // 布局计划照常收，板型记进 pcb.json。
  const drawn = await run({ projectDir: dir, contract, data: clone(PLAN) })
  assert.equal(drawn.status, 'pass')
  assert.equal(JSON.parse(await readFile(join(dir, 'wish', 'pcb.json'), 'utf8')).profile.name, '低速两层板（带散热焊盘的芯片）')
  await rm(dir, { recursive: true, force: true })
})

test('板型：改版后器件和网络没变就沿用，可以重新交；变了就重新判断', async () => {
  const dir = await project()
  await runLedger('revise', { project_dir: dir, reason: '改线宽', affects: ['drc', 'geometry'] })
  const contract = await readContract(dir)
  const kept = await createDrcRunner({ editor: fakeEditor() })({ projectDir: dir, contract })
  assert.equal(kept.needs.stage, 'placement')
  const carried = JSON.parse(await readFile(join(dir, 'wish', 'pcb-profile.json'), 'utf8'))
  assert.equal(carried.revision, contract.revision)
  assert.equal(carried.carried, 1)

  // 沿用来的板型在新版本里可以重新判断一次，之后又固定。
  const run = createDrcRunner({ editor: fakeEditor() })
  const redo = await run({ projectDir: dir, contract, data: { profile: { features: [{ key: 'thermal', because: 'J1 发热' }] } } })
  assert.equal(redo.needs.profile.features.length, 1)
  assert.match((await run({ projectDir: dir, contract, data: { profile: { features: [] } } })).needs.rejected[0], /不能在同一版里改/u)

  const changed = clone(PARTS)
  changed.C1.footprint = '0805'
  const asked = await createDrcRunner({ editor: fakeEditor({ methods: { async footprints() { return changed } } }) })({ projectDir: dir, contract })
  assert.equal(asked.needs.stage, 'profile')
  assert.match(asked.needs.previous.note, /重新判断/u)
  await rm(dir, { recursive: true, force: true })
})

// ---------- 位号丝印 ----------

// 四个位号在字高 45 时都长 41（和板上量到的 R1 一样），文字框 41 × 45。
const LABELLED = Object.fromEntries(Object.entries(PARTS).map(([ref, part]) => [ref, { ...part, label: { text: ref, size: 45, length: 41 } }]))
// J1 的位号在它上方，R1、R2 排成一排、位号都在下方，C1 的在右边，都离外框 2 mil。
const LABELS = { J1: { x: 150, y: 469.5 }, R1: { x: 150, y: 146.5 }, R2: { x: 300, y: 146.5 }, C1: { x: 276.5, y: 100 } }
const labelledPlan = (labels = {}, extra = {}) => ({
  ...clone(PLAN),
  components: PLAN.components.map(component => ({ ...component, ...({ ...LABELS, ...labels }[component.ref] ? { label: { size: 45, ...{ ...LABELS, ...labels }[component.ref] } } : {}) })),
  ...extra,
})
const labelKinds = (plan) => {
  const { board, problems } = resolvePlan(plan, LABELLED, NETS)
  assert.deepEqual(problems, [])
  return checkBoard(board, { nets: NETS }).map(issue => issue.kind).filter(kind => kind.startsWith('label_')).sort()
}

test('位号丝印：换字高后的长度按实测的关系估', () => {
  // V4.1.140 从 Gerber 量的：字号 40、45、60 印出来高 0.72、0.79、1.0 mm。
  assert.deepEqual([40, 45, 60].map(size => printedHeight(size).toFixed(2)), ['0.72', '0.79', '1.00'])
  // V4.1.126 实测：R1 字高 45 时长 41，字高 32 时长 31.4。
  assert.ok(Math.abs(labelLength({ size: 45, length: 41 }, 32) - 31.4) < 0.2)
  assert.equal(labelLength({ size: 45, length: 41 }, 45), 41)
})

test('位号丝印：放好了不报；没写 label 的留给程序放，没放的报出来', () => {
  assert.deepEqual(labelKinds(labelledPlan()), [])
  assert.deepEqual(labelKinds({ ...labelledPlan(), components: PLAN.components }), Array(4).fill('label_missing'))
  assert.equal(resolvePlan(labelledPlan({ R1: 'R1' }), LABELLED, NETS).problems.length, 1, '写得不对的退回')
  // 封装里没有位号尺寸（老工程、假编辑器）时不放，也不查。
  assert.deepEqual(resolvePlan(PLAN, PARTS, NETS).problems, [])
})

test('位号丝印：倒字、字太小、出板、压焊盘和器件、压过孔、互相重叠、离得远都报', () => {
  assert.deepEqual(labelKinds(labelledPlan({ R2: { ...LABELS.R2, rotation: 180 } })), ['label_direction'])
  assert.deepEqual(labelKinds(labelledPlan({ R2: { ...LABELS.R2, size: 30 } })), ['label_size'])
  assert.deepEqual(labelKinds(labelledPlan({ J1: { x: 150, y: 485 } })), ['label_off_board'])
  // 压在自己器件上：既压焊盘又压外框。
  assert.deepEqual(labelKinds(labelledPlan({ R1: { x: 150, y: 200 } })), ['label_on_body', 'label_on_pad'])
  // R2 的位号挪到 C1 的位号上：叠在一起，离 R2 太远，也和同排的 R1 对不齐。
  assert.deepEqual(labelKinds(labelledPlan({ R2: { x: 280, y: 100 } })), ['label_far', 'label_overlap', 'label_row_align'])
  assert.deepEqual(labelKinds(labelledPlan({}, { vias: [{ net: 'GND', x: 276.5, y: 100 }] })), ['label_on_via'])
  // 竖写（90）是允许的。
  assert.deepEqual(labelKinds(labelledPlan({ C1: { x: 278.5, y: 100, rotation: 90 } })), [])
})

test('位号丝印：读回的位号按实际的文字框查；drc 把位置交给编辑器', async () => {
  const raw = rawFrom(PLAN)
  const boxes = { J1: [129.5, 447, 170.5, 492], R1: [129.5, 124, 170.5, 169], R2: [279.5, 124, 320.5, 169], C1: [256, 77.5, 297, 122.5] }
  for (const component of raw.components) {
    const [minX, minY, maxX, maxY] = boxes[component.ref]
    component.label = { id: `a-${component.ref}`, text: component.ref, layer: 3, rotation: 0, size: 45, width: 6, visible: true, bbox: { minX, minY, maxX, maxY } }
  }
  assert.deepEqual(toParts(raw.components).R1.label, { text: 'R1', size: 45, length: 41 })
  const kinds = board => checkBoard(board, { nets: NETS }).map(issue => issue.kind).filter(kind => kind.startsWith('label_'))
  assert.deepEqual(kinds(toBoard(raw)), [])
  // 编辑器默认把位号跟着器件转：-90 就是倒着的；不显示的算没有。
  raw.components[2].label.rotation = -90
  raw.components[3].label.visible = false
  assert.deepEqual(kinds(toBoard(raw)).sort(), ['label_direction', 'label_missing'])

  const dir = await project()
  const editor = fakeEditor({ methods: { async footprints() { return clone(LABELLED) } } })
  const asked = await createDrcRunner({ editor })({ projectDir: dir, contract: await readContract(dir) })
  assert.deepEqual(asked.needs.parts.find(part => part.ref === 'R1').label, { text: 'R1', length: 52 }, '按缺省字号 60 给长度')
  assert.match(asked.needs.instructions, /位号丝印/u)
  const rejected = await createDrcRunner({ editor })({ projectDir: dir, contract: await readContract(dir), data: labelledPlan({ R1: { x: 150, y: 200 } }) })
  assert.ok(rejected.needs.rejected.some(message => /R1 的位号丝印.*压到焊盘/u.test(message)))
  const result = await createDrcRunner({ editor })({ projectDir: dir, contract: await readContract(dir), data: labelledPlan() })
  assert.equal(result.status, 'pass')
  assert.match(result.note, /4 处丝印文字印出来不到 1 mm（J1（45）、.*，最小约 0\.79 mm/u)
  assert.deepEqual(editor.calls.draw[0].components.find(component => component.ref === 'R2').label, { x: 300, y: 146.5, rotation: 0, size: 45 })
  await rm(dir, { recursive: true, force: true })
})

test('位号丝印：不写 label 时由程序放；存档里带记号，再交时不当成指定的位置', async () => {
  const dir = await project()
  const editor = fakeEditor({ methods: { async footprints() { return clone(LABELLED) } } })
  const run = async data => createDrcRunner({ editor })({ projectDir: dir, contract: await readContract(dir), data })
  const read = async file => JSON.parse(await readFile(join(dir, 'wish', file), 'utf8'))
  const { board, components, ...routing } = clone(PLAN)

  const placed = await run({ board, components })
  assert.equal(placed.needs.stage, 'routing')
  assert.match(placed.needs.hint, /程序放了 4 个位号丝印/u)
  assert.ok((await read('pcb-placement.json')).components.every(item => item.label === undefined), '固定的摆放里只记 Agent 定的')

  const result = await run(routing)
  assert.equal(result.status, 'pass')
  const drawn = editor.calls.draw[0].components
  assert.ok(drawn.every(item => Object.keys(item.label).join() === 'x,y,rotation,size'))
  const stored = (await read('pcb.json')).plan.components
  assert.deepEqual(stored.map(({ label: { auto, ...label } }) => label), drawn.map(item => item.label), '存档和画的一样')
  assert.ok(stored.every(item => item.label.auto === true))

  // 上一版发回来时不带程序放的；连同 auto 一起交回来也重新放，不当成指定的。
  const again = await run(undefined)
  assert.deepEqual(again.needs.previous.tracks, PLAN.tracks, '摆放没变，上一版的走线还发')
  await rm(join(dir, 'wish', 'pcb-placement.json'))
  assert.ok((await run(undefined)).needs.previous.components.every(item => item.label === undefined))
  const moved = stored.map(item => (item.ref === 'C1' ? { ...item, y: 90 } : item))
  assert.equal((await run({ board, components: moved })).needs.stage, 'routing')

  const kept = await read('pcb-placement.json')
  assert.ok(kept.components.every(item => item.label === undefined), '交回来带 auto 的不固定下来')

  // 旧工程的计划里位号是 Agent 写的：去掉以后器件没动，上一版的走线照样能接着用。
  const old = await read('pcb.json')
  old.plan.components = old.plan.components.map(({ label: { auto, ...label }, ...item }) => ({ ...item, label }))
  await writeFile(join(dir, 'wish', 'pcb.json'), JSON.stringify(old))
  assert.deepEqual((await run({ board, components })).needs.previous.tracks, PLAN.tracks)
  await rm(dir, { recursive: true, force: true })
})

test('位号丝印：放不下在摆放这一步就退回，不固定摆放；缩小了的点名', async () => {
  const dir = await project()
  let length = 700
  const editor = fakeEditor({ methods: { async footprints() { const parts = clone(LABELLED); parts.C1.label.length = length; return parts } } })
  const run = async (data, check) => createDrcRunner({ editor })({ projectDir: dir, contract: await readContract(dir), data, check })
  const { board, components, ...routing } = clone(PLAN)
  const stuck = await run({ board, components })
  assert.equal(stuck.needs.stage, 'placement')
  assert.match(stuck.needs.rejected[0], /^C1 的位号找不到地方放/u)
  await assert.rejects(readFile(join(dir, 'wish', 'pcb-placement.json')))
  // C1 的位号很长，60 放不下：摆放时、连走线一起预检时、画完都写明是它。
  length = 300
  assert.match((await run({ board, components })).needs.hint, /程序放了 4 个位号丝印，.*字号 \d\d/u)
  assert.match((await run({ board, components, ...routing }, true)).checked.note, /程序放了 4 个位号丝印，.*字号 \d\d/u)
  assert.match((await run(routing)).note, /印出来不到 1 mm（.*C1（\d\d）/u)
  await rm(dir, { recursive: true, force: true })
})

test('位号丝印：放不下的要用户同意才不印；不印的在编辑器里隐藏、另出位号图，读回和以后再画都对得上', async () => {
  const dir = await project()
  // C1 的位号长得哪里都放不下。
  const labelled = () => { const parts = clone(LABELLED); parts.C1.label.length = 700; return parts }
  let parts = labelled()
  const editor = fakeEditor({ methods: { async footprints() { return clone(parts) } } })
  const run = async (data, check) => createDrcRunner({ editor })({ projectDir: dir, contract: await readContract(dir), data, check })
  const { board, components, ...routing } = clone(PLAN)

  const refused = (await run({ board, components })).needs.rejected
  assert.match(refused[0], /^C1 的位号找不到地方放/u)
  assert.match(refused.at(-1), /由用户选：加大板子、改成两面放，或者这些位号不印.*"source":"user".*放不下的可以不印/u)
  // Agent 自己写不印不算数，也不能用假设代替。
  assert.equal((await run({ board, components: components.map(item => (item.ref === 'C1' ? { ...item, label: { hidden: true } } : item)) })).needs.stage, 'placement')
  await runLedger('upsert', { project_dir: dir, items: [{ id: 'MF9', kind: 'manufacturing', role: 'labels', source: 'user', text: '位号丝印', value: 'R1 放不下可以不印' }] })
  assert.match((await run({ board, components })).needs.rejected.at(-1), /契约 MF9 已经同意了一部分，不包括这几个/u)
  await runLedger('upsert', { project_dir: dir, items: [{ id: 'MF9', kind: 'manufacturing', role: 'other', source: 'user', text: '位号丝印', value: '必须全部印，不允许省略' }] })
  assert.match((await run({ board, components })).needs.rejected.at(-1), /契约 MF9 提到了位号不印，但写法程序认不准，当作没同意/u)

  await runLedger('upsert', { project_dir: dir, items: [{ id: 'MF9', kind: 'manufacturing', role: 'labels', source: 'user', text: '位号丝印', value: '放不下的可以不印' }] })
  assert.match((await run({ board, components }, true)).checked.note, /程序放了 3 个位号丝印.*1 个位号放不下，按契约 MF9 不印：C1/u)
  assert.equal((await run({ board, components })).needs.stage, 'routing')
  const passed = await run(routing)
  assert.equal(passed.status, 'pass', passed.note)
  assert.match(passed.note, /1 个位号放不下，按契约 MF9 没有印：C1。位号图在 wish\/label-map-r1-top\.svg，/u)
  assert.match(await readFile(join(dir, 'wish', 'label-map-r1-top.svg'), 'utf8'), /黄底的 1 个.*>C1</su)
  assert.deepEqual(editor.calls.draw[0].components.find(item => item.ref === 'C1').label, { hidden: true })
  const plan = JSON.parse(await readFile(join(dir, 'wish', 'pcb.json'), 'utf8')).plan
  assert.deepEqual(plan.components.find(item => item.ref === 'C1').label, { hidden: true, auto: true })

  // 同一版重画时都放得下了：旧的位号图不留着。
  parts = clone(LABELLED)
  assert.equal((await run({ board, components, ...routing })).status, 'pass')
  await assert.rejects(readFile(join(dir, 'wish', 'label-map-r1-top.svg')))
  assert.equal(editor.calls.draw.at(-1).components.find(item => item.ref === 'C1').label.hidden, undefined)
  parts = labelled()
  assert.equal((await run({ board, components, ...routing })).status, 'pass')

  // 读回：隐藏的位号量不到框；该不印的还显示着要报。
  const raw = rawFrom(PLAN)
  for (const component of raw.components) {
    const label = editor.calls.draw[0].components.find(item => item.ref === component.ref).label
    const own = parts[component.ref].label
    const [w, h] = label.hidden ? [] : [labelLength(own, label.size), label.size]
    component.label = { id: component.ref, text: component.ref, layer: 3, size: label.size ?? 45, width: 6, rotation: label.rotation ?? 0, visible: !label.hidden, ...(label.hidden ? {} : { bbox: label.rotation === 0 ? { minX: label.x - w / 2, maxX: label.x + w / 2, minY: label.y - h / 2, maxY: label.y + h / 2 } : { minX: label.x - h / 2, maxX: label.x + h / 2, minY: label.y - w / 2, maxY: label.y + w / 2 } }) }
  }
  const geometry = async () => createGeometryRunner({ editor: { read: async () => clone(raw) } })({ projectDir: dir, contract: await readContract(dir) })
  assert.equal((await geometry()).status, 'pass', (await geometry()).note)
  Object.assign(raw.components.find(item => item.ref === 'C1').label, { visible: true, bbox: { minX: 400, maxX: 440, minY: 400, maxY: 445 } })
  assert.match((await geometry()).note, /C1 的位号定的是不印，编辑器里还显示着/u)

  // 隐藏以后编辑器里量不到大小：沿用上次量的，不会当成“没有位号”就不管了。
  parts = labelled()
  delete parts.C1.label
  assert.match((await run({ board, components })).needs.hint, /不印：C1/u)
  await rm(dir, { recursive: true, force: true })
})

test('位号丝印：程序放的避开契约的安装孔，也放在异形板框里面', async () => {
  const place = async (value, text, height = 500) => {
    const dir = await project([...ITEMS.filter(item => item.id !== 'M1'), { id: 'M1', kind: 'mechanical', role: 'board', source: 'user', text: '板子尺寸', value: value ?? '15.24mm x 12.7mm' }, ...(text ? [{ id: 'M2', kind: 'mechanical', role: 'hole', source: 'user', text: '安装孔', value: text }] : [])])
    const editor = fakeEditor({ methods: { async footprints() { return clone(LABELLED) } } })
    const { board, components } = clone(PLAN)
    const result = await createDrcRunner({ editor })({ projectDir: dir, contract: await readContract(dir), data: { board: { ...board, height }, components } })
    await rm(dir, { recursive: true, force: true })
    return result
  }
  // 孔就在 R2 位号本来会落的地方；缺掉的左上角正是 J1 位号本来会落的地方。
  for (const result of [await place(undefined, '1mm @ (7.6,3.4)，避让 1mm'), await place('轮廓 (0,0) (15.24,0) (15.24,15.24) (7.1,15.24) (7.1,11.4) (0,11.4)', undefined, 600)]) {
    const own = (result.needs.rejected ?? []).filter(message => /位号/u.test(message))
    assert.deepEqual(own, [])
    assert.deepEqual(result.needs.rejected, undefined)
    assert.match(result.needs.stage === 'routing' ? result.needs.hint : '', /程序放了 4 个位号丝印/u)
  }
})

test('位号丝印：排成一排的器件，位号要在同一侧并且对齐', () => {
  const { board } = resolvePlan(labelledPlan(), LABELLED, NETS)
  // R1、R2 中心同高、外框相距 34 mil，算一排；J1 是通孔件、C1 不在这条线上，不算。
  assert.deepEqual(componentRows(board), [{ direction: 'h', refs: ['R1', 'R2'] }])
  // 一个在下方、一个在右侧：不同侧。
  assert.deepEqual(labelKinds(labelledPlan({ R2: { x: 380.5, y: 200 } })), ['label_row_side'])
  // 都在下方，但一高一低：没对齐。
  assert.deepEqual(labelKinds(labelledPlan({ R1: { x: 150, y: 140 } })), ['label_row_align'])
  // 字号不同时，下边对齐也算对齐。
  assert.deepEqual(labelKinds(labelledPlan({ R1: { x: 150, y: 145, size: 50 }, R2: { x: 320, y: 142.5 } })), [])
  // 沿排的方向错开不管。
  assert.deepEqual(labelKinds(labelledPlan({ R2: { x: 310, y: 146.5 } })), [])
})

test('位号丝印：方阵里的器件归挨得更紧的方向；隔得远的不算一排', () => {
  const box = (ref, x, y) => ({ ref, box: [x - 58, y - 29, x + 58, y + 29] })
  const pads = ref => [{ ref, layer: 1, hole: false }, { ref, layer: 1, hole: false }]
  const grid = { comps: [box('R1', 100, 100), box('R2', 210, 100), box('R3', 100, 180), box('R4', 210, 180), box('R5', 600, 100)], pads: ['R1', 'R2', 'R3', 'R4', 'R5'].flatMap(pads) }
  // 只看怎么分排：横向外框重叠 6 mil，竖向相距 22 mil：归横排。R5 离 R2 有 274 mil，不算。
  assert.deepEqual(componentRows(grid), [{ direction: 'h', refs: ['R1', 'R2'] }, { direction: 'h', refs: ['R3', 'R4'] }])
  // 竖着叠的一列。
  const column = { comps: [box('R1', 100, 100), box('R2', 100, 200)], pads: ['R1', 'R2'].flatMap(pads) }
  assert.deepEqual(componentRows(column), [{ direction: 'v', refs: ['R1', 'R2'] }])
})

// ---------- 退回的内容：合并重复、给出改法 ----------

test('退回的写法：焊盘套在数组里、线段长度为 0，都说明收到了什么、怎么改', () => {
  const plan = clone(PLAN)
  plan.tracks[0].points = [['R1.2'], 'R2.1']
  plan.tracks[1].points = ['C1.1', [225, 200], [225, 200]]
  const { problems } = resolvePlan(plan, PARTS, NETS)
  assert.ok(problems.some(p => p.includes('收到的是 ["R1.2"]') && p.includes('不要套在数组里')))
  assert.ok(problems.some(p => p.includes('长度为 0') && p.includes('删掉重复的点')))
})

test('不是 45° 整数倍的线段：给出具体改法；两头都是焊盘时给拐点', () => {
  const pads = clone(PLAN)
  pads.tracks[2].points = ['J1.1', 'R1.1'] // (189, 330) → (120, 200)
  const both = checkBoard(resolvePlan(pads, PARTS, NETS).board, { nets: NETS }).find(issue => issue.kind === 'direction')
  assert.match(both.message, /两头都是焊盘.*\(189, 269\)/u)

  const free = clone(PLAN)
  free.tracks[1].points = ['C1.1', [229.6, 200]] // 终点是自己写的坐标
  const end = checkBoard(resolvePlan(free, PARTS, NETS).board, { nets: NETS }).find(issue => issue.kind === 'direction')
  assert.match(end.message, /终点改成 \(225, 200\)/u)

  const start = clone(PLAN)
  start.tracks[1].points = [[229.6, 200], 'C1.1'] // 起点是坐标、终点是焊盘：改起点
  const begin = checkBoard(resolvePlan(start, PARTS, NETS).board, { nets: NETS }).find(issue => issue.kind === 'direction')
  assert.match(begin.message, /起点改成 \(225, 200\)/u)
})

test('同一条线在几段上压到同一个焊盘：只报一次，报最严重的一段', () => {
  const plan = clone(PLAN)
  plan.tracks.push({ net: 'VIN', layer: 1, width: 15, points: ['R1.1', [120, 228], [180, 228], [250, 228]] })
  const issues = checkBoard(resolvePlan(plan, PARTS, NETS).board, { nets: NETS })
  const onR12 = issues.filter(issue => issue.kind === 'clearance' && issue.message.includes('焊盘 R1.2'))
  assert.equal(onR12.length, 1)
  assert.match(onR12[0].message, /另有 1 段同样的问题/u)
})

test('drc：先交摆放，核对通过后给出焊盘的绝对坐标，再交走线', async () => {
  const dir = await project()
  const contract = await readContract(dir)
  const editor = fakeEditor()
  const run = createDrcRunner({ editor })
  const routes = { tracks: clone(PLAN.tracks), pours: clone(PLAN.pours), currents: clone(PLAN.currents) }

  // 没固定摆放就交走线：不收。
  const early = await run({ projectDir: dir, contract, data: clone(routes) })
  assert.equal(early.needs.stage, 'placement')
  assert.match(early.needs.rejected[0], /还没有固定摆放/u)

  // 摆放有问题：只报摆放的问题，不拿“没布通”来凑。
  const overlap = { board: clone(PLAN.board), components: clone(PLAN.components) }
  overlap.components[2].x = 200
  const bad = await run({ projectDir: dir, contract, data: overlap })
  assert.equal(bad.needs.stage, 'placement')
  assert.ok(bad.needs.rejected.some(message => message.includes('外框重叠')))
  assert.ok(!bad.needs.rejected.some(message => message.includes('没布通')))

  // 摆放通过：固定下来，给出布线这一步要的东西。
  const placed = await run({ projectDir: dir, contract, data: { board: clone(PLAN.board), components: clone(PLAN.components) } })
  assert.equal(placed.needs.stage, 'routing')
  assert.equal(placed.needs.schema, ROUTING_SCHEMA)
  assert.match(placed.needs.hint, /摆放核对通过/u)
  assert.deepEqual(placed.needs.pads.find(pad => pad.id === 'R1.2'), { id: 'R1.2', net: 'MID', layer: 1, x: 180, y: 200, shape: 'RECT', w: 32, h: 34 })
  assert.deepEqual(placed.needs.components.find(comp => comp.ref === 'C1').box, [196, 51, 254, 167])
  assert.equal(placed.needs.parts, undefined, '布线这一步不用再给相对坐标的封装')
  assert.match(placed.needs.instructions, /不留 90° 直角/u)
  assert.equal(editor.calls.draw.length, 0)
  assert.equal(JSON.parse(await readFile(join(dir, 'wish', 'pcb-placement.json'), 'utf8')).revision, 1)
  assert.equal((await run({ projectDir: dir, contract })).needs.stage, 'routing', '再要数据时停在布线')

  // 走线有问题：退回还在布线这一步。
  const wrong = clone(routes)
  wrong.tracks[2].points = ['J1.1', 'R1.1']
  const rejected = await run({ projectDir: dir, contract, data: wrong })
  assert.equal(rejected.needs.stage, 'routing')
  assert.ok(rejected.needs.rejected.some(message => message.includes('两头都是焊盘')))

  // 交对了：画板，pcb.json 里是合起来的整份计划。
  const done = await run({ projectDir: dir, contract, data: clone(routes) })
  assert.equal(done.status, 'pass')
  const saved = JSON.parse(await readFile(join(dir, 'wish', 'pcb.json'), 'utf8'))
  assert.deepEqual(saved.plan.components, PLAN.components)
  assert.deepEqual(saved.plan.tracks, PLAN.tracks)
  await rm(dir, { recursive: true, force: true })
})

test('drc：改版后器件没变时，上一版的摆放作为 previous 给出；摆放没变时上一版的走线也给', async () => {
  const dir = await project()
  const run = createDrcRunner({ editor: fakeEditor() })
  assert.equal((await run({ projectDir: dir, contract: await readContract(dir), data: clone(PLAN) })).status, 'pass')
  await runLedger('revise', { project_dir: dir, reason: '用户：换一下走线', affects: ['drc', 'geometry'] })
  const contract = await readContract(dir)
  const asked = await run({ projectDir: dir, contract })
  assert.equal(asked.needs.stage, 'placement', '新版本要重新确认摆放')
  assert.deepEqual(asked.needs.previous.components, PLAN.components)
  assert.equal(asked.needs.previous.tracks, undefined)
  const routing = await run({ projectDir: dir, contract, data: { board: clone(PLAN.board), components: clone(PLAN.components) } })
  assert.equal(routing.needs.stage, 'routing')
  assert.deepEqual(routing.needs.previous.tracks, PLAN.tracks)
  await rm(dir, { recursive: true, force: true })
})

test('drc 预检：摆放、走线都只核对，不固定摆放、不画板、不登记', async () => {
  const dir = await project()
  const editor = fakeEditor()
  const pass = gate => async () => ({ status: 'pass', evidence: `${gate} ok` })
  const runners = { budget: pass('budget'), core: pass('core'), selection: pass('selection'), erc: pass('erc'), netlist: pass('netlist'), module: pass('module'), integration: pass('integration'), review: pass('review'), drc: createDrcRunner({ editor }), geometry: createGeometryRunner({ editor }) }
  await runWish({ project_dir: dir, runners })
  const placement = { board: clone(PLAN.board), components: clone(PLAN.components) }

  const overlap = clone(placement)
  overlap.components[2].x = 200
  const bad = await checkWish({ project_dir: dir, runners, data: { drc: overlap } })
  assert.equal(bad.state, 'checked')
  assert.equal(bad.ok, false)
  assert.equal(bad.stage, 'placement')
  assert.ok(bad.rejected.some(message => message.includes('外框重叠')))
  assert.equal(bad.pads, undefined, '预检只回问题')

  const ok = await checkWish({ project_dir: dir, runners, data: { drc: placement } })
  assert.equal(ok.ok, true)
  assert.equal(ok.stage, 'placement')
  await assert.rejects(readFile(join(dir, 'wish', 'pcb-placement.json'), 'utf8'), '预检不固定摆放')

  // 整份计划写成文件预检：走线也查，但不画板。
  await writeFile(join(dir, 'wish', 'plan.json'), JSON.stringify({ drc: PLAN }), 'utf8')
  const whole = await checkWish({ project_dir: dir, runners, data_file: 'wish/plan.json' })
  assert.equal(whole.ok, true, JSON.stringify(whole.rejected))
  assert.equal(whole.stage, 'routing')
  const broken = clone(PLAN)
  broken.tracks.pop()
  const open = await checkWish({ project_dir: dir, runners, data: { drc: broken } })
  assert.equal(open.ok, false)
  assert.equal(open.stage, 'routing')
  assert.equal(editor.calls.draw.length, 0)
  assert.equal((await readContract(dir)).gates.drc, undefined)

  const done = await runWish({ project_dir: dir, runners, data_file: 'wish/plan.json' })
  assert.deepEqual(done.passed.map(entry => entry.gate), ['drc', 'geometry'])
})

// 禁铺区放在板子右下角 (430..580, 30..180)：离所有器件和走线都远。
const KEEPOUT = { x1: 430, y1: 30, x2: 580, y2: 180, reason: '天线净空' }
test('禁铺区：写法不对的退回；走线、过孔、焊盘进了禁铺区都报', () => {
  const ok = { ...clone(PLAN), keepouts: [KEEPOUT] }
  const { board, problems } = resolvePlan(ok, PARTS, NETS)
  assert.deepEqual(problems, [])
  assert.deepEqual(board.keepouts[0].box, [430, 30, 580, 180])
  assert.deepEqual(checkBoard(board, { nets: NETS }), [])

  const bad = { ...clone(PLAN), keepouts: [{ x1: 430, y1: 30, x2: 580 }, { ...KEEPOUT, reason: '' }, { ...KEEPOUT, x1: 700, x2: 800 }] }
  assert.match(resolvePlan(bad, PARTS, NETS).problems.join('；'), /keepouts\[0\] 要写成[\s\S]*keepouts\[1\] 没写 reason[\s\S]*keepouts\[2\] 整块在板框外面/u)

  // 一条斜穿禁铺区一角的线（两个端点都在外面）、一个压着边的过孔。
  const crossing = { ...clone(PLAN), keepouts: [{ ...KEEPOUT, x1: 150, y1: 225, x2: 175, y2: 250 }] }
  const hit = checkBoard(resolvePlan(crossing, PARTS, NETS).board, { nets: NETS }).filter(issue => issue.kind === 'keepout')
  assert.equal(hit.length, 1)
  assert.match(hit[0].message, /tracks\[2\] 第 2 段（VIN）进了禁铺区 keepouts\[0\]/u)
  const via = { ...clone(PLAN), keepouts: [KEEPOUT], vias: [{ net: 'GND', x: 425, y: 100 }] }
  assert.match(checkBoard(resolvePlan(via, PARTS, NETS).board, { nets: NETS }).map(issue => issue.message).join('；'), /vias\[0\]（GND）\(425, 100\) 打在禁铺区/u)
  const pad = { ...clone(PLAN), keepouts: [{ ...KEEPOUT, x1: 300, y1: 180, x2: 400, y2: 220 }] }
  assert.match(checkBoard(resolvePlan(pad, PARTS, NETS).board, { nets: NETS }).map(issue => issue.message).join('；'), /焊盘 R2\.2 在禁铺区/u)
  assert.ok(ROUTING_SCHEMA.properties.keepouts !== undefined && PLACEMENT_SCHEMA.properties.keepouts === undefined)
  assert.match(pcbInstructions(undefined, '', undefined, 'routing'), /keepouts 写禁铺区/u)
})

test('禁铺区：覆铜铺进去报 pour_in_keepout，挖开了不报', () => {
  const full = [[[16, 16], [384, 16], [384, 284], [16, 284]]]
  const carved = [[[16, 16], [384, 16], [384, 194], [294, 194], [294, 284], [16, 284]]]
  const check = piece => checkPours({
    width: 400, height: 300, comps: [], pads: [], tracks: [], vias: [{ net: 'GND', x: 70, y: 70, hole: 12, diameter: 24, id: 'v0' }],
    pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }],
    keepouts: [{ box: [300, 200, 420, 320], id: 'keepouts[0]' }],
    fills: [{ layer: 1, net: 'GND', pieces: [piece], spokes: [] }, { layer: 2, net: 'GND', pieces: [carved], spokes: [] }],
  })
  assert.deepEqual(check(carved), [])
  const issues = check(full)
  assert.deepEqual(issues.map(issue => issue.kind), ['pour_in_keepout'])
  assert.match(issues[0].message, /第 1 层的 GND 覆铜铺进了禁铺区 keepouts\[0\]/u)
})

test('禁铺区：drc 把禁铺区交给编辑器，没画出来不算过；geometry 对照编辑器里的禁止区域', async () => {
  const dir = await project()
  const contract = await readContract(dir)
  const plan = { ...clone(PLAN), keepouts: [KEEPOUT] }
  const missing = await createDrcRunner({ editor: fakeEditor() })({ projectDir: dir, contract, data: clone(plan) })
  assert.equal(missing.status, 'fail')
  assert.match(missing.note, /计划里有 1 块禁铺区，编辑器里只画出 0 块/u)

  const editor = fakeEditor({ drawn: { created: { lines: 4, vias: 0, pours: 2, keepouts: 1 } } })
  const result = await createDrcRunner({ editor })({ projectDir: dir, contract, data: clone(plan) })
  assert.equal(result.status, 'pass')
  assert.match(result.note, /1 块禁铺区/u)
  assert.deepEqual(editor.calls.draw[0].keepouts, [{ box: [430, 30, 580, 180] }])

  const raw = rawFrom(PLAN)
  raw.copper.regions = []
  const gone = await createGeometryRunner({ editor: fakeEditor({ read: raw }) })({ projectDir: dir, contract })
  assert.equal(gone.status, 'fail')
  assert.match(gone.note, /禁铺区 keepouts\[0\] \[430, 30, 580, 180\] 在编辑器里没有对应的禁止区域/u)
  raw.copper.regions = [{ id: 'r0', layer: 12, rules: [5, 6, 7, 8], name: 'k', bbox: { minX: 428, minY: 28, maxX: 582, maxY: 182 } }]
  assert.equal((await createGeometryRunner({ editor: fakeEditor({ read: raw }) })({ projectDir: dir, contract })).status, 'pass')
  await rm(dir, { recursive: true, force: true })
})

// VIN 从 J1.1 往下，在 (189, 285) 打过孔，底层拉到 (60, 285) 再上来；顶层的线继续往下到 R1.1。
const viaPlan = () => {
  const plan = clone(PLAN)
  plan.tracks[2] = { net: 'VIN', layer: 1, width: 15, points: ['J1.1', [189, 285], [189, 269], 'R1.1'] }
  plan.tracks.push({ net: 'VIN', layer: 2, width: 15, points: [[189, 285], [60, 285]] }, { net: 'VIN', layer: 1, width: 15, points: [[60, 285], [60, 260], 'R1.1'] })
  plan.vias = [{ net: 'VIN', x: 189, y: 285 }, { net: 'VIN', x: 60, y: 285 }]
  return plan
}
/** 照编辑器的做法，把过孔处断开的两段同向走线合成一根。 */
const merged = (raw) => {
  const [first, second] = [raw.copper.lines.findIndex(l => l.y1 === 330 && l.y2 === 285), raw.copper.lines.findIndex(l => l.y1 === 285 && l.y2 === 269)]
  assert.ok(first >= 0 && second >= 0)
  raw.copper.lines[first] = { ...raw.copper.lines[first], y2: 269 }
  raw.copper.lines.splice(second, 1)
  return raw
}

test('走线穿过同网络的过孔、焊盘中心算接上：编辑器把过孔两侧的走线合成一根后，读回和预检结论一样', () => {
  const plan = viaPlan()
  assert.deepEqual(kinds(plan), [])
  const back = raw => { const board = toBoard(raw); board.currents = { VIN: 0.5 }; return checkBoard(board, { nets: NETS }).map(issue => issue.kind) }
  assert.deepEqual(back(rawFrom(plan)), [])
  assert.deepEqual(back(merged(rawFrom(plan))), [])
  // 没从中心过的不算：过孔偏开 5 mil，照样报没起换层作用。
  const off = merged(rawFrom(plan))
  off.copper.vias[0].x += 5
  assert.ok(back(off).includes('useless_via'))
  // 别的层的线从过孔位置穿过，也算这一层接上；别的网络的不算（报间距）。
  const other = merged(rawFrom(plan))
  other.copper.vias[0].net = 'MID'
  assert.ok(back(other).includes('clearance') && back(other).includes('useless_via'))
})

test('走线穿过焊盘中心：接上了；斜着穿过细长焊盘照样报', () => {
  const pads = (w, h) => [['A', 100], ['B', 200], ['C', 300]].map(([ref, x]) => ({ id: `${ref}.1`, ref, number: '1', net: 'N', layer: 1, x, y: 100, rot: 0, shape: 'RECT', w, h, hole: false }))
  const board = (list, track) => ({ width: 400, height: 400, comps: [], pads: list, tracks: [{ net: 'N', layer: 1, width: 10, id: 't', ...track }], vias: [], pours: [] })
  const straight = { x1: 100, y1: 100, x2: 300, y2: 100 }
  assert.deepEqual(checkBoard(board(pads(20, 20), straight)), [])
  assert.ok(checkBoard(board(pads(20, 20).map((pad, i) => (i === 1 ? { ...pad, y: 104 } : pad)), straight)).some(issue => issue.kind === 'unrouted'), '偏离中心不算接上')
  const slanted = pads(20, 20).map((pad, i) => ({ ...pad, y: 100 + i * 100, ...(i === 1 ? { w: 20, h: 60 } : {}) }))
  assert.deepEqual(checkBoard(board(slanted, { x1: 100, y1: 100, x2: 300, y2: 300 })).map(issue => issue.kind), ['oblique_exit'])
})

test('drc：画完就用读回的图元复查，和计划对不上时在这一步退回，不等到 geometry', async () => {
  const dir = await project()
  const contract = await readContract(dir)
  const plan = viaPlan()
  const good = merged(rawFrom(plan))
  const fine = await createDrcRunner({ editor: fakeEditor({ drawn: { components: good.components, copper: { ...good.copper, fills: undefined } } }) })({ projectDir: dir, contract, data: clone(plan) })
  assert.doesNotMatch(fine.note, /画完读回来的板/)
  // 编辑器少存了一段底层走线：DRC 没报也要拦下。
  const lost = rawFrom(plan)
  lost.copper.lines = lost.copper.lines.filter(l => l.layer !== 2)
  const failed = await createDrcRunner({ editor: fakeEditor({ state: { components: good.components, copper: good.copper }, drawn: { components: lost.components, copper: lost.copper } }) })({ projectDir: dir, contract, data: clone(plan) })
  assert.equal(failed.status, 'fail')
  assert.match(failed.note, /画完读回来的板有 \d+ 项问题.*没有起到换层的作用/)
  const evidence = JSON.parse(await readFile(join(dir, failed.evidence), 'utf8'))
  assert.ok(evidence.read_back.some(issue => issue.kind === 'useless_via'))
})

test('丝印文字：写法、位置和位号一样查；读回来对不上算缺', async () => {
  const text = { text: 'RST', x: 450, y: 400, size: 45 }
  const plan = (...texts) => ({ ...labelledPlan(), texts })
  const found = (...texts) => {
    const { board, problems } = resolvePlan(plan(...texts), LABELLED, NETS)
    assert.deepEqual(problems, [])
    return checkBoard(board, { nets: NETS }).map(issue => issue.kind)
  }
  assert.deepEqual(found(text), [])
  assert.deepEqual(found({ ...text, rotation: 180 }), ['text_direction'])
  assert.deepEqual(found({ ...text, size: 30 }), ['text_size'])
  assert.deepEqual(found({ ...text, x: 580 }), ['text_off_board'])
  assert.deepEqual(found(text, { ...text, text: 'BOOT', y: 420 }), ['text_overlap'])
  // 压在 R2 的位号上；压在 R2 上既压焊盘又压外框。
  assert.deepEqual(found({ ...text, text: '+', x: 300, y: 146.5 }), ['text_overlap'])
  assert.deepEqual(found({ ...text, x: 330, y: 200 }).sort(), ['text_on_body', 'text_on_pad'])
  assert.ok(['text_on_pad', 'text_off_board'].every(kind => PLACEMENT_KINDS.has(kind)))
  assert.match(resolvePlan(plan({ text: 'A\nB', x: 450, y: 400 }), LABELLED, NETS).problems.join(), /texts\[0\] 只能写一行/u)
  assert.match(resolvePlan(plan({ text: ' ', x: 1, y: 1 }, { text: 'A', x: '1', y: 1 }), LABELLED, NETS).problems.join('；'), /texts\[0\] 要写成[\s\S]*texts\[1\] 要写成/u)
  // 没有位号数据的板也查。
  assert.deepEqual(checkBoard(resolvePlan({ ...clone(PLAN), texts: [{ ...text, x: 580 }] }, PARTS, NETS).board, { nets: NETS }).map(issue => issue.kind), ['text_off_board'])

  const raw = rawFrom(PLAN, [1000, 0])
  const drawn = { text: 'RST', layer: 3, x: 1450, y: 400, rotation: 0, size: 45, bbox: { minX: 1400, minY: 377, maxX: 1500, maxY: 423 } }
  raw.copper.texts = [{ ...drawn, text: '用户自己写的' }, drawn]
  const board = toBoard(raw, { texts: [text, { ...text, text: 'BOOT' }] })
  assert.deepEqual(board.texts.map(({ text: name, box }) => [name, box]), [['RST', [400, 377, 500, 423]]])
  assert.deepEqual(board.textsMissing, ['BOOT'])
})

test('丝印文字：和摆放一起交；画板时带上新的，并删掉上次画的', async () => {
  const dir = await project()
  const contract = await readContract(dir)
  const editor = fakeEditor()
  const text = { text: '+', x: 450, y: 400, size: 45 }
  assert.ok(PLACEMENT_SCHEMA.properties.texts !== undefined && ROUTING_SCHEMA.properties.texts === undefined)
  assert.match(pcbInstructions(undefined, '', undefined, 'placement'), /texts 里加丝印文字/u)
  const run = data => createDrcRunner({ editor })({ projectDir: dir, contract, data: clone(data) })
  assert.equal((await run({ ...PLAN, texts: [text] })).status, 'pass')
  assert.deepEqual(editor.calls.draw[0].texts, [{ text: '+', x: 450, y: 400, rotation: 0, size: 45 }])
  assert.equal(editor.calls.draw[0].oldTexts, undefined)
  await run({ ...PLAN, texts: [{ ...text, x: 470 }] })
  assert.deepEqual(editor.calls.draw[1].oldTexts, [{ text: '+', x: 450, y: 400 }])
  // 重交摆放时漏写 texts：退回，不悄悄去掉；写空数组才是不要了。
  const dropped = await run({ board: PLAN.board, components: PLAN.components })
  assert.equal(dropped.needs.stage, 'placement')
  assert.match(dropped.needs.rejected.join(), /“\+”，这次没有写 texts/u)
  assert.equal(editor.calls.draw.length, 2)
  // 读回来没有这个字，geometry 不过。
  const gone = await createGeometryRunner({ editor })({ projectDir: dir, contract })
  assert.equal(gone.status, 'fail')
  assert.match(gone.note, /丝印文字“\+”在顶层丝印上没有/u)
  await rm(dir, { recursive: true, force: true })
})

test('只挖覆铜的禁铺区：走线、焊盘可以在里面，但里面的地焊盘不算接上覆铜', async () => {
  // C1 整个在区里：C1.2 是地，要自己拉线到外面。
  const zone = { x1: 190, y1: 40, x2: 260, y2: 170, reason: '隔热', pour_only: true }
  const kindsOf = change => checkBoard(resolvePlan({ ...clone(PLAN), ...change }, PARTS, NETS).board, { nets: NETS }).map(issue => issue.kind)
  assert.deepEqual(kindsOf({ keepouts: [zone] }), ['unrouted'])
  // 拆成两块、焊盘中心正好在公共边上，和一整块一样。
  assert.deepEqual(kindsOf({ keepouts: [{ ...zone, x2: 225 }, { ...zone, x1: 225 }] }), ['unrouted'])
  const ground = { net: 'GND', layer: 1, width: 10, points: ['C1.2', [225, 30]] }
  assert.deepEqual(kindsOf({ keepouts: [zone], tracks: [...PLAN.tracks, { ...ground, points: ['C1.2', [225, 50]] }], vias: [{ net: 'GND', x: 225, y: 50 }] }), ['useless_via', 'unrouted'])
  assert.deepEqual(kindsOf({ keepouts: [zone], tracks: [...PLAN.tracks, ground], vias: [{ net: 'GND', x: 225, y: 30 }] }), [])
  assert.match(resolvePlan({ ...clone(PLAN), keepouts: [{ ...zone, pour_only: '是' }] }, PARTS, NETS).problems.join(), /pour_only 只能写/u)

  const dir = await project()
  const editor = fakeEditor({ drawn: { created: { lines: 5, vias: 1, pours: 2, keepouts: 1 } } })
  const result = await createDrcRunner({ editor })({ projectDir: dir, contract: await readContract(dir), data: { ...clone(PLAN), keepouts: [zone], tracks: [...clone(PLAN.tracks), ground], vias: [{ net: 'GND', x: 225, y: 30 }] } })
  assert.equal(result.status, 'pass')
  assert.deepEqual(editor.calls.draw[0].keepouts, [{ box: [190, 40, 260, 170], pourOnly: true }])
  await rm(dir, { recursive: true, force: true })
})

test('丝印文字：画失败、没保存、超时之后重画，几次画过的位置都会删；删不掉的报出来', async () => {
  const at = x => ({ text: '+', x, y: 400 })
  const broken = [{ drawn: { error: '覆铜：出错' } }, { drawn: { saved: false } }, { methods: { async draw() { throw new EdaError('TIMEOUT', '超时') } } }]
  for (const overrides of broken) {
    const dir = await project()
    const contract = await readContract(dir)
    const run = (editor, x) => createDrcRunner({ editor })({ projectDir: dir, contract, data: { ...clone(PLAN), texts: [at(x)] } })
    assert.equal((await run(fakeEditor(), 450)).status, 'pass')
    assert.notEqual((await run(fakeEditor(overrides), 470)).status, 'pass')
    const editor = fakeEditor()
    assert.equal((await run(editor, 490)).status, 'pass')
    assert.deepEqual(editor.calls.draw[0].oldTexts, [at(450), at(470)])
    // 画成了，记录就只剩这一次的。
    const last = fakeEditor()
    await run(last, 510)
    assert.deepEqual(last.calls.draw[0].oldTexts, [at(490)])
    // 读回来还有上次的字。
    const raw = rawFrom(PLAN)
    raw.copper.texts = [510, 530].map(x => ({ ...at(x), layer: 3, rotation: 0, size: 45, bbox: { minX: x - 10, minY: 390, maxX: x + 10, maxY: 410 } }))
    const stale = await run(fakeEditor({ drawn: raw }), 530)
    assert.equal(stale.status, 'fail')
    assert.match(stale.note, /上次画的丝印文字“\+”\(510, 400\)还留在板上/u)
    await rm(dir, { recursive: true, force: true })
  }
})

test('公开案例的摆放数据照着复现，过得了现在的预检', async () => {
  for (const [name, inputs] of [['case1-breathing-led', ['pcb-placement.json']], ['case2-esp32-temp-humidity', ['pcb-placement.json']]]) {
    const at = file => new URL(`../examples/${name}/${file}`, import.meta.url)
    const { parts } = JSON.parse(await readFile(at('wish/pcb-parts.json'), 'utf8'))
    const contract = JSON.parse(await readFile(at('wish/contract.json'), 'utf8'))
    const nets = boardNets(parts, JSON.parse(await readFile(at('wish/schematic.json'), 'utf8')).circuit)
    for (const file of inputs) {
      const given = JSON.parse(await readFile(at(`inputs/${file}`), 'utf8'))
      const { board, problems } = resolvePlan((given.data ?? given).drc, parts, nets, { layers: copperLayers(layerCount(contract) ?? 2) })
      assert.deepEqual([problems, checkBoard(board, { nets }).filter(issue => PLACEMENT_KINDS.has(issue.kind)).map(issue => issue.message)], [[], []], `${name} ${file}`)
    }
  }
})

test('drc：摆放固定以后才补的板子尺寸、贴片要求，布线时对着摆放再查一遍', async () => {
  for (const [items, add, why] of [
    [ITEMS.filter(item => item.id !== 'M1'), { id: 'M1', kind: 'mechanical', role: 'board', source: 'user', text: '板子尺寸', value: '20x20mm' }, /不等于契约 M1/u],
    [ITEMS, { id: 'MF9', kind: 'manufacturing', role: 'smt', source: 'user', text: '贴片方式', value: '经济型' }, /契约 MF9 写了用经济型贴片/u],
  ]) {
    const dir = await project(items)
    const small = clone(PARTS)
    small.C1.footprint = 'C0201'
    const editor = fakeEditor({ methods: { async footprints() { return clone(small) } } })
    const fitted = { ...clone(CIRCUIT), components: Object.keys(PARTS).map(ref => ({ ref, lcsc: 'C1' })) }
    await writeFile(join(dir, 'wish', 'schematic.json'), JSON.stringify({ revision: 1, circuit: fitted }), 'utf8')
    const run = createDrcRunner({ editor })
    const send = async data => run({ projectDir: dir, contract: await readContract(dir), data })
    const first = await send({ profile: { features: [] } })
    assert.equal(first.needs.stage, 'placement')
    const { board, components, ...routing } = clone(PLAN)
    assert.equal((await send({ board, components })).needs.stage, 'routing')
    await runLedger('upsert', { project_dir: dir, items: [add] })
    const late = await send(routing)
    assert.equal(late.needs?.stage, 'placement')
    assert.match(late.needs.rejected.join(), why)
    assert.equal(editor.calls.draw.length, 0)
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------- 用户手工改过板子 ----------

/** 画好、查过的一块板。editor.board 是编辑器里现在的板，改它就是用户手工改。 */
async function finished(t) {
  const dir = await project()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const editor = fakeEditor({ methods: {
    board: BLANK,
    async draw(_dir, plan) { editor.calls.draw.push(plan); editor.board = rawFrom(plan.again ?? PLAN); return { ...clone(editor.board), created: { lines: 4, vias: 0, pours: 2 }, batches: [], saved: true, drc: CLEAN } },
    async state() { return clone(editor.board) },
    async read() { return clone(editor.board) },
    async inspect() { return { ...clone(editor.board), drc: editor.drc ?? CLEAN } },
    released: 0,
    async release() { editor.released += 1 },
  } })
  const pass = async () => ({ status: 'pass', evidence: 'x' })
  const runners = { ...Object.fromEntries(['budget', 'core', 'selection', 'erc', 'netlist', 'module', 'integration', 'review'].map(gate => [gate, pass])), drc: createDrcRunner({ editor }), geometry: createGeometryRunner({ editor }) }
  const run = data => runWish({ project_dir: dir, runners, ...(data ? { data: { drc: data } } : {}) })
  assert.equal((await run()).gate, 'drc')
  assert.equal((await run(clone(PLAN))).state, 'done')
  const json = async name => JSON.parse(await readFile(join(dir, 'wish', name), 'utf8'))
  const redo = () => agentLedger('gate', { project_dir: dir, gate: 'drc', status: 'fail', evidence: '改一处', note: '改一处' })
  return { dir, editor, run, json, redo, recheck: args => recheckBoard({ dir, ...args }, { editor }) }
}
const CLEAN = { state: 'passed', totalCount: 0, failedItems: 0, groups: [], violations: [] }
/** 用户把 J1 到 R1 那根线改成先竖后斜，多一个直角。 */
const reroute = (board) => {
  board.copper.lines = board.copper.lines.filter(line => line.net !== 'VIN')
  for (const [x1, y1, x2, y2] of [[189, 330, 189, 260], [189, 260, 120, 260], [120, 260, 120, 200]]) board.copper.lines.push({ id: `u${x1}${y1}`, net: 'VIN', layer: 1, x1, y1, x2, y2, width: 15 })
}

test('recheck：没改过就说没改过；改过又没有错误的记成新基准，建议照列，板子让出来', async (t) => {
  const { dir, editor, recheck, json, run } = await finished(t)
  const same = await recheck()
  assert.deepEqual([same.state, same.changes, same.errors, same.adopted], ['clean', [], [], false])
  reroute(editor.board)
  const before = editor.released
  const found = await recheck()
  assert.deepEqual([found.state, found.errors, found.adopted, editor.released], ['clean', [], true, before + 1])
  assert.match(found.changes.join('；'), /少了 2 段走线：VIN 顶层.*多了 3 段走线：VIN 顶层/u)
  assert.match(found.suggestions.join('；'), /直角拐弯/u)
  const { plan, hand } = await json('pcb.json')
  assert.deepEqual(plan.tracks.filter(track => track.net === 'VIN').map(track => track.points), [['J1.1', [189, 260], [120, 260], 'R1.1']])
  assert.equal(hand.accepted.length > 0, true)
  assert.deepEqual((await recheck()).changes, [], '记成基准以后不再算改动')
  assert.equal((await run()).state, 'done')
  assert.equal((await readContract(dir)).gates.geometry.status, 'pass')
})

test('recheck：有错误要说清楚、不记成基准，也不再算做完；改好再查就恢复', async (t) => {
  const { editor, recheck, run, json } = await finished(t)
  const good = clone(editor.board)
  const plan = (await json('pcb.json')).plan
  editor.board.copper.lines = editor.board.copper.lines.filter(line => line.net !== 'VIN')
  editor.board.ratlines = { total: 1, items: [{ net: 'VIN' }] }
  editor.drc = { ...CLEAN, state: 'failed', totalCount: 1, violations: [{ errorType: 'Safe Spacing', position: { x: 1, y: 2 } }] }
  const bad = await recheck()
  assert.deepEqual([bad.state, bad.adopted], ['errors', false])
  assert.match(bad.errors.join('；'), /编辑器 DRC 有 1 项违规：Safe Spacing.*有 1 处没连通：VIN/u)
  assert.match(bad.hint, /告诉用户.*不改用户的板/u)
  assert.deepEqual((await json('pcb.json')).plan, plan)
  const stopped = await run()
  assert.deepEqual([stopped.state, stopped.gate, /wishproof recheck/u.test(stopped.reason)], ['blocked', 'geometry', true])
  editor.board = good
  editor.drc = undefined
  assert.deepEqual([(await recheck()).state, (await run()).state], ['clean', 'done'])
})

test('重画之前看板子有没有手工改过：改过就停；接着改从用户的版本起，他画的线不再退回；同意覆盖才盖掉', async (t) => {
  const { dir, editor, recheck, run, redo, json } = await finished(t)
  reroute(editor.board)
  await redo()
  const drawn = editor.calls.draw.length
  const stopped = await run(clone(PLAN))
  assert.equal(stopped.state, 'blocked')
  assert.match(stopped.reason, /手工改过.*多了 3 段走线.*recheck.*--overwrite/u)
  assert.equal(editor.calls.draw.length, drawn)

  // 不要手工改动：只对用户看到的那个样子算数
  assert.equal((await recheck({ overwrite: '不要了，重画' })).state, 'overwrite_agreed')
  const seen = clone(editor.board)
  editor.board.components[0].x += 20
  assert.equal((await run()).state, 'blocked', '同意之后又改过，要重新问')
  editor.board = seen
  assert.equal((await run(clone(PLAN))).state, 'done')
  assert.equal((await recheck({ overwrite: 'x' })).state, 'unchanged')
  await assert.rejects(recheck({ overwrite: ' ' }), { code: 'BAD_ARGS' })

  // 在用户的版本上接着改：直角是他画的，重交时不再为它退回。停下来以后再查也行
  reroute(editor.board)
  await redo()
  assert.equal((await run()).state, 'blocked')
  assert.deepEqual((({ state, adopted }) => [state, adopted])(await recheck()), ['clean', true])
  assert.equal((await readContract(dir)).gates.geometry.redo.gate, 'drc', '正要重画的，不把 geometry 登记成过')
  const asked = await run()
  assert.equal(asked.state, 'needs_data')
  const routing = { tracks: (await json('pcb.json')).plan.tracks, pours: PLAN.pours, currents: PLAN.currents }
  assert.equal((await run(routing)).state, 'done', '原样交回用户的走线')
  const right = clone(PLAN)
  right.tracks[2].points = ['J1.1', [189, 250], [120, 250], 'R1.1']
  await redo()
  assert.match((await run({ tracks: right.tracks, pours: PLAN.pours, currents: PLAN.currents })).rejected.join(), /直角拐弯/u, '别处新画的直角照样退回')
})

test('recheck：圆弧、转了 45° 的器件写不回计划，说明原因；不影响查，也不影响导出', async (t) => {
  const { editor, recheck, dir } = await finished(t)
  editor.board.copper.arcs = 1
  const found = await recheck()
  assert.deepEqual([found.state, found.adopted, found.not_adopted], ['clean', false, ['有 1 段圆弧走线']])
  assert.match(found.hint, /重画，这些改动会丢/u)
  assert.equal((await recheck()).changes.length, 1, '没记成基准，下次还看得出改过')
  await assert.rejects(exportBoard({ dir }, { editor }), { code: 'NOT_READY', message: /selection\.json/u })
})

test('重画没画完就断了：这期间用户存的改动照样看得出，不会悄悄盖掉；头一次没画完的直接重画', async (t) => {
  const { editor, run, redo, json } = await finished(t)
  const draw = editor.draw
  const before = editor.released
  await redo()
  editor.draw = async () => ({ created: { lines: 0, vias: 0, pours: 0 }, batches: [], error: '编辑器没有响应' })
  assert.equal((await run(clone(PLAN))).state, 'failed')
  assert.deepEqual([(await json('pcb-saved.json')).drawing, editor.released], [true, before + 1], '画了一半的窗口关掉')
  reroute(editor.board)
  const stopped = await run(clone(PLAN))
  assert.deepEqual([stopped.state, /手工改过.*上次重画没有画完/u.test(stopped.reason)], ['blocked', true])
  editor.board = rawFrom(PLAN)
  editor.draw = draw
  assert.equal((await run(clone(PLAN))).state, 'done')
  assert.equal((await json('pcb-saved.json')).drawing, undefined)
})

// ---------- 画之前就看出来的 ----------

test('短宽走线：和更宽的走线在一条直线上、整段被盖住、一头又伸在外面的，编辑器会删掉，画之前就退回', () => {
  // 每一组都是 V4.1.148 里实画过的：宽线从 (100, 200) 到 (300, 200)，宽 45。
  const swallowed = (...lines) => checkBoard({
    width: 600, height: 500, comps: [], pads: [], vias: [], pours: [], keepouts: [], labels: [],
    tracks: [[100, 200, 300, 200, 45], ...lines].map(([x1, y1, x2, y2, width], i) => ({ net: 'VSC', layer: 1, x1, y1, x2, y2, width, id: `tracks[${i}]` })),
  }, {}).filter(issue => issue.kind === 'swallowed')
  const [found] = swallowed([94, 204.7, 98.7, 200, 31.8], [98.7, 200, 100, 200, 31.8])
  assert.match(found.message, /^tracks\[2\].*宽 45 mil，端点 \(100, 200\).*直接接到 \(100, 200\)/u)
  assert.equal(swallowed([300, 200, 306.5, 200, 31.8]).length, 1, '另一头也一样')
  assert.equal(swallowed([93.2, 200, 100, 200, 31.8]).length, 0, '露出来一点的不删')
  assert.equal(swallowed([150, 200, 200, 200, 20]).length, 0, '两头都在宽线端点之间，删了也不断')
  assert.equal(swallowed([200, 200, 200, 205, 10], [200, 205, 230, 235, 10]).length, 0, '垂直接上去的不删')
  assert.equal(swallowed([98.7, 200, 100, 200, 45]).length, 0, '一样宽的会合并，不丢')
})

test('覆铜在本地先铺一遍：离别的铜 14、离板边 16，焊盘用辐条接上，什么都没接上的碎铜去掉', () => {
  const pad = (id, net, x, y) => ({ id, ref: id.split('.')[0], net, layer: 1, x, y, rot: 0, shape: 'RECT', w: 40, h: 40 })
  const board = {
    width: 400, height: 300, comps: [], keepouts: [], slots: [],
    pads: [pad('R1.1', 'GND', 100, 150), pad('R2.1', 'SIG', 200, 150)],
    // 一圈信号线围住右上角，里面没有接地的东西
    tracks: [[280, 200, 280, 300], [280, 200, 400, 200]].map(([x1, y1, x2, y2], i) => ({ net: 'SIG', layer: 1, width: 10, x1, y1, x2, y2, id: `t${i}` })),
    vias: [{ net: 'GND', x: 50, y: 50, hole: 12, diameter: 24, id: 'v0' }],
    pours: [{ net: 'GND', layer: 1 }],
  }
  const { mask, poured } = predictMask(board, board.pours[0])
  const at = (cells, x, y) => cells[y * mask.w + x]
  assert.deepEqual([at(poured, 14, 100), at(poured, 17, 100)], [0, 1], '板边')
  assert.deepEqual([at(poured, 232, 150), at(poured, 235, 150)], [0, 1], '别的网络的焊盘：边上 14')
  assert.deepEqual([at(poured, 127, 150), at(mask.cells, 127, 150), at(mask.cells, 127, 160)], [0, 1, 0], '自己的焊盘四周空着，只有辐条')
  assert.equal(at(mask.cells, 350, 250), 0, '围起来的碎铜没接到任何地方')
  assert.deepEqual(predictPours(board), [])
})

test('drc：画之前估出细颈就退回；改好照走，原样重交照画；用户手工画的、认了的不再报', async () => {
  // 一根信号线从上边几乎通到下边，只在中间留一条缝：两边的地铜靠缝里的铜连着。gap 是两截线头之间的距离。
  const split = gap => ({
    width: 600, height: 500, comps: [], pads: [], keepouts: [], slots: [], vias: [100, 500].map((x, i) => ({ net: 'GND', x, y: 100, hole: 12, diameter: 24, id: `v${i}` })),
    tracks: [[300, 12, 300, 250 - gap / 2], [300, 250 + gap / 2, 300, 488]].map(([x1, y1, x2, y2], i) => ({ net: 'SIG', layer: 1, width: 10, x1, y1, x2, y2, id: `t${i}` })),
    pours: [{ net: 'GND', layer: 1 }],
  })
  const [neck] = predictPours(split(42)) // 42 - 10 - 28，剩 4 mil
  assert.equal(neck.kind, 'pour_neck')
  assert.ok(Math.abs(neck.at[1] - 250) <= 2)
  assert.deepEqual(predictPours(split(60)), [])
  const known = [`pour_neck|第 1 层的 GND 覆铜在 (${neck.at[0] + 2}, ${neck.at[1] - 1}) 附近只靠一条`]
  assert.deepEqual([forgivePours([neck], known).length, forgivePours([neck], [known[0].replace('第 1 层', '第 2 层')]).length], [0, 1])

  const dir = await project()
  const editor = fakeEditor()
  const run = async (data, check = false) => createDrcRunner({ editor })({ projectDir: dir, contract: await readContract(dir), data, check })
  // 一根线从上到下把两面的地铜都劈成左右两半，两头离板边 edge：46 时只剩 4 mil 的铜，60 时够宽
  const divided = (edge) => {
    const plan = clone(PLAN)
    plan.vias = [{ net: 'MID', x: 270, y: edge }, { net: 'MID', x: 270, y: 500 - edge }, { net: 'GND', x: 540, y: 60 }, { net: 'GND', x: 540, y: 440 }]
    plan.tracks.push(...[edge, 500 - edge].map(y => ({ net: 'MID', layer: 1, width: 10, points: ['R2.1', [270, y]] })), { net: 'MID', layer: 2, width: 10, points: [[270, edge], [270, 500 - edge]] })
    return plan
  }
  assert.match((await run(divided(46), true)).needs.rejected.join(), /第 1 层.*只靠一条.*第 2 层.*只靠一条.*原样再交一次/u)
  assert.ok((await run(divided(46))).needs.rejected, '预检过一次不算交过')
  assert.equal(editor.calls.draw.length, 0)
  assert.equal((await run(divided(46))).needs, undefined, '原样重交就照画')
  assert.equal((await run(divided(60), true)).checked.stage, 'routing')
  assert.equal(editor.calls.draw.length, 1)
  await rm(dir, { recursive: true, force: true })
})
