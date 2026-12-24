import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkPlan, comparePlans, cutPlanned, planModules, planRequest } from '../src/module-plan.js'

const part = (ref, value, pins, footprint = 'Capacitor_SMD:C_0402_1005Metric') => ({ ref, value, footprint, side: 'top', pins: pins.map(([number, net, name = '~', type]) => ({ number, name, net, ...(type ? { type } : {}) })) })
const chip = (ref, bus) => part(ref, 'X100', [['1', '+3V3', 'VDD', 'power_in'], ['2', 'GND', 'VSS', 'power_in'], ['3', bus, 'SDA', 'bidirectional']], 'L:QFN')
const cap = ref => part(ref, '100nF', [['1', '+3V3'], ['2', 'GND']])
/** 编造的板子：两颗芯片共用一条电源，各有一个去耦电容，网表里分不出是谁的。 */
const board = () => ({
  format: 2, verified: true, ok: true, source: { name: 'demo', type: 'local', path: 'D:/x' },
  parts: [chip('U1', 'SDA'), chip('U2', 'SDA'), cap('C1'), cap('C2'), part('R1', '10k', [['1', '+3V3'], ['2', 'SDA']], 'Resistor_SMD:R_0402_1005Metric'), part('J1', 'USB', [['1', '+3V3'], ['2', 'GND'], ['3', 'SDA']], 'L:J')],
  areas: [{ texts: ['Sensor', 'Address: 0x70'], refs: ['C1', 'U1'] }, { texts: ['MCU'], refs: ['C2', 'U2'] }, { texts: ['Connector'], refs: ['J1', 'R1'] }],
})
const module = (id, core, refs, by) => ({ id, category: '传感器', function: 'x', why: 'x', core, parts: refs.map(ref => ({ ref, why: `${by} 看到 ${ref} 画在 ${core} 旁` })) })
const plan = (by, sensor, mcu, left = ['R1', 'J1']) => ({ modules: [module(`sensor-${by}`, 'U1', sensor, by), module(`mcu-${by}`, 'U2', mcu, by)], left: left.map(ref => ({ ref, why: `${by} 说 ${ref} 是共用的` })) })
const a = () => plan('a', ['U1', 'C1'], ['U2', 'C2'])
const b = () => plan('b', ['U1', 'C1'], ['U2', 'C2'])
const change = (make, edit) => { const value = make(); edit(value); return value }

test('两份一致：模块叫法不同不算分歧，定稿直接通过', () => {
  assert.deepEqual(comparePlans(a(), b()), [])
  assert.deepEqual(checkPlan(board(), a(), [a(), b()]), { ok: true, problems: [], disagreements: [], against_drawing: [] })
})

test('两份把去耦电容分反了：每个都要写明怎么查清的，才算定稿', () => {
  const swapped = plan('b', ['U1', 'C2'], ['U2', 'C1'])
  const open = checkPlan(board(), a(), [a(), swapped])
  assert.deepEqual([open.ok, open.disagreements.map(item => item.ref)], [false, ['C1', 'C2']])
  assert.match(open.disagreements[0].about, /一份说归 sensor-a（a 看到 C1.*另一份说归 mcu-b（b 看到 C1/u)
  assert.match(open.problems.join(), /C1、C2 说法不一，要看图、看手册查清/u)
  const half = change(a, (value) => { value.settled = [{ refs: ['C1'], why: '图上画在 U1 的 VDD 旁' }] })
  assert.match(checkPlan(board(), half, [a(), swapped]).problems.join(), /^C2 说法不一/u)
  const settled = change(a, (value) => { value.settled = [{ refs: ['C1', 'C2'], why: '图上画在 U1 的 VDD 旁' }] })
  const done = checkPlan(board(), settled, [a(), swapped])
  assert.deepEqual([done.ok, done.disagreements[0].settled], [true, '图上画在 U1 的 VDD 旁'])
})

