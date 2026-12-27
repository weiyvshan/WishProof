import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readContract, runLedger } from '../src/ledger.js'
import { INTAKE_SCHEMA, answerWish, boundNeeds, runWish } from '../src/run.js'

async function project(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-run-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const ITEMS = [
  { id: 'F1', kind: 'function', source: 'user', text: '555 驱动 LED 呼吸', value: '' },
  { id: 'E1', kind: 'electrical', source: 'user', text: '单节锂电池供电', value: '3.0~4.2V' },
  { id: 'M1', kind: 'mechanical', source: 'assumed', text: '板子尺寸', value: '40x30mm' },
  { id: 'MF1', kind: 'manufacturing', source: 'assumed', text: '层数', value: '2' },
]

/** 走完许愿阶段：交回 ITEMS，建好契约。 */
async function intake(dir) {
  return runWish({ project_dir: dir, wish: '做一块 555 呼吸灯板', items: ITEMS })
}

test('新工程先要约束：run 返回说明和 schema，不建契约', async (t) => {
  const dir = await project(t)
  const result = await runWish({ project_dir: dir, wish: '做一块 555 呼吸灯板' })
  assert.equal(result.state, 'needs_items')
  assert.equal(result.wish, '做一块 555 呼吸灯板')
  assert.match(result.instructions, /assumed/)
  assert.deepEqual(result.schema, INTAKE_SCHEMA)
  await assert.rejects(readContract(dir), { code: 'NO_CONTRACT' })
})

test('交回约束后建契约，停在待确认的假设上', async (t) => {
  const dir = await project(t)
  const result = await intake(dir)
  assert.equal(result.state, 'needs_input')
  assert.deepEqual(result.questions.map(q => q.id), ['M1', 'MF1'])
  assert.equal(result.questions[0].proposed, '40x30mm')
  const contract = await readContract(dir)
  assert.equal(contract.items.F1.value, undefined, '空字符串取值不写进契约')
})

test('不合法的约束被退回，改正后重交可以通过', async (t) => {
  const dir = await project(t)
  const bad = [{ id: 'bad id', kind: 'function', source: 'user', text: 'x' }]
  const rejected = await runWish({ project_dir: dir, wish: '做一块板', items: bad })
  assert.equal(rejected.state, 'needs_items')
  assert.equal(rejected.rejected.code, 'BAD_ITEM')
  await assert.rejects(readContract(dir), { code: 'NO_CONTRACT' })
  const empty = await runWish({ project_dir: dir, wish: '做一块板', items: [] })
  assert.equal(empty.rejected.code, 'BAD_ITEM')

  assert.equal((await runWish({ project_dir: dir, wish: '做一块板', items: ITEMS })).state, 'needs_input')
  const log = (await readFile(join(dir, 'wish', 'run-log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(log.map(entry => entry.ok), [false, false, true])
})

test('确认假设后锁定，run 停在第一个没有执行器的闸门', async (t) => {
  const dir = await project(t)
  await intake(dir)
  const partial = await answerWish({ project_dir: dir, answers: [{ id: 'M1', value: '50x30mm' }], approved_by: '可以' })
  assert.deepEqual(partial.remaining, ['MF1'])
  assert.equal((await runWish({ project_dir: dir })).state, 'needs_input')
  await answerWish({ project_dir: dir, answers: [{ id: 'MF1' }], approved_by: '可以' })

  const result = await runWish({ project_dir: dir, runners: {} })
  assert.equal(result.state, 'blocked')
  assert.equal(result.gate, 'budget')
  const contract = await readContract(dir)
  assert.equal(contract.items.M1.value, '50x30mm')
  assert.equal(contract.items.M1.source, 'user')
  for (const id of ['F1', 'E1', 'M1', 'MF1']) assert.equal(contract.items[id].locked, true, `${id} 应已锁定`)
})

test('闸门执行器按顺序跑，失败就停下，全过才算完成', async (t) => {
  const dir = await project(t)
  await intake(dir)
  await answerWish({ project_dir: dir, answers: [{ id: 'M1' }, { id: 'MF1' }], approved_by: '可以' })
  const order = []
  const pass = gate => async () => { order.push(gate); return { status: 'pass', evidence: `wish/${gate}.json` } }
  const runners = Object.fromEntries(['budget', 'core', 'selection', 'erc', 'netlist', 'module', 'integration', 'review', 'drc', 'geometry', 'dfm', 'bom', 'export'].map(g => [g, pass(g)]))
  runners.drc = async () => { order.push('drc'); return { status: 'fail', evidence: 'wish/drc-r1.json', note: '3 处违规' } }

  const failed = await runWish({ project_dir: dir, runners })
  assert.equal(failed.state, 'failed')
  assert.equal(failed.gate, 'drc')
  assert.deepEqual(order, ['budget', 'core', 'selection', 'erc', 'netlist', 'module', 'integration', 'review', 'drc'])

  runners.drc = pass('drc')
  order.length = 0
  const done = await runWish({ project_dir: dir, runners })
  assert.equal(done.state, 'done')
  assert.deepEqual(order, ['drc', 'geometry', 'dfm', 'bom', 'export'], '已通过的闸门不重跑')
})

test('已有契约时不能重新许愿或再交约束；参数不全时报错', async (t) => {
  const dir = await project(t)
  await assert.rejects(runWish({ project_dir: dir }), { code: 'BAD_ARGS' })
  await intake(dir)
  await assert.rejects(runWish({ project_dir: dir, wish: '换一块板' }), { code: 'EXISTS' })
  await assert.rejects(runWish({ project_dir: dir, items: ITEMS }), { code: 'EXISTS' })
  await assert.rejects(answerWish({ project_dir: dir, answers: [{ id: 'F1' }], approved_by: '可以' }), { code: 'BAD_ARGS' })
})

test('needs 有界输出：说明内联，大块数据落盘给路径；小的原样返回', async (t) => {
  const dir = await project(t)
  const parts = Array.from({ length: 60 }, (_, index) => ({ ref: `R${index}`, pads: [{ number: '1', x: index, y: 0 }, { number: '2', x: index + 60, y: 0 }] }))
  const needs = { stage: 'layout', instructions: '说明'.repeat(3000), schema: { type: 'object' }, parts, board: { width: 600, height: 500 }, hint: '按说明做' }
  const first = await boundNeeds(dir, 'drc', needs)
  assert.equal(first.instructions, needs.instructions, '说明再长也内联：关键约束要在眼前')
  assert.deepEqual(first.board, needs.board)
  assert.deepEqual(first.schema, needs.schema, '小字段原样返回')
  assert.equal(first.parts, undefined)
  assert.deepEqual(first.files.keys, { parts: '60 项' })
  assert.equal(first.files.path, 'wish/needs-drc.json')
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'wish', 'needs-drc.json'), 'utf8')), needs)

  // 被退回：和上次一样的字段都不重发（说明、schema、board 等），文件里仍是完整的一份。
  const again = await boundNeeds(dir, 'drc', { ...needs, rejected: ['R1 和 R2 的外框重叠'] })
  assert.deepEqual(again.rejected, ['R1 和 R2 的外框重叠'])
  assert.equal(again.instructions, undefined)
  assert.equal(again.schema, undefined)
  assert.equal(again.board, undefined)
  assert.equal(again.hint, '按说明做', 'hint 每次都发')
  assert.deepEqual(again.files.unchanged.sort(), ['board', 'instructions', 'parts', 'schema'])
  assert.equal(JSON.parse(await readFile(join(dir, 'wish', 'needs-drc.json'), 'utf8')).instructions, needs.instructions)
  // 变了的照发；换了阶段就当第一次。
  const changed = await boundNeeds(dir, 'drc', { ...needs, instructions: '新的说明', rejected: ['x'] })
  assert.equal(changed.instructions, '新的说明')
  assert.equal(changed.schema, undefined)
  const next = await boundNeeds(dir, 'drc', { ...needs, stage: 'routing', rejected: ['y'] })
  assert.deepEqual(next.schema, needs.schema)

  // 退回清单太长：内联前面一部分，并说明完整的在文件里。
  const many = Array.from({ length: 400 }, (_, index) => `tracks[${index}] 第 1 段（GND）到焊盘 U1.${index} 间距 3 mil，小于 6`)
  const long = await boundNeeds(dir, 'drc', { ...needs, stage: 'routing', rejected: many })
  assert.ok(long.rejected.length < many.length)
  assert.match(long.rejected.at(-1), /共 400 条.*wish\/needs-drc\.json/u)
  assert.equal(JSON.parse(await readFile(join(dir, 'wish', 'needs-drc.json'), 'utf8')).rejected.length, 400)

  const small = await boundNeeds(dir, 'bom', { instructions: '列出物料', hint: 'h' })
  assert.deepEqual(small, { instructions: '列出物料', hint: 'h' })
})

