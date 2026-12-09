import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { EdaError } from '../src/eda.js'
import { CIRCUIT_SCHEMA, checkCircuit, compareNetlist, createErcRunner, createNetlistRunner, inferNetKind, planDrawing } from '../src/gates/schematic.js'
import { pageGeometry } from '../src/layout.js'
import { placedShape, planSchematic, traceNets } from '../src/schematic-plan.js'
import { guarded } from '../src/eda-schematic.js'
import { readContract, runLedger } from '../src/ledger.js'
import { runWish } from '../src/run.js'

// 引脚和外形取自 V4.1.126 系统库的真实符号。
const SYMBOLS = {
  C7593: {
    deviceName: 'NE555DR_C7593',
    libraryUuid: 'lib',
    bbox: { minX: -40, minY: -50, maxX: 40, maxY: 50 },
    pins: [['8', 'VCC', 'top', -10, 50], ['7', 'DISCH', 'left', -40, 15], ['6', 'THRES', 'left', -40, -15], ['5', 'CONT', 'right', 40, -10],
      ['4', 'RST', 'top', 10, 50], ['3', 'OUT', 'right', 40, 10], ['2', 'TRIG', 'left', -40, 0], ['1', 'GND', 'bottom', 0, -50]]
      .map(([number, name, side, x, y]) => ({ number, name, side, x, y })),
  },
  C25744: {
    deviceName: '0402WGF1002TCE',
    libraryUuid: 'lib',
    bbox: { minX: -20, minY: -4, maxX: 20, maxY: 4 },
    pins: [{ number: '2', name: '2', side: 'right', x: 20, y: 0 }, { number: '1', name: '1', side: 'left', x: -20, y: 0 }],
  },
}

const SELECTION = {
  revision: 1,
  parts: [
    { block: '555 振荡', role: '定时器', lcsc: 'C7593', mpn: 'NE555DR', qty: 1, constraints: ['F1'], basis: 'x', library: { mpn: 'NE555DR' } },
    { block: '555 振荡', role: '定时电阻', lcsc: 'C25744', mpn: '0402WGF1002TCE', qty: 1, value: '10kΩ', constraints: ['F1'], basis: 'x', library: { mpn: '0402WGF1002TCE' } },
    { block: 'LED', role: '限流电阻', lcsc: 'C25744', mpn: '0402WGF1002TCE', qty: 1, value: '10kΩ', constraints: ['F1'], basis: 'x', library: { mpn: '0402WGF1002TCE' } },
  ],
}

const CIRCUIT = {
  components: [{ ref: 'U1', lcsc: 'C7593' }, { ref: 'R1', lcsc: 'C25744', rotation: 90 }, { ref: 'R2', lcsc: 'C25744', dnp: true }],
  blocks: [
    { name: '555 自激振荡', notes: ['R1 定时'], formulas: ['f = 1.44 / ((R1 + 2R2) C)'], rows: [['R1'], ['U1']] },
    { name: '输出', rows: [['R2']] },
  ],
  nets: [
    { name: 'vbat', pins: ['U1.8', 'U1.4', 'R1.1'] },
    { name: 'TH', pins: ['U1.7', 'U1.6', 'U1.2', 'R1.2'] },
    { name: 'GND', pins: ['U1.1', 'R2.2'] },
    { name: 'OUT', pins: ['U1.3', 'R2.1'] },
  ],
  no_connect: ['U1.5'],
}

const parts = () => {
  const map = new Map()
  for (const row of SELECTION.parts) {
    const part = map.get(row.lcsc) ?? { lcsc: row.lcsc, mpn: row.mpn, qty: 0, roles: [], block: row.block }
    part.qty += row.qty
    map.set(row.lcsc, part)
  }
  return map
}