test('去耦电容整组分反：报的是电容，不是芯片', () => {
  const many = { ...board(), areas: [], parts: [...board().parts, cap('C3'), cap('C4')] }
  const x = plan('a', ['U1', 'C1', 'C2'], ['U2', 'C3', 'C4'])
  assert.deepEqual(checkPlan(many, x, [x, plan('b', ['U1', 'C3', 'C4'], ['U2', 'C1', 'C2'])]).disagreements.map(item => item.ref), ['C1', 'C2', 'C3', 'C4'])
  // 没写核心芯片时，按共有的器件多少配。
  const bare = by => change(() => plan(by, ['U1', 'C1', 'C2'], ['U2', 'C3', 'C4']), (value) => { value.modules.forEach((item) => { delete item.core }) })
  const other = change(() => bare('b'), (value) => { value.modules.reverse(); value.modules[1].parts.push(value.modules[0].parts.pop()) })
  assert.deepEqual(checkPlan(many, bare('a'), [bare('a'), other]).disagreements.map(item => item.ref), ['C4'])
})

test('定稿怎么定的写进分歧；两份都没提过的分法看得出来', () => {
  const about = (final, x, y) => checkPlan(board(), final, [x, y]).disagreements[0].about
  assert.match(about(a(), a(), plan('b', ['U1', 'C1', 'R1'], ['U2', 'C2'], ['J1'])), /；定稿不收（a 说 R1 是共用的）$/u)
  assert.match(about(plan('c', ['U1', 'C1'], ['U2', 'C2', 'R1'], ['J1']), a(), plan('b', ['U1', 'C1', 'R1'], ['U2', 'C2'], ['J1'])), /；定稿归 mcu-c（.*，两份都没有这样分$/u)
  assert.match(about(plan('c', ['U1', 'C1', 'R1'], ['U2', 'C2'], ['J1']), a(), b()), /^两份都说不收（.*，定稿归 sensor-c/u)
})

test('切的时候一定会退回的，核对定稿时就说', () => {
  const says = (netlist, pattern, final = a()) => assert.match(checkPlan(netlist, final, [a(), b()]).problems.join(), pattern)
  says(change(board, (value) => { value.parts[2].side = undefined }), /C1 只画在原理图里，PCB 上没有.*不能收进 sensor-a/u)
  says(change(board, (value) => { value.parts.push(cap('C1')) }), /原图里有 2 个 C1/u)
  says(board(), /sensor-a 的 core C1 不是芯片或模组，不写 core/u, change(a, (value) => { value.modules[0].core = 'C1' }))
})

test('收不收、有没有这个模块、定稿和两份都不同，都算分歧', () => {
  const refs = (x, y, final = x) => checkPlan(board(), final, [x, y]).disagreements.map(item => item.ref)
  assert.deepEqual(refs(a(), plan('b', ['U1', 'C1', 'R1'], ['U2', 'C2'], ['J1'])), ['R1'])
  const fewer = change(b, (value) => { value.modules.pop(); value.left.push({ ref: 'U2', why: 'x' }, { ref: 'C2', why: 'x' }) })
  assert.deepEqual(refs(a(), fewer), ['U2', 'C2'])
  const merged = change(b, (value) => { value.modules[0].parts.push(...value.modules.pop().parts) })
  assert.deepEqual(refs(a(), merged).length, 2, '两个模块并成一个')
  assert.deepEqual(refs(a(), b(), plan('c', ['U1', 'C1'], ['U2', 'C2', 'R1'], ['J1'])), ['R1'])
})

