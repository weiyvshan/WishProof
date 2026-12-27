import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { importDxf } from '../src/dxf.js'
import { fixedPlaces } from '../src/fixed.js'
import { runLedger } from '../src/ledger.js'
import { boardOutline } from '../src/outline.js'
import { answerWish } from '../src/run.js'
import { area, flatten } from '../src/shape.js'

// ---------- 造 DXF ----------

const code = (...pairs) => pairs.map(([group, value]) => `${String(group).padStart(3)}\n${value}`).join('\n')
const entity = (type, layer, ...pairs) => code([0, type], [8, layer], ...pairs)
const line = (x1, y1, x2, y2, layer = '0', ...more) => entity('LINE', layer, ...more, [10, x1], [20, y1], [11, x2], [21, y2])
const arc = (x, y, r, from, to, layer = '0') => entity('ARC', layer, [10, x], [20, y], [40, r], [50, from], [51, to])
const circle = (x, y, r, layer = '0', ...more) => entity('CIRCLE', layer, ...more, [10, x], [20, y], [40, r])
const polyline = (points, layer = '0', closed = 1) => entity('LWPOLYLINE', layer, [90, points.length], [70, closed], ...points.flatMap(([x, y, bulge]) => [[10, x], [20, y], ...(bulge ? [[42, bulge]] : [])]))
const rect = (x, y, w, h, layer) => polyline([[x, y], [x + w, y], [x + w, y + h], [x, y + h]], layer)
const insert = (name, x, y, ...more) => entity('INSERT', '0', [2, name], [10, x], [20, y], ...more)
const block = (name, body, x = 0, y = 0) => `${code([0, 'BLOCK'], [8, '0'], [2, name], [10, x], [20, y])}\n${body.join('\n')}\n${code([0, 'ENDBLK'], [8, '0'])}`
const section = (name, body) => [code([0, 'SECTION'], [2, name]), ...body, code([0, 'ENDSEC'])].filter(Boolean).join('\n')
const dxf = (entities, { unit = 4, blocks = [], layers = [] } = {}) => [
  section('HEADER', unit === null ? [] : [code([9, '$INSUNITS'], [70, unit])]),
  section('TABLES', layers.map(([name, color, style = 'CONTINUOUS']) => code([0, 'LAYER'], [2, name], [70, 0], [62, color], [6, style]))),
  section('BLOCKS', blocks),
  section('ENTITIES', entities),
  code([0, 'EOF']),
].join('\n') + '\n'

// 50 × 30、四角 R3 的板，线段和圆弧各画各的，起点在 (100, 200)，方向有正有反。
const rounded = (x = 100, y = 200) => [
  line(x + 3, y, x + 47, y), arc(x + 47, y + 3, 3, 270, 360), line(x + 50, y + 27, x + 50, y + 3), arc(x + 47, y + 27, 3, 0, 90),
  line(x + 47, y + 30, x + 3, y + 30), arc(x + 3, y + 27, 3, 90, 180), line(x, y + 3, x, y + 27), arc(x + 3, y + 3, 3, 180, 270),
]

async function project(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-dxf-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return {
    dir,
    async run(text, args = {}) {
      await writeFile(join(dir, 'board.dxf'), text)
      return importDxf({ project_dir: dir, file: 'board.dxf', ...args })
    },
  }
}
// 转出来的约束按契约的规则读回来：外接矩形、面积（平方毫米）、开槽数、安装孔。
function readBack(items) {
  const contract = { items: Object.fromEntries(items.map(item => [item.id, item])) }
  const { size, shape, unsupported } = boardOutline(contract)
  const { holes, problems } = fixedPlaces(contract)
  assert.deepEqual([unsupported, problems], [[], []])
  const mm = value => Math.round(value * 0.0254 * 100) / 100
  return { size: [mm(size.width), mm(size.height)], area: shape && Math.round(area(flatten(shape.outer)) * 0.0254 ** 2 * 10) / 10, cutouts: shape?.cutouts.length ?? 0, holes: holes.map(hole => [mm(hole.x), mm(hole.y), mm(hole.diameter), mm(hole.zone * 2)]) }
}

