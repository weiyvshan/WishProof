import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readContract } from '../src/ledger.js'
import { INTAKE_SCHEMA, answerWish, runWish } from '../src/run.js'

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
  const partial = await answerWish({ project_dir: dir, answers: [{ id: 'M1', value: '50x30mm' }] })
  assert.deepEqual(partial.remaining, ['MF1'])
  assert.equal((await runWish({ project_dir: dir })).state, 'needs_input')
  await answerWish({ project_dir: dir, answers: [{ id: 'MF1' }] })

  const result = await runWish({ project_dir: dir, runners: {} })
  assert.equal(result.state, 'blocked')
  assert.equal(result.gate, 'selection')
  const contract = await readContract(dir)
  assert.equal(contract.items.M1.value, '50x30mm')
  assert.equal(contract.items.M1.source, 'user')
  for (const id of ['F1', 'E1', 'M1', 'MF1']) assert.equal(contract.items[id].locked, true, `${id} 应已锁定`)
})

test('闸门执行器按顺序跑，失败就停下，全过才算完成', async (t) => {
  const dir = await project(t)
  await intake(dir)
  await answerWish({ project_dir: dir, answers: [{ id: 'M1' }, { id: 'MF1' }] })
  const order = []
  const pass = gate => async () => { order.push(gate); return { status: 'pass', evidence: `wish/${gate}.json` } }
  const runners = Object.fromEntries(['selection', 'erc', 'netlist', 'drc', 'geometry', 'dfm', 'bom', 'export'].map(g => [g, pass(g)]))
  runners.drc = async () => { order.push('drc'); return { status: 'fail', evidence: 'wish/drc-r1.json', note: '3 处违规' } }

  const failed = await runWish({ project_dir: dir, runners })
  assert.equal(failed.state, 'failed')
  assert.equal(failed.gate, 'drc')
  assert.deepEqual(order, ['selection', 'erc', 'netlist', 'drc'])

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
  await assert.rejects(answerWish({ project_dir: dir, answers: [{ id: 'F1' }] }), { code: 'BAD_ARGS' })
})
