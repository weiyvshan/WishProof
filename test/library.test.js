import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkModule, MODULE_FILE_SCHEMA, moduleDigest, parseValue, PART_KINDS, renderText, splitPin } from '../src/library.js'

const DRAWING = { frame: [365, 235], components: [{ ref: 'U4', x: 175, y: 120 }] }

/** 案例二的温湿度传感器块。手册页码是编的，只用来试格式。 */
const sensor = () => ({
  format: 1,
  id: 'sensor-sht30',
  version: 1,
  status: 'draft',
  trust: 'reference',
  card: { category: '传感器', function: 'I2C 温湿度', core: 'U4', not_for: [], notes: [{ text: '远离发热器件', when: '测环境温度时', cite: [{ source: 'sht30', page: 2 }] }] },
  parts: [
    { ref: 'U4', kind: 'ic', mpn: 'SHT30-DIS-B2.5KS', package: 'DFN-8-EP(2.5x2.5)', source_ref: 'U4' },
    { ref: 'C7', kind: 'capacitor', value: '100nF', tolerance: '10%', voltage_v: 50, package: '0603', source_ref: 'C7' },
    { ref: 'R8', kind: 'resistor', value: '10kΩ', tolerance: '1%', package: '0603', source_ref: 'R8', optional: '总线上已有上拉时不放' },
    { ref: 'R9', kind: 'resistor', value: '10kΩ', tolerance: '1%', package: '0603', source_ref: 'R9', optional: '总线上已有上拉时不放' },
  ],
  nets: [
    { name: '3V3', kind: 'power', pins: ['U4.5(VDD)', 'C7.1', 'R8.1', 'R9.1'] },
    { name: 'GND', kind: 'ground', pins: ['U4.2(ADDR)', 'U4.7(R)', 'U4.8(VSS)', 'U4.9(EPAD)', 'C7.2'] },
    { name: 'SDA', kind: 'signal', pins: ['U4.1(SDA)', 'R8.2'] },
    { name: 'SCL', kind: 'signal', pins: ['U4.4(SCL)', 'R9.2'] },
  ],
  no_connect: ['U4.3(ALERT)', 'U4.6(nRESET)'],
  ports: [
    { net: '3V3', role: 'power_in', required: true, min_v: 2.4, max_v: 5.5, max_ma: 1.5, cite: [{ source: 'sht30', page: 7 }] },
    { net: 'GND', role: 'ground', required: true },
    { net: 'SDA', role: 'signal_bidir', interfaces: ['i2c'], required: true, min_v: 0, max_v: 5.5, cite: [{ source: 'sht30', page: 7 }] },
    { net: 'SCL', role: 'signal_in', interfaces: ['i2c'], required: true, min_v: 0, max_v: 5.5, cite: [{ source: 'sht30', page: 7 }] },
  ],
  params: [],
  texts: [{ id: 'addr', kind: 'note', text: 'ADDR 接地：I2C 地址 0x44' }],
  sources: [{ id: 'sht30', role: 'primary', type: 'datasheet', mpn: 'SHT30-DIS', version: 'v6', pages: [13] }],
  changes: [],
})

