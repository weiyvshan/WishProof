import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { evaluate, ExprError } from '../src/expr.js'
import { checkInterfaces, createIntegrationRunner, integrate } from '../src/gates/integration.js'
import { checkModules, createModuleRunner } from '../src/gates/module.js'
import { createReviewRunner } from '../src/gates/review.js'
import { readContract, runLedger } from '../src/ledger.js'
import { agentLedger, checkWish, runWish } from '../src/run.js'

const ITEMS = [
  { id: 'F1', kind: 'function', source: 'user', text: 'MCU 控制稳压器的使能' },
  { id: 'E1', kind: 'electrical', source: 'user', text: 'USB 供电', value: '5V 500mA' },
]

/** U1 是 LDO（VBUS → 3V3），U2 是 MCU，PA0 接 U1 的 EN，R1 把 EN 上拉到 3V3。 */
const CIRCUIT = {
  components: [{ ref: 'U1', lcsc: 'C1' }, { ref: 'C1', lcsc: 'C10' }, { ref: 'C2', lcsc: 'C10' }, { ref: 'U2', lcsc: 'C2' }, { ref: 'R1', lcsc: 'C20' }],
  nets: [
    { name: 'GND', kind: 'ground', pins: ['U1.2', 'C1.2', 'C2.2', 'U2.2'] },
    { name: 'VBUS', kind: 'power', pins: ['U1.1', 'C1.1'] },
    { name: '3V3', kind: 'power', pins: ['U1.5', 'C2.1', 'U2.1', 'R1.1'] },
    { name: 'EN', kind: 'signal', pins: ['U1.3', 'U2.3', 'R1.2'] },
  ],
  no_connect: ['U1.4'],
}
const part = (block, lcsc, qty, chip = false) => ({ block, role: lcsc, lcsc, mpn: `M-${lcsc}`, qty, library: { needsDatasheet: chip } })
const SELECTION = { revision: 1, parts: [part('供电', 'C1', 1, true), part('供电', 'C10', 2), part('负载', 'C2', 1, true), part('负载', 'C20', 1)] }
const BUDGET = {
  revision: 1,
  blocks: [{ name: '供电', function: '稳压', constraints: ['E1'] }, { name: '负载', function: 'MCU', constraints: ['F1'] }],
  rails: [
    { name: 'VBUS', min_v: 4.75, max_v: 5.25, source: 'input', constraint: 'E1', capacity_ma: 500, capacity_basis: 'E1', total_ma: 62 },
    { name: '3V3', min_v: 3.2, max_v: 3.4, source: 'linear', from: 'VBUS', block: '供电', capacity_ma: 300, capacity_basis: 'LDO 额定', total_ma: 60 },
  ],
  loads: [{ block: '供电', rail: 'VBUS', typ_ma: 1, max_ma: 2, basis: '静态电流' }, { block: '负载', rail: '3V3', typ_ma: 20, max_ma: 60, basis: '运行电流' }],
  signals: [{ name: '使能', from: '负载', to: '供电', from_rail: '3V3', to_rail: 'VBUS', shift: 'EN 门限 1.2V，手册第 5 页' }],
  pins: [],
}
const GIVEN = { circuit: CIRCUIT, selection: SELECTION, budget: BUDGET }

