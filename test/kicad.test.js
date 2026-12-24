import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { EdaError } from '../src/eda.js'
import { analyze, checkLcsc, importKicad, samePart } from '../src/kicad-import.js'
import { findProjects, githubSource, localSource, prepareImport, zip } from '../src/kicad-source.js'
import { buildNetlist, compareCounts, compareFields, comparePins, drawnAreas, parseSexpr, pinTable, placedSymbols, placementTexts, readBoard, renameSheetFiles, settleParts, stripPowerFlags } from '../src/kicad.js'
import { unzip } from '../src/manufacture.js'

// 自己写的小工程：U1 稳压，C1 滤波，H1 安装孔。U1.4 悬空。
const footprint = (ref, value, pads, extra = '') => `(footprint "Lib:${ref}" (layer "F.Cu") (at 10 10)
  (property "Reference" "${ref}") (property "Value" "${value}") ${extra}
  ${pads.map(([number, net, name]) => `(pad "${number}" smd rect (at 0 0) (size 1 1) (layers "F.Cu") ${net === undefined ? '' : `(net 1 "${net}")`} ${name ? `(pinfunction "${name}")` : ''})`).join('\n  ')})`
const PCB = `(kicad_pcb (version 20240108) (generator "pcbnew")
  (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
  ${footprint('U1', 'LDO-33', [['1', 'GND', 'GND'], ['2', '+3V3', 'VO'], ['3', 'VBUS', 'VI'], ['4', 'unconnected-(U1-~{EN}-Pad4)', '~{EN}'], ['', undefined]], '(property "MPN" "LDO3300-33") (property "SPN1" "C12345")')}
  ${footprint('C1', '10uF', [['1', '+3V3'], ['2', 'GND']])}
  ${footprint('H1', 'Hole', [['', undefined]])}
  (gr_rect (start 0 0) (end 30 20) (layer "Edge.Cuts"))
  (segment (start 0 0) (end 1 1) (width 0.2) (layer "F.Cu") (net 1))
  (via (at 1 1) (size 0.6) (drill 0.3) (net 1)))`
const symbol = (ref, value, extra = '') => `(symbol (lib_id "Lib:${value}") (at 10 10 0) (uuid "u-${ref}") (property "Reference" "${ref}") (property "Value" "${value}") ${extra})`
const FLAG = '(symbol (lib_id "power:PWR_FLAG") (at 1 1 0)\n    (property "Reference" "#FLG01") (property "Value" "PWR_FLAG (\\")"))'
const SCH = `(kicad_sch (version 20231120) (generator "eeschema")
  (lib_symbols (symbol "power:PWR_FLAG" (power)))
  ${symbol('U1', 'LDO-33', '(property "MPN" "LDO3300-33") (property "ki_keywords" "x")')}
  ${FLAG}
  ${symbol('C1', '10uF')}
  (symbol (lib_id "power:GND") (property "Reference" "#PWR01") (property "Value" "GND")))`

const placed = (source, project = 'x') => placedSymbols(new Map([['x.kicad_sch', source]]), ['x.kicad_sch'], { project, locate: () => undefined })
const pads = object => Object.entries(object).map(([number, net]) => ({ number, net, name: '' }))
const table = object => pinTable(Object.entries(object).map(([ref, pins]) => ({ ref, pads: pads(pins) })))

async function folder(t, files = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-kicad-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const [name, data] of Object.entries(files)) {
    await mkdir(dirname(join(dir, name)), { recursive: true })
    await writeFile(join(dir, name), data)
  }
  return dir
}

test('S 表达式：引号、转义、空字符串；不完整的文件报错', () => {
  assert.deepEqual(parseSexpr('(a "b (c" (d "") "e\\"f\\\\" -1.5)'), ['a', 'b (c', ['d', ''], 'e"f\\', '-1.5'])
  for (const text of ['(a (b)', '(a))', '', '(a "b)']) assert.throws(() => parseSexpr(text), { code: 'BAD_KICAD' }, text)
  assert.doesNotThrow(() => parseSexpr(`(a "${'x'.repeat(3_000_000)}")`), '内嵌的图片很长，不能爆栈')
})

test('读 PCB：焊盘的引脚名和网络、板子尺寸；KiCad 6 的 fp_text 和 KiCad 10 不带编号的 net 也认', () => {
  const board = readBoard(PCB)
  assert.equal(board.copperLayers, 2)
  assert.deepEqual(board.outline, { width: 30, height: 20 })
  assert.deepEqual([board.tracks, board.vias, board.minTrack, board.minVia, board.minViaDrill], [1, 1, 0.2, 0.6, 0.3])
  const u1 = board.parts[0]
  assert.deepEqual(u1.pads[0], { number: '1', name: 'GND', net: 'GND' })
  assert.deepEqual(u1.fields, { MPN: 'LDO3300-33', SPN1: 'C12345' })
  const old = readBoard('(kicad_pcb (version 20211014) (footprint "R" (layer "B.Cu") (fp_text reference "R1") (fp_text value "1k") (pad "1" smd rect (net "A{slash}B"))))').parts[0]
  assert.deepEqual([old.ref, old.value, old.side, old.pads[0].net], ['R1', '1k', 'bottom', 'A/B'])
  assert.throws(() => readBoard('(kicad_sch)'), { code: 'BAD_KICAD' })
})

test('去掉 PWR_FLAG：只删放置的符号，电源符号和符号库定义不动，其余一字不改', () => {
  const { text, removed } = stripPowerFlags(SCH)
  assert.equal(removed, 1)
  assert.equal(text, SCH.replace(FLAG, ''))
  assert.deepEqual(stripPowerFlags(text), { text, removed: 0 })
  const custom = '(kicad_sch (symbol (lib_name "x") (lib_id "My:Flag") (property "Reference" "#FLG02")))'
  assert.equal(stripPowerFlags(custom).removed, 1, '自己库里的也认位号 #FLG')
})