/** 虚构的充电模块，来自虚构的开源工程：带可调参数、改了名的网络和发光管。 */
const charger = () => ({
  format: 1,
  id: 'charger-xc100',
  version: 1,
  status: 'draft',
  trust: 'source_built',
  trust_basis: 'https://example.com/board 有实物照片',
  card: { category: '充电', function: '单节锂电线性充电，不带电源路径', core: 'U1', not_for: ['边充边用'], notes: [] },
  parts: [
    { ref: 'U1', kind: 'ic', mpn: 'XC100-42', package: 'SOT-23-5', source_ref: 'U6' },
    { ref: 'C1', kind: 'capacitor', value: '4.7uF', tolerance: '10%', voltage_v: 16, dielectric: 'X5R', package: '0603', assumed: ['tolerance'], source_ref: 'C15' },
    { ref: 'R1', kind: 'resistor', value: '10kΩ', tolerance: '1%', package: '0402', source_ref: 'R9' },
    { ref: 'R2', kind: 'resistor', value: '1kΩ', tolerance: '1%', package: '0402', source_ref: 'R14' },
    { ref: 'D1', kind: 'led', color: '红', package: '0603', source_ref: 'D3' },
  ],
  nets: [
    { name: 'VIN', kind: 'power', source_net: 'VBUS', pins: ['U1.4(VDD)', 'D1.2(A)', 'C1.1'] },
    { name: 'BAT', kind: 'power', source_net: '+BATT', pins: ['U1.3(VBAT)'] },
    { name: 'GND', kind: 'ground', source_net: 'GND', pins: ['U1.2(VSS)', 'C1.2', 'R1.1'] },
    { name: 'STAT', kind: 'signal', source_net: 'Net-(R14-Pad1)', pins: ['U1.1(STAT)', 'R2.1'] },
    { name: 'LED_K', kind: 'signal', source_net: 'Net-(D3-Pad1)', pins: ['R2.2', 'D1.1(K)'] },
    { name: 'PROG', kind: 'signal', source_net: 'Net-(R9-Pad2)', pins: ['U1.5(PROG)', 'R1.2'] },
  ],
  no_connect: [],
  excluded: [{ ref: 'R15', why: '属于电源切换电路' }],
  source_texts: ['Charger', 'Red LED 0603'],
  ports: [
    { net: 'VIN', role: 'power_in', required: true, min_v: 4.5, max_v: 6, max_ma: { param: 'charge_ma' }, needs: ['热插拔输入要有瞬态保护'], cite: [{ source: 'ds', page: 11 }] },
    { net: 'BAT', role: 'power_out', required: true, min_v: 0, max_v: 4.2, max_ma: { param: 'charge_ma' }, cite: [{ source: 'ds', page: 4 }] },
    { net: 'GND', role: 'ground', required: true },
    { net: 'STAT', role: 'signal_out', required: false, min_v: 0, max_v: 6, basis: '充满时输出高电平，等于输入电压' },
  ],
  params: [{ id: 'charge_ma', unit: 'mA', expr: '1000*1000/R1', default: 100, min: 15, max: 500, cite: [{ source: 'ds', page: 4 }] }],
  texts: [{ id: 'ichg', kind: 'formula', text: 'ICHG = 1000V / {R1} = 1000V / {R1.value} = {charge_ma}' }],
  sources: [
    { id: 'board', role: 'primary', type: 'project', url: 'https://example.com/board', commit: 'a'.repeat(40), license: 'CERN-OHL-P-2.0', attribution: '来源未提供' },
    { id: 'ds', role: 'support', type: 'datasheet', mpn: 'XC100', version: 'Rev. H' },
  ],
  changes: [{ date: '2026-12-24', what: '从提交 aaaaaaa 切出充电部分，重新排版', why: '入库' }],
})

const approve = (data, drawing = DRAWING) => Object.assign(data, {
  status: 'usable',
  approval: { by: '测试', words: '可以', at: '2026-12-24', sha256: moduleDigest(data, drawing) },
})

/** 改一处再校验。 */
const after = (make, change, options) => {
  const data = make()
  change(data)
  return checkModule(data, options)
}
const part = (data, ref) => data.parts.find(item => item.ref === ref)
const net = (data, name) => data.nets.find(item => item.name === name)
const port = (data, name) => data.ports.find(item => item.net === name)

test('手册来的和开源工程来的两个模块都没有错误和缺口；批准后状态可以是可用', () => {
  assert.deepEqual(checkModule(sensor(), { folder: 'sensor-sht30' }), { errors: [], gaps: [] })
  assert.deepEqual(checkModule(charger()), { errors: [], gaps: [] })
  assert.deepEqual(checkModule(approve(charger()), { drawing: DRAWING }), { errors: [], gaps: [] })
  const retired = Object.assign(approve(charger()), { status: 'retired', retired: { reason: '停产', at: '2026-12-25' } })
  assert.deepEqual(checkModule(retired, { drawing: DRAWING }).errors, [])
})

test('Schema 里的 pattern 都能编译，required 都有定义', () => {
  const walk = (schema, at) => {
    if (schema.pattern) assert.doesNotThrow(() => new RegExp(schema.pattern, 'u'), at)
    for (const key of schema.required ?? []) assert.ok(schema.properties[key], `${at}.${key}`)
    for (const [key, item] of Object.entries(schema.properties ?? {})) walk(item, `${at}.${key}`)
    if (schema.items) walk(schema.items, `${at}[]`)
  }
  walk(MODULE_FILE_SCHEMA, '')
})

