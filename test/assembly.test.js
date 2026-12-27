import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readPanelItem, readSmtItem } from '../src/make-value.js'
import { assemblyNote, assemblyOf, assemblyWishes, placedRefs, tabEdges } from '../src/assembly.js'

const contract = (...items) => ({ items: Object.fromEntries(items.map(([id, role, text, value]) => [id, { id, kind: 'manufacturing', role, text, ...(value ? { value } : {}) }])) })
const board = (more = {}) => ({ width: 50, height: 30, layers: 2, top: 10, ...more })
const rect = (w, h) => ({ outer: [[0, 0], [w, 0], [w, h], [0, h]], cutouts: [] })

test('选哪一种：两面贴、层数多、封装太小、器件只支持标准型的，都要标准型', () => {
  assert.deepEqual([assemblyOf(board(), contract()).tier, assemblyOf(board(), contract()).small], ['economic', false])
  assert.deepEqual(assemblyOf(board({ bottom: 2 }), contract()).reasons, ['两面都要贴'])
  assert.equal(assemblyOf(board({ top: 0, bottom: 5 }), contract()).tier, 'economic', '只有一面有器件，放哪面都行')
  assert.match(assemblyOf(board({ layers: 8 }), contract()).reasons[0], /8 层/u)
  assert.match(assemblyOf(board({ footprints: [{ ref: 'C1', footprint: 'C0201' }, { ref: 'C2', footprint: 'C0402' }, { ref: 'U1', footprint: 'X-10201' }] }), contract()).reasons[0], /^C1封装小于 0402/u)
  assert.match(assemblyOf(board({ standardOnly: [{ ref: 'U2', why: '器件页' }] }), contract()).reasons[0], /U2 只支持标准型（器件页）/u)
})

test('契约写了经济型却做不了的要报；写了标准型就按标准型', () => {
  const economic = contract(['MF1', 'smt', '贴片', '嘉立创经济型'])
  assert.match(assemblyOf(board({ bottom: 1 }), economic).problem, /契约 MF1 写了用经济型贴片，但两面都要贴/u)
  assert.equal(assemblyOf(board(), economic).problem, undefined)
  assert.equal(assemblyOf(board(), contract(['MF1', 'smt', '贴片方式', '标准型'])).tier, 'standard')
  assert.equal(assemblyWishes(contract(['MF1', 'other', '贴片用经济型'])).tier, undefined, '只照标记认')
})

test('贴片方式和拼板：说得清的才收；不贴的器件不算', () => {
  const tier = value => assemblyWishes(contract(['MF1', 'smt', '贴片方式', value])).tier?.name
  assert.deepEqual(['标准型', '经济型', '嘉立创标准型 PCBA', '用经济型贴片'].map(tier), ['standard', 'economic', 'standard', 'economic'])
  for (const value of ['不要用标准型', '经济型还是标准型由你定', '经济型，不用标准型', '双面贴']) assert.match(readSmtItem({ text: '贴片方式', value }).problem, /不是贴片方式/u, value)
  for (const [value, refused] of [['不拼板', true], ['不要拼板，单片发货', true], ['拼板，2x2', false], ['2x2 拼板', false], ['加工艺边，5mm', false], ['板厂加 5mm 工艺边', false], ['不拼板，加工艺边', false], ['不拼板，工艺边 5mm', false], ['不拼板，两边各加 5mm 工艺边', false], ['不拼板，加工艺边也不要', true], ['不拼板，不要工艺边', true], ['拼板 2x2', false], ['工艺边 5mm', false]]) assert.deepEqual(readPanelItem({ text: '拼板', value }), { refused }, value)
  for (const value of ['看情况', '可能要拼板', '5mm']) assert.match(readPanelItem({ text: '拼板', value }).problem, /说不清要不要拼板/u, value)
  const refused = contract(['MF1', 'panel', '拼板', '不要拼板'])
  const size = board({ bottom: 1 })
  assert.match(assemblyNote(assemblyOf(size, refused), size), /可契约 MF1 写的是“拼板：不要拼板”，两样对不上，问用户/u)
  assert.deepEqual([...placedRefs({ components: [{ ref: 'R1', lcsc: 'C1' }, { ref: 'R2', lcsc: 'C1', dnp: true }, { ref: 'J1', lcsc: 'C2', no_bom: true }, { ref: 'J2', lcsc: '' }] })], ['R1'])
})

