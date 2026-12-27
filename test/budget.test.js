import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { BUDGET_SCHEMA, checkBudget, createBudgetRunner, railTotals } from '../src/gates/budget.js'
import { readContract, runLedger } from '../src/ledger.js'
import { agentLedger, checkWish, runWish } from '../src/run.js'

const ITEMS = [
  { id: 'F1', kind: 'function', source: 'user', text: 'MCU 读传感器' },
  { id: 'E1', kind: 'electrical', source: 'user', text: 'USB 供电', value: '5V 500mA' },
  { id: 'I1', kind: 'interface', source: 'user', text: 'Type-C 供电' },
]
const CONTRACT = { revision: 1, items: Object.fromEntries(ITEMS.map(item => [item.id, item])) }

/** 5V 输入，LDO 出 3.3V 给 MCU，开关电源出 1.8V 给传感器。 */
const good = () => ({
  blocks: [
    { name: '供电', function: 'Type-C 取电，稳压到 3.3V 和 1.8V', constraints: ['I1', 'E1'] },
    { name: 'MCU', function: '读传感器', constraints: ['F1'] },
    { name: '传感器', function: '测量', constraints: ['F1'] },
  ],
  rails: [
    { name: 'VBUS', min_v: 4.75, max_v: 5.25, source: 'input', constraint: 'E1', capacity_ma: 500, capacity_basis: 'E1：USB 默认 500mA' },
    { name: '3V3', min_v: 3.2, max_v: 3.4, source: 'linear', from: 'VBUS', block: '供电', capacity_ma: 300, capacity_basis: '同类 LDO 额定 300mA' },
    { name: '1V8', min_v: 1.75, max_v: 1.85, source: 'switching', from: '3V3', block: '供电', efficiency: 0.8, capacity_ma: 200, capacity_basis: '同类降压芯片 200mA' },
  ],
  loads: [
    { block: 'MCU', rail: '3V3', typ_ma: 20, max_ma: 60, basis: '同类 MCU 手册运行电流' },
    { block: '传感器', rail: '1V8', typ_ma: 5, max_ma: 32, basis: '手册测量电流' },
    { block: '供电', rail: 'VBUS', typ_ma: 1, max_ma: 2, basis: 'LDO 静态电流' },
  ],
  signals: [{ name: 'I2C', from: 'MCU', to: '传感器', from_rail: '3V3', to_rail: '1V8', shift: '开漏，上拉到 1V8' }],
  pins: [{ block: 'MCU', pin: 'PA9', function: 'I2C1_SCL', signal: 'I2C' }, { block: 'MCU', pin: 'PA10', function: 'I2C1_SDA', signal: 'I2C' }],
})

const rejected = (change) => {
  const data = good()
  change(data)
  return checkBudget(data, CONTRACT).problems.join('\n')
}

test('电流按电源树逐级汇总：线性按电流相等，开关电源按功率和效率折算', () => {
  const totals = railTotals(good())
  assert.deepEqual(totals.get('1V8'), { direct: 32, downstream: 0, total: 32 })
  // 32mA × 1.85V ÷ (3.2V × 0.8) = 23.125mA
  assert.deepEqual(totals.get('3V3'), { direct: 60, downstream: 23.13, total: 83.13 })
  assert.deepEqual(totals.get('VBUS'), { direct: 2, downstream: 83.13, total: 85.13 })
  assert.deepEqual(checkBudget(good(), CONTRACT).problems, [])
})