test('核对：网络名不同不算错，并网、断开、少引脚、少器件都报出来', () => {
  const want = table({ U1: { 1: 'GND', 2: '+3V3', 3: 'VBUS', 4: 'unconnected-(U1-Pad4)' }, C1: { 1: '+3V3', 2: 'GND' }, H1: {} })
  const same = comparePins(want, table({ U1: { 1: 'GND', 2: '$1N5', 3: '$1N6', 4: '' }, C1: { 1: '$1N5', 2: 'GND' } }))
  assert.equal(same.ok, true)
  assert.deepEqual([same.parts, same.pins, same.idleParts], [2, 6, ['H1']])

  const merged = comparePins(want, table({ U1: { 1: '+3V3', 2: '+3V3', 3: 'VBUS', 4: '' }, C1: { 1: '+3V3', 2: '+3V3' } }))
  assert.equal(merged.ok, false)
  assert.deepEqual(merged.merged.map(item => [item.net, item.from.map(from => from.net).sort()]), [['+3V3', ['+3V3', 'GND']]])

  const split = comparePins(want, table({ U1: { 1: 'GND', 2: 'A', 3: 'VBUS', 4: '' }, C1: { 1: '', 2: 'GND' } }))
  assert.deepEqual(split.split, [{ net: '+3V3', into: [{ net: 'A', pins: ['U1.2'] }, { net: '', pins: ['C1.1'] }] }])

  const open = comparePins(want, table({ U1: { 1: 'GND', 2: 'A', 3: 'VBUS', 4: 'VBUS' }, C1: { 1: 'A', 2: 'GND' } }))
  assert.equal(open.merged.length, 1, '本来悬空的引脚接到了别的网络')

  const lost = comparePins(want, table({ U1: { 1: 'GND', 2: 'A', 3: 'V' }, X9: { 1: 'A' } }))
  assert.deepEqual([lost.missingParts, lost.extraParts, lost.missingPins], [['C1'], ['X9'], []], '丢的 U1.4 本来就悬空，不算')
  assert.deepEqual(comparePins(want, table({ U1: { 1: 'GND', 2: 'A' }, C1: { 1: 'A', 2: 'GND' } })).missingPins, ['U1.3'])
  assert.deepEqual(comparePins(table({ U1: { 1: 'A', 2: 'A' } }), table({ U1: { 1: '', 2: '' } })).split[0].into, [{ net: '', pins: ['U1.1', 'U1.2'] }], '全断开也要报')
})

test('核对：多单元符号合到一个位号，封装上同号的几个焊盘只算一个引脚', () => {
  const want = pinTable([{ ref: 'U1', pads: [...pads({ 1: 'A', 5: 'B' }), { number: '9', net: 'GND' }, { number: '9', net: 'GND' }] }])
  const got = pinTable([{ ref: 'U1', pads: pads({ 1: 'x' }) }, { ref: 'U1', pads: pads({ 5: 'y', 9: 'GND' }) }])
  assert.deepEqual([comparePins(want, got).ok, comparePins(want, got).pins], [true, 3])
})

test('核对：同号焊盘、同位号的封装少了，数个数能查出来', () => {
  const board = [{ ref: 'J1', pads: [...pads({ 1: 'VBUS' }), { number: 'S1', net: 'GND' }, { number: 'S1', net: 'GND' }] }, { ref: 'REF**', pads: [] }, { ref: 'REF**', pads: [] }]
  const got = [{ ref: 'J1', pads: pads({ 1: 'VBUS', S1: 'GND' }) }, { ref: 'REF**', pads: [] }]
  assert.equal(comparePins(pinTable(board), pinTable(got)).ok, true, '逐引脚看不出来')
  assert.deepEqual(compareCounts(board, got), [{ item: 'J1.S1', want: 2, got: 1 }, { item: 'REF**', want: 2, got: 1 }])
  assert.deepEqual(compareCounts(board, board), [])
})

test('核对：原工程里本来就只在一边的器件不算导入的错', () => {
  const diff = comparePins(table({ U1: { 1: 'A' }, H1: { 1: 'GND' }, C1: { 1: 'A' } }), table({ U1: { 1: 'A' }, MK1: { 1: 'x' }, Z9: { 1: 'x' } }))
  settleParts(diff, ['U1', 'C1', 'MK1'])
  assert.deepEqual([diff.missingParts, diff.boardOnly, diff.extraParts, diff.schematicOnly, diff.ok], [['C1'], ['H1'], ['Z9'], ['MK1'], false])
  assert.equal(settleParts(comparePins(table({ U1: { 1: 'A' }, H1: { 1: 'GND' } }), table({ U1: { 1: 'A' } })), ['U1']).ok, true)
})

test('核对器件字段：丢了、变了的列出来，空的和 ki_ 开头的不管；器件没了也列出来', () => {
  const symbols = placed(SCH)
  assert.deepEqual(symbols.map(item => item.ref), ['U1', 'C1'], '电源符号不算器件')
  assert.deepEqual(compareFields(symbols, new Map([['U1', { Value: 'LDO-33' }], ['C1', { Value: '1uF' }]])),
    { checked: 3, missing: [], lost: [{ ref: 'U1', field: 'MPN', want: 'LDO3300-33', got: '' }, { ref: 'C1', field: 'Value', want: '10uF', got: '1uF' }] })
  assert.deepEqual(compareFields(symbols, new Map([['C1', { Value: '10uF' }]])).missing, ['U1'])
})

