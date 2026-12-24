import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { EdaError, normalizeDevice } from '../src/eda.js'
import { CANDIDATES_SCHEMA, CHOICES_SCHEMA, createCoreRunner, limitProblems } from '../src/gates/core.js'
import { readContract, runLedger } from '../src/ledger.js'
import { runWish } from '../src/run.js'

function raw(lcsc, mpn, name = '') {
  return { name: `${mpn}_${lcsc}`, otherProperty: { 'LCSC Part Name': name, 'Supplier Part': lcsc, Manufacturer: '某厂', 'Manufacturer Part': mpn, 'Supplier Footprint': 'SOP-8', 'JLCPCB Part Class': 'Extended Part', Designator: 'U?' } }
}
const DEVICES = [raw('C16581', 'TP4056'), raw('C725790', 'TP4057'), raw('C7593', 'NE555DR'), raw('C111', 'OLD123', 'OLD123 停产'), raw('C9900001234', 'FAKE1')].map(normalizeDevice)
const library = { async getByLcscIds(ids) { return DEVICES.filter(device => ids.includes(device.lcsc)) } }

const candidates = () => [
  { block: '充电', role: '充电管理芯片', recommend: 'C16581', options: [
    { lcsc: 'C16581', mpn: 'TP4056', reason: '1A 线性充电，手册 p.1；SOP-8 带散热焊盘' },
    { lcsc: 'C725790', mpn: 'TP4057', reason: '500mA，SOT-23-6 更小，但充电慢一倍' },
  ] },
  { block: '555 振荡', role: '定时器', recommend: 'C7593', only_reason: '契约 F1 指定用 555', options: [{ lcsc: 'C7593', mpn: 'NE555DR', reason: '契约指定' }] },
]

async function ready(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-core-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await runWish({ project_dir: dir, wish: '做一块 555 呼吸灯板', items: [{ id: 'F1', kind: 'function', source: 'user', text: '555 呼吸灯' }], runners: {} })
  await runLedger('gate', { project_dir: dir, gate: 'budget', status: 'pass', evidence: 'wish/budget.md', by: 'program' })
  await writeFile(join(dir, 'wish', 'budget.json'), JSON.stringify({ revision: 1, blocks: [{ name: '充电' }, { name: '555 振荡' }] }))
  return dir
}
const runners = { core: createCoreRunner({ library }) }
const full = async dir => JSON.parse(await readFile(join(dir, 'wish', 'needs-core.json'), 'utf8'))

test('先要候选；候选的结构、模块名、器件库逐条核对，不过就退回', async (t) => {
  const dir = await ready(t)
  const asked = await runWish({ project_dir: dir, runners })
  assert.equal(asked.state, 'needs_data')
  assert.equal(asked.stage, 'candidates')
  assert.deepEqual(asked.schema, CANDIDATES_SCHEMA)

  const early = await runWish({ project_dir: dir, runners, data: { core: { choices: [{ block: '充电', role: '充电管理芯片', lcsc: 'C16581', approved_by: '行' }] } } })
  assert.match(early.rejected[0], /先交 candidates/)

  const shape = candidates()
  shape[0].block = '升压'
  shape[0].recommend = 'C1'
  delete shape[1].only_reason
  const bad = await runWish({ project_dir: dir, runners, data: { core: { candidates: shape } } })
  const text = bad.rejected.join('\n')
  assert.match(text, /block “升压” 不在系统预算的模块里（充电、555 振荡）/)
  assert.match(text, /recommend 要写候选里某一个的 C 编号/)
  assert.match(text, /只有一个候选/)

  const lib = candidates()
  lib[0].options = [{ lcsc: 'C111', mpn: 'OLD123', reason: 'x' }, { lcsc: 'C9900001234', mpn: 'FAKE1', reason: 'x' }, { lcsc: 'C404', mpn: 'NONE', reason: 'x' }, { lcsc: 'C16581', mpn: 'TP5100', reason: 'x' }]
  const checked = (await runWish({ project_dir: dir, runners, data: { core: { candidates: lib } } })).rejected.join('\n')
  assert.match(checked, /已停产/)
  assert.match(checked, /社区器件/)
  assert.match(checked, /C404 NONE：嘉立创系统器件库里没有这个 C 编号/)
  assert.match(checked, /型号对不上，库里这个编号是 TP4056/)
  assert.equal((await readContract(dir)).gates.core, undefined)
})