/** USB 和电池自动切换：VSYS 由 VBUS 或 VBAT 供电，再降压到 3.3V。 */
const either = (change = () => {}) => {
  const data = {
    blocks: [
      { name: '切换', function: 'USB 和电池二选一供电', constraints: ['I1', 'E1'] },
      { name: '降压', function: '出 3.3V', constraints: ['E1'] },
      { name: 'MCU', function: '读传感器', constraints: ['F1'] },
    ],
    rails: [
      { name: 'VBUS', min_v: 4.75, max_v: 5.25, source: 'input', constraint: 'E1', capacity_ma: 500, capacity_basis: 'E1' },
      { name: 'VBAT', min_v: 3.4, max_v: 4.2, source: 'input', constraint: 'E1', capacity_ma: 500, capacity_basis: '电池' },
      { name: 'VSYS', min_v: 3.3, max_v: 5.25, source: 'direct', from: 'VBUS', or_from: [{ from: 'VBAT', source: 'direct' }], block: '切换', capacity_ma: 500, capacity_basis: '开关管' },
      { name: '3V3', min_v: 3.2, max_v: 3.3, source: 'switching', from: 'VSYS', block: '降压', efficiency: 0.9, capacity_ma: 1000, capacity_basis: '降压芯片' },
    ],
    loads: [{ block: 'MCU', rail: '3V3', typ_ma: 80, max_ma: 297, basis: '手册' }, { block: '切换', rail: 'VBUS', typ_ma: 0.5, max_ma: 1, basis: '下拉' }],
    signals: [],
    pins: [],
  }
  change(data)
  return data
}

test('几路里只有一路供电：每一路都按带得动全部负载算，不相加也不漏', () => {
  assert.deepEqual(checkBudget(either(), CONTRACT).problems, [])
  const totals = railTotals(either())
  // 297mA × 3.3V ÷ (3.3V × 0.9) = 330mA，两路各自都要供得起
  assert.equal(totals.get('VSYS').total, 330)
  assert.deepEqual(totals.get('VBUS'), { direct: 1, downstream: 330, total: 331 })
  assert.deepEqual(totals.get('VBAT'), { direct: 0, downstream: 330, total: 330 })
  // 电池供不起就要报，不能因为插着 USB 时够用就放过。
  assert.match(checkBudget(either((d) => { d.rails[1].capacity_ma = 400 }), CONTRACT).problems.join('\n'), /电源轨 VBAT：汇总电流 330mA/)
  // 两路都从同一条轨来时，那条轨只算一份。
  const shared = either((d) => { d.rails[1] = { name: 'VBAT', min_v: 3.4, max_v: 4.2, source: 'linear', from: 'VBUS', block: '切换', capacity_ma: 500, capacity_basis: 'x' } })
  assert.equal(railTotals(shared).get('VBUS').total, 331)
})

test('几路里只有一路供电：写法和电压范围要核对每一路', () => {
  const why = change => checkBudget(either(change), CONTRACT).problems.join('\n')
  assert.match(why((d) => { d.rails[2].min_v = 4 }), /or_from\[0\]：由 VBAT 直通供电时最低只有 3.4V，VSYS 的 min_v 写了 4V/)
  assert.match(why((d) => { d.rails[2].max_v = 6 }), /不会高于几路来源里最高的 5.25V/)
  assert.match(why((d) => { d.rails[2].max_v = 4.2 }), /由 VBUS 直通供电时最高到 5.25V，VSYS 的 max_v 只写了 4.2V/, '只按电池写上限，插上 USB 时的电压就没人核对')
  assert.equal(why((d) => { d.rails[2].max_v = 4.9 }), '', '二极管掉的零点几伏可以扣掉')
  assert.equal(why((d) => { d.rails[2].or_from[0].source = 'linear' }), '', '电池那一路稳到 3.3V，最高电压是 USB 那一路带来的')
  assert.match(why((d) => { d.rails[2].or_from[0].source = 'linear'; d.rails[1].min_v = 3.2 }), /VBAT 最低 3.2V，不高于输出最低 3.3V/)
  assert.match(why((d) => { d.rails[2].or_from = [] }), /or_from 要写成/)
  assert.match(why((d) => { d.rails[2].or_from = [{ from: 'VBAT', block: '切换' }] }), /不认识的字段 block[\s\S]*source 没有写/)
  assert.match(why((d) => { d.rails[2].or_from[0].from = 'VBUS' }), /上一级 VBUS 写了两次/)
  assert.match(why((d) => { d.rails[2].or_from[0].from = '12V' }), /or_from\[0\]：from 要写上一级电源轨/)
  assert.match(why((d) => { d.rails[2].or_from[0].source = 'switching' }), /or_from\[0\]：开关电源要写 efficiency/)
  assert.match(why((d) => { d.rails[2].or_from[0] = { from: '3V3', source: 'switching', efficiency: 0.9 } }), /电源树成环了：VSYS → 3V3 → VSYS/)
  assert.match(why((d) => { d.rails[0].or_from = [{ from: 'VBAT', source: 'direct' }] }), /输入电源不写 or_from/)
})

