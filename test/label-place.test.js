import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { fixedPlaces } from '../src/fixed.js'
import { placeLabels } from '../src/label-place.js'
import { boxGap, checkBoard, copperLayers, labelSide, placePart, resolvePlan } from '../src/pcb-check.js'

// 0603：外框 116 × 58，位号在字号 60 时长 52。
const chip = ref => ({
  ref,
  lcsc: 'C1',
  footprint: '0603',
  bbox: [-58, -29, 58, 29],
  pads: [-30, 30].map((x, index) => ({ number: String(index + 1), net: '', layer: 1, x, y: 0, rot: 0, shape: 'RECT', w: 32, h: 34, hole: false })),
  label: { text: ref, size: 45, length: 41 },
})
/** 摆好的板：at 是 {位号: [x, y, 其他字段]}，threePins 里的多加一个脚。 */
function boardOf(at, extra = {}, size = [1000, 800], threePins = []) {
  const parts = Object.fromEntries(Object.keys(at).map(ref => [ref, chip(ref)]))
  for (const ref of threePins) parts[ref].pads.push({ ...parts[ref].pads[0], number: '3', x: 0 })
  const components = Object.entries(at).map(([ref, [x, y, more]]) => ({ ref, x, y, ...more }))
  const { board, problems } = resolvePlan({ board: { width: size[0], height: size[1] }, components, ...extra }, parts, { GND: { kind: 'ground' } })
  assert.deepEqual(problems, [])
  return { board, parts }
}
const silk = board => checkBoard(board).filter(issue => /^(label|text)_/u.test(issue.kind))
const AGREED = { id: 'MF9', allows: () => true }
const labelOf = (board, ref) => board.labels.find(label => label.ref === ref)

test('位号摆放：没写的都放好，照同一套规则核对没有问题；宽敞时用印出来 1 mm 的字', () => {
  const { board, parts } = boardOf({ R1: [200, 400], R2: [500, 200, { rotation: 90 }], C1: [800, 600, { side: 'bottom', because: '试底面' }] })
  const { placed } = placeLabels(board, parts)
  assert.deepEqual(placed.map(({ ref, size }) => [ref, size]), [['R1', 60], ['R2', 60], ['C1', 60]])
  assert.ok(board.labels.every(label => label.auto === true))
  assert.deepEqual(board.labels.map(label => label.rotation), [0, 0, 0], '竖放的器件，位号也横写')
  assert.equal(labelOf(board, 'C1').layer, 2)
  assert.deepEqual(silk(board), [])
})

test('位号摆放：同样的摆放每次结果一样；上次程序放的不留下来', () => {
  const at = { R1: [200, 400], R2: [330, 400], R3: [460, 400], C1: [330, 320], C2: [460, 480] }
  const once = boardOf(at)
  placeLabels(once.board, once.parts)
  const first = structuredClone(once.board.labels)
  placeLabels(once.board, once.parts)
  assert.deepEqual(once.board.labels, first)
  const again = boardOf(at)
  placeLabels(again.board, again.parts)
  assert.deepEqual(again.board.labels, first)
})

test('位号摆放：写了坐标的照用；同一排其余的跟它同侧对齐', () => {
  // R2 写在下方，不是程序会选的上方。
  const { board, parts } = boardOf({ R1: [200, 400], R2: [350, 400, { label: { x: 350, y: 340, size: 45 } }], R3: [500, 400] })
  placeLabels(board, parts)
  assert.deepEqual([labelOf(board, 'R2').x, labelOf(board, 'R2').y, labelOf(board, 'R2').size, labelOf(board, 'R2').auto], [350, 340, 45, undefined])
  for (const ref of ['R1', 'R3']) assert.equal(labelSide(labelOf(board, ref), board.comps.find(comp => comp.ref === ref)), 'below')
  assert.deepEqual(silk(board), [])
})

test('位号摆放：写了坐标的几个自己就没对齐，只报它们，其余的照样放好', () => {
  const { board, parts } = boardOf({ R1: [200, 400, { label: { x: 200, y: 340 } }], R2: [350, 400, { label: { x: 350, y: 462 } }], R3: [500, 400], C1: [800, 200] })
  placeLabels(board, parts)
  assert.deepEqual(silk(board).map(issue => issue.kind), ['label_row_side'])
  assert.equal(board.labels.length, 4)
})