test('每份都要每个器件恰好出现一次，还要真是两份', () => {
  for (const [edit, pattern] of [
    [value => { value.left.pop() }, /没有分到的器件：J1/u],
    [value => { value.left.push({ ref: 'C1', why: 'x' }) }, /C1 既在 sensor-a 又在 left/u],
    [value => { value.left.push({ ref: 'Z9', why: 'x' }) }, /原图里没有的器件：Z9/u],
    [value => { value.modules[0].core = 'U2' }, /core U2 不在它的 parts 里/u],
    [value => { value.modules[1].id = 'sensor-a' }, /有两个模块都叫 sensor-a/u],
    [value => { delete value.left[0].why }, /left\[0\]\.why 没有写/u],
    [value => { value.modules[0].category = '别的' }, /category 只能是/u],
  ]) {
    assert.match(checkPlan(board(), change(a, edit), [a(), b()]).problems.join(), pattern)
    assert.match(checkPlan(board(), a(), [change(a, edit), b()]).problems.join(), /^第 1 份：/u)
  }
  assert.match(checkPlan(board(), a(), [a()]).problems.join(), /要两份独立的分配，现在有 1 份/u)
  assert.match(checkPlan(board(), a(), [a(), b(), b()]).problems.join(), /现在有 3 份/u)
  assert.match(checkPlan(board(), a(), [a(), a()]).problems.join(), /连理由都一样，不是各自做的/u)
  assert.match(checkPlan(board(), a(), [a(), change(a, (value) => { value.left.reverse(); value.modules[0].id = 'x' })]).problems.join(), /连理由都一样/u, '换个顺序、换个名字还是同一份')
})

test('和原图的框不同：不拦，列出来连同理由给用户看', () => {
  const x = plan('a', ['U1', 'C2'], ['U2', 'C1'])
  const { ok, against_drawing: against } = checkPlan(board(), x, [x, plan('b', ['U1', 'C2'], ['U2', 'C1'])])
  assert.equal(ok, true)
  assert.deepEqual(against, ['C2 画在“MCU”那一块，归的是 sensor-a：a 看到 C2 画在 U1 旁', 'C1 画在“Sensor”那一块，归的是 mcu-a：a 看到 C1 画在 U2 旁'])
  const drawn = change(board, (value) => { value.areas = [{ texts: ['All'], refs: ['U1', 'U2', 'C1', 'C2', 'R1'] }, { sheet: 'io', texts: [], refs: ['J1'] }] })
  assert.deepEqual(checkPlan(drawn, a(), [a(), b()]).against_drawing, ['R1 画在“All”那一块，没有收进 sensor-a、mcu-a：a 说 R1 是共用的'], '一个框里画着两个模块')
  // 芯片分成两个符号，画在两个框里；框里没写字。
  const split = change(board, (value) => { value.areas = [{ texts: [], refs: ['U1', 'J1'] }, { texts: ['Sensor'], refs: ['C1', 'U1'] }, { texts: ['MCU'], refs: ['C2', 'U2'] }] })
  assert.deepEqual(checkPlan(split, a(), [a(), b()]).against_drawing, [])
  assert.match(checkPlan(change(() => split, (value) => { value.areas[1].texts = []; value.areas[1].refs.push('R1') }), a(), [a(), b()]).against_drawing.join(), /^R1 画在没写标题的框（C1、U1、R1 等）那一块/u)
  assert.deepEqual(checkPlan({ ...board(), areas: [] }, x, [x, b()]).against_drawing, [], '原图没有框时不比')
})

async function folder(t) {
  const from = await mkdtemp(join(tmpdir(), 'wishproof-plan-'))
  t.after(() => rm(from, { recursive: true, force: true }))
  await mkdir(join(from, 'plan'))
  await writeFile(join(from, 'netlist.json'), JSON.stringify(board()))
  await writeFile(join(from, 'import.json'), JSON.stringify({ source: { licenses: [] } }))
  const put = async (name, data) => { const file = join(from, 'plan', name); await writeFile(file, JSON.stringify(data)); return file }
  return { from, put }
}

