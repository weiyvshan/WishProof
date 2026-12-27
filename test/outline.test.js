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

test('几条约束都写了板子大小：不一样就报，先后不影响；说的是限度、板上一块地方的不算', () => {
  const read = (...items) => {
    const { size, unsupported } = boardOutline(contract(...items.map(([text, value], i) => [`M${i + 1}`, 'mechanical', text, value])))
    return [size.id, ...mm(size), unsupported.map(item => `${item.id} ${item.reason}`).join('；')]
  }
  const size = ['板子尺寸', '50x30mm']
  const fine = (want, ...items) => assert.deepEqual(read(...items), [...want, ''], JSON.stringify(items))
  const off = (why, ...items) => assert.match(read(...items)[3], why, JSON.stringify(items))
  off(/^M2 和 M1 写的板子大小不一样（一条是 50x30mm，一条是 60x40mm）/u, size, ['板子外形', '60x40mm'])
  off(/^M2 和 M1 .*一条是 60x40mm，一条是 50x30mm/u, ['板子外形', '60x40mm，圆角 R2'], size)
  off(/^M2 .*一条是 50x30mm，一条是 直径 40mm/u, size, ['板子外形', '圆形，直径 40mm'])
  off(/^M3 和 M1 /u, size, ['板子大小', '50x30mm'], ['PCB 60x40mm'])
  off(/^M2 .*大小一样，形状不一样/u, ['板子外形', '圆形，直径 40mm'], ['板子轮廓', '轮廓 (0,0) (40,0) (40,20) (20,40) (0,40)'])
  fine(['M1', 50, 30], size, ['板子大小', '50x30mm'])
  fine(['M1', 50, 30], size, ['板子外形（结构图 DXF）', '50.02x30mm'])
  // 大小一样时用写明形状的那条，不把圆板画成方的
  for (const items of [[['板子尺寸', '40x40mm'], ['板子外形', '圆形，直径 40mm']], [['板子外形', '圆形，直径 40mm'], ['板子尺寸', '40x40mm']]]) {
    const { shape, unsupported } = boardOutline(contract(...items.map(([text, value], i) => [`M${i + 1}`, 'mechanical', text, value])))
    assert.deepEqual([Math.round(area(flatten(shape.outer)) * 0.0254 ** 2), unsupported], [1256, []])
  }
  // 限度只拿来核对
  for (const limit of ['不超过 60x60mm', '最大 60x60mm', '60x60mm 以内', '≤60x60mm', '不超过 30x50mm']) {
    fine(['M1', 50, 30], size, ['板子尺寸', limit])
    fine(['M2', 50, 30], ['板子尺寸', limit], size)
  }
  fine(['M1', 50, 30], size, ['板子不小于 20x20mm'])
  fine(['M1', 60, 60], ['板子不超过 60x60mm'])
  off(/^M1 和 M2 写的板子大小对不上（一条是 50x30mm，这条要不超过 40x40mm）/u, ['板子尺寸', '不超过 40x40mm'], size)
  off(/这条要不小于 60x20mm/u, size, ['板子至少 60x20mm'])
  off(/^M2 .*不一样/u, ['板子尺寸', '50x30mm，高度不超过 10mm'], ['板框', '60x40mm'])
  off(/^M2 .*不一样/u, size, ['板子尺寸', '60x40mm 内圆角 R2'])
  fine(['M2', 50, 40], ['板子不超过 60x60mm'], ['PCB 尺寸不超过 50x40mm'])
  // 限度词说的是公差、间距、圆角的，尺寸照样是定数
  for (const more of ['公差不超过 ±0.2mm', '器件离板边至少 1mm', '圆角不小于 R2', '最多 2 层', '最小线宽 0.2mm']) off(/^M2 .*不一样/u, ['板子尺寸', `50x30mm，${more}`], ['板子外形', '40x25mm'])
  for (const more of ['预留测试点', '高压区在左侧']) off(/^M2 .*不一样/u, [`PCB 60x40mm，${more}`], size)
  // 认不出的限度说法、说的不是这块板的，都不拿来比较
  for (const [text, value] of [
    ['板子要比 60x40mm 小'], ['板子尺寸', '40x20mm ~ 60x40mm'], ['Board must fit within 55x35mm'], ['板子长宽高不宜超过 60x40x15mm'],
    ['屏幕尺寸', '27x27mm'], ['ESP32 模组尺寸', '18x25.5mm'], ['外壳内腔尺寸', '55x35x20mm'], ['天线净空区尺寸', '18x6mm'], ['PCB 标签区大小', '20x10mm'], ['PCB 右上角', '贴标签 10x10mm'],
    ['PCB 左侧留出 10x10mm 贴标签'], ['PCB 背面贴散热片 20x20mm'], ['PCB 隔离槽', '20x2mm @ (25,15)'], ['Type-C 固定在板子左边', '朝左，中心离下边 15mm，外壳开孔 9.5x3.8mm'],
    ['底板尺寸', '80x60mm'], ['控制板尺寸', '80x60mm'], ['拼板尺寸', '2x2 拼板，110x70mm'], ['上一版板子尺寸', '60x40mm'], ['板子尺寸（拼板后）', '110x70mm'], ['Display size', '27x27mm'],
  ]) {
    fine(['M1', 50, 30], size, [text, value])
    assert.equal(read([text, value], size)[3], '', text)
    // 只写了上限时，也不能被它们顶掉
    if (!/60x40|55x35mm$|40x20/u.test(`${text}${value}`)) fine(['M1', 60, 40], ['板子尺寸', '不超过 60x40mm'], [text, value])
  }
  // 最先那条说得不明确也不能悄悄换掉：可能只是认漏了
  const lshape = '轮廓 (0,0) (50,0) (50,20) (30,20) (30,30) (0,30)'
  for (const first of [['板子最终尺寸', '50x30mm'], ['板子尺寸', '暂定 50x30mm'], ['板子尺寸', '50x30mm，2x2 拼板'], ['按外壳内腔推出的板子尺寸', '50x30mm'], ['双层板，50x30mm'], ['板子外形', `L 形，${lshape}`]]) {
    fine(['M1', 50, 30], first, ['板子尺寸', '不超过 60x60mm'])
    fine(['M1', 50, 30], first, ['板子不小于 20x20mm'])
  }
  const outerArea = (...items) => { const { shape } = boardOutline(contract(...items.map(([text, value], i) => [`M${i + 1}`, 'mechanical', text, value]))); return shape && Math.round(area(flatten(shape.outer)) * 0.0254 ** 2) }
  assert.equal(outerArea(['板子外形', `L 形，${lshape}`], size), 1300)
  assert.equal(outerArea(['板子外形', '做成圆形，直径 40mm'], ['板子尺寸', '40x40mm']), 1256)
  // 括号里、后半句里写明是别的东西，或带了理由的上限，不算冲突
  for (const [text, value] of [['尺寸（电池）', '40x25mm'], ['外形尺寸（含外壳）', '60x40x20mm'], ['整体尺寸', '60x40x20mm，含外壳'], ['板子尺寸（底板）', '80x60mm'], ['板子尺寸（外壳允许的上限）', '60x40mm'], ['板子尺寸', '100x100mm（免费打样上限）'], ['PCB size', '60x40mm (hard limit)'], ['板子尺寸', '60x40mm，不能再大']]) fine(['M1', 50, 30], size, [text, value])
  // 圆角是照长乘宽写的，不套到写好弧线的轮廓上
  const drawn = '轮廓 (3,0) (47,0) 弧90 (50,3) (50,27) 弧90 (47,30) (3,30) 弧90 (0,27) (0,3) 弧90 (3,0)'
  fine(['M1', 50, 30], ['板子尺寸', '50x30mm，圆角 R3'], ['板子外形（结构图 DXF）', drawn])
  // 没有哪条写明是板子的
  fine(['M2', 40, 30], ['电池', '50x34mm'], ['长宽', '40x30mm'])
  off(/^M2 和 M1 都写了长乘宽，看不出哪个是板子的/u, ['电池', '50x34mm'], ['外壳内腔', '80x50mm'])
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