test('位号摆放：避开过孔的孔、丝印文字和安装孔', () => {
  const at = { R1: [500, 400] }
  const free = boardOf(at)
  placeLabels(free.board, free.parts)
  const spot = labelOf(free.board, 'R1')
  const via = boardOf(at, { vias: [{ net: 'GND', x: spot.x, y: spot.y }] })
  placeLabels(via.board, via.parts)
  assert.deepEqual(silk(via.board), [])
  assert.notDeepEqual(labelOf(via.board, 'R1').box, spot.box)
  const text = boardOf(at, { texts: [{ text: '+', x: spot.x, y: spot.y }] })
  placeLabels(text.board, text.parts)
  assert.deepEqual(silk(text.board), [])
  const hole = { x: spot.x, y: spot.y + 20, diameter: 60 }
  const held = boardOf(at)
  placeLabels(held.board, held.parts, { holes: [hole] })
  assert.ok(boxGap(labelOf(held.board, 'R1').box, [hole.x, hole.y, hole.x, hole.y]) >= 30)
})

test('位号摆放：放不下 60 才缩小字号；上下只剩 40 多 mil 时贴着规则的下限也放得下', () => {
  // 板子只有 104 高：器件占 58，两边各剩 23；左右各 70 宽。竖写放不下 60。
  const narrow = boardOf({ R1: [130, 52] }, {}, [260, 104])
  placeLabels(narrow.board, narrow.parts)
  assert.deepEqual(silk(narrow.board), [])
  assert.equal(labelOf(narrow.board, 'R1').size, 60)
  // 左右不够宽，只能放上面：外框到板边 46，扣掉离板边 4，只剩 42。
  const tight = boardOf({ R1: [62, 33] }, {}, [124, 108])
  placeLabels(tight.board, tight.parts)
  assert.deepEqual(silk(tight.board), [])
  assert.equal(labelOf(tight.board, 'R1').size, 40)
})

test('位号摆放：实在放不下的报出来，写明被什么挡着、要空出多大，别的照样放好', () => {
  // U1 不是两脚件，不和 R1 算一排。
  const { board, parts } = boardOf({ R1: [62, 33], U1: [62, 95] }, {}, [124, 200], ['U1'])
  placeLabels(board, parts)
  const [issue, ...rest] = silk(board)
  assert.deepEqual(rest, [])
  assert.equal(issue.kind, 'label_no_room')
  assert.match(issue.message, /^R1 的位号找不到地方放：上方有焊盘 U1\.\d.*；右侧有板边；.*最小要空出 46 × 48 mil/u)
  assert.equal(labelOf(board, 'R1'), undefined)
  assert.ok(labelOf(board, 'U1'))

  // 一排放不下只报一条，写明每一侧是谁被挡着。
  const row = boardOf({ R1: [62, 33], C1: [62, 95] }, {}, [124, 200])
  placeLabels(row.board, row.parts)
  assert.equal(silk(row.board).length, 1)
  assert.match(silk(row.board)[0].message, /^R1、C1 排成一排，位号要在同一侧对齐，找不到地方放：上方 R1 有.*；右侧 R1 有板边，C1 有板边；/u)
})

test('位号摆放：几个器件抢同一块地方时会互相让开', () => {
  // 三列、上下两排，两排之间只够放一行字；上排的可以往上、下排的可以往下。
  const at = {}
  for (let i = 0; i < 6; i += 1) { at[`R${i}`] = [100 + i * 150, 330]; at[`C${i}`] = [100 + i * 150, 460] }
  const { board, parts } = boardOf(at, {}, [950, 600])
  placeLabels(board, parts)
  assert.equal(board.labels.length, 12)
  assert.deepEqual(silk(board), [])
})