// 每条规则一个该报的例子：[说明, 用哪个模块, 改哪里, 应报的文字]
const ERRORS = [
  ['不认识的字段', sensor, data => { data.name = 'x' }, /^name 是不认识的字段/u],
  ['里层不认识的字段', sensor, data => { part(data, 'U4').lcsc = 'C78592' }, /^parts\[0\]\.lcsc 是不认识的字段/u],
  ['和内置属性同名的字段', sensor, data => { data.parts[0].constructor = 'x' }, /constructor 是不认识的字段/u],
  ['缺字段', sensor, data => { delete data.ports }, /^ports 没有写/u],
  ['枚举不对', sensor, data => { part(data, 'U4').kind = 'chip' }, /^parts\[0\]\.kind 只能是/u],
  ['格式版本不认识', sensor, data => { data.format = 2 }, /^format 只能是 1/u],
  ['没有的值写了 null', sensor, data => { part(data, 'C7').tolerance = null }, /tolerance 要写成文字；没有就不写/u],
  ['空文字', sensor, data => { data.card.function = ' ' }, /card\.function 不能为空/u],
  ['数写成文字', sensor, data => { part(data, 'C7').voltage_v = '50V' }, /voltage_v 要写成数/u],
  ['数不在范围里', sensor, data => { part(data, 'C7').voltage_v = 0 }, /voltage_v 要大于 0/u],
  ['页码从 1 起', sensor, data => { port(data, '3V3').cite[0].page = 0 }, /page 不能小于 1/u],
  ['空的器件表', sensor, data => { data.parts = [] }, /^parts 至少要 1 项/u],
  ['id 写法', sensor, data => { data.id = 'Sensor_SHT30' }, /^id 的/u],
  ['id 和文件夹名不同', sensor, () => {}, /和文件夹名 other 不一样/u, { folder: 'other' }],
  ['接插件', sensor, data => { data.parts.push({ ref: 'J1', kind: 'connector' }) }, /^J1 是接插件，不进模块/u],
  ['型号栏写了 C 编号', sensor, data => { part(data, 'U4').mpn = 'C78592' }, /parts\[0\]\.mpn 的 C78592 是立创 C 编号/u],
  ['位号重复', sensor, data => { part(data, 'R9').ref = 'R8' }, /^位号 R8 重复/u],
  ['取值写法', sensor, data => { part(data, 'R8').value = '10k' }, /^R8 的取值 10k 要写成数加单位 Ω/u],
  ['取值单位和器件不符', sensor, data => { part(data, 'C7').value = '100Ω' }, /^C7 的取值 100Ω 要写成数加单位 F/u],
  ['assumed 列了没写的字段', charger, data => { part(data, 'U1').assumed = ['voltage_v'] }, /assumed 列了 voltage_v/u],
  ['来历写了两种', charger, data => { part(data, 'C1').added = '手册要求' }, /^C1 的 source_ref 和 added 只能写一个/u],
  ['不收的器件其实收了', charger, data => { data.excluded[0].ref = 'C15' }, /excluded 里的 C15 已经收进来了/u],
  ['不收的器件写了两次', charger, data => { data.excluded.push(data.excluded[0]) }, /excluded 里的 R15 重复/u],
  ['核心芯片不存在', sensor, data => { data.card.core = 'U9' }, /card\.core 的 U9 不在器件表里/u],
  ['核心芯片不是芯片', sensor, data => { data.card.core = 'R8' }, /card\.core 的 R8 不是芯片或模组/u],
  ['引脚写法', sensor, data => { net(data, 'SDA').pins[0] = 'U4-1' }, /网络 SDA 的引脚 "U4-1" 要写成/u],
  ['引脚所属的器件不存在', sensor, data => { net(data, 'SDA').pins[0] = 'U5.1(SDA)' }, /器件表里没有 U5/u],
  ['同一引脚在两个网络，名字不同也算', sensor, data => { net(data, 'SCL').pins.push('U4.1(X)') }, /^U4\.1 同时出现在 网络 SDA 和 网络 SCL/u],
  ['同一引脚又接又悬空', sensor, data => { data.no_connect.push('U4.1(SDA)') }, /^U4\.1 同时出现在 网络 SDA 和 no_connect/u],
  ['网络名写法', charger, data => { net(data, 'PROG').name = 'Net-(R9-Pad2)' }, /nets\[5\]\.name 的 "Net-\(R9-Pad2\)" 写法不对/u],
  ['网络重名', charger, data => { net(data, 'PROG').name = 'LED_K' }, /^网络 LED_K 重复/u],
  ['不是端口的网络只有一个引脚', charger, data => { net(data, 'PROG').pins.pop(); part(data, 'R1').kind = 'other' }, /^网络 PROG 只有一个引脚/u],
  ['器件没有接线', charger, data => { data.parts.push({ ref: 'R3', kind: 'resistor', value: '1kΩ', tolerance: '1%', package: '0402', added: 'x' }) }, /^R3 一个引脚都没有写/u],
  ['器件只接了一头', charger, data => { net(data, 'VIN').pins.pop() }, /^C1 只写了一个引脚/u],
  ['端口指向的网络不存在', sensor, data => { port(data, 'SDA').net = 'SDX' }, /^端口 SDX：没有这个网络/u],
  ['一个网络两个端口', sensor, data => { data.ports.push({ ...port(data, 'SDA') }) }, /^端口 SDA 重复/u],
  ['端口类型和网络类型不符', sensor, data => { port(data, '3V3').role = 'signal_in' }, /^端口 3V3 是 signal_in，但网络的 kind 是 power/u],
  ['端口引用的参数不存在', charger, data => { port(data, 'BAT').max_ma.param = 'nope' }, /端口 BAT 的 max_ma 引用了不存在的参数 nope/u],
  ['端口引用的参数单位不对', charger, data => { port(data, 'BAT').max_v = { param: 'charge_ma' } }, /端口 BAT 的 max_v 要 V，参数 charge_ma 的单位是 mA/u],
  ['电压范围颠倒', sensor, data => { port(data, '3V3').min_v = 6 }, /^端口 3V3 的最低电压 6V 高于最高电压 5.5V/u],
  ['电流是负数', sensor, data => { port(data, '3V3').max_ma = -1 }, /max_ma 不能是负数/u],
  ['出处不存在', sensor, data => { port(data, '3V3').cite[0].source = 'nope' }, /^端口 3V3 的出处 nope 不在 sources 里/u],
  ['页码的出处不是手册', charger, data => { port(data, 'VIN').cite[0].source = 'board' }, /^端口 VIN 的出处 board 不是手册/u],
  ['注意事项的出处不存在', sensor, data => { data.card.notes[0].cite[0].source = 'nope' }, /^card\.notes\[0\] 的出处 nope/u],
  ['参数重名', charger, data => { data.params.push({ ...data.params[0] }) }, /^参数 charge_ma 重复/u],
  ['算式的变量不是模块里的位号', charger, data => { data.params[0].expr = '1000*1000/R7' }, /算不出来：变量 R7/u],
  ['算式的变量没有取值', charger, data => { data.params[0].expr = '1000*1000/D1' }, /算不出来：变量 D1/u],
  ['算式里没有器件', charger, data => { data.params[0].expr = '100' }, /算式里没有器件/u],
  ['default 和实算不符', charger, data => { data.params[0].default = 120 }, /按算式算出 100mA，default 写的是 120mA/u],
  ['改了阻值没改 default', charger, data => { part(data, 'R1').value = '2kΩ' }, /按算式算出 500mA，default 写的是 100mA/u],
  ['允许范围颠倒', charger, data => { data.params[0].min = 600 }, /允许范围两头颠倒/u],
  ['default 不在允许范围内', charger, data => { data.params[0].min = 200 }, /default 100 不在允许范围 200～500 内/u],
  ['说明文字重名', charger, data => { data.texts.push({ ...data.texts[0] }) }, /^说明文字 ichg 重复/u],
  ['说明文字太多', sensor, data => { for (const id of ['a', 'b', 'c']) data.texts.push({ id, kind: 'note', text: 'x' }) }, /note 有 4 条，一个功能块最多 3 条/u],
  ['说明文字写死位号', charger, data => { data.texts[0].text = 'R1 定充电电流' }, /写死了 R1，.*换成占位 \{R1\}/u],
  ['说明文字写死可调的阻值', charger, data => { data.texts[0].text = '1000V / 10kΩ' }, /写死了 10kΩ，.*\{R1\.value\}/u],
  ['说明文字写死参数的结果', charger, data => { data.texts[0].text = '充电 100 mA' }, /写死了 100mA，.*\{charge_ma\}/u],
  ['占位指向的位号不存在', charger, data => { data.texts[0].text = '{R7} 定电流' }, /占位 \{R7\} 指向的/u],
  ['占位指向的取值不存在', charger, data => { data.texts[0].text = '{D1.value}' }, /占位 \{D1\.value\} 指向的/u],
  ['占位写了不认识的字段', charger, data => { data.texts[0].text = '{R1.package}' }, /占位 \{R1\.package\} 指向的/u],
  ['说明文字写死位号，后面跟着别的词', charger, data => { data.texts[0].text = 'R1 x C1 定时' }, /写死了 R1，/u],
  ['说明文字写死位号，后面跟着引脚号', charger, data => { data.texts[0].text = 'U1.5 接设定电阻' }, /写死了 U1，/u],
  ['说明文字写死可调的电容', charger, data => { data.params.push({ id: 't_ms', unit: 'ms', expr: 'C1*1000000', default: 4.7, min: 1, max: 10, basis: 'x' }); data.texts[0].text = '软启动 4.7 uF' }, /写死了 4\.7uF，.*\{C1\.value\}/u],
  ['公式太多', sensor, data => { for (const id of ['a', 'b', 'c', 'd']) data.texts.push({ id, kind: 'formula', text: 'x' }) }, /formula 有 4 条/u],
  ['别处写了 C 编号', sensor, data => { data.card.not_for = ['C78592'] }, /card\.not_for\[0\] 的 C78592 是立创 C 编号/u],
  ['看着一样的 Ω', charger, data => { part(data, 'R1').value = '10k\u2126' }, /Ω 要用 U\+03A9/u],
  ['算式用了不贴的器件', charger, data => { part(data, 'R1').dnp = true }, /算不出来：变量 R1/u],
  ['default 超过上限', charger, data => { data.params[0].max = 50 }, /default 100 不在允许范围 15～50 内/u],
  ['default 误差超过 1%', charger, data => { data.params[0].default = 105 }, /按算式算出 100mA，default 写的是 105mA/u],
  ['两脚器件短接', charger, data => { net(data, 'GND').pins.push(net(data, 'VIN').pins.pop()) }, /^C1 的引脚都接在 网络 GND，等于短接/u],
  ['有地网络没有地端口', charger, data => { data.ports = data.ports.filter(item => item.role !== 'ground') }, /^有地网络，却没有 ground 端口/u],
  ['电源网络写成 passive，绕过电压电流', charger, data => { data.ports[0] = { net: 'VIN', role: 'passive', required: true } }, /^端口 VIN 是 passive，但网络的 kind 是 power/u],
  ['电源输出接在地网络', charger, data => { net(data, 'BAT').kind = 'ground' }, /^端口 BAT 是 power_out，但网络的 kind 是 ground/u],
  ['引用参数算出的电压范围颠倒', charger, data => { data.params.push({ id: 'vset', unit: 'V', expr: 'R1/1000', default: 10, min: 1, max: 20, basis: 'x' }); port(data, 'VIN').min_v = { param: 'vset' } }, /^端口 VIN 的最低电压 10V 高于最高电压 6V/u],
  ['网络来历写了两种', charger, data => { net(data, 'PROG').added = 'x' }, /^网络 PROG 的 source_net 和 added 只能写一个/u],
  ['手册没说的引脚又接了线', sensor, data => { data.unspecified = ['U4.1(SDA)'] }, /^U4\.1 同时出现在 网络 SDA 和 unspecified/u],
  ['手册来的写成做过实物', sensor, data => { data.trust = 'source_built'; data.trust_basis = 'x' }, /^主来源是手册，没有做过实物/u],
  ['可用的带着停用原因', charger, data => { approve(data).retired = { reason: 'x', at: '2026-12-24' } }, /^状态是 usable，不该有 retired/u, { drawing: DRAWING }],
  ...['GPL-3.0-only', 'CERN-OHL-W-2.0', 'CC-BY-SA-4.0', 'CC-BY-NC-4.0'].map(license => [`许可证 ${license}`, charger, data => { data.sources[0].license = license }, /^许可证 .* 不收/u]),
  ...['by', 'words', 'at', 'sha256'].map(key => [`批准记录缺 ${key}`, charger, data => { delete approve(data).approval[key] }, new RegExp(`^approval\\.${key} 没有写`, 'u')]),
  ...['reason', 'at'].map(key => [`停用记录缺 ${key}`, charger, data => { data.status = 'retired'; data.retired = { reason: 'x', at: '2026-12-24' }; delete data.retired[key] }, new RegExp(`^retired\\.${key} 没有写`, 'u')]),
  ['出处重名', charger, data => { data.sources[1].id = 'board' }, /^出处 board 重复/u],
  ['没有主来源', charger, data => { data.sources[0].role = 'support' }, /^主来源要恰好一个，现在有 0 个/u],
  ['两个主来源', charger, data => { data.sources[1].role = 'primary' }, /^主来源要恰好一个，现在有 2 个/u],
  ['许可证不收', charger, data => { data.sources[0].license = 'CERN-OHL-S-2.0' }, /^许可证 CERN-OHL-S-2.0 不收/u],
  ['提交号不完整', charger, data => { data.sources[0].commit = 'efe1e8a' }, /commit 的 "efe1e8a" 写法不对：完整的提交号/u],
  ['日期不存在', charger, data => { data.changes[0].date = '2026-02-30' }, /changes\[0\]\.date 的 2026-02-30 不是真实的日期/u],
  ['停用没写原因', sensor, data => { data.status = 'retired' }, /^停用的模块要在 retired 里写原因/u],
  ['没停用却写了停用原因', sensor, data => { data.retired = { reason: 'x', at: '2026-12-24' } }, /^状态是 draft，不该有 retired/u],
  ['可用但没有批准', sensor, data => { data.status = 'usable' }, /^状态是可用，但没有批准记录/u],
  ['可用但有缺口', charger, data => { delete part(data, 'U1').mpn; approve(data) }, /^状态是可用，但还缺 1 项，只能是草稿：U1 缺完整型号/u, { drawing: DRAWING }],
]

