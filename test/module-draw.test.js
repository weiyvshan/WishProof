import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { deflateSync } from 'node:zlib'
import { circuitDigest } from '../src/module-bind.js'
import { drawModule, moduleCircuit, moduleMarkdown, placeOnPage } from '../src/module-draw.js'
import { readyToApprove } from '../src/module-store.js'
import { cropPng, pngSize } from '../src/png-crop.js'

/** 编造的模块：芯片一个电源、一个地、一个只有自己引脚的信号端口；立创符号的脚号和模块不同。 */
const module = () => ({
  format: 1, id: 'sensor-x', version: 1, status: 'draft', trust: 'reference',
  card: { category: '传感器', measures: ['温度'], function: '测温', core: 'U1', not_for: [], notes: [{ text: '远离热源', stage: ['layout'], cite: [{ source: 'ds', page: 2 }] }] },
  parts: [{ ref: 'U1', kind: 'ic', mpn: 'X100', package: 'SOT-23', source_ref: 'U1' }],
  nets: [{ name: 'VDD', kind: 'power', pins: ['U1.1(VDD)'] }, { name: 'GND', kind: 'ground', pins: ['U1.2(VSS)'] }, { name: 'SDA', kind: 'signal', pins: ['U1.3(SDA)'] }],
  no_connect: ['U1.4(NC)'],
  ports: [{ net: 'VDD', role: 'power_in', required: true, min_v: 2, max_v: 5, max_ma: 1, cite: [{ source: 'ds', page: 1 }] }, { net: 'GND', role: 'ground', required: true }, { net: 'SDA', role: 'signal_bidir', interfaces: ['i2c'], required: true, min_v: 0, max_v: 5, needs: ['总线要有上拉'], cite: [{ source: 'ds', page: 1 }] }],
  params: [], texts: [{ id: 'addr', kind: 'note', text: '地址 0x70' }], changes: [],
  sources: [{ id: 'ds', role: 'primary', type: 'datasheet', mpn: 'X100', version: 'A', pages: [1] }],
})
const pair = (module, library) => ({ module, library })
const binding = data => ({ format: 1, circuit: circuitDigest(data), parts: [{ ref: 'U1', lcsc: 'C1', mpn: 'X100', pins: [pair('1', '3'), pair('2', '1'), pair('3', '2'), pair('4', '4')], extra: [{ library: '5', net: 'GND' }] }] })
// 立创符号：左边 1 GND、2 SDA，右边 3 VDD、4 NC，5 是散热焊盘。
const SYMBOL = { libraryUuid: 'l', deviceName: 'X100', bbox: { minX: -30, minY: -20, maxX: 30, maxY: 20 }, pins: [['1', 'GND', 'left', -40, 10], ['2', 'SDA', 'left', -40, -10], ['3', 'VDD', 'right', 40, 10], ['4', 'NC', 'right', 40, -10], ['5', 'EP', 'bottom', 0, -30]].map(([number, name, side, x, y]) => ({ number, name, side, x, y })) }
const drawing = () => ({
  frame: [220, 150],
  components: [{ ref: 'U1', x: 110, y: 85, attrs: { designator: [80, 122], name: [80, 110] } }],
  wires: [[[70, 95], [55, 95], [55, 105]], [[70, 75], [40, 75]], [[150, 95], [170, 95], [170, 105]], [[110, 55], [110, 45]]],
  labels: [{ net: 'SDA', at: [40, 75] }], flags: [{ net: 'GND', at: [55, 105] }, { net: 'VDD', at: [170, 105] }, { net: 'GND', at: [110, 45] }],
  texts: [{ id: 'addr', at: [140, 40] }],
})
const change = (make, edit) => { const value = make(); edit(value); return value }

