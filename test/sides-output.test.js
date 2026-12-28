// 双面贴片的出图和制造文件：两张截图、禁止元件区域、连接器背面、底面的制造层、坐标文件的面。
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { deflateSync } from 'node:zlib'
import { SIDES_CODE, toBoard } from '../src/eda-pcb.js'
import { createDrcRunner } from '../src/gates/pcb.js'
import { createDfmRunner, createExportRunner } from '../src/gates/manufacture.js'
import { crc32, zip } from '../src/kicad-source.js'
import { readContract, runLedger } from '../src/ledger.js'
import { checkGerber, checkPlacement, parseGerber } from '../src/manufacture.js'
import { colorBox, countColors, mirrorPng, pngSize } from '../src/png-crop.js'
import { boardSides, checkSides, heightLimits, missingZones } from '../src/sides.js'

const items = (...rows) => ({ items: Object.fromEntries(rows.map(([id, text, value, source = 'user', kind = 'mechanical']) => [id, { id, kind, ...(kind === 'mechanical' ? { role: /板子(?:尺寸|外形)/u.test(text) ? 'board' : /^(?:板内)?(?:缺口|开槽)/u.test(text) ? 'board_detail' : /(?:安装|螺丝)孔/u.test(text) ? 'hole' : /^(?:放|朝|在|中心|底面，|顶面，)/u.test(value ?? '') ? 'place' : /元件放哪面|元件都放/u.test(text) ? 'sides' : /禁放|不放元件|不能放元件/u.test(text) ? 'keepout' : 'other' } : {}), source, text, ...(value ? { value } : {}) }])) })

// ---------- 截图 ----------

/** 一张 RGB 的 PNG，at(x, y) 给每个像素的颜色。 */
function png(width, height, at) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)]
    size.writeUInt32BE(data.length)
    sum.writeUInt32BE(crc32(body) >>> 0)
    return Buffer.concat([size, body, sum])
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width)
  head.writeUInt32BE(height, 4)
  head.set([8, 2, 0, 0, 0], 8)
  const rows = Array.from({ length: height }, (_, y) => Buffer.from([0, ...Array.from({ length: width }, (_, x) => at(x, y)).flat()]))
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))])
}
const RED = [178, 0, 0]
const BLUE = [0, 0, 180]
const BLACK = [0, 0, 0]

test('截图：按图层颜色找板框，画出来暗一半也认得，红的蓝的不算', () => {
  const frame = png(20, 12, (x, y) => ([3, 15].includes(x) && y >= 2 && y <= 9 ? [128, 0, 128] : x < 3 ? RED : x > 15 ? BLUE : BLACK))
  assert.deepEqual(colorBox(frame, '#ff00ff'), [3, 2, 13, 8])
  assert.equal(colorBox(frame, '#00ff00'), undefined)
  assert.equal(colorBox(frame, undefined), undefined)
})

test('截图：左右镜像一个像素不差，镜像两次变回来；数颜色不管深浅', () => {
  const image = png(7, 3, (x, y) => (x < 2 ? RED : x === 6 && y === 0 ? BLUE : BLACK))
  const turned = mirrorPng(image)
  assert.deepEqual(pngSize(turned), { width: 7, height: 3, channels: 3 })
  assert.deepEqual(turned, mirrorPng(png(7, 3, (x, y) => (x < 2 ? RED : x === 6 && y === 0 ? BLUE : BLACK))))
  assert.deepEqual(mirrorPng(turned), mirrorPng(mirrorPng(image)))
  assert.deepEqual(countColors(mirrorPng(turned), ['#ff0000', '#0000ff']), [6, 1])
  assert.notDeepEqual(turned, mirrorPng(turned))
  assert.deepEqual(countColors(image, ['#ff0000', '#0000ff', '#00ff00']), [6, 1, 0])
  assert.equal(countColors(Buffer.from('不是图'), ['#ff0000']), undefined)
})

const AsyncFunction = (async () => {}).constructor