for (const [name, make, change, expected, options] of ERRORS) {
  test(`错误：${name}`, () => {
    const { errors } = after(make, change, options)
    assert.ok(errors.some(error => expected.test(error)), `没报出来，报的是：${JSON.stringify(errors, null, 1)}`)
  })
}

/** 主来源换成 AI 生成的自己的设计。 */
const aiOwn = (data, trust) => {
  data.sources[0].role = 'support'
  data.sources.push({ id: 'case', role: 'primary', type: 'own', title: '案例二', ai_generated: true })
  Object.assign(data, { trust, trust_basis: '测试报告' })
}

const GAPS = [
  ['芯片没有型号', sensor, data => { delete part(data, 'U4').mpn }, 'U4 缺完整型号'],
  ['电容没有精度和耐压', sensor, data => { delete part(data, 'C7').tolerance; delete part(data, 'C7').voltage_v }, 'C7 缺精度、耐压'],
  ['电阻没有取值和封装', sensor, data => { delete part(data, 'R8').value; delete part(data, 'R8').package }, 'R8 缺封装、取值'],
  ['发光管没有颜色', charger, data => { delete part(data, 'D1').color }, 'D1 缺颜色'],
  ['没写来历', sensor, data => { delete part(data, 'R8').source_ref }, 'R8 没写来历'],
  ['芯片引脚没写名字', charger, data => { net(data, 'PROG').pins[0] = 'U1.5' }, 'U1 的引脚 5 没写引脚名'],
  ['开源工程来的网络没写原名', charger, data => { delete net(data, 'PROG').source_net }, '网络 PROG 没写原名'],
  ['端口没写电压', sensor, data => { delete port(data, 'SDA').max_v }, '端口 SDA 没写电压范围'],
  ['电源端口没写电流', sensor, data => { delete port(data, '3V3').max_ma }, '端口 3V3 没写最大电流'],
  ['端口没写出处', sensor, data => { delete port(data, 'SDA').cite }, '端口 SDA 没写出处'],
  ['参数没写允许范围', charger, data => { delete data.params[0].max }, '参数 charge_ma 没写允许范围'],
  ['参数没写出处', charger, data => { delete data.params[0].cite }, '参数 charge_ma 没写出处'],
  ['工程缺提交号、许可证、署名', charger, data => { for (const key of ['commit', 'license', 'attribution']) delete data.sources[0][key] }, '出处 board 缺提交号、许可证、署名'],
  ['手册缺版本', charger, data => { delete data.sources[1].version }, '出处 ds 缺手册版本'],
  ['主来源的手册没写页码', sensor, data => { delete data.sources[0].pages }, '出处 sht30 没写典型应用在第几页'],
  ['开源工程没写改动', charger, data => { data.changes = [] }, 'changes 是空的'],
  ['开源工程没写不收的器件', charger, data => { delete data.excluded }, '没写 excluded'],
  ['改动没写日期', charger, data => { delete data.changes[0].date }, 'changes[0] 没写日期'],
  ['可信度没有依据', charger, data => { delete data.trust_basis }, '可信度写了 source_built'],
  ['可调的电阻还没写取值', charger, data => { delete part(data, 'R1').value; data.texts = [] }, ['R1 缺取值', '参数 charge_ma 算不了：R1 还没写取值']],
  ['说明用到的取值还没写', charger, data => { delete part(data, 'R2').value; data.texts[0].text = '{R2.value}' }, ['R2 缺取值', '说明文字 ichg 用到 R2 的取值，还没写']],
  ['引脚名就是编号', charger, data => { net(data, 'LED_K').pins[1] = 'D1.1(1)' }, 'D1 的引脚 1 没写引脚名'],
  ['引脚名是 ~', charger, data => { net(data, 'PROG').pins[0] = 'U1.5(~)' }, 'U1 的引脚 5 没写引脚名'],
  ['手册没说怎么接的引脚', sensor, data => { data.unspecified = [data.no_connect.pop()] }, '引脚 U4.6(nRESET) 手册没说怎么接'],
  ['开源工程有芯片却没有手册', charger, data => { data.sources.pop(); for (const item of [...data.ports, ...data.params]) if (item.cite) { delete item.cite; item.basis = '估计' } }, '有芯片，但 sources 里没有手册'],
  ['自己的设计没写是不是 AI 生成', sensor, data => { data.sources[0].role = 'support'; data.sources.push({ id: 'own', role: 'primary', type: 'own', title: 'x' }) }, '出处 own 没写 ai_generated'],
  ['电源输出没写电流', charger, data => { delete port(data, 'BAT').max_ma }, '端口 BAT 没写最大电流'],
  ['只缺最低电压', charger, data => { delete port(data, 'BAT').min_v }, '端口 BAT 没写电压范围'],
  ['电阻没有精度', sensor, data => { delete part(data, 'R8').tolerance }, 'R8 缺精度'],
  ['电容没有取值', sensor, data => { delete part(data, 'C7').value }, 'C7 缺取值'],
  ['工程缺链接', charger, data => { delete data.sources[0].url }, '出处 board 缺链接'],
  ...['source_built', 'prototyped', 'measured'].map(trust => [`${trust} 没有依据`, charger, data => { data.trust = trust; delete data.trust_basis }, `可信度写了 ${trust}`]),
  ...['source_built', 'prototyped'].map(trust => [`AI 生成的只到 ${trust}`, sensor, data => aiOwn(data, trust), 'AI 生成的设计要打样']),
  ['AI 生成的没有实测', sensor, data => { data.sources = [{ id: 'sht30', role: 'support', type: 'datasheet', mpn: 'SHT30-DIS', version: 'v6' }, { id: 'case', role: 'primary', type: 'own', title: '案例二', ai_generated: true }] }, 'AI 生成的设计要打样'],
]