test('DXF：散着画的线和弧连成板框，平移到原点；圆是安装孔，同心圆的外圈是避让，大圆和别的圈是开槽', async (t) => {
  const { dir, run } = await project(t)
  const result = await run(dxf([
    ...rounded(),
    circle(104, 204, 1.6), circle(146, 204, 1.6), circle(104, 226, 1.6), circle(104, 226, 3),
    circle(125, 215, 5),
    polyline([[135, 212], [139, 212, 1], [139, 214], [135, 214, 1]]), // 两头是半圆的长槽
    rect(110, 222, 10, 2),
    line(120, 205, 130, 205), // 没围成圈
    entity('TEXT', '0', [10, 0], [20, 0], [1, 'PCB']),
  ]))
  assert.deepEqual([result.ok, result.state], [true, 'converted'])
  assert.deepEqual(result.board, { width: 50, height: 30 })
  assert.deepEqual(readBack(result.items), { size: [50, 30], area: 1492.2, cutouts: 3, holes: [[4, 4, 3.2, 3.81], [46, 4, 3.2, 3.81], [4, 26, 3.2, 6]] })
  assert.match(result.items[0].value, /^轮廓 .*弧90/u)
  assert.ok(result.items.every(item => item.source === 'assumed' && item.kind === 'mechanical'), '由用户确认')
  assert.match(result.notes.join('；'), /同心圆.*大于 6.3 mm 的 1 个圆.*1 组线没有围成圈（如 \(20,5\) 处）/u)
  assert.match(await readFile(join(dir, 'wish', 'dxf-preview.svg'), 'utf8'), /^<svg /u)
  assert.equal(JSON.parse(await readFile(join(dir, 'wish', 'dxf-import.json'), 'utf8')).source.sha256.length, 64)
  // 同一张图里的孔当成开槽
  assert.equal(readBack((await run(dxf([...rounded(), circle(104, 204, 1.6)]), { hole_max: 3 })).items).cutouts, 1)
})

test('DXF：矩形、圆板写成短的写法；重复画的线、差一点点没接上的端点都认；英寸换算', async (t) => {
  const { run } = await project(t)
  assert.equal((await run(dxf([rect(0, 0, 50, 30), rect(0, 0, 50, 30)]))).items[0].value, '50x30mm')
  assert.equal((await run(dxf([circle(7, 7, 20)]))).items[0].value, '圆形，直径 40mm')
  assert.equal((await run(dxf([arc(0, 0, 20, 0, 180), arc(0, 0, 20, 180, 360)]))).items[0].value, '圆形，直径 40mm', '两段半圆拼的')
  assert.equal((await run(dxf([line(0, 0, 50, 0), line(50.004, 0.003, 50, 30), line(50, 30, 0, 30), line(0, 30, 0, 0), line(0, 0, 50, 0)]))).items[0].value, '50x30mm')
  assert.equal((await run(dxf([polyline([[0, 0], [25, 0], [50, 0], [50, 0.001], [50, 30], [0, 30]])]))).items[0].value, '50x30mm', '直边中间的点、碎线')
  assert.equal((await run(dxf([rect(0, 0, 2, 1)], { unit: 1 }))).items[0].value, '50.8x25.4mm')
  assert.equal((await run(dxf([rect(0, 0, 100, 60)]), { scale: 0.5 })).items[0].value, '50x30mm')
})

test('DXF：块按位置、比例、旋转、镜像展开；背面看的图元、椭圆也对', async (t) => {
  const { run } = await project(t)
  // 右上角缺一块的板，基点不在原点；转 90° 之后宽高对调
  const l = polyline([[10, 10], [60, 10], [60, 25], [40, 25], [40, 40], [10, 40]])
  const placed = async (...more) => readBack((await run(dxf([insert('B', 500, 300, ...more)], { blocks: [block('B', [l], 10, 10)] }))).items)
  assert.deepEqual(await placed(), { size: [50, 30], area: 1200, cutouts: 0, holes: [] })
  assert.deepEqual((await placed([50, 90])).size, [30, 50])
  assert.deepEqual((await placed([41, 0.5], [42, 0.5])).area, 300)
  const arcs = [block('A', rounded(0, 0)), block('N', [insert('A', 5, 5, [41, -1])])]
  assert.equal(readBack((await run(dxf([insert('N', 0, 0)], { blocks: arcs }))).items).area, 1492.2, '嵌套加镜像，弧的方向跟着反过来')
  const back = entity('LWPOLYLINE', '0', [90, 4], [70, 1], [10, 0], [20, 0], [10, 30], [20, 0], [42, 1], [10, 30], [20, 20], [10, 0], [20, 20], [230, -1])
  assert.deepEqual((await run(dxf([back]))).board, { width: 40, height: 20 })
  const ellipse = entity('ELLIPSE', '0', [10, 0], [20, 0], [11, 20], [21, 0], [40, 0.5], [41, 0], [42, 2 * Math.PI])
  const oval = readBack((await run(dxf([ellipse]))).items)
  assert.deepEqual(oval.size, [40, 20])
  assert.ok(Math.abs(oval.area - Math.PI * 200) < 0.5, `${oval.area}`)
})

