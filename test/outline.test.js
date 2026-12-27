import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readContract, runLedger } from '../src/ledger.js'
import { readBoardItem } from '../src/board-value.js'
import { ROLES } from '../src/roles.js'
import { boardOutline, polygonNotRectangle, shapeProblem } from '../src/outline.js'
import { area, flatten, pathSource } from '../src/shape.js'
import { answerWish, runWish } from '../src/run.js'

// 每条写成 [编号, role, 内容, 取值]；不是结构约束的，第二项写类别。
const contract = (...items) => ({ items: Object.fromEntries(items.map(([id, role, text, value]) => [id, { id, ...(ROLES.includes(role) ? { kind: 'mechanical', role } : { kind: role }), text, ...(value !== undefined ? { value } : {}) }])) })
const M = (text, value) => ['M1', 'board', text, value]
const mm = size => size && [size.width, size.height].map(value => Math.round(value * 0.0254 * 100) / 100)
const flagged = (...items) => boardOutline(contract(...items)).unsupported.map(item => item.id)

test('板子尺寸：认几种写法，后面带板厚的不读错；只认标了 board 的那条', () => {
  for (const value of ['50x30mm', '50 × 30 mm', '50mm x 30mm', '50*30毫米', '50x30x1.6mm']) {
    const { size, unsupported } = boardOutline(contract(M('板子尺寸', value)))
    assert.deepEqual(mm(size), [50, 30], value)
    assert.deepEqual(unsupported, [], value)
  }
  assert.deepEqual(mm(boardOutline(contract(M('板子尺寸 50x30mm'))).size), [50, 30])
  const mixed = contract(['M1', 'other', '外壳内腔', '80x50mm'], ['M2', 'board', '板子尺寸', '60x40mm'])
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
  for (const items of [[M('板子尺寸，圆角', '50x30mm，R2')], [S, ['M2', 'board_detail', '板子四角倒圆角', '2mm']], [['M2', 'board_detail', '四角圆角', 'R2'], S]]) assert.ok(Math.abs(shaped(...items)[2] - corner(2)) <= 0.1, JSON.stringify(items))
  assert.deepEqual(shaped(M('板子尺寸', '50x30mm，倒角 2mm')), [50, 30, 1492, 0])
  assert.deepEqual(shaped(M('板子尺寸', '50x30mm，左上角倒角 2mm')), [50, 30, 1498, 0])
  assert.deepEqual(shaped(M('板子外形', '轮廓 (0,0) (50,0) (50,20) (30,20) (30,30) (0,30)')), [50, 30, 1300, 0])
  assert.deepEqual(shaped(M('板子外形', '轮廓 (0,0) (0,30) (30,30) (30,20) (50,20) (50,0)')), [50, 30, 1300, 0], '顺时针写的也行')
  for (const items of [[S, ['M2', 'board_detail', '缺口', '右边，中心离下边 10mm，宽 8mm，深 5mm']], [M('板子尺寸', '50x30mm，右边缺口，中心离上边 20mm，宽 8mm，深 5mm')]]) assert.deepEqual(shaped(...items), [50, 30, 1460, 0])
  for (const items of [[S, ['M2', 'board_detail', '板内开槽', '20x2mm @ (25,15) (25,22)']], [['M2', 'board_detail', '开槽尺寸', '20x2mm @ (25,15) (25,22)'], S], [M('板子尺寸（带开槽）', '50x30mm；开槽 20x2mm @ (25,15)；开槽 直径 3mm @ (25,22)')]]) assert.deepEqual(shaped(...items), [50, 30, 1500, 2])
  assert.deepEqual(shaped(['F1', 'function', '圆形呼吸灯板'], M('板子尺寸', '圆形，直径 40mm')), [40, 40, 1256.2, 0])
  assert.equal(boardOutline(contract(S)).shape, undefined, '矩形、没有开槽时不带形状')
})