for (const [name, make, change, expected] of GAPS) {
  test(`缺口：${name}`, () => {
    const { errors, gaps } = after(make, change)
    assert.deepEqual(errors, [], '缺内容不算错误，能存成草稿')
    const wanted = [expected].flat()
    assert.equal(gaps.length, wanted.length, JSON.stringify(gaps))
    wanted.forEach((text, index) => assert.ok(gaps[index].startsWith(text), gaps[index]))
  })
}

test('缺口：每种器件该有的型号、脚数和引脚名', () => {
  const add = item => after(sensor, (data) => {
    data.parts.push({ ref: 'X1', package: 'x', source_ref: 'X1', ...item })
    net(data, 'SDA').pins.push('X1.1')
    net(data, 'GND').pins.push('X1.2')
  }).gaps
  const named = ['ic', 'module', 'protection', 'diode', 'transistor', 'led']
  for (const kind of PART_KINDS) {
    if (['resistor', 'capacitor'].includes(kind)) continue
    const missing = { led: '颜色', switch: '脚数' }[kind] ?? '完整型号'
    assert.deepEqual(add({ kind }), [`X1 缺${missing}`, ...(named.includes(kind) ? ['X1 的引脚 2、1 没写引脚名'] : [])], kind)
  }
})

test('不该报的：0Ω 不要精度，不贴的可以没取值，端口可以只有一个引脚，按键、晶振按各自的要求', () => {
  const ok = (change, make = sensor) => assert.deepEqual(after(make, change), { errors: [], gaps: [] })
  ok(data => { Object.assign(part(data, 'R8'), { value: '0Ω' }); delete part(data, 'R8').tolerance })
  ok(data => { Object.assign(part(data, 'R8'), { dnp: true }); for (const key of ['value', 'tolerance', 'package']) delete part(data, 'R8')[key] })
  ok(data => { data.parts = data.parts.filter(item => !['R8', 'R9'].includes(item.ref)); for (const item of data.nets) item.pins = item.pins.filter(pin => !/^R/u.test(pin)) })
  ok(data => {
    data.parts.push({ ref: 'SW1', kind: 'switch', package: 'SMD', pin_count: 4, source_ref: 'SW1' })
    net(data, 'SDA').pins.push('SW1.1')
    net(data, 'GND').pins.push('SW1.2')
  })
  ok(data => { part(data, 'C7').package = 'C0603'; part(data, 'C7').source_ref = 'C1001' })
  ok(data => { Object.assign(part(data, 'C7'), { value: '22pF', dielectric: 'C0G', assumed: ['dielectric'] }) })
  ok(data => { Object.assign(port(data, '3V3'), { min_v: 3.3, max_v: 3.3 }) })
  ok(data => { port(data, 'SDA').interfaces = ['i2c', 'gpio']; port(data, 'SDA').cite.push({ source: 'sht30', page: 8 }) })
  ok(data => aiOwn(data, 'measured'))
  // 外壳、CC 这类端口不用写电压和出处。
  ok(data => { data.ports[2] = { net: 'SDA', role: 'passive', required: true } })
  // 补一个串联电阻，多出一个原图没有的网络。
  ok(data => {
    data.parts.push({ ref: 'R20', kind: 'resistor', value: '1kΩ', tolerance: '1%', package: '0402', added: '限流' })
    net(data, 'STAT').pins.push('R20.1')
    port(data, 'STAT').net = 'STAT_MCU'
    data.nets.push({ name: 'STAT_MCU', kind: 'signal', added: '串联 R20 后多出来的', pins: ['R20.2'] })
  }, charger)
  // 不可调的阻值可以直接写；可调的是 1Ω 时，说明里别的 1 不算写死。
  ok(data => { data.texts.push({ id: 'n', kind: 'note', text: '限流 1kΩ' }) }, charger)
  ok(data => { part(data, 'R1').value = '1Ω'; data.params[0] = { ...data.params[0], expr: '100/R1' }; data.texts.push({ id: 'n', kind: 'note', text: '第 1 脚接地，精度 1%' }) }, charger)
  // 说明里提到 C 编号是在讲来历，不是拿它当型号。
  ok(data => { data.changes[0].why = '原图填的 C165948 和型号对不上' }, charger)
  // 位号是别的词的一部分，或只是引脚名、别的数，不算写死。
  ok(data => { data.texts.push({ id: 'n', kind: 'note', text: 'R10 不在模块里；预充 1100mA；110k；0.10k' }) }, charger)
  // 佐证用的工程没有用到它的设计，不看许可证。
  ok(data => { data.sources.push({ id: 'ref', role: 'support', type: 'project', url: 'https://example.com/x', commit: 'b'.repeat(40), license: 'GPL-3.0-only' }) }, charger)
})