/** 假编辑器：按 plan 生成网表，可以注入 DRC 结果和错误。 */
function fakeEditor({ drc = [], error, netlistOverride, tag = 'id' } = {}) {
  const calls = { symbols: 0, draw: [], netlist: 0 }
  let last
  return {
    calls,
    async symbols(lcscs) {
      calls.symbols += 1
      return Object.fromEntries(lcscs.filter(id => SYMBOLS[id]).map(id => [id, SYMBOLS[id]]))
    },
    async draw(projectDir, plan) {
      calls.draw.push(plan)
      const { pins } = traceNets(plan)
      last = plan.components.map(c => ({
        ref: c.ref,
        lcsc: Object.keys(SYMBOLS).find(id => SYMBOLS[id].deviceName === c.name),
        pins: Object.fromEntries(Object.keys(c.pins).map(number => [number, pins[`${c.ref}.${number}`]])),
      }))
      const n = calls.draw.length
      const created = {
        components: Object.fromEntries(plan.components.map(c => [c.ref, `${c.ref}-${tag}${n}`])),
        wires: plan.wires.map((_, i) => `w${n}-${i}`),
        labels: plan.labels.map((_, i) => `l${n}-${i}`),
        flags: plan.flags.map((_, i) => `f${n}-${i}`),
        texts: plan.texts.map((_, i) => `t${n}-${i}`),
        frames: plan.frames.map((_, i) => `r${n}-${i}`),
      }
      return { project: { projectUuid: 'p1', projectName: 'wishproof-test', sessionId: 's1' }, created, saved: true, drc, netlist: last, png: Buffer.from('png').toString('base64'), ...(error ? { error } : {}) }
    },
    async netlist() {
      calls.netlist += 1
      return netlistOverride ?? last
    },
  }
}

async function ready(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-sch-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await runWish({ project_dir: dir, wish: '做一块 555 呼吸灯板', items: [{ id: 'F1', kind: 'function', source: 'user', text: '555 呼吸灯' }], runners: {} })
  await runLedger('gate', { project_dir: dir, gate: 'selection', status: 'pass', evidence: 'wish/selection.md' })
  await mkdir(join(dir, 'wish'), { recursive: true })
  await writeFile(join(dir, 'wish', 'selection.json'), JSON.stringify(SELECTION))
  return dir
}

/** n 个 555 各成一块的电路，用来试图幅。 */
function manyBlocks(n) {
  const refs = Array.from({ length: n }, (_, i) => `U${i + 1}`)
  return {
    components: refs.map(ref => ({ ref, lcsc: 'C7593' })),
    blocks: refs.map(ref => ({ name: `${ref} 振荡`, notes: ['说明'], formulas: ['f = 1.44 / (R C)'], rows: [[ref]] })),
    nets: [
      { name: 'VBAT', kind: 'power', pins: refs.flatMap(ref => [`${ref}.8`, `${ref}.4`]) },
      { name: 'GND', kind: 'ground', pins: refs.map(ref => `${ref}.1`) },
    ],
    no_connect: refs.flatMap(ref => ['2', '3', '5', '6', '7'].map(pin => `${ref}.${pin}`)),
  }
}

test('整页构图：每块一个框，框连成一片铺满图框、不压标题栏，器件和文字都在框里；A4 放不下换 A3，再放不下退回', () => {
  const overlap = (a, b) => a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY
  for (const [n, size] of [[3, 'A4'], [20, 'A3']]) {
    const { plan, overflow } = planSchematic(manyBlocks(n), SYMBOLS)
    assert.deepEqual(overflow, [])
    assert.equal(plan.page.size, size, `${n} 块用 ${size}`)
    const page = pageGeometry(size)
    const boxes = plan.frames.map(f => ({ minX: f.x, maxX: f.x + f.width, minY: f.y - f.height, maxY: f.y }))
    assert.equal(boxes.length, n)
    for (const [i, box] of boxes.entries()) {
      assert.ok(box.minX >= page.area.minX && box.maxX <= page.area.maxX && box.minY >= page.area.minY && box.maxY <= page.area.maxY, `框 ${i} 出了图框`)
      assert.ok(!overlap(box, page.titleBlock), `框 ${i} 压到标题栏`)
      for (const other of boxes.slice(i + 1)) assert.ok(!overlap(box, other), '框重叠')
      const c = plan.components[i]
      assert.ok(c.x > box.minX && c.x < box.maxX && c.y > box.minY && c.y < box.maxY, `${c.ref} 不在自己的框里`)
    }
    // 铺满：最上一排顶到图框上沿附近，每排最右的框顶到右沿附近。
    assert.ok(Math.max(...boxes.map(b => b.maxY)) >= page.area.maxY - 15)
    assert.ok(Math.max(...boxes.map(b => b.maxX)) >= page.area.maxX - 15)
    // 标题在框右下角右对齐，说明在左上，公式在左下。
    const title = plan.texts.find(t => t.text === 'U1 振荡')
    assert.equal(title.align, 9)
    assert.ok(Math.abs(title.x - boxes[0].maxX) <= 20 && Math.abs(title.y - boxes[0].minY) <= 20)
    assert.ok(plan.texts.find(t => t.text === '说明').y > plan.texts.find(t => t.text.startsWith('f =')).y)
  }
  const { plan, overflow } = planSchematic(manyBlocks(200), SYMBOLS)
  assert.equal(plan, undefined)
  assert.equal(overflow.length, 200)
})

