import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { toBoard, toParts } from '../src/eda-pcb.js'
import { assignPorts, checkFixed, fixedPlaces, mechanicalBlock } from '../src/fixed.js'
import { createDrcRunner, createGeometryRunner, pcbInstructions } from '../src/gates/pcb.js'
import { readContract, runLedger } from '../src/ledger.js'
import { boardOutline } from '../src/outline.js'
import { PLACEMENT_KINDS, checkBoard, componentRows, copperLayers, placePart, placeSlots, resolvePlan } from '../src/pcb-check.js'
import { INTAKE_INSTRUCTIONS } from '../src/run.js'
import { boardSides, checkSides } from '../src/sides.js'

const SIZE = ['M1', '板子尺寸', '50x30mm']
const contract = (...rows) => ({ items: Object.fromEntries(rows.map(([id, text, value, kind = 'mechanical', source = 'user']) => [id, { id, kind, ...(kind === 'mechanical' ? { role: /元件放哪面/u.test(text) ? 'sides' : /板子(?:尺寸|外形)/u.test(text) ? 'board' : /^(?:板内)?(?:缺口|开槽)/u.test(text) ? 'board_detail' : /(?:安装|螺丝)孔/u.test(text) ? 'hole' : /^(?:放|装|朝|在|中心|底面，|顶面，)/u.test(value ?? '') ? 'place' : /禁放|不放元件|不能放元件/u.test(text) ? 'keepout' : 'other' } : {}), source, text, ...(value !== undefined ? { value } : {}) }])) })
const sidesOf = (...rows) => { const c = contract(SIZE, ...rows); return boardSides(c, boardOutline(c).size) }
const mm = value => Math.round(value * 0.0254 * 100) / 100

// ---------- 契约 ----------

test('元件放哪面：几种写法都认；没写按只放顶面；说不清的报出来', () => {
  const allowed = value => { const { allowed, from, problems } = sidesOf(['M2', '元件放哪面', value]); assert.deepEqual([from, problems], ['M2', []], value); return allowed }
  assert.deepEqual(sidesOf().allowed, [1])
  for (const value of ['只放顶面', '单面', '单面贴片', '不能放底面', '底面不放', '元件都放在顶层', '只能放顶面', '元件只放正面', '只放顶面。']) assert.deepEqual(allowed(value), [1], value)
  for (const value of ['两面都可以放', '双面', '顶面和底面', '顶面和底面都可以放', '正反面都行', '双面贴片', '元件两面都可以放', '正反两面都可以放']) assert.deepEqual(allowed(value), [1, 2], value)
  for (const value of ['只放底面', '全部放底面', '顶面不放元件']) assert.deepEqual(allowed(value), [2], value)
  // 整句对得上才认：逐个词拼意思会读反
  for (const value of ['看情况', '底面能放元件', '底面都可以放', '放底面都行', '底面行', '所有元件都可以放底面', '底面只放贴片', '底面只能放贴片', '只放顶面，只放底面', '只放顶面或底面', '放不放底面都行', '可以不放顶面', '能放顶面的都放顶面', '两面都可以放，优先顶面', '顶面不放，底面不放', '放底面', '底面', '尽量放顶面']) assert.match(sidesOf(['M2', '元件放哪面', value]).problems[0]?.reason ?? '', /说不清是只放一面还是两面都可以放/u, value)
  // 只照标记认：写在制造要求里的不算，由提醒说出来
  assert.deepEqual(sidesOf(['MF1', '双面贴片', undefined, 'manufacturing']).allowed, [1])
  assert.match(mechanicalBlock(contract(SIZE, ['M2', '元件放哪面', '看情况'])).reason, /正反面要求没法照着做：M2/u)
})

test('禁放区：认哪一面、大小和中心；不当成板子尺寸、板框和连接器', () => {
  const zones = (text, value) => { const { zones, problems } = sidesOf(['M2', text, value]); assert.deepEqual(problems, [], `${text} ${value}`); return zones.map(zone => [zone.layer, zone.box.map(mm), zone.circle && mm(zone.circle.r)]) }
  assert.deepEqual(zones('底面 20x10mm @ (25,15) 不放元件'), [[2, [15, 10, 35, 20], undefined]])
  assert.deepEqual(zones('贴电池，不能放元件', '底面 20x10mm @ (25,15)'), [[2, [15, 10, 35, 20], undefined]])
  assert.deepEqual(zones('禁放区', '顶面 直径 10mm @ (25,15) (10,10)'), [[1, [20, 10, 30, 20], 5], [1, [5, 5, 15, 15], 5]])
  assert.deepEqual(zones('禁放区', '4x4mm @ (10,10)'), [[undefined, [8, 8, 12, 12], undefined]])
  assert.match(sidesOf(['M2', '底面左半边 10mm 不放元件']).problems[0].reason, /“左半边 10mm 不放元件” 不是禁放区的写法/u)
  for (const [value, why] of [['底面 20x10mm', /没有写中心坐标/u], ['底面 @ (25,15)', /没有写大小/u], ['底面 20x10mm @ (25,15)；顶面 5x5mm @ (3,3)', /分几条写/u], ['底面 20x10mm @ (25,15)，顶面 (5,5)', /写了几个面/u], ['底面 20x10mm @ (25,15)，厚 5mm', /“厚 5mm”/u], ['底面 20x10 @ (25,15)', /20x10 @/u]]) assert.match(sidesOf(['M2', '禁放区', value]).problems[0].reason, why, value)
  assert.match(sidesOf(['M2', '禁放区', '底面 4x4mm @ (80,10)']).problems[0].reason, /在板子外面/u)
  // 安装孔的避让圈归安装孔
  assert.deepEqual(sidesOf(['M2', '安装孔周围不放元件', '3.2mm @ (4,4)']).zones, [])
  const c = contract(['M2', 'USB 口下方不放元件', '底面 20x10mm @ (25,15)'], SIZE)
  assert.equal(mm(boardOutline(c).size.width), 50)
  assert.deepEqual(boardOutline(c).unsupported, [])
  assert.deepEqual(fixedPlaces(c).ports, [])
  assert.equal(mechanicalBlock(c), undefined)
})

