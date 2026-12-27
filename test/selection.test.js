import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { EdaError, normalizeDevice } from '../src/eda.js'
import { SELECTION_SCHEMA, createSelectionRunner, sameMpn } from '../src/gates/selection.js'
import { readContract, runLedger } from '../src/ledger.js'
import { runWish } from '../src/run.js'

// 字段形状取自 V4.1.126 上 lib_Device.getByLcscIds 的真实返回。
function raw(lcsc, mpn, { designator = 'U?', name = '', value, partClass = 'Extended Part' } = {}) {
  return {
    name: `${mpn}_${lcsc}`,
    otherProperty: {
      'LCSC Part Name': name,
      'Supplier Part': lcsc,
      Manufacturer: '某厂',
      'Manufacturer Part': mpn,
      'Supplier Footprint': 'SOIC-8',
      'JLCPCB Part Class': partClass,
      Datasheet: 'https://example.com/x.pdf',
      Designator: designator,
      ...(value !== undefined ? { Value: value } : {}),
    },
  }
}

const DEVICES = [
  raw('C7593', 'NE555DR', { name: '精密定时器' }),
  raw('C25744', '0402WGF1002TCE', { designator: 'R?', name: '厚膜电阻 10kΩ ±1%', value: '10kΩ', partClass: 'Basic Part' }),
  raw('C16581', 'TP4056', { name: '锂电池充电芯片' }),
  raw('C165948', 'TYPE-C-31-M-12', { designator: 'USBC?', name: 'Type-C 母座' }),
  raw('C2286', 'KT-0603R', { designator: 'LED?', name: 'LED 红色' }),
  raw('C8678', 'SS34', { designator: 'D?', name: '肖特基二极管' }),
  raw('C111', 'OLD123', { name: 'OLD123 停产' }),
  raw('C9900001234', 'FAKE1', { name: '社区器件' }),
].map(normalizeDevice)

function fakeLibrary(devices = DEVICES) {
  const calls = []
  return {
    calls,
    async getByLcscIds(ids) {
      calls.push(ids)
      return devices.filter(device => ids.includes(device.lcsc))
    },
  }
}