test('板框形状：写了但画不出、放不下、缺尺寸的都报出来，不悄悄漏掉', () => {
  const why = (...items) => boardOutline(contract(...items)).unsupported.map(item => `${item.id} ${item.reason}`).join('；')
  assert.match(why(M('板子尺寸', '50x30mm，圆角 R20')), /M1 圆角或倒角太大/u)
  assert.match(why(M('板子尺寸', '50x30mm，圆角')), /M1 “圆角”没有写大小/u)
  assert.match(why(M('板子尺寸', '圆形')), /M1 圆形没有写直径/u)
  assert.match(why(M('板子尺寸', '椭圆 40x20mm')), /M1 程序画不出“椭圆”/u)
  assert.match(why(M('板子外形', '轮廓 (0,0) (50,30) (50,0) (0,30)')), /M1 轮廓的边相交/u)
  assert.match(why(M('板子外形', '轮廓 (5,0) (50,0) (50,30)')), /M1 轮廓最左的 x/u)
  const second = (text, value) => why(S, ['M2', 'board_detail', text, value])
  assert.match(second('板内挖空'), /M2 开槽要写大小和中心/u)
  assert.match(second('开槽', '20x2mm'), /M2 开槽要写大小和中心/u)
  assert.match(second('开槽', '20x2mm @ (45,15)'), /M2 第 1 个.*离板边不到/u)
  assert.match(second('开槽', '20x2mm @ (25,15) (25,16)'), /M2 .*挨得太近/u)
  assert.match(second('缺口在左边', '宽 8mm'), /M2 缺口要写在哪条边/u)
  assert.match(second('缺口', '右边，中心离下边 2mm，宽 8mm，深 5mm'), /M2 缺口超出了这条边/u)
  assert.match(why(M('板子尺寸', '圆形，直径 40mm'), ['M2', 'board_detail', '缺口', '右边，中心离下边 10mm，宽 8mm，深 5mm']), /M2 圆形板框上的缺口/u)
  assert.match(why(['M2', 'board_detail', '开槽', '20x2mm @ (25,15)']), /M2 .*没有板子的长和宽/u)
})

test('照 role 认：别的东西不管怎么写都不当成板子；限度只拿来核对', () => {
  const read = (...items) => { const { size, unsupported } = boardOutline(contract(...items)); return [size?.id, ...(mm(size) ?? []), unsupported.map(item => `${item.id} ${item.reason}`).join('；')] }
  const size = ['M1', 'board', '板子最终尺寸，按外壳内腔推出，2x2 拼板', '50x30mm']
  for (const [text, value] of [
    ['屏幕尺寸', '27x27mm'], ['尺寸（电池）', '40x25x5mm'], ['外形尺寸', '60x40x20mm，含外壳'], ['底板尺寸', '80x60mm，圆角 R3'], ['拼板尺寸', '110x70mm'], ['上一版板子尺寸', '60x40mm'],
    ['PCB 左侧留出 10x10mm 贴标签'], ['外壳上开槽', '20x2mm @ (25,15)'], ['底板为圆形', '直径 80mm'], ['外壳缺口', '右边，中心离下边 10mm，宽 8mm，深 5mm'],
  ]) {
    for (const items of [[size, ['M2', 'other', text, value]], [['M2', 'other', text, value], size]]) {
      assert.deepEqual(read(...items), ['M1', 50, 30, ''], text)
      assert.equal(boardOutline(contract(...items)).shape, undefined, text)
    }
  }
  const limited = (text, value) => read(size, ['M2', 'board_limit', text, value])
  for (const value of ['不超过 60x60mm', '不超过 30x50mm', '最大 60x60mm', '60x60mm 以内', '≤60x60mm', '不宜超过 60x60mm', 'no larger than 60x60mm', 'must not be smaller than 20x20mm', '不小于 20x20mm', '至少 20x20mm', '不超过直径 60mm', '直径不超过 60mm', '宽不超过 30mm', '宽度 ≤ 30mm；长 ≤ 50mm', '不小于 40x20mm，不超过 60x60mm']) assert.deepEqual(limited('板子大小限制', value), ['M1', 50, 30, ''], value)
  assert.deepEqual(limited('板子上限', '60x60mm'), ['M1', 50, 30, ''])
  assert.match(limited('板子大小', '不超过 40x40mm')[3], /^M2 板子是 50x30mm（M1），不满足“不超过 40x40mm”：请用户定下来改哪条/u)
  for (const value of ['不小于 60x20mm', '不超过 60x60mm，不小于 55x35mm', '宽不超过 25mm', '长不超过 45mm']) assert.match(limited('板子大小', value)[3], /^M2 板子是 50x30mm/u, value)
  assert.match(limited('板子宽度上限', '不超过 25mm')[3], /不满足/u)
  // 标错的、写得不对的报出来，不拿别的顶上
  assert.match(limited('板子大小', '60x60mm')[3], /^M2 没写是不超过还是不小于/u)
  assert.match(limited('板子大小', '不超过 60x60')[3], /没有写毫米/u)
  assert.match(limited('板子不能太大').at(-1), /^M2 /u)
  assert.match(read(['M1', 'board', '板子尺寸', '不超过 60x60mm']).at(-1), /^M1 .*是限度.*role 改成 board_limit/u)
  assert.deepEqual(read(['M1', 'board', 'STM32 最小系统板尺寸', '50x30mm']), ['M1', 50, 30, ''])
  assert.deepEqual(read(['M1', 'board', '板子尺寸', '跟信用卡一样大'], ['M2', 'other', '屏幕尺寸', '27x27mm']).slice(0, 1), [undefined])
  // 契约文件是旧的，没有 role
  const old = { items: { M1: { id: 'M1', kind: 'mechanical', text: '板子尺寸', value: '50x30mm' } } }
  assert.match(boardOutline(old).unsupported[0].reason, /^没有写 role/u)
})