test('指定放哪面：连接器带方向、只说面，别的器件点名；电池、外壳的底面不算', () => {
  const ports = (text, value) => { const { ports, problems } = fixedPlaces(contract(SIZE, ['M3', text, value])); assert.deepEqual(problems, [], text); return ports.map(({ facing, layer, along }) => [facing, layer, along && mm(along)]) }
  assert.deepEqual(ports('Type-C', '放底面，朝左，中心离下边 15mm'), [['left', 2, 15]])
  assert.deepEqual(ports('Type-C 口', '底面，朝左，y=15mm'), [['left', 2, 15]])
  assert.deepEqual(ports('Type-C 口', '朝左，y=15mm'), [['left', undefined, 15]])
  assert.deepEqual(ports('按键', '放在背面'), [[undefined, 2, undefined]])
  assert.deepEqual(ports('L1', '放底面'), [[undefined, 2, undefined]])
  assert.deepEqual(ports('温湿度传感器', '装在顶面'), [[undefined, 1, undefined]])
  assert.deepEqual(ports('电池贴在底面，厚 5mm'), [])
  assert.deepEqual(ports('按键要从外壳的底面伸出来'), [])
  assert.deepEqual(ports('元件放哪面', '两面都可以放'), [])
})

test('放宽：只认标了 relax、用户同意的；几个位号可以写在一起', () => {
  const relaxed = (value, source = 'user') => { const { waived, backs, problems } = boardSides({ items: { M2: { id: 'M2', kind: 'mechanical', role: 'relax', source, text: '放宽', value } } }); return problems.length > 0 ? problems[0].reason : [Object.keys(waived), Object.keys(backs)] }
  assert.deepEqual(relaxed('U2 的输入电容可以放另一面'), [['U2'], []])
  assert.deepEqual(relaxed('U2、U1001 的输入电容可以放底面的背面'.replace('底面的', '')), [['U2', 'U1001'], []])
  assert.deepEqual(relaxed('J1 背面可以放元件'), [[], ['J1']])
  assert.deepEqual(relaxed('J1001、CN_J1 和 USB1 的另一面允许放元件'), [[], ['J1001', 'CN_J1', 'USB1']])
  assert.deepEqual(relaxed('j1、J2 的背面都可以摆放元件'), [[], ['J1', 'J2']])
  for (const ref of ['SWD', 'DC-IN', 'J1-1', '排针1', 'J1+']) assert.deepEqual(relaxed(`${ref} 背面可以放元件`), [[], [ref]], ref)
  assert.deepEqual(relaxed('U2 的输入电容可以放另一面', 'assumed'), [[], []], '还没确认的不算')
  for (const value of ['J1 背面不能放元件', 'U2 的输入电容放底面', 'SY8088（U2）的输入电容可以放另一面', '背面可以放元件', '连接器背面可以放元件', 'U2 的电容可以放另一面', 'J1 背面可以放元件，但不要太高']) assert.match(relaxed(value), /认不出。放宽写成/u, value)
  assert.deepEqual(sidesOf(['M2', 'U2 的输入电容可以放另一面']).waived, {}, '没标 relax 的不算，由提醒说出来')
})

test('许愿的说明里要问元件放哪面', () => {
  assert.match(INTAKE_INSTRUCTIONS, /元件放哪面必须有一条/u)
})

// ---------- 换算：数据是 V4.1.140 里实测的，顶层 0° 和底层 90° ----------