test('展开原理图：位号按工程名和放置路径取，别的工程和删掉的图页留下的旧位号不算', () => {
  const at = (project, path, ref) => `(project "${project}" (path "${path}" (reference "${ref}") (unit 1)))`
  const sheet = (id, file) => `(sheet (uuid "${id}") (property "Sheetname" "s") (property "Sheetfile" "${file}"))`
  const files = new Map([
    ['x.kicad_sch', `(kicad_sch (uuid "top") ${sheet('a', 'amp.kicad_sch')} ${sheet('b', 'amp.kicad_sch')} ${symbol('R1', '1k', `(instances ${at('old', '/top', 'R2')} ${at('x', '/top', 'R1')})`)})`],
    ['amp.kicad_sch', `(kicad_sch (uuid "amp") ${symbol('R201', '10k', `(instances (project "x" (path "/top/a" (reference "R201")) (path "/top/b" (reference "R301")) (path "/top/gone" (reference "R401"))))`)})`],
  ])
  const options = { project: 'x', locate: (_from, file) => file }
  assert.deepEqual(placedSymbols(files, ['x.kicad_sch'], options).map(item => [item.ref, item.value]), [['R1', '1k'], ['R201', '10k'], ['R301', '10k']])
  // KiCad 6：位号集中写在顶层图里。
  const six = new Map([
    ['x.kicad_sch', `(kicad_sch (uuid "top") ${sheet('a', 'amp.kicad_sch')} ${sheet('b', 'amp.kicad_sch')} (symbol_instances (path "/a/u-R?" (reference "R5") (unit 1)) (path "/b/u-R?" (reference "R6") (unit 1))))`],
    ['amp.kicad_sch', `(kicad_sch (uuid "amp") ${symbol('R?', '10k')})`],
  ])
  assert.deepEqual(placedSymbols(six, ['x.kicad_sch'], options).map(item => item.ref), ['R5', 'R6'])
  files.set('amp.kicad_sch', `(kicad_sch ${sheet('a', 'amp.kicad_sch')})`)
  assert.throws(() => placedSymbols(files, ['x.kicad_sch'], options), /循环引用/u)
})

test('统一格式的网表：连接取 PCB，引脚名缺了取符号，型号和料号认得出来', () => {
  const schematic = [
    { ref: 'U1', value: 'LDO-33', footprint: '', fields: {}, pads: [{ number: '1', name: 'GND', net: 'GND' }, { number: '4', name: '~EN~', net: '' }, { number: '5', name: 'NC', net: '' }] },
    { ref: 'C1', value: '10uF', footprint: '', fields: {}, pads: [{ number: '1', name: 'P', net: 'x' }] },
  ]
  const netlist = buildNetlist(readBoard(PCB).parts, schematic)
  const u1 = netlist.parts.find(part => part.ref === 'U1')
  assert.deepEqual([u1.mpn, u1.lcsc, netlist.parts.length], ['LDO3300-33', 'C12345', 2], '没有编号焊盘的安装孔不进网表')
  assert.deepEqual(u1.pins.at(-1), { number: '5', name: 'NC', net: '', no_pad: true })
  assert.deepEqual(netlist.nets.find(net => net.name === '+3V3').pins, ['C1.1(P)', 'U1.2(VO)'])
  assert.deepEqual(netlist.no_connect, ['U1.4(~{EN})', 'U1.5(NC)'])
  const alone = buildNetlist(undefined, [...schematic, { ref: 'U1', value: '', footprint: '', fields: {}, pads: [{ number: '9', name: 'B', net: 'x' }] }])
  assert.deepEqual(alone.parts.find(part => part.ref === 'U1').pins.map(pin => pin.number), ['1', '4', '5', '9'], '没有 PCB 时用原理图，多单元合并')
})

test('统一格式的网表：C1001 这样的位号不当成立创编号；原理图多出的引脚用 PCB 的网络名', () => {
  const board = [{ ref: 'C1001', value: '1u', footprint: '', pads: pads({ 1: 'Net-(U1-FB)' }) }, { ref: 'U1', value: 'x', footprint: '', pads: pads({ 1: 'Net-(U1-FB)' }) }]
  const drawn = [{ ref: 'C1001', value: '1u', footprint: '', fields: { Note: 'C1001', LCSC: 'C15849' }, pads: pads({ 1: '$1N5' }) }, { ref: 'U1', value: 'x', footprint: '', fields: {}, pads: pads({ 1: '$1N5', 9: '$1N5' }) }]
  const netlist = buildNetlist(board, drawn)
  assert.equal(netlist.parts[0].lcsc, 'C15849')
  assert.deepEqual(netlist.nets, [{ name: 'Net-(U1-FB)', pins: ['C1001.1', 'U1.1', 'U1.9'] }])
  assert.equal(buildNetlist(undefined, [{ ...drawn[0], fields: { Note: 'C1001' } }]).parts[0].lcsc, undefined)
})

test('不贴的器件：写明的标 dnp；只勾了不进 BOM 的另外标，不当成不贴', () => {
  const values = { DNP: true, '10k DNP': true, '1uF/DNI': true, 'Do Not Populate': true, 不贴: true, NC: true, '10k': undefined, 'DNPX-01': undefined, 'NC7SZ125': undefined, '10uF NOPOP': true, 'No Stuff': true, 'not fitted': true, 'Do-Not-Populate': true, unpopulated: true, GPIO_DNS: undefined }
  for (const [value, dnp] of Object.entries(values)) assert.equal(placed(`(kicad_sch ${symbol('C1', value)})`)[0].dnp, dnp, value)
  const flags = extra => { const [{ dnp, no_bom }] = placed(`(kicad_sch ${symbol('C1', '1nF', extra)})`); return [dnp, no_bom] }
  assert.deepEqual([flags('(in_bom no)'), flags('(in_bom yes) (dnp no)'), flags('(in_bom no) (dnp yes)')], [[undefined, true], [undefined, undefined], [true, undefined]])

  // KiCad 6 常用字段标。
  for (const [field, dnp] of [['"DNP" "DNP"', true], ['"Config" "DNF"', true], ['"DNP" "yes"', true], ['"DNP" "0"', undefined], ['"Note" "see DNP list"', undefined]]) assert.equal(flags(`(property ${field})`)[0], dnp, field)

  // KiCad 8 起整张子图也能标，里面的都算。
  const files = new Map([['x.kicad_sch', '(kicad_sch (uuid "top") (sheet (uuid "a") (in_bom no) (dnp yes) (property "Sheetfile" "s.kicad_sch")) (sheet (uuid "b") (in_bom no) (property "Sheetfile" "s.kicad_sch")))'], ['s.kicad_sch', `(kicad_sch ${symbol('R1', '1k')})`]])
  assert.deepEqual(placedSymbols(files, ['x.kicad_sch'], { project: 'x', locate: (_from, file) => file }).map(item => [item.dnp, item.no_bom]), [[true, undefined], [undefined, true]])

  const pcb = attr => readBoard(`(kicad_pcb ${footprint('C1', '1nF', [['1', 'A'], ['2', 'B']], `(attr smd ${attr})`)})`).parts
  const mark = (attr, symbols) => { const [{ dnp, no_bom }] = buildNetlist(pcb(attr), [], symbols).parts; return [dnp, no_bom] }
  assert.deepEqual([mark('dnp'), mark('exclude_from_bom'), mark('')], [[true, undefined], [undefined, true], [undefined, undefined]])
  assert.deepEqual([mark('', [{ ref: 'C1', dnp: true }]), mark('', [{ ref: 'C1', no_bom: true }]), mark('exclude_from_bom', [{ ref: 'C1', dnp: true }]), mark('', [{ ref: 'C2', dnp: true }])], [[true, undefined], [undefined, true], [true, undefined], [undefined, undefined]], 'PCB 没同步时取原理图的')
  // 原理图和 PCB 不同步：用 PCB 的，另外记下。
  const synced = (attr, symbols) => { const [{ value, schematic_value, dnp_only_pcb }] = buildNetlist(pcb(attr), [], symbols).parts; return [value, schematic_value, dnp_only_pcb] }
  assert.deepEqual([synced('', [{ ref: 'C1', value: '22nF' }]), synced('', [{ ref: 'C1', value: ' 1nF ' }]), synced('dnp', [{ ref: 'C1', value: '1nF' }]), synced('dnp', [])], [['1nF', '22nF', undefined], ['1nF', undefined, undefined], ['1nF', undefined, true], ['1nF', undefined, undefined]])
  assert.deepEqual(placementTexts(new Map([['a.kicad_sch', '(kicad_sch (text "LF Crystal\nDo Not Populate" (at 1 1)) (text "Buttons") (text_box "DNP: C1"))']])), [{ file: 'a.kicad_sch', text: 'LF Crystal Do Not Populate' }, { file: 'a.kicad_sch', text: 'DNP: C1' }])
})