test('候选核对过就停下等用户选；选择要在候选里、带用户原话、每个都选到，通过后写核心器件表', async (t) => {
  const dir = await ready(t)
  const shown = await runWish({ project_dir: dir, runners, data: { core: { candidates: candidates() } } })
  assert.equal(shown.state, 'needs_data')
  assert.equal(shown.stage, 'choose')
  assert.match(shown.hint, /停在这里/)
  assert.deepEqual(shown.schema, CHOICES_SCHEMA)
  assert.equal(shown.candidates[0].options[1].footprint, 'SOP-8')
  assert.match(await readFile(join(dir, 'wish', 'core-candidates.md'), 'utf8'), /\| TP4056 \| C16581 \| 某厂 \| SOP-8 \| Extended Part \| {2}\| 1A 线性充电.*\| 是 \|/)
  assert.equal((await readContract(dir)).gates.core, undefined, '给了候选不算过')

  // 没交数据再 run：还是停在等用户选，不用重交候选。
  assert.equal((await runWish({ project_dir: dir, runners })).stage, 'choose')

  const both = await runWish({ project_dir: dir, runners, data: { core: { candidates: candidates(), choices: [] } } })
  assert.match(both.rejected[0], /一次只交 candidates 或 choices 中的一样/)

  const bad = await runWish({ project_dir: dir, runners, data: { core: { choices: [
    { block: '充电', role: '充电管理芯片', lcsc: 'C7593', approved_by: '用这个' },
    { block: '充电', role: '升压芯片', lcsc: 'C1', approved_by: '用这个' },
  ] } } })
  const text = bad.rejected.join('\n')
  assert.match(text, /C7593 不在 充电 \/ 充电管理芯片 的候选里（C16581、C725790）/)
  assert.match(text, /候选里没有 充电 \/ 升压芯片/)
  assert.match(text, /555 振荡 \/ 定时器 还没有选定/)
  const silent = await runWish({ project_dir: dir, runners, data: { core: { choices: [
    { block: '充电', role: '充电管理芯片', lcsc: 'C725790', approved_by: ' ' },
    { block: '555 振荡', role: '定时器', lcsc: 'C7593', approved_by: '555 就用这个' },
  ] } } })
  assert.match(silent.rejected.join('\n'), /approved_by 要写用户同意的原话/)

  const done = await runWish({ project_dir: dir, runners, data: { core: { choices: [
    { block: '充电', role: '充电管理芯片', lcsc: 'C725790', approved_by: '板子小，用 TP4057' },
    { block: '555 振荡', role: '定时器', lcsc: 'C7593', approved_by: '555 就用这个' },
  ] } } })
  assert.equal(done.gate, 'selection')
  assert.match(done.passed[0].note, /2 个核心器件由用户选定，其中 1 个不是推荐项/)
  const saved = JSON.parse(await readFile(join(dir, 'wish', 'core.json'), 'utf8'))
  assert.deepEqual(saved.parts.map(part => [part.block, part.lcsc, part.recommended, part.approvedBy]), [['充电', 'C725790', false, '板子小，用 TP4057'], ['555 振荡', 'C7593', true, '555 就用这个']])
  assert.match(await readFile(join(dir, 'wish', 'core.md'), 'utf8'), /\| 充电 \| 充电管理芯片 \| TP4057 \| C725790 \| 某厂 \| SOP-8 \| 否 \|.*\| 板子小，用 TP4057 \|/)
})