const RAW = {
  d1top: { ref: 'D1', lcsc: '', footprint: 'SOT', layer: 1, x: 6500.3, y: 1500.7, rotation: 0, bbox: { minX: 6474.7095, minY: 1476.015, maxX: 6538.883, maxY: 1525.385 }, pads: [
    { number: '1', net: 'A', layer: 1, x: 6520, y: 1486.9, rotation: 90, pad: ['RECT', 7.9, 11.8, 0], hole: null },
    { number: '2', net: 'B', layer: 1, x: 6520, y: 1514.5, rotation: 90, pad: ['RECT', 7.9, 11.8, 0], hole: null },
    { number: '3', net: 'GND', layer: 1, x: 6480.6, y: 1500.7, rotation: 90, pad: ['RECT', 7.9, 11.8, 0], hole: null }] },
  d1bottom: { ref: 'D1', lcsc: '', footprint: 'SOT', layer: 2, x: 6500.3, y: 1500.7, rotation: 90, bbox: { minX: 6475.615, minY: 1475.1095, maxX: 6524.985, maxY: 1539.283 }, pads: [
    { number: '1', net: 'A', layer: 2, x: 6486.5, y: 1520.4, rotation: 0, pad: ['RECT', 7.9, 11.8, 0], hole: null },
    { number: '2', net: 'B', layer: 2, x: 6514.1, y: 1520.4, rotation: 0, pad: ['RECT', 7.9, 11.8, 0], hole: null },
    { number: '3', net: 'GND', layer: 2, x: 6500.3, y: 1481, rotation: 0, pad: ['RECT', 7.9, 11.8, 0], hole: null }] },
  j1top: { ref: 'J1', lcsc: '', footprint: 'USB-C', layer: 1, x: 2000.3, y: 1500.7, rotation: 0, bbox: { minX: 1806.298, minY: 1295.145, maxX: 2194.302, maxY: 1623.799 }, pads: [
    { number: 'A5', net: 'CC', layer: 1, x: 1951.1, y: 1598.1, rotation: 0, pad: ['RECT', 11.8, 51.2, 0], hole: null },
    { number: '1', net: 'GND', layer: 12, x: 2170.6, y: 1567.9, rotation: 0, pad: ['OVAL', 47.2, 78.7], hole: ['SLOT', 31.496, 59.055] }] },
  j1bottom: { ref: 'J1', lcsc: '', footprint: 'USB-C', layer: 2, x: 2000.3, y: 1500.7, rotation: 90, bbox: { minX: 1794.745, minY: 1306.698, maxX: 2123.399, maxY: 1694.702 }, pads: [
    { number: 'A5', net: 'CC', layer: 2, x: 2097.7, y: 1451.5, rotation: 90, pad: ['RECT', 11.8, 51.2, 0], hole: null },
    { number: '1', net: 'GND', layer: 12, x: 2067.5, y: 1671, rotation: 90, pad: ['OVAL', 47.2, 78.7], hole: ['SLOT', 31.496, 59.055] }] },
}
const near = (actual, expected, limit = 0.11) => actual.forEach((value, index) => assert.ok(Math.abs(value - expected[index]) <= limit, `${actual} 应为 ${expected}`))

test('放在底层：先上下镜像再旋转，和编辑器实测的一致；通孔焊盘还在每一层', () => {
  for (const [top, bottom] of [[RAW.d1top, RAW.d1bottom], [RAW.j1top, RAW.j1bottom]]) {
    const part = toParts([top])[top.ref]
    const placed = placePart(part, { x: bottom.x, y: bottom.y, rotation: bottom.rotation, layer: 2 })
    near(placed.box, [bottom.bbox.minX, bottom.bbox.minY, bottom.bbox.maxX, bottom.bbox.maxY])
    placed.pads.forEach((pad, index) => {
      const want = bottom.pads[index]
      near([pad.x, pad.y], [want.x, want.y])
      assert.deepEqual([pad.layer, pad.rot], [want.layer, want.rotation])
    })
  }
  // 槽孔也镜像：J1 的定位孔在 (−114.17, 47.465)，导出的钻孔文件里落在 (3347.5, 1385.8)
  const [slot] = placeSlots({ ref: 'J1', slots: [{ x: -114.17, y: 47.465, r: 11.811 }] }, { x: 3300, y: 1500, rotation: 90, layer: 2 })
  near([slot.x, slot.y], [3347.5, 1385.8])
})

test('读回：器件已经在底层时，反算出的封装和在顶层时一样（重画不会算错）', () => {
  for (const [top, bottom] of [[RAW.d1top, RAW.d1bottom], [RAW.j1top, RAW.j1bottom]]) {
    const want = toParts([top])[top.ref]
    const got = toParts([bottom])[top.ref]
    near(got.bbox, want.bbox)
    got.pads.forEach((pad, index) => {
      near([pad.x, pad.y], [want.pads[index].x, want.pads[index].y])
      assert.deepEqual([pad.layer, pad.rot], [want.pads[index].layer, want.pads[index].rot])
    })
  }
  // 编辑器给的角度带尾数，不能算出 359.99999
  const odd = { ...RAW.d1bottom, pads: RAW.d1bottom.pads.map(pad => ({ ...pad, rotation: -0.00000000000001 })) }
  assert.equal(toParts([odd]).D1.pads[0].rot, 90)
})

// ---------- 分面检查 ----------

const chip = (ref, nets, half = 30) => ({
  ref, lcsc: 'C1', footprint: '0603', bbox: [-58, -29, 58, 29],
  pads: [-half, half].map((x, index) => ({ number: String(index + 1), net: nets[index], layer: 1, x, y: 0, rot: 0, shape: 'RECT', w: 32, h: 34, hole: false })),
  label: { text: ref, size: 45, length: 41 },
})
const HEADER = { ref: 'J1', lcsc: 'C2', footprint: 'HDR', bbox: [-100, -50, 100, 50], pads: [-50, 50].map((x, index) => ({ number: String(index + 1), net: ['VCC', 'GND'][index], layer: 12, x, y: 0, rot: 0, shape: 'ELLIPSE', w: 60, h: 60, hole: true })), label: { text: 'J1', size: 45, length: 41 } }
const NETS = { VCC: { kind: 'power' }, GND: { kind: 'ground' }, SIG: { kind: 'signal' }, SW: { kind: 'signal' }, VOUT: { kind: 'power' } }
const kindsOf = (components, parts, extra = {}) => {
  const { board, problems } = resolvePlan({ board: { width: 1000, height: 800 }, components, ...extra }, parts, NETS)
  assert.deepEqual(problems, [])
  return checkBoard(board, { nets: NETS }).filter(issue => PLACEMENT_KINDS.has(issue.kind))
}