test('位号摆放：两个公开案例去掉全部坐标后都放得好，布线后也不压过孔', async () => {
  for (const [name, layers] of [['case1-breathing-led', 2], ['case2-esp32-temp-humidity', 4]]) {
    const read = async file => JSON.parse(await readFile(new URL(`../examples/${name}/wish/${file}`, import.meta.url), 'utf8'))
    const [{ plan }, { parts }, contract] = await Promise.all([read('pcb.json'), read('pcb-parts.json'), read('contract.json')])
    const nets = Object.fromEntries(Object.values(parts).flatMap(part => part.pads).filter(pad => pad.net).map(pad => [pad.net, { kind: 'signal' }]))
    const bare = { ...plan, components: plan.components.map(({ label, ...item }) => item) }
    for (const tried of [{ board: bare.board, components: bare.components }, bare]) {
      const { board, problems } = resolvePlan(tried, parts, nets, { layers: copperLayers(layers) })
      assert.deepEqual(problems, [])
      placeLabels(board, parts, { holes: fixedPlaces(contract).holes })
      assert.equal(board.labels.length, plan.components.length)
      assert.deepEqual(silk(board), [], name)
    }
  }
})

test('位号摆放：封装里量不到文字大小的（老工程）不放', () => {
  const { label, ...part } = chip('R1')
  const { board } = resolvePlan({ board: { width: 400, height: 400 }, components: [{ ref: 'R1', x: 200, y: 200 }] }, { R1: part }, {})
  assert.deepEqual(placeLabels(board, { R1: part }), { placed: [] })
  assert.equal(board.labels, undefined)
  assert.ok(placePart(part, { x: 0, y: 0, rotation: 0 }))
})

test('位号摆放：安装孔很大、孔心离得远时也看得到', () => {
  // 3.2 mm 的孔，避让 6 mm：孔心离 R1 的外框 118 mil，孔边只有 55 mil。
  const hole = { x: 500, y: 547.2, diameter: 125.984 }
  const { board, parts } = boardOf({ R1: [500, 400] })
  placeLabels(board, parts, { holes: [hole] })
  assert.ok(boxGap(labelOf(board, 'R1').box, [hole.x, hole.y, hole.x, hole.y]) >= hole.diameter / 2)
})

test('位号摆放：圆角板框，和按整圈轮廓查的结果一样', () => {
  const arc = (cx, cy, from) => Array.from({ length: 13 }, (_, i) => { const t = (from + i * 7.5) * Math.PI / 180; return [cx + 118 * Math.cos(t), cy + 118 * Math.sin(t)] })
  const outer = [...arc(118, 118, 180), ...arc(882, 118, 270), ...arc(882, 682, 0), ...arc(118, 682, 90)]
  const cutout = { id: 'M9', points: [[440, 330], [560, 330], [560, 345], [440, 345]] }
  // R1 贴着圆角，R2 下方有开槽，R3 在板子中间。
  const { board, parts } = boardOf({ R1: [100, 100], R2: [500, 400], R3: [700, 400, { rotation: 90 }] })
  board.region = { outer, cutouts: [cutout] }
  placeLabels(board, parts)
  assert.equal(board.labels.length, 3)
  assert.deepEqual(silk(board), [])
})

test('位号摆放：只因过孔放不下的，点名过孔，不叫人挪器件', () => {
  const at = { R1: [62, 33] }
  const free = boardOf(at, {}, [124, 108])
  placeLabels(free.board, free.parts)
  assert.deepEqual(silk(free.board), [])
  const { board, parts } = boardOf(at, { vias: [{ net: 'GND', x: 45, y: 84 }, { net: 'GND', x: 80, y: 84 }] }, [124, 108])
  placeLabels(board, parts)
  assert.match(silk(board)[0].message, /^R1 的位号找不到地方放：本来放得下，被 \(45, 84\)、\(80, 84\) 的过孔占了。挪开过孔就行，不用动摆放$/u)
})

test('位号摆放：外框差得多的排成一排时，写明是对齐造成的', () => {
  const small = { ...chip('R1'), bbox: [-36, -20, 36, 20], pads: chip('R1').pads.map(pad => ({ ...pad, x: pad.x * 0.6, w: 20, h: 20 })) }
  const large = { ...chip('C1'), bbox: [-85, -39, 85, 39] }
  const { board } = resolvePlan({ board: { width: 1200, height: 1000 }, components: [{ ref: 'R1', x: 500, y: 500 }, { ref: 'C1', x: 500, y: 421 }] }, { R1: small, C1: large }, {})
  placeLabels(board, { R1: small, C1: large })
  assert.match(silk(board)[0].message, /右侧、左侧单个放得下，一排对齐了就有的够不着.*拉开距离，或者换个朝向/u)
})