/** 假编辑器，照实测的脾气：第一次改图层显示不刷新，之后要过 delay 毫秒才画好；stuck 时一直不刷新。 */
function canvas({ stuck = false, delay = 1000 } = {}) {
  const layers = [1, 2, 3, 4, 11, 12, 13, 20].map(id => ({ id, layerStatus: id === 20 ? 0 : 1, color: { 1: '#ff0000', 2: '#0000ff' }[id] ?? '#888888' }))
  let clock = 0
  let changes = 0
  let drawn = 'whole'
  let pending
  const eda = {
    pcb_Layer: {
      async getAllLayers() { return layers.map(layer => ({ ...layer })) },
      async selectLayer() {},
      async setLayerVisible(ids, others) {
        for (const layer of layers) if (layer.layerStatus !== 0) layer.layerStatus = ids.includes(layer.id) ? 1 : others ? 2 : layer.layerStatus
        changes += 1
        if (!stuck && changes > 1) pending = { at: clock + delay, name: ids.join() }
      },
    },
    dmt_EditorControl: { async getCurrentRenderedAreaImage() { if (pending && clock >= pending.at) { drawn = pending.name; pending = undefined } return new Blob([drawn]) } },
  }
  const run = new AsyncFunction('eda', 'sleep', 'Date', `${SIDES_CODE}\nreturn captureSides(await captureImage());`)
  return { layers, run: () => run(eda, async (ms) => { clock += ms }, { now: () => clock }) }
}

test('截图：先空切一次，等画面变了并稳定才算；截完恢复原来的图层显示', async () => {
  const fake = canvas()
  const sides = await fake.run()
  assert.equal(atob(sides.top), '1,3,11,12')
  assert.equal(atob(sides.bottom), '2,4,11,12')
  assert.deepEqual(sides.colors, ['#ff0000', '#0000ff'])
  assert.deepEqual(fake.layers.map(layer => layer.layerStatus), [1, 1, 1, 1, 1, 1, 1, 0])
  // 一直不刷新：两张都不要，图层照样恢复
  const dead = canvas({ stuck: true })
  const none = await dead.run()
  assert.deepEqual([none.top, none.bottom], [undefined, undefined])
  assert.deepEqual(dead.layers.map(layer => layer.layerStatus), [1, 1, 1, 1, 1, 1, 1, 0])
})

// ---------- 禁放区、连接器背面 ----------

test('禁放区在编辑器里要有对应的禁止元件区域：层和位置都对得上', () => {
  const { zones } = boardSides(items(['M2', '底面 10x5mm @ (30,10) 不放元件'], ['M3', '禁放区', '直径 4mm @ (10,10)']))
  const [box, round] = zones
  const regions = [{ layer: 2, box: box.box }, { layer: 12, box: round.box.map(value => value + 1) }]
  assert.deepEqual(missingZones(zones, regions), [])
  assert.match(missingZones(zones, [{ layer: 1, box: box.box }, regions[1]])[0].message, /契约的禁放区 M2/u)
  assert.equal(missingZones(zones, []).length, 2)
  // 读回时分得清：规则 2 是禁止元件，7 是禁铺区
  const raw = { components: [], copper: { lines: [], vias: [], pours: [], polylines: [{ id: 'o', layer: 11, width: 10, bbox: { minX: 95, minY: -5, maxX: 1105, maxY: 805 }, source: [100, 0, 'L', 1100, 0, 1100, 800, 100, 800, 100, 0] }], regions: [{ layer: 2, rules: [2], bbox: { minX: 200, minY: 50, maxX: 300, maxY: 90 } }, { layer: 12, rules: [5, 6, 7, 8], bbox: { minX: 400, minY: 50, maxX: 500, maxY: 90 } }] } }
  const board = toBoard(raw)
  assert.deepEqual(board.zones, [{ layer: 2, box: [100, 50, 200, 90] }])
  assert.deepEqual(board.regions, [{ layer: 12, box: [300, 50, 400, 90] }])
})