test('摆放：side 只认 top、bottom；放底面要写理由；没写 side 的在顶面', () => {
  const parts = { R1: { ...chip('R1', ['SIG', 'GND']), label: undefined } }
  const one = (extra) => resolvePlan({ board: { width: 1000, height: 800 }, components: [{ ref: 'R1', x: 300, y: 300, ...extra }] }, parts, NETS)
  assert.equal(one({}).board.comps[0].layer, 1)
  assert.match(one({ side: 'back' }).problems[0], /side 只能是 top/u)
  assert.match(one({ side: 'bottom' }).problems[0], /没写 because/u)
  const { board, problems } = one({ side: 'bottom', because: '契约 M3' })
  assert.deepEqual(problems, [])
  assert.deepEqual([board.comps[0].layer, board.pads.map(pad => pad.layer)], [2, [2, 2]])
  // 底层的走线接底层的贴片焊盘，顶层的接不上
  const track = layer => { const { board } = resolvePlan({ board: { width: 1000, height: 800 }, components: [{ ref: 'R1', x: 300, y: 300, side: 'bottom', because: '试' }], tracks: [{ net: 'SIG', layer, width: 10, points: ['R1.1', [270, 400]] }] }, parts, NETS); return checkBoard(board, {}).filter(issue => issue.kind === 'dangling').length }
  assert.equal(track(2), 1)
  assert.equal(track(1), 2)
})

test('外框只在同一面比；通孔脚穿到另一面时要避开；贴片可以正背面重叠', () => {
  const parts = { R1: chip('R1', ['SIG', 'GND']), R2: chip('R2', ['SIG', 'GND']), J1: HEADER }
  const at = (ref, x, y, side, label) => ({ ref, x, y, ...(side ? { side: 'bottom', because: '试' } : {}), label: { x: label?.[0] ?? x, y: label?.[1] ?? y + 60 } })
  const far = at('J1', 800, 600, false, [800, 680])
  assert.deepEqual(kindsOf([at('R1', 300, 300), at('R2', 300, 300, true), far], parts), [])
  assert.deepEqual(kindsOf([at('R1', 300, 300, true), at('R2', 300, 300, true, [300, 240]), far], parts).map(issue => issue.kind).filter(kind => !kind.startsWith('label')), ['body_overlap', 'outline_on_pad', 'outline_on_pad', 'outline_on_pad', 'outline_on_pad'])
  const through = kindsOf([at('J1', 300, 300, false, [300, 380]), at('R1', 300, 300, true, [300, 230]), at('R2', 800, 600)], parts)
  assert.deepEqual([...new Set(through.map(issue => issue.kind))], ['outline_on_pad'])
  assert.match(through[0].message, /J1 放在另一面，通孔脚会穿过来/u)
})

test('位号：底层的和底层的比，压到顶层的焊盘不算；读回要在底层丝印上', () => {
  const parts = { R1: chip('R1', ['SIG', 'GND']), R2: chip('R2', ['SIG', 'GND']) }
  const plan = (label) => [{ ref: 'R1', x: 300, y: 300, side: 'bottom', because: '试', label }, { ref: 'R2', x: 300, y: 365, label: { x: 300, y: 425 } }]
  assert.deepEqual(kindsOf(plan({ x: 300, y: 360 }), parts), [])
  const both = [{ ref: 'R1', x: 300, y: 300, side: 'bottom', because: '试', label: { x: 300, y: 360 } }, { ref: 'R2', x: 300, y: 365, side: 'bottom', because: '试', label: { x: 300, y: 425 } }]
  assert.deepEqual([...new Set(kindsOf(both, parts).map(issue => issue.kind))].sort(), ['label_far', 'label_on_body', 'label_on_pad'])
  assert.deepEqual(kindsOf(plan({ x: 300, y: 360, rotation: 180 }), parts).map(issue => issue.kind), ['label_direction'])

  const raw = layer => ({ components: [{ ...RAW.d1bottom, label: { layer, rotation: 90, size: 40, visible: true, bbox: { minX: 6480.3, minY: 1543.65, maxX: 6520.3, maxY: 1580.95 } } }], copper: { lines: [], vias: [], pours: [], polylines: [{ id: 'o', layer: 11, width: 10, bbox: {}, source: [6000, 1000, 'L', 7000, 1000, 7000, 2000, 6000, 2000, 6000, 1000] }] } })
  const missing = layer => checkBoard(toBoard(raw(layer)), {}).filter(issue => issue.kind === 'label_missing')
  assert.deepEqual(missing(4), [])
  assert.match(missing(3)[0].message, /底层丝印/u)
})

test('成排的器件：正反面的不算一排', () => {
  const comp = (ref, x, layer) => ({ ref, layer, box: [x, 0, x + 100, 50] })
  const pads = (ref, x, layer) => [{ ref, layer, x, y: 25 }, { ref, layer, x: x + 80, y: 25 }]
  const board = (second) => ({ comps: [comp('R1', 0, 2), comp('R2', 120, second)], pads: [...pads('R1', 0, 2), ...pads('R2', 120, second)] })
  assert.deepEqual(componentRows(board(2)), [{ direction: 'h', refs: ['R1', 'R2'] }])
  assert.deepEqual(componentRows(board(1)), [])
})