test('原图的分块：各种画法的框都认，框里的字跟着走', () => {
  const at = (ref, x, y) => `(symbol (lib_id "L:R") (at ${x} ${y} 0) (uuid "u-${ref}-${x}") (property "Reference" "${ref}") (property "Value" "1k"))`
  const say = (text, x, y) => `(text "${text}" (at ${x} ${y} 0))`
  const line = (...points) => `(polyline (pts ${points.map(([x, y]) => `(xy ${x} ${y})`).join(' ')}))`
  const box = (x1, y1, x2, y2) => [[[x1, y1], [x2, y1]], [[x2, y2], [x2, y1]], [[x2, y2], [x1, y2]], [[x1, y1], [x1, y2]]].map(ends => line(...ends)).join(' ')
  const areas = (body, more = {}) => {
    const files = new Map([['x.kicad_sch', `(kicad_sch (uuid "top") ${body})`], ...Object.entries(more)])
    return drawnAreas(files, placedSymbols(files, ['x.kicad_sch'], { project: 'x', locate: (_from, file) => file })).map(({ sheet, texts, refs }) => [...(sheet === undefined ? [] : [sheet]), texts.join('|'), refs.join(' ')])
  }
  const same = [['A|note', 'R1 R2'], ['B', 'R3']]
  const inside = `${at('R2', 20, 20)} ${at('R1', 10, 10)} ${at('R3', 60, 10)} ${say('note', 10, 30)} ${say('A', 5, 5)} ${say('B', 55, 5)} ${at('R9', 200, 200)}`
  const both = (first, second) => areas(`${inside} ${first} ${second}`).sort()
  assert.deepEqual(both(box(0, 0, 40, 40), box(50, 0, 90, 40)), same, '四条线拼的；框外的 R9 不列')
  assert.deepEqual(both('(rectangle (start 0 0) (end 40 40))', line([50, 0], [90, 0], [90, 40], [50, 40], [50, 0])), same, '矩形、闭合折线')
  assert.deepEqual(both(box(0, 0, 50, 40), box(50, 0, 90, 40)), same, '共用一条边')
  assert.deepEqual(both(box(0, 0, 90, 40), line([50, 0], [50, 40])), same, '一个大框中间画条线分成两块')
  assert.deepEqual(both(box(0, 0, 50, 40), box(50, 2, 90, 30)), [['A|note', 'R1 R2'], ['B', 'R3']], '小框贴着大框的一段边')
  assert.deepEqual(both(`${box(0, 0, 40, 40)} ${line([0, 0], [-20, -20])} ${line([-20, -20], [-30, 0])}`, box(50, 0, 90, 40)), same, '框角上多出的线不影响')
  assert.deepEqual(both(`${box(0, 0, 40, 40)} (rectangle (start 0 0) (end 40 7))`, box(50, 0, 90, 40)), same, '标题写在没有器件的小框里')
  assert.deepEqual(areas(`${box(0, 10, 40, 40)} ${say('Above', 2, 7)} ${say('Far', 2, 1)} ${at('R1', 10, 20)}`), [['Above', 'R1']], '标题写在框的上边线外面')
  assert.deepEqual(areas(`${box(0, 0, 90, 90)} ${say('Outer', 5, 5)} ${box(10, 10, 40, 40)} ${at('R1', 20, 20)} ${at('R2', 60, 60)}`), [['', 'R1'], ['Outer', 'R2']], '框套着框算里面的')
  assert.deepEqual(areas(`(text_box "T" (at 0 0 0) (size 40 40) (stroke (width 0))) ${at('R1', 10, 10)}`), [['T', 'R1']])
  assert.deepEqual(areas(`(text_box "T" (at 0 0 0) (size 40 40) (stroke (width -1))) ${at('R1', 10, 10)}`), [], '不画边框的文字框不算')
  assert.deepEqual(areas(`${line([0, 0], [40, 0])} ${at('R1', 10, 10)}`), [], '单独一条线不是框')

  const sheet = (id, name) => `(sheet (uuid "${id}") (property "Sheetname" "${name}") (property "Sheetfile" "s.kicad_sch"))`
  const child = `(kicad_sch ${say('amp', 1, 1)} (symbol (lib_id "L:R") (at 5 5 0) (property "Reference" "R1") (instances (project "x" (path "/top/a" (reference "R1")) (path "/top/b" (reference "R2"))))))`
  assert.deepEqual(areas(`${sheet('a', 'Left')} ${sheet('b', 'Right')} ${at('R7', 1, 1)}`, { 's.kicad_sch': child }), [['Left', 'amp', 'R1'], ['Right', 'amp', 'R2']], '同一张子图放两次，各算一块')
})

