import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { deflateRawSync } from 'node:zlib'
import { EdaError } from '../src/eda.js'
import { createBomRunner, createDfmRunner, createExportRunner } from '../src/gates/manufacture.js'
import { readContract, runLedger } from '../src/ledger.js'
import { checkBom, checkGerber, checkPlacement, decodeText, parseDrill, parseGerber, parseTable, readGerberPackage, unzip } from '../src/manufacture.js'
import { runWish } from '../src/run.js'

// 最小的 ZIP：deflate 为 true 的文件压缩，其余原样存。
function zip(files) {
  const locals = []
  const central = []
  let offset = 0
  for (const { name, text, deflate } of files) {
    const raw = Buffer.from(text, 'utf8')
    const data = deflate ? deflateRawSync(raw) : raw
    const nameBytes = Buffer.from(name, 'utf8')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(deflate ? 8 : 0, 8)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(deflate ? 8 : 0, 10)
    entry.writeUInt32LE(data.length, 20)
    entry.writeUInt32LE(raw.length, 24)
    entry.writeUInt16LE(nameBytes.length, 28)
    entry.writeUInt32LE(offset, 42)
    locals.push(local, nameBytes, data)
    central.push(entry, nameBytes)
    offset += 30 + nameBytes.length + data.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

// 一块 20 × 10 mm 的板，坐标格式 4.5（毫米）：n(1.5) → 150000。
const n = mm => String(Math.round(mm * 100000))
const head = apertures => `G04 Layer*\n%FSLAX45Y45*%\n%MOMM*%\n${apertures.map(([code, spec]) => `%ADD${code}${spec}*%`).join('\n')}\nG75*\n`
const line = (x1, y1, x2, y2) => `G01X${n(x1)}Y${n(y1)}D02*\nG01X${n(x2)}Y${n(y2)}D01*\n`
const rectangle = (w, h) => line(0, 0, w, 0) + line(w, 0, w, h) + line(w, h, 0, h) + line(0, h, 0, 0)
const layer = (apertures, body) => `${head(apertures)}${body}M02*\n`
const drill = (type, tools, holes) => `;TYPE=${type}\nM48\nMETRIC,LZ,0000.00000\n${tools.map(([t, d]) => `T0${t}C${d}`).join('\n')}\n%\nG05\nG90\n${holes.map(([t, x, y]) => `T0${t}\nX${x}Y${y}`).join('\n')}\nM30\n`

function gerberFiles(change = {}) {
  const files = {
    'Gerber_TopLayer.GTL': layer([[10, 'C,0.2032'], [11, 'R,0.9X0.8']], `G54D10*\n${line(2, 2, 8, 2)}G54D11*\nG01X${n(2)}Y${n(2)}D03*\nG36*\n${line(1, 1, 19, 1)}G37*\n`),
    'Gerber_BottomLayer.GBL': layer([[10, 'C,0.254']], `G54D10*\n${line(2, 5, 8, 5)}`),
    'Gerber_TopSilkscreenLayer.GTO': layer([[10, 'C,0.15001']], `G54D10*\n${line(3, 7, 6, 7)}`),
    'Gerber_TopSolderMaskLayer.GTS': layer([[10, 'RoundRect,0.1016X-0.45X-0.4X-0.45X0.4']], `G54D10*\nG01X${n(2)}Y${n(2)}D03*\n`),
    'Gerber_BottomSolderMaskLayer.GBS': layer([[10, 'C,1.5']], ''),
    'Gerber_BoardOutlineLayer.GKO': layer([[10, 'C,0.0254']], `G54D10*\n${rectangle(20, 10)}`),
    'Drill_PTH_Through.DRL': drill('PLATED', [[1, '0.30480'], [2, '0.80000']], [[1, '5.0', '5.0'], [1, '9.0', '5.0'], [2, '15.0', '5.0']]),
    'Drill_PTH_Through_Via.DRL': drill('PLATED', [[1, '0.30480']], [[1, '5.0', '5.0'], [1, '9.0', '5.0']]),
    'PCB下单必读.txt': '说明',
    ...change,
  }
  return Object.entries(files).filter(([, text]) => text !== undefined).map(([name, text]) => ({ name, text, deflate: name.endsWith('.GTL') }))
}
const BOARD = { width: 20, height: 10, vias: 2 }
const kinds = change => checkGerber(readGerberPackage(unzip(zip(gerberFiles(change)))), BOARD).issues.map(issue => issue.kind)

test('ZIP：不压缩和 deflate 的文件都能解开，不是 ZIP 时报错', () => {
  const files = unzip(zip(gerberFiles()))
  assert.equal(files.length, 9)
  assert.match(files.find(file => file.name.endsWith('.GTL')).data.toString(), /%MOMM\*%/u)
  assert.equal(files.find(file => file.name.endsWith('.txt')).data.toString(), '说明')
  assert.throws(() => unzip(Buffer.from('not a zip file at all, really not')), /不是 ZIP/u)
})

test('Gerber：单位和小数位数从文件头读，英寸换成毫米；没有文件头不猜', () => {
  const mm = parseGerber(layer([[10, 'C,0.2032']], `G54D10*\n${line(1, 2, 3, 2)}`))
  assert.equal(mm.unit, 'mm')
  assert.deepEqual(mm.box, [1, 2, 3, 2])
  assert.equal(mm.apertures[10].size[0], 0.2032)
  // 英寸、2.4 格式：10000 = 1 inch = 25.4 mm；光圈 0.008 inch = 0.2032 mm
  const inch = parseGerber('%FSLAX24Y24*%\n%MOIN*%\n%ADD10C,0.008*%\nD10*\nX0Y0D02*\nX10000Y5000D01*\nM02*\n')
  assert.equal(inch.unit, 'inch')
  assert.deepEqual(inch.box.map(value => Math.round(value * 1000) / 1000), [0, 0, 25.4, 12.7])
  assert.ok(Math.abs(inch.apertures[10].size[0] - 0.2032) < 1e-9)
  assert.throws(() => parseGerber('G01X1Y1D02*'), /没有单位/u)
  // 区域填充的边不算画线；闪一下算焊盘
  const top = parseGerber(gerberFiles().find(file => file.name.endsWith('.GTL')).text)
  assert.equal(top.strokes.length, 1)
  assert.equal(top.flashes.length, 1)
  assert.equal(top.regions, 1)
  assert.deepEqual(parseGerber(gerberFiles().find(file => file.name.endsWith('.GTS')).text).apertures[10].size.map(value => Math.round(value * 10000) / 10000), [1.1032, 1.0032])
})

test('钻孔：读出镀不镀、孔径和位置；槽孔带两头；坐标没有小数点时不读', () => {
  const read = parseDrill(drill('NON_PLATED', [[1, '0.70998']], [[1, '1.08001', '14.98613']]))
  assert.equal(read.plated, false)
  assert.deepEqual(read.holes, [{ x: 1.08001, y: 14.98613, diameter: 0.70998 }])
  const slot = parseDrill(';TYPE=PLATED\nMETRIC\nT01C0.6\n%\nT01\nX1.0Y2.0G85X3.0Y2.0\n')
  assert.deepEqual(slot.holes[0], { x: 1, y: 2, diameter: 0.6, x2: 3, y2: 2 })
  const inch = parseDrill('INCH\nT01C0.012\n%\nT01\nX1.0Y0.5\n')
  assert.ok(Math.abs(inch.holes[0].diameter - 0.3048) < 1e-9)
  assert.equal(inch.holes[0].x, 25.4)
  assert.throws(() => parseDrill('METRIC\nT01C0.3\n%\nT01\nX15000Y20000\n'), /没有小数点/u)
})

test('dfm 核对：整包没问题；缺层、板框、钻孔、线宽各自报出来', () => {
  const good = checkGerber(readGerberPackage(unzip(zip(gerberFiles()))), BOARD)
  assert.deepEqual(good.issues, [])
  assert.deepEqual(good.summary.board, { unit: 'mm', width: 20, height: 10, origin: [0, 0], from: '文件头写的单位是毫米' })
  assert.equal(good.summary.holes, 3, '两个钻孔文件里重复的过孔只算一次')
  assert.deepEqual(good.summary.thinnest, { GTL: 0.203, GBL: 0.254, GTO: 0.15 })

  assert.deepEqual(kinds({ 'Gerber_TopSolderMaskLayer.GTS': undefined }), ['file_missing'])
  // 四层板：两个内层都要在包里，内层的线宽也查；两层板的包里不该有内层
  const inner = { 'Gerber_InnerLayer1.G1': layer([[10, 'C,0.254']], `G54D10*\n${line(2, 3, 8, 3)}`), 'Gerber_InnerLayer2.G2': layer([[10, 'C,0.254']], `G54D10*\n${line(2, 4, 8, 4)}`) }
  const four = change => checkGerber(readGerberPackage(unzip(zip(gerberFiles({ ...inner, ...change })))), { ...BOARD, layers: 4 })
  assert.deepEqual(four().issues, [])
  assert.deepEqual(four().summary.thinnest, { GTL: 0.203, GBL: 0.254, G1: 0.254, G2: 0.254, GTO: 0.15 })
  assert.deepEqual(four({ 'Gerber_InnerLayer2.G2': undefined }).issues.map(issue => issue.kind), ['file_missing'])
  assert.deepEqual(four({ 'Gerber_InnerLayer1.G1': layer([[10, 'C,0.1']], `G54D10*\n${line(2, 3, 8, 3)}`) }).issues.map(issue => issue.kind), ['copper_width'])
  assert.deepEqual(checkGerber(readGerberPackage(unzip(zip(gerberFiles(inner)))), { ...BOARD, layers: 2 }).issues.map(issue => issue.kind), ['layer_extra', 'layer_extra'])
  assert.deepEqual(kinds({ 'Gerber_BoardOutlineLayer.GKO': layer([[10, 'C,0.0254']], `G54D10*\n${line(0, 0, 20, 0)}${line(20, 0, 20, 10)}${line(20, 10, 0, 10)}`) }), ['outline_open'])
  assert.deepEqual(kinds({ 'Gerber_BoardOutlineLayer.GKO': layer([[10, 'C,0.0254']], `G54D10*\n${rectangle(20, 12)}`) }), ['outline_size'])
  // 外接尺寸对得上、形状不是矩形：缺口、圆角（圆弧）都报；板内的定位孔轮廓不算
  const gko = body => ({ 'Gerber_BoardOutlineLayer.GKO': layer([[10, 'C,0.0254']], `G54D10*\n${body}`) })
  const path = points => points.slice(1).map(([x, y], index) => line(...points[index], x, y)).join('')
  assert.deepEqual(kinds(gko(path([[0, 0], [8, 0], [8, 2], [12, 2], [12, 0], [20, 0], [20, 10], [0, 10], [0, 0]]))), ['outline_shape'])
  assert.deepEqual(kinds(gko(`${path([[0, 0], [18, 0]])}G03X${n(20)}Y${n(2)}I0J${n(2)}D01*\n${path([[20, 2], [20, 10], [0, 10], [0, 0]])}`)), ['outline_shape'])
  assert.deepEqual(kinds(gko(`${rectangle(20, 10)}${path([[3, 3], [4, 3], [4.5, 3.5], [4, 4], [3, 4], [3, 3]])}`)), [])
  assert.deepEqual(kinds({ 'Drill_PTH_Through.DRL': drill('PLATED', [[1, '0.20000']], [[1, '5.0', '5.0']]) }), ['drill_small'])
  assert.deepEqual(kinds({ 'Drill_PTH_Through.DRL': drill('PLATED', [[2, '0.80000']], [[2, '19.9', '5.0']]) }), ['drill_off_board'])
  assert.deepEqual(kinds({ 'Drill_PTH_Through_Via.DRL': drill('PLATED', [[1, '0.30480']], [[1, '5.0', '5.0']]) }), ['via_count'])
  assert.deepEqual(kinds({ 'Gerber_BottomLayer.GBL': layer([[10, 'C,0.1016']], `G54D10*\n${line(2, 5, 8, 5)}`) }), ['copper_width'])
  assert.deepEqual(kinds({ 'Gerber_TopSilkscreenLayer.GTO': layer([[10, 'C,0.1']], `G54D10*\n${line(3, 7, 6, 7)}`) }), ['silk_width'])
  // 契约要圆角加开槽：圆弧按圆心展开逐点比；圆的开槽可以是一个非金属化钻孔
  const rounded = `${path([[0, 0], [18, 0]])}G03X${n(20)}Y${n(2)}I0J${n(2)}D01*\n${path([[20, 2], [20, 10], [0, 10], [0, 0]])}`
  const arc = Array.from({ length: 31 }, (_, i) => [18 + 2 * Math.sin((i * Math.PI) / 60), 2 - 2 * Math.cos((i * Math.PI) / 60)])
  const region = { outer: [[0, 0], ...arc, [20, 10], [0, 10]], cutouts: [{ id: '开槽 M2 第 1 个', points: [[12, 7], [14, 7], [14, 8], [12, 8]] }, { id: '开槽 M2 第 2 个', points: [[17, 8], [16, 9], [15, 8], [16, 7]], circle: { x: 16, y: 8, diameter: 2 } }] }
  const shape = change => checkGerber(readGerberPackage(unzip(zip(gerberFiles(change)))), { ...BOARD, region }).issues.map(issue => issue.message)
  const slot = path([[12, 7], [14, 7], [14, 8], [12, 8], [12, 7]])
  const round = { 'Drill_NPTH_Through.DRL': drill('NON_PLATED', [[1, '2.00000']], [[1, '16.0', '8.0']]) }
  assert.deepEqual(shape({ ...gko(rounded + slot), ...round }), [])
  assert.match(shape({ ...gko(rectangle(20, 10) + slot), ...round })[0], /形状不一样/u)
  assert.match(shape({ ...gko(rounded), ...round })[0], /没有开槽 M2 第 1 个/u)
  assert.match(shape(gko(rounded + slot))[0], /没有开槽 M2 第 2 个/u)
  assert.match(shape({ ...gko(rounded + slot), 'Drill_NPTH_Through.DRL': drill('NON_PLATED', [[1, '2.00000'], [2, '0.50000']], [[1, '16.0', '8.0'], [2, '19.7', '0.3']]) })[0], /钻到板框外面/u)
  // 契约定的安装孔：要在非金属化钻孔文件里，位置、孔径都对
  const mount = (change) => checkGerber(readGerberPackage(unzip(zip(gerberFiles(change)))), { ...BOARD, holes: [{ id: '安装孔 M2 第 1 个', x: 16, y: 8, diameter: 2.2 }] }).issues.map(issue => issue.message)
  assert.deepEqual(mount({ 'Drill_NPTH_Through.DRL': drill('NON_PLATED', [[1, '2.20000']], [[1, '16.0', '8.0']]) }), [])
  assert.match(mount({ 'Drill_NPTH_Through.DRL': drill('NON_PLATED', [[1, '3.00000']], [[1, '16.0', '8.0']]) })[0], /孔径是 3 mm/u)
  assert.match(mount({ 'Drill_PTH_Mount.DRL': drill('PLATED', [[1, '2.20000']], [[1, '16.0', '8.0']]) })[0], /非金属化钻孔文件里没有安装孔 M2/u)
  // 镀铜的安装孔要在金属化钻孔文件里
  const copper = change => checkGerber(readGerberPackage(unzip(zip(gerberFiles(change)))), { ...BOARD, holes: [{ id: '安装孔 M2 第 1 个', x: 16, y: 8, diameter: 2.2, plated: true }] }).issues.map(issue => issue.message)
  assert.deepEqual(copper({ 'Drill_PTH_Mount.DRL': drill('PLATED', [[1, '2.20000']], [[1, '16.0', '8.0']]) }), [])
  assert.match(copper({ 'Drill_NPTH_Through.DRL': drill('NON_PLATED', [[1, '2.20000']], [[1, '16.0', '8.0']]) })[0], /^金属化钻孔文件里没有安装孔 M2/u)
  // 读不懂的层报读不懂，不再报缺层
  assert.deepEqual(kinds({ 'Gerber_TopLayer.GTL': 'G01X1Y1D02*' }), ['unreadable'])
})

const COMPONENTS = [{ ref: 'R1', lcsc: 'C1' }, { ref: 'R2', lcsc: 'C1' }, { ref: 'U1', lcsc: 'C7' }]
const PARTS = new Map([['C1', { mpn: 'RES-10K', qty: 2 }], ['C7', { mpn: 'NE555', qty: 1 }]])
const bomText = rows => ['No.\tQuantity\tComment\tDesignator\tFootprint\tValue\tManufacturer Part\tManufacturer\tSupplier Part\tSupplier', ...rows.map((row, index) => [index + 1, ...row].join('\t'))].join('\n')
const BOM_ROWS = [[2, '10k', 'R1,R2', 'R0603', '10k', 'RES-10K', 'X', 'C1', 'LCSC'], [1, 'NE555', 'U1', 'SOIC-8', '', 'ne555', 'TI', 'C7', 'LCSC']]
const bomProblems = rows => checkBom(parseTable(bomText(rows)), COMPONENTS, PARTS).problems

test('表格：制表符或逗号分隔，带引号的字段里可以有分隔符', () => {
  assert.deepEqual(parseTable('"A"\t"B"\r\n"1,5mm"\t"x ""y"""\r\n'), [{ A: '1,5mm', B: 'x "y"' }])
  assert.deepEqual(parseTable('A,B\n"1,5",2\n'), [{ A: '1,5', B: '2' }])
  assert.equal(decodeText(Buffer.from('﻿A\tB', 'utf16le')), 'A\tB')
  assert.equal(decodeText(Buffer.from('﻿A', 'utf8')), 'A')
})

test('bom 核对：位号、C 编号、型号、数量都要和原理图、选型表一致', () => {
  assert.deepEqual(bomProblems(BOM_ROWS), [])
  const swap = (index, column, value) => BOM_ROWS.map((row, i) => (i === index ? row.map((cell, c) => (c === column ? value : cell)) : row))
  assert.match(bomProblems(swap(0, 7, 'C2')).join('；'), /C2 不在选型表里.*R1 在 BOM 里是 C2，原理图里是 C1/u)
  assert.match(bomProblems(swap(1, 5, 'NE555P'))[0], /型号是 NE555P，选型表里 C7 是 NE555/u)
  assert.match(bomProblems(swap(0, 0, 3))[0], /数量写的是 3，位号有 2 个/u)
  assert.match(bomProblems(swap(0, 2, 'R1')).join('；'), /原理图里的 R2 不在 BOM 里.*选型表里是 2 个，BOM 里是 1 个/u)
  assert.match(bomProblems(swap(1, 2, 'U1,U9')).join('；'), /BOM 里的 U9 不在原理图里/u)
  assert.match(bomProblems(swap(1, 7, '')).join('；'), /没有 C 编号/u)
  assert.deepEqual(checkBom(parseTable('A\tB\n1\t2\n'), COMPONENTS, PARTS).problems.length, 4)
  assert.deepEqual(checkBom([], COMPONENTS, PARTS).problems, ['BOM 是空的'])
})

const pnpText = rows => ['Designator\tDevice\tMid X\tMid Y\tLayer\tRotation', ...rows.map(row => row.map(cell => `"${cell}"`).join('\t'))].join('\r\n')
const PNP_ROWS = [['R1', 'RES', '2mm', '2mm', 'T', '90'], ['R2', 'RES', '8mm', '2mm', 'T', '0'], ['U1', 'NE555', '590.55mil', '5mm', 'T', '0']]
const pnpProblems = rows => checkPlacement(parseTable(pnpText(rows)), ['R1', 'R2', 'U1'], [0, 0, 20, 10]).problems

test('贴片坐标核对：每个器件都在、坐标带单位、落在 Gerber 的板框里', () => {
  const good = checkPlacement(parseTable(pnpText(PNP_ROWS)), ['R1', 'R2', 'U1'], [0, 0, 20, 10])
  assert.deepEqual(good.problems, [])
  assert.deepEqual(good.placed[2], { ref: 'U1', x: 15, y: 5, layer: 'T', rotation: 0 })
  assert.match(pnpProblems(PNP_ROWS.slice(0, 2))[0], /U1 不在贴片坐标里/u)
  assert.match(pnpProblems([...PNP_ROWS, ['X9', 'X', '1mm', '1mm', 'T', '0']])[0], /X9 不在原理图里/u)
  assert.match(pnpProblems([['R1', 'RES', '25mm', '2mm', 'T', '0'], ...PNP_ROWS.slice(1)])[0], /在 Gerber 的板框外面/u)
  assert.match(pnpProblems([['R1', 'RES', '2', '2', 'T', '0'], ...PNP_ROWS.slice(1)])[0], /没有带单位/u)
})

// ---------- 闸门 ----------

async function project({ geometry = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-mfg-'))
  await runLedger('init', { project_dir: dir, wish: '定时器', items: [{ id: 'F1', kind: 'function', source: 'user', text: '定时' }] })
  await mkdir(join(dir, 'wish'), { recursive: true })
  await writeFile(join(dir, 'wish', 'schematic.json'), JSON.stringify({ revision: 1, circuit: { components: COMPONENTS } }), 'utf8')
  await writeFile(join(dir, 'wish', 'selection.json'), JSON.stringify({ revision: 1, parts: [{ lcsc: 'C1', mpn: 'RES-10K', qty: 2 }, { lcsc: 'C7', mpn: 'x', qty: 1, library: { mpn: 'NE555' } }] }), 'utf8')
  // 20 × 10 mm = 787.4 × 393.7 mil
  if (geometry) await writeFile(join(dir, 'wish', 'geometry-r1.json'), JSON.stringify({ revision: 1, board: { width: 787.4, height: 393.7 }, checked: { vias: 2 } }), 'utf8')
  return dir
}

function fakeEditor({ gerber = gerberFiles(), bom = BOM_ROWS, pnp = PNP_ROWS, drop = [] } = {}) {
  const calls = []
  const wrap = bytes => ({ name: 'x', size: bytes.length, base64: bytes.toString('base64') })
  const all = { gerber: wrap(zip(gerber)), bom: wrap(Buffer.from(bomText(bom), 'utf8')), pickAndPlace: wrap(Buffer.from(pnpText(pnp), 'utf8')) }
  return {
    calls,
    async manufacture(projectDir, want) {
      calls.push(want)
      return Object.fromEntries(want.map(name => [name, drop.includes(name) ? { error: '接口没有返回文件' } : all[name]]))
    },
  }
}
const offline = { async manufacture() { throw new EdaError('没有打开的窗口') } }

test('dfm：导出 Gerber 读一遍，过了落盘证据；有问题不过；没过 geometry、编辑器连不上时 blocked', async () => {
  const dir = await project()
  const contract = await readContract(dir)
  const editor = fakeEditor()
  const passed = await createDfmRunner({ editor })({ projectDir: dir, contract })
  assert.equal(passed.status, 'pass')
  assert.match(passed.note, /20 × 10 mm.*3 个孔.*铜层最细线 0\.203 mm，丝印最细线 0\.15 mm/u)
  assert.deepEqual(editor.calls, [['gerber']])
  const saved = JSON.parse(await readFile(join(dir, passed.evidence), 'utf8'))
  assert.equal(saved.gerber.file, 'wish/out-r1/gerber.zip')
  assert.equal(saved.gerber.bytes, (await readFile(join(dir, 'wish', 'out-r1', 'gerber.zip'))).length)
  assert.deepEqual(saved.issues, [])

  const thin = await createDfmRunner({ editor: fakeEditor({ gerber: gerberFiles({ 'Gerber_BottomLayer.GBL': layer([[10, 'C,0.1016']], `G54D10*\n${line(2, 5, 8, 5)}`) }) }) })({ projectDir: dir, contract })
  assert.equal(thin.status, 'fail')
  assert.match(thin.note, /底层铜上有 1 段线宽只有 0\.102 mm/u)
  // 用户自己的原理图，封装丝印细、用户同意过：放宽到他同意的线宽，更细的照样不过；没同意过的不放宽
  const user = confirmed => Promise.all([
    writeFile(join(dir, 'wish', 'eda.json'), JSON.stringify({ projectUuid: 'copy', schematic: 'user', source: { uuid: 'src' }, board: { name: 'B' } })),
    writeFile(join(dir, 'wish', 'schematic.json'), JSON.stringify({ source: 'user', project: { uuid: 'copy', name: 'x' }, board: 'B', circuit: { components: [], nets: [], no_connect: [] }, confirmed })),
  ])
  const silk = width => createDfmRunner({ editor: fakeEditor({ gerber: gerberFiles({ 'Gerber_TopSilkscreenLayer.GTO': layer([[10, `C,${width}`]], `G54D10*\n${line(3, 7, 6, 7)}`) }) }) })({ projectDir: dir, contract })
  const [before, record] = await Promise.all(['schematic.json', 'eda.json'].map(name => readFile(join(dir, 'wish', name), 'utf8').catch(() => undefined)))
  assert.equal((await silk('0.1')).status, 'fail')
  await user([{ kind: 'thin_silk', refs: ['D3'], thinnest: 0.1 }])
  const faint = await silk('0.1')
  assert.deepEqual([faint.status, /D3 的封装丝印比 0\.15 mm 的下限细，用户同意过/u.test(faint.note)], ['pass', true])
  assert.equal((await silk('0.08')).status, 'fail')
  await user([])
  assert.equal((await silk('0.1')).status, 'fail')
  for (const [name, text] of [['schematic.json', before], ['eda.json', record]]) await (text === undefined ? rm(join(dir, 'wish', name)) : writeFile(join(dir, 'wish', name), text))
  const broken = await createDfmRunner({ editor: { async manufacture() { return { gerber: { name: 'x', size: 5, base64: Buffer.from('hello').toString('base64') } } } } })({ projectDir: dir, contract })
  assert.match(broken.note, /Gerber 包打不开/u)
  const missing = await createDfmRunner({ editor: fakeEditor({ drop: ['gerber'] }) })({ projectDir: dir, contract })
  assert.equal(missing.status, 'fail')
  assert.match(missing.note, /没有导出 gerber/u)

  assert.match((await createDfmRunner({ editor: offline })({ projectDir: dir, contract })).blocked, /没有打开的窗口/u)
  const early = await project({ geometry: false })
  assert.match((await createDfmRunner({ editor })({ projectDir: early, contract: await readContract(early) })).blocked, /先过 geometry/u)
  await rm(dir, { recursive: true, force: true })
  await rm(early, { recursive: true, force: true })
})

test('bom：导出 BOM 对照原理图和选型表', async () => {
  const dir = await project()
  const contract = await readContract(dir)
  const passed = await createBomRunner({ editor: fakeEditor() })({ projectDir: dir, contract })
  assert.equal(passed.status, 'pass')
  assert.match(passed.note, /2 行、3 个器件/u)
  assert.match(await readFile(join(dir, 'wish', 'bom-r1.csv'), 'utf8'), /RES-10K/u)
  const wrong = BOM_ROWS.map((row, index) => (index === 1 ? row.map((cell, c) => (c === 7 ? 'C8' : cell)) : row))
  const failed = await createBomRunner({ editor: fakeEditor({ bom: wrong }) })({ projectDir: dir, contract })
  assert.equal(failed.status, 'fail')
  assert.match(failed.note, /U1 在 BOM 里是 C8，原理图里是 C7/u)
  assert.equal(JSON.parse(await readFile(join(dir, failed.evidence), 'utf8')).problems.length, 3)
  assert.match((await createBomRunner({ editor: offline })({ projectDir: dir, contract })).blocked, /没有打开的窗口/u)
  await rm(dir, { recursive: true, force: true })
})

test('bom、export：预留不贴的器件不进 BOM，也不算缺；另存一份清单', async () => {
  const dir = await project()
  // R9 预留不贴：图上有、选型表的数量算了它、贴片坐标里仍有它的位置，导出的 BOM 里没有它。
  await writeFile(join(dir, 'wish', 'schematic.json'), JSON.stringify({ revision: 1, circuit: { components: [...COMPONENTS, { ref: 'R9', lcsc: 'C1', dnp: true }] } }), 'utf8')
  await writeFile(join(dir, 'wish', 'selection.json'), JSON.stringify({ revision: 1, parts: [{ lcsc: 'C1', mpn: 'RES-10K', qty: 3, value: '10kΩ' }, { lcsc: 'C7', mpn: 'x', qty: 1, library: { mpn: 'NE555' } }] }), 'utf8')
  const contract = await readContract(dir)
  const editor = fakeEditor({ pnp: [...PNP_ROWS, ['R9', 'RES', '10mm', '5mm', 'T', '0']] })
  const bom = await createBomRunner({ editor })({ projectDir: dir, contract })
  assert.equal(bom.status, 'pass', bom.note)
  assert.match(bom.note, /3 个器件.*R9 是预留的，不进 BOM、不贴/u)
  const out = await createExportRunner({ editor })({ projectDir: dir, contract })
  assert.equal(out.status, 'pass', out.note)
  assert.match(await readFile(join(dir, 'wish', 'out-r1', 'self-supplied.csv'), 'utf8'), /"R9","10kΩ","RES-10K","","预留，不贴"/u)
  await rm(dir, { recursive: true, force: true })
})

test('export：三样文件导出到 out 目录，互相对得上才过，校验和记进证据', async () => {
  const dir = await project()
  const contract = await readContract(dir)
  const passed = await createExportRunner({ editor: fakeEditor() })({ projectDir: dir, contract })
  assert.equal(passed.status, 'pass')
  assert.match(passed.note, /gerber\.zip、bom\.csv、pick-and-place\.csv.*不要替用户下单/u)
  const saved = JSON.parse(await readFile(join(dir, passed.evidence), 'utf8'))
  assert.deepEqual(Object.values(saved.files).map(file => file.file), ['wish/out-r1/gerber.zip', 'wish/out-r1/bom.csv', 'wish/out-r1/pick-and-place.csv'])
  assert.match(saved.files.gerber.sha256, /^[0-9a-f]{64}$/u)
  assert.equal(saved.placement.components.length, 3)
  assert.ok(saved.gerber.contents.includes('Drill_PTH_Through.DRL'))
  for (const file of Object.values(saved.files)) assert.equal((await readFile(join(dir, file.file))).length, file.bytes)

  const moved = await createExportRunner({ editor: fakeEditor({ pnp: [['R1', 'RES', '30mm', '2mm', 'T', '0'], ...PNP_ROWS.slice(1)] }) })({ projectDir: dir, contract })
  assert.equal(moved.status, 'fail')
  assert.match(moved.note, /R1 的中心.*板框外面/u)
  await rm(dir, { recursive: true, force: true })
})

test('run：三个制造闸门连着过，到 done 时没有手工闸门', async () => {
  const dir = await project()
  const pass = gate => async () => ({ status: 'pass', evidence: `${gate} ok` })
  const editor = fakeEditor()
  const runners = {
    ...Object.fromEntries(['budget', 'core', 'selection', 'erc', 'netlist', 'module', 'integration', 'review', 'drc', 'geometry'].map(gate => [gate, pass(gate)])),
    dfm: createDfmRunner({ editor }),
    bom: createBomRunner({ editor }),
    export: createExportRunner({ editor }),
  }
  const result = await runWish({ project_dir: dir, runners })
  assert.equal(result.state, 'done')
  assert.equal(result.manual, undefined)
  assert.deepEqual(result.passed.slice(-3).map(gate => gate.gate), ['dfm', 'bom', 'export'])
  assert.deepEqual(editor.calls, [['gerber'], ['bom'], ['bom', 'pickAndPlace']])
  await rm(dir, { recursive: true, force: true })
})

test('export：Gerber 复用 dfm 查过的那一份，两份证据的校验和一致；那份被改过就重新导出', async () => {
  const dir = await project()
  const contract = await readContract(dir)
  // 编辑器每次导出的包都不一样：第二次的包多一个文件。
  let exports = 0
  const editor = {
    calls: [],
    async manufacture(projectDir, want) {
      this.calls.push(want)
      const inner = fakeEditor({ gerber: gerberFiles(want.includes('gerber') && exports++ > 0 ? { 'PCB下单必读.txt': '说明（第二次导出）' } : {}) })
      return inner.manufacture(projectDir, want)
    },
  }
  const dfm = await createDfmRunner({ editor })({ projectDir: dir, contract })
  const checked = JSON.parse(await readFile(join(dir, dfm.evidence), 'utf8')).gerber
  const passed = await createExportRunner({ editor })({ projectDir: dir, contract })
  assert.equal(passed.status, 'pass')
  assert.match(passed.note, /Gerber 就是 dfm 查过的那一份/u)
  assert.deepEqual(editor.calls, [['gerber'], ['bom', 'pickAndPlace']])
  const saved = JSON.parse(await readFile(join(dir, passed.evidence), 'utf8'))
  assert.equal(saved.files.gerber.sha256, checked.sha256)
  assert.equal(saved.files.gerber.bytes, checked.bytes)
  assert.match(saved.gerber.from, /dfm-r1\.json/u)
  assert.equal(createHash('sha256').update(await readFile(join(dir, 'wish', 'out-r1', 'gerber.zip'))).digest('hex'), checked.sha256)

  // dfm 查过的文件被改过：不拿它当成品，重新导出并整包核对。
  await writeFile(join(dir, 'wish', 'out-r1', 'gerber.zip'), Buffer.from('changed'))
  const again = await createExportRunner({ editor })({ projectDir: dir, contract })
  assert.equal(again.status, 'pass')
  assert.doesNotMatch(again.note, /dfm 查过的那一份/u)
  assert.deepEqual(editor.calls.at(-1), ['gerber', 'bom', 'pickAndPlace'])
  const fresh = JSON.parse(await readFile(join(dir, again.evidence), 'utf8'))
  assert.notEqual(fresh.files.gerber.sha256, checked.sha256)
  assert.equal(fresh.gerber.from, '这一步重新导出的')
  await rm(dir, { recursive: true, force: true })
})
