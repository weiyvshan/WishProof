// 契约内核的几道防线：过了闸门再改约束、绕过用户确认、编号重复、同时写、改版范围写窄。
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PROCESS_TABLE, withLock } from '../src/file-lock.js'
import { currentProblems } from '../src/gates/pcb.js'
import { GATES, readContract, runLedger } from '../src/ledger.js'
import { agentLedger, answerWish, runWish } from '../src/run.js'

const LEDGER = fileURLToPath(new URL('../src/ledger.js', import.meta.url))

async function project(t, items = [item('E1')]) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-guard-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  if (items !== null) await runLedger('init', { project_dir: dir, wish: 'w', items })
  return dir
}

const KIND = { F: 'function', E: 'electrical', I: 'interface', M: 'mechanical', C: 'cost', MF: 'manufacturing' }
const item = (id, extra = {}) => ({ id, kind: KIND[id.replace(/\d+$/u, '')], source: 'user', text: `约束 ${id}`, ...(/^MF/u.test(id) ? { role: id === 'MF1' ? 'layers' : 'other', value: '2' } : {}), ...(/^M\d/u.test(id) ? (id === 'M1' ? { role: 'board', value: '40x30mm' } : { role: 'other' }) : {}), ...extra })
const pass = async (dir, gates) => { for (const gate of gates) await runLedger('gate', { project_dir: dir, gate, status: 'pass', evidence: `${gate}.json`, by: 'program' }) }
const staleOf = summary => summary.gates.filter(gate => gate.state === 'stale').map(gate => gate.gate)
const before = gate => GATES.slice(0, GATES.indexOf(gate))
const from = gate => GATES.slice(GATES.indexOf(gate))

// ---- 1. 过了闸门再改约束 ----

test('这一版有闸门过了，upsert 不能再改已有约束，也不能加会影响它们的约束', async (t) => {
  const dir = await project(t, [item('E1'), item('E2', { source: 'derived', text: '总电流', value: '1A' })])
  await pass(dir, GATES)
  const original = await readFile(join(dir, 'wish', 'contract.json'), 'utf8')
  const change = item('E2', { source: 'derived', text: '总电流', value: '5A' })
  await assert.rejects(agentLedger('upsert', { project_dir: dir, items: [change] }), { code: 'NEEDS_REVISE', message: /E2.*revise/u })
  for (const id of ['F9', 'E9', 'I9', 'M9', 'C9', 'MF9']) await assert.rejects(agentLedger('upsert', { project_dir: dir, items: [item(id)] }), { code: 'NEEDS_REVISE' }, id)
  assert.equal(await readFile(join(dir, 'wish', 'contract.json'), 'utf8'), original, '被拒绝的不落盘')
  // 带了用户同意的原话也一样：同意的是改要求，不是让旧结论接着算数。
  await assert.rejects(agentLedger('upsert', { project_dir: dir, items: [change], unlock_approved_by: '可以' }), { code: 'NEEDS_REVISE' })
  const { summary } = await agentLedger('revise', { project_dir: dir, reason: '总电流改成 5A', items: [change] })
  assert.deepEqual([summary.revision, summary.deliverable], [2, false])
})

test('还没过到受影响的闸门时，upsert 照样能补；一样的约束重交不算改', async (t) => {
  const dir = await project(t, [item('E1', { value: '5V' })])
  await agentLedger('upsert', { project_dir: dir, items: [item('E1', { value: '3.3V' }), item('E2')] })
  await pass(dir, before('drc'))
  await agentLedger('upsert', { project_dir: dir, items: [item('M1', { value: '40x30mm' })] })
  await assert.rejects(agentLedger('upsert', { project_dir: dir, items: [item('E3')] }), { code: 'NEEDS_REVISE' })
  const { summary } = await agentLedger('upsert', { project_dir: dir, items: [item('E1', { value: '3.3V' })] })
  assert.equal(summary.nextGate, 'drc')
})