function png(width, height) {
  const raw = Buffer.concat(Array.from({ length: height }, (_, y) => Buffer.from([y % 5, ...Array.from({ length: width * 4 }, (_, x) => (x * 7 + y * 13) & 255)])))
  const chunk = (type, data) => { const head = Buffer.alloc(8); head.writeUInt32BE(data.length); head.write(type, 4, 'latin1'); return Buffer.concat([head, data, Buffer.alloc(4)]) }
  const head = Buffer.alloc(13); head.writeUInt32BE(width); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 6
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

test('换成立创的引脚号；多出来的脚接上；没定料的画不了', () => {
  const data = module()
  assert.deepEqual(moduleCircuit(data, binding(data)), { components: [{ ref: 'U1', lcsc: 'C1' }], nets: [{ name: 'VDD', kind: 'power', pins: ['U1.3'] }, { name: 'GND', kind: 'ground', pins: ['U1.1', 'U1.5'] }, { name: 'SDA', kind: 'signal', pins: ['U1.2'] }], no_connect: ['U1.4'] })
  assert.throws(() => moduleCircuit(data, { parts: [] }), /U1 还没有定料/u)
})

test('放到图页上：框在左上角，文字代入数值；放不下、漏写文字要报', () => {
  const { drawing: placed } = placeOnPage(drawing(), module())
  const [{ frame, notes, name }] = placed.blocks
  assert.deepEqual([placed.page, frame[2] - frame[0], frame[3] - frame[1], name], ['A4', 220, 150, '传感器 X100'])
  assert.deepEqual([notes[0].text, notes[0].at[0] - frame[0], placed.components[0].x - frame[0]], ['地址 0x70', 140, 110])
  assert.equal(placeOnPage(change(drawing, (value) => { value.frame = [1300, 200] }), module()).drawing.page, 'A3')
  assert.match(placeOnPage(change(drawing, (value) => { value.frame = [9000, 200] }), module()).problems.join(), /连 A3 都放不下/u)
  assert.match(placeOnPage(change(drawing, (value) => { value.texts = [{ id: 'x', at: [0, 0] }] }), module()).problems.join('；'), /addr 没有写放在哪；texts 里的 x 不是/u)
})

async function setup(t, { drc = [], image = png(2362, 1672) } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'wishproof-draw-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const data = module()
  await writeFile(join(root, 'module.json'), JSON.stringify(data))
  await writeFile(join(root, 'binding.json'), JSON.stringify(binding(data)))
  let drawn
  const editor = {
    symbols: async () => ({ C1: SYMBOL }),
    draw: async (_dir, plan) => { drawn = plan; return { project: { projectUuid: 'p', projectName: 'n' }, saved: true, created: {}, drc, png: image.toString('base64') } },
    netlist: async () => [{ ref: 'U1', lcsc: 'C1', pins: { 1: 'GND', 2: 'SDA', 3: 'VDD', 4: '', 5: 'GND' } }],
  }
  const options = { editor, work: join(root, '_work') }
  return { dir: root, options, data, drawn: () => drawn }
}
const warn = name => ({ type: 'warn', rule: 'SHOWDANDLING', primitives: [{ name }] })

test('画一个模块：本地核对、画、对网表都过才留下结果，截图裁到框', async (t) => {
  const { dir, options, data, drawn } = await setup(t, { drc: [warn('$1N1')] })
  // 三个网络都只有自己的引脚：VDD、SDA 各一个。
  const asked = await drawModule({ dir }, options)
  assert.deepEqual([asked.state, asked.title, asked.texts[0].text, asked.parts[0].pins.length], ['needs_drawing', '传感器 X100', '地址 0x70', 5])
  assert.equal((await drawModule({ dir, drawing: drawing(), check: true }, options)).state, 'checked')
  assert.equal(drawn(), undefined, '预检不画')
  const bad = await drawModule({ dir, drawing: change(drawing, (value) => { value.wires.pop(); value.flags.pop() }) }, options)
  assert.match(bad.problems.join(), /U1\.5.*悬空，应接 GND/u)
  const done = await drawModule({ dir, drawing: drawing() }, options)
  assert.equal(done.state, 'drawn', JSON.stringify(done.problems))
  assert.deepEqual((await readdir(dir)).filter(name => !name.startsWith('_')).sort(), ['binding.json', 'drawing.json', 'drawn.json', 'module.json', 'module.md', 'schematic.png'])
  const size = pngSize(await readFile(join(dir, 'schematic.png')))
  assert.ok(size.width < 520 && size.height < 370, '只留模块那一块')
  assert.equal(JSON.parse(await readFile(join(dir, 'drawing.json'), 'utf8')).symbols.U1.length, 5)
  assert.deepEqual((await readyToApprove({ dir })).problems.filter(item => !/文件夹名/u.test(item)), [])
  assert.equal((await drawModule({ dir }, options)).previous.frame[0], 220, '重画时带上一版')
  assert.equal((await drawModule({ dir, drawing: (await drawModule({ dir }, options)).previous, check: true }, options)).state, 'checked', '上一版原样交回能过')
  await writeFile(join(dir, 'module.json'), JSON.stringify({ ...data, nets: [...data.nets].reverse() }))
  await assert.rejects(drawModule({ dir, drawing: drawing() }, options), /定料以后器件或连接改过/u)
})

test('编辑器检查：单引脚端口的悬空警告放行，多出来的、别的规则不放行；没过就不留旧结论', async (t) => {
  for (const [drc, state] of [[[warn('a'), warn('b')], 'drawn'], [[warn('a'), warn('b'), warn('c')], 'failed'], [[{ type: 'error', rule: 'ONENETNAME', primitives: [] }], 'failed']]) {
    const { dir, options } = await setup(t, { drc })
    await writeFile(join(dir, 'drawn.json'), '{}')
    assert.equal((await drawModule({ dir, drawing: drawing() }, options)).state, state, JSON.stringify(drc))
    assert.equal((await readdir(dir)).includes('drawn.json'), state === 'drawn')
  }
})

test('给人看的说明由数据生成', () => {
  const text = moduleMarkdown(module())
  for (const line of ['测温。测温度', '- 【布局布线】远离热源（X100 手册第 2 页）', '| SDA | 信号双向 | 是 | 0～5 |  | 总线要有上拉 | X100 手册第 1 页 |', '| U1 | X100 | SOT-23 |  |', '- 电路取自：X100，A']) assert.ok(text.includes(line), `${line}\n${text}`)
  const two = change(module, (value) => { value.sources.push({ ...value.sources[0], id: 'ds2', role: 'support', version: 'B' }); value.card.notes[0].cite[0].source = 'ds2' })
  assert.ok(moduleMarkdown(two).includes('】远离热源（X100 手册 B 第 2 页）'))
})

test('裁剪 PNG：像素一个不差；不认识的格式原样返回', () => {
  const whole = png(20, 12)
  const cut = cropPng(whole, [3, 2, 5, 4])
  assert.deepEqual(pngSize(cut), { width: 5, height: 4, channels: 4 })
  assert.deepEqual(cropPng(cropPng(whole, [2, 1, 9, 9]), [1, 1, 5, 4]), cut, '分两次裁和一次裁一样')
  assert.deepEqual(pngSize(cropPng(whole, [15, 10, 100, 100])), { width: 5, height: 2, channels: 4 })
  const other = Buffer.from('not a png')
  assert.equal(cropPng(other, [0, 0, 1, 1]), other)
})