test('板框的写法整段都要认得：认不出的指出是哪几个字，不悄悄丢掉', () => {
  const read = (role, text, value) => readBoardItem({ role, text, value })
  const board = value => read('board', '板子尺寸', value)
  const detail = (text, value) => { const { corners, notches, cutouts, problem } = read('board_detail', text, value); assert.equal(problem, undefined, `${text} ${value}`); return [corners.map(({ kind, value: r, at }) => `${kind}${r}${at.length > 0 ? `@${at}` : ''}`).join(), notches.length, cutouts.length] }
  const notch = '缺口 右边，中心离下边 10mm，宽 8mm，深 5mm'
  // 逗号、分号连着写都读全
  assert.deepEqual(detail('板框细节', '圆角 R3；开槽 20x2mm @ (25,15)'), ['fillet3', 0, 1])
  assert.deepEqual(detail('圆角和开槽', '圆角 R3，开槽 20x2mm @ (25,15)'), ['fillet3', 0, 1])
  assert.deepEqual(detail('缺口', `${notch}，左边缺口，中心离下边 10mm，宽 8mm，深 5mm`), ['', 2, 0])
  assert.deepEqual(read('board_detail', '开槽', '20x2mm @ (25,15)，直径 5mm @ (25,22)').cutouts, [{ x: 25, y: 15, width: 20, height: 2 }, { x: 25, y: 22, diameter: 5 }])
  assert.deepEqual(detail('圆形开槽', '直径 10mm @ (25,15)'), ['', 0, 1])
  // 哪几个角：取值里没写的看内容
  for (const [text, value, want] of [['四角圆角', 'R3', 'fillet3'], ['板子四角', '倒角 C2', 'chamfer2'], ['左上角圆角', '圆角 R3', 'fillet3@3'], ['左下角、右下角圆角', 'R3', 'fillet3@0,1'], ['圆角', '圆角 R3（左上角、右上角）', 'fillet3@3,2'], ['圆角', '上边两个角圆角 R3', 'fillet3@3,2'], ['四角圆角 R3', undefined, 'fillet3']]) assert.equal(detail(text, value)[0], want, `${text} ${value}`)
  for (const items of [[['M2', 'board_detail', '左上角圆角', 'R5'], ['M3', 'board_detail', '其余圆角', 'R2']], [['M3', 'board_detail', '其余圆角', 'R2'], ['M2', 'board_detail', '左上角圆角', 'R5']]]) assert.ok(Math.abs(shaped(S, ...items)[2] - (1500 - (4 - Math.PI) * (25 + 3 * 4) / 4)) < 0.2)
  assert.match(boardOutline(contract(S, ['M2', 'board_detail', '圆角', 'R5'], ['M3', 'board_detail', '圆角', 'R2'])).unsupported[0].reason, /写了两个不一样的/u)
  // 夹了别的字的退回，说清是哪几个字
  for (const [value, rest] of [['50x30mm，公差不超过 0.2mm', '公差不超过 0.2mm'], ['50x30mm，2x2 拼板', '2x2 拼板'], ['50±0.2mm x 30±0.2mm', '50±0.2mm x 30±0.2mm'], ['屏幕 27x27mm；板子 50x30mm', '屏幕 27x27mm'], ['50x30mm；底面 20x10mm @ (25,15) 不放元件', '底面 20x10mm @ (25,15) 不放元件'], ['50x30mm；圆形按键直径 10mm 放中间', undefined], ['50x30mm，边长 40mm', '边长 40mm']]) assert.ok(board(value).problem.startsWith(rest ? `“${rest}” 不是板框的写法` : ''), `${value} ${board(value).problem}`)
  assert.match(board('50x30mm，60x40mm').problem, /写了两个大小/u)
  assert.match(board('2x1 inch').problem, /没有写毫米/u)
  assert.match(read('board', '最小系统板 50x30mm').problem, /^板框的写法放在 value 里/u)
  assert.match(read('board_detail', '开槽', '20x2mm').problem, /^开槽要写大小和中心/u)
  assert.match(read('board_detail', '四角圆角和安装孔', '圆角 R3；安装孔 3.2mm @ (4,4)').problem, /安装孔 3.2mm @ \(4,4\)/u)
  assert.match(read('board_detail', '开槽', '20x3mm @ (25,15)，旋转 90°').problem, /旋转 90°/u)
  // 画不出的形状不算写错：记下来，停下时请用户定
  for (const value of ['椭圆 40x20mm', 'L 形', '跑道形 50x30mm']) assert.deepEqual([board(value).problem, /程序画不出/u.test(board(value).unsupported)], [undefined, true], value)
  assert.match(read('board_detail', '开槽', '20x3mm @ (25,15)，两端半圆').unsupported, /半圆/u)
  for (const [text, value] of [['板子四角', '不要圆角'], ['圆角', '不要']]) assert.deepEqual(detail(text, value), ['fillet0', 0, 0])
})