test('连接器背面：4 只以上通孔脚的整块留空，契约写明可以放的除外', () => {
  const pins = (ref, count) => Array.from({ length: count }, (_, index) => ({ ref, id: `${ref}.${index}`, layer: 12, x: 0, y: 0, w: 10, h: 10 }))
  const issues = ({ jack = 'J1', count = 4, footprint = 'X', behind = [50, 50, 90, 90], layer = 2 } = {}, backs) => checkSides({ comps: [{ ref: jack, layer: 1, footprint, box: [0, 0, 200, 200] }, { ref: 'R1', layer, box: behind }], pads: pins(jack, count) }, { allowed: [1, 2], zones: [], backs }).map(issue => issue.message)
  assert.match(issues()[0], /R1 在连接器 J1 的背面.*“J1 背面可以放元件”/u)
  assert.deepEqual(issues({ count: 3 }), [])
  assert.deepEqual(issues({ layer: 1 }), [])
  assert.deepEqual(issues({ behind: [300, 50, 340, 90] }), [])
  assert.deepEqual(issues({ jack: 'U9' }), [])
  assert.equal(issues({ jack: 'U9', footprint: 'HDR-TH_4P' }).length, 1)
  assert.deepEqual(issues({}, { J1: 'M5' }), [])
  const relax = (value, source = 'user') => ({ items: { M5: { id: 'M5', kind: 'mechanical', role: 'relax', source, text: '放宽', value } } })
  const backs = (value, source) => boardSides(relax(value, source)).backs
  assert.deepEqual(backs('J1 背面可以放元件'), { J1: 'M5' })
  assert.deepEqual(backs('USB1 的另一面允许放元件'), { USB1: 'M5' })
  assert.deepEqual(backs('J1 背面不能放元件'), {})
  assert.deepEqual(backs('J1 背面可以放元件', 'assumed'), {})
  assert.deepEqual(boardSides(relax('J1 背面可以放元件')).allowed, [1], '只放开这个连接器，不等于整块板两面都能放')
})

test('限高：认得出来，交付时列出来；不当成禁放区和板子尺寸', () => {
  assert.deepEqual(heightLimits(items(['M1', '板子尺寸', '50x30mm'], ['M2', '底面元件限高', '2mm'], ['M3', '器件高度不超过 5mm'], ['M4', '元件放哪面', '两面都可以放'])), ['M2 底面元件限高：2mm', 'M3 器件高度不超过 5mm'])
  assert.deepEqual(boardSides(items(['M2', '底面元件限高', '2mm'])).problems, [])
})

// ---------- 制造文件 ----------

const n = value => String(Math.round(value * 1e5))
const gerber = (apertures, body) => ['%FSLAX45Y45*%', '%MOMM*%', ...apertures.map(([code, shape]) => `%ADD${code}${shape}*%`), 'G75*', body, 'M02*', ''].join('\n')
const flash = (...points) => `G54D10*\n${points.map(([x, y]) => `G01X${n(x)}Y${n(y)}D03*\n`).join('')}`
const line = (...points) => `G54D10*\nG01X${n(points[0][0])}Y${n(points[0][1])}D02*\n${points.slice(1).map(([x, y]) => `G01X${n(x)}Y${n(y)}D01*\n`).join('')}`
const mask = (...points) => gerber([[10, 'R,1X1']], points.length > 0 ? flash(...points) : '')
const silk = gerber([[10, 'C,0.2']], line([3, 7], [6, 7]))
const LAYERS = {
  GTL: gerber([[10, 'C,0.25']], line([2, 2], [8, 2])),
  GBL: gerber([[10, 'C,0.25']], line([2, 5], [8, 5])),
  GKO: gerber([[10, 'C,0.02']], line([1, 1], [21, 1], [21, 11], [1, 11], [1, 1])), // 板框左下角在 (1, 1)
  GTO: silk, GBO: silk,
  GTP: mask([3, 3]), GTS: mask([3, 3]),
  GBP: mask([11, 6], [13, 6]), GBS: mask([11, 6], [13, 6]),
}
const pads = [{ id: 'R1.1', side: 'T', x: 2, y: 2 }, { id: 'C1.1', side: 'B', x: 10, y: 5 }, { id: 'C1.2', side: 'B', x: 12, y: 5 }]
const check = (change = {}, expect = {}) => {
  const layers = Object.fromEntries(Object.entries({ ...LAYERS, ...change }).filter(([, text]) => text).map(([kind, text]) => [kind, { name: `x.${kind}`, ...parseGerber(text) }]))
  return checkGerber({ layers, drills: [], problems: [] }, { width: 20, height: 10, pads, labels: ['T', 'B'], ...expect }).issues.map(issue => issue.message)
}