test('位号摆放：竖着并排的电阻挤在一起时，同一排的位号也不重叠；为了居中宁可小一号', () => {
  const { board, parts } = boardOf({ R10: [70, 80, { rotation: 90 }], R11: [152, 80, { rotation: 90 }] }, {}, [348, 237])
  for (const part of Object.values(parts)) part.label.length = 69.9
  placeLabels(board, parts)
  assert.deepEqual(silk(board), [])
  assert.deepEqual(board.labels.map(label => label.x), [70, 152])
})

test('位号摆放：附近的器件取同一侧；位号之间不挤在一起', () => {
  const same = boardOf({ C2: [200, 120], C11: [230, 220] }, {}, [342, 293])
  for (const [ref, part] of Object.entries(same.parts)) part.label.length = ref === 'C2' ? 52 : 69.9
  placeLabels(same.board, same.parts)
  assert.equal(new Set(same.board.labels.map(label => labelSide(label, same.board.comps.find(comp => comp.ref === label.ref)))).size, 1)

  const apart = boardOf({ R10: [180, 80, { rotation: 90 }], R13: [80, 140, { rotation: 90 }] }, {}, [423, 304])
  for (const part of Object.values(apart.parts)) part.label.length = 69.9
  placeLabels(apart.board, apart.parts)
  assert.ok(boxGap(...apart.board.labels.map(label => label.box)) >= 15)
})

test('位号摆放：先放的占了别人唯一的地方时，让出来重新找', () => {
  const spots = { C2: [230, 110, 0], R4: [240, 220, 90], C5: [450, 140, 90], C15: [60, 60, 0], C8: [320, 210, 90], R18: [100, 130, 0], C13: [350, 70, 0], C25: [80, 200, 0] }
  const { board, parts } = boardOf(Object.fromEntries(Object.entries(spots).map(([ref, [x, y, rotation]]) => [ref, [x, y, { rotation }]])), {}, [526, 308])
  for (const [ref, part] of Object.entries(parts)) part.label.length = ref.length === 2 ? 52 : 69.9
  placeLabels(board, parts)
  assert.deepEqual(silk(board), [])
  assert.equal(board.labels.length, 8)
})

test('位号摆放：两排挨得近时分放上下，离得开时都放上方；离焊盘、器件都留了余量', () => {
  const stacked = (y) => {
    const { board, parts } = boardOf({ R2: [300, y], R3: [450, y], R4: [300, 200], R5: [450, 200] })
    placeLabels(board, parts)
    assert.deepEqual(silk(board), [])
    return { board, sides: ['R2', 'R3', 'R4', 'R5'].map(ref => labelSide(labelOf(board, ref), board.comps.find(comp => comp.ref === ref))) }
  }
  assert.deepEqual(stacked(350).sides, ['above', 'above', 'above', 'above'])
  const { board, sides } = stacked(310)
  assert.deepEqual(sides, ['above', 'above', 'below', 'below'])
  // 文字比估的每头长 1.4 mil，也还是没问题：画完读回来的长度不会正好等于估的。
  for (const label of board.labels) label.box = [label.box[0] - 1.4, label.box[1], label.box[2] + 1.4, label.box[3]]
  assert.deepEqual(silk(board), [])
})

test('位号摆放：整板一个字号、都居中、都横写；同类器件在同一侧', () => {
  const at = {}
  for (const [i, x] of [150, 420, 690].entries()) {
    at[`R${i}`] = [x, 650]
    at[`C${i}`] = [x + 20, 420 + i * 12]
    at[`D${i}`] = [x, 180 + i * 10, { rotation: 90 }]
  }
  const { board, parts } = boardOf(at)
  placeLabels(board, parts)
  assert.deepEqual(silk(board), [])
  assert.equal(new Set(board.labels.map(label => label.size)).size, 1)
  const compOf = ref => board.comps.find(comp => comp.ref === ref)
  const styles = refs => new Set(refs.map(ref => `${labelSide(labelOf(board, ref), compOf(ref))} ${labelOf(board, ref).rotation}`))
  const flat = Object.keys(at).filter(ref => ref[0] !== 'D')
  assert.deepEqual([...styles(flat)], ['above 0'])
  assert.deepEqual([...styles(['D0', 'D1', 'D2'])], ['right 0'])
  for (const ref of flat) assert.equal(labelOf(board, ref).x, compOf(ref).x)
  for (const ref of ['D0', 'D1', 'D2']) assert.equal(labelOf(board, ref).y, compOf(ref).y)
})

