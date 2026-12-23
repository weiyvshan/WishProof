import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readContract, runLedger } from '../src/ledger.js'
import { boardOutline, polygonNotRectangle } from '../src/outline.js'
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

test('板框要求：不是矩形的、认不出尺寸的都报出来', () => {
  for (const [text, value] of [
    ['板子尺寸', '圆形，直径 40 mm'], ['板子尺寸', '直径40mm'], ['板子尺寸', 'φ40mm'], ['板子尺寸', '50x30mm，圆角 R2'], ['板子尺寸', '50x30mm，四角 R2'],
    ['外形', 'L 形'], ['板子四角倒圆角', '2mm'], ['板子尺寸（含安装孔）', '六边形'], ['Board size', 'round, 40 mm'],
    ['板子尺寸', '50x30'], ['板子尺寸', '边长 40mm'], ['板子尺寸', '2x1 inch'],
  ]) assert.deepEqual(flagged(M(text, value)), ['M1'], `${text} ${value}`)
  // 写在别的类别里也算，但要同一句里提到板子
  assert.deepEqual(flagged(['F1', 'function', '圆形呼吸灯板'], M('板子尺寸', '40x40mm')), ['F1'])
  assert.match(boardOutline(contract(M('板子尺寸', '边长 40mm'))).unsupported[0].reason, /只认“50x30mm”/u)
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
  const asked = await runWish({ project_dir: dir, wish: '圆形的灯板', runners, items: [
    { id: 'M1', kind: 'mechanical', source: 'user', text: '板子尺寸', value: '圆形，直径 40 mm' },
    { id: 'MF1', kind: 'manufacturing', source: 'assumed', text: '层数', value: '2' },
  ] })
  assert.equal(asked.state, 'needs_input')
  assert.match(asked.warning, /M1（板子尺寸：圆形，直径 40 mm）/u)

  await answerWish({ project_dir: dir, answers: [{ id: 'MF1' }] })
  const stopped = await runWish({ project_dir: dir, runners })
  assert.equal(stopped.state, 'blocked')
  assert.match(stopped.reason, /不是矩形.*只能画矩形板框/u)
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