test('dfm：有贴片焊盘的一面，锡膏和阻焊都要在，每个焊盘都要开窗；有位号的一面要有丝印', () => {
  assert.deepEqual(check(), [])
  assert.deepEqual(check({ GBP: undefined }), ['底面有贴片焊盘，Gerber 包里却没有底层锡膏（.GBP）'])
  assert.deepEqual(check({ GTP: undefined }), ['顶面有贴片焊盘，Gerber 包里却没有顶层锡膏（.GTP）'])
  assert.deepEqual(check({ GBO: undefined }), ['底面有位号，Gerber 包里却没有底层丝印（.GBO）'])
  // 本来就必须有的层缺了只报一次
  assert.equal(check({ GBS: undefined }).filter(message => /GBS/u.test(message)).length, 1)
  assert.deepEqual(check({ GBP: mask([11, 6]) }), ['底层锡膏上有 1 个焊盘没开窗：C1.2'])
  // 开窗画成填充区域也认
  assert.deepEqual(check({ GBS: gerber([[10, 'C,0.1']], `G36*\n${line([10, 5], [14, 5], [14, 7], [10, 7], [10, 5])}G37*\n`) }), [])
  // 只有顶面有器件的板，不要求底面锡膏
  assert.deepEqual(check({ GBP: undefined, GBO: undefined }, { pads: pads.slice(0, 1), labels: ['T'] }), [])
  assert.deepEqual(check({ GBP: undefined, GBO: undefined }, { pads: undefined, labels: undefined }), [])
})

test('贴片坐标：每个器件的面、位置、角度和板上一致', () => {
  const planned = new Map([['R1', { side: 'T', x: 2, y: 2, rotation: 90 }], ['C1', { side: 'B', x: 11, y: 5, rotation: 270 }]])
  const problems = (rows) => checkPlacement(rows.map(([Designator, x, y, Layer, Rotation]) => ({ Designator, 'Mid X': `${x}mm`, 'Mid Y': `${y}mm`, Layer, Rotation })), ['R1', 'C1'], [1, 1, 21, 11], planned).problems
  const R1 = ['R1', 3, 3, 'T', '90']
  assert.deepEqual(problems([R1, ['C1', 12, 6, 'B', '270']]), [])
  assert.deepEqual(problems([R1, ['C1', 12, 6, 'B', '-90']]), [])
  assert.deepEqual(problems([R1, ['C1', 12, 6, 'T', '270']]), ['C1 在贴片坐标里是顶面，板上放在底面'])
  assert.match(problems([R1, ['C1', 10, 6, 'B', '270']])[0], /C1 在贴片坐标里的位置是 \(9, 5\) mm，板上是 \(11, 5\) mm/u)
  assert.match(problems([R1, ['C1', 12, 6, 'B', '90']])[0], /转了 90°，板上是 270°/u)
})

test('贴片坐标：焊盘不以原点对称的封装，原点对原点、焊盘中点对中点', () => {
  const planned = new Map([['LED1', { side: 'T', x: 10, y: 5, rotation: 0, mid: [9.95, 5] }]])
  const problems = row => checkPlacement([{ Designator: 'LED1', Layer: 'T', Rotation: '0', ...row }], ['LED1'], [0, 0, 20, 10], planned).problems
  assert.deepEqual(problems({ 'Mid X': '9.94mm', 'Mid Y': '5mm', 'Ref X': '10mm', 'Ref Y': '5mm' }), [])
  assert.match(problems({ 'Mid X': '9.94mm', 'Mid Y': '5mm', 'Ref X': '11mm', 'Ref Y': '5mm' })[0], /原点是 \(11, 5\) mm，板上是 \(10, 5\)/u)
  assert.match(problems({ 'Mid X': '10.5mm', 'Mid Y': '5mm', 'Ref X': '10mm', 'Ref Y': '5mm' })[0], /位置是 \(10\.5, 5\) mm，板上是 \(9\.95, 5\)/u)
})

// ---------- 走一遍闸门 ----------

const chip = (ref, nets) => ({ ref, lcsc: 'C1', footprint: 'R0603', bbox: [-58, -29, 58, 29], pads: [-30, 30].map((x, index) => ({ number: String(index + 1), net: nets[index], layer: 1, x, y: 0, rot: 0, shape: 'RECT', w: 32, h: 34, hole: false })), slots: [] })
const PARTS = { R1: chip('R1', ['A', 'B']), R2: chip('R2', ['A', 'B']) }
const PLAN = { board: { width: 787.4, height: 393.7 }, components: [{ ref: 'R1', x: 200, y: 200 }, { ref: 'R2', x: 200, y: 200, side: 'bottom', because: '试' }], tracks: [{ net: 'A', layer: 1, width: 10, points: ['R1.1', [170, 270]] }, { net: 'A', layer: 2, width: 10, points: ['R2.1', [170, 270]] }, { net: 'B', layer: 1, width: 10, points: ['R1.2', [230, 270]] }, { net: 'B', layer: 2, width: 10, points: ['R2.2', [230, 270]] }], vias: [{ net: 'A', x: 170, y: 270 }, { net: 'B', x: 230, y: 270 }] }
const components = ['R1', 'R2'].map(ref => ({ ref, lcsc: 'C1' }))

