import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readContract, runLedger } from '../src/ledger.js'
import { boardOutline, polygonNotRectangle, shapeProblem } from '../src/outline.js'
import { area, flatten, pathSource } from '../src/shape.js'
import { answerWish, runWish } from '../src/run.js'

const contract = (...items) => ({ items: Object.fromEntries(items.map(([id, kind, text, value]) => [id, { id, kind, text, ...(value !== undefined ? { value } : {}) }])) })
const M = (text, value) => ['M1', 'mechanical', text, value]
const mm = size => size && [size.width, size.height].map(value => Math.round(value * 0.0254 * 100) / 100)
const flagged = (...items) => boardOutline(contract(...items)).unsupported.map(item => item.id)

test('板子尺寸：认几种写法，后面带板厚的不读错；先取专讲板子的那条', () => {
  for (const value of ['50x30mm', '50 × 30 mm', '50mm x 30mm', '50*30毫米', '50x30x1.6mm']) {
    const { size, unsupported } = boardOutline(contract(M('板子尺寸', value)))
    assert.deepEqual(mm(size), [50, 30], value)
    assert.deepEqual(unsupported, [], value)
  }
  assert.deepEqual(mm(boardOutline(contract(M('板子尺寸 50x30mm'))).size), [50, 30])
  const mixed = contract(['M1', 'mechanical', '外壳内腔', '80x50mm'], ['M2', 'mechanical', '板子尺寸', '60x40mm'])
  assert.equal(boardOutline(mixed).size.id, 'M2')
})

// 形状算对没有：外接矩形和面积（平方毫米）、开槽个数。
const shaped = (...items) => {
  const { size, shape, unsupported } = boardOutline(contract(...items))
  assert.deepEqual(unsupported, [], JSON.stringify(items))
  return [...mm(size), Math.round(area(flatten(shape.outer)) * 0.0254 ** 2 * 10) / 10, shape.cutouts.length]
}
const S = M('板子尺寸', '50x30mm')

test('板框形状：圆形、圆角、倒角、顶点、缺口、开槽，写在一条里或分开写都认', () => {
  for (const value of ['圆形，直径 40 mm', '直径40mm', 'φ40mm']) assert.deepEqual(shaped(M('板子尺寸', value)), [40, 40, 1256.2, 0], value)
  assert.deepEqual(shaped(M('Board size', 'round, 40 mm')), [40, 40, 1256.2, 0])
  const corner = r => Math.round((1500 - (4 - Math.PI) * r * r) * 10) / 10
  for (const value of ['50x30mm，圆角 R2', '50x30mm，四角 R2', '50x30mm，圆角半径 2mm']) assert.ok(Math.abs(shaped(M('板子尺寸', value))[2] - corner(2)) <= 0.1, value)
  for (const items of [[M('板子尺寸，圆角', '50x30mm，R2')], [M('板子尺寸，圆角 R2', '50x30mm')], [S, ['M2', 'mechanical', '板子四角倒圆角', '2mm']], [['M2', 'mechanical', '四角圆角', 'R2'], S]]) assert.ok(Math.abs(shaped(...items)[2] - corner(2)) <= 0.1, JSON.stringify(items))
  assert.deepEqual(shaped(M('板子尺寸', '50x30mm，倒角 2mm')), [50, 30, 1492, 0])
  assert.deepEqual(shaped(M('板子尺寸', '50x30mm，左上角倒角 2mm')), [50, 30, 1498, 0])
  assert.deepEqual(shaped(M('板子外形', '轮廓 (0,0) (50,0) (50,20) (30,20) (30,30) (0,30)')), [50, 30, 1300, 0])
  assert.deepEqual(shaped(M('板子外形', '轮廓 (0,0) (0,30) (30,30) (30,20) (50,20) (50,0)')), [50, 30, 1300, 0], '顺时针写的也行')
  for (const items of [[S, ['M2', 'mechanical', '缺口', '右边，中心离下边 10mm，宽 8mm，深 5mm']], [M('板子尺寸', '50x30mm，右边缺口，中心离上边 20mm，宽 8mm，深 5mm')]]) assert.deepEqual(shaped(...items), [50, 30, 1460, 0])
  for (const items of [[S, ['M2', 'mechanical', '板内开槽', '20x2mm @ (25,15) (25,22)']], [['M2', 'mechanical', '开槽尺寸', '20x2mm @ (25,15) (25,22)'], S], [M('板子尺寸（带开槽）', '50x30mm；开槽 20x2mm @ (25,15)；开槽 直径 3mm @ (25,22)')]]) assert.deepEqual(shaped(...items), [50, 30, 1500, 2])
  assert.deepEqual(shaped(['F1', 'function', '圆形呼吸灯板'], M('板子尺寸', '圆形，直径 40mm')), [40, 40, 1256.2, 0])
  assert.equal(boardOutline(contract(S)).shape, undefined, '矩形、没有开槽时不带形状')
})