test('契约许不许放、禁放区：点名的器件可以例外；另一面的通孔脚不能穿进禁放区', () => {
  const comp = (ref, layer, box) => ({ ref, layer, box })
  const pin = { ref: 'J1', id: 'J1.1', layer: 12, x: 500, y: 500, w: 60, h: 60 }
  const board = { comps: [comp('R1', 1, [0, 0, 100, 50]), comp('R2', 2, [200, 0, 300, 50]), comp('J1', 1, [400, 400, 600, 600])], pads: [pin] }
  const top = { allowed: [1], zones: [], from: 'M2' }
  assert.match(checkSides(board, top)[0].message, /^R2 放在底面，契约 M2 只放顶面.*由用户选/u)
  assert.deepEqual(checkSides(board, top, [{ ref: 'R2', layer: 2 }]), [])
  assert.match(checkSides(board, { allowed: [2], zones: [] })[0].message, /^R1、J1 放在顶面/u)
  const zone = (layer, box) => checkSides(board, { allowed: [1, 2], zones: [{ id: '禁放区 M4', layer, box }] }).map(issue => issue.message).join('；')
  assert.match(zone(2, [250, 20, 350, 90]), /R2 的外框进了禁放区 M4（底面/u)
  assert.equal(zone(1, [250, 20, 350, 90]), '')
  assert.match(zone(undefined, [250, 20, 350, 90]), /两面/u)
  assert.match(zone(2, [480, 480, 520, 520]), /J1 放在顶面，通孔脚 J1\.1 会穿到/u)
  assert.equal(zone(2, [410, 410, 440, 440]), '')
})

test('固定的连接器放底面：开口方向镜像后再转；放错面、只指定面的都核对', () => {
  const USB = { ref: 'J1', footprint: 'USB-C', bbox: [-194, -205, 194, 123], pads: [{ number: '1', net: 'VBUS', layer: 1, x: 0, y: 97, rot: 0, shape: 'RECT', w: 12, h: 50, hole: false }] }
  const check = (value, at, fixed = { opening: 'down' }) => {
    const { ports } = fixedPlaces(contract(SIZE, ['M3', 'Type-C 口', value]))
    const { assigned, problems } = assignPorts({ board: { fixed: [{ constraint: 'M3', ref: 'J1', because: '焊盘在上侧', ...fixed }] } }, ports, { J1: USB })
    assert.deepEqual(problems, [])
    return checkFixed({ width: 1968.5, height: 1181.1, comps: [{ ref: 'J1', rotation: at.rotation, layer: at.layer, box: placePart(USB, at).box }] }, { holes: [], assigned }).map(issue => issue.message).join('；')
  }
  const y = 15 / 0.0254
  // 顶面转 270° 朝左；底面先上下镜像，开口朝上，转 90° 才朝左
  assert.equal(check('朝左，y=15mm', { x: 205, y, rotation: 270, layer: 1 }), '')
  assert.equal(check('底面，朝左，y=15mm', { x: 205, y, rotation: 90, layer: 2 }), '')
  assert.match(check('底面，朝左，y=15mm', { x: 205, y, rotation: 270, layer: 2 }), /开口朝右：rotation 要写 90/u)
  assert.match(check('底面，朝左，y=15mm', { x: 205, y, rotation: 270, layer: 1 }), /放在顶面，契约 M3 要放底面：side 要写 bottom/u)
  assert.equal(check('放底面', { x: 900, y, rotation: 0, layer: 2 }, {}), '')
  assert.match(check('放底面', { x: 900, y, rotation: 0, layer: 1 }, {}), /side 要写 bottom/u)
})

test('安装孔的避让圈两面都算；契约写明只避让一面时，另一面只让开孔', () => {
  const check = (value, layer, left) => { const { holes } = fixedPlaces(contract(SIZE, ['M2', '安装孔', value])); return checkFixed({ comps: [{ ref: 'R1', layer, box: [left, 0, left + 50, 300] }] }, { holes, assigned: [] }).length }
  const x = 4 / 0.0254 + 90 // 离圆心 90 mil：在 6 mm 的圈里，在 3.2 mm 的孔外
  assert.equal(check('3.2mm @ (4,4)，避让 6mm', 1, x), 1)
  assert.equal(check('3.2mm @ (4,4)，避让 6mm', 2, x), 1)
  assert.equal(check('3.2mm @ (4,4)，避让 6mm，只避让顶面', 1, x), 1)
  assert.equal(check('3.2mm @ (4,4)，避让 6mm，只避让顶面', 2, x), 0)
  assert.equal(check('3.2mm @ (4,4)，避让 6mm，只避让顶面', 2, x - 25), 1)
})

// ---------- 去耦电容放另一面 ----------

const pad = (ref, number, net, x, y, layer = 1) => ({ id: `${ref}.${number}`, ref, number, net, layer, x, y, rot: 0, shape: 'RECT', w: 20, h: 20, hole: layer === 12 })
const via = (net, x, y) => ({ net, x, y, hole: 12, diameter: 24, id: `${net}@${x},${y}` })
const line = (net, layer, x1, y1, x2, y2) => ({ net, layer, width: 15, x1, y1, x2, y2, id: `${net} ${layer} ${x1}` })
// U1 在顶面：1 脚 VCC (300, 300)、2 脚 GND (300, 200)；C1 在底面正对着：1 脚 VCC (340, 300)、2 脚 GND (340, 200)
const decapBoard = ({ pads = [], tracks, vias, pours = [], cap = 2 } = {}) => ({
  width: 1000, height: 600, comps: [], pours,
  pads: [pad('U1', '1', 'VCC', 300, 300), pad('U1', '2', 'GND', 300, 200), pad('C1', '1', 'VCC', 340, 300, cap), pad('C1', '2', 'GND', 340, 200, cap), ...pads],
  vias: vias ?? [via('VCC', 320, 340), via('GND', 320, 160)],
  tracks: tracks ?? [line('VCC', 1, 300, 300, 320, 340), line('VCC', 2, 320, 340, 340, 300), line('GND', 1, 300, 200, 320, 160), line('GND', 2, 320, 160, 340, 200)],
})
const decaps = (board, options = {}) => checkBoard(board, { nets: NETS, ...options }).filter(issue => issue.kind.startsWith('decap'))

