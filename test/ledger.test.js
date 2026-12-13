import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { GATES, readContract, renderMarkdown, runLedger } from '../src/ledger.js'

async function project(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const item = (id, extra = {}) => ({ id, kind: 'electrical', source: 'user', text: `约束 ${id}`, ...extra })

async function passAll(dir) {
  for (const gate of GATES) await runLedger('gate', { project_dir: dir, gate, status: 'pass', evidence: `${gate}.json`, approved_by: '可以，你手工核对' })
}

test('init 写出契约和可读的 Markdown', async (t) => {
  const dir = await project(t)
  const { summary } = await runLedger('init', { project_dir: dir, wish: '做一块 555 呼吸灯板', items: [item('E1')] })
  assert.equal(summary.revision, 1)
  assert.equal(summary.deliverable, false)
  assert.equal(summary.nextGate, 'selection')
  assert.match(await readFile(join(dir, 'wish', 'contract.md'), 'utf8'), /555 呼吸灯板/)
  await assert.rejects(runLedger('init', { project_dir: dir, wish: '再来一次' }), { code: 'EXISTS' })
})

test('假设没确认就不能锁定，也不能交付', async (t) => {
  const dir = await project(t)
  await runLedger('init', { project_dir: dir, wish: 'w', items: [item('E1', { source: 'assumed' })] })
  await assert.rejects(runLedger('lock', { project_dir: dir, ids: ['E1'] }), { code: 'ASSUMED' })
  await passAll(dir)
  const { summary } = await runLedger('status', { project_dir: dir })
  assert.deepEqual(summary.unconfirmedAssumptions, ['E1'])
  assert.equal(summary.deliverable, false)
})

test('锁定的约束只有带用户同意才能改', async (t) => {
  const dir = await project(t)
  await runLedger('init', { project_dir: dir, wish: 'w', items: [item('M1', { kind: 'mechanical', value: '40x30mm' })] })
  await runLedger('lock', { project_dir: dir, ids: ['M1'] })
  const change = { project_dir: dir, reason: '板子改大', items: [item('M1', { kind: 'mechanical', value: '50x30mm' })] }
  await assert.rejects(runLedger('revise', change), { code: 'LOCKED' })
  const { summary } = await runLedger('status', { project_dir: dir })
  assert.equal(summary.revision, 1, '被拒绝的改版不落盘')
  const done = await runLedger('revise', { ...change, unlock_approved_by: '可以，改成 50 宽' })
  assert.equal(done.summary.revision, 2)
  assert.deepEqual(done.summary.locked, ['M1'], '改完仍然锁定')
})

test('改版后闸门失效，重跑通过才能交付', async (t) => {
  const dir = await project(t)
  await runLedger('init', { project_dir: dir, wish: 'w', items: [item('E1')] })
  await passAll(dir)
  assert.equal((await runLedger('status', { project_dir: dir })).summary.deliverable, true)

  const revised = await runLedger('revise', { project_dir: dir, reason: '加一个电源指示灯', items: [item('F2', { kind: 'function' })] })
  assert.equal(revised.summary.deliverable, false)
  assert.ok(revised.summary.gates.every(gate => gate.state === 'stale'))

  await passAll(dir)
  assert.equal((await runLedger('status', { project_dir: dir })).summary.deliverable, true)
})

test('revise 指定 affects 时，其余闸门的结果带到新版本', async (t) => {
  const dir = await project(t)
  await runLedger('init', { project_dir: dir, wish: 'w', items: [item('E1')] })
  await passAll(dir)
  const { summary } = await runLedger('revise', { project_dir: dir, reason: '只换丝印文字', affects: ['dfm', 'export'] })
  const stale = summary.gates.filter(gate => gate.state === 'stale').map(gate => gate.gate)
  assert.deepEqual(stale, ['dfm', 'export'])
  assert.equal(summary.nextGate, 'dfm')
})

test('闸门必须带证据，豁免必须带用户原话', async (t) => {
  const dir = await project(t)
  await runLedger('init', { project_dir: dir, wish: 'w' })
  await assert.rejects(runLedger('gate', { project_dir: dir, gate: 'drc', status: 'pass' }), { code: 'BAD_ARGS' })
  await assert.rejects(runLedger('gate', { project_dir: dir, gate: 'drc', status: 'waived', evidence: 'x' }), { code: 'BAD_ARGS' })
  await assert.rejects(runLedger('gate', { project_dir: dir, gate: 'nope', status: 'pass', evidence: 'x' }), { code: 'BAD_ARGS' })
})

test('不合法的约束被拒绝', async (t) => {
  const dir = await project(t)
  await assert.rejects(runLedger('init', { project_dir: dir, wish: 'w', items: [item('e1')] }), { code: 'BAD_ITEM' })
  await assert.rejects(runLedger('init', { project_dir: 'relative', wish: 'w' }), { code: 'BAD_DIR' })
})

test('手工登记闸门：通过要有用户同意的原话，契约里标明是手工核对', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await runLedger('init', { project_dir: dir, wish: '做一块呼吸灯板' })
  await assert.rejects(runLedger('gate', { project_dir: dir, gate: 'dfm', status: 'pass', evidence: 'wish/dfm.md' }), { code: 'NEEDS_APPROVAL' })
  const manual = await runLedger('gate', { project_dir: dir, gate: 'dfm', status: 'pass', evidence: 'wish/dfm.md', approved_by: '可以，你手工核对' })
  assert.deepEqual(manual.summary.manualGates, ['dfm'])
  assert.equal(manual.summary.gates.find(gate => gate.gate === 'dfm').manual, true)
  const program = await runLedger('gate', { project_dir: dir, gate: 'drc', status: 'pass', evidence: 'wish/drc.json', by: 'program' })
  assert.deepEqual(program.summary.manualGates, ['dfm'])
  const contract = await readContract(dir)
  assert.equal(contract.gates.dfm.by, 'manual')
  assert.equal(contract.gates.dfm.approvedBy, '可以，你手工核对')
  assert.equal(contract.gates.drc.by, 'program')
  assert.match(renderMarkdown(contract), /\| dfm \| pass（手工核对，程序没有查） \|/u)
  // 手工登记失败不用同意。
  await runLedger('gate', { project_dir: dir, gate: 'bom', status: 'fail', evidence: 'BOM 与选型表差一行' })
})
