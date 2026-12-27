import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assignPorts, checkFixed, compareHoles, fixedPlaces, holeKeepouts, holePads, mechanicalBlock } from '../src/fixed.js'
import { placePart } from '../src/pcb-check.js'

const SIZE = ['M1', '板子尺寸', '50x30mm']
const contract = (...rows) => ({ items: Object.fromEntries(rows.map(([id, text, value, kind = 'mechanical']) => [id, { id, kind, ...(kind === 'mechanical' ? { role: /板子(?:尺寸|外形)/u.test(text) ? 'board' : /^(?:板内)?(?:缺口|开槽)/u.test(text) ? 'board_detail' : 'other' } : {}), text, ...(value !== undefined ? { value } : {}) }])) })
const places = (...rows) => fixedPlaces(contract(SIZE, ...rows))
const mm = value => Math.round(value * 0.0254 * 100) / 100
const holesOf = (text, value) => { const { holes, problems } = places(['M2', text, value]); assert.deepEqual(problems, [], `${text} ${value}`); return holes.map(hole => [mm(hole.x), mm(hole.y), mm(hole.diameter), mm(hole.zone * 2)]) }
const portOf = (text, value) => { const { ports, problems } = places(['M3', text, value]); assert.deepEqual(problems, [], `${text} ${value}`); return ports.map(({ facing, along, front }) => [facing, along && mm(along), front && mm(front)]) }

test('安装孔：认孔径、坐标和避让；没写避让时按铜到槽孔的间距留', () => {
  assert.deepEqual(holesOf('安装孔', '3.2mm @ (4,4) (46,4)'), [[4, 4, 3.2, 3.81], [46, 4, 3.2, 3.81]])
  assert.deepEqual(holesOf('四角 M3 安装孔', '直径 3.2 mm，2 个，圆心（4，4）、（46，26）mm，避让 6mm'), [[4, 4, 3.2, 6], [46, 26, 3.2, 6]])
  assert.deepEqual(holesOf('螺丝孔 2.2mm (4.5, 25.5)'), [[4.5, 25.5, 2.2, 2.81]])
  assert.deepEqual(holesOf('安装孔', '无'), [])
  assert.deepEqual(holesOf('不要安装孔'), [])
  assert.deepEqual(holesOf('板子尺寸（含安装孔）', '50x30mm'), [])
})