test('位号摆放：一处挤不下时只有那几个用小字号，全板最多两种；到处都挤时整板小一号', () => {
  const loose = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`R${i + 10}`, [150 + (i % 4) * 220, 250 + Math.floor(i / 4) * 180]]))
  // C1 只剩上方 49 高的一条，放得下 40；C2 只剩下方 59 高的一条，单看放得下 50，但要和 C1 用同一个小字号。
  const one = boardOf({ ...loose, C1: [500, 767], C2: [500, 88] }, {}, [1000, 845])
  const walls = [[380, 640, 620, 735], [380, 735, 438, 841], [562, 735, 620, 841], [380, 120, 620, 180], [380, 4, 438, 120], [562, 4, 620, 120]]
  one.board.comps.push(...walls.map((box, i) => ({ ref: `U${i + 1}`, layer: 1, box })))
  placeLabels(one.board, one.parts)
  assert.deepEqual(silk(one.board).filter(issue => issue.kind !== 'label_missing'), [])
  assert.deepEqual(['C1', 'C2'].map(ref => labelOf(one.board, ref).size), [40, 40])
  assert.equal(new Set(one.board.labels.map(label => label.size)).size, 2)
  assert.ok(Object.keys(loose).every(ref => labelOf(one.board, ref).size === 60))

  // 竖着并排、挨得很紧的几排：60 都放不下，不能有的大有的小。
  const tight = boardOf(Object.fromEntries(Array.from({ length: 18 }, (_, i) => [`R${i + 10}`, [150 + (i % 6) * 64, 150 + Math.floor(i / 6) * 200, { rotation: 90 }]])))
  for (const part of Object.values(tight.parts)) part.label.length = 69.9
  placeLabels(tight.board, tight.parts)
  assert.deepEqual(silk(tight.board), [])
  assert.equal(new Set(tight.board.labels.map(label => label.size)).size, 1)
})

test('位号摆放：用户同意不印时，先省小电阻电容，芯片和有极性的留着；还有地方的照样印', () => {
  // 十个 0603 上下挨紧排成一列，只有两头和左边一条窄缝；U1 夹在中间，右边是空的。
  const at = {}
  for (let i = 0; i < 6; i += 1) { at[`R${i + 1}`] = [66, 40 + i * 64]; at[`C${i + 1}`] = [190, 40 + i * 64] }
  at.U1 = [314, 200]
  const packed = () => boardOf(at, {}, [380, 400], ['U1'])
  const strict = packed()
  placeLabels(strict.board, strict.parts)
  assert.ok(silk(strict.board).some(issue => issue.kind === 'label_no_room'))
  assert.equal(strict.board.labelsHidden.size, 0, '没有同意就一个都不能省')

  const { board, parts } = packed()
  placeLabels(board, parts, { hide: AGREED })
  assert.deepEqual(silk(board), [])
  assert.equal(board.labels.length + board.labelsHidden.size, 13)
  assert.ok(labelOf(board, 'U1'))
  assert.ok(board.labels.length >= 2, '放得下的照样印')
  assert.ok([...board.labelsHidden].every(ref => /^[RC]/u.test(ref)))
  const again = packed()
  placeLabels(again.board, again.parts, { hide: AGREED })
  assert.deepEqual([...again.board.labelsHidden], [...board.labelsHidden])

  // 只同意其中几个：别的放不下照样退回。
  const some = packed()
  placeLabels(some.board, some.parts, { hide: { id: 'MF9', allows: ref => ref === 'R2' } })
  assert.ok([...some.board.labelsHidden].every(ref => ref === 'R2'))
  assert.ok(some.board.labelsUnplaced.size > 0)
})