test('网表带上 KiCad 标的引脚类型', () => {
  const board = readBoard('(kicad_pcb (footprint "U" (fp_text reference "U1") (pad "1" smd (net "A") (pinfunction "VDD") (pintype "power_in")) (pad "2" smd (net "unconnected-(U1-Pad2)") (pintype "output+no_connect")) (pad "3" smd (net "B"))))')
  assert.deepEqual(buildNetlist(board.parts, []).parts[0].pins, [{ number: '1', name: 'VDD', net: 'A', type: 'power_in' }, { number: '2', name: '', net: '', type: 'output' }, { number: '3', name: '', net: 'B' }])
})

test('分析：电源网络、只接一个引脚的网络、缺型号的器件；立创编号对不上的列出来', async () => {
  const netlist = {
    parts: [{ ref: 'U1', value: 'SY8088', pins: [] }, { ref: 'R1', value: '1k', pins: [] }],
    nets: [{ name: '+3V3', pins: ['a', 'b'] }, { name: '/SDA', pins: ['U1.1'] }, { name: 'Net-(U1-X)', pins: ['U1.2'] }],
  }
  const result = analyze(netlist)
  assert.deepEqual([result.power, result.lonely, result.noMpn], [[{ net: '+3V3', pins: 2 }], [{ net: '/SDA', pin: 'U1.1' }], [{ ref: 'U1', value: 'SY8088' }]])

  assert.ok(samePart('MCP73831T-2ACI/OT', 'MCP73831T-2ACI OT') && samePart('SY8088', 'SY8088AAC'))
  const library = { getByLcscIds: async ids => ids.filter(id => id !== 'C99').map(id => ({ lcsc: id, mpn: 'TYPE-C-31-M-12' })) }
  const checked = await checkLcsc([
    { ref: 'J1', value: 'USB4105-GF-A', lcsc: 'C1' }, { ref: 'J2', value: 'TYPE-C-31-M-12', lcsc: 'C1' }, { ref: 'J3', value: 'C1', mpn: 'C1', lcsc: 'C1' },
    { ref: 'D2', value: 'LED', lcsc: 'C1' }, { ref: 'U3', value: 'TYPE-C-31', mpn: 'TYPE-C-31-M-99', lcsc: 'C1' }, { ref: 'U9', value: 'X100', lcsc: 'C99' }, { ref: 'R1', value: '1k', lcsc: 'C1' },
  ], library)
  assert.deepEqual(checked, { checked: 6, missing: [{ ref: 'U9', lcsc: 'C99' }], mismatch: [{ ref: 'J1', written: 'USB4105-GF-A', lcsc: 'C1', found: 'TYPE-C-31-M-12' }, { ref: 'U3', written: 'TYPE-C-31-M-99', lcsc: 'C1', found: 'TYPE-C-31-M-12' }] })
})

test('找工程：有 .kicad_pro 按它认；几个工程时要指定；只取被引用的图', async (t) => {
  assert.deepEqual(findProjects(['a/x.kicad_pro', 'a/x.kicad_pcb', 'b/y.kicad_pcb']), [{ dir: 'a', name: 'x' }])
  const sheet = name => `(sheet (at 1 1) (property "Sheetname" "s") (property "Sheetfile" "${name}"))`
  const dir = await folder(t, {
    'LICENSE': 'MIT',
    'a/x.kicad_pro': '{}', 'a/x.kicad_pcb': PCB, 'a/x.kicad_sch': `(kicad_sch ${sheet('sub/one.kicad_sch')})`,
    'a/sub/one.kicad_sch': `(kicad_sch ${sheet('two.kicad_sch')})`, 'a/sub/two.kicad_sch': '(kicad_sch)', 'a/old.kicad_sch': '(kicad_sch)',
    'b/y.kicad_pro': '{}', 'b/y.sch': 'EESchema Schematic File Version 4', 'b/y.kicad_pcb': PCB,
    'c/z.kicad_pro': '{}', 'c/z.kicad_sch': `(kicad_sch ${sheet('gone.kicad_sch')})`,
  })
  await assert.rejects(localSource(dir), /有 3 个工程，用 --project 指定一个：a\/x、b\/y、c\/z/u)
  const source = await localSource(dir, { project: 'x' })
  assert.deepEqual(source.files.map(([name]) => name), ['sub/one.kicad_sch', 'sub/two.kicad_sch', 'x.kicad_pcb', 'x.kicad_pro', 'x.kicad_sch'])
  assert.deepEqual(source.licenses.map(([name]) => name), ['LICENSE'])
  assert.match((await localSource(dir, { project: 'b/y' })).skipped, /KiCad 5 以前的 \.sch 旧格式/u)
  await assert.rejects(localSource(join(dir, 'c')), /子图 gone\.kicad_sch 找不到/u)
  await assert.rejects(localSource(join(dir, 'none')), { code: 'BAD_KICAD' })

  // 顶层和子目录里有同名工程：报错里列的写法照抄能选中；结果目录里的副本不算工程。
  const same = await folder(t, { 'x.kicad_pro': '{}', 'x.kicad_pcb': PCB, 'old/x.kicad_pro': '{}', 'old/x.kicad_pcb': PCB, 'out/source/x.kicad_pro': '{}' })
  assert.equal((await localSource(same, { project: 'x', skip: join(same, 'out') })).origin.project, 'x')
  await assert.rejects(localSource(same, { skip: join(same, 'out') }), /有 2 个工程/u)

  // 引用的大小写和文件名不同；KiCad 10 的几张顶层图；原理图和工程不同名。
  const loose = await folder(t, { 'x.kicad_pro': '{"schematic":{"top_level_sheets":[{"filename":"x.kicad_sch"},{"filename":"power.kicad_sch"}]}}', 'x.kicad_sch': `(kicad_sch ${sheet('Amp.kicad_sch')})`, 'amp.kicad_sch': '(kicad_sch)', 'power.kicad_sch': '(kicad_sch)' })
  const found = await localSource(loose)
  assert.deepEqual([found.roots, found.files.length], [['x.kicad_sch', 'power.kicad_sch'], 4])
  assert.match(found.notes[0], /2 张顶层原理图/u)
  const other = await localSource(await folder(t, { 'x.kicad_pro': '{}', 'x.kicad_pcb': PCB, 'main.kicad_sch': '(kicad_sch)' }))
  assert.match(other.skipped, /没有和工程同名的 x\.kicad_sch.*main\.kicad_sch/u)
})