test('说明文字代入后的长度才算数', () => {
  const text = `${'长'.repeat(55)}{charge_ma}` // 代入后 55 + 5
  assert.deepEqual(after(charger, data => { data.texts[0].text = text }).errors, [])
  assert.match(after(charger, data => { data.texts[0].text = `长${text}` }).errors[0], /代入后有 61 个字，最多 60 个/u)
})

test('批准绑定内容：改连接、改画法都对不上，改状态和字段先后不影响', () => {
  const changed = (change, drawing = DRAWING) => {
    const data = approve(charger())
    change(data)
    return checkModule(data, { drawing }).errors
  }
  const stale = ['内容和批准时不一样（摘要对不上），要重新批准']
  assert.deepEqual(changed(data => { net(data, 'STAT').pins.push(net(data, 'LED_K').pins.shift()); net(data, 'LED_K').pins.push(net(data, 'STAT').pins.splice(1, 1)[0]) }), stale)
  assert.deepEqual(changed(() => {}, { ...DRAWING, frame: [370, 235] }), stale)
  assert.deepEqual(changed(() => {}, undefined), [], '给了默认的画法')
  assert.deepEqual(checkModule(approve(charger()), {}).errors, stale, '画法丢了也要重新批准')
  assert.deepEqual(changed(data => { data.trust = 'prototyped' }), [])
  // 除了状态、可信度和批准信息，哪个字段变了都要重新批准；以后加的字段自动查到。
  for (const key of Object.keys(MODULE_FILE_SCHEMA.properties)) {
    const same = moduleDigest({ ...charger(), [key]: 'x' }, DRAWING) === moduleDigest(charger(), DRAWING)
    assert.equal(same, ['status', 'trust', 'trust_basis', 'approval', 'retired'].includes(key), key)
  }
  assert.notEqual(moduleDigest(charger(), { ...DRAWING, frame: [235, 365] }), moduleDigest(charger(), DRAWING), '数组的先后有意义')
  const data = charger()
  const inner = { ...data, parts: data.parts.map(item => Object.fromEntries(Object.entries(item).reverse())) }
  assert.equal(moduleDigest(inner, DRAWING), moduleDigest(data, DRAWING))
  const reversed = Object.fromEntries(Object.entries(data).reverse())
  assert.equal(moduleDigest(reversed, DRAWING), moduleDigest(data, DRAWING))
  assert.notEqual(moduleDigest({ ...data, version: 2 }, DRAWING), moduleDigest(data, DRAWING))
})