const pin = (ref, number, name, max = 6) => ({ ref, pin: number, name, use: `${name} 的用途`, max_v: max, page: 3 })
const good = () => ({
  nets: [
    { net: 'VBUS', min_v: 4.75, max_v: 5.25, rail: 'VBUS', basis: 'E1' },
    { net: '3V3', min_v: 3.2, max_v: 3.4, rail: '3V3', basis: 'LDO 输出精度' },
    { net: 'EN', min_v: 0, max_v: 3.4, basis: 'MCU 推挽输出，上拉到 3V3' },
  ],
  modules: [
    {
      name: '供电',
      refs: ['U1', 'C1', 'C2'],
      pins: [pin('U1', '1', 'VIN'), pin('U1', '2', 'GND'), pin('U1', '3', 'EN'), pin('U1', '4', 'NC'), pin('U1', '5', 'VOUT')],
      ratings: [
        { ref: 'C1', kind: 'voltage', rated: 16, actual: 5.25, unit: 'V', basis: '16V X5R；VBUS 最高 5.25V' },
        { ref: 'C2', kind: 'voltage', rated: 16, actual: 3.4, unit: 'V', basis: '16V X5R；3V3 最高 3.4V' },
      ],
      calcs: [{ name: '最小压差', expr: 'VIN - VOUT', values: { VIN: 4.75, VOUT: 3.4 }, result: 1.35, unit: 'V', min: 0.3, basis: '手册第 4 页：压差 0.3V' }],
      loads: [{ rail: 'VBUS', typ_ma: 1, max_ma: 2, basis: '手册第 4 页静态电流' }],
      verdict: 'ok',
    },
    {
      name: '负载',
      refs: ['U2', 'R1'],
      pins: [pin('U2', '1', 'VDD', 3.6), pin('U2', '2', 'VSS', 3.6), pin('U2', '3', 'PA0', 3.6)],
      ratings: [{ ref: 'R1', kind: 'power', rated: 100, actual: 1.156, unit: 'mW', basis: '0603 额定 100mW；3.4² ÷ 10k' }],
      calcs: [{ name: '上拉电流', expr: 'V / R * 1000', values: { V: 3.4, R: 10000 }, result: 0.34, unit: 'mA', basis: '欧姆定律' }],
      loads: [{ rail: '3V3', typ_ma: 20, max_ma: 60, basis: '手册第 30 页运行电流' }],
      verdict: 'ok',
    },
  ],
})
const rejected = (change) => {
  const data = good()
  change(data)
  return checkModules(data, GIVEN).problems.join('\n')
}

