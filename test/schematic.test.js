import { stepOrder } from '../src/film.js'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { EdaError } from '../src/eda.js'
import { CONNECTIONS_SCHEMA, DRAWING_SCHEMA, checkCircuit, compareNetlist, createErcRunner, createNetlistRunner, inferNetKind, planDrawing } from '../src/gates/schematic.js'
import { placedShape, traceNets } from '../src/schematic-plan.js'
import { guarded } from '../src/eda-schematic.js'
import { DEFAULT_STYLE_PATH, parseStyle } from '../src/schematic-style.js'
import { readContract, runLedger } from '../src/ledger.js'
import { checkWish, runWish } from '../src/run.js'

delete process.env.WISHPROOF_CAPTURE // 本机关掉了采集也照测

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

// 手工编排的一张图（A4）。坐标都按符号算过：
// U1（555）放在 (200, 500)：8 脚 (190, 550)、4 脚 (210, 550) 朝上，7、2、6 脚 (160, 515/500/485) 朝左，
// 3 脚 (240, 510)、5 脚 (240, 490) 朝右，1 脚 (200, 450) 朝下。R1 竖放在 (140, 545)：1 脚 (140, 565)、2 脚 (140, 525)。
// R2 横放在 (460, 510)：1 脚 (440, 510)、2 脚 (480, 510)。
const CIRCUIT = {
  page: 'A4',
  components: [
    { ref: 'U1', lcsc: 'C7593', x: 200, y: 500, attrs: { designator: [215, 555], name: [205, 440] } },
    { ref: 'R1', lcsc: 'C25744', x: 140, y: 545, rotation: 90, attrs: { designator: [120, 550], name: [110, 535] } },
    { ref: 'R2', lcsc: 'C25744', x: 460, y: 510, dnp: true, attrs: { designator: [450, 520], name: [450, 490] } },
  ],
  blocks: [
    { name: '555 自激振荡', notes: [{ text: 'R1 定时', at: [95, 630] }], formulas: [{ text: 'f = 1.44 / ((R1 + 2R2) C)', at: [95, 385] }], refs: ['R1', 'U1'], frame: [80, 360, 320, 660] },
    { name: '输出', refs: ['R2'], frame: [395, 360, 530, 660] },
  ],
  nets: [
    { name: 'vbat', pins: ['U1.8', 'U1.4', 'R1.1'] },
    { name: 'TH', pins: ['U1.7', 'U1.6', 'U1.2', 'R1.2'] },
    { name: 'GND', pins: ['U1.1', 'R2.2'] },
    { name: 'OUT', pins: ['U1.3', 'R2.1'] },
  ],
  no_connect: ['U1.5'],
  wires: [
    // TH：R1 下端竖下来当汇流线，7、2 脚横着接上，6 脚在拐角。
    [[140, 525], [140, 485], [160, 485]],
    [[160, 515], [140, 515]],
    [[160, 500], [140, 500]],
    // VBAT：8、4 脚在芯片上方并在一起，中间引上去接电源符号；R1 顶端直接接电源符号。
    [[190, 550], [190, 570], [210, 570], [210, 550]],
    [[200, 570], [200, 590]],
    [[140, 565], [140, 585]],
    // GND：1 脚引下去接地符号；R2 右端横着引出再拐下去接地符号。
    [[200, 450], [200, 430]],
    [[480, 510], [500, 510], [500, 480]],
    // OUT：跨块，两头各引一段短线放标签（文字贴着外端）。
    [[240, 510], [270, 510]],
    [[440, 510], [410, 510]],
  ],
  labels: [{ net: 'out', at: [270, 510] }, { net: 'OUT', at: [410, 510] }],
  flags: [{ net: 'VBAT', at: [200, 590] }, { net: 'VBAT', at: [140, 585] }, { net: 'GND', at: [200, 430] }, { net: 'GND', at: [500, 480] }],
}

/** 在 CIRCUIT 上改一处，返回画法核对的问题。 */
function rejectedBy(change) {
  const data = structuredClone(CIRCUIT)
  change(data)
  const { problems, circuit } = checkCircuit(data, parts(), SYMBOLS)
  if (problems.length > 0) return problems.join('\n')
  return planDrawing(circuit, SYMBOLS, parts()).problems.join('\n')
}