test('打包：子目录里的子图挪到顶层并改写引用，去掉 PWR_FLAG，内容能原样解出来', () => {
  const file = (name, text) => [name, Buffer.from(text)]
  const files = [file('sub/one.kicad_sch', '(kicad_sch (sheet (property "Sheetfile" "two.kicad_sch")))'), file('sub/two.kicad_sch', '(kicad_sch)'), file('sub_two.kicad_sch', '(kicad_sch)'),
    file('x.kicad_pcb', PCB), file('x.kicad_sch', `(kicad_sch ${FLAG} (sheet (property "Sheetfile" "sub/one.kicad_sch")) (text "Sheetfile sub/one.kicad_sch"))`)]
  const prepared = prepareImport(files)
  const packed = unzip(prepared.zip)
  const read = name => (packed instanceof Map ? packed.get(name) : packed[name] ?? packed.find?.(item => item.name === name)?.data)?.toString('utf8')
  assert.equal(read('sub_one.kicad_sch'), '(kicad_sch (sheet (property "Sheetfile" "sub_two_2.kicad_sch")))', '名字撞了就另起')
  assert.equal(read('x.kicad_sch'), '(kicad_sch  (sheet (property "Sheetfile" "sub_one.kicad_sch")) (text "Sheetfile sub/one.kicad_sch"))')
  assert.equal(read('x.kicad_pcb'), PCB)
  assert.equal(prepared.powerFlagsRemoved, 1)
  assert.equal(prepareImport(files).sha256, prepared.sha256)
  assert.equal(renameSheetFiles(SCH, () => 'x'), SCH, '没有子图时不动')
  assert.equal(zip([]).length, 22)
})

/** 假的 GitHub：commits、git/trees 和 raw。 */
function github(files, { broken } = {}) {
  const calls = []
  const sizes = Object.entries(files).map(([path, data]) => ({ type: 'blob', path, size: Buffer.byteLength(data) }))
  const fetchImpl = async (url) => {
    calls.push(url)
    const reply = body => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from(body) })
    if (url.includes('/commits/')) return reply(JSON.stringify({ sha: 'f'.repeat(40) }))
    if (url.includes('/git/trees/')) return reply(JSON.stringify({ tree: sizes, truncated: false }))
    const path = decodeURIComponent(url.split(`${'f'.repeat(40)}/`)[1])
    if (path === broken) return reply('半截')
    return files[path] === undefined ? { ok: false, status: 404 } : reply(files[path])
  }
  return { fetchImpl, calls }
}

