import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hideWish, labelMap } from '../src/label-map.js'
import { readLabelsItem } from '../src/make-value.js'

const items = (...values) => ({ items: Object.fromEntries(values.map((value, i) => [`MF${i + 1}`, { id: `MF${i + 1}`, kind: 'manufacturing', role: 'labels', source: 'user', text: '位号丝印', ...(typeof value === 'string' ? { value } : value) }])) })
const REFS = ['R1', 'R3', 'R5', 'R6', 'C1', 'J1', 'U2', 'LED_1']
/** 同意哪些不印；没有同意时是 undefined。 */
const allowed = (...values) => { const wish = hideWish(items(...values)); return wish.id === undefined ? undefined : REFS.filter(wish.allows) }

test('位号不印：几种固定写法都认得，位号可以写范围、大小写不限', () => {
  for (const value of ['放不下的可以不印', '放不下可以不印', '放不下的位号允许不印。', '放不下的都不印']) assert.deepEqual(allowed(value), REFS, value)
  assert.deepEqual(allowed({ text: '位号丝印：放不下的可以不印' }), REFS)
  assert.deepEqual(allowed('R1~R5、c1 放不下可以不印'), ['R1', 'R3', 'R5', 'C1'])
  assert.deepEqual(allowed('R1 和 LED_1 的位号放不下时可以不印'), ['R1', 'LED_1'])
  for (const value of ['除 J1、U2 外，放不下的可以不印', '除了J1和U2以外，其余放不下的都可以不印']) assert.deepEqual(allowed(value), ['R1', 'R3', 'R5', 'R6', 'C1', 'LED_1'], value)
})

test('位号不印：不同意的、说别的东西的、限定认不出的，一律不当成同意，记下来让人改写', () => {
  for (const value of ['必须全部印，不允许省略', '全部都要印，不隐藏', '不省略', '一个都不允许不印', '不接受不印', '拒绝省略', '不能不印', '全部印，不能有任何一个不印', '不能因为放不下就不印', '放不下也不能不印', '只印位号，不印阻值容值', '位号全部要印；板名、版本号不用印', '除了 J1 都可以不印', 'U1、J1 必须印，其余放不下的可以不印', 'C0402 封装的放不下可以不印', '底面的放不下可以不印', '电阻电容放不下的可以不印', 'R5~R1 放不下可以不印', 'R1~C5 放不下可以不印', { text: '底面位号丝印', value: '放不下的可以不印' }]) {
    assert.equal(allowed(value), undefined, JSON.stringify(value))
    assert.deepEqual(hideWish(items(value)).unclear, ['MF1'], JSON.stringify(value))
  }
  assert.equal(allowed('全部必须印'), undefined)
  assert.equal(allowed({ value: '放不下的可以不印', source: 'assumed' }), undefined, '假设不算同意')
  assert.deepEqual(hideWish(items({ role: 'other', text: '丝印', value: '板边文字不印' }, { role: 'other', value: '字高至少 1mm' })).unclear, [])
  assert.deepEqual(hideWish(items({ role: 'other', value: '放不下的可以不印' })).unclear, ['MF1'], '没标 labels 的不算同意')
  assert.equal(hideWish(undefined).id, undefined)
})

test('位号不印：范围写在内容里的退回，不放大成整块板', () => {
  const why = (text, value = '放不下的可以不印') => readLabelsItem({ text, value }).problem
  for (const text of ['R1~R5 的位号丝印', '位号丝印，J1、U2 必须印', '电阻的位号丝印', '除连接器外的位号丝印', '底部的位号丝印', '底面位号丝印', '位号丝印（用户不同意省）']) {
    assert.match(why(text), /管哪几个位号写进 value/u, text)
    assert.equal(allowed({ text, value: '放不下的可以不印' }), undefined, text)
  }
  for (const text of ['位号', '位号丝印', '丝印位号']) assert.equal(why(text), undefined, text)
  assert.match(why('位号丝印', '全部不印'), /做不到全部不印/u)
  for (const value of ['位号放不下的可以不印', '放不下时可以不印', 'SWD 放不下可以不印']) assert.equal(why('位号丝印', value), undefined, value)
})

test('位号不印：几条合起来算，写了必须印的优先', () => {
  assert.deepEqual(allowed('R1 放不下可以不印', 'C1 放不下可以不印'), ['R1', 'C1'])
  assert.deepEqual(allowed('R1 放不下可以不印', '放不下的可以不印'), REFS)
  assert.equal(hideWish(items('R1 放不下可以不印', '放不下的可以不印')).id, 'MF1、MF2')
  assert.deepEqual(allowed('放不下的可以不印', { text: 'C1 的位号必须印' }), REFS.filter(ref => ref !== 'C1'))
  assert.equal(allowed('放不下的可以不印', '全部必须印'), undefined)
})

const board = {
  width: 400,
  height: 300,
  comps: [{ ref: 'R1', layer: 1, box: [40, 100, 156, 158] }, { ref: 'C2', layer: 1, box: [200, 60, 240, 160] }, { ref: 'U3', layer: 2, box: [60, 200, 140, 260] }],
  pads: [{ ref: 'R1', number: '1', x: 68, y: 129, w: 32, h: 34, rot: 0, shape: 'RECT', layer: 1 }],
}

test('位号图：每个器件的位号都写在自己的外框里，不印的标出来；底面镜像但字是正的', () => {
  const top = labelMap(board, 1, new Set(['C2']))
  assert.match(top, /顶面位号图，2 个器件，黄底的 1 个板上没有印位号/u)
  // R1 的中心 (98, 129)：图从左上角算，四边各留 40。
  assert.match(top, /<text x="138" y="211" font-size="\d+(\.\d+)?">R1<\/text>/u)
  assert.match(top, /rotate\(-90 [^>]+>C2<\/text>/u, '竖长的器件竖着写')
  assert.equal(top.match(/#ffe9a8/gu).length, 1)
  assert.ok(!top.includes('>U3<'))
  const bottom = labelMap(board, 2)
  assert.match(bottom, /<text x="340" y="110" font-size="\d+(\.\d+)?">U3<\/text>/u, '左右镜像：x 从右边量')
  assert.ok(!bottom.includes('scale(-1'))
  assert.equal(labelMap({ ...board, comps: board.comps.slice(0, 2) }, 2), undefined, '这一面没有器件就没有图')
  // 很小的板子，标题也不超出图宽。
  const tiny = labelMap({ ...board, width: 160, height: 160, comps: board.comps.slice(0, 1) }, 1, new Set(['R1']))
  const wide = Number(/viewBox="0 \S+ (\S+) /u.exec(tiny)[1])
  for (const [, size, line] of tiny.matchAll(/font-family="sans-serif" font-size="(\S+)" fill="#222">([^<]+)</gu)) assert.ok(40 + Number(size) * line.length * 0.6 < wide && Number(size) < 20, line)
})