test('板框形状：写了但画不出、放不下、缺尺寸的都报出来，不悄悄漏掉', () => {
  const why = (...items) => boardOutline(contract(...items)).unsupported.map(item => `${item.id} ${item.reason}`).join('；')
  assert.match(why(M('板子尺寸', '50x30mm，圆角 R20')), /M1 圆角或倒角太大/u)
  assert.match(why(M('板子尺寸', '50x30mm，圆角')), /M1 圆角没有写大小/u)
  assert.match(why(M('板子尺寸', '圆形')), /M1 圆形没有写直径/u)
  assert.match(why(M('板子尺寸', '椭圆 40x20mm')), /M1 程序画不出“椭圆”/u)
  assert.match(why(M('板子外形', '轮廓 (0,0) (50,30) (50,0) (0,30)')), /M1 轮廓的边相交/u)
  assert.match(why(M('板子外形', '轮廓 (5,0) (50,0) (50,30)')), /M1 轮廓最左的 x/u)
  const second = (text, value) => why(S, ['M2', 'mechanical', text, value])
  assert.match(second('板内挖空'), /M2 开槽要写大小和中心/u)
  assert.match(second('开槽', '20x2mm'), /M2 开槽要写大小和中心/u)
  assert.match(second('开槽', '20x2mm @ (45,15)'), /M2 第 1 个.*离板边不到/u)
  assert.match(second('开槽', '20x2mm @ (25,15) (25,16)'), /M2 .*挨得太近/u)
  assert.match(second('缺口在左边', '宽 8mm'), /M2 缺口要写在哪条边/u)
  assert.match(second('缺口', '右边，中心离下边 2mm，宽 8mm，深 5mm'), /M2 缺口超出了这条边/u)
  assert.match(why(M('板子尺寸', '圆形，直径 40mm'), ['M2', 'mechanical', '缺口', '右边，中心离下边 10mm，宽 8mm，深 5mm']), /M2 圆形板框上的缺口/u)
  assert.match(why(['M2', 'mechanical', '开槽', '20x2mm @ (25,15)']), /M2 .*没有板子的长和宽/u)
})

test('读回的形状和契约比：编辑器换了起点、方向、整体平移都算一样；差一点就报', () => {
  const { shape } = boardOutline(contract(M('板子尺寸', '50.8x30.48mm，圆角 2.54mm；开槽 5.08x2.032mm @ (25.4,15.24)')))
  // V4.1.140 存回来的样子：顺时针，起点也变了
  const frame = [1100, 200, 'ARC', -90, 1000, 300, 'L', 1000, 1300, 'ARC', -90, 1100, 1400, 'L', 2900, 1400, 'ARC', -90, 3000, 1300, 'L', 3000, 300, 'ARC', -90, 2900, 200, 'L', 1100, 200]
  const slot = [1900, 760, 'L', 1900, 840, 2100, 840, 2100, 760, 1900, 760]
  const problem = (outer, cutouts) => shapeProblem(shape, outer, cutouts, [1000, 200])
  assert.equal(problem(frame, [slot]), undefined)
  assert.match(problem(frame, []), /开槽 M1 第 1 个在板上没有/u)
  assert.match(problem(frame, [slot, ['CIRCLE', 1300, 500, 30]]), /多了 1 个/u)
  assert.match(problem([1000, 200, 'L', 3000, 200, 3000, 1400, 1000, 1400, 1000, 200], [slot]), /形状不一样/u)
  assert.match(shapeProblem(undefined, [0, 0, 'L', 9, 0, 9, 9, 0, 9, 0, 0], [slot]), /契约里没有的开槽/u)
  // 内角的圆角转向相反；圆角正好接上时不留长度为 0 的直线
  assert.deepEqual(pathSource([[0, 0], [100, 0], [100, 100], [0, 100]].map(([x, y]) => ({ x, y, fillet: 50 }))).source, [0, 50, 'ARC', 90, 50, 0, 'ARC', 90, 100, 50, 'ARC', 90, 50, 100, 'ARC', 90, 0, 50])
})

test('板框要求：画不出的形状、认不出尺寸的都报出来', () => {
  for (const [text, value] of [
    ['外形', 'L 形'], ['板子四角倒圆角', '2mm'], ['板子尺寸（含安装孔）', '六边形'],
    ['板子尺寸', '50x30'], ['板子尺寸', '边长 40mm'], ['板子尺寸', '2x1 inch'],
  ]) assert.deepEqual(flagged(M(text, value)), ['M1'], `${text} ${value}`)
  // 写在别的类别里也算，但要同一句里提到板子
  assert.deepEqual(flagged(['F1', 'function', '圆形呼吸灯板'], M('板子尺寸', '40x40mm')), ['F1'])
  assert.match(boardOutline(contract(M('板子尺寸', '边长 40mm'))).unsupported[0].reason, /写成“50x30mm”/u)
})