test('连接关系核对：网络名转大写，引脚全部有着落', () => {
  const { problems, circuit } = checkCircuit(CIRCUIT, parts(), SYMBOLS)
  assert.deepEqual(problems, [])
  assert.equal(circuit.nets[0].name, 'VBAT')
  assert.equal(circuit.nets[0].kind, 'power', '没写 kind 时按网络名推断')
  const forced = checkCircuit({ ...CIRCUIT, nets: CIRCUIT.nets.map(net => (net.name === 'TH' ? { ...net, kind: 'power' } : net)) }, parts(), SYMBOLS)
  assert.equal(forced.circuit.nets[1].kind, 'power', '显式写的 kind 优先')
  assert.deepEqual(circuit.no_connect, ['U1.5'])
})

test('连接关系核对：各类错误一次列出', () => {
  const bad = {
    components: [{ ref: 'U1', lcsc: 'C7593' }, { ref: 'U1', lcsc: 'C7593' }, { ref: 'R1', lcsc: 'C25744' }, { ref: 'X1', lcsc: 'C9' }, { ref: 'bad', lcsc: 'C7593' }],
    nets: [
      { name: 'A', pins: ['U1.8', 'U1.9'] },
      { name: 'A', pins: ['U1.7', 'R1.1'] },
      { name: 'B C', pins: ['U1.6', 'R1.2'] },
      { name: 'ONE', pins: ['U1.4'] },
      { name: 'D', pins: ['U1.8', 'R1.2', 'Q1.1', 'R1'] },
      { name: 'E', kind: 'rail', pins: ['U1.3', 'R1.2'] },
      { name: 'F', pins: ['U1.5', 'U1.2'], label: 'x' },
    ],
    extra: 1,
  }
  const text = checkCircuit(bad, parts(), SYMBOLS).problems.join('\n')
  for (const pattern of [/不认识的字段 extra/, /blocks 要按信号从左到右列出功能块/, /位号 U1 重复/, /C9 不在选型表里/, /components\[4\]\.ref/, /C25744（0402WGF1002TCE）选型表里共 2 个，电路里有 1 个/,
    /没有引脚 9/, /网络 A 重复/, /网络名 "B C" 不合法/, /网络 ONE 至少要连两个引脚/, /U1\.8 同时出现在 网络 A 和 网络 D/, /网络 E 的 kind 只能是/, /网络 F 有不认识的字段 label/, /没有器件 Q1/, /"R1" 要写成/, /U1 的引脚 .* 没有接/]) {
    assert.match(text, pattern)
  }
})

test('按网络名推断画法', () => {
  for (const name of ['GND', 'DGND', 'PGND', 'VSS', 'GND_ISO']) assert.equal(inferNetKind(name), 'ground', name)
  assert.equal(inferNetKind('AGND'), 'analog_ground')
  for (const name of ['VCC', 'VDD_3V3', 'VBUS', 'VBAT', 'VIN', 'VSYS', '3V3', '5V', '+12V', '1V8', '3.3V']) assert.equal(inferNetKind(name), 'power', name)
  for (const name of ['TH', 'OUT', 'LED_K', 'PROG', 'V_SENSE', 'SDA']) assert.equal(inferNetKind(name), 'signal', name)
})