test('说明：不用管的不说；小板子要拼板，契约写了怎么拼的照契约说', () => {
  const say = (more, wishes = contract()) => { const size = board(more); return assemblyNote(assemblyOf(size, wishes), size) }
  assert.equal(say({}), '')
  assert.match(say({ width: 8 }), /经济型就能做；板子 8 × 30 mm，不到最小的 10 × 10 mm/u)
  // 板子尺寸是 mil 换算回来的，正好 10 mm、70 mm 的会差一点点零头
  const back = mm => Math.round(mm / 0.0254 * 10) / 10 * 0.0254
  assert.ok(back(10) < 10)
  assert.equal(say({ width: back(10), height: back(10) }), '')
  assert.doesNotMatch(say({ bottom: 1, width: 70 - 1e-9, height: back(70) }), /不到最小的/u)
  assert.match(say({ width: 9.9 }), /板子 9\.9 × 30 mm，不到最小的 10 × 10 mm/u)
  assert.match(say({ bottom: 1 }), /标准型 PCBA（两面都要贴），要有工艺边和定位标记；板子 50 × 30 mm，不到最小的 70 × 70 mm.*契约里还没写，问用户/u)
  assert.match(say({ bottom: 1 }, contract(['MF2', 'panel', '拼板', '板厂加 5mm 工艺边'])), /按契约 MF2 的“拼板：板厂加 5mm 工艺边”/u)
  assert.doesNotMatch(say({ bottom: 1, width: 100, height: 80 }), /拼板/u)
})

test('连接点：直边都能放；开槽隔出来的小岛、细条不能放', () => {
  assert.deepEqual(tabEdges(rect(50, 30)).map(item => item.edge), ['下边', '右边', '上边', '左边'])
  // 左下角 9×8 mm 的小岛，只留一条 2 mm 的窄颈。
  const island = { outer: [[0, 0], [8, 0], [8, 8], [2, 8], [2, 9], [9, 9], [9, 0], [50, 0], [50, 30], [0, 30]], cutouts: [] }
  const edges = tabEdges(island)
  const low = edges.filter(item => item.edge === '下边')
  assert.equal(low.length, 1)
  assert.ok(low[0].from[0] >= 9, JSON.stringify(low))
  assert.ok(edges.find(item => item.edge === '左边').to[1] >= 8, JSON.stringify(edges))
  // 右边开一条竖槽，外面只剩 2.5 mm 宽的细条：右边不能放。
  const strip = { ...rect(50, 30), cutouts: [{ points: [[46.5, 1], [47.5, 1], [47.5, 29], [46.5, 29]] }] }
  assert.equal(tabEdges(strip).some(item => item.edge === '右边'), false)
})

test('连接点：避开天线和伸到板边的器件；圆板没有直边，说明白', () => {
  const free = tabEdges(rect(50, 30), [[40, -5, 60, 40], [20, -1, 30, 5]])
  assert.equal(free.some(item => item.edge === '右边'), false)
  assert.equal(free.filter(item => item.edge === '下边').length, 2, '被器件隔成两段')
  const round = { outer: Array.from({ length: 72 }, (_, i) => [20 + 20 * Math.cos(i * Math.PI / 36), 20 + 20 * Math.sin(i * Math.PI / 36)]), cutouts: [] }
  assert.deepEqual(tabEdges(round), [])
  const size = board({ width: 40, height: 40, bottom: 1, region: round })
  assert.match(assemblyNote(assemblyOf(size, contract()), size), /没有合适的直边放连接点/u)
})