test('从 GitHub 取：设了 GITHUB_TOKEN 时只发给接口，不发给下载地址', async (t) => {
  const saved = process.env.GITHUB_TOKEN
  process.env.GITHUB_TOKEN = 'test-token'
  t.after(() => { if (saved === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = saved })
  const seen = []
  const { fetchImpl } = github({ 'x.kicad_pcb': PCB })
  await githubSource({ repo: 'a/b', fetchImpl: (url, options) => { seen.push([new URL(url).host, 'authorization' in options.headers]); return fetchImpl(url) } })
  assert.deepEqual(seen, [['api.github.com', true], ['api.github.com', true], ['raw.githubusercontent.com', false]])
})

test('从 GitHub 取：锁定提交号，只下载要用的文件，没下全就报错', async () => {
  const files = { 'LICENSE': 'MIT', 'README.md': 'x', 'hw/x.kicad_pro': '{}', 'hw/x.kicad_pcb': PCB, 'hw/x.kicad_sch': SCH, 'old/y.kicad_pro': '{}', 'old/y.kicad_pcb': PCB }
  const { fetchImpl, calls } = github(files)
  const source = await githubSource({ repo: 'https://github.com/a/b.git', path: '/hw/', fetchImpl })
  assert.deepEqual(source.origin, { type: 'github', repo: 'https://github.com/a/b', commit: 'f'.repeat(40), project: 'hw/x' })
  assert.deepEqual(source.files.map(([name]) => name), ['x.kicad_pcb', 'x.kicad_pro', 'x.kicad_sch'])
  assert.ok(!calls.some(url => url.includes('README') || url.includes('old/')))
  await assert.rejects(githubSource({ repo: 'a/b', fetchImpl }), /有 2 个工程/u)
  await assert.rejects(githubSource({ repo: 'a/b', path: 'hw', fetchImpl: github(files, { broken: 'hw/x.kicad_pcb' }).fetchImpl }), /没下载全/u)
  await assert.rejects(githubSource({ repo: 'https://gitlab.com/a/b', fetchImpl }), /只认 GitHub/u)
  const evil = { 'x.kicad_pro': '{}', 'x.kicad_pcb': PCB, 'LICENSE\\..\\..\\evil.bat': 'x', '..\\pwn.kicad_pro': '{}', 'C:x.kicad_pro': '{}' }
  const safe = await githubSource({ repo: 'a/b', fetchImpl: github(evil).fetchImpl })
  assert.deepEqual([safe.name, safe.licenses], ['x', []], '名字里带反斜杠、冒号的不碰')
})

// ---- 整个流程，编辑器换成假的 ----

const props = (ref, value, more = {}) => ({ Designator: ref, Value: value, Device: 'd', ...more })
const imported = (change = {}) => ({
  schematic: [
    { props: props('U1', 'LDO-33', { MPN: 'LDO3300-33' }), pins: [['1', 'GND', 'GND'], ['2', 'VO', '$1N1'], ['3', 'VI', 'VBUS'], ['4', '~EN~', '']] },
    { props: props('C1', '10uF'), pins: [['1', '1', '$1N1'], ['2', '2', 'GND']] },
  ],
  board: [
    { ref: 'U1', pads: [['1', 'GND'], ['2', '+3V3'], ['3', 'VBUS'], ['4', 'unconnected-(U1-~{EN}-Pad4)']] },
    { ref: 'C1', pads: [['1', '+3V3'], ['2', 'GND']] }, { ref: 'H1', pads: [] },
  ],
  erc: [], pcbs: [{ name: 'x', unrouted: 0, drc: { state: 'failed', total: 3, types: [{ name: 'Safe Spacing', count: 3 }], violations: [] } }],
  epro2: Buffer.from('epro').toString('base64'), png: Buffer.from('png').toString('base64'), ...change,
})
function fakeEditor(result = imported(), { gone = new Set() } = {}) {
  const calls = []
  return {
    calls,
    async import({ name }) { calls.push('import'); return { uuid: `p${calls.length}`, name, editor: '4.1.140' } },
    async read({ uuid }) { calls.push(`read ${uuid}`); if (gone.has(uuid)) throw new EdaError('编辑器执行失败：工程打不开（可能已经删掉）'); return result },
  }
}
const library = { getByLcscIds: async ids => ids.map(id => ({ lcsc: id, mpn: 'LDO3300-33' })) }
const PROJECT = { 'x.kicad_pro': '{}', 'x.kicad_pcb': PCB, 'x.kicad_sch': SCH }

test('整个流程：核对一致时 ok，写出报告、网表、原文件；同一份再跑不重新导入', async (t) => {
  const [src, dir] = [await folder(t, PROJECT), await folder(t)]
  const editor = fakeEditor()
  const result = await importKicad({ dir, src }, { editor, library })
  assert.equal(result.ok, true, JSON.stringify(result.problems))
  assert.deepEqual([result.parts, result.checked], [2, { board: 6, schematic: 6, fields: 3 }])
  assert.deepEqual((await readdir(dir)).sort(), ['checks.json', 'import.json', 'netlist.json', 'project.epro2', 'report.md', 'schematic.png', 'source'])
  assert.equal(await readFile(join(dir, 'source', 'x.kicad_sch'), 'utf8'), SCH, '存的是原文件，不是改过的')
  const report = await readFile(join(dir, 'report.md'), 'utf8')
  for (const line of ['PCB：一致', '原理图：一致', '去掉了 1 个 PWR_FLAG', 'Safe Spacing 3']) assert.ok(report.includes(line), line)

  assert.match((await importKicad({ dir, src }, { editor, library })).notes[0], /没有重新导入/u)
  assert.deepEqual(editor.calls, ['import', 'read p1', 'read p1'])
  await importKicad({ dir, src, fresh: true }, { editor, library })
  assert.equal(editor.calls[3], 'import', '--fresh 重新导入')
  // 工程文件里的账号信息（编造的）存之前清掉；读不懂的照样存，但要提醒。
  const account = user => zip([['x.epru', Buffer.from(`{"type":"DOCHEAD","ticket":1}||{"docType":"PCB","user":${JSON.stringify(user)}}|\n`)]])
  const named = fakeEditor(imported({ epro2: account({ uuid: 'u1', nickname: '测试员', username: 'demo_user_01' }).toString('base64') }))
  assert.equal((await importKicad({ dir, src }, { editor: named, library })).warnings, undefined)
  assert.deepEqual(await readFile(join(dir, 'project.epro2')), account({}))
  assert.match(result.warnings[0], /账号信息.*没有清掉/u)
  // 打不开时不自作主张重建，也不留下上次的“一致”。
  const gone = fakeEditor(imported(), { gone: new Set(['p4']) })
  await assert.rejects(importKicad({ dir, src }, { editor: gone, library }), /工程打不开/u)
  assert.deepEqual([gone.calls, (await readdir(dir)).sort()], [['read p4'], ['import.json', 'source']])
})

test('整个流程：不贴的器件在返回和报告里都列出来，网表带格式版本', async (t) => {
  const files = { ...PROJECT, 'x.kicad_sch': SCH.replace('"C1") (property "Value" "10uF")', '"C1") (property "Value" "10uF") (in_bom no)').replace('(lib_symbols', '(text "Do not populate!" (at 2 2 0)) (rectangle (start 0 0) (end 50 50)) (lib_symbols') }
  const dir = await folder(t)
  const result = await importKicad({ dir, src: await folder(t, files) }, { editor: fakeEditor(), library })
  assert.deepEqual([result.ok, result.dnp, result.no_bom], [true, undefined, ['C1']])
  const report = await readFile(join(dir, 'report.md'), 'utf8')
  for (const line of [/勾了不进 BOM，但没有写明不贴：C1。/u, /“Do not populate!”（x\.kicad_sch）/u, /\| C1 \|.*\| 不进 BOM \|/u]) assert.match(report, line)
  const netlist = JSON.parse(await readFile(join(dir, 'netlist.json'), 'utf8'))
  assert.deepEqual([netlist.format, netlist.parts[0].no_bom, netlist.areas], [2, true, [{ texts: ['Do not populate!'], refs: ['C1', 'U1'] }]])
  assert.match(report, /## 原图的分块[\s\S]*\| Do not populate! \| C1、U1 \|/u)
  const stale = { ...PROJECT, 'x.kicad_sch': SCH.replaceAll('10uF', '22uF'), 'x.kicad_pcb': PCB.replace('(property "Value" "10uF")', '(property "Value" "10uF") (attr smd dnp)') }
  const other = await folder(t)
  const changed = imported()
  changed.schematic[1].props.Value = '22uF'
  assert.deepEqual((await importKicad({ dir: other, src: await folder(t, stale) }, { editor: fakeEditor(changed), library })).ok, true)
  const lines = await readFile(join(other, 'report.md'), 'utf8')
  assert.match(lines, /只有 PCB 标了不贴、原理图没有标：C1/u)
  assert.match(lines, /网表用的是 PCB 的：C1（原理图 22uF，PCB 10uF）/u)
})

test('整个流程：导入把网络并错时 ok 为 false，网表仍以 KiCad 的 PCB 为准', async (t) => {
  const [src, dir] = [await folder(t, PROJECT), await folder(t)]
  const bad = imported()
  bad.schematic[0].pins = [['1', 'GND', '+3V3'], ['2', 'VO', '+3V3'], ['3', 'VI', '+3V3'], ['4', '~EN~', '']]
  bad.schematic[1].pins = [['1', '1', '+3V3'], ['2', '2', '+3V3']]
  const result = await importKicad({ dir, src }, { editor: fakeEditor(bad), library })
  assert.equal(result.ok, false)
  assert.match(result.problems[0], /原理图：网络 \+3V3 把本来分开的 3 个网络连到了一起/u)
  const netlist = JSON.parse(await readFile(join(dir, 'netlist.json'), 'utf8'))
  assert.deepEqual([netlist.ok, netlist.nets.find(net => net.name === 'GND').pins], [false, ['C1.2', 'U1.1(GND)']])
})

test('整个流程：没有 PCB 时不说核对过；读回失败后重跑接着用已建的工程；目录不混用', async (t) => {
  const [src, dir] = [await folder(t, { 'x.kicad_sch': SCH }), await folder(t)]
  const failing = fakeEditor()
  failing.read = async () => { throw new EdaError('编辑器 30 秒没有响应') }
  await assert.rejects(importKicad({ dir, src }, { editor: failing, library }), /没有响应/u)
  const editor = fakeEditor(imported({ board: [], pcbs: [] }))
  const result = await importKicad({ dir, src }, { editor, library: { getByLcscIds: async () => { throw new Error('没登录') } } })
  assert.deepEqual(editor.calls, ['read p1'], '不再建一个')
  assert.deepEqual([result.ok, result.verified], [false, false])
  assert.match(await readFile(join(dir, 'report.md'), 'utf8'), /\*\*没有核对连接\*\*/u)

  const other = await folder(t, PROJECT)
  await assert.rejects(importKicad({ dir, src: other }, { editor, library }), /已经是另一个工程的结果/u)
  await assert.rejects(importKicad({ dir }, { editor, library }), { code: 'BAD_ARGS' })
  await assert.rejects(importKicad({ dir, src, commit: 'x' }, { editor, library }), { code: 'BAD_ARGS' })
})

test('整个流程：PCB 是空的不能当对照，不报一致；网表取导入后的原理图', async (t) => {
  const src = await folder(t, { ...PROJECT, 'x.kicad_pcb': '(kicad_pcb (version 20240108))' })
  const result = await importKicad({ dir: await folder(t), src }, { editor: fakeEditor(imported({ board: [] })), library })
  assert.deepEqual([result.ok, result.verified, result.parts, result.problems], [false, false, 2, undefined])
  assert.match(result.unverified, /PCB 文件是空的/u)
  const bare = await folder(t, { 'x.kicad_pcb': '(kicad_pcb (version 20240108))' })
  assert.equal((await importKicad({ dir: await folder(t), src: bare }, { editor: fakeEditor(imported({ board: [], schematic: [] })), library })).ok, false)
})

test('整个流程：PCB 丢了安装孔、原理图丢了不上板的器件、原理图没导入，都不算通过', async (t) => {
  const run = async (files, change) => importKicad({ dir: await folder(t), src: await folder(t, files) }, { editor: fakeEditor(imported(change)), library })
  const hole = await run(PROJECT, { board: imported().board.slice(0, 2) })
  assert.match(hole.problems.join(), /H1 应有 1 个、实有 0 个/u)
  const extra = { ...PROJECT, 'x.kicad_sch': SCH.replace('(symbol (lib_id "power:GND")', `${symbol('MK1', 'Mic')} (symbol (lib_id "power:GND")`) }
  assert.match((await run(extra)).problems.join(), /导入后少了这些器件：MK1/u)
  assert.equal((await run(extra, { schematic: [...imported().schematic, { props: props('MK1', 'Mic'), pins: [['1', '1', 'GND']] }] })).ok, true, '在就没事')
  const { 'x.kicad_sch': sch, ...rest } = PROJECT
  const renamed = await run({ ...rest, 'main.kicad_sch': sch }, { schematic: [] })
  assert.deepEqual([renamed.ok, renamed.problems.length], [false, 1])
  const only = await run(rest, { schematic: [] })
  assert.deepEqual([only.ok, only.notes], [true, ['工程只有 PCB，没有原理图']])
})

test('整个流程：不覆盖目录里别人的文件；换了内容重跑，删掉的子图不留在 source/', async (t) => {
  const src = await folder(t, PROJECT)
  const options = { editor: fakeEditor(), library }
  const busy = await folder(t, { 'report.md': '我的' })
  await assert.rejects(importKicad({ dir: busy, src }, options), /已经有 report\.md/u)
  assert.equal(await readFile(join(busy, 'report.md'), 'utf8'), '我的')
  await assert.rejects(importKicad({ dir: await folder(t, { 'import.json': '{"a":1}' }), src }, options), /不是这个命令写的/u)

  const dir = await folder(t)
  await writeFile(join(src, 'x.kicad_sch'), SCH.replace('(lib_symbols', '(sheet (uuid "s") (property "Sheetfile" "sub/a.kicad_sch")) (lib_symbols'))
  await mkdir(join(src, 'sub'))
  await writeFile(join(src, 'sub', 'a.kicad_sch'), '(kicad_sch)')
  await importKicad({ dir, src }, options)
  await writeFile(join(dir, 'source', 'mine.txt'), '我的')
  await writeFile(join(src, 'x.kicad_sch'), SCH)
  await importKicad({ dir, src }, options)
  await assert.rejects(readFile(join(dir, 'source', 'sub', 'a.kicad_sch')), { code: 'ENOENT' })
  assert.equal(await readFile(join(dir, 'source', 'mine.txt'), 'utf8'), '我的', '只删自己写过的')
})