test('画板时补走线电流：标明 scope 为 drc 就不用重做前面的，只收写着电流的 electrical', async (t) => {
  const dir = await project(t)
  await pass(dir, before('drc'))
  const trace = item('E8', { source: 'derived', text: 'VSYS 走线的设计电流', value: '100mA', scope: 'drc' })
  const { summary } = await agentLedger('upsert', { project_dir: dir, items: [trace] })
  assert.deepEqual([summary.nextGate, staleOf(summary)], ['drc', []])
  assert.equal((await readContract(dir)).items.E8.scope, 'drc')
  assert.match(await readFile(join(dir, 'wish', 'contract.md'), 'utf8'), /\| E8 \| electrical \| VSYS 走线的设计电流（只用于画板） \|/u)
  for (const bad of [item('F8', { value: '100mA', scope: 'drc' }), item('E9', { value: '5V', scope: 'drc' }), item('E9', { value: '1A', scope: 'erc' })]) {
    await assert.rejects(agentLedger('upsert', { project_dir: dir, items: [bad] }), { code: 'BAD_ITEM' })
  }
  // 板子画完了再改它：只重做画板以后的。
  await pass(dir, from('drc'))
  await assert.rejects(agentLedger('upsert', { project_dir: dir, items: [item('E9', { value: '1A', scope: 'drc' })] }), { code: 'NEEDS_REVISE' })
  const revised = await agentLedger('revise', { project_dir: dir, reason: '加粗', affects: ['drc'], items: [{ ...trace, value: '200mA' }] })
  assert.deepEqual(staleOf(revised.summary), from('drc'))
})

test('把管全局的约束改标成只用于画板，范围照原来的算', async (t) => {
  const dir = await project(t, [item('E1', { value: '1A' })])
  await pass(dir, GATES)
  await assert.rejects(agentLedger('revise', { project_dir: dir, reason: 'x', affects: ['drc'], items: [item('E1', { value: '3A', scope: 'drc' })] }), { code: 'NARROW_AFFECTS' })
  const { summary } = await agentLedger('revise', { project_dir: dir, reason: 'x', affects: GATES, items: [item('E1', { value: '3A', scope: 'drc' })] })
  assert.deepEqual(staleOf(summary), GATES)
})

// ---- 2. 假设只能由用户的回答确认 ----

test('假设不能用 upsert、revise 改成别的来源，也不能不带原话就删掉', async (t) => {
  const dir = await project(t, [item('M1', { source: 'assumed', value: '40x30mm' })])
  for (const source of ['user', 'derived']) {
    await assert.rejects(agentLedger('upsert', { project_dir: dir, items: [item('M1', { source, value: '40x30mm' })] }), { code: 'ASSUMED' })
    await assert.rejects(agentLedger('upsert', { project_dir: dir, items: [item('M1', { source })], unlock_approved_by: '可以' }), { code: 'ASSUMED' })
    await assert.rejects(agentLedger('revise', { project_dir: dir, reason: 'x', items: [item('M1', { source })] }), { code: 'ASSUMED' })
  }
  await assert.rejects(agentLedger('revise', { project_dir: dir, reason: 'x', remove: ['M1'], items: [item('M2')] }), { code: 'ASSUMED' })
  await assert.rejects(agentLedger('confirm', { project_dir: dir, items: [item('M1')], words: '可以' }), { code: 'BAD_ACTION' })
  // 假设本身还能改写，仍然是假设。
  const { summary } = await agentLedger('upsert', { project_dir: dir, items: [item('M1', { source: 'assumed', value: '50x30mm' })] })
  assert.deepEqual(summary.unconfirmedAssumptions, ['M1'])
  const removed = await agentLedger('revise', { project_dir: dir, reason: 'x', remove: ['M1'], unlock_approved_by: '这条不要了' })
  assert.deepEqual(removed.summary.unconfirmedAssumptions, [])
})