test('镀铜的安装孔：写明焊盘和网络；没写全的、螺丝头比焊盘大的报出来', () => {
  const plated = (text, value) => { const { holes, problems } = places(['M2', text, value]); assert.deepEqual(problems, [], `${text} ${value}`); return holes.map(hole => hole.plated && [hole.plated.net, mm(hole.plated.pad), mm(hole.diameter)]) }
  assert.deepEqual(plated('安装孔', '3.2mm @ (5,5) (45,5)，焊盘 6mm，接 GND'), [['GND', 6, 3.2], ['GND', 6, 3.2]])
  assert.deepEqual(plated('安装孔，接地', '3.2mm @ (5,5)，避让 6mm'), [['地', 6, 3.2]], '没写焊盘时和螺丝头一样大')
  assert.deepEqual(plated('金属化安装孔', '3.2mm @ (5,5)，焊盘直径 6 mm，连接到 CHASSIS_GND'), [['CHASSIS_GND', 6, 3.2]])
  assert.deepEqual(plated('安装孔', '3.2mm @ (5,5)，避让 6mm，不接地、不镀铜'), [undefined])
  assert.deepEqual(plated('安装孔（非金属化）', '3.2mm @ (5,5)'), [undefined])
  const why = value => fixedPlaces(contract(SIZE, ['M2', '安装孔', value])).problems.map(item => item.reason).join('；')
  assert.match(why('3.2mm @ (5,5)，镀铜，焊盘 6mm'), /没有写接哪个网络/u)
  assert.match(why('3.2mm @ (5,5)，焊盘 6mm'), /没有写接哪个网络/u)
  assert.match(why('3.2mm @ (5,5)，焊盘 6mm，接外壳'), /没有写原理图里的网络名/u)
  assert.match(why('3.2mm @ (5,5)，接 GND'), /没有写焊盘直径/u)
  assert.match(why('3.2mm @ (5,5)，焊盘 3.5mm，接 GND'), /大得不够/u)
  assert.match(why('3.2mm @ (5,5)，避让 7mm，焊盘 6mm，接 GND'), /螺丝头.*比焊盘 6 mm 大/u)
  assert.match(why('3.2mm @ (3,5)，焊盘 6mm，接 GND'), /的焊盘离板边不到/u, '按焊盘的边算，不是孔的边')

  const { holes } = places(['M2', '安装孔', '3.2mm @ (5,5)，焊盘 6mm，接地'], ['M4', '安装孔', '3.2mm @ (45,5)，避让 6mm'])
  assert.deepEqual(holeKeepouts(holes, { width: 1968.5, height: 1181.1 }).map(item => item.id), ['安装孔 M4 第 1 个'], '镀铜的不挖开覆铜')
  const nets = { $1N1: { kind: 'ground', schematic: 'GND' }, VCC: { kind: 'power' } }
  const { pads, problems } = holePads(holes, nets)
  assert.deepEqual(problems, [])
  assert.deepEqual(pads.map(pad => [pad.id, pad.net, pad.layer, mm(pad.w)]), [['WPH1.1', '$1N1', 12, 6]], '原理图的名字换成板上的')
  assert.match(holePads(holes, { ...nets, AGND: { kind: 'ground' } }).problems[0], /有几个地网络（GND、AGND）/u)
  assert.match(holePads(holes, { VCC: { kind: 'power' } }).problems[0], /契约 M2 .*没有地网络/u)

  const actual = change => holes.map(({ x, y, diameter, plated: copper }) => (copper ? { x, y, diameter, plated: true, net: '$1N1', pad: copper.pad, ...change } : { x, y, diameter, plated: false }))
  const compared = change => compareHoles(holes, actual(change), pads).map(issue => issue.kind)
  assert.deepEqual(compared({}), [])
  assert.deepEqual(compared({ net: 'VCC' }), ['hole_net'])
  assert.deepEqual(compared({ plated: false }), ['hole_plated'])
  assert.deepEqual(compared({ pad: 200 }), ['hole_size'])
})

test('连接器：几种写法都认；从右边、上边量的换算成坐标；没说位置的不算', () => {
  assert.deepEqual(portOf('Type-C 口位置', '朝左，中心离下边 15mm'), [['left', 15, undefined]])
  assert.deepEqual(portOf('Type-C 口', '朝左，y=15mm，x=-1mm'), [['left', 15, -1]])
  assert.deepEqual(portOf('Type-C 口', '朝左 (-1, 15)mm'), [['left', 15, -1]])
  assert.deepEqual(portOf('电池插座', '朝上，中心距右边 10mm'), [['up', 40, undefined]])
  assert.deepEqual(portOf('电池插座在右侧，中心离上边 10mm'), [['right', 20, undefined]])
  assert.deepEqual(portOf('Type-C 放在左侧短边'), [['left', undefined, undefined]])
  for (const [text, value] of [['连接器高度', '5mm'], ['外壳内腔', '80x50mm'], ['Type-C 接口高度 3.2mm 以下']]) assert.deepEqual(portOf(text, value), [], text)
})

test('写了但认不出、放不下的固定位置都报出来', () => {
  const why = (text, value, size = SIZE) => fixedPlaces(contract(...(size ? [size] : []), ['M2', text, value])).problems.map(item => item.reason).join('；')
  assert.match(why('四角 M3 安装孔'), /没有写坐标/u)
  assert.match(why('安装孔', 'M3 @ (4,4)'), /没有写孔径/u)
  assert.match(why('安装孔', '4 个 3.2mm (4,4) (46,4)'), /写了 4 个安装孔，坐标却有 2 个/u)
  assert.match(why('安装孔', '3.2mm (4,4)，避让 3mm'), /比孔径/u)
  assert.match(why('安装孔', '3.2mm (1,4)'), /离板边不到/u)
  assert.match(why('安装孔', '3.2mm (4,40)'), /板子外面/u)
  assert.match(why('安装孔', '3.2mm (4,4) (6,4)'), /挨得太近/u)
  assert.match(why('安装孔', '3.2mm (4,4)', null), /没有板子尺寸/u)
  assert.match(why('Type-C 口', '中心离下边 15mm'), /没写朝哪边/u)
  assert.match(why('Type-C 口', '朝左，x=-1mm'), /沿板边方向的位置认不出来/u)
  assert.match(why('Type-C 口', '朝左，y=35mm'), /在板子外面/u)
  // 和板框的问题并在一起说
  const block = mechanicalBlock(contract(['M1', '板子尺寸', '椭圆'], ['M2', '安装孔', '3.2mm']))
  assert.deepEqual(block.unsupported.map(item => item.id), ['M1', 'M2'])
  assert.match(block.reason, /板框没法照着画.*固定位置没法照着做/u)
  assert.equal(mechanicalBlock(contract(SIZE, ['M2', '安装孔', '3.2mm (4,4)'])), undefined)
})

