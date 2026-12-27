import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { GATES, readContract, runLedger } from '../src/ledger.js'
import { INTAKE_SCHEMA, answerWish, boundNeeds, checkWish, runWish } from '../src/run.js'

async function project(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-run-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const ITEMS = [
  { id: 'F1', kind: 'function', source: 'user', text: '555 驱动 LED 呼吸', value: '' },
  { id: 'E1', kind: 'electrical', source: 'user', text: '单节锂电池供电', value: '3.0~4.2V' },
  { id: 'M1', kind: 'mechanical', role: 'board', source: 'assumed', text: '板子尺寸', value: '40x30mm' },
  { id: 'MF1', kind: 'manufacturing', role: 'layers', source: 'assumed', text: '层数', value: '2' },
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

  // 退回清单太长：按规则合并，并说明完整的在文件里。
  const many = Array.from({ length: 400 }, (_, index) => `tracks[${index}] 第 1 段（GND）到焊盘 U1.${index} 间距 3 mil，小于 6`)
  const long = await boundNeeds(dir, 'drc', { ...needs, stage: 'routing', rejected: many })
  assert.match(long.rejected[0], /共 400 条.*1 类.*wish\/needs-drc\.json/u)
  assert.deepEqual(long.rejected.slice(1), [`【共 400 条，列 3 条】${many[0]}`, many[199], many[399]], '例子从头、中、尾取')
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'wish', 'needs-drc.json'), 'utf8')).rejected, many)

  const small = await boundNeeds(dir, 'bom', { instructions: '列出物料', hint: 'h' })
  assert.deepEqual(small, { instructions: '列出物料', hint: 'h' })
})

const size = value => JSON.stringify(value).length

test('退回清单按规则合并：条数最多的一类排在最后也露得出来，小类列全，没超上限的原样返回', async (t) => {
  const dir = await project(t)
  // 照电池温湿度计那次 erc 退回的 563 条：最多的一类排在最后，以前一条都露不出来。
  const at = Array.from({ length: 43 }, (_, i) => `R${i} 的坐标 (${i}, 1029) 不在 5 的格点上`)
  const pins = Array.from({ length: 163 }, (_, i) => `R${i}.1 落在 (${i}, 1009)，不在 5 的格点上：挪动 R${i}，让引脚落在格点上`)
  const frames = ['甲 的框 [30,719,575,1139] 不在 5 的格点上', '乙 的框 [30,494,575,709] 不在 5 的格点上', '丙 的框 [1,2,3,4] 不在 5 的格点上', '丁 的框 [1,2,3,5] 不在 5 的格点上']
  const wires = Array.from({ length: 350 }, (_, i) => `wires[${i}] 的第 1 点 (145, ${i}) 不在 5 的格点上`)
  const rejected = [...at, ...pins, ...frames, ...wires]
  const { rejected: shown } = await boundNeeds(dir, 'erc', { stage: 'drawing', rejected })
  assert.ok(size(shown) <= 6000, `${size(shown)} 字符`)
  assert.match(shown[0], /共 560 条.*4 类/u)
  const heads = shown.filter(line => line.startsWith('【'))
  assert.deepEqual(heads.map(line => /^【(.+?)】/u.exec(line)[1]), ['共 350 条，列 3 条', '共 163 条，列 3 条', '共 43 条', '共 4 条'], '条数多的在前；放得下的小类全部列出')
  assert.ok(heads[0].endsWith(wires[0]))
  for (const line of [...at.slice(1), ...frames.slice(1)]) assert.ok(shown.includes(line), line)
  // 除了表头和类开头的条数，每一条都是原文。
  for (const line of shown.slice(1)) assert.ok(rejected.includes(line.replace(/^【.+?】/u, '')), line)

  const short = [...at, ...frames]
  assert.deepEqual((await boundNeeds(dir, 'erc', { stage: 'drawing', rejected: short })).rejected, short)
})

test('退回清单按规则合并：类别太多、单条太长时仍有上限，没列出来的说清楚', async (t) => {
  const dir = await project(t)
  const han = i => String.fromCodePoint(0x4e00 + i * 7, 0x5e00 + i * 3, 0x6e00 + i * 5)
  const kinds = Array.from({ length: 300 }, (_, i) => `${han(i)}的检查没有通过，请照说明改正后重交`)
  const { rejected: shown } = await boundNeeds(dir, 'erc', { stage: 'drawing', rejected: [...kinds, kinds[299]] })
  assert.ok(size(shown) <= 6000, `${size(shown)} 字符`)
  assert.ok(shown[1].endsWith(kinds[299]), '条数多的先列')
  const listed = shown.filter(line => line.startsWith('【')).length
  const rest = /还有 (\d+) 类共 (\d+) 条/u.exec(shown.at(-1))
  assert.equal(listed + Number(rest[1]), 300)
  assert.equal(Number(rest[2]), 300 - listed)

  // 几条都太长时平分名额，不让前一条把后面的类挤掉。
  const huge = ['连到的引脚对不上', '没有接线的引脚写漏了', '多出来的引脚要去掉'].map(what => `${what}：${'"U1.1"、'.repeat(500)}`)
  const { rejected: cut } = await boundNeeds(dir, 'erc', { stage: 'drawing', rejected: [...huge, 'C1 的位号文字压到了 C1'] })
  assert.ok(size(cut) <= 6000, `${size(cut)} 字符`)
  assert.equal(cut.length, 5)
  for (const line of cut.slice(1, 4)) assert.match(line, /^【共 1 条】.*太长，没有列完/u)
  assert.equal(cut[4], '【共 1 条】C1 的位号文字压到了 C1')
})