test('DXF：关掉的图层、中心线、虚线、标注不算；指定图层时只看那一层', async (t) => {
  const { run } = await project(t)
  const layers = [['0', 7], ['OFF', -7], ['CEN', 7, 'CENTER2']]
  const extra = [rect(-20, -20, 200, 200, 'OFF'), line(0, 15, 50, 15, 'CEN'), circle(25, 15, 4, '0', [6, 'HIDDEN']), entity('DIMENSION', '0', [10, 0], [20, 0])]
  const result = await run(dxf([rect(0, 0, 50, 30), ...extra], { layers }))
  assert.deepEqual(result.items.map(item => item.value), ['50x30mm'])
  assert.equal(result.skipped['中心线、虚线'], 2)
  assert.equal(result.skipped['关掉或冻结的图层 OFF'], 1)
  const two = dxf([rect(0, 0, 50, 30, 'BOARD'), rect(-10, -10, 90, 70, 'CASE'), rect(5, 5, 60, 40, 'CASE')])
  assert.equal((await run(two)).state, 'choose')
  assert.equal((await run(two, { layer: 'BOARD' })).items[0].value, '50x30mm')
  await assert.rejects(run(two, { layer: 'X' }), { code: 'NO_LAYER', message: /BOARD、CASE/u })
})

test('DXF：整张图纸先选板框、再选孔和槽；板子视图上搭着器件的线取最外圈', async (t) => {
  const { dir, run } = await project(t)
  // 图框，两个视图：左边那个右侧搭着一个接插件（一半在板外），里面有焊盘和器件
  const view = [
    line(0, 0, 50, 0), line(50, 0, 50, 10), line(50, 10, 50, 20), line(50, 20, 50, 30), line(50, 30, 0, 30), line(0, 30, 0, 0),
    line(50, 10, 40, 10), line(40, 10, 40, 20), line(40, 20, 50, 20), // 接插件在板内的部分，搭在板边上
    line(20, 30, 20, 25), // 只连着一头的线
    circle(4, 4, 1.6), circle(4, 26, 1.6), circle(20, 10, 0.5), rect(25, 5, 5, 3),
  ]
  const sheet = dxf([rect(-50, -50, 400, 280), line(-50, 100, 350, 100), insert('V', 0, 0), insert('V', 150, 0, [41, 2], [42, 2])], { blocks: [block('V', view)] })
  const first = await run(sheet)
  assert.equal(first.state, 'choose')
  assert.deepEqual(first.candidates.slice(0, 3).map(item => item.size), [[400, 280], [100, 60], [50, 30]])
  assert.match(first.hint, /图框.*scale/u)
  assert.match(await readFile(join(dir, 'wish', 'dxf-preview.svg'), 'utf8'), /<text/u)

  const second = await run(sheet, { pick: 3 })
  assert.equal(second.state, 'choose_features')
  assert.deepEqual(second.board, { width: 50, height: 30 })
  assert.deepEqual(second.features.map(item => [item.n, item.kind, item.count]), [[1, '圆孔', 1], [2, '圆孔', 2], [3, '开槽', 1]])
  const third = await run(sheet, { pick: 3, features: [2] })
  assert.deepEqual(third.items.map(item => item.value), ['50x30mm', '3.2mm @ (4,4) (4,26)'])
  assert.deepEqual((await run(sheet, { pick: 3, features: [] })).items.length, 1)
  assert.equal((await run(sheet, { pick: 2, features: [2], scale: 0.5 })).items[1].value, '3.2mm @ (4,4) (4,26)')
  await assert.rejects(run(sheet, { pick: 99 }), { code: 'BAD_ARGS' })
  await assert.rejects(run(sheet, { pick: 3, features: [9] }), { code: 'BAD_ARGS', message: /1 到 3/u })
})