test('板子的缺口、开槽里写的“右边”“中心离下边”不当成连接器', () => {
  const ports = (...rows) => fixedPlaces(contract(...rows))
  for (const rows of [[['M1', '板子尺寸', '50x30mm；缺口 右边，中心离下边 10mm，宽 8mm，深 5mm']], [SIZE, ['M2', '缺口', '右边，中心离下边 10mm，宽 8mm，深 5mm']], [SIZE, ['M2', '缺口', '右边，中心离下边 10mm']]]) {
    const { ports: found, problems } = ports(...rows)
    assert.deepEqual([found, problems], [[], []], JSON.stringify(rows))
  }
  assert.equal(ports(['M1', '板子尺寸', '50x30mm；缺口 右边，中心离下边 10mm，宽 8mm，深 5mm'], ['M3', 'Type-C 口', '朝左，中心离下边 15mm']).ports.length, 1)
})

test('异形板：安装孔要在轮廓里、离开槽够远；缺口里的连接器按缺口的边算', () => {
  const why = (value, size) => fixedPlaces(contract(['M1', '板子尺寸', size], ['M2', '安装孔', value])).problems.map(item => item.reason).join('；')
  assert.equal(why('3.2mm @ (20,20)', '圆形，直径 40mm'), '')
  assert.match(why('3.2mm @ (4,4)', '圆形，直径 40mm'), /在板子外面/u)
  assert.match(why('3.2mm @ (25,17)', '50x30mm；开槽 20x2mm @ (25,15)'), /离开槽 M1 第 1 个太近/u)
  const region = { outer: [[0, 0], [1000, 0], [1000, 400], [800, 400], [800, 600], [1000, 600], [1000, 1000], [0, 1000]], cutouts: [] }
  const assigned = [{ constraint: 'M3', ref: 'J1', facing: 'right', opening: 'right' }]
  const at = (x, y) => checkFixed({ width: 1000, height: 1000, region, comps: [{ ref: 'J1', rotation: 0, box: [x - 100, y - 50, x, y + 50] }] }, { holes: [], assigned }).map(issue => issue.kind)
  assert.deepEqual(at(800, 500), [], '端面贴着缺口的底')
  assert.deepEqual(at(700, 500), ['port_position'])
  assert.deepEqual(at(800, 200), ['port_position'], '不在缺口里，要贴外边')
})

test('安装孔里的孔径、间距不当成板子尺寸，也不当成板框形状', () => {
  const { holes, problems } = fixedPlaces(contract(['M2', '四角安装孔，间距 42x22mm', '直径 3.2mm (4,4) (46,4) (4,26) (46,26)'], SIZE))
  assert.deepEqual(problems, [])
  assert.equal(holes.length, 4)
  assert.equal(mechanicalBlock(contract(['M2', '四角安装孔', '直径 3.2mm (4,4)'], SIZE)), undefined)
})

// USB 座：旋转 0 时开口朝下，尺寸取自案例二的 J1。
const USB = { ref: 'J1', bbox: [-194, -205, 194, 123], pads: [{ number: '1', x: -170, y: 97, w: 10, h: 10 }, { number: '2', x: 170, y: -97, w: 10, h: 10 }] }
const PARTS = { J1: USB, R1: { ref: 'R1', bbox: [-58, -29, 58, 29], pads: [{ number: '1', x: 0, y: 0, w: 10, h: 10 }] } }
const entry = { constraint: 'M3', ref: 'J1', opening: 'down', because: '手册封装图，焊盘在后侧' }