test('结构不对时逐条退回', () => {
  assert.match(checkBudget({ blocks: [] }, CONTRACT).problems.join('\n'), /blocks 至少一项[\s\S]*pins 要写成数组，没有就交空数组/)
  assert.match(rejected((d) => { d.extra = 1; d.loads[0].max_ma = -1; delete d.rails[0].capacity_basis }), /不认识的字段 extra[\s\S]*capacity_basis 没有写[\s\S]*max_ma 要写不小于 0 的数/)
})

test('模块：约束要存在，功能和接口约束都要有模块落实，名字不重复', () => {
  assert.match(rejected((d) => { d.blocks[0].constraints = ['E1', 'X9'] }), /约束 X9 不存在[\s\S]*约束 I1（Type-C 供电）没有任何模块落实/)
  assert.match(rejected((d) => { d.blocks[2].name = 'MCU' }), /模块 MCU 写了两次/)
})

test('电源树：输入要有契约出处，线性稳压要有压差，不能成环', () => {
  assert.match(rejected((d) => { delete d.rails[0].constraint }), /输入电源要在 constraint 里写规定它的约束编号/)
  assert.match(rejected((d) => { d.rails[0].constraint = 'E9' }), /约束 E9 不存在/)
  assert.match(rejected((d) => { d.rails[0].min_v = 3.3 }), /3V3）：线性稳压要有压差，VBUS 最低 3.3V，不高于输出最高 3.4V/)
  assert.match(rejected((d) => { d.rails[2].efficiency = undefined; d.rails[1].block = '稳压' }), /block 要写做这个转换的模块，稳压 不在 blocks 里[\s\S]*开关电源要写 efficiency/)
  assert.match(rejected((d) => { d.rails[1].from = '1V8'; d.rails[1].source = 'switching'; d.rails[1].efficiency = 0.9 }), /电源树成环了：3V3 → 1V8 → 3V3/)
})

test('负载：每个模块都要有电流预算，汇总电流要留 20% 余量', () => {
  assert.match(rejected((d) => { d.loads.splice(1, 1) }), /模块 传感器 没有电流预算/)
  assert.match(rejected((d) => { d.loads[0].typ_ma = 80 }), /typ_ma 不能大于 max_ma/)
  // 3V3 能供 300mA，留 20% 是 240mA：MCU 230mA 加上 1V8 折算的 23.13mA 就超了，VBUS 没超。
  const over = rejected((d) => { d.loads[0].max_ma = 230 })
  assert.match(over, /电源轨 3V3：汇总电流 253.13mA，超过供电能力 300mA 留 20% 余量后的 240mA/)
  assert.doesNotMatch(over, /电源轨 VBUS/)
})

test('电平：两端不一致要写处理办法，写了或一致就不问；引脚不能重复占用', () => {
  assert.match(rejected((d) => { delete d.signals[0].shift }), /驱动端 3V3 最高 3.4V，比接收端 1V8 的 1.85V 高出 0.3V 以上/)
  assert.match(rejected((d) => { d.signals[0] = { name: 'INT', from: '传感器', to: 'MCU', from_rail: '1V8', to_rail: '3V3' } }), /驱动端 1V8 最低 1.75V，不到接收端 3V3 最高 3.4V 的 0.7 倍/)
  assert.equal(rejected((d) => { d.signals[0] = { name: 'EN', from: 'MCU', to: '供电', from_rail: '3V3', to_rail: '3V3' } }), '')
  assert.match(rejected((d) => { d.signals[0].to = 'MCU'; d.signals[0].to_rail = '2V5' }), /from 和 to 是同一个模块[\s\S]*to_rail 2V5 不在 rails 里/)
  assert.match(rejected((d) => { d.pins[1].pin = 'pa9' }), /这个引脚已经分给 I2C/)
})