test('改版后要重新给候选，带上一版的候选和用户当时选的；编辑器连不上时 blocked', async (t) => {
  const dir = await ready(t)
  await runWish({ project_dir: dir, runners, data: { core: { candidates: candidates() } } })
  await runWish({ project_dir: dir, runners, data: { core: { choices: [
    { block: '充电', role: '充电管理芯片', lcsc: 'C16581', approved_by: '都按推荐的来' },
    { block: '555 振荡', role: '定时器', lcsc: 'C7593', approved_by: '都按推荐的来' },
  ] } } })
  await runLedger('revise', { project_dir: dir, reason: '充电电流改成 500mA', affects: ['core', 'selection'] })
  const again = await runWish({ project_dir: dir, runners })
  assert.equal(again.stage, 'candidates')
  const { previous } = await full(dir)
  assert.equal(previous.revision, 1)
  assert.deepEqual(previous.candidates, candidates(), 'previous 和 schema 同形')
  assert.deepEqual(previous.chosen[0], { block: '充电', role: '充电管理芯片', lcsc: 'C16581' })
  const stale = await runWish({ project_dir: dir, runners, data: { core: { choices: [] } } })
  assert.match(stale.rejected[0], /这一版还没有核对过的候选/)

  const offline = { core: createCoreRunner({ library: { async getByLcscIds() { throw new EdaError('没有打开的嘉立创EDA专业版窗口') } } }) }
  const blocked = await runWish({ project_dir: dir, runners: offline, data: { core: { candidates: candidates() } } })
  assert.equal(blocked.state, 'blocked')
  assert.match(blocked.reason, /没有打开的嘉立创EDA专业版窗口/)
})