test('answer 要带用户的原话，记进契约和运行记录', async (t) => {
  const dir = await project(t, [item('M1', { source: 'assumed', value: '40x30mm' }), item('MF1', { source: 'assumed', value: '2' })])
  for (const approved of [undefined, '', '  ']) await assert.rejects(answerWish({ project_dir: dir, answers: [{ id: 'M1' }], approved_by: approved }), { code: 'NEEDS_APPROVAL' })
  assert.equal((await readContract(dir)).items.M1.source, 'assumed')
  const result = await answerWish({ project_dir: dir, answers: [{ id: 'M1', value: '50x30mm' }], approved_by: ' 宽一点，50 ' })
  assert.deepEqual([result.confirmed, result.remaining], [['M1'], ['MF1']])
  const { M1 } = (await readContract(dir)).items
  assert.deepEqual([M1.source, M1.locked, M1.value, M1.confirmedBy], ['user', true, '50x30mm', '宽一点，50'])
  assert.match(await readFile(join(dir, 'wish', 'contract.md'), 'utf8'), /## 用户确认过的假设[\s\S]*- M1：“宽一点，50”/u)
  const log = (await readFile(join(dir, 'wish', 'run-log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(log.at(-1).words, '宽一点，50')
})

test('中途补的假设照样能回答', async (t) => {
  const dir = await project(t)
  await pass(dir, before('drc'))
  await agentLedger('upsert', { project_dir: dir, items: [item('M1', { source: 'assumed', value: '40x30mm' })] })
  assert.equal((await runWish({ project_dir: dir, runners: {} })).state, 'needs_input')
  await answerWish({ project_dir: dir, answers: [{ id: 'M1' }], approved_by: '可以' })
  assert.equal((await runLedger('status', { project_dir: dir })).summary.nextGate, 'drc')
})

test('空的同意原话不算同意', async (t) => {
  const dir = await project(t)
  await runLedger('lock', { project_dir: dir, ids: ['E1'] })
  for (const words of ['', '  ', null, true]) {
    await assert.rejects(agentLedger('upsert', { project_dir: dir, items: [item('E1', { value: '9V' })], unlock_approved_by: words }), { code: 'LOCKED' })
    await assert.rejects(agentLedger('revise', { project_dir: dir, reason: 'x', remove: ['E1'], unlock_approved_by: words }), { code: 'LOCKED' })
  }
})

// ---- 3. 编号重复 ----

test('同一次交的编号重复，整份退回；同一个编号又删又改也不收', async (t) => {
  const twice = [item('E1', { text: '第一条' }), item('E1', { text: '第二条' })]
  const empty = await project(t, null)
  await assert.rejects(runLedger('init', { project_dir: empty, wish: 'w', items: twice }), { code: 'BAD_ITEM', message: /E1/u })
  const rejected = await runWish({ project_dir: empty, wish: 'w', items: twice })
  assert.deepEqual([rejected.state, rejected.rejected.code], ['needs_items', 'BAD_ITEM'])
  const dir = await project(t, [item('F1'), item('M1', { source: 'assumed' })])
  await assert.rejects(runLedger('upsert', { project_dir: dir, items: twice }), { code: 'BAD_ITEM' })
  await assert.rejects(runLedger('revise', { project_dir: dir, reason: 'x', items: twice }), { code: 'BAD_ITEM' })
  await assert.rejects(runLedger('revise', { project_dir: dir, reason: 'x', remove: ['F1'], items: [item('F1')] }), { code: 'BAD_ARGS' })
  await assert.rejects(answerWish({ project_dir: dir, answers: [{ id: 'M1' }, { id: 'M1', value: '50x30mm' }], approved_by: '可以' }), { code: 'BAD_ITEM' })
  assert.deepEqual(Object.keys((await readContract(dir)).items), ['F1', 'M1'])
})

// ---- 4. 同时写 ----

test('同一个进程里同时写，一条不丢，不留临时文件和锁', async (t) => {
  const dir = await project(t)
  await Promise.all(Array.from({ length: 30 }, (_, index) => runLedger('upsert', { project_dir: dir, items: [item(`E${index + 10}`)] })))
  assert.equal(Object.keys((await readContract(dir)).items).length, 31)
  assert.deepEqual((await readdir(join(dir, 'wish'))).sort(), ['contract.json', 'contract.md'])
})

test('几个进程同时写，一条不丢', async (t) => {
  const dir = await project(t)
  const code = `import { runLedger } from ${JSON.stringify(pathToFileURL(LEDGER).href)}
const [dir, base] = process.argv.slice(1)
for (let i = 0; i < 10; i++) await runLedger('upsert', { project_dir: dir, items: [{ id: 'E' + (Number(base) + i), kind: 'electrical', source: 'user', text: 'x' }] })`
  const run = base => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, dir, String(base)], { stdio: ['ignore', 'ignore', 'pipe'] })
    let error = ''
    child.stderr.on('data', (chunk) => { error += chunk })
    child.on('close', status => (status === 0 ? resolve() : reject(new Error(error))))
  })
  await Promise.all([100, 200, 300, 400].map(run))
  assert.equal(Object.keys((await readContract(dir)).items).length, 41)
})

test('同时建契约，只有一个成功', async (t) => {
  const dir = await project(t, null)
  const results = await Promise.allSettled(['甲', '乙', '丙'].map(wish => runLedger('init', { project_dir: dir, wish })))
  assert.deepEqual(results.map(result => result.reason?.code ?? 'ok').sort(), ['EXISTS', 'EXISTS', 'ok'])
})