async function project() {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-sides-out-'))
  await runLedger('init', { project_dir: dir, wish: '双面板', items: [
    { id: 'M1', kind: 'mechanical', role: 'board', source: 'user', text: '板子尺寸', value: '20x10mm' },
    { id: 'M2', kind: 'mechanical', role: 'sides', source: 'user', text: '元件放哪面', value: '两面都可以放' },
    { id: 'M3', kind: 'mechanical', role: 'keepout', source: 'user', text: '底面 3x2mm @ (15,5) 不放元件' },
    { id: 'M4', kind: 'mechanical', role: 'other', source: 'user', text: '底面元件限高', value: '2mm' },
    { id: 'MF1', kind: 'manufacturing', role: 'layers', source: 'user', text: '层数', value: '2' },
  ] })
  await mkdir(join(dir, 'wish'), { recursive: true })
  const put = (name, value) => writeFile(join(dir, 'wish', name), JSON.stringify(value), 'utf8')
  await put('schematic.json', { revision: 1, circuit: { components, nets: [{ name: 'A', kind: 'signal', pins: ['R1.1', 'R2.1'] }, { name: 'B', kind: 'signal', pins: ['R1.2', 'R2.2'] }] } })
  await put('selection.json', { revision: 1, parts: [{ lcsc: 'C1', mpn: 'RES', qty: 2 }] })
  return { dir, put }
}

test('drc：禁放区交给编辑器画；两张截图分开存，底面的镜像过；截错面的不存', async () => {
  const { dir } = await project()
  const plans = []
  let sides
  const whole = png(4, 2, () => RED)
  const editor = { async outline() {}, async footprints() { return structuredClone(PARTS) }, async draw(_dir, plan) { plans.push(plan); return { created: { lines: 4, vias: 2, pours: 0, keepouts: 0 }, batches: [], saved: true, drc: { state: 'passed', totalCount: 0, failedItems: 0, groups: [], violations: [] }, ratlines: { total: 0, items: [] }, png: whole.toString('base64'), sides } } }
  const run = async data => createDrcRunner({ editor })({ projectDir: dir, contract: await readContract(dir), data })
  await run({ profile: { features: [] } })
  const bottom = png(4, 2, x => (x < 3 ? BLUE : BLACK))
  sides = { colors: ['#ff0000', '#0000ff'], top: whole.toString('base64'), bottom: bottom.toString('base64') }
  const passed = await run(PLAN)
  assert.equal(passed.status, 'pass', JSON.stringify(passed.needs?.rejected ?? passed.note))
  assert.deepEqual(plans[0].zones.map(zone => [zone.layer, zone.box.map(Math.round)]), [[2, [531, 157, 650, 236]]])
  assert.match(passed.note, /只看顶面的是 wish\/pcb-r1-top\.png，只看底面的是 wish\/pcb-r1-bottom\.png（已左右镜像/u)
  assert.deepEqual(await readFile(join(dir, 'wish', 'pcb-r1-top.png')), whole)
  assert.deepEqual(await readFile(join(dir, 'wish', 'pcb-r1-bottom.png')), mirrorPng(bottom))
  // 底面那张截到的还是顶面
  await rm(join(dir, 'wish', 'pcb-r1-bottom.png'))
  sides = { ...sides, bottom: whole.toString('base64') }
  assert.match((await run(PLAN)).note, /底面的单独截图这次没截到/u)
  await assert.rejects(readFile(join(dir, 'wish', 'pcb-r1-bottom.png')))
  sides = undefined
  assert.match((await run(PLAN)).note, /顶面、底面的单独截图这次没截到/u)
  await rm(dir, { recursive: true, force: true })
})