test('不是对象、里层类型全乱时报错，不抛异常', () => {
  for (const data of [null, [], 'x', 1, {}, { parts: 1 }, { parts: [null], nets: [1], ports: 'x' }]) assert.ok(checkModule(data).errors.length > 0)
})

test('拆引脚、读取值、代入占位', () => {
  assert.deepEqual(splitPin('U2.14(AP_SDA/AP_SDIO)'), { ref: 'U2', pin: '14', id: 'U2.14', name: 'AP_SDA/AP_SDIO' })
  assert.deepEqual(splitPin('U3.8(EN(PU))'), { ref: 'U3', pin: '8', id: 'U3.8', name: 'EN(PU)' })
  assert.deepEqual(splitPin('C7.1'), { ref: 'C7', pin: '1', id: 'C7.1' })
  for (const text of ['U2', 'U2.', 'U2.1()', 'U2.1(', 'U2.1(A)B', 'u2.1', '']) assert.equal(splitPin(text), undefined, text)
  assert.deepEqual([parseValue('4.7uF'), parseValue('22.1kΩ'), parseValue('0Ω'), parseValue('2.2uH')], [{ value: 4.7e-6, unit: 'F' }, { value: 22100, unit: 'Ω' }, { value: 0, unit: 'Ω' }, { value: 2.2e-6, unit: 'H' }])
  for (const [text, value] of [['22pF', 22e-12], ['100nF', 1e-7], ['5mΩ', 5e-3], ['1MΩ', 1e6]]) assert.equal(parseValue(text).value, value)
  for (const text of ['10kR', '4.7 uF', '22k1Ω', '10KΩ', undefined]) assert.equal(parseValue(text), undefined, text)
  assert.equal(renderText(charger().texts[0].text, charger()), 'ICHG = 1000V / R1 = 1000V / 10kΩ = 100mA')
  assert.ok(!PART_KINDS.includes('connector'))
})