test('板框要求：说的是别的东西、写明不要的，不误报', () => {
  for (const [text, value] of [
    ['板子尺寸', '不限'], ['板子尺寸'], ['板厚', '1.6mm'], ['板子尺寸', '50x30mm，不要圆角'], ['板子尺寸', '矩形 50x30mm，无缺口'],
    ['板子安装孔', '直径 3.2mm，4 个'], ['安装孔尺寸', '直径 3.2mm'], ['外壳形状', '圆形'], ['板上按键', '圆形 12mm'], ['面板圆形开孔', '直径 8mm'],
    ['板子尺寸（天线下方覆铜挖空）', '60x30mm'], ['连接器高度', '5mm'],
  ]) assert.deepEqual(flagged(M(text, value)), [], `${text} ${value}`)
  assert.deepEqual(flagged(['F1', 'function', '12 颗 LED 在板上排成圆形'], ['E1', 'electrical', 'PCB 天线用 L 形匹配网络']), [])
})

test('读回的板框折线：只有矩形算数，读不懂也要说', () => {
  const ok = [
    [0, 0, 'L', 1000, 0, 1000, 500, 0, 500, 0, 0],
    [0, 0, 'L', 1000, 0, 1000, 500, 0, 500], // 首尾没重合，编辑器自动连上
    [0, 0, 'L', 400, 0, 1000, 0, 1000, 500, 0, 500, 0, 0], // 一条边分成两段
    ['R', 0, 500, 1000, 500, 0, 0],
  ]
  for (const source of ok) assert.equal(polygonNotRectangle(source), undefined)
  const bad = [
    [['CIRCLE', 0, 0, 500], /圆形/u],
    [['R', 0, 500, 1000, 500, 0, 50], /圆角/u],
    [['R', 0, 500, 1000, 500, 30, 0], /转了 30°/u],
    [[0, 0, 'L', 900, 0, 'ARC', 90, 1000, 100, 'L', 1000, 500, 0, 500, 0, 0], /弧线/u],
    [[0, 0, 'L', 400, 0, 400, 100, 600, 100, 600, 0, 1000, 0, 1000, 500, 0, 500, 0, 0], /不在外接矩形上/u],
    [[0, 0, 'L', 900, 0, 1000, 100, 1000, 500, 0, 500, 0, 0], /不在外接矩形上/u],
    [[0, 0, 'L', 1000, 0, 500, 500], /不在外接矩形上/u],
    [undefined, /读不到/u],
    [[0, 0, 'Z', 1, 2, 3, 4], /读不懂/u],
  ]
  for (const [source, why] of bad) assert.match(polygonNotRectangle(source), why)
})

test('run：板框要求做不到时，确认假设时先提醒，第一个闸门之前停下；改成矩形或豁免 drc 后接着走', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-outline-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ran = []
  const runners = { budget: async () => { ran.push('budget'); return { blocked: '到这里为止' } } }
  const asked = await runWish({ project_dir: dir, wish: '椭圆的灯板', runners, items: [
    { id: 'M1', kind: 'mechanical', source: 'user', text: '板子尺寸', value: '椭圆，长 40 mm' },
    { id: 'MF1', kind: 'manufacturing', source: 'assumed', text: '层数', value: '2' },
  ] })
  assert.equal(asked.state, 'needs_input')
  assert.match(asked.warning, /M1（板子尺寸：椭圆，长 40 mm）/u)

  await answerWish({ project_dir: dir, answers: [{ id: 'MF1' }], approved_by: '可以' })
  const stopped = await runWish({ project_dir: dir, runners })
  assert.equal(stopped.state, 'blocked')
  assert.match(stopped.reason, /画不出“椭圆”.*板框的写法/u)
  assert.deepEqual(stopped.unsupported.map(item => item.id), ['M1'])
  assert.deepEqual(ran, [])
  const log = (await readFile(join(dir, 'wish', 'run-log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(log.at(-1).stage, 'outline')

  // 用户决定自己画 PCB：豁免 drc 后不再拦
  await runLedger('gate', { project_dir: dir, gate: 'drc', status: 'waived', evidence: '用户自己画', note: '用户：PCB 我自己画' })
  assert.equal((await runWish({ project_dir: dir, runners })).gate, 'budget')
  // 改版后豁免失效，改成矩形就能走
  await runLedger('revise', { project_dir: dir, reason: '改成矩形', unlock_approved_by: '改成 40x40', items: [{ id: 'M1', kind: 'mechanical', source: 'user', text: '板子尺寸', value: '40x40mm' }] })
  assert.equal((await runWish({ project_dir: dir, runners })).gate, 'budget')
  assert.deepEqual(boardOutline(await readContract(dir)).unsupported, [])
})