test('背面去耦：电源、地都就近打了过孔就算；没过孔、只是同网络没接上的不算', () => {
  assert.deepEqual(decaps(decapBoard()), [])
  const none = decaps(decapBoard({ vias: [], tracks: [] }))
  assert.deepEqual(none.map(issue => issue.kind), ['decap_via'])
  assert.match(none[0].message, /U1 的电源 VCC：去耦电容 C1 在另一面.*没有用过孔连起来.*C1\.2 旁边没有接上.*U1\.2 旁边没有接上/u)
  // 过孔就在旁边，但底层没有线接到电容
  const loose = decaps(decapBoard({ tracks: decapBoard().tracks.filter(track => !(track.net === 'VCC' && track.layer === 2)) }))
  assert.match(loose[0].message, /没有用过孔连起来/u)
  assert.doesNotMatch(loose[0].message, /地脚|C1\.2/u)
  // 摆放时还没有过孔，这一条不查
  assert.ok(!PLACEMENT_KINDS.has('decap_via'))
  assert.ok(PLACEMENT_KINDS.has('decap_side'))
})

test('背面去耦：直线距离近、绕到过孔很远的不算；地过孔远的报是哪一个', () => {
  const far = decapBoard({ vias: [via('VCC', 320, 440), via('GND', 320, 160)], tracks: [line('VCC', 1, 300, 300, 320, 440), line('VCC', 2, 320, 440, 340, 300), ...decapBoard().tracks.slice(2)] })
  assert.match(decaps(far)[0].message, /U1\.1 经过孔到 C1\.1 一共 2\d\d(?:\.\d)? mil，超过 200 mil/u)
  const ground = decapBoard({ vias: [via('VCC', 320, 340), via('GND', 320, 60)], tracks: [...decapBoard().tracks.slice(0, 2), line('GND', 1, 300, 200, 320, 60), line('GND', 2, 320, 60, 340, 200)] })
  assert.match(decaps(ground)[0].message, /C1\.2 离最近的接地过孔 1\d\d(?:\.\d)? mil，超过 100 mil；芯片的地脚 U1\.2 离最近的接地过孔/u)
  // 地靠两面的覆铜接到过孔也算
  assert.deepEqual(decaps(decapBoard({ tracks: decapBoard().tracks.slice(0, 2), pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }] })), [])
})

test('背面去耦：四层板可以各接一个过孔到电源平面；通孔焊盘当过孔用；芯片没有地脚时不查那一半', () => {
  const split = { vias: [via('VCC', 300, 340), via('VCC', 340, 340), via('GND', 320, 160)], tracks: [line('VCC', 1, 300, 300, 300, 340), line('VCC', 2, 340, 340, 340, 300), ...decapBoard().tracks.slice(2)] }
  assert.deepEqual(decaps(decapBoard({ ...split, pours: [{ net: 'VCC', layer: 16 }] })), [])
  assert.match(decaps(decapBoard(split))[0].message, /没有用过孔连起来/u)
  const pin = decapBoard({ pads: [pad('J1', '1', 'GND', 320, 160, 12)], vias: [via('VCC', 320, 340)] })
  assert.deepEqual(decaps(pin), [])
  const bare = decapBoard({ tracks: decapBoard().tracks.filter(track => !(track.net === 'GND' && track.layer === 1)) })
  assert.match(decaps(bare)[0].message, /芯片的地脚 U1\.2 旁边没有/u)
  assert.deepEqual(decaps({ ...bare, pads: bare.pads.filter(item => item.id !== 'U1.2') }), [])
})

test('背面去耦：同面的合格就不看另一面；通孔脚的芯片每一面都算同面；都太远照旧报 decap_far', () => {
  const extra = decapBoard({ vias: [], tracks: [], pads: [pad('C2', '1', 'VCC', 200, 300), pad('C2', '2', 'GND', 200, 250)] })
  assert.deepEqual(decaps(extra), [])
  const dip = decapBoard({ vias: [], tracks: [] })
  dip.pads[0] = pad('U1', '1', 'VCC', 300, 300, 12)
  assert.deepEqual(decaps(dip), [])
  const away = decapBoard()
  away.pads[2] = pad('C1', '1', 'VCC', 600, 300, 2)
  assert.deepEqual(decaps(away).map(issue => issue.kind), ['decap_far'])
})