test('符号旋转、镜像后的引脚位置与编辑器实测一致', () => {
  // 实测：画布图元接口里 90° 顺时针，镜像在旋转之后。
  assert.deepEqual(placedShape(SYMBOLS.C7593, 90).pins.get('8').at, [50, 10])
  const shape = placedShape(SYMBOLS.C7593, 90, true)
  assert.deepEqual(shape.pins.get('8').at, [-50, 10])
  assert.equal(shape.pins.get('8').side, 'left')
  assert.deepEqual(shape.pins.get('7').at, [-15, 40])
  assert.equal(shape.pins.get('7').side, 'top')
  assert.deepEqual(shape.bbox, { minX: -50, maxX: 50, minY: -40, maxY: 40 })
  assert.deepEqual(placedShape(SYMBOLS.C7593, 270, true).pins.get('8').at, [50, -10])
})

test('画图计划：块内直接连线，跨块放标签，电源和地用符号，连通关系与连接关系一致', () => {
  const { circuit } = checkCircuit(CIRCUIT, parts(), SYMBOLS)
  const { plan, overflow, selfCheck, named, warnings } = planDrawing(circuit, SYMBOLS)
  assert.deepEqual(overflow, [])
  assert.deepEqual(selfCheck, [])
  assert.deepEqual(warnings, [])
  assert.deepEqual(plan.components.map(c => c.ref), ['R1', 'U1', 'R2'])
  assert.equal(plan.components[0].rotation, 90)
  assert.deepEqual(plan.texts.map(t => t.text), ['R1 定时', 'f = 1.44 / ((R1 + 2R2) C)', '555 自激振荡', '输出'])
  assert.equal(plan.frames.length, 2)
  assert.equal(plan.page.size, 'A4')
  assert.equal(plan.components.find(c => c.ref === 'R2').dnp, true)
  // TH 在同一块里直接连线，不放标签；OUT 跨块，两头各一个标签。
  assert.deepEqual(plan.labels.map(l => l.net).sort(), ['OUT', 'OUT'])
  assert.ok(!named.includes('TH'))
  assert.deepEqual([...new Set(plan.flags.map(f => `${f.net}:${f.type}`))].sort(), ['GND:Ground', 'VBAT:Power'])
  // 地符号朝下、电源符号朝上。
  for (const flag of plan.flags) assert.equal(flag.rotation, 0, `${flag.net} 的符号朝向`)
  // 所有坐标落在 5 的格点上，R1 在 U1 上方，说明文字在块下方。
  for (const v of plan.wires.flat(2)) assert.equal(v % 5, 0)
  const at = Object.fromEntries(plan.components.map(c => [c.ref, c]))
  assert.ok(at.R1.y > at.U1.y)
  assert.ok(at.R2.x > at.U1.x, '第二块在右边')
  assert.ok(plan.texts[0].y > at.R1.y, '说明在框内上方')
  assert.deepEqual(plan.noConnect, [{ ref: 'U1', pin: '5' }])
})

test('画图计划：侧挂电阻立在所接引脚的线上方，和芯片共用一个电源符号', () => {
  const beside = { ...CIRCUIT, blocks: [{ ...CIRCUIT.blocks[0], rows: [['R1', 'U1']] }, CIRCUIT.blocks[1]] }
  const { circuit } = checkCircuit(beside, parts(), SYMBOLS)
  const { plan, overflow, selfCheck, warnings } = planDrawing(circuit, SYMBOLS)
  assert.deepEqual(overflow, [])
  assert.deepEqual(selfCheck, [])
  assert.deepEqual(warnings, [])
  const pins = Object.fromEntries(plan.components.map(c => [c.ref, c.pins]))
  // R1 底端接 TH，在 U1 的 TH 引脚里最高的是 7 脚：R1 底端比它高一段出线。
  assert.equal(pins.R1['2'][1], pins.U1['7'][1] + 20)
  assert.ok(pins.R1['2'][0] < pins.U1['7'][0])
  // R1 顶端、U1 的 8 脚和 4 脚都接 VBAT，连成一条线只放一个符号。
  assert.equal(plan.flags.filter(f => f.net === 'VBAT').length, 1)
  // 共用的符号放在横线靠芯片那一端的引脚（4 脚）正上方，成 T 形。
  const vbat = plan.flags.find(f => f.net === 'VBAT')
  assert.equal(vbat.x, pins.U1['4'][0])
  // R1 那一竖直接当 TH 的汇流线：7、2、6 脚水平接到 R1 的 x 上。
  const segs = plan.wires.flat()
  for (const n of ['7', '2', '6']) {
    const [x, y] = pins.U1[n]
    assert.ok(segs.some(([x1, y1, x2, y2]) => y1 === y && y2 === y && Math.min(x1, x2) === pins.R1['2'][0] && Math.max(x1, x2) === x), `U1.${n} 水平接到 R1 那一竖`)
  }
  // U1 的位号、型号文字不压线：1 脚接地线竖着穿过下方，型号放到它右边。
  const u1 = plan.components.find(c => c.ref === 'U1')
  assert.ok(u1.attrs.name[0] > pins.U1['1'][0])
  assert.ok(u1.attrs.designator[1] > u1.y)
})

