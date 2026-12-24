import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createErcRunner, planDrawing } from '../src/gates/schematic.js'
import { moduleDigest } from '../src/library.js'
import { carryDrawing, placeModules } from '../src/module-carry.js'
import { keepModules, mergeModules, setUpModules } from '../src/module-use.js'
import { placedShape } from '../src/schematic-plan.js'
import { loadStyle } from '../src/schematic-style.js'

// 立创符号的外形和引脚，从编辑器读出来的。
const shape = (deviceName, [minX, minY, maxX, maxY], pins) => ({ deviceName, bbox: { minX, minY, maxX, maxY }, pins: pins.map(([number, name, side, x, y]) => ({ number, name, side, x, y })) })
const two = (name, box = [-20, -8.5, 20, 8.5], reach = 20) => shape(name, box, [['1', '1', 'left', -reach, 0], ['2', '2', 'right', reach, 0]])
const SYMBOLS = {
  C424093: shape('MCP73831T-2ACI/OT', [-45, -20, 45, 20], [['1', 'STAT', 'left', -45, 10], ['2', 'VSS', 'left', -45, 0], ['3', 'VBAT', 'left', -45, -10], ['4', 'VDD', 'right', 45, -10], ['5', 'PROG', 'right', 45, 10]]),
  C19666: two('CL10A475KO8NNNC'),
  C25744: two('0402WGF1002TCE', [-20, -4, 20, 4]),
  C11702: two('0402WGF1001TCE', [-20, -4, 20, 4]),
  C2286: shape('KT-0603R', [-20, -17.5, 20, 8.5], [['2', 'K', 'left', -20, 0], ['1', 'A', 'right', 20, 0]]),
  C194656: shape('SHTC3-TR-2.5KS', [-40, -22, 40, 20], [['1', 'VCC', 'left', -40, 10], ['2', 'SCL', 'left', -40, 0], ['3', 'SDA', 'right', 40, 0], ['4', 'VSS', 'right', 40, 10], ['5', 'ep', 'right', 40, -10]]),
  C1525: two('CL05B104KO5NNNC'),
  C15195: two('CL05B103KB5NNNC', [-15, -8.5, 15, 8.5], 15),
  C25905: two('0402WGF5101TCE', [-20, -4, 20, 4]),
  C178260: shape('SMF6.0A', [-20, -9.5, 20, 9.5], [['2', 'A', 'right', 20, 0], ['1', 'C', 'left', -20, 0]]),
  C552574: two('PESD5V0U1BA,115', [-25, -8.5, 25, 8.5], 25),
  C8598: shape('B5819W SL', [-20, -7.5, 20, 9.5], [['1', '-', 'left', -20, 0], ['2', '+', 'right', 20, 0]]),
}

const LIBRARY = fileURLToPath(new URL('../library/', import.meta.url))
const load = async (id) => { const read = async name => JSON.parse(await readFile(join(LIBRARY, id, name), 'utf8')); return { id, dir: join(LIBRARY, id), data: await read('module.json'), binding: await read('binding.json'), drawing: await read('drawing.json') } }
const REFS = { '充电 U6': 'U1', '充电 C15': 'C11', '充电 C16': 'C12', '充电 R9': 'R1', '充电 D3': 'D1', '充电 R14': 'R2', '温湿度 U1': 'U4', '温湿度 C3': 'C1', '温湿度 C1': 'C2' }
const PORTS = [{ block: '充电', ports: { VBUS: 'USB5V', VBAT: 'VBAT', GND: 'GND' } }, { block: '温湿度', ports: { VDD: '3V3', SCL: 'SCL', SDA: 'SENSOR_I2C_SDA', GND: 'GND' } }]
const style = loadStyle()

/** 真实的库模块（默认充电和温湿度两个），展开好的连接关系。 */
async function scene({ ports = PORTS, modules = [['充电', 'charger-mcp73831'], ['温湿度', 'sensor-shtc3']], setup = [], refs = REFS } = {}) {
  const kept = []
  for (const [block, id] of modules) { const module = await load(id); kept.push({ block, ...module, version: module.data.version, sha256: moduleDigest(module.data, module.drawing) }) }
  const { used } = setUpModules(kept, setup, [])
  const use = { modules: used, refs }
  const { circuit } = mergeModules({ components: [], nets: [], no_connect: [] }, kept, used, ports, refs)
  const values = new Map(used.flatMap(item => item.parts).map(part => [part.lcsc, part]))
  const plan = {
    check: circuit => planDrawing(circuit, SYMBOLS, values, style),
    pinsAt: (components, open) => components.flatMap(c => [...placedShape(SYMBOLS[c.lcsc], c.rotation, c.mirror).pins.values()].filter(pin => !open.includes(`${c.ref}.${pin.number}`)).map(pin => `${c.x + pin.at[0]},${c.y + pin.at[1]}`)),
  }
  return { kept, use, circuit, carry: (item, symbols = SYMBOLS, connections = circuit) => carryDrawing(item, use, connections, symbols, plan, style) }
}