async function project(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-budget-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await runWish({ project_dir: dir, wish: '做一块 MCU 传感器板', items: ITEMS, runners: {} })
  return dir
}

test('run：预算是第一个闸门，退回不登记，预检不落盘，通过后写预算表并停在核心器件', async (t) => {
  const dir = await project(t)
  const runners = { budget: createBudgetRunner() }
  const asked = await runWish({ project_dir: dir, runners })
  assert.equal(asked.state, 'needs_data')
  assert.equal(asked.gate, 'budget')
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'wish', 'needs-budget.json'), 'utf8')).schema, BUDGET_SCHEMA)
  assert.match(asked.instructions, /留|80%/)

  const bad = good()
  bad.loads[0].max_ma = 230
  const back = await runWish({ project_dir: dir, runners, data: { budget: bad } })
  assert.equal(back.state, 'needs_data')
  assert.match(back.rejected[0], /电源轨 3V3/)
  assert.equal((await readContract(dir)).gates.budget, undefined)

  const checked = await checkWish({ project_dir: dir, runners, data: { budget: good() } })
  assert.equal(checked.ok, true)
  await assert.rejects(readFile(join(dir, 'wish', 'budget.json'), 'utf8'))

  const result = await runWish({ project_dir: dir, runners, data: { budget: good() } })
  assert.equal(result.state, 'blocked')
  assert.equal(result.gate, 'core')
  assert.deepEqual(result.passed.map(entry => entry.gate), ['budget'])
  assert.match(result.passed[0].note, /3 个模块，3 条电源轨，占用最高的是 3V3（28%）/)
  const saved = JSON.parse(await readFile(join(dir, 'wish', 'budget.json'), 'utf8'))
  assert.equal(saved.rails[1].total_ma, 83.13)
  const md = await readFile(join(dir, 'wish', 'budget.md'), 'utf8')
  assert.match(md, /\| 3V3 \| 3.2~3.4V \| VBUS 经 供电（线性） \| 60mA \| 23.13mA \| 83.13mA \| 300mA \| 28% \|/)
  assert.match(md, /\| MCU \| PA9 \| I2C1_SCL \| I2C \|/)
})

test('预算不能手工登记通过；登记为 fail 后 run 退回来重做，并带上一版预算', async (t) => {
  const dir = await project(t)
  const runners = { budget: createBudgetRunner() }
  await runWish({ project_dir: dir, runners, data: { budget: good() } })
  await assert.rejects(agentLedger('gate', { project_dir: dir, gate: 'budget', status: 'pass', evidence: 'x', approved_by: '行' }), { code: 'NOT_MANUAL' })
  await runLedger('gate', { project_dir: dir, gate: 'budget', status: 'fail', evidence: '选型时发现要加一个模块' })
  const again = await runWish({ project_dir: dir, runners })
  assert.equal(again.gate, 'budget')
  const previous = JSON.parse(await readFile(join(dir, 'wish', 'needs-budget.json'), 'utf8')).previous
  assert.equal(previous.revision, 1)
  assert.deepEqual(previous.rails, good().rails, 'previous 和 schema 同形')
})

test('只用于画板的约束不能当系统预算的依据', () => {
  const scoped = { ...CONTRACT, items: { ...CONTRACT.items, E9: { id: 'E9', kind: 'electrical', source: 'user', text: '输入能供多少', value: '500mA', scope: 'drc' } } }
  const why = (change) => { const data = good(); change(data); return checkBudget(data, scoped).problems }
  assert.match(why((d) => { d.blocks[0].constraints.push('E9') }).join(), /blocks\[0\].*E9 标了只用于画板/u)
  assert.match(why((d) => { d.rails[0].constraint = 'E9' }).join(), /rails\[0\].*E9 标了只用于画板/u)
})