async function project(t, upTo = 'netlist') {
  const dir = await mkdtemp(join(tmpdir(), 'wish-module-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await runWish({ project_dir: dir, wish: '做一块 MCU 控制使能的稳压板', items: ITEMS, runners: {} })
  await mkdir(join(dir, 'wish'), { recursive: true })
  await writeFile(join(dir, 'wish', 'schematic.json'), JSON.stringify({ revision: 1, circuit: CIRCUIT }))
  await writeFile(join(dir, 'wish', 'selection.json'), JSON.stringify(SELECTION))
  await writeFile(join(dir, 'wish', 'budget.json'), JSON.stringify(BUDGET))
  const gates = ['budget', 'core', 'selection', 'erc', 'netlist', 'module', 'integration']
  for (const gate of gates.slice(0, gates.indexOf(upTo) + 1)) await runLedger('gate', { project_dir: dir, gate, status: 'pass', evidence: `wish/${gate}.md`, by: 'program' })
  return dir
}
const RUNNERS = () => ({ module: createModuleRunner(), integration: createIntegrationRunner(), review: createReviewRunner() })
const INTERFACES = { interfaces: [{ net: 'EN', signal: '使能' }] }

test('算式求值：四则、乘方、函数，变量要给取值，不认识的写法报错', () => {
  assert.equal(evaluate('1100 / R * 1000', { R: 2200 }).value, 500)
  assert.ok(Math.abs(evaluate('1.44 / ((RA + 2 * RB) * C)', { RA: 1e4, RB: 1e5, C: 1e-5 }).value - 0.685714) < 1e-5)
  assert.equal(evaluate('-2 ^ 2 + max(1, 3) * sqrt(4)').value, 2)
  assert.ok(Math.abs(evaluate('ln(2) * 2 * pi').value - 4.35517) < 1e-4)
  assert.deepEqual([...evaluate('a + b', { a: 1, b: 2, c: 3 }).used], ['a', 'b'])
  for (const bad of ['R1 * 2', '1 / 0', '2 +', 'process.exit()', 'a[0]', '']) assert.throws(() => evaluate(bad, { a: 1 }), ExprError, bad)
})

test('模块检查：数据自洽时通过，算式由程序重算', () => {
  const checked = checkModules(good(), GIVEN)
  assert.deepEqual(checked.problems, [])
  assert.deepEqual([...checked.chips], ['U1', 'U2'])
  assert.equal(checked.modules[0].calcs[0].computed, 1.35)
})

test('模块检查：位号要归到模块，料号数量和选型表一致，模块和预算一一对应', () => {
  assert.match(rejected((d) => { d.modules[0].refs = ['U1', 'C1'] }), /位号 C2 没有归到任何模块/)
  assert.match(rejected((d) => { d.modules[1].refs.push('C2'); d.modules[0].refs = ['U1', 'C1'] }), /模块 供电：C10 在 refs 里有 1 个，选型表里这个模块是 2 个[\s\S]*模块 负载：C10 在 refs 里有 1 个，选型表里这个模块是 0 个/)
  assert.match(rejected((d) => { d.modules[1].name = '控制' }), /模块 控制 不在系统预算里[\s\S]*系统预算里的模块 负载 没有检查/)
  assert.match(rejected((d) => { d.extra = 1; delete d.modules[0].verdict; d.modules[1].pins[0].page = 0 }), /不认识的字段 extra[\s\S]*modules\[0\]\.verdict 没有写[\s\S]*page 要写正整数/)
})

test('模块检查：网络电压要写全，电源网络不能超出预算的电源轨', () => {
  assert.match(rejected((d) => { d.nets.pop() }), /网络 EN 没有写电压范围/)
  assert.match(rejected((d) => { d.nets[1].max_v = 3.6 }), /超出了电源轨 3V3 的 3.2~3.4V/)
  assert.match(rejected((d) => { delete d.nets[0].rail }), /是电源网络，rail 要写/)
})

test('模块检查：芯片每个引脚都要写，接的网络电压不能超过手册允许值', () => {
  assert.match(rejected((d) => { d.modules[0].pins.splice(3, 1) }), /芯片 U1 的引脚 4 没有写进 pins/)
  assert.match(rejected((d) => { d.modules[1].pins[2].max_v = 3.3 }), /U2\.3） PA0：接的网络 EN 最高 3.4V，超过手册允许的 3.3V/)
  assert.match(rejected((d) => { d.nets[2].min_v = -0.5 }), /最低 -0.5V，低于手册允许的 -0.3V/)
  assert.match(rejected((d) => { d.modules[0].pins[0].pin = '9' }), /原理图里 U1 没有引脚 9/)
})

test('模块检查：器件要有额定值，电容按两端的实际压差，实际值留 20% 余量', () => {
  assert.match(rejected((d) => { d.modules[1].ratings = [] }), /R1 没有额定值核对/)
  assert.match(rejected((d) => { d.modules[0].ratings[0].kind = 'current' }), /电容 C1 要有一条 voltage/)
  assert.match(rejected((d) => { d.modules[0].ratings[0].actual = 3.3 }), /actual 写的是 3.3V，但它两端的网络最大压差是 5.25V/)
  assert.match(rejected((d) => { d.modules[0].ratings[0].rated = 6.3 }), /实际 5.25V，超过额定 6.3V 留 20% 余量后的 5.04V/)
})

test('模块检查：保护管的工作电压不留 20% 余量，但不能超过；别的器件不能这么写', () => {
  // 把 C1 当成接在 VBUS 上的瞬态抑制管。
  const check = (rated, library) => {
    const data = good()
    data.modules[0].ratings[0] = { ref: 'C1', kind: 'standoff', rated, actual: 5.25, unit: 'V', basis: 'x' }
    const selection = { ...SELECTION, parts: SELECTION.parts.map(item => (item.lcsc === 'C10' ? { ...item, library: { ...item.library, ...library } } : item)) }
    return checkModules(data, { ...GIVEN, selection }).problems.join('\n')
  }
  assert.doesNotMatch(check(6, { standoff_v: 6 }), /工作电压|余量/)
  assert.match(check(5, { standoff_v: 5 }), /实际 5\.25V，超过工作电压 5V/)
  assert.match(check(6, { standoff_v: 5 }), /写的是 6V，器件库里写的是 5V/)
  assert.match(check(6, { lcscName: '4.7uF 16V' }), /standoff 只用于.*C1 在器件库里没有写工作电压/)
  // 名字里带“ESD 保护”的收发器不是保护管；以前存下的选型表没有工作电压，按二极管类的名字认。
  assert.match(check(6, { designator: 'U', lcscName: '±15kV ESD保护 RS-485收发器' }), /standoff 只用于/)
  assert.doesNotMatch(check(6, { designator: 'D', lcscName: '单向TVS 6V截止' }), /standoff/)
})

test('模块检查：算式重算对不上、超出目标、变量没用上都退回；有芯片没计算要写原因', () => {
  assert.match(rejected((d) => { d.modules[1].calcs[0].result = 3.4 }), /按算式算出来是 0.34，交回的 result 是 3.4，对不上/)
  assert.match(rejected((d) => { d.modules[0].calcs[0].min = 2 }), /结果 1.35V 小于下限 2V/)
  assert.match(rejected((d) => { d.modules[0].calcs[0].values.X = 1 }), /values 里的 X 没有出现在算式里/)
  assert.match(rejected((d) => { d.modules[0].calcs[0].expr = 'VIN - VDROP' }), /变量 VDROP 没有在 values 里给取值/)
  assert.match(rejected((d) => { d.modules[0].calcs = [] }), /有芯片但没有任何外围计算/)
  assert.equal(rejected((d) => { d.modules[0].calcs = []; d.modules[0].no_calc = '固定输出，没有外围要算' }), '')
})

test('模块检查：预算里有负载的电源轨都要写实际电流', () => {
  assert.match(rejected((d) => { d.modules[1].loads = [] }), /系统预算里这个模块在 3V3 上有负载/)
  assert.match(rejected((d) => { d.modules[1].loads[0].rail = '1V8' }), /电源轨不在系统预算里/)
})

test('run：模块标成 reselect 时闸门不通过，选型到网表一并退回', async (t) => {
  const dir = await project(t)
  const asked = await runWish({ project_dir: dir, runners: RUNNERS() })
  assert.equal(asked.state, 'needs_data')
  assert.equal(asked.gate, 'module')
  const data = good()
  // 标成 reselect 的模块不再卡余量：它本来就要退回。
  Object.assign(data.modules[0], { verdict: 'reselect' })
  data.modules[0].ratings[0].rated = 6.3
  const half = await runWish({ project_dir: dir, runners: RUNNERS(), data: { module: data } })
  assert.match(half.rejected.join('\n'), /issue 里要写问题是什么[\s\S]*back_to 要写/)
  Object.assign(data.modules[0], { issue: 'C1 耐压 6.3V 不够', back_to: 'selection' })
  const failed = await runWish({ project_dir: dir, runners: RUNNERS(), data: { module: data } })
  assert.equal(failed.state, 'failed')
  assert.deepEqual(failed.reopened, ['selection', 'erc', 'netlist'])
  assert.equal(failed.next, 'selection')
  const contract = await readContract(dir)
  assert.equal(contract.gates.selection.status, 'fail')
  assert.match(contract.gates.selection.note, /由 module 退回/)
  assert.equal((await runLedger('status', { project_dir: dir })).summary.nextGate, 'selection')
  assert.match(await readFile(join(dir, 'wish', 'module.md'), 'utf8'), /\*\*不通过\*\*，退回 selection：C1 耐压 6.3V 不够/)
})

test('run：模块检查通过后，整板集成检查要网络和信号的对应，再停在评审等用户', async (t) => {
  const dir = await project(t)
  const checked = await checkWish({ project_dir: dir, runners: RUNNERS(), data: { module: good() } })
  assert.equal(checked.ok, true)
  const asked = await runWish({ project_dir: dir, runners: RUNNERS(), data: { module: good() } })
  assert.equal(asked.gate, 'integration')
  assert.deepEqual(asked.crossing.map(entry => [entry.net, entry.modules]), [['EN', ['供电', '负载']]])
  assert.deepEqual(asked.passed.map(entry => entry.gate), ['module'])
  await assert.rejects(agentLedger('gate', { project_dir: dir, gate: 'integration', status: 'pass', evidence: 'x', approved_by: '行' }), { code: 'NOT_MANUAL' })

  const wrong = await runWish({ project_dir: dir, runners: RUNNERS(), data: { integration: { interfaces: [{ net: 'EN', signal: '复位' }] } } })
  assert.match(wrong.rejected.join('\n'), /系统预算里没有信号 复位[\s\S]*系统预算里的信号 使能 在原理图上没有对应的跨模块网络/)
  const review = await runWish({ project_dir: dir, runners: RUNNERS(), data: { integration: INTERFACES } })
  assert.deepEqual(review.passed.map(entry => entry.gate), ['integration'])
  assert.match(review.passed[0].note, /占用最高的是 3V3（60mA，20%）/)
  assert.equal(review.gate, 'review')
  assert.equal(review.stage, 'decide')
  const saved = JSON.parse(await readFile(join(dir, 'wish', 'integration.json'), 'utf8'))
  assert.deepEqual(saved.rails.map(rail => [rail.name, rail.total_ma, rail.nets]), [['VBUS', 62, ['VBUS']], ['3V3', 60, ['3V3']]])
})

test('整板集成检查：按实际电流重算超了、电源接了没算电流、算了没接，都算问题', async (t) => {
  const modules = (change = () => {}) => {
    const data = good()
    change(data)
    return { nets: data.nets, modules: data.modules }
  }
  assert.deepEqual(integrate({ circuit: CIRCUIT, budget: BUDGET, modules: modules() }).problems, [])
  // 3V3 能供 300mA，留 20% 是 240mA。
  assert.match(integrate({ circuit: CIRCUIT, budget: BUDGET, modules: modules((d) => { d.modules[1].loads[0].max_ma = 250 }) }).problems.join('\n'), /电源轨 3V3：按实际器件汇总是 250mA，超过供电能力 300mA 留 20% 余量后的 240mA（预算时估的是 60mA）/)
  assert.match(integrate({ circuit: CIRCUIT, budget: BUDGET, modules: modules((d) => { d.modules[1].loads = [] }) }).problems.join('\n'), /模块 负载 有器件接在电源轨 3V3 上，但系统预算和模块检查都没有算它在这条轨上的电流/)
  assert.match(integrate({ circuit: CIRCUIT, budget: BUDGET, modules: modules((d) => { d.modules[1].loads.push({ rail: 'VBUS', typ_ma: 1, max_ma: 5, basis: 'x' }) }) }).problems.join('\n'), /模块 负载 在 VBUS 上算了 5mA，但它没有器件接在这条轨的网络上/)
  assert.match(integrate({ circuit: CIRCUIT, budget: BUDGET, modules: modules((d) => { delete d.nets[1].rail }) }).problems.join('\n'), /电源轨 3V3：原理图里没有哪个网络标成这条轨/)
  const crossing = integrate({ circuit: CIRCUIT, budget: BUDGET, modules: modules() }).crossing
  assert.match(checkInterfaces({ interfaces: [] }, crossing, BUDGET).join('\n'), /跨模块网络 EN 没有对到系统预算的信号上/)
  assert.match(checkInterfaces({ interfaces: [{ net: 'EN', signal: '使能' }] }, [{ net: 'EN', modules: ['供电', '显示'], pins: [] }], BUDGET).join('\n'), /接到了模块 显示，但信号 使能 在预算里是 负载 → 供电/)

  // 整板电流超了：闸门登记为不通过，不往下走。
  const dir = await project(t)
  const over = good()
  over.modules[1].loads[0].max_ma = 250
  await runWish({ project_dir: dir, runners: RUNNERS(), data: { module: over } })
  const failed = await runWish({ project_dir: dir, runners: RUNNERS(), data: { integration: INTERFACES } })
  assert.equal(failed.state, 'failed')
  assert.match(failed.note, /电源轨 3V3：按实际器件汇总是 250mA/)
})

test('评审：先出材料，用户表态后才收决定；通过后往下走', async (t) => {
  const dir = await project(t, 'integration')
  // 材料还没给用户看就交决定：不收。
  const early = await runWish({ project_dir: dir, runners: RUNNERS(), data: { review: { decision: 'approve', approved_by: '可以' } } })
  assert.equal(early.state, 'needs_data')
  assert.match(early.rejected.join('\n'), /评审材料刚生成，用户还没看过/)
  const md = await readFile(join(dir, 'wish', 'review.md'), 'utf8')
  assert.match(md, /# 原理图评审[\s\S]*## 需求约束[\s\S]*## 各步的结论[\s\S]*## 程序没有核对的/)
  const empty = await runWish({ project_dir: dir, runners: RUNNERS(), data: { review: { decision: 'approve', approved_by: ' ' } } })
  assert.match(empty.rejected.join('\n'), /approved_by 要写用户的原话/)
  await assert.rejects(agentLedger('gate', { project_dir: dir, gate: 'review', status: 'pass', evidence: 'x', approved_by: '行' }), { code: 'NOT_MANUAL' })
  const passed = await runWish({ project_dir: dir, runners: RUNNERS(), data: { review: { decision: 'approve', approved_by: '看过了，可以画板' } } })
  assert.equal(passed.state, 'blocked')
  assert.equal(passed.gate, 'drc')
  assert.match(passed.passed[0].note, /用户评审通过，原话：看过了，可以画板/)
  assert.match(await readFile(join(dir, 'wish', 'review.md'), 'utf8'), /## 评审结论[\s\S]*用户通过。[\s\S]*用户原话：看过了，可以画板/)
})

test('评审：用户提意见时退回到指定的一步，回来时材料重出', async (t) => {
  const dir = await project(t, 'integration')
  await runWish({ project_dir: dir, runners: RUNNERS() })
  const bad = await runWish({ project_dir: dir, runners: RUNNERS(), data: { review: { decision: 'changes', approved_by: '电容换大点' } } })
  assert.match(bad.rejected.join('\n'), /comments 要写用户要改什么[\s\S]*back_to 要写退回到哪个闸门/)
  const failed = await runWish({ project_dir: dir, runners: RUNNERS(), data: { review: { decision: 'changes', approved_by: '电容换大点', comments: '输出电容换 22uF', back_to: 'selection' } } })
  assert.equal(failed.state, 'failed')
  assert.deepEqual(failed.reopened, ['selection', 'erc', 'netlist', 'module', 'integration'])
  const contract = await readContract(dir)
  assert.equal(contract.gates.core.status, 'pass')
  assert.equal(contract.gates.integration.status, 'fail')
  // 改完重新走到评审：上次的决定不沿用，材料重出，再等用户。
  for (const gate of failed.reopened) await runLedger('gate', { project_dir: dir, gate, status: 'pass', evidence: `wish/${gate}.md`, by: 'program' })
  const again = await runWish({ project_dir: dir, runners: RUNNERS(), data: { review: { decision: 'approve', approved_by: '可以' } } })
  assert.match(again.rejected.join('\n'), /评审材料刚生成/)
  assert.doesNotMatch(await readFile(join(dir, 'wish', 'review.md'), 'utf8'), /## 评审结论/)
})

test('人工评审：等用户表态时又补了约束、重做了前面的，材料重出，不收照旧材料的表态', async (t) => {
  const approve = { data: { review: { decision: 'approve', approved_by: '可以' } } }
  for (const meddle of [
    dir => runLedger('upsert', { project_dir: dir, items: [{ id: 'M9', kind: 'mechanical', role: 'board', source: 'user', text: '板子尺寸（限高后补的）', value: '50x30mm' }] }),
    dir => runLedger('gate', { project_dir: dir, gate: 'integration', status: 'pass', evidence: 'wish/重做过.md', by: 'program' }),
  ]) {
    const dir = await project(t, 'integration')
    assert.equal((await runWish({ project_dir: dir, runners: RUNNERS() })).gate, 'review')
    await meddle(dir)
    const early = await runWish({ project_dir: dir, runners: RUNNERS(), ...approve })
    assert.match(early.rejected[0], /材料刚生成/u)
    assert.match(await readFile(join(dir, 'wish', 'review.md'), 'utf8'), /限高后补的|重做过/u)
    assert.deepEqual((await runWish({ project_dir: dir, runners: RUNNERS(), ...approve })).passed.map(item => item.gate), ['review'])
  }
})