test('开关电源芯片：输入端要有同面的电容，输出端不要求；用户同意的例外还要查过孔', () => {
  // U1.3 接开关节点 SW，L1 接 SW 和 VOUT；U1.4 是输出反馈
  const coil = [pad('U1', '3', 'SW', 400, 300), pad('L1', '1', 'SW', 500, 300), pad('L1', '2', 'VOUT', 600, 300)]
  const input = decaps(decapBoard({ pads: coil }))
  assert.deepEqual(input.map(issue => issue.kind), ['decap_side'])
  assert.match(input[0].message, /U1 是开关电源芯片，它的电源 VCC 只在另一面有电容（C1）.*用户同意后/u)
  assert.deepEqual(decaps(decapBoard({ pads: coil }), { waived: { U1: 'E9' } }), [])
  assert.deepEqual(decaps(decapBoard({ pads: coil, vias: [], tracks: [] }), { waived: { U1: 'E9' } }).map(issue => issue.kind), ['decap_via'])
  assert.deepEqual(decaps(decapBoard({ pads: [...coil, pad('C2', '1', 'VCC', 200, 300), pad('C2', '2', 'GND', 200, 250)] })), [])
  // 电感直接接着这个电源网络的（这里的 VOUT），另一面的电容按普通规则查
  const output = decapBoard({ pads: [...coil.slice(0, 2), pad('L1', '2', 'VCC', 600, 300)] })
  assert.deepEqual(decaps(output), [])
  // 三个脚以上的共模电感不算
  assert.deepEqual(decaps(decapBoard({ pads: [...coil, pad('L1', '3', 'SIG', 500, 350)] })), [])
})

// ---------- 走一遍闸门 ----------

const PARTS = { U1: { ref: 'U1', lcsc: 'C9', footprint: 'SOT', bbox: [-40, -80, 40, 80], pads: [{ number: '1', net: 'VCC', layer: 1, x: 0, y: 50, rot: 0, shape: 'RECT', w: 20, h: 20, hole: false }, { number: '2', net: 'GND', layer: 1, x: 0, y: -50, rot: 0, shape: 'RECT', w: 20, h: 20, hole: false }] }, C1: { ...chip('C1', ['VCC', 'GND'], 50), label: undefined }, J1: { ...HEADER, label: undefined } }
const PLAN = {
  board: { width: 1000, height: 800 },
  components: [{ ref: 'U1', x: 300, y: 300 }, { ref: 'C1', x: 340, y: 300, rotation: 270, side: 'bottom', because: '正对着 U1 的电源脚' }, { ref: 'J1', x: 700, y: 600 }],
  // C1 在底面转 270°：1 脚 (−50, 0) → (340, 350)，2 脚 → (340, 250)
  tracks: [
    { net: 'VCC', layer: 1, width: 15, points: ['U1.1', [300, 400]] },
    { net: 'VCC', layer: 2, width: 15, points: [[300, 400], [300, 390], 'C1.1'] },
    { net: 'VCC', layer: 1, width: 15, points: [[300, 400], [500, 600], 'J1.1'] },
  ],
  vias: [{ net: 'VCC', x: 300, y: 400 }, { net: 'GND', x: 300, y: 190 }],
  pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }],
  currents: { VCC: { amps: 0.2, from: 'E1' } },
}
const CIRCUIT = { nets: [{ name: 'VCC', kind: 'power', pins: ['U1.1', 'C1.1', 'J1.1'] }, { name: 'GND', kind: 'ground', pins: ['U1.2', 'C1.2', 'J1.2'] }] }
const clone = value => JSON.parse(JSON.stringify(value))

function readBackOf(plan) {
  const { board } = resolvePlan(plan, PARTS, NETS, { layers: copperLayers(2) })
  return {
    components: board.comps.map(comp => ({ id: comp.ref, ref: comp.ref, lcsc: '', footprint: PARTS[comp.ref].footprint, layer: comp.layer, x: comp.x, y: comp.y, rotation: comp.rotation, bbox: { minX: comp.box[0], minY: comp.box[1], maxX: comp.box[2], maxY: comp.box[3] }, pads: board.pads.filter(item => item.ref === comp.ref).map(item => ({ number: item.number, net: item.net, layer: item.layer, x: item.x, y: item.y, rotation: item.rot, pad: [item.shape, item.w, item.h], hole: item.hole ? ['ROUND', 30] : null })) })),
    copper: { lines: board.tracks.map((track, index) => ({ ...track, id: `l${index}` })), arcs: 0, vias: board.vias.map((item, index) => ({ ...item, id: `v${index}` })), polylines: [{ id: 'o', layer: 11, width: 10, bbox: { minX: -5, minY: -5, maxX: 1005, maxY: 805 }, source: [0, 0, 'L', 1000, 0, 1000, 800, 0, 800, 0, 0] }], pours: board.pours.map((pour, index) => ({ id: `p${index}`, ...pour })) },
    ratlines: { total: 0, items: [] },
  }
}

async function project(policy, { items = [], circuit = CIRCUIT } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-sides-'))
  await runLedger('init', { project_dir: dir, wish: '双面板', items: [
    { id: 'E1', kind: 'electrical', source: 'user', text: '供电电流', value: '200mA' },
    { id: 'M1', kind: 'mechanical', role: 'board', source: 'user', text: '板子尺寸', value: '25.4x20.32mm' },
    ...(policy ? [{ id: 'M2', kind: 'mechanical', role: 'sides', source: 'user', text: '元件放哪面', value: policy }] : []),
    { id: 'MF1', kind: 'manufacturing', role: 'layers', source: 'user', text: '层数', value: '2' },
    ...items,
  ] })
  await mkdir(join(dir, 'wish'), { recursive: true })
  await writeFile(join(dir, 'wish', 'schematic.json'), JSON.stringify({ revision: 1, circuit }), 'utf8')
  const calls = []
  const editor = {
    async outline() { return undefined },
    async state() { return { components: [], copper: { lines: [], vias: [], polylines: [], pours: [] } } },
    async footprints() { return clone(PARTS) },
    async draw(_dir, plan) {
      calls.push(plan)
      return { project: { projectUuid: 'u', projectName: 'p' }, created: { lines: 1, vias: 2, pours: 2 }, batches: [], saved: true, drc: { state: 'passed', totalCount: 0, failedItems: 0, groups: [], violations: [] }, ratlines: { total: 0, items: [] }, ...editor.back }
    },
    async read() { return editor.back ?? readBackOf(PLAN) },
  }
  const run = async data => createDrcRunner({ editor })({ projectDir: dir, contract: await readContract(dir), data })
  assert.equal((await run({ profile: { features: [] } })).needs.stage, 'placement')
  return { dir, editor, calls, run }
}