const parts = () => {
  const map = new Map()
  for (const row of SELECTION.parts) {
    const part = map.get(row.lcsc) ?? { lcsc: row.lcsc, mpn: row.mpn, qty: 0, roles: [], block: row.block, ...(row.value ? { value: row.value } : {}) }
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
      return { project: { projectUuid: 'p1', projectName: 'wishproof-test', sessionId: 's1' }, created, saved: true, drc, netlist: last, png: Buffer.from('png').toString('base64'), epro2: Buffer.from('PK-sch').toString('base64'), ...(error ? { error } : {}) }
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
  for (const gate of ['budget', 'core']) await runLedger('gate', { project_dir: dir, gate, status: 'pass', evidence: `wish/${gate}.md`, by: 'program' })
  await runLedger('gate', { project_dir: dir, gate: 'selection', status: 'pass', evidence: 'wish/selection.md', by: 'program' })
  await mkdir(join(dir, 'wish'), { recursive: true })
  await writeFile(join(dir, 'wish', 'selection.json'), JSON.stringify(SELECTION))
  return dir
}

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

test('画法核对：按 Agent 的坐标生成画图计划，连通关系与连接关系一致，规范都满足', () => {
  const { problems: format, circuit } = checkCircuit(CIRCUIT, parts(), SYMBOLS)
  assert.deepEqual(format, [])
  const { plan, problems, named } = planDrawing(circuit, SYMBOLS, parts())
  assert.deepEqual(problems, [])
  assert.equal(plan.page.size, 'A4')
  assert.deepEqual(plan.components.map(c => [c.ref, c.x, c.y, c.rotation]), [['U1', 200, 500, 0], ['R1', 140, 545, 90], ['R2', 460, 510, 0]])
  assert.deepEqual(plan.components.find(c => c.ref === 'R1').pins, { 2: [140, 525], 1: [140, 565] })
  assert.equal(plan.components.find(c => c.ref === 'R2').dnp, true)
  // 框按 Agent 给的位置画；说明、公式在 Agent 给的位置，标题在框内右下。
  assert.deepEqual(plan.frames[0], { x: 80, y: 660, width: 240, height: 300 })
  assert.deepEqual(plan.texts.map(t => [t.text, t.x, t.y]), [['R1 定时', 95, 630], ['f = 1.44 / ((R1 + 2R2) C)', 95, 385], ['555 自激振荡', 305, 370], ['输出', 515, 370]])
  // 标签文字贴着外端：朝右的短线右对齐外端，朝左的短线从外端写起。
  assert.deepEqual(plan.labels, [{ net: 'OUT', x: 270, y: 510, rotation: 0, align: 9 }, { net: 'OUT', x: 410, y: 510, rotation: 0, align: 3 }])
  assert.deepEqual(plan.flags.map(f => [f.net, f.type, f.rotation]), [['VBAT', 'Power', 0], ['VBAT', 'Power', 0], ['GND', 'Ground', 0], ['GND', 'Ground', 0]])
  // T 形接点处断开：TH 的汇流线拆成三段，和三根横线同属一根导线。
  const th = plan.wires.find(group => group.some(([x1, y1, x2, y2]) => x1 === 160 && y1 === 515 && x2 === 140 && y2 === 515))
  assert.equal(th.length, 6)
  assert.ok(!named.includes('TH'))
  assert.deepEqual(plan.noConnect, [{ ref: 'U1', pin: '5' }])
  const { pins } = traceNets(plan)
  assert.equal(pins['U1.7'], pins['R1.2'])
  assert.equal(pins['U1.3'], 'OUT')
  assert.equal(pins['R2.2'], 'GND')
})

test('画法核对：不符合画图规范、连错、坐标不对的都退回，说清楚哪里不对', () => {
  const cases = [
    [d => { d.wires.splice(2, 1) }, /连接：/],
    [d => { d.wires.splice(8, 2, [[240, 510], [440, 510]]); d.labels = [] }, /规范「连线」：555 自激振荡、输出 之间拉了导线/],
    [d => { d.wires.push([[150, 480], [150, 530]]) }, /规范「连线」：导线 .* 在 \(150, 485\) 交叉/],
    [d => { d.wires[6] = [[200, 450], [200, 430], [220, 430]]; d.flags[2].at = [220, 430] }, /规范「符号朝向」：GND 符号（\(220, 430\)）朝右了/],
    [d => { d.wires[5] = [[140, 565], [140, 585], [120, 585]]; d.flags[1].at = [120, 585] }, /规范「符号朝向」：VBAT 符号（\(120, 585\)）朝左了/],
    [d => { d.wires[5] = [[140, 565], [120, 565], [120, 585]]; d.flags[1].at = [120, 585] }, /规范「引线」：R1\.1（\(140, 565\)）的引线要顺着引脚方向朝上伸出/],
    [d => { d.wires[1] = [[160, 515], [150, 515], [150, 525], [140, 525]] }, /规范「引线」：R1\.2（\(140, 525\)）上接了 2 段线/],
    [d => { d.labels.push({ net: 'GND', at: [500, 480] }) }, /规范「电源和地用符号」：GND 是地网络，用符号/],
    [d => { d.flags.push({ net: 'OUT', at: [410, 510] }) }, /规范「电源和地用符号」：OUT 是信号网络/],
    [d => { d.labels[0].at = [240, 510] }, /规范「网络名」：标签 OUT 要放在引出的一段短线朝外的那一端/],
    [d => { d.wires[9] = [[440, 510], [430, 510]]; d.labels[1].at = [430, 510] }, /规范「网络名」：标签 OUT（\(430, 510\)）的短线长 10，文字放不下/],
    [d => { d.components[2].attrs.name = [470, 520] }, /规范「位号文字」：R2 的位号和取值分两行写，位号在上/],
    [d => { d.blocks[1].frame = [395, 360, 630, 660] }, /规范「框」：输出 的框比里面的东西宽出 105/],
    [d => { d.blocks[0].frame = [80, 360, 320, 760] }, /规范「框」：555 自激振荡 的框比里面的东西高出 120/],
    [d => { d.blocks[1].frame = [425, 360, 530, 660] }, /规范「框」：标签 OUT（\(410, 510\)）不在功能块的框里/],
    [d => { d.blocks[1].frame = [395, 410, 530, 545] }, /规范「框」：555 自激振荡 和 输出 并排在同一排，上下边要对齐/],
    [d => { d.blocks[1].frame = [90, 100, 320, 345] }, /规范「框」：555 自激振荡 和 输出 上下叠在同一列，左右边要对齐/],
    [d => { d.blocks[1].frame = [300, 410, 530, 535] }, /555 自激振荡 和 输出 的框重叠/],
    [d => { d.page = 'A4'; d.blocks[1].frame = [395, 150, 530, 535] }, /输出 的框压到了右下角的标题栏/],
    [d => { d.wires.push([[150, 520], [250, 520]]) }, /导线 \(150, 520\)～\(250, 520\) 穿过了 U1 的外形/],
    [d => { d.wires.push([[100, 400], [110, 410]]) }, /斜线/],
    [d => { d.wires.push([[200, 550], [230, 550]]) }, /导线 \(210, 550\)～\(230, 550\) 贴着 U1 的外形边走/],
    [d => { d.wires.push([[100, 400], [100, 420]]) }, /导线的一端 \(100, 400\) 悬空/],
    [d => { d.components[2].x = 462 }, /R2 的坐标 \(462, 510\) 不在 5 的格点上/],
    [d => { d.components[2].attrs = { designator: [255, 512], name: [440, 520] } }, /标签 OUT（\(270, 510\)）和 R2 的位号文字重叠/],
    [d => { d.nets[2].pins = ['U1.1', 'R2.1']; d.nets[3].pins = ['U1.3', 'R2.2'] }, /连接：网络 .* 断开了|连接：网络 .* 连在了一起/],
    [d => { d.wires.push([[240, 490], [260, 490]]) }, /U1\.5 列在 no_connect 里，却接了线/],
  ]
  for (const [change, pattern] of cases) assert.match(rejectedBy(change), pattern)
  // 块内也可以用网络标签：TH 从拐角再引一段短线挂标签。
  assert.equal(rejectedBy(d => { d.wires.push([[140, 485], [120, 485]]); d.labels.push({ net: 'TH', at: [120, 485] }) }), '')
  // 地脚在器件侧边、引线顺着引脚方向直接伸出时，地符号可以横放朝外：R2 的 2 脚朝右，地符号朝右（270°）。
  const sideways = structuredClone(CIRCUIT)
  sideways.wires[7] = [[480, 510], [500, 510]]
  sideways.flags[3].at = [500, 510]
  sideways.blocks[1].frame = [395, 360, 545, 660]
  const side = planDrawing(checkCircuit(sideways, parts(), SYMBOLS).circuit, SYMBOLS, parts())
  assert.deepEqual(side.problems, [])
  assert.equal(side.plan.flags[3].rotation, 270)
  // 符号朝向跟着引线走：引线往上接的地符号朝上（180°），不为朝下绕线。
  const up = structuredClone(CIRCUIT)
  up.wires[7] = [[480, 510], [500, 510], [500, 530]]
  up.flags[3].at = [500, 530]
  const upward = planDrawing(checkCircuit(up, parts(), SYMBOLS).circuit, SYMBOLS, parts())
  assert.deepEqual(upward.problems, [])
  assert.equal(upward.plan.flags[3].rotation, 180)
  // 同网络的引脚并不并线由 Agent 决定：U1 的 8、4 脚各接一个电源符号也可以（符号离远一点，不互相压）。
  assert.equal(rejectedBy(d => { d.wires.splice(3, 2, [[190, 550], [190, 570], [175, 570], [175, 585]], [[210, 550], [210, 570], [225, 570], [225, 585]]); d.flags.splice(0, 1, { net: 'VBAT', at: [175, 585] }, { net: 'VBAT', at: [225, 585] }) }), '')
  // 格式问题在核对画法之前就退回。
  assert.match(rejectedBy(d => { delete d.page }), /page 要写 A4 或 A3/)
  assert.match(rejectedBy(d => { delete d.components[1].attrs }), /规范「位号文字」：R1 要写 attrs，定好位号“R1”和“10kΩ”两行文字的位置/)
  assert.match(rejectedBy(d => { d.components[0].attrs.name = [175, 440] }), /U1 的型号文字“NE555DR”压到了导线/)
  assert.match(rejectedBy(d => { d.blocks[0].rows = [['U1']] }), /不认识的字段 rows（现在由你直接给出器件坐标/)
  assert.match(rejectedBy(d => { d.blocks[0].notes = ['R1 定时'] }), /notes 要写成至多 3 条 \{"text":"...","at":\[x,y\]\}/)
  assert.match(rejectedBy(d => { d.labels.push({ net: 'NOPE', at: [0, 0] }) }), /labels\[2\] 的 NOPE 不在 nets 里/)
})

/** 在默认风格文件的参数上改几项，得到另一份风格。 */
async function variantStyle(change, text = s => s) {
  const raw = text(await readFile(DEFAULT_STYLE_PATH, 'utf8'))
  const config = JSON.parse(/```json([\s\S]*?)```/u.exec(raw)[1])
  change(config)
  return parseStyle(raw.replace(/```json[\s\S]*?```/u, '```json\n' + JSON.stringify(config) + '\n```'), 'variant.md')
}

test('换风格：核对按风格文件的参数来，退回时标风格里的条目名', async () => {
  const plan = async (style, change = () => {}) => {
    const data = structuredClone(CIRCUIT)
    change(data)
    return planDrawing(checkCircuit(data, parts(), SYMBOLS).circuit, SYMBOLS, parts(), style)
  }
  // 朝右短线的文字改成从离里端 10 处写起。
  const inner = await plan(await variantStyle(c => { c.label.textAt = 'inner' }))
  assert.deepEqual(inner.problems, [])
  assert.deepEqual(inner.plan.labels[0], { net: 'OUT', x: 250, y: 510, rotation: 0, align: 3 })
  // 地符号只许朝下、不许横放：默认风格下可以横放的 R2 地符号被退回。
  const sideways = d => { d.wires[7] = [[480, 510], [500, 510]]; d.flags[3].at = [500, 510]; d.blocks[1].frame = [395, 360, 545, 660] }
  assert.deepEqual((await plan(undefined, sideways)).problems, [])
  const strict = await plan(await variantStyle(c => { c.symbols.ground = ['bottom']; c.symbols.sidewaysFromPin = false }), sideways)
  assert.match(strict.problems.join('\n'), /规范「符号朝向」：GND 符号（\(500, 510\)）朝右了：地符号只能朝下/)
  // 不要求网格：框上下边不对齐也不退回；条目改名后，退回时用新名字。
  const misaligned = d => { d.blocks[1].frame = [395, 410, 530, 545] }
  assert.match((await plan(undefined, misaligned)).problems.join('\n'), /规范「框」：555 自激振荡 和 输出 并排在同一排/)
  assert.doesNotMatch((await plan(await variantStyle(c => { c.frame.grid = false }), misaligned)).problems.join('\n'), /并排在同一排/)
  const renamed = await variantStyle(c => { c.rules.frame = '分块框' }, raw => raw.replace('**框**', '**分块框**'))
  assert.match((await plan(renamed, misaligned)).problems.join('\n'), /规范「分块框」：555 自激振荡 和 输出 并排在同一排/)
})

test('连通关系自检：四根线交成十字的接点连通', () => {
  const plan = {
    components: [{ ref: 'R1', pins: { 1: [0, 0] } }, { ref: 'R2', pins: { 1: [20, 0] } }, { ref: 'R3', pins: { 1: [10, 10] } }, { ref: 'R4', pins: { 1: [10, -10] } }],
    labels: [], flags: [],
    wires: [[[0, 0, 10, 0], [10, 0, 20, 0], [10, 0, 10, 10], [10, 0, 10, -10]]],
  }
  const { pins, issues } = traceNets(plan)
  assert.deepEqual(issues, [])
  assert.ok(pins['R1.1'] !== undefined)
  assert.equal(new Set(['R1.1', 'R2.1', 'R3.1', 'R4.1'].map(p => pins[p])).size, 1)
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
  // 说明内联；schema 这类大块数据放在 wish/needs-erc.json 里，返回里只给路径。
  // 第一步只要连接关系：说明里没有坐标和画图规范，引脚表只有引脚号和名字。
  assert.equal(asked.stage, 'connections')
  assert.equal(typeof asked.instructions, 'string')
  assert.doesNotMatch(asked.instructions, /画图规范|wires/u)
  const full = JSON.parse(await readFile(join(dir, 'wish', 'needs-erc.json'), 'utf8'))
  assert.deepEqual(full.schema, CONNECTIONS_SCHEMA)
  const r = full.parts.find(part => part.lcsc === 'C25744')
  assert.equal(r.qty, 2)
  assert.deepEqual(r.pins, [{ number: '2', name: '2' }, { number: '1', name: '1' }])

  const rejected = await runWish({ project_dir: dir, runners, data: { erc: { ...CIRCUIT, no_connect: [] } } })
  assert.equal(rejected.stage, 'connections', '连接关系有错时只退回连接的问题，画法先不看')
  assert.match(rejected.rejected.join('\n'), /U1 的引脚 5 没有接/)
  assert.equal(rejected.instructions, undefined, '被退回时说明没变，不重发')
  assert.match(rejected.files.note, /没有重发/u)
  assert.equal(editor.calls.draw.length, 0, '核对不过不画图')

  const result = await runWish({ project_dir: dir, runners, data: { erc: CIRCUIT } })
  assert.equal(result.state, 'blocked')
  assert.equal(result.gate, 'module')
  // 这一轮通过的闸门带着结论回来；有截图的带路径。
  assert.deepEqual(result.passed.map(entry => entry.gate), ['erc', 'netlist'])
  assert.equal(result.passed[0].image, 'wish/schematic-r1.png')
  assert.equal(result.passed[0].project_file, 'wish/project-r1.epro2')
  assert.match(result.passed[0].note, /wish\/project-r1\.epro2/u)
  const contract = await readContract(dir)
  assert.equal(contract.gates.erc.status, 'pass')
  assert.equal(contract.gates.erc.image, undefined, '截图路径不登记进契约')
  assert.equal(contract.gates.erc.project_file, undefined, '工程文件路径不登记进契约')
  assert.equal(contract.gates.erc.evidence, 'wish/erc-r1.json')
  assert.equal(contract.gates.netlist.status, 'pass')
  const saved = JSON.parse(await readFile(join(dir, 'wish', 'schematic.json'), 'utf8'))
  assert.deepEqual(saved.created.components, ['U1-id1', 'R1-id1', 'R2-id1'])
  assert.equal(saved.created.texts.length, 4)
  assert.equal(saved.created.frames.length, 2)
  assert.equal(saved.circuit.components.find(c => c.ref === 'R2').dnp, true)
  assert.equal(saved.circuit.nets.find(net => net.name === 'TH').named, false)
  assert.equal(saved.circuit.components.find(c => c.ref === 'R1').rotation, 90)
  assert.deepEqual(saved.circuit.wires, CIRCUIT.wires)
  assert.equal(saved.project.uuid, 'p1')
  assert.match(await readFile(join(dir, 'wish', 'netlist-check-r1.md'), 'utf8'), /结论：一致/)
  assert.equal((await readFile(join(dir, 'wish', 'schematic-r1.png'), 'utf8')), 'png')
  assert.equal((await readFile(join(dir, 'wish', 'project-r1.epro2'), 'utf8')), 'PK-sch')
  assert.equal(JSON.parse(await readFile(join(dir, 'wish', 'erc-r1.json'), 'utf8')).project_file, 'wish/project-r1.epro2')
  // 逐步拍时交给编辑器的计划：东西一样多，每样都标了属于哪一块
  const plan = editor.calls.draw[0]
  const stepped = stepOrder(plan, saved.circuit.blocks)
  assert.deepEqual([stepped.components.length, stepped.wires.length, stepped.steps.component.length], [plan.components.length, plan.wires.length, plan.components.length])
  assert.ok(stepped.steps.wire.every(Boolean) && stepped.steps.component.every(Boolean), JSON.stringify(stepped.steps))
  // 演示素材：最终截图、数字，登记以后补上闸门的结论
  assert.equal(editor.calls.draw[0].film, true)
  const [take] = JSON.parse(await readFile(join(dir, 'wish', 'film', 'r1', 'manifest.json'), 'utf8')).takes
  assert.deepEqual([take.id, take.shots.map(shot => shot.file)], ['schematic-1', ['schematic-1/1-final.png']])
  assert.deepEqual(take.numbers.器件, { value: 3, from: 'schematic-1/schematic.json' })
  assert.deepEqual([take.result.status, take.result.evidence], ['pass', 'schematic-1/erc-r1.json'])
})

test('erc 分两步：连接关系核对后固定，再交画法；画法这一步不用再写连接', async (t) => {
  const dir = await ready(t)
  const editor = fakeEditor()
  const runners = { erc: createErcRunner({ editor }), netlist: createNetlistRunner({ editor }) }
  const { components, nets, no_connect: noConnect, ...drawing } = CIRCUIT
  const connections = { components: components.map(({ ref, lcsc, dnp }) => ({ ref, lcsc, ...(dnp ? { dnp } : {}) })), nets, no_connect: noConnect }

  const early = await runWish({ project_dir: dir, runners, data: { erc: { ...drawing, components } } })
  assert.equal(early.stage, 'connections')
  assert.match(early.rejected.join('\n'), /还没有固定连接关系/u)

  const fixed = await runWish({ project_dir: dir, runners, data: { erc: connections } })
  assert.equal(fixed.state, 'needs_data')
  assert.equal(fixed.stage, 'drawing')
  assert.match(fixed.hint, /连接关系核对通过/u)
  assert.match(fixed.instructions, /画图规范/u)
  const full = JSON.parse(await readFile(join(dir, fixed.files.path), 'utf8'))
  assert.deepEqual(full.schema, DRAWING_SCHEMA)
  assert.deepEqual(full.connections.nets.map(net => net.name), nets.map(net => net.name.toUpperCase()))
  assert.deepEqual(full.parts.find(part => part.lcsc === 'C25744').bbox, SYMBOLS.C25744.bbox, '画法这一步给出外形和引脚坐标')
  const stored = JSON.parse(await readFile(join(dir, 'wish', 'schematic-connections.json'), 'utf8'))
  assert.equal(stored.revision, 1)
  assert.equal(editor.calls.draw.length, 0)

  // 再来问一次，直接到画法这一步。
  assert.equal((await runWish({ project_dir: dir, runners })).stage, 'drawing')

  const placed = components.map(({ lcsc, dnp, ...rest }) => rest)
  const missing = await runWish({ project_dir: dir, runners, data: { erc: { ...drawing, components: placed.slice(1) } } })
  assert.equal(missing.stage, 'drawing')
  assert.match(missing.rejected.join('\n'), new RegExp(`${placed[0].ref} 在连接关系里，components 里没有摆`, 'u'))
  const swapped = await runWish({ project_dir: dir, runners, data: { erc: { ...drawing, components: placed.map((c, i) => (i === 0 ? { ...c, lcsc: 'C1' } : c)) } } })
  assert.match(swapped.rejected.join('\n'), /画法这一步不用写 lcsc/u)

  const done = await runWish({ project_dir: dir, runners, data: { erc: { ...drawing, components: placed } } })
  assert.deepEqual(done.passed.map(entry => entry.gate), ['erc', 'netlist'], JSON.stringify(done.rejected))
  const saved = JSON.parse(await readFile(join(dir, 'wish', 'schematic.json'), 'utf8'))
  assert.equal(saved.circuit.components.find(c => c.ref === 'R2').dnp, true, 'dnp 取自固定的连接关系')
  assert.deepEqual(saved.circuit.nets.map(net => net.name), nets.map(net => net.name.toUpperCase()))
})

test('erc 预检：只核对、不固定、不画图、不登记', async (t) => {
  const dir = await ready(t)
  const editor = fakeEditor()
  const runners = { erc: createErcRunner({ editor }), netlist: createNetlistRunner({ editor }) }
  const { components, nets, no_connect: noConnect } = CIRCUIT
  const connections = { components: components.map(({ ref, lcsc, dnp }) => ({ ref, lcsc, ...(dnp ? { dnp } : {}) })), nets, no_connect: noConnect }

  const bad = await checkWish({ project_dir: dir, runners, data: { erc: { ...connections, no_connect: [] } } })
  assert.equal(bad.state, 'checked')
  assert.equal(bad.ok, false)
  assert.equal(bad.stage, 'connections')
  assert.match(bad.rejected.join('\n'), /U1 的引脚 5 没有接/)
  assert.equal(bad.instructions, undefined, '预检只回问题，不带说明和 schema')
  assert.equal(JSON.parse(await readFile(join(dir, bad.file), 'utf8')).rejected.length, bad.count)

  const ok = await checkWish({ project_dir: dir, runners, data: { erc: connections } })
  assert.equal(ok.ok, true)
  assert.equal(ok.stage, 'connections')
  await assert.rejects(readFile(join(dir, 'wish', 'schematic-connections.json'), 'utf8'), '预检不固定连接关系')

  // 从文件交：整张图写在工程目录里的 JSON 文件里。
  await writeFile(join(dir, 'wish', 'draft.json'), JSON.stringify({ erc: CIRCUIT }), 'utf8')
  const whole = await checkWish({ project_dir: dir, runners, data_file: 'wish/draft.json' })
  assert.equal(whole.ok, true, JSON.stringify(whole.rejected))
  assert.equal(whole.stage, 'drawing')
  assert.equal(editor.calls.draw.length, 0)
  assert.equal((await readContract(dir)).gates.erc, undefined)
  assert.equal((await runWish({ project_dir: dir, runners })).stage, 'connections', '预检过后流程状态没变')

  await assert.rejects(checkWish({ project_dir: dir, runners, data: { drc: {} } }), /现在要过的闸门是 erc/u)
  await assert.rejects(checkWish({ project_dir: dir, runners, data_file: '../outside.json' }), /要在工程目录里/u)
  const done = await runWish({ project_dir: dir, runners, data_file: 'wish/draft.json' })
  assert.deepEqual(done.passed.map(entry => entry.gate), ['erc', 'netlist'])
})

test('改版重画：返回上一版连接关系，只删自己上次画的图元', async (t) => {
  const dir = await ready(t)
  const editor = fakeEditor()
  const runners = { erc: createErcRunner({ editor }), netlist: createNetlistRunner({ editor }) }
  await runWish({ project_dir: dir, runners, data: { erc: CIRCUIT } })
  await runLedger('revise', { project_dir: dir, reason: '改接法', affects: ['erc', 'netlist'] })

  // 改版后连接关系要重新核对：先交回上一版的连接关系，再交回上一版的画法。
  const again = await runWish({ project_dir: dir, runners })
  assert.equal(again.stage, 'connections')
  assert.equal(again.previous.revision, 1)
  assert.equal(again.previous.nets[0].name, 'VBAT')
  assert.equal(again.previous.components[0].x, undefined)
  const { revision: _, ...connections } = again.previous
  const next = await runWish({ project_dir: dir, runners, data: { erc: connections } })
  assert.equal(next.stage, 'drawing', JSON.stringify(next.rejected))
  const before = JSON.parse(await readFile(join(dir, next.files.path), 'utf8')).previous
  assert.deepEqual(before.blocks[0].frame, [80, 360, 320, 660], '上一版的画法原样交回')
  assert.equal(before.nets, undefined)
  const { revision, ...drawing } = before
  const resubmitted = await runWish({ project_dir: dir, runners, data: { erc: drawing } })
  assert.notEqual(resubmitted.state, 'needs_data', JSON.stringify(resubmitted.rejected))
  const first = editor.calls.draw[0]
  const remove = editor.calls.draw[1].remove
  assert.deepEqual(remove.components, ['U1-id1', 'R1-id1', 'R2-id1'])
  assert.equal(remove.wires.length, first.wires.length)
  assert.equal(remove.labels.length, first.labels.length)
  assert.equal(remove.flags.length, first.flags.length)
  assert.equal(remove.texts.length, 4)
  assert.equal(remove.frames.length, 2)
  assert.deepEqual(editor.calls.draw[0].remove, {}, '第一次画没有要删的')
  assert.equal((await readContract(dir)).gates.erc.revision, 2)
})

test('整段画图超时后重画：画之前留的快照找出画了一半的图元，一起删掉，不叠出第二套', async (t) => {
  const dir = await ready(t)
  // 假编辑器记着图页上有哪些图元；超时那次先删旧图、新画一半，然后报错，新图元 ID 传不回来。
  const page = { components: new Set(), wires: new Set() }
  let n = 0
  let timeoutNext = false
  const base = fakeEditor()
  const editor = {
    ...base,
    async snapshot() {
      return { components: [...page.components], wires: [...page.wires], texts: [], frames: [] }
    },
    async draw(projectDir, plan) {
      for (const key of ['components', 'wires']) for (const id of plan.remove[key] ?? []) page[key].delete(id)
      n += 1
      const fresh = { components: plan.components.map(c => `${c.ref}-d${n}`), wires: plan.wires.map((_, i) => `w-d${n}-${i}`) }
      if (timeoutNext) {
        timeoutNext = false
        page.components.add(fresh.components[0])
        page.wires.add(fresh.wires[0])
        throw new EdaError('编辑器执行失败：invoke timed out after 599750ms')
      }
      for (const key of ['components', 'wires']) for (const id of fresh[key]) page[key].add(id)
      const drawn = await base.draw(projectDir, plan)
      return { ...drawn, created: { ...drawn.created, components: Object.fromEntries(plan.components.map((c, i) => [c.ref, fresh.components[i]])), wires: fresh.wires } }
    },
  }
  const runners = { erc: createErcRunner({ editor }), netlist: createNetlistRunner({ editor }) }
  const record = async () => JSON.parse(await readFile(join(dir, 'wish', 'schematic.json'), 'utf8'))

  await runWish({ project_dir: dir, runners, data: { erc: CIRCUIT } })
  assert.equal((await record()).pending, undefined, '画完清掉未完成标记')
  const first = [...page.components]
  assert.equal(first.length, 3)

  await runLedger('revise', { project_dir: dir, reason: '改接法', affects: ['erc', 'netlist'] })
  timeoutNext = true
  const stuck = await runWish({ project_dir: dir, runners, data: { erc: CIRCUIT } })
  assert.equal(stuck.state, 'blocked')
  const left = await record()
  assert.ok(left.pending, '超时后留着未完成标记')
  assert.deepEqual(left.created.components, first, '要删的旧图元记在 created 里')
  const half = [...page.components, ...page.wires]
  assert.equal(half.length, 2, '图上留着画了一半的图元')

  await runWish({ project_dir: dir, runners, data: { erc: CIRCUIT } })
  const last = base.calls.draw.at(-1).remove
  for (const id of half) assert.ok([...last.components, ...last.wires].includes(id), `重画时删掉画了一半的 ${id}`)
  assert.equal(page.components.size, 3, '图上只剩新画的一套器件')
  assert.ok([...page.components].every(id => id.endsWith('-d3')))
  const done = await record()
  assert.equal(done.pending, undefined)
  assert.equal((await readContract(dir)).gates.erc.status, 'pass')
})

test('编辑器检查有违规、画图中途出错时闸门不过；连不上编辑器时报 blocked', async (t) => {
  const dir = await ready(t)
  const violation = { type: 'warn', rule: 'CHECKFLOATPIN', primitives: [{ designator: 'U1', name: '5' }] }
  let runners = { erc: createErcRunner({ editor: fakeEditor({ drc: [violation] }) }) }
  const failed = await runWish({ project_dir: dir, runners, data: { erc: CIRCUIT } })
  assert.equal(failed.state, 'failed')
  assert.match(failed.note, /CHECKFLOATPIN（warn）：U1\.5/)
  assert.match(failed.note, /project-r1\.epro2：.*账号信息.*没有清掉/u, '闸门不通过时文件也存了，账号没清掉一样要说')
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

test('退回时给改法：文字压到东西给出空位，悬空的线头指出最近的引脚', () => {
  const text = rejectedBy((data) => { data.components[0].attrs.designator = [190, 500] }) // 压在 U1 自己身上
  const hint = /U1 的位号文字压到了 U1：attrs\.designator 可改成 \[(\d+), (\d+)\]/u.exec(text)
  assert.ok(hint, text)
  // 照着建议改，这一条就没了，也不带出新的问题。
  assert.equal(rejectedBy((data) => { data.components[0].attrs.designator = [Number(hint[1]), Number(hint[2])] }), '')

  // 两行都压到东西：建议的两个位置互不相压，位号仍在第二行上方。
  const lines = rejectedBy((data) => { data.components[0].attrs = { designator: [190, 500], name: [190, 485] } })
  const d = /attrs\.designator 可改成 \[(\d+), (\d+)\]/u.exec(lines)
  const n = /attrs\.name 可改成 \[(\d+), (\d+)\]/u.exec(lines)
  assert.ok(d && n, lines)
  assert.equal(rejectedBy((data) => { data.components[0].attrs = { designator: [Number(d[1]), Number(d[2])], name: [Number(n[1]), Number(n[2])] } }), '')

  // 差一格没接到汇流线上
  assert.match(rejectedBy((data) => { data.wires[2] = [[160, 500], [145, 500]] }), /导线的一端 \(145, 500\) 悬空：[^\n]*最近的引脚是 U1\.\d+（在 \(160, 500\)，横竖相距 15，已经接了线）/u)
})

test('改版前后网表对比：按连在一起的引脚对，自动网络改名不算；新增、删除、换料、挪线都列出来', async (t) => {
  const { diffNetlist } = await import('../src/gates/schematic.js')
  const before = [
    { ref: 'U1', lcsc: 'C1', pins: { 1: 'GND', 2: '$1N5', 3: 'OUT', 4: '' } },
    { ref: 'R1', lcsc: 'C2', pins: { 1: 'VCC', 2: '$1N5' } },
    { ref: 'R2', lcsc: 'C2', pins: { 1: 'OUT', 2: 'GND' } },
    { ref: 'C1', lcsc: 'C3', pins: { 1: 'VCC', 2: 'GND' } },
  ]
  const same = diffNetlist(before, before.map(c => ({ ...c, pins: Object.fromEntries(Object.entries(c.pins).map(([k, v]) => [k, v === '$1N5' ? '$1N9' : v])) })))
  assert.deepEqual(same.nets, [])
  assert.deepEqual(same.pins.changed, [])
  assert.equal(same.pins.total, 10)

  // 换 R1 的料；删 C1；加 D1、R3（U1.4 经 R3 接 D1，D1 接地）；R2.1 从 OUT 挪到 VCC。
  const after = [
    { ref: 'U1', lcsc: 'C1', pins: { 1: 'GND', 2: '$1N7', 3: 'OUT', 4: 'LED' } },
    { ref: 'R1', lcsc: 'C9', pins: { 1: 'VCC', 2: '$1N7' } },
    { ref: 'R2', lcsc: 'C2', pins: { 1: 'VCC', 2: 'GND' } },
    { ref: 'R3', lcsc: 'C2', pins: { 1: 'LED', 2: '$1N8' } },
    { ref: 'D1', lcsc: 'C4', pins: { 1: '$1N8', 2: 'GND' } },
  ]
  const diff = diffNetlist(before, after)
  assert.deepEqual(diff.components, { added: [{ ref: 'D1', lcsc: 'C4' }, { ref: 'R3', lcsc: 'C2' }], removed: [{ ref: 'C1', lcsc: 'C3' }], changed: [{ ref: 'R1', from: 'C2', to: 'C9' }] })
  const net = name => diff.nets.find(item => item.name === name)
  assert.deepEqual(net('GND'), { name: 'GND', kind: 'changed', added: ['D1.2'], removed: ['C1.2'] })
  assert.deepEqual(net('VCC'), { name: 'VCC', kind: 'changed', added: ['R2.1'], removed: ['C1.1'] })
  assert.deepEqual(net('OUT'), { name: 'OUT', kind: 'changed', added: [], removed: ['R2.1'] })
  assert.deepEqual(net('LED'), { name: 'LED', kind: 'new', added: ['R3.1', 'U1.4'], removed: [] })
  assert.ok(diff.nets.some(item => item.kind === 'new' && item.name.startsWith('（未命名：D1.1、R3.2')))
  assert.equal(diff.nets.length, 5, 'U1.2 和 R1.2 那个自动命名的网络没变，不列')
  assert.ok(!diff.pins.changed.includes('U1.2') && !diff.pins.changed.includes('R1.2'))
  assert.deepEqual(diff.pins.changed, ['C1.1', 'C1.2', 'D1.1', 'D1.2', 'R2.1', 'R3.1', 'R3.2', 'U1.4'], '同一个网络上别的引脚多了少了，不算这个引脚变')

  // 闸门：第 1 版没有上一版，不出对比；改版后第 2 版对照第 1 版留下的网表，结论写进说明和文件，评审材料里也带上。
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-diff-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await runLedger('init', { project_dir: dir, wish: 'w', items: [] })
  await mkdir(join(dir, 'wish'), { recursive: true })
  const circuitOf = list => ({ components: list.map(c => ({ ref: c.ref, lcsc: c.lcsc })), no_connect: list.flatMap(c => Object.entries(c.pins).filter(([, n]) => n === '').map(([k]) => `${c.ref}.${k}`)), nets: Object.entries(list.reduce((m, c) => { for (const [k, n] of Object.entries(c.pins)) if (n) (m[n] ??= []).push(`${c.ref}.${k}`); return m }, {})).map(([name, pins]) => ({ name, pins, named: !name.startsWith('$') })) })
  const gate = list => createNetlistRunner({ editor: { async netlist() { return list } } })
  await writeFile(join(dir, 'wish', 'schematic.json'), JSON.stringify({ revision: 1, circuit: circuitOf(before) }))
  const first = await gate(before)({ projectDir: dir, contract: await readContract(dir) })
  assert.equal(first.note, '网表与连接关系逐引脚一致')
  await runLedger('revise', { project_dir: dir, reason: '加一颗灯' })
  await writeFile(join(dir, 'wish', 'schematic.json'), JSON.stringify({ revision: 2, circuit: circuitOf(after) }))
  const second = await gate(after)({ projectDir: dir, contract: await readContract(dir) })
  assert.equal(second.status, 'pass')
  assert.match(second.note, /和第 1 版的网表逐引脚对比：器件新增 2 个、删除 1 个、换料 1 个，5 个网络有变化.*wish\/netlist-diff-r2\.md/u)
  const md = await readFile(join(dir, 'wish', 'netlist-diff-r2.md'), 'utf8')
  assert.match(md, /第 1 版（wish\/netlist-r1\.json）→ 第 2 版/u)
  assert.match(md, /\| R1 \| 换料 \| C2 → C9 \|/u)
  assert.match(md, /\| LED \| 新网络 \| R3\.1、U1\.4 \|  \|/u)
  assert.equal(JSON.parse(await readFile(join(dir, 'wish', 'netlist-diff-r2.json'), 'utf8')).from, 1)
})