test('连通关系自检：四根线交成十字时报出来', () => {
  const plan = { components: [], labels: [], flags: [], wires: [[[0, 0, 10, 0], [10, 0, 20, 0], [10, 0, 10, 10], [10, 0, 10, -10]]] }
  assert.match(traceNets(plan).issues.join(), /十字/)
})

test('连通关系自检：线段端点相接才连通，不同网络连在一起时报出来', () => {
  const plan = {
    components: [{ ref: 'R1', pins: { 1: [0, 0], 2: [40, 0] } }, { ref: 'R2', pins: { 1: [100, 0], 2: [140, 0] } }],
    wires: [[40, 0, 100, 0], [0, 0, 0, -20], [140, 0, 160, 0]],
    labels: [{ net: 'A', x: 50, y: 0 }],
    flags: [{ net: 'GND', x: 0, y: -20 }, { net: 'VCC', x: 160, y: 0 }],
  }
  const { pins, issues } = traceNets(plan)
  assert.deepEqual(pins, { 'R1.1': 'GND', 'R1.2': 'A', 'R2.1': 'A', 'R2.2': 'VCC' })
  assert.deepEqual(issues, [])
  const short = traceNets({ ...plan, wires: [plan.wires[0], [[0, 0, 0, -20], [0, -20, 0, -40]], plan.wires[2]], flags: [...plan.flags, { net: 'VCC', x: 0, y: -40 }] })
  assert.match(traceNets({ ...plan, wires: [...plan.wires, [0, -20, 0, -40]] }).issues.join('\n'), /不同导线的端点在 0,-20 相接/)
  assert.match(short.issues.join('\n'), /GND 和 VCC 连在了一起|VCC 和 GND 连在了一起/)
  const wireOnly = traceNets({ ...plan, labels: [] })
  assert.match(wireOnly.pins['R1.2'], /^\$\d+$/, '没有标签的网络自动命名')
})

test('网表对照：缺器件、多器件、换料、断开、短路和该悬空的都报出来', () => {
  const { circuit } = checkCircuit(CIRCUIT, parts(), SYMBOLS)
  const named = { ...circuit, nets: circuit.nets.map(net => ({ ...net, named: net.name !== 'TH' })) }
  const ok = [
    { ref: 'U1', lcsc: 'C7593', pins: { 1: 'GND', 2: '$3', 3: 'OUT', 4: 'vbat', 5: '', 6: '$3', 7: '$3', 8: 'VBAT' } },
    { ref: 'R1', lcsc: 'C25744', pins: { 1: 'VBAT', 2: '$3' } },
    { ref: 'R2', lcsc: 'C25744', pins: { 1: 'OUT', 2: 'GND' } },
  ]
  assert.deepEqual(compareNetlist(named, ok), [], '块内直接连线的网络只看连在一起的引脚，网络名大小写不算差异')
  assert.match(compareNetlist(circuit, ok).join('\n'), /网络 TH 在图上叫 \$3/, '画了标签的网络要对上名字')

  const actual = [
    { ref: 'U1', lcsc: 'C7593', pins: { 1: 'GND', 2: '$3', 3: 'OUT', 4: 'VBAT', 5: 'X', 6: '$3', 7: '$4', 8: 'VBAT' } },
    { ref: 'R1', lcsc: 'C1', pins: { 1: 'VBAT', 2: '' } },
    { ref: 'C9', lcsc: 'C5', pins: { 1: 'OUT' } },
  ]
  const diffs = compareNetlist(named, actual)
  for (const text of ['原理图里没有 R2', '原理图里多了 C9（C5）', 'R1 是 C1，应为 C25744', 'R1.2 悬空，应接 TH', 'U1.5 应悬空，接在了 X']) assert.ok(diffs.includes(text), text)
  assert.match(diffs.join('\n'), /网络 TH 断开了/)
  const shorted = compareNetlist(named, [{ ...ok[0], pins: { ...ok[0].pins, 3: 'GND' } }, ok[1], { ...ok[2], pins: { 1: 'GND', 2: 'GND' } }])
  assert.match(shorted.join('\n'), /网络 GND 和 OUT 连在了一起/)
})