test('位号摆放：抢同一块地方时不印电阻的，留芯片的；一排里只省放不下的，不是整排都不印', () => {
  const contest = boardOf({ R1: [62, 65], U2: [62, 139], U3: [224, 65], R4: [224, 139] }, {}, [286, 204], ['U2', 'U3'])
  placeLabels(contest.board, contest.parts, { hide: AGREED })
  assert.deepEqual([...contest.board.labelsHidden].sort(), ['R1', 'R4'])
  assert.deepEqual(silk(contest.board), [])

  // R3、R4 上下排成一排，右边有一条窄缝，只够放其中的位号。
  const row = boardOf({ R1: [112, 49], R2: [112, 133], R3: [244, 49], R4: [244, 133] }, {}, [356, 182])
  placeLabels(row.board, row.parts, { hide: AGREED })
  assert.equal(row.board.labelsHidden.size, 2)
  assert.deepEqual(silk(row.board), [])
})

test('位号摆放：放得下的板子，同意了不印也一个不省，位置和字号都不变', async () => {
  const same = (make, options = {}) => {
    const [plain, agreed] = [make(), make()]
    placeLabels(plain.board, plain.parts, options)
    assert.equal(plain.board.labelsUnplaced.size, 0)
    placeLabels(agreed.board, agreed.parts, { ...options, hide: AGREED })
    assert.equal(agreed.board.labelsHidden.size, 0)
    assert.deepEqual(agreed.board.labels, plain.board.labels)
  }
  same(() => boardOf({ R1: [200, 400], R2: [500, 200, { rotation: 90 }], C1: [800, 600] }))
  // 案例一有一排只能用最小的字号贴着下限放：以前会为了字大省掉它们。
  const read = async file => JSON.parse(await readFile(new URL(`../examples/case1-breathing-led/wish/${file}`, import.meta.url), 'utf8'))
  const [{ plan }, { parts }, contract] = await Promise.all([read('pcb.json'), read('pcb-parts.json'), read('contract.json')])
  const nets = Object.fromEntries(Object.values(parts).flatMap(part => part.pads).filter(pad => pad.net).map(pad => [pad.net, { kind: 'signal' }]))
  const components = plan.components.map(({ label, ...item }) => item)
  for (const tried of [{ board: plan.board, components }, { ...plan, components }]) same(() => ({ board: resolvePlan(tried, parts, nets).board, parts }), { holes: fixedPlaces(contract).holes })
})

test('位号摆放：同一列拉开一点，字不会反而变小', () => {
  for (const step of [115, 120, 125]) {
    const { board, parts } = boardOf(Object.fromEntries([0, 1, 2, 3, 4].map(i => [`R${i + 1}`, [450, 200 + i * step]])), {}, [900, 1000])
    placeLabels(board, parts)
    assert.deepEqual([...new Set(board.labels.map(label => label.size))], [60], `间距 ${step}`)
  }
})

test('位号摆放：同意了不印的，也写明是哪个过孔占了地方', () => {
  const { board, parts } = boardOf({ R1: [62, 33] }, { vias: [{ net: 'GND', x: 45, y: 84 }, { net: 'GND', x: 80, y: 84 }] }, [124, 108])
  placeLabels(board, parts, { hide: AGREED })
  assert.deepEqual([...board.labelsHidden], ['R1'])
  assert.deepEqual([...board.labelsHiddenByVia], [['R1', '(45, 84)、(80, 84)']])
  const full = boardOf({ R1: [62, 33] }, { vias: [{ net: 'GND', x: 5, y: 5 }] }, [124, 66])
  placeLabels(full.board, full.parts, { hide: AGREED })
  assert.deepEqual([[...full.board.labelsHidden], full.board.labelsHiddenByVia.size], [['R1'], 0], '本来就放不下的不怪过孔')
})