test('照搬画法：位号和网络名换成工程里的，单独核对没有问题', async () => {
  const { kept, carry } = await scene()
  const charging = carry(kept[0])
  assert.equal(charging.ready, true, charging.why?.join())
  assert.deepEqual([...charging.refs].sort(), ['C11', 'C12', 'D1', 'R1', 'R2', 'U1'])
  assert.deepEqual([...new Set(charging.flags.map(item => item.net))].sort(), ['GND', 'USB5V', 'VBAT'])
  assert.equal(charging.components.some(item => item.ref === 'U6'), false)
})

test('照搬画法：网络名变长时短线往外加长，框跟着放大', async () => {
  const { kept, carry } = await scene()
  const sensor = carry(kept[1])
  assert.equal(sensor.ready, true, sensor.why?.join())
  assert.ok(sensor.size[0] > kept[1].drawing.frame[0], `${sensor.size}`)
  const { at } = sensor.labels.find(item => item.net === 'SENSOR_I2C_SDA')
  const line = sensor.wires.find(wire => wire.some(p => p[0] === at[0] && p[1] === at[1]))
  assert.equal(Math.abs(line[0][0] - line[1][0]), 80, '14 个字宽 70，离里端再留 10')
  // 没有变长的那一边不动。
  const [now, before] = [sensor, kept[1].drawing].map(item => item.labels.find(label => label.net === 'SCL').at[0] - item.components.find(part => ['U4', 'U1'].includes(part.ref)).x)
  assert.equal(now, before)
})

test('照搬画法：不放的器件、没接的端口，连同落空的线和标签一起去掉', async () => {
  const { kept, use, circuit, carry } = await scene()
  // 不放 C1：它那一支的线和地符号都不留。
  const without = structuredClone(circuit)
  without.components = without.components.filter(item => item.ref !== 'C2')
  for (const net of without.nets) net.pins = net.pins.filter(pin => !pin.startsWith('C2.'))
  use.modules[1].parts = use.modules[1].parts.filter(part => part.ref !== 'C1')
  const fewer = carry(kept[1], SYMBOLS, without)
  assert.equal(fewer.ready, true, fewer.why?.join())
  assert.equal(fewer.flags.filter(item => item.net === 'GND').length, kept[1].drawing.flags.filter(item => item.net === 'GND').length - 1)
  // SDA 不接：引脚悬空，标签和线都不留。
  const open = structuredClone(without)
  open.nets = open.nets.filter(net => net.name !== 'SENSOR_I2C_SDA')
  open.no_connect.push('U4.3')
  const loose = carry(kept[1], SYMBOLS, open)
  assert.equal(loose.ready, true, loose.why?.join())
  assert.deepEqual(loose.labels.map(item => item.net), ['SCL'])
})

test('照搬画法：去掉靠边的可选器件后，框收到贴住剩下的东西', async () => {
  const parts = ['R4', 'R6', 'D5', 'D6', 'D7', 'D8']
  const at = omit => scene({
    modules: [['取电', 'input-typec-5v']], setup: [{ block: '取电', omit }], refs: Object.fromEntries(parts.map(ref => [`取电 ${ref}`, ref])),
    ports: [{ block: '取电', ports: { VBUS_CONN: 'USB5V', VBUS: 'VBUS', CC1: 'CC1', CC2: 'CC2', GND: 'GND', 'USB_D+': 'USB_D+', 'USB_D-': 'USB_D-' } }],
  }).then(({ kept, carry }) => carry(kept[0]))
  const [all, fewer] = [await at([]), await at([{ ref: 'D8', why: '不用 USB 数据' }])]
  assert.deepEqual([all.ready, fewer.ready], [true, true], fewer.why?.join())
  assert.ok(fewer.size[0] <= all.size[0] - 60, `${all.size} → ${fewer.size}`)
})

test('照搬画法：搬不了的说明原因，不硬搬', async () => {
  const { kept, carry } = await scene()
  assert.match(carry({ ...kept[0], drawing: undefined }).why[0], /没有存画法/u)
  const edited = structuredClone(kept[0])
  edited.drawing.components[0].x += 5
  assert.match(carry(edited).why[0], /不是同一份/u)
  const other = structuredClone(SYMBOLS)
  other.C424093.pins[0].y = 20
  assert.match(carry(kept[0], other).why[0], /U1（C424093）的符号和画模块时不一样/u)
})