test('dfm、export：按画板时的摆放核对每一面；交付说明写两面各几个、限高、标准型和角度', async () => {
  const { dir, put } = await project()
  await put('pcb.json', { revision: 1, plan: PLAN })
  await put('pcb-parts.json', { parts: PARTS })
  await put('geometry-r1.json', { revision: 1, board: { width: 787.4, height: 393.7 }, checked: { vias: 2 } })
  const at = [170, 230].map(x => [x * 0.0254 + 1, 200 * 0.0254 + 1])
  const files = { ...LAYERS, GTP: mask(...at), GTS: mask(...at), GBP: mask(...at), GBS: mask(...at) }
  const table = rows => Buffer.from(rows.map(row => row.join('\t')).join('\r\n'), 'utf8')
  const wrap = bytes => ({ name: 'x', size: bytes.length, base64: bytes.toString('base64') })
  const spot = `${200 * 0.0254 + 1}mm`
  const make = ({ layers = files, side = 'B' } = {}) => ({ async manufacture(_dir, want) {
    const all = {
      gerber: () => zip([...Object.entries(layers).filter(([, text]) => text).map(([kind, text]) => [`Gerber.${kind}`, Buffer.from(text, 'utf8')]), ['Drill_PTH_Through_Via.DRL', Buffer.from(`;TYPE=PLATED\nMETRIC\nT01C0.3048\n%\nT01\nX${170 * 0.0254 + 1}Y7.858\nX${230 * 0.0254 + 1}Y7.858\n`, 'utf8')]]),
      bom: () => table([['Designator', 'Supplier Part', 'Manufacturer Part', 'Quantity'], ['R1,R2', 'C1', 'RES', '2']]),
      pickAndPlace: () => table([['Designator', 'Mid X', 'Mid Y', 'Layer', 'Rotation'], ['R1', spot, spot, 'T', '0'], ['R2', spot, spot, side, '0']]),
    }
    return Object.fromEntries(want.map(name => [name, wrap(all[name]())]))
  } })
  const contract = await readContract(dir)
  const missing = await createDfmRunner({ editor: make({ layers: { ...files, GBP: undefined } }) })({ projectDir: dir, contract })
  assert.equal(missing.status, 'fail')
  assert.match(missing.note, /底面有贴片焊盘，Gerber 包里却没有底层锡膏/u)
  const wrong = await createExportRunner({ editor: make({ side: 'T' }) })({ projectDir: dir, contract })
  assert.equal(wrong.status, 'fail')
  assert.match(wrong.note, /R2 在贴片坐标里是顶面，板上放在底面/u)
  const good = await createExportRunner({ editor: make() })({ projectDir: dir, contract })
  assert.equal(good.status, 'pass', good.note)
  assert.match(good.note, /画板时每个器件的面、位置和角度一致/u)
  assert.match(good.note, /顶面 1 个器件、底面 1 个。要贴片的话，嘉立创要选标准型 PCBA（两面都要贴）.*不到最小的 70 × 70 mm，要拼板或加工艺边.*贴片预览/u)
  assert.match(good.note, /契约限制了元件高度（M4 底面元件限高：2mm）.*没有核对/u)
  assert.ok(!good.note.includes('位号图'))
  await assert.rejects(readFile(join(dir, 'wish', 'out-r1', 'label-map-top.svg')))

  // 有位号不印的，两面各一张位号图跟着制造文件一起交，校验和记进证据。
  await put('pcb.json', { revision: 1, plan: { ...PLAN, components: PLAN.components.map(item => (item.ref === 'R1' ? { ...item, label: { hidden: true, auto: true } } : item)) } })
  const mapped = await createExportRunner({ editor: make() })({ projectDir: dir, contract })
  assert.equal(mapped.status, 'pass', mapped.note)
  assert.match(mapped.note, /label-map-top\.svg、label-map-bottom\.svg。板上有 1 个器件没有印位号/u)
  assert.match(await readFile(join(dir, 'wish', 'out-r1', 'label-map-top.svg'), 'utf8'), /黄底的 1 个/u)
  assert.match(await readFile(join(dir, 'wish', 'out-r1', 'label-map-bottom.svg'), 'utf8'), />R2</u)
  assert.equal(JSON.parse(await readFile(join(dir, mapped.evidence), 'utf8')).files.label_map_top.sha256.length, 64)
  await rm(dir, { recursive: true, force: true })
})