test('从分配到草稿：先给材料，核对两份，按定稿切；没收的器件带着理由写进草稿', async (t) => {
  const { from, put } = await folder(t)
  const brief = await planModules({ from })
  assert.deepEqual([brief.state, brief.parts.length, brief.areas.length, brief.datasheets], ['needs_plan', 6, 3, []])
  assert.deepEqual(await planModules({ from, plan: await put('a.json', a()) }), { state: 'draft_ok', problems: [] })
  const missing = await planModules({ from, plan: await put('short.json', change(a, (value) => { value.left.pop() })) })
  assert.deepEqual([missing.state, missing.problems], ['rejected', ['这份分配：没有分到的器件：J1']])
  await assert.rejects(planModules({ from, plan: await put('bad.json', { ...a(), drafts: 'a.json' }) }), /drafts 要写成两个文件的路径/u)
  await mkdir(join(from, 'datasheets'))
  await writeFile(join(from, 'datasheets', 'x.pdf'), '')
  assert.deepEqual((await planModules({ from })).datasheets, [join(from, 'datasheets', 'x.pdf')])
  await put('b.json', plan('b', ['U1', 'C2'], ['U2', 'C1']))
  const final = change(a, (value) => { value.drafts = ['a.json', 'b.json']; value.modules[0].nets = [{ source: '+3V3', name: 'VDD' }, { source: 'SDA', required: true }] })
  const file = await put('final.json', final)
  assert.equal((await planModules({ from, plan: file })).state, 'rejected')
  const out = join(from, 'out')
  await assert.rejects(cutPlanned({ from, plan: file, id: 'sensor-a', out }), /分配表还没定下来：C1、C2 说法不一/u)
  await put('final.json', { ...final, settled: [{ refs: ['C1', 'C2'], why: '看图' }] })
  assert.equal((await planModules({ from, plan: file })).state, 'settled')
  const { dir } = await cutPlanned({ from, plan: file, id: 'sensor-a', out })
  const data = JSON.parse(await readFile(join(dir, 'module.json'), 'utf8'))
  assert.deepEqual(data.parts.map(item => item.ref), ['U1', 'C1'])
  assert.deepEqual(data.excluded, [{ ref: 'C2', why: '归 mcu-a：a 看到 C2 画在 U2 旁' }, { ref: 'J1', why: 'a 说 J1 是共用的' }, { ref: 'R1', why: 'a 说 R1 是共用的' }, { ref: 'U2', why: '归 mcu-a：a 看到 U2 画在 U2 旁' }].sort((x, y) => board().parts.findIndex(item => item.ref === x.ref) - board().parts.findIndex(item => item.ref === y.ref)))
  assert.deepEqual(data.source_texts, ['Sensor', 'Address: 0x70'])
  // 有事等用户定的模块不能切；定了的、别的模块的不拦。
  const base = { ...final, settled: [{ refs: ['C1', 'C2'], why: '看图' }] }
  const questions = [{ refs: ['C1'], ask: '换不换？', why: 'x', suggest: 'x' }, { refs: ['C2'], ask: '别的模块的', why: 'x', suggest: 'x' }]
  await put('final.json', { ...base, questions })
  await assert.rejects(cutPlanned({ from, plan: file, id: 'sensor-a', out: join(from, 'o2') }), /sensor-a 还有 1 件事等用户定，定了再切：换不换？/u)
  await put('final.json', { ...base, questions, reviews: [{ topic: '换不换？', words: '按建议', at: '2026-12-25' }] })
  assert.equal((await cutPlanned({ from, plan: file, id: 'sensor-a', out: join(from, 'o2') })).parts, 2)
  await put('final.json', { ...base, questions, reviews: [{ topic: '换吗？', words: '按建议', at: '2026-12-25' }] })
  assert.match((await planModules({ from, plan: file })).problems.join(), /reviews 里的“换吗？”对不上任何模块或问题/u)
  await put('final.json', base)
  await assert.rejects(cutPlanned({ from, plan: file, id: 'nope', out }), /分配表里没有 nope，有这些：sensor-a、mcu-a/u)
  await assert.rejects(cutPlanned({ from, plan: file, out }), { code: 'BAD_ARGS' })
  await assert.rejects(planModules({}), { code: 'BAD_ARGS' })
})

test('分配表转成切模块的内容：种类、贴不贴、改名都带上，理由不带', () => {
  const request = planRequest(change(a, (value) => { Object.assign(value.modules[0].parts[1], { kind: 'capacitor', dnp: true }) }), 'sensor-a')
  assert.deepEqual([request.refs, request.parts, request.why], [['U1', 'C1'], [{ ref: 'C1', kind: 'capacitor', dnp: true }], undefined])
})