test('位号摆放：一百件的密板也很快排完', () => {
  let seed = 3
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
  const at = {}
  for (let tries = 0; Object.keys(at).length < 100 && tries < 4000; tries += 1) {
    const [x, y] = [70 + Math.floor(random() * 1760), 40 + Math.floor(random() * 1420)]
    if (Object.values(at).every(([a, b]) => Math.abs(a - x) >= 120 || Math.abs(b - y) >= 62)) at[`R${Object.keys(at).length + 1}`] = [x, y]
  }
  const { board, parts } = boardOf(at, {}, [1900, 1500])
  const start = performance.now()
  placeLabels(board, parts)
  // 现在约一两秒；以前同样密的板子要十秒以上。留足余量，免得慢的机器误报。
  assert.ok(performance.now() - start < 15000)
  assert.deepEqual(silk(board).filter(issue => issue.kind !== 'label_no_room'), [])
})

test('位号摆放：全板横写；同一排横着会挤成一串的，整排竖写', () => {
  // R20 起一排 0402 大小的竖着并排，中心距 50：横写要么放不下，要么首尾连着。
  const small = ref => ({ ...chip(ref), bbox: [-40, -22, 40, 22], pads: chip(ref).pads.map(pad => ({ ...pad, x: pad.x * 0.6, w: 20, h: 20 })), label: { text: ref, size: 45, length: 69.9 } })
  const row = [0, 1, 2, 3].map(i => ({ ref: `R${i + 20}`, x: 300 + i * 50, y: 400, rotation: 90 }))
  const loose = [{ ref: 'C1', x: 700, y: 300, rotation: 90 }, { ref: 'C2', x: 700, y: 550 }, { ref: 'C3', x: 150, y: 150, rotation: 90 }]
  const parts = Object.fromEntries([...row.map(({ ref }) => [ref, small(ref)]), ...loose.map(({ ref }) => [ref, chip(ref)])])
  const { board } = resolvePlan({ board: { width: 1000, height: 800 }, components: [...row, ...loose] }, parts, {})
  placeLabels(board, parts)
  assert.deepEqual(silk(board), [])
  assert.deepEqual(row.map(({ ref }) => labelOf(board, ref).rotation), [90, 90, 90, 90])
  assert.deepEqual(loose.map(({ ref }) => labelOf(board, ref).rotation), [0, 0, 0])
})

test('位号摆放：离自己的器件明显比离别的近；一排的位号不首尾连成一串', () => {
  const near = boardOf({ C10: [290, 240], R3: [190, 120] }, {}, [390, 510])
  for (const [ref, part] of Object.entries(near.parts)) part.label.length = ref === 'C10' ? 69.9 : 52
  placeLabels(near.board, near.parts)
  for (const label of near.board.labels) {
    const own = near.board.comps.find(comp => comp.ref === label.ref)
    for (const comp of near.board.comps) if (comp !== own) assert.ok(boxGap(label.box, comp.box) >= boxGap(label.box, own.box) + 4, label.ref)
  }

  const small = ref => ({ ...chip(ref), bbox: [-40, -22, 40, 22], pads: chip(ref).pads.map(pad => ({ ...pad, x: pad.x * 0.6, w: 20, h: 20 })), label: { text: ref, size: 45, length: 52 } })
  const parts = { R2: small('R2'), R3: small('R3') }
  const { board } = resolvePlan({ board: { width: 760, height: 320 }, components: [{ ref: 'R2', x: 90, y: 110, rotation: 90 }, { ref: 'R3', x: 154, y: 110, rotation: 90 }] }, parts, {})
  placeLabels(board, parts)
  const [a, b] = board.labels
  assert.ok(a.rotation === 90 || b.box[0] - a.box[2] >= 12)
})

test('位号摆放：小字号只给最挤的几处，不会一半大一半小', async () => {
  const read = async file => JSON.parse(await readFile(new URL(`../examples/case1-breathing-led/wish/${file}`, import.meta.url), 'utf8'))
  const [{ plan }, { parts }, contract] = await Promise.all([read('pcb.json'), read('pcb-parts.json'), read('contract.json')])
  const { board } = resolvePlan({ board: plan.board, components: plan.components.map(({ label, ...item }) => item) }, parts, {})
  placeLabels(board, parts, { holes: fixedPlaces(contract).holes })
  const main = Math.max(...board.labels.map(label => label.size))
  assert.ok(board.labels.filter(label => label.size < main).length <= board.labels.length / 4)
  assert.ok(board.labels.every(label => label.rotation === 0), '这块板全横写放得下')
})