test('一轮里通过的闸门带着结论和截图路径返回，截图路径不登记', async (t) => {
  const dir = await project(t)
  await intake(dir)
  await answerWish({ project_dir: dir, answers: [{ id: 'M1' }, { id: 'MF1' }], approved_by: '可以' })
  for (const gate of ['budget', 'core']) await runLedger('gate', { project_dir: dir, gate, status: 'pass', evidence: `wish/${gate}.md`, by: 'program' })
  const runners = {
    selection: async () => ({ status: 'pass', evidence: 'wish/selection.md', note: '3 个器件' }),
    erc: async () => ({ status: 'pass', evidence: 'wish/erc-r1.json', note: '看截图', image: 'wish/schematic-r1.png' }),
    netlist: async () => ({ needs: { instructions: '对照网表', hint: 'h' } }),
  }
  const result = await runWish({ project_dir: dir, runners })
  assert.equal(result.state, 'needs_data')
  assert.equal(result.gate, 'netlist')
  assert.deepEqual(result.passed, [
    { gate: 'selection', evidence: 'wish/selection.md', note: '3 个器件' },
    { gate: 'erc', evidence: 'wish/erc-r1.json', note: '看截图', image: 'wish/schematic-r1.png' },
  ])
  assert.equal((await readContract(dir)).gates.erc.image, undefined)
})