test('DXF：接到已有的契约时沿用板子尺寸的编号；照契约画不出来的列在 problems 里', async (t) => {
  const { dir, run } = await project(t)
  await runLedger('init', { project_dir: dir, wish: 'x', items: [{ id: 'M2', kind: 'mechanical', role: 'board', source: 'user', text: '板子尺寸', value: '40x30mm' }, { id: 'M5', kind: 'mechanical', role: 'other', source: 'user', text: '高度', value: '10mm' }] })
  const result = await run(dxf([rect(0, 0, 50, 30), circle(4, 4, 1.6)]))
  assert.deepEqual(result.items.map(item => item.id), ['M2', 'M6'])
  assert.match(result.hint, /revise/u)
  const bad = await run(dxf([rect(0, 0, 50, 30), circle(1, 4, 1.6), rect(0.1, 10, 5, 5)]))
  assert.equal(bad.ok, false)
  assert.match(bad.problems.join('；'), /离板边不到/u)
})

test('DXF：板子尺寸还是没确认的假设时，照 hint 做能交进契约', async (t) => {
  const { dir, run } = await project(t)
  await runLedger('init', { project_dir: dir, wish: 'x', items: [{ id: 'M1', kind: 'mechanical', role: 'board', source: 'assumed', text: '板子尺寸', value: '40x30mm' }] })
  const { items, hint } = await run(dxf([rect(0, 0, 50, 30), circle(4, 4, 1.6)]))
  assert.match(hint, /M1 .*answer.*upsert/u)
  const [outline, ...rest] = items
  await answerWish({ project_dir: dir, answers: [{ id: outline.id, text: outline.text, value: outline.value }], approved_by: '就按图纸' })
  const { summary } = await runLedger('upsert', { project_dir: dir, items: rest.map(item => ({ ...item, source: 'user' })) })
  assert.deepEqual([summary.items, summary.unconfirmedAssumptions], [2, []])
})

test('DXF：没写单位、二进制、不是 DXF、没有闭合板框，都说清楚', async (t) => {
  const { dir, run } = await project(t)
  await assert.rejects(run(dxf([rect(0, 0, 50, 30)], { unit: 0 })), { code: 'NEED_UNIT' })
  await assert.rejects(run(dxf([rect(0, 0, 50, 30)], { unit: null })), { code: 'NEED_UNIT' })
  assert.equal((await run(dxf([rect(0, 0, 5, 3)], { unit: 0 }), { unit: 'cm' })).items[0].value, '50x30mm')
  await assert.rejects(run(dxf([rect(0, 0, 5, 3)]), { unit: '英寸' }), { code: 'BAD_ARGS' })
  await assert.rejects(run('AutoCAD Binary DXF\r\n\x1a\0'), { code: 'BAD_DXF', message: /二进制/u })
  await assert.rejects(run('hello\nworld\n'), { code: 'BAD_DXF' })
  await assert.rejects(run(dxf([line(0, 0, 50, 0), line(50, 0, 50, 30), line(50, 30, 0, 30)])), { code: 'NO_OUTLINE', message: /1 组线没有围成圈/u })
  await assert.rejects(importDxf({ project_dir: dir, file: 'none.dxf' }), { code: 'NO_FILE' })
})

test('DXF：圆板上开了窄的平口，转出来的约束照样读得回同一个形状', async (t) => {
  const { run } = await project(t)
  for (const [r, chord, facing] of [[20, 3, 45], [30, 2, 0], [15, 2, 180], [50, 8, 270], [25, 3, 90]]) {
    const half = (Math.asin(chord / 2 / r) * 180) / Math.PI
    const at = angle => [100 + r * Math.cos((angle * Math.PI) / 180), 100 + r * Math.sin((angle * Math.PI) / 180)]
    const result = await run(dxf([arc(100, 100, r, facing + half, facing - half + 360), line(...at(facing - half), ...at(facing + half))]))
    assert.deepEqual([result.ok, result.problems], [true, undefined], `R${r} 平口 ${chord} 朝 ${facing}°`)
    const semi = await run(dxf([arc(100, 100, r, facing + half, facing - half + 360), arc(...[0, 1].map(i => (at(facing - half)[i] + at(facing + half)[i]) / 2), chord / 2, facing + 90, facing + 270)]))
    assert.deepEqual([semi.ok, semi.problems], [true, undefined], `R${r} 半圆口 ${chord} 朝 ${facing}°`)
    assert.ok(!/弧-?(?:19\d|[23]\d\d)/u.test(result.items[0].value), '大于半圆的弧拆成两段')
  }
})