test('board.fixed：每个固定的连接器要写明是哪个器件、开口朝哪、依据', () => {
  const { ports } = places(['M3', 'Type-C 口', '朝左，y=15mm'])
  const problems = fixed => assignPorts({ board: { fixed } }, ports, PARTS).problems.join('；')
  assert.equal(problems([entry]), '')
  assert.match(problems(undefined), /M3.*在 board.fixed 里写明/u)
  assert.match(problems([{ ...entry, constraint: 'M9' }]), /不是契约里固定连接器位置的约束/u)
  assert.match(problems([{ ...entry, ref: 'J9' }]), /不在原理图里/u)
  assert.match(problems([entry, entry]), /写了两次/u)
  assert.match(problems([{ ...entry, opening: '左' }]), /opening 要写/u)
  assert.match(problems([{ ...entry, because: ' ' }]), /没写 because/u)
  assert.deepEqual(assignPorts({ board: { fixed: [entry] } }, ports, PARTS).notes, [])
  assert.match(assignPorts({ board: { fixed: [{ ...entry, opening: 'up' }] } }, ports, PARTS).notes[0], /可能写反/u)
})

test('核对连接器：朝向、中心、端面；报出该转多少、挪多少', () => {
  const check = (value, at) => {
    const { ports } = places(['M3', 'Type-C 口', value])
    const { assigned } = assignPorts({ board: { fixed: [entry] } }, ports, PARTS)
    const board = { width: 1968.5, height: 1181.1, comps: [{ ref: 'J1', rotation: at.rotation, box: placePart(USB, at).box }] }
    return checkFixed(board, { holes: [], assigned }).map(issue => issue.message).join('；')
  }
  const y = 15 / 0.0254
  // 开口朝下的封装转 270° 后朝左，端面在 x − 205
  assert.equal(check('朝左，y=15mm', { x: 205, y, rotation: 270 }), '')
  assert.equal(check('朝左，y=15mm，x=-1mm', { x: 205 - 39.37, y, rotation: 270 }), '')
  assert.match(check('朝左，y=15mm', { x: 205, y, rotation: 90 }), /开口朝右：rotation 要写 270/u)
  assert.match(check('朝左，y=15mm', { x: 205, y: y - 50, rotation: 270 }), /y 加 50/u)
  assert.match(check('朝左，y=15mm', { x: 300, y, rotation: 270 }), /端面缩在板边里面 95 mil/u)
  assert.match(check('朝左，y=15mm，x=-1mm', { x: 205, y, rotation: 270 }), /x 加 -39.37/u)
  assert.equal(check('在左侧短边', { x: 205, y: 300, rotation: 270 }), '')
})

test('核对安装孔：器件和位号让开；禁铺区裁到板内；读回的位置、孔径、镀不镀铜都对', () => {
  const { holes } = places(['M2', '安装孔', '3.2mm (4,4) (46,4)，避让 10mm'])
  const [first] = holes
  const boxAt = dx => [first.x + first.zone + dx, first.y - 10, first.x + first.zone + dx + 50, first.y + 10]
  const kinds = board => checkFixed({ comps: [], ...board }, { holes, assigned: [] }).map(issue => issue.kind)
  assert.deepEqual(kinds({ comps: [{ ref: 'R1', box: boxAt(0) }] }), [])
  assert.deepEqual(kinds({ comps: [{ ref: 'R1', box: boxAt(-5) }] }), ['hole_body'])
  assert.deepEqual(kinds({ labels: [{ ref: 'R1', box: [first.x - 5, first.y - 5, first.x + 5, first.y + 5] }] }), ['label_on_hole'])
  assert.deepEqual(holeKeepouts(holes, { width: 1968.5, height: 1181.1 })[0].box.slice(0, 2), [0, 0])

  const actual = change => holes.map(({ x, y, diameter }, index) => ({ x, y, diameter, plated: false, ...(index === 0 ? change : {}) }))
  const compared = list => compareHoles(holes, list).map(issue => issue.kind)
  assert.deepEqual(compared(actual({})), [])
  assert.deepEqual(compared(actual({ x: first.x + 5 })), ['hole_missing', 'hole_extra'])
  assert.deepEqual(compared(actual({ diameter: 100 })), ['hole_size'])
  assert.deepEqual(compared(actual({ plated: true })), ['hole_plated'])
  assert.deepEqual(compared(undefined), ['hole_missing'])
  assert.deepEqual(compareHoles([], undefined), [])
})