test('退回清单按规则合并：名额先保证每类一条，剩下的先列全小类', async (t) => {
  const dir = await project(t)
  const han = i => String.fromCodePoint(0x4e00 + i * 7, 0x5e00 + i * 3, 0x6e00 + i * 5)
  const many = Array.from({ length: 400 }, (_, i) => `R${i} 的${han(i % 40)}没有通过检查：${'请照说明改正，'.repeat(9)}改完重交`)
  const { rejected: each } = await boundNeeds(dir, 'erc', { stage: 'drawing', rejected: many })
  assert.ok(size(each) <= 6000, `${size(each)} 字符`)
  assert.equal(each.filter(line => line.startsWith('【共 10 条')).length, 40, '几十类、每类好几条时，一类都不能少')

  const kinds = [[80, '的位号压到了别的器件'], [60, '的取值离器件太远了些'], [40, '的引线没有顺着引脚走']]
  const { rejected: small } = await boundNeeds(dir, 'erc', { stage: 'drawing', rejected: kinds.flatMap(([count, what]) => Array.from({ length: count }, (_, i) => `R${i} ${what}：${'挪开一些。'.repeat(4)}`)) })
  assert.deepEqual(small.filter(line => line.startsWith('【')).map(line => /^【(.+?)】/u.exec(line)[1]), ['共 80 条，列 3 条', '共 60 条', '共 40 条'])
})

test('预检的退回清单也按规则合并，功能块名不同的算一类', async (t) => {
  const dir = await project(t)
  const names = ['USB 取电和保护', '锂电池充电']
  const rejected = Array.from({ length: 300 }, (_, i) => `${names[i % 2]} 里的 R${i} 离芯片太远，应该挪近一些`)
  const budget = Object.assign(async () => ({ needs: { rejected } }), { check: true })
  await intake(dir)
  await answerWish({ project_dir: dir, answers: [{ id: 'M1' }, { id: 'MF1' }], approved_by: '可以' })
  await writeFile(join(dir, 'wish', 'budget.json'), JSON.stringify({ blocks: names.map(name => ({ name })) }))
  const result = await checkWish({ project_dir: dir, data: { budget: {} }, runners: { budget } })
  assert.equal(result.count, 300)
  assert.match(result.rejected[0], /共 300 条.*1 类.*wish\/check-budget\.json/u)
  assert.equal(result.rejected.length, 4)
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'wish', 'check-budget.json'), 'utf8')).rejected, rejected)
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

test('run：闸门都过了还交数据，要报出来，不能悄悄丢掉', async (t) => {
  const dir = await project(t)
  const items = [{ id: 'F1', kind: 'function', source: 'user', text: '测温' }, { id: 'MF1', kind: 'manufacturing', role: 'layers', source: 'user', text: '层数', value: '2' }]
  const runners = Object.fromEntries(GATES.map(gate => [gate, async () => ({ status: 'pass', evidence: `wish/${gate}.json` })]))
  assert.equal((await runWish({ project_dir: dir, wish: '做一块板', items, runners })).state, 'done')
  await assert.rejects(runWish({ project_dir: dir, data: { drc: { tracks: [] } }, runners }), { code: 'BAD_ARGS', message: /闸门都过了，不收 drc 的数据。要改，先用 contract gate/u })
  assert.equal((await runWish({ project_dir: dir, runners })).state, 'done')
})

test('run：用户豁免的闸门因为前面重做而作废时，停下来说清楚，不接着去做', async (t) => {
  const dir = await project(t)
  const own = ['drc', 'geometry', 'dfm', 'bom', 'export']
  const waive = async () => { for (const gate of own) await runLedger('gate', { project_dir: dir, gate, status: 'waived', evidence: '用户自己画', note: 'PCB 我自己画' }) }
  const called = []
  let erc = 'fail'
  const runners = Object.fromEntries(GATES.map(gate => [gate, async () => { called.push(gate); return { status: gate === 'erc' ? erc : 'pass', evidence: `wish/${gate}.json`, note: '' } }]))
  await runWish({ project_dir: dir, wish: '做一块板', items: [{ id: 'F1', kind: 'function', source: 'user', text: '测温' }, { id: 'MF1', kind: 'manufacturing', role: 'layers', source: 'user', text: '层数', value: '2' }], runners })
  await waive()
  erc = 'pass'
  const stopped = await runWish({ project_dir: dir, runners })
  assert.equal(stopped.state, 'blocked')
  assert.deepEqual([stopped.gate, stopped.waived], ['drc', own])
  assert.match(stopped.reason, /用户豁免过的（drc 当时的原话：“PCB 我自己画”）。erc 后来重做过/u)
  assert.ok(!own.some(gate => called.includes(gate)), 'PCB 的闸门一个都没跑')
  assert.match(stopped.passed.find(item => item.gate === 'erc').invalidated_note, /其中 drc、geometry、dfm、bom、export 是用户豁免的/u)
  // 重新登记就能到底。
  await waive()
  assert.equal((await runWish({ project_dir: dir, runners })).state, 'done')
  assert.ok(!own.some(gate => called.includes(gate)))

  // 改版以后也一样；用户不再豁免的，登记为 fail 就接着做。
  await runLedger('revise', { project_dir: dir, reason: '加一个灯', items: [{ id: 'F2', kind: 'function', source: 'user', text: '指示灯' }] })
  const revised = await runWish({ project_dir: dir, runners })
  assert.deepEqual([revised.state, revised.gate], ['blocked', 'drc'])
  assert.match(revised.reason, /后来改过版/u)
  for (const gate of own) await runLedger('gate', { project_dir: dir, gate, status: 'fail', evidence: '用户改主意，由程序画' })
  assert.equal((await runWish({ project_dir: dir, runners })).state, 'done')
  assert.ok(own.every(gate => called.includes(gate)))
})