test('erc：先给出各器件的引脚表，交回后画图、登记，netlist 接着对照通过', async (t) => {
  const dir = await ready(t)
  const editor = fakeEditor()
  const runners = { erc: createErcRunner({ editor }), netlist: createNetlistRunner({ editor }) }

  const asked = await runWish({ project_dir: dir, runners })
  assert.equal(asked.state, 'needs_data')
  assert.equal(asked.gate, 'erc')
  assert.deepEqual(asked.schema, CIRCUIT_SCHEMA)
  const r = asked.parts.find(part => part.lcsc === 'C25744')
  assert.equal(r.qty, 2)
  assert.deepEqual(r.pins, [{ number: '2', name: '2', side: 'right' }, { number: '1', name: '1', side: 'left' }])

  const rejected = await runWish({ project_dir: dir, runners, data: { erc: { ...CIRCUIT, no_connect: [] } } })
  assert.match(rejected.rejected.join('\n'), /U1 的引脚 5 没有接/)
  assert.equal(editor.calls.draw.length, 0, '核对不过不画图')

  const result = await runWish({ project_dir: dir, runners, data: { erc: CIRCUIT } })
  assert.equal(result.state, 'blocked')
  assert.equal(result.gate, 'drc')
  const contract = await readContract(dir)
  assert.equal(contract.gates.erc.status, 'pass')
  assert.equal(contract.gates.erc.evidence, 'wish/erc-r1.json')
  assert.equal(contract.gates.netlist.status, 'pass')
  const saved = JSON.parse(await readFile(join(dir, 'wish', 'schematic.json'), 'utf8'))
  assert.deepEqual(saved.created.components, ['R1-id1', 'U1-id1', 'R2-id1'])
  assert.equal(saved.created.texts.length, 4)
  assert.equal(saved.created.frames.length, 2)
  assert.equal(saved.placements.find(p => p.ref === 'R2').dnp, true)
  assert.equal(saved.circuit.nets.find(net => net.name === 'TH').named, false)
  assert.equal(saved.placements[0].rotation, 90)
  assert.equal(saved.project.uuid, 'p1')
  assert.match(await readFile(join(dir, 'wish', 'netlist-check-r1.md'), 'utf8'), /结论：一致/)
  assert.equal((await readFile(join(dir, 'wish', 'schematic-r1.png'), 'utf8')), 'png')
})

test('改版重画：返回上一版连接关系，只删自己上次画的图元', async (t) => {
  const dir = await ready(t)
  const editor = fakeEditor()
  const runners = { erc: createErcRunner({ editor }), netlist: createNetlistRunner({ editor }) }
  await runWish({ project_dir: dir, runners, data: { erc: CIRCUIT } })
  await runLedger('revise', { project_dir: dir, reason: '改接法', affects: ['erc', 'netlist'] })

  const again = await runWish({ project_dir: dir, runners })
  assert.equal(again.previous.revision, 1)
  assert.equal(again.previous.nets[0].name, 'VBAT')
  const { components, blocks, nets, no_connect } = again.previous
  await runWish({ project_dir: dir, runners, data: { erc: { components, blocks, nets: nets.map(({ named, ...net }) => net), no_connect } } })
  const first = editor.calls.draw[0]
  const remove = editor.calls.draw[1].remove
  assert.deepEqual(remove.components, ['R1-id1', 'U1-id1', 'R2-id1'])
  assert.equal(remove.wires.length, first.wires.length)
  assert.equal(remove.labels.length, first.labels.length)
  assert.equal(remove.flags.length, first.flags.length)
  assert.equal(remove.texts.length, 4)
  assert.equal(remove.frames.length, 2)
  assert.deepEqual(editor.calls.draw[0].remove, {}, '第一次画没有要删的')
  assert.equal((await readContract(dir)).gates.erc.revision, 2)
})