test('退出的进程留下的锁自动清掉；还活着的占着就等，等不到报 BUSY', async (t) => {
  const dir = await project(t)
  const lock = join(dir, 'wish', 'contract.lock')
  const gone = spawn(process.execPath, ['-e', ''])
  await new Promise(resolve => gone.on('close', resolve))
  await writeFile(lock, JSON.stringify({ pid: gone.pid, host: PROCESS_TABLE, token: 'a' }))
  await runLedger('upsert', { project_dir: dir, items: [item('E2')] }, { waitMs: 3000 }) // 比“放得太久”短：靠的是看出进程已经不在
  // 别的机器上的进程看不出死活，写了一半的锁也认不出是谁的：按放了多久算。
  for (const content of [JSON.stringify({ pid: 1, host: '另一台机器', token: 'b' }), '']) {
    await writeFile(lock, content)
    await utimes(lock, new Date(Date.now() - 120000), new Date(Date.now() - 120000))
    await runLedger('upsert', { project_dir: dir, items: [item('E3', { value: content.slice(0, 5) })] })
  }
  await writeFile(lock, JSON.stringify({ pid: process.pid, host: PROCESS_TABLE, token: 'c' }))
  await assert.rejects(runLedger('upsert', { project_dir: dir, items: [item('E4')] }, { waitMs: 200 }), { code: 'BUSY' })
  assert.equal(JSON.parse(await readFile(lock, 'utf8')).token, 'c', '别人的锁不能动')
  assert.equal((await readContract(dir)).items.E4, undefined)
  // 只读的不用等锁。
  assert.equal((await runLedger('status', { project_dir: dir })).summary.items, 3)
})

test('没有契约的目录：照旧报 NO_CONTRACT，不建目录', async (t) => {
  const dir = await project(t, null)
  await assert.rejects(runLedger('upsert', { project_dir: dir, items: [item('E1')] }), { code: 'NO_CONTRACT' })
  assert.deepEqual(await readdir(dir), [])
})

test('闸门跑着的时候契约被改了，结果不登记', async (t) => {
  const dir = await project(t)
  const runners = {
    budget: async ({ projectDir }) => {
      await runLedger('revise', { project_dir: projectDir, reason: '另一个会话改了要求', items: [item('E2')] })
      return { status: 'pass', evidence: 'wish/budget.md' }
    },
  }
  await assert.rejects(runWish({ project_dir: dir, runners }), { code: 'CHANGED' })
  assert.equal((await readContract(dir)).gates.budget, undefined)
})

// ---- 5. 改版范围 ----

test('改版按约束类别定最小范围，affects 写窄了不收，照提示补全就能交', async (t) => {
  const start = async () => {
    const dir = await project(t, [item('F1'), item('E1', { value: '3.3V' }), item('I1'), item('M1'), item('C1'), item('MF1')])
    await pass(dir, GATES)
    return dir
  }
  const dirs = await Promise.all(Array.from({ length: 16 }, start))
  // 写成 affects 被拒绝，契约没动；照报错里给的列表再交就收。返回最后失效的闸门。
  const refused = async (affects, items, extra = {}) => {
    const dir = dirs.pop()
    const change = { project_dir: dir, reason: 'x', items, ...extra }
    const original = await readFile(join(dir, 'wish', 'contract.json'), 'utf8')
    const error = await agentLedger('revise', { ...change, affects }).then(() => assert.fail('应当拒绝'), caught => caught)
    assert.equal(error.code, 'NARROW_AFFECTS')
    assert.equal(await readFile(join(dir, 'wish', 'contract.json'), 'utf8'), original)
    const { summary } = await agentLedger('revise', { ...change, affects: JSON.parse(/\[.*?\]/u.exec(error.message)[0]) })
    return staleOf(summary)
  }
  const accepted = async (affects, items) => staleOf((await agentLedger('revise', { project_dir: dirs.pop(), reason: 'x', ...(affects ? { affects } : {}), items })).summary)
  const noCore = GATES.filter(gate => gate !== 'core')
  assert.deepEqual(await refused(['drc'], [item('E1', { value: '12V' })]), GATES)
  assert.deepEqual(await refused(['drc'], [item('F2')]), noCore, '加功能：换不换核心器件由 Agent 判断')
  assert.deepEqual(await refused(['drc'], [item('I1', { text: '改接口' })]), noCore)
  assert.deepEqual(await refused(['geometry'], [item('M1', { value: '60x30mm' })]), from('drc'))
  assert.deepEqual(await refused(['geometry'], [item('MF1', { value: '4' })]), from('drc'))
  assert.deepEqual(await refused([], [item('C1', { value: '20 元' })]), ['selection'])
  assert.deepEqual(await refused([], [item('C1', { text: '贴片方式', value: '经济型' })]), ['selection'], '贴片方式写成 manufacturing 才管摆放')
  assert.deepEqual(await refused(['drc'], [], { remove: ['E1'] }), GATES, '删约束同样算')
  assert.deepEqual(await refused(['drc'], [{ ...item('E1', { value: '12V' }), kind: 'mechanical', role: 'other' }]), GATES, '换类别按两头算')
  // 没动约束的改版（改走线、改画法）和原样重交的，照 Agent 写的来；往大写的照旧，不写就是全部。
  assert.deepEqual(await accepted(['drc'], [item('E1', { value: '3.3V' })]), from('drc'))
  assert.deepEqual(await accepted(['erc'], []), ['erc', 'netlist'])
  assert.deepEqual(await accepted(['review', 'drc'], [item('M1', { value: '60x30mm' })]), from('review'))
  assert.deepEqual(await accepted(undefined, [item('M1', { value: '60x30mm' })]), GATES)
  // 还没过的闸门，写不写都要跑，不为它退回。
  const early = await project(t)
  await pass(early, ['budget'])
  assert.equal((await agentLedger('revise', { project_dir: early, reason: 'x', affects: ['budget'], items: [item('E1', { value: '5V' })] })).summary.revision, 2)
})