test('板框的写法：说不清是哪里的退回，不猜；写了“不要”的照做', () => {
  const read = (role, text, value) => readBoardItem({ role, text, value })
  const board = value => boardOutline(contract(['M1', 'board', '板子尺寸', value]))
  const area2 = (...items) => { const { shape, unsupported } = boardOutline(contract(...items)); assert.deepEqual(unsupported, [], JSON.stringify(items)); return shape && Math.round(area(flatten(shape.outer)) * 0.0254 ** 2 * 10) / 10 }
  const near = (actual, want, why) => assert.ok(Math.abs(actual - want) < 0.2, `${why ?? ''} ${actual} 应为 ${want}`)
  const cut = (r, n) => 1500 - (1 - Math.PI / 4) * r * r * n
  // 取值写明四角的不看内容里的角名；没写明、内容又说了别的，退回
  near(area2(S, ['M2', 'board_detail', '四角圆角，右下角留给天线', '四角圆角 R3']), cut(3, 4))
  assert.match(read('board_detail', '四角圆角，右下角留给天线', 'R3').problem, /取值里没写圆角、倒角是哪几个角的/u)
  // 跟在开槽、缺口后面的圆角分不清是谁的
  assert.match(read('board_detail', '板内开槽', '开槽 20x5mm @ (25,15)，圆角 R1').problem, /跟在开槽或缺口后面/u)
  assert.equal(read('board', '板子尺寸', '50x30mm；开槽 20x5mm @ (25,15)；圆角 R3').problem, undefined)
  assert.equal(read('board', '板子尺寸', '50x30mm；开槽 20x5mm @ (25,15)，四角圆角 R3').problem, undefined)
  // 不要哪个角
  for (const value of ['50x30mm，圆角 R3，左上角 R0', '50x30mm，左上角不要圆角，其余圆角 R3']) near(area2(['M1', 'board', '板子尺寸', value]), cut(3, 3), value)
  near(area2(S, ['M2', 'board_detail', '四角圆角', 'R3'], ['M3', 'board_detail', '左上角圆角', '不要']), cut(3, 3))
  assert.match(boardOutline(contract(['M1', 'board', '板子尺寸', '50x30mm，圆角 R3'], ['M2', 'board_detail', '圆角', '不要圆角'])).unsupported[0].reason, /两个不一样的/u)
  assert.equal(board('50x30mm，不要圆角').shape, undefined)
  // 圆形要有直径；形状名和顶点都写了的照顶点画
  assert.match(read('board', '板子尺寸', '圆形 40x40mm；开槽 直径 10mm @ (20,20)').problem, /圆形没有写直径/u)
  for (const name of ['L形，', 'L 形 ', '异形，']) near(area2(['M1', 'board', '板子外形', `${name}轮廓 (0,0) (50,0) (50,20) (30,20) (30,30) (0,30)`]), 1300, name)
  assert.deepEqual(read('board', '板子尺寸', '椭圆 50x30mm').body, { size: { width: 50, height: 30 } }, '画不出，但大小读得到')
  // 收尾的弧
  near(area2(['M1', 'board', '板子外形', '轮廓 (3,0) (47,0) 弧90 (50,3) (50,27) 弧90 (47,30) (3,30) 弧90 (0,27) (0,3) 弧90 (3,0)']), cut(3, 4))
  for (const value of ['轮廓 弧90 (3,0) (47,0) (50,3) (0,3)', '轮廓 (3,0) (47,0) (50,3) (0,3) 弧90']) assert.match(read('board', '板子外形', value).problem, /最后再写一遍起点/u)
  // 第三个数只有板子的板厚能写
  assert.equal(read('board', '板子尺寸', '50x30x1.6mm').problem, undefined)
  assert.match(read('board', '板子尺寸', '2x50x30mm').problem, /不像板厚/u)
  assert.match(read('board_detail', '开槽', '开槽 20x5x0.8mm @ (25,15)').problem, /只写长和宽/u)
  assert.match(read('board_limit', '板子大小', '不超过 60x60x15mm').problem, /高度另写一条/u)
  // 限度：方向跟着自己的数；直径比对角线；长和宽都提到时两边都限
  const limited = (size, text, value) => boardOutline(contract(['M1', 'board', '板子尺寸', size], ['M2', 'board_limit', text, value])).unsupported.map(item => item.reason).join()
  for (const value of ['40x20mm（最小），60x60mm（最大）', '60x60mm（最大），40x20mm（最小）']) {
    assert.equal(limited('50x30mm', '板子大小', value), '', value)
    assert.match(limited('70x70mm', '板子大小', value), /“60x60mm”/u, value)
    assert.match(limited('30x10mm', '板子大小', value), /“40x20mm”/u, value)
  }
  assert.match(limited('40x40mm', '板子大小', '直径不超过 40mm'), /对角线 56\.57mm/u)
  assert.equal(limited('28x28mm', '板子大小', '直径不超过 40mm') + limited('圆形，直径 40mm', '板子大小', '直径不超过 40mm'), '')
  // 倒了圆角的按实际最远的两点算，不按直角的对角线
  assert.equal(limited('60x30mm，圆角 R2', '板子大小', '直径不超过 66mm'), '')
  assert.match(limited('60x30mm，圆角 R2', '板子大小', '直径不超过 65mm'), /对角线 65\.7\dmm/u)
  assert.match(limited('60x30mm', '板子大小', '直径不超过 66mm'), /对角线 67\.08mm/u)
  assert.match(limited('80x50mm', '板子长、宽上限', '不超过 60mm'), /不满足/u)
  assert.match(limited('50x10mm', '板子长度和宽度', '不小于 20mm'), /不满足/u)
  assert.match(read('board', '板子尺寸', '60x60mm 以内').problem, /role 改成 board_limit/u)
  assert.equal(read('board', '板子尺寸', '50x30mm. 圆角 R3.').problem, undefined)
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
    ['板子尺寸', '50x30'], ['板子尺寸', '边长 40mm'], ['板子尺寸', '2x1 inch'], ['板子尺寸', '不限'], ['板子尺寸'],
  ]) assert.deepEqual(flagged(M(text, value)), ['M1'], `${text} ${value}`)
  assert.match(boardOutline(contract(M('板子尺寸', '边长 40mm'))).unsupported[0].reason, /^“边长 40mm” 不是板框的写法.*“50x30mm”/u)
})

test('板框要求：说的是别的东西、写明不要的，不误报', () => {
  for (const [text, value] of [
    ['板子尺寸', '50x30mm，不要圆角'], ['板子尺寸', '矩形 50x30mm，无缺口'],
    ['板子尺寸（天线下方覆铜挖空）', '60x30mm'], ['板子尺寸（含安装孔）', '60x30mm'],
  ]) assert.deepEqual(flagged(M(text, value)), [], `${text} ${value}`)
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
    { id: 'M1', kind: 'mechanical', role: 'board', source: 'user', text: '板子尺寸', value: '椭圆，长 40 mm' },
    { id: 'MF1', kind: 'manufacturing', role: 'layers', source: 'assumed', text: '层数', value: '2' },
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
  await runLedger('revise', { project_dir: dir, reason: '改成矩形', unlock_approved_by: '改成 40x40', items: [{ id: 'M1', kind: 'mechanical', role: 'board', source: 'user', text: '板子尺寸', value: '40x40mm' }] })
  assert.equal((await runWish({ project_dir: dir, runners })).gate, 'budget')
  assert.deepEqual(boardOutline(await readContract(dir)).unsupported, [])
})