test('闸门退回前面的步骤重做时，中间已经通过的闸门一起作废、重跑', async (t) => {
  const dir = await project(t)
  await intake(dir)
  await answerWish({ project_dir: dir, answers: [{ id: 'M1' }, { id: 'MF1' }], approved_by: '可以' })
  const order = []
  const pass = gate => async () => { order.push(gate); return { status: 'pass', evidence: `wish/${gate}.json` } }
  const names = ['budget', 'core', 'selection', 'erc', 'netlist', 'module', 'integration', 'review', 'drc', 'geometry', 'dfm', 'bom', 'export']
  const runners = Object.fromEntries(names.map(g => [g, pass(g)]))
  // 模块检查只把 selection 退回：erc、netlist 没有列在 reopen 里，也要跟着重做。
  runners.module = async () => { order.push('module'); return { status: 'fail', evidence: 'wish/module.md', note: '换料', reopen: ['selection'] } }
  const failed = await runWish({ project_dir: dir, runners })
  assert.equal(failed.state, 'failed')
  assert.deepEqual(failed.reopened, ['selection'])
  const states = Object.fromEntries((await runLedger('status', { project_dir: dir })).summary.gates.map(gate => [gate.gate, gate.state]))
  assert.deepEqual([states.selection, states.erc, states.netlist], ['fail', 'stale', 'stale'])

  runners.module = pass('module')
  order.length = 0
  const done = await runWish({ project_dir: dir, runners })
  assert.equal(done.state, 'done')
  assert.deepEqual(order, names.slice(2), 'selection 之后的全部重跑')

  // 全部通过后手工把 drc 登记为不通过，再跑：drc 之后的都重跑，run 的返回里说明作废了哪些。
  await runLedger('gate', { project_dir: dir, gate: 'drc', status: 'fail', evidence: 'wish/drc.json', note: '要改板' })
  order.length = 0
  const redone = await runWish({ project_dir: dir, runners })
  assert.equal(redone.state, 'done')
  assert.deepEqual(order, ['drc', 'geometry', 'dfm', 'bom', 'export'])
  const log = (await readFile(join(dir, 'wish', 'run-log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.ok(log.some(entry => entry.stage === 'module' && entry.reopened))
})