test('用户同意保留的，范围可以写窄，原话记进版本记录', async (t) => {
  const dir = await project(t, [item('E1', { text: '供电（错字）', value: '3.3V' })])
  await pass(dir, GATES)
  const change = { project_dir: dir, reason: '改错字', affects: [], items: [item('E1', { text: '供电', value: '3.3V' })] }
  const { summary } = await agentLedger('revise', { ...change, keep_approved_by: '只是错字，不用重做' })
  assert.deepEqual([staleOf(summary), summary.deliverable], [[], true])
  assert.equal((await readContract(dir)).history.at(-1).keepApprovedBy, '只是错字，不用重做')
  assert.match(await readFile(join(dir, 'wish', 'contract.md'), 'utf8'), /用户同意保留其余闸门：“只是错字，不用重做”/u)
  await assert.rejects(agentLedger('revise', { ...change, items: [item('E1', { text: '改了', value: '3.3V' })], keep_approved_by: ' ' }), { code: 'NARROW_AFFECTS' })
})

test('两个公开案例的契约：历史上的改版范围都不会被拒绝（现在没有的闸门不算）', async (t) => {
  for (const name of ['case1-breathing-led', 'case2-esp32-temp-humidity']) {
    const source = JSON.parse(await readFile(new URL(`../examples/${name}/wish/contract.json`, import.meta.url), 'utf8'))
    const dir = await mkdtemp(join(tmpdir(), 'wishproof-guard-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    await mkdir(join(dir, 'wish'))
    await writeFile(join(dir, 'wish', 'contract.json'), JSON.stringify(source))
    assert.equal((await runLedger('status', { project_dir: dir })).summary.deliverable, true, name)
    for (const entry of source.history.slice(1)) {
      const items = Object.values(source.items).filter(old => old.changed === entry.revision).map(({ id, kind, role, source: from_, text, value }) => ({ id, kind, role, source: from_, text: `${text}。`, value }))
      await assert.doesNotReject(runLedger('revise', { project_dir: dir, reason: entry.reason, affects: entry.affects?.filter(gate => GATES.includes(gate)), items, unlock_approved_by: '可以' }), `${name} 第 ${entry.revision} 版`)
    }
  }
})

// ---- 审查时查出来的 ----

test('锁定的约束改回假设：不再锁着，用户确认后重新锁上；以前存成又锁又是假设的也能确认', async (t) => {
  const dir = await project(t, [item('M1', { value: '40x30mm' })])
  await runLedger('lock', { project_dir: dir, ids: ['M1'] })
  await agentLedger('revise', { project_dir: dir, reason: '板子大一点', items: [item('M1', { source: 'assumed', value: '50x35mm' })], unlock_approved_by: '板子大一点' })
  assert.equal((await readContract(dir)).items.M1.locked, false)
  const file = join(dir, 'wish', 'contract.json')
  const old = JSON.parse(await readFile(file, 'utf8'))
  old.items.M1.locked = true
  await writeFile(file, JSON.stringify(old))
  assert.deepEqual((await answerWish({ project_dir: dir, answers: [{ id: 'M1' }], approved_by: '行' })).remaining, [])
  const { M1 } = (await readContract(dir)).items
  assert.deepEqual([M1.source, M1.locked, M1.value], ['user', true, '50x35mm'])
})

test('先改成假设再用 answer 换取值，照旧值通过的闸门作废；取值没变的不作废', async (t) => {
  const make = async () => {
    const dir = await project(t, [item('E2', { source: 'derived', value: '300mA' })])
    await pass(dir, GATES)
    await agentLedger('revise', { project_dir: dir, reason: '问一下', affects: [], items: [item('E2', { source: 'assumed', value: '300mA' })] })
    return dir
  }
  const changed = await make()
  await answerWish({ project_dir: changed, answers: [{ id: 'E2', value: '2A' }], approved_by: '负载要 2A' })
  const { summary } = await runLedger('status', { project_dir: changed })
  assert.deepEqual([summary.deliverable, staleOf(summary)], [false, GATES])
  assert.match(await readFile(join(changed, 'wish', 'contract.md'), 'utf8'), /用户确认假设时改了取值，要重跑/u)
  const same = await make()
  await answerWish({ project_dir: same, answers: [{ id: 'E2' }], approved_by: '对' })
  assert.equal((await runLedger('status', { project_dir: same })).summary.deliverable, true)
})

test('豁免不是照约束得出的结论：先豁免了 drc，预算这一步照样能补约束', async (t) => {
  const dir = await project(t)
  await agentLedger('gate', { project_dir: dir, gate: 'drc', status: 'waived', evidence: '用户自己画', note: 'PCB 我自己画' })
  const { summary } = await agentLedger('upsert', { project_dir: dir, items: [item('E2', { value: '1A' }), item('E1', { value: '5V' })] })
  assert.equal(summary.gates.find(gate => gate.gate === 'drc').state, 'waived')
})

test('加功能时带过来的 core 不挡预算补电流；预算过了就要走 revise，也不再建议写 scope', async (t) => {
  const dir = await project(t)
  await pass(dir, GATES)
  await agentLedger('revise', { project_dir: dir, reason: '加电机', affects: GATES.filter(gate => gate !== 'core'), items: [item('F2')] })
  await agentLedger('upsert', { project_dir: dir, items: [item('E5', { text: '电机最大电流', value: '800mA' })] })
  await pass(dir, ['budget'])
  const error = await agentLedger('upsert', { project_dir: dir, items: [item('E6', { value: '1A' })] }).catch(caught => caught)
  assert.equal(error.code, 'NEEDS_REVISE')
  assert.doesNotMatch(error.message, /scope/u)
  await pass(dir, before('drc').slice(1))
  await assert.rejects(agentLedger('upsert', { project_dir: dir, items: [item('E6', { value: '1A' })] }), { code: 'NEEDS_REVISE', message: /"scope":"drc"/u })
})

test('只用于画板的约束：建契约时不收，画板没引用就退回', async (t) => {
  const dir = await project(t, null)
  await assert.rejects(runLedger('init', { project_dir: dir, wish: 'w', items: [item('E1', { value: '500mA', scope: 'drc' })] }), { code: 'BAD_ITEM' })
  const contract = { items: { E9: item('E9', { text: '电源输入改成 24V，负载 3A', scope: 'drc' }) } }
  assert.match(currentProblems({ currents: {} }, contract)[0], /E9.*没有哪个网络引用它/u)
  assert.deepEqual(currentProblems({ currents: { VIN: 3 }, currentFrom: { VIN: 'E9' } }, contract), [])
})

test('编号只收文字；原型上的名字不算约束', async (t) => {
  const dir = await project(t, [item('E1'), item('M1', { source: 'assumed' })])
  await assert.rejects(runLedger('upsert', { project_dir: dir, items: [item('E5'), { ...item('E5'), id: ['E5'] }] }), { code: 'BAD_ITEM' })
  await assert.rejects(runLedger('lock', { project_dir: dir, ids: ['__proto__'] }), { code: 'NO_ITEM' })
  assert.equal({}.locked, undefined)
  await assert.rejects(runLedger('revise', { project_dir: dir, reason: 'x', remove: ['constructor'] }), { code: 'NO_ITEM' })
  await assert.rejects(answerWish({ project_dir: dir, answers: [{ id: 'toString' }], approved_by: '可以' }), { code: 'NO_ITEM' })
})

test('闸门跑着的时候，同一版里补了约束、前面的闸门被重做，结果都不登记，记录里不写成通过', async (t) => {
  for (const [name, meddle] of [
    ['补约束', dir => runLedger('upsert', { project_dir: dir, items: [item('E2')] })],
    ['重做前面的', dir => runLedger('gate', { project_dir: dir, gate: 'budget', status: 'fail', evidence: 'x', by: 'program' })],
  ]) {
    const dir = await project(t)
    const gate = name === '补约束' ? 'budget' : 'core'
    if (gate === 'core') await pass(dir, ['budget'])
    const runners = { [gate]: async ({ projectDir }) => { await meddle(projectDir); return { status: 'pass', evidence: 'x.md' } } }
    await assert.rejects(runWish({ project_dir: dir, runners }), { code: 'CHANGED' }, name)
    assert.equal((await readContract(dir)).gates[gate], undefined, name)
    const log = (await readFile(join(dir, 'wish', 'run-log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.stage === gate)
    assert.deepEqual(log.map(({ status, refused }) => ({ status, refused })), [{ status: undefined, refused: 'CHANGED' }], name)
  }
})

test('锁被别人清掉以后不能再写回；别人的锁不动', async (t) => {
  const dir = await project(t)
  const path = join(dir, 'x.lock')
  await assert.rejects(withLock(path, async (held) => {
    await held()
    await writeFile(path, JSON.stringify({ pid: 1, host: 'x', token: '别人的' }))
    await held()
  }, { busy: () => new Error('BUSY') }), /BUSY/u)
  assert.equal(JSON.parse(await readFile(path, 'utf8')).token, '别人的')
})

test('清锁清到一半退出过：一群一起来，照样一条不丢，不冒出别的错', async (t) => {
  const dir = await project(t)
  const lock = join(dir, 'wish', 'contract.lock')
  const past = new Date(Date.now() - 60000)
  for (let round = 0; round < 5; round++) {
    for (const [path, content] of [[lock, JSON.stringify({ pid: 1, host: '另一台', token: `${round}` })], [`${lock}.clear`, '']]) { await writeFile(path, content); await utimes(path, past, past) }
    await Promise.all(Array.from({ length: 20 }, (_, index) => runLedger('upsert', { project_dir: dir, items: [item(`E${100 + round * 20 + index}`)] })))
  }
  assert.equal(Object.keys((await readContract(dir)).items).length, 101)
  assert.deepEqual((await readdir(join(dir, 'wish'))).sort(), ['contract.json', 'contract.md'])
})

test('中断的写留下的临时文件，下次写时清掉；正在写的不动', async (t) => {
  const dir = await project(t)
  const wish = join(dir, 'wish')
  const past = new Date(Date.now() - 60000)
  for (const name of ['contract.json.0123abcd.tmp', 'contract.md.0123abcd.tmp', 'contract.lock.0123abcd.tmp', 'contract.lock.clear.0123abcd.tmp', 'contract.lock.clear', 'mine.tmp']) { await writeFile(join(wish, name), 'x'); await utimes(join(wish, name), past, past) }
  await writeFile(join(wish, 'contract.json.89abcdef.tmp'), 'x')
  await runLedger('upsert', { project_dir: dir, items: [item('E2')] })
  assert.deepEqual((await readdir(wish)).sort(), ['contract.json', 'contract.json.89abcdef.tmp', 'contract.md', 'mine.tmp'])
})

test('contract.md 换不上：契约算写成了，返回里说明', async (t) => {
  const dir = await project(t)
  await rm(join(dir, 'wish', 'contract.md'))
  await mkdir(join(dir, 'wish', 'contract.md')) // 占着这个名字，改名和直接写都会失败
  const result = await runLedger('revise', { project_dir: dir, reason: 'x', items: [item('E2')] })
  assert.equal(result.summary.revision, 2)
  assert.match(result.note, /contract\.md/u)
  assert.equal((await readContract(dir)).revision, 2)
})

test('闸门跑着的时候只改了版本、用户的原理图要重新读，结果也不登记', async (t) => {
  for (const [gate, meddle] of [
    ['budget', dir => runLedger('revise', { project_dir: dir, reason: '只开新版本' })],
    ['erc', dir => runLedger('suspend', { project_dir: dir })],
  ]) {
    const dir = await project(t)
    if (gate === 'erc') await runLedger('provide', { project_dir: dir, basis: '这一份', evidence: 'x' })
    const against = await readContract(dir)
    await meddle(dir)
    await assert.rejects(runLedger('gate', { project_dir: dir, gate, status: 'pass', evidence: 'x', by: 'program', against }), { code: 'CHANGED' }, gate)
  }
})

test('决定跑哪个闸门以后、开跑之前契约被改了，也不登记', async (t) => {
  const dir = await project(t)
  await pass(dir, before('drc'))
  const runners = { get drc() { return async () => ({ status: 'pass', evidence: 'x' }) } }
  // 取执行器这一刻正好在“定下闸门”和“开跑”之间：另一个进程在这时改版。
  const code = `import { runLedger } from ${JSON.stringify(pathToFileURL(LEDGER).href)}
await runLedger('revise', { project_dir: process.argv[1], reason: 'x' })`
  const meddled = { get drc() { spawnSync(process.execPath, ['--input-type=module', '-e', code, dir]); return runners.drc } }
  await assert.rejects(runWish({ project_dir: dir, runners: meddled }), { code: 'CHANGED' })
  assert.equal((await readContract(dir)).gates.drc, undefined)
})

test('写回契约之前锁没了：报 BUSY，契约不动', async (t) => {
  const dir = await project(t)
  const lock = join(dir, 'wish', 'contract.lock')
  const original = await readFile(join(dir, 'wish', 'contract.json'), 'utf8')
  // 读 items 的那一刻已经占着锁：在这时把锁换成别人的。
  const args = { project_dir: dir, get items() { writeFileSync(lock, JSON.stringify({ pid: 1, host: 'x', token: '别人的' })); return [item('E2')] } }
  await assert.rejects(runLedger('upsert', args), { code: 'BUSY' })
  assert.equal(await readFile(join(dir, 'wish', 'contract.json'), 'utf8'), original)
})

test('只过了预算，改一条管画板的旧约束也要走 revise；预算是豁免的，带过来的 core 照样拦', async (t) => {
  const dir = await project(t, [item('E1'), item('M1', { value: '40x30mm' })])
  await pass(dir, ['budget'])
  await assert.rejects(agentLedger('upsert', { project_dir: dir, items: [item('M1', { value: '50x30mm' })] }), { code: 'NEEDS_REVISE' })
  const waived = await project(t)
  await agentLedger('gate', { project_dir: waived, gate: 'budget', status: 'waived', evidence: 'x', note: '不用算' })
  await pass(waived, ['core', 'selection'])
  await agentLedger('revise', { project_dir: waived, reason: 'x', affects: ['selection'] })
  await assert.rejects(agentLedger('upsert', { project_dir: waived, items: [item('E2', { value: '24V' })] }), { code: 'NEEDS_REVISE' })
})

test('改版时原样重交的约束不算改：确认的原话和改于哪一版都留着', async (t) => {
  const dir = await project(t, [item('M1', { source: 'assumed', value: '40x30mm' })])
  await answerWish({ project_dir: dir, answers: [{ id: 'M1' }], approved_by: '就这样' })
  await agentLedger('revise', { project_dir: dir, reason: 'x', items: [item('M1', { value: '40x30mm' }), item('E1')], unlock_approved_by: '加供电' })
  const { M1 } = (await readContract(dir)).items
  assert.deepEqual([M1.confirmedBy, M1.changed, M1.locked], ['就这样', 1, true])
})

test('两个公开案例：交回的约束和回答照 README 的顺序能走到预算，补的走线电流画板时收得下', async (t) => {
  const steps = { 'case1-breathing-led': ['answer answers'], 'case2-esp32-temp-humidity': ['answer usb-answers', 'upsert usb-data', 'answer answers', 'upsert e2-1a', 'upsert esd'] }
  for (const [name, list] of Object.entries(steps)) {
    const read = async file => JSON.parse(await readFile(new URL(`../examples/${name}/inputs/${file}.json`, import.meta.url), 'utf8'))
    const readme = await readFile(new URL(`../examples/${name}/README.md`, import.meta.url), 'utf8')
    const written = [...readme.matchAll(/^node src\/cli\.js (?:contract )?(answer|upsert) .*\/([\w-]+)\.json/gmu)].map(match => `${match[1]} ${match[2]}`)
    assert.deepEqual(written.filter(step => step !== 'upsert vsys-current'), list, `${name} 的 README`)
    const dir = await project(t, null)
    await runWish({ project_dir: dir, ...(await read('items')) })
    for (const step of list) {
      const [action, file] = step.split(' ')
      const args = { project_dir: dir, ...(await read(file)) }
      await (action === 'answer' ? answerWish(args) : agentLedger('upsert', args))
    }
    const { summary } = await runLedger('status', { project_dir: dir })
    assert.deepEqual([summary.unconfirmedAssumptions, summary.nextGate], [[], 'budget'], name)
    const final = JSON.parse(await readFile(new URL(`../examples/${name}/wish/contract.json`, import.meta.url), 'utf8')).items
    const { items } = await readContract(dir)
    for (const id of Object.keys(items)) if (final[id].changed === 1) assert.deepEqual([items[id].source, items[id].text, items[id].value], [final[id].source, final[id].text, final[id].value], `${name} ${id}`)
    if (name.startsWith('case1')) {
      await pass(dir, before('drc'))
      await agentLedger('upsert', { project_dir: dir, ...(await read('vsys-current')) })
    }
  }
})