async function project(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-sel-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const ITEMS = [
  { id: 'F1', kind: 'function', source: 'user', text: '555 驱动 LED 呼吸' },
  { id: 'E1', kind: 'electrical', source: 'user', text: '单节锂电池供电', value: '3.0~4.2V' },
  { id: 'I1', kind: 'interface', source: 'user', text: 'Type-C 充电' },
  { id: 'C1', kind: 'cost', source: 'user', text: '物料成本', value: '< 10 元' },
]

/** 建好契约、确认完假设，系统预算和核心器件两步算过了，停在 selection。 */
async function ready(t) {
  const dir = await project(t)
  await runWish({ project_dir: dir, wish: '做一块锂电池供电的 555 呼吸灯板，要能 Type-C 充电', items: ITEMS, runners: {} })
  for (const gate of ['budget', 'core']) await runLedger('gate', { project_dir: dir, gate, status: 'pass', evidence: `wish/${gate}.md`, by: 'program' })
  return dir
}

async function datasheet(dir, name) {
  await mkdir(join(dir, 'datasheets'), { recursive: true })
  await writeFile(join(dir, 'datasheets', name), '%PDF-1.4\n...\n%%EOF\n')
  return `datasheets/${name}`
}

async function goodParts(dir) {
  return [
    { block: '555 振荡', role: '定时器', lcsc: 'C7593', mpn: 'NE555DR', qty: 1, constraints: ['F1', 'E1'], basis: '4.5V 起工作，单节锂电池需升压或选 CMOS 版', datasheet: { file: await datasheet(dir, 'NE555DR.pdf'), pages: 'p.11' } },
    { block: '555 振荡', role: '定时电阻 RA', lcsc: 'C25744', mpn: '0402WGF1002TCE', qty: 1, value: '10kΩ', constraints: ['F1'], basis: '按手册 f=1.44/((RA+2RB)C) 取值' },
    { block: '充电', role: '充电管理芯片', lcsc: 'C16581', mpn: 'TP4056', qty: 1, constraints: ['E1', 'I1'], basis: '单节锂电池 4.2V 恒压充电', datasheet: { file: await datasheet(dir, 'TP4056.pdf'), pages: 'p.1, p.6' } },
    { block: '充电', role: 'Type-C 母座', lcsc: 'C165948', mpn: 'TYPE-C-31-M-12', qty: 1, constraints: ['I1'], basis: '16P 母座，带 CC 脚' },
    { block: 'LED', role: '指示灯', lcsc: 'C2286', mpn: 'KT-0603R', qty: 1, constraints: ['F1'], basis: '红色 0603' },
    { block: '充电', role: '防反二极管', lcsc: 'C8678', mpn: 'SS34', qty: 1, constraints: ['E1'], basis: '3A 肖特基' },
  ]
}

test('没交选型时返回说明和 schema，不碰器件库', async (t) => {
  const dir = await ready(t)
  const library = fakeLibrary()
  const result = await runWish({ project_dir: dir, runners: { selection: createSelectionRunner({ library }) } })
  assert.equal(result.state, 'needs_data')
  assert.equal(result.gate, 'selection')
  assert.deepEqual(result.schema, SELECTION_SCHEMA)
  assert.match(result.instructions, /C 编号/)
  assert.equal(result.previous, undefined)
  assert.equal(library.calls.length, 0)
})

test('结构和约束不对时退回，不查器件库', async (t) => {
  const dir = await ready(t)
  const library = fakeLibrary()
  const runners = { selection: createSelectionRunner({ library }) }

  const bad = await runWish({ project_dir: dir, runners, data: { selection: { parts: [{ block: 'x', lcsc: '7593', qty: 0, constraints: [], extra: 1 }] } } })
  assert.equal(bad.state, 'needs_data')
  const text = bad.rejected.join('\n')
  for (const word of ['role', 'mpn', 'basis', 'lcsc', 'qty', 'constraints', 'extra']) assert.match(text, new RegExp(word))

  const parts = (await goodParts(dir)).filter(part => part.lcsc !== 'C165948' && part.lcsc !== 'C16581')
  parts[0] = { ...parts[0], constraints: ['F1', 'E9'] }
  const uncovered = await runWish({ project_dir: dir, runners, data: { selection: { parts } } })
  assert.match(uncovered.rejected.join('\n'), /E9 不存在/)
  assert.match(uncovered.rejected.join('\n'), /I1（Type-C 充电）没有任何器件落实/)
  assert.equal(library.calls.length, 0)
  assert.equal((await readContract(dir)).gates.selection, undefined, '退回不登记闸门')
})

test('器件库核对：编号不存在、型号不符、停产、社区器件、芯片缺手册都一次列出', async (t) => {
  const dir = await ready(t)
  const runners = { selection: createSelectionRunner({ library: fakeLibrary() }) }
  const parts = await goodParts(dir)
  parts[0] = { ...parts[0], datasheet: undefined }
  parts[1] = { ...parts[1], mpn: '0603WAF1002T5E' }
  parts[2] = { ...parts[2], datasheet: { file: '../outside.pdf', pages: 'p.1' } }
  parts.push(
    { block: 'x', role: '不存在', lcsc: 'C1', mpn: 'NOPE', qty: 1, constraints: ['F1'], basis: 'x' },
    { block: 'x', role: '停产', lcsc: 'C111', mpn: 'OLD123', qty: 1, constraints: ['F1'], basis: 'x', datasheet: { file: 'datasheets/NE555DR.pdf', pages: 'p.1' } },
    { block: 'x', role: '社区', lcsc: 'C9900001234', mpn: 'FAKE1', qty: 1, constraints: ['F1'], basis: 'x', datasheet: { file: 'datasheets/missing.pdf', pages: 'p.1' } },
  )
  const result = await runWish({ project_dir: dir, runners, data: { selection: { parts } } })
  assert.equal(result.state, 'needs_data')
  const text = result.rejected.join('\n')
  assert.match(text, /C7593 NE555DR）：位号前缀是 U，要附数据手册/)
  assert.match(text, /型号对不上，库里这个编号是 0402WGF1002TCE/)
  assert.match(text, /手册要放在工程目录里/)
  assert.match(text, /C1 NOPE）：嘉立创系统器件库里没有这个 C 编号/)
  assert.match(text, /已停产/)
  assert.match(text, /社区器件/)
  assert.match(text, /找不到手册文件 datasheets\/missing.pdf/)
})

test('库里的符号引脚共用编号、封装丝印太细的器件在选型时退回', async (t) => {
  const dir = await ready(t)
  const library = { ...fakeLibrary(), async packages() { return { C165948: { pins: ['A5', 'B5', '0', '0'], silk: [10] }, C8678: { pins: ['1', '2'], silk: [3.937] } } } }
  const result = await runWish({ project_dir: dir, runners: { selection: createSelectionRunner({ library }) }, data: { selection: { parts: await goodParts(dir) } } })
  assert.equal(result.state, 'needs_data')
  const text = result.rejected.join('\n')
  assert.match(text, /C165948 TYPE-C-31-M-12）：库里的符号有引脚共用编号（2 个引脚都叫 0）.*正式画图会失败/)
  assert.match(text, /C8678 SS34）：库里的封装丝印太细（1 段 0.1 mm，下限 0.15 mm）/)
})

test('选型核对通过：写选型表、登记闸门，接着停在下一个闸门', async (t) => {
  const dir = await ready(t)
  const library = fakeLibrary()
  const runners = { selection: createSelectionRunner({ library }) }
  const result = await runWish({ project_dir: dir, runners, data: { selection: { parts: await goodParts(dir) } } })
  assert.equal(result.state, 'blocked')
  assert.equal(result.gate, 'erc')
  assert.equal(library.calls.length, 1, '一次查完全部 C 编号')

  const contract = await readContract(dir)
  assert.equal(contract.gates.selection.status, 'pass')
  assert.equal(contract.gates.selection.evidence, 'wish/selection.md')
  assert.match(contract.gates.selection.note, /库存和价格未核对/)
  assert.match(contract.gates.selection.note, /2 项关键器件未按手册核对/)

  const md = await readFile(join(dir, 'wish', 'selection.md'), 'utf8')
  assert.match(md, /库存和价格未核对/)
  assert.match(md, /\| 555 振荡 \| 定时器 \| NE555DR \| C7593 \|/)
  assert.match(md, /## 未按手册核对\n\n- Type-C 母座：TYPE-C-31-M-12（C165948，位号前缀 USBC）\n- 防反二极管：SS34/)
  assert.ok(!/未按手册核对[\s\S]*KT-0603R/.test(md), 'LED 不算关键器件')
  assert.match(md, /C1 物料成本（< 10 元）：价格读不到/)
  const saved = JSON.parse(await readFile(join(dir, 'wish', 'selection.json'), 'utf8'))
  assert.equal(saved.revision, 1)
  assert.equal(saved.parts[1].library.partClass, 'Basic Part')

  const log = (await readFile(join(dir, 'wish', 'run-log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.ok(log.some(entry => entry.stage === 'selection' && entry.status === 'pass'))
})

test('改版后选型失效，返回上一版选型供增量修改，可原样重交', async (t) => {
  const dir = await ready(t)
  const runners = { selection: createSelectionRunner({ library: fakeLibrary() }) }
  await runWish({ project_dir: dir, runners, data: { selection: { parts: await goodParts(dir) } } })
  await runLedger('revise', { project_dir: dir, reason: '加一个按键', affects: ['selection'], keep_approved_by: '预算不用重做', items: [{ id: 'F2', kind: 'function', source: 'user', text: '按键开关' }] })
  await runLedger('lock', { project_dir: dir, ids: ['F2'] })

  const again = await runWish({ project_dir: dir, runners })
  assert.equal(again.state, 'needs_data')
  assert.equal(again.previous.revision, 1)
  assert.equal(again.previous.parts[0].library, undefined, 'previous 和 schema 同形')

  const same = await runWish({ project_dir: dir, runners, data: { selection: { parts: again.previous.parts } } })
  assert.match(same.rejected.join('\n'), /F2（按键开关）没有任何器件落实/)
})

test('编辑器连不上时报 blocked，不登记闸门', async (t) => {
  const dir = await ready(t)
  const library = { async getByLcscIds() { throw new EdaError('没有打开的嘉立创EDA专业版窗口') } }
  const result = await runWish({ project_dir: dir, runners: { selection: createSelectionRunner({ library }) }, data: { selection: { parts: await goodParts(dir) } } })
  assert.equal(result.state, 'blocked')
  assert.equal(result.gate, 'selection')
  assert.match(result.reason, /没有打开的嘉立创EDA专业版窗口/)
  assert.equal((await readContract(dir)).gates.selection, undefined)
})

test('数据只交给下一个闸门', async (t) => {
  const dir = await ready(t)
  await assert.rejects(runWish({ project_dir: dir, runners: {}, data: { drc: {} } }), { code: 'BAD_ARGS' })
  await assert.rejects(runWish({ project_dir: dir, runners: {}, data: { nope: {} } }), { code: 'BAD_ARGS' })
  await assert.rejects(runWish({ project_dir: dir, runners: {}, data: [] }), { code: 'BAD_ARGS' })
})

test('型号比较容许包装后缀，不容许不同型号', () => {
  assert.ok(sameMpn('NE555DR', 'NE555DR'))
  assert.ok(sameMpn('TP4056', 'TP4056-42-ESOP8'))
  assert.ok(sameMpn('ne555-dr', 'NE555DR'))
  assert.ok(!sameMpn('NE555DR', 'LM358DR'))
  assert.ok(!sameMpn('NE5', 'NE555DR'), '太短的前缀不算')
  assert.ok(!sameMpn('', 'NE555DR'))
})

test('器件库字段整理：位号前缀决定是否关键、是否要手册', () => {
  const [chip, resistor, , connector, led, diode, old, community] = DEVICES
  assert.deepEqual([chip.designator, chip.key, chip.needsDatasheet], ['U', true, true])
  assert.deepEqual([resistor.designator, resistor.key, resistor.value], ['R', false, '10kΩ'])
  assert.deepEqual([connector.key, connector.needsDatasheet], [true, false])
  assert.equal(led.key, false)
  assert.deepEqual([diode.key, diode.needsDatasheet], [true, false])
  assert.deepEqual(old.flags, ['discontinued'])
  assert.deepEqual(community.flags, ['community'])
  assert.equal(chip.footprint, 'SOIC-8')
})

test('对照系统预算和用户选定的核心器件：模块名要在预算里，选定的要用上，芯片不能自己换', async (t) => {
  const dir = await ready(t)
  await writeFile(join(dir, 'wish', 'budget.json'), JSON.stringify({ revision: 1, blocks: [{ name: '555 振荡' }, { name: '充电' }] }))
  await writeFile(join(dir, 'wish', 'core.json'), JSON.stringify({ revision: 1, parts: [{ block: '555 振荡', role: '定时器', lcsc: 'C7593', mpn: 'NE555DR' }] }))
  const runners = { selection: createSelectionRunner({ library: fakeLibrary() }) }

  const asked = await runWish({ project_dir: dir, runners })
  assert.deepEqual(asked.modules, ['555 振荡', '充电'])
  assert.deepEqual(asked.core, [{ block: '555 振荡', role: '定时器', lcsc: 'C7593', mpn: 'NE555DR' }])

  const parts = await goodParts(dir)
  const wrongBlock = await runWish({ project_dir: dir, runners, data: { selection: { parts: parts.filter(part => part.lcsc !== 'C7593') } } })
  assert.match(wrongBlock.rejected.join('\n'), /block “LED” 不在系统预算的模块里（555 振荡、充电）/)
  assert.match(wrongBlock.rejected.join('\n'), /用户选定的核心器件没有用上：555 振荡 \/ 定时器 是 NE555DR（C7593）/)

  const inBudget = parts.map(part => (part.block === 'LED' ? { ...part, block: '555 振荡' } : part))
  const swapped = await runWish({ project_dir: dir, runners, data: { selection: { parts: inBudget } } })
  assert.equal(swapped.state, 'needs_data')
  assert.equal(swapped.rejected.length, 1)
  assert.match(swapped.rejected[0], /C16581 TP4056.*芯片和模组要由用户选定.*把 core 登记为 fail/)
  assert.equal((await readContract(dir)).gates.selection, undefined)

  await writeFile(join(dir, 'wish', 'core.json'), JSON.stringify({ revision: 1, parts: [{ block: '555 振荡', role: '定时器', lcsc: 'C7593', mpn: 'NE555DR' }, { block: '充电', role: '充电管理芯片', lcsc: 'C16581', mpn: 'TP4056' }] }))
  const ok = await runWish({ project_dir: dir, runners, data: { selection: { parts: inBudget } } })
  assert.equal((await readContract(dir)).gates.selection.status, 'pass')
  assert.equal(ok.gate, 'erc')
})

test('只用于画板的约束不能当选型的依据', async (t) => {
  const dir = await ready(t)
  await runLedger('revise', { project_dir: dir, reason: 'x', affects: ['selection'], items: [{ id: 'E9', kind: 'electrical', source: 'user', text: '负载', value: '3A', scope: 'drc' }] })
  const parts = await goodParts(dir)
  parts[0].constraints.push('E9')
  const result = await runWish({ project_dir: dir, runners: { selection: createSelectionRunner({ library: fakeLibrary() }) }, data: { selection: { parts } } })
  assert.match(result.rejected.join(), /parts\[0\].*E9 标了只用于画板/u)
})