test('放到图页上：模块的器件不能重复写，搬不了的、没用模块的退回', async () => {
  const { kept, carry } = await scene()
  const carried = kept.map(item => carry(item))
  const at = (more = {}) => ({ block: '充电', at: [30, 500], ...more })
  const { problems, data } = placeModules({ page: 'A4', components: [], wires: [], modules: [at({ title: '锂电池充电' })] }, carried)
  assert.deepEqual(problems, [])
  assert.deepEqual([data.modules, data.components.length, data.blocks[0].name, data.blocks[0].frame], [undefined, 6, '锂电池充电', [30, 500, 30 + carried[0].size[0], 500 + carried[0].size[1]]])
  assert.match(placeModules({ components: [{ ref: 'U1' }], modules: [at()] }, carried).problems[0], /U1 已经随“充电”的画法放好/u)
  assert.match(placeModules({ modules: [at(), at()] }, carried).problems[0], /写了两次/u)
  assert.match(placeModules({ modules: [at({ block: 'USB' })] }, carried).problems[0], /没有用模块/u)
  assert.match(placeModules({ modules: [at()] }, [{ block: '充电', ready: false, why: ['符号变了'] }]).problems[0], /搬不过来：符号变了/u)
})

test('erc 闸门：只写模块放在哪，整张图就能过本地核对；副本里没有画法时照旧自己排', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-carry-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { kept, use } = await scene()
  const modules = await keepModules(dir, kept.map(({ block, ...module }) => ({ block, module })))
  const rows = use.modules.flatMap(({ block, parts }) => parts.map(part => ({ block, role: part.ref, lcsc: part.lcsc, mpn: SYMBOLS[part.lcsc].deviceName, qty: 1, ...(part.value ? { value: part.value } : {}) })))
  await mkdir(join(dir, 'wish'), { recursive: true })
  await writeFile(join(dir, 'wish/selection.json'), JSON.stringify({ parts: rows }))
  await writeFile(join(dir, 'wish/module-use.json'), JSON.stringify(use))
  const erc = createErcRunner({ editor: { symbols: async () => SYMBOLS }, single: new Set(['SCL', 'SENSOR_I2C_SDA']) })
  const contract = { revision: 1, wish: 'x', items: {}, modules }
  const { circuit } = await scene()
  const first = await erc({ projectDir: dir, contract, data: { components: [], nets: [], no_connect: [], modules: PORTS } })
  // 这里没有取电和稳压，程序会说没有供电来源；连接关系直接用展开好的。
  assert.match(first.needs.rejected.join(), /没有供电来源/u)
  const counts = new Map()
  for (const row of rows) counts.set(row.lcsc, (counts.get(row.lcsc) ?? 0) + 1)
  const basis = createHash('sha256').update(JSON.stringify([[...counts].sort(), modules.map(item => [item.block, item.sha256]), use.modules])).digest('hex').slice(0, 16)
  await writeFile(join(dir, 'wish/schematic-connections.json'), JSON.stringify({ revision: 1, basis, ...circuit, module_blocks: {} }))
  const asked = await erc({ projectDir: dir, contract })
  assert.deepEqual(asked.needs.module_drawings.map(item => [item.block, item.ready]), [['充电', true], ['温湿度', true]])
  assert.match(asked.needs.instructions, /module_drawings 里 ready 为 true 的/u)
  // 两个框排在同一排：温湿度矮一些，框写成和充电一样高。
  const [[w1, h1], [w2]] = asked.needs.module_drawings.map(item => item.size)
  const left = 30 + w1 + 10
  const page = { page: 'A4', components: [], wires: [], modules: [{ block: '充电', at: [30, 550] }, { block: '温湿度', at: [left, 550], frame: [left, 550, left + w2, 550 + h1] }] }
  const passed = await erc({ projectDir: dir, contract, data: page, check: true })
  assert.match(passed.checked?.note ?? passed.needs.rejected.join('；'), /没有问题：9 个器件/u)
  // 写错的退回，不当成画法往下走。
  assert.match((await erc({ projectDir: dir, contract, data: { ...page, modules: [{ block: '充电' }] }, check: true })).needs.rejected.join(), /modules\[0\]\.at 没有写/u)
  assert.match((await erc({ projectDir: dir, contract, data: { ...page, modules: page.modules.slice(0, 1) }, check: true })).needs.rejected.join(), /在连接关系里，components 里没有摆/u)
  await rm(join(dir, modules[0].dir, 'drawing.json'))
  const old = await erc({ projectDir: dir, contract })
  assert.deepEqual([old.needs.module_drawings[0].ready, old.needs.module_drawings[1].ready], [false, true])
})