test('编辑器检查有违规、画图中途出错时闸门不过；连不上编辑器时报 blocked', async (t) => {
  const dir = await ready(t)
  const violation = { type: 'warn', rule: 'CHECKFLOATPIN', primitives: [{ designator: 'U1', name: '5' }] }
  let runners = { erc: createErcRunner({ editor: fakeEditor({ drc: [violation] }) }) }
  const failed = await runWish({ project_dir: dir, runners, data: { erc: CIRCUIT } })
  assert.equal(failed.state, 'failed')
  assert.match(failed.note, /CHECKFLOATPIN（warn）：U1\.5/)
  assert.ok(JSON.parse(await readFile(join(dir, 'wish', 'erc-r1.json'), 'utf8')).violations.length === 1)

  runners = { erc: createErcRunner({ editor: fakeEditor({ error: '放置 R2：超时', tag: 'broken' }) }) }
  const broken = await runWish({ project_dir: dir, runners, data: { erc: CIRCUIT } })
  assert.equal(broken.state, 'failed')
  assert.match(broken.note, /画图中途出错：放置 R2：超时/)
  // 中途出错：上一版的图元未必删完，记录里保留上一版的 ID，下次重画一起删。
  const kept = JSON.parse(await readFile(join(dir, 'wish', 'schematic.json'), 'utf8')).created.components
  assert.deepEqual(kept.sort(), ['R1-broken1', 'R1-id1', 'R2-broken1', 'R2-id1', 'U1-broken1', 'U1-id1'])

  const offline = { async symbols() { throw new EdaError('没有打开的嘉立创EDA专业版窗口') } }
  const blocked = await runWish({ project_dir: dir, runners: { erc: createErcRunner({ editor: offline }) } })
  assert.equal(blocked.state, 'blocked')
  assert.match(blocked.reason, /没有打开的嘉立创EDA专业版窗口/)
})

test('erc 缺选型结果时 blocked；netlist 网表不一致时不过', async (t) => {
  const dir = await ready(t)
  await rm(join(dir, 'wish', 'selection.json'))
  const blocked = await runWish({ project_dir: dir, runners: { erc: createErcRunner({ editor: fakeEditor() }) } })
  assert.match(blocked.reason, /先过选型闸门/)

  await writeFile(join(dir, 'wish', 'selection.json'), JSON.stringify(SELECTION))
  const wrong = [{ ref: 'U1', lcsc: 'C7593', pins: { 1: 'GND' } }]
  const editor = fakeEditor({ netlistOverride: wrong })
  const failed = await runWish({ project_dir: dir, runners: { erc: createErcRunner({ editor }), netlist: createNetlistRunner({ editor }) }, data: { erc: CIRCUIT } })
  assert.equal(failed.state, 'failed')
  assert.equal(failed.gate, 'netlist')
  assert.match(await readFile(join(dir, 'wish', 'netlist-check-r1.md'), 'utf8'), /原理图里没有 R1/)
})

test('编辑器脚本限时：某次调用卡住就报错，之后的调用一律不再执行', async () => {
  const calls = []
  const eda = {
    sch_PrimitiveComponent: {
      delete: id => { calls.push(`delete ${id}`); return id === 'stuck' ? new Promise(() => {}) : Promise.resolve(true) },
    },
    sch_PrimitiveText: { create: () => { calls.push('text'); return Promise.resolve({}) } },
  }
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
  const code = `const out = [];
await eda.sch_PrimitiveComponent.delete('a');
try { await eda.sch_PrimitiveComponent.delete('stuck'); } catch (e) { out.push(e.message); }
try { await eda.sch_PrimitiveText.create(); } catch (e) { out.push('after: ' + e.message); }
return out;`
  const out = await new AsyncFunction('eda', guarded(code, { op: 50, slow: 50 }))(eda)
  assert.match(out[0], /没有响应（sch_PrimitiveComponent\.delete）/)
  assert.match(out[1], /^after: 编辑器/)
  assert.deepEqual(calls, ['delete a', 'delete stuck'])
})
