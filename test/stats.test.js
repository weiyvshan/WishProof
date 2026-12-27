import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { answerWish, checkWish, runWish } from '../src/run.js'
import { UNRECORDED, countRules, projectStats, ruleOf, statsMarkdown, statsWish } from '../src/stats.js'

async function project(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-stats-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const ITEMS = [
  { id: 'F1', kind: 'function', source: 'user', text: '555 驱动 LED 呼吸' },
  { id: 'MF1', kind: 'manufacturing', role: 'layers', source: 'user', text: '层数', value: '2' },
]

async function logOf(dir) {
  return (await readFile(join(dir, 'wish', 'run-log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
}

test('规则名：同一条检查落在不同器件、坐标、网络上，归到同一个名字', () => {
  const same = list => assert.equal(new Set(list.map(message => ruleOf(message))).size, 1, list.map(message => ruleOf(message)).join(' / '))
  same([
    'tracks[1] 第 4 段（VBUS）从细长焊盘 U1.4 斜着出线：先沿焊盘长轴走出焊盘再拐',
    'tracks[13] 第 8 段（$1N29）从细长焊盘 D2.1 斜着出线：先沿焊盘长轴走出焊盘再拐',
  ])
  same([
    '导线的一端 (150, 518) 悬空：接到引脚或别的线上，或在这里放标签、符号',
    '导线的一端 (990, 330) 悬空：接到引脚或别的线上，或在这里放标签、符号，最近的引脚是 R8.2（距离 10）',
  ])
  same([
    '网络 VBUS：引脚 "C_VCC.1" 要写成“位号.引脚号”，如 U1.8',
    '网络 GND：引脚 "R_CC1.2" 要写成“位号.引脚号”，如 U1.8',
  ])
  same([
    'C1 的取值文字“10µF/25V”压到了 C1',
    'R8 的取值文字“220Ω”压到了 R8',
  ])
  same([
    '规范「引线」：J1.B5（(160, 350)）的引线要顺着引脚方向朝下伸出，引脚上不做拐角：先直着引出一段（至少 5）再拐',
    '规范「引线」：Q1.1（(970, 330)）的引线要顺着引脚方向朝左伸出，引脚上不做拐角：先直着引出一段（至少 5）再拐',
  ])
})

test('规则名：不同的检查不混在一起，规范条目名留在前面，字段名留着', () => {
  assert.notEqual(ruleOf('C1 的位号文字压到了 C1'), ruleOf('C1 的取值文字“10µF/25V”压到了 C1'))
  assert.notEqual(ruleOf('$1N29 在第 1 层 (1125.1, 624) 处两段线夹角小于 90°（锐角藏药水）'), ruleOf('VBUS 在第 1 层 (300, 420) 处是 90° 直角拐弯，改成两个 45° 的倒角'))
  assert.match(ruleOf('规范「连线」：导线 (710, 400)～(690, 400) 和 (700, 420)～(700, 395) 在 (700, 400) 交叉：重新摆放让线绕开'), /^规范「连线」 /)
  assert.match(ruleOf('pins[6].signal 没有写'), /pins signal/)
  assert.equal(typeof ruleOf(42), 'string')
  assert.notEqual(ruleOf('U1'), '')
})

test('规则名：功能块名不把一条规则分成几条，有预算里的块名时按块名去，没有时按固定说法去', () => {
  const a = '555 振荡 的公式“f = 1.44/((100k+2×240k)×10µ) ≈ 0.25Hz”和 GND 符号（(850, 275)）重叠'
  const b = 'Type-C 充电接口 的公式“I = 1100/R”和 GND 符号（(165, 275)）重叠'
  assert.equal(ruleOf(a), ruleOf(b))
  assert.equal(ruleOf(a, ['555 振荡']), ruleOf(b, ['Type-C 充电接口']))
  assert.equal(
    ruleOf('规范「框」：R10 的位号文字不在 ESP32 模组 的框里（框边留 15）'),
    ruleOf('规范「框」：C4 的位号文字不在 555 振荡 的框里（框边留 15）'),
  )
  assert.notEqual(
    ruleOf('规范「框」：R10 的位号文字不在 ESP32 模组 的框里（框边留 15）'),
    ruleOf('规范「框」：R6 超出了 呼吸灯淡入淡出 框里的区域 x 935～1125、y 235～630（框边留 15）'),
  )
})

test('规则名：网络名是小写或中文时，不按网络分成几条', () => {
  for (const say of [
    net => `${net} 在第 1 层 (520, 762.4) 处是 90° 直角拐弯，改成两个 45° 的倒角`,
    net => `${net} 在第 2 层 (520, 762.4) 处两段线夹角小于 90°（锐角藏药水）`,
    net => `网络 ${net} 没布通，分成 2 片：R1.1 ｜ U1.3`,
    net => `电源网络 ${net} 没有给最大电流：在 currents 里写上 {"amps", "from"}，线宽才能核对`,
    net => `currents 里的网络 ${net} 不在原理图里`,
    net => `currents.${net} 要写成 {"amps": 最大电流（A）, "from": "契约里写着这个电流的约束编号"}`,
    net => `U1 的电源 ${net}：最近的去耦电容 C3 离 U1.5 有 300 mil，超过 118 mil`,
    net => `U1 是开关电源芯片，它的电源 ${net} 只在另一面有电容（C3）：至少一颗要和 U1 放同一面`,
  ]) {
    assert.deepEqual(new Set(['sda', 'led_r', '电机A+', '$1N29'].map(net => ruleOf(say(net)))), new Set([ruleOf(say('VBUS'))]), say('sda'))
  }
})

test('countRules：按条数从多到少', () => {
  const counts = countRules(['C1 的位号文字压到了 C1', 'R1 的坐标 (3, 7) 不在 5 的格点上', 'C2 的位号文字压到了 C2'])
  assert.deepEqual(Object.values(counts), [2, 1])
})

test('运行记录：预检和正式交被退回时都记下按规则的条数；设了环境变量时带上宿主和模型', async (t) => {
  const dir = await project(t)
  process.env.WISHPROOF_HOST = 'test-host'
  process.env.WISHPROOF_MODEL = 'test-model'
  t.after(() => { delete process.env.WISHPROOF_HOST; delete process.env.WISHPROOF_MODEL })
  const rejected = ['C1 的位号文字压到了 C1', 'C2 的位号文字压到了 C2', '导线的一端 (150, 518) 悬空：接到引脚或别的线上']
  const budget = Object.assign(async ({ data, check }) => {
    if (data === undefined) return { needs: { instructions: '交预算', schema: {} } }
    if (data.ok !== true) return { needs: { instructions: '交预算', schema: {}, rejected } }
    return check ? { checked: {} } : { status: 'pass', evidence: 'wish/budget.md' }
  }, { check: true })
  const runners = { budget }
  await runWish({ project_dir: dir, wish: '做一块 555 呼吸灯板', items: ITEMS, runners })
  await checkWish({ project_dir: dir, data: { budget: { ok: false } }, runners })
  await runWish({ project_dir: dir, data: { budget: { ok: false } }, runners })
  await checkWish({ project_dir: dir, data: { budget: { ok: true } }, runners })
  await runWish({ project_dir: dir, data: { budget: { ok: true } }, runners })

  const entries = (await logOf(dir)).filter(entry => entry.stage === 'budget')
  const [checked, returned] = entries.filter(entry => entry.rules !== undefined)
  assert.equal(checked.check, true)
  assert.equal(checked.rejected, 3, '预检的记录里 rejected 仍是条数')
  assert.deepEqual(Object.values(checked.rules), [2, 1])
  assert.deepEqual(returned.rejected, rejected, '正式交被退回的记录里 rejected 仍是原文')
  assert.deepEqual(returned.rules, checked.rules)
  for (const entry of entries) assert.deepEqual([entry.host, entry.model], ['test-host', 'test-model'])
  assert.equal(entries.filter(entry => entry.rules !== undefined).length, 2, '没有问题的记录不带 rules')

  const stats = await projectStats(dir)
  assert.deepEqual(stats.hosts, ['test-host'])
  assert.deepEqual(stats.models, ['test-model'])
  const gate = stats.gates.budget
  assert.deepEqual([gate.checks, gate.checks_rejected, gate.runs_rejected, gate.passed, gate.failed, gate.problems], [2, 1, 1, 1, 0, 6])
  assert.deepEqual(Object.values(gate.rules), [4, 2])
})

test('统计：旧记录里只有条数的预检归到“没记规则”，有原文的现算；停顿不计入耗时；几个工程能合计', async (t) => {
  const dir = await project(t)
  const other = await project(t)
  await mkdir(join(dir, 'wish'), { recursive: true })
  const lines = [
    { at: '2026-12-18T10:00:00.000Z', stage: 'erc', requested: true },
    { at: '2026-12-18T10:01:00.000Z', stage: 'erc', check: true, ok: false, rejected: 4 },
    { at: '2026-12-18T10:02:00.000Z', stage: 'erc', ok: false, rejected: ['C1 的位号文字压到了 C1', 'C2 的位号文字压到了 C2'] },
    { at: '2026-12-18T10:03:00.000Z', stage: 'erc', check: true, ok: true },
    { at: '2026-12-19T08:00:00.000Z', stage: 'erc', status: 'pass', evidence: 'wish/erc-r1.json' },
    { at: '2026-12-19T08:00:05.000Z', stage: 'netlist', status: 'fail', evidence: 'wish/netlist-check-r1.md' },
    { at: '2026-12-19T08:00:06.000Z', stage: 'answer', confirmed: ['M1'] },
  ]
  await writeFile(join(dir, 'wish', 'run-log.jsonl'), `${lines.map(line => JSON.stringify(line)).join('\n')}\n不完整的一行`, 'utf8')

  const stats = await projectStats(dir)
  assert.equal(stats.entries, 7)
  assert.deepEqual(Object.keys(stats.gates), ['erc', 'netlist'])
  const erc = stats.gates.erc
  assert.deepEqual([erc.checks, erc.checks_rejected, erc.runs_rejected, erc.passed, erc.problems], [2, 1, 1, 1, 6])
  assert.equal(erc.rules[UNRECORDED], 4)
  assert.equal(erc.rules[ruleOf('C1 的位号文字压到了 C1')], 2)
  assert.equal(erc.active_s, 180, '隔夜的那一段不算')
  assert.deepEqual(stats.idle, { gaps: 1, seconds: 79020 })
  assert.equal(stats.gates.netlist.failed, 1)

  const all = await statsWish({ dirs: [dir, dir, other], top: 1 })
  assert.equal(all.projects[2].missing, true)
  assert.equal(all.total.erc.problems, 12)
  assert.deepEqual(all.total.erc.rules, { [UNRECORDED]: 8 }, 'top 只留条数最多的几条')
  const text = statsMarkdown(all)
  assert.match(text, /合计（2 个工程）/)
  assert.match(text, /\| erc \| 1\/2 \| 1 \| 1 \| 0 \| 6 \| 3 分 \|/)
  assert.match(text, /没有运行记录/)
})