test('电压限值：预算里有电源轨时每个候选都要写，供电范围和耐压余量对着电源轨核对', async (t) => {
  const dir = await ready(t)
  await writeFile(join(dir, 'wish', 'budget.json'), JSON.stringify({ revision: 1, blocks: [{ name: '充电' }, { name: '555 振荡' }], rails: [
    { name: 'VBUS', min_v: 4.75, max_v: 5.25 }, { name: 'VLAMP', min_v: 2.95, max_v: 4.2 },
  ] }))
  const missing = (await runWish({ project_dir: dir, runners, data: { core: { candidates: candidates() } } })).rejected.join('\n')
  assert.match(missing, /C16581 TP4056） 没写 limits：这个候选接到哪条电源轨（VBUS、VLAMP）/)

  const withLimits = (charger, timer) => {
    const list = candidates()
    list[0].options[0].limits = charger
    list[0].options[1].limits = [{ rail: 'VBUS', kind: 'supply', min_v: 4, max_v: 8, page: 2 }]
    list[1].options[0].limits = timer
    return list
  }
  // 这次 DSH 实跑里返工的两处：555 的最低工作电压高于灯支路最低电压；5.5 V 的保护管挂在最高 5.25 V 的 VBUS 上。
  const bad = (await runWish({ project_dir: dir, runners, data: { core: { candidates: withLimits(
    [{ rail: 'VBUS', kind: 'withstand', max_v: 5.5, page: 1 }],
    [{ rail: 'VLAMP', kind: 'supply', min_v: 4.5, max_v: 16, page: 3 }],
  ) } } })).rejected.join('\n')
  assert.match(bad, /VBUS 最高 5.25 V，是额定 5.5 V 的 95.5%，超过 80%（手册第 1 页）.*不低于 6.57 V/)
  assert.match(bad, /VLAMP 最低 2.95 V，低于这个器件的最低工作电压 4.5 V（手册第 3 页）/)

  const shape = (await runWish({ project_dir: dir, runners, data: { core: { candidates: withLimits(
    [{ rail: 'VIN', kind: 'supply', min_v: 4, max_v: 8, page: 1 }],
    [],
  ) } } })).rejected.join('\n')
  assert.match(shape, /rail “VIN” 不在系统预算的电源轨里/)
  assert.match(shape, /limits 是空的/)

  const good = await runWish({ project_dir: dir, runners, data: { core: { candidates: withLimits(
    [{ rail: 'VBUS', kind: 'supply', min_v: 4, max_v: 8, page: 1 }, { rail: 'VLAMP', kind: 'withstand', max_v: 7, page: 1 }],
    [{ rail: 'VLAMP', kind: 'supply', min_v: 2, max_v: 15, page: 3 }],
  ) } } })
  assert.equal(good.stage, 'choose')
  assert.equal(good.candidates[0].options[0].limits, 'VBUS 供电 4~8 V（p.1）；VLAMP 耐压 7 V（p.1）')
  assert.match(await readFile(join(dir, 'wish', 'core-candidates.md'), 'utf8'), /\| VLAMP 供电 2~15 V（p.3） \|/)

  // 保护管写工作电压：不超过就行，不留 20%；库里不是保护管的不能这么写。
  const vbus = new Map([['VBUS', { min_v: 4.75, max_v: 5.25 }]])
  const standoff = max => limitProblems({ limits: [{ rail: 'VBUS', kind: 'standoff', max_v: max, page: 2 }] }, vbus, 'x')
  assert.deepEqual(standoff(6), [])
  assert.match(standoff(5)[0], /超过保护管的工作电压 5 V/)
  const fake = (await runWish({ project_dir: await (async () => { const other = await ready(t); await writeFile(join(other, 'wish', 'budget.json'), await readFile(join(dir, 'wish', 'budget.json'))); return other })(), runners, data: { core: { candidates: withLimits(
    [{ rail: 'VBUS', kind: 'standoff', max_v: 6, page: 1 }], [{ rail: 'VLAMP', kind: 'supply', min_v: 2, max_v: 15, page: 3 }],
  ) } } })).rejected.join('\n')
  assert.match(fake, /standoff 只用于瞬态抑制管、静电保护管/)

  // 预算里没写电源轨（豁免了预算，或老工程）时不查
  assert.deepEqual(limitProblems({ lcsc: 'C1', mpn: 'X', reason: 'x' }, undefined, 'x'), [])
  // 手册没给最低工作电压（线性稳压的输入）：不写 min_v，只核对上限
  const rails = new Map([['VBUS', { min_v: 4.5, max_v: 5.25 }]])
  assert.deepEqual(limitProblems({ limits: [{ rail: 'VBUS', kind: 'supply', max_v: 12, page: 2 }] }, rails, 'x'), [])
  assert.match(limitProblems({ limits: [{ rail: 'VBUS', kind: 'supply', max_v: 5, page: 2 }] }, rails, 'x')[0], /VBUS 最高 5.25 V，高于这个器件的最高工作电压 5 V/)
  assert.deepEqual(limitProblems({ limits: [], no_limit: '纯机械件，不接电' }, new Map([['VBUS', { min_v: 4.75, max_v: 5.25 }]]), 'x'), [])
})

test('候选在库里的符号引脚共用编号、封装丝印太细时退回，不给用户看', async (t) => {
  const dir = await ready(t)
  const asked = []
  const withPackages = { ...library, async packages(ids) { asked.push(ids); return { C16581: { pins: ['1', '2', '0', '0', '0', '0'], silk: [10, 10] }, C725790: { pins: ['1', '2'], silk: [3.937, 3.937, 5.1181, 5.906] }, C7593: { pinsError: '读不到', silk: [6] } } } }
  const result = await runWish({ project_dir: dir, runners: { core: createCoreRunner({ library: withPackages }) }, data: { core: { candidates: candidates() } } })
  assert.equal(result.stage, 'candidates')
  const text = result.rejected.join('\n')
  assert.match(text, /候选 C16581 TP4056：库里的符号有引脚共用编号（4 个引脚都叫 0）/)
  assert.match(text, /候选 C725790 TP4057：库里的封装丝印太细（2 段 0.1 mm、1 段 0.13 mm，下限 0.15 mm）/)
  assert.equal(result.rejected.length, 2, '5.906 mil 就是 0.15 mm，不算细；读不到的不拦')
  assert.deepEqual(asked, [['C16581', 'C725790', 'C7593']])
})