test('drc 和 geometry：契约许两面放时，底面的器件画到底层，读回核对放在哪一面', async () => {
  const { dir, editor, calls, run } = await project('两面都可以放')
  const asked = await run(undefined)
  assert.deepEqual(asked.needs.sides, { allowed: ['top', 'bottom'], from: 'M2' })
  const placed = await run({ board: PLAN.board, components: PLAN.components })
  assert.equal(placed.needs.stage, 'routing', JSON.stringify(placed.needs.rejected))
  assert.deepEqual(placed.needs.pads.filter(item => item.id.startsWith('C1')).map(item => [item.id, item.layer, item.x, item.y]), [['C1.1', 2, 340, 350], ['C1.2', 2, 340, 250]])
  assert.equal(placed.needs.components.find(item => item.ref === 'C1').side, 'bottom')
  // 少了接地过孔，布线这一步退回
  const { board: _board, components: _components, ...routing } = clone(PLAN)
  const rejected = await run({ ...routing, vias: routing.vias.slice(0, 1) })
  assert.ok(rejected.needs.rejected.some(message => /去耦电容 C1 在另一面，C1\.2 离最近的接地过孔.*芯片的地脚 U1\.2/u.test(message)), JSON.stringify(rejected.needs.rejected))
  const result = await run(routing)
  assert.equal(result.status, 'pass', JSON.stringify(result.needs?.rejected ?? result.note))
  assert.match(result.note, /底面有 1 个器件：C1（正对着 U1 的电源脚）/u)
  assert.deepEqual(calls.at(-1).components.map(comp => [comp.ref, comp.layer]), [['U1', 1], ['C1', 2], ['J1', 1]])
  const geometry = async () => createGeometryRunner({ editor })({ projectDir: dir, contract: await readContract(dir) })
  assert.equal((await geometry()).status, 'pass')
  // 编辑器里翻到了另一面：焊盘位置可能一样，也要报
  editor.back = readBackOf(PLAN)
  const flipped = editor.back.components.find(comp => comp.ref === 'C1')
  flipped.layer = 1
  flipped.pads.forEach((item) => { item.layer = 1 })
  assert.match((await geometry()).note, /C1 在编辑器里放在顶面，计划要放底面/u)
  assert.equal(JSON.parse(await readFile(join(dir, 'wish', 'pcb.json'), 'utf8')).plan.components[1].side, 'bottom')
  await rm(dir, { recursive: true, force: true })
})

test('drc：贴片下单的要求在摆放时就说；写了经济型却两面都贴的退回，不贴的器件不算', async () => {
  const economic = [{ id: 'MF2', kind: 'manufacturing', role: 'smt', source: 'user', text: '贴片方式', value: '经济型' }]
  const listed = { ...CIRCUIT, components: ['U1', 'C1', 'J1'].map(ref => ({ ref, lcsc: 'C1' })) }
  const place = { board: PLAN.board, components: PLAN.components }
  const free = await project('两面都可以放', { circuit: listed })
  assert.match((await free.run(undefined)).needs.assembly, /只放一面就没有特别要求；两面都放的话：.*70 × 70 mm/u)
  assert.match((await free.run(place)).needs.assembly, /标准型 PCBA（两面都要贴）.*要拼板或加工艺边/u)
  const cheap = await project('两面都可以放', { circuit: listed, items: economic })
  assert.match((await cheap.run(place)).needs.rejected.join(), /契约 MF2 写了用经济型贴片，但两面都要贴/u)
  const bare = await project('两面都可以放', { circuit: { ...listed, components: listed.components.map(item => (item.ref === 'C1' ? { ...item, dnp: true } : item)) }, items: economic })
  const passed = await bare.run(place)
  assert.deepEqual([passed.needs.stage, passed.needs.assembly], ['routing', undefined], JSON.stringify(passed.needs.rejected))
  for (const { dir } of [free, cheap, bare]) await rm(dir, { recursive: true, force: true })
})

test('drc：契约没许放底面时，摆放这一步就退回，说明由用户定', async () => {
  for (const policy of [undefined, '只放顶面']) {
    const { dir, run } = await project(policy)
    const result = await run({ board: PLAN.board, components: PLAN.components })
    assert.equal(result.needs.stage, 'placement')
    assert.match(result.needs.rejected.join('；'), /C1 放在底面，契约.*只放顶面.*由用户选加大板子还是改成两面放/u)
    await rm(dir, { recursive: true, force: true })
  }
})

test('下发的说明：不再说器件只放顶层，写明底面怎么换算、什么时候放底面', () => {
  const text = pcbInstructions()
  assert.doesNotMatch(text, /器件都放在顶层|器件只放顶层|贴片焊盘只在顶层/u)
  assert.match(text, /\(px, −py\)/u)
  assert.match(text, /side: "bottom"/u)
  assert.match(text, /开关电源芯片的输入端至少一颗电容和芯片放同一面/u)
})
