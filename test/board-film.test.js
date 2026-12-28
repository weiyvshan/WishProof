// 补拍素材：机位、空板拍完还原、单层图认层、返回大小的上限。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { deflateSync } from 'node:zlib'
import { LAYERS_CODE, MODELS_CODE, VIEW_CODE, cameraAt, filmBoard } from '../src/board-film.js'
import { guarded } from '../src/eda-schematic.js'
import { FILM_CODE, recordTake } from '../src/film.js'
import { runWish } from '../src/run.js'
import { modelsBackup } from '../src/film-backup.js'
import { crc32, zip } from '../src/kicad-source.js'
import { copperView } from '../src/board-view.js'
import { readGerberPackage, unzip } from '../src/manufacture.js'
import { extent } from '../src/png-crop.js'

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

const PALETTE = { 1: '#ff0000', 2: '#0000ff', 15: '#00ff00', 16: '#ffff00' }
const rgb = color => [1, 3, 5].map(at => Number.parseInt(color.slice(at, at + 2), 16))

/** 20x10mm 的板：每层一根线，内层 1 是一块填充；一个 1mm 的孔。 */
const gerber = (...body) => ['%FSLAX45Y45*%', '%MOMM*%', '%ADD10C,0.5*%', 'G01*', ...body, 'M02*'].join('\n')
const at = (x, y, d) => `X${x * 100000}Y${y * 100000}D0${d}*`
const ZIP = zip([
  ['Gerber_BoardOutlineLayer.GKO', gerber('D10*', at(0, 0, 2), at(20, 0, 1), at(20, 10, 1), at(0, 10, 1), at(0, 0, 1))],
  ['Gerber_TopLayer.GTL', gerber('D10*', at(1, 1, 2), at(9, 1, 1))],
  ['Gerber_InnerLayer1.G1', gerber('G36*', at(1, 1, 2), at(19, 1, 1), at(19, 9, 1), at(1, 1, 1), 'G37*')],
  ['Gerber_InnerLayer2.G2', gerber('D10*', at(2, 2, 2), at(9, 2, 1))],
  ['Gerber_BottomLayer.GBL', gerber('D10*', at(3, 3, 2), at(9, 3, 1))],
  ['Drill_PTH_Through.DRL', ['M48', 'METRIC,LZ,000.000', 'T01C1.000', '%', 'G05', 'G90', 'T01', 'X5.0Y5.0', 'M30'].join('\n')],
].map(([name, text]) => [name, Buffer.from(text)]))

/** 一块画好的四层板。 */
async function project(t, { status = 'pass', layers = '4', dfm = true, carried = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-studio-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'wish'))
  await writeFile(join(dir, 'wish', 'contract.json'), JSON.stringify({ schema: 1, wish: 'x', revision: 2, items: { MF1: { id: 'MF1', kind: 'manufacturing', role: 'layers', text: '层数', value: layers, source: 'user' } }, gates: { drc: { status, revision: 2, ...(carried ? { carriedFrom: 1 } : {}) }, ...(dfm ? { dfm: { status: 'pass', revision: 2, ...(carried ? { carriedFrom: 1 } : {}) } } : {}) }, history: [] }))
  await writeFile(join(dir, 'wish', 'pcb.json'), JSON.stringify({ revision: carried ? 1 : 2, plan: { board: { width: 2000, height: 1000 }, pours: [{ net: 'GND', layer: 1 }, { net: '3V3', layer: 16 }] } }))
  await writeFile(join(dir, 'wish', 'eda.json'), JSON.stringify({ projectUuid: 'u' }))
  if (dfm) {
    await mkdir(join(dir, 'wish', 'out-r2'))
    await writeFile(join(dir, 'wish', 'out-r2', 'gerber.zip'), ZIP)
    await writeFile(join(dir, 'wish', `dfm-r${carried ? 1 : 2}.json`), JSON.stringify({ revision: carried ? 1 : 2, issues: [], gerber: { file: 'wish/out-r2/gerber.zip', sha256: createHash('sha256').update(ZIP).digest('hex') } }))
  }
  return dir
}

/** 假编辑器：板子在画面里的大小跟 scale 成正比，size 是比例；一次带回 perCall 张。模型的还原另用 liveEditor 测。 */
function fakeEditor({ perCall = 5, wrongLayer, failBare = false, same = false, grow, size = 3 } = {}) {
  const state = { calls: [], scales: [] }
  return {
    state,
    async shoot(dir, code, args) {
      if (code === MODELS_CODE) return { models: { a1: ['U1', 'm1'], a2: ['R1', 'm2'] } }
      if (code === LAYERS_CODE) return { palette: PALETTE, ...Object.fromEntries(args.layers.map(({ key, id }) => [key, png(8, 8, () => rgb(PALETTE[key === wrongLayer ? 1 : id])).toString('base64')])) }
      state.calls.push({ count: args.cameras.length, bare: args.bare, first: args.first, last: args.last })
      if (args.bare && failBare) throw new Error('预览崩了')
      const shots = args.cameras.slice(0, perCall).map(({ scale, position, target }) => {
        state.scales.push(scale)
        const deg = Math.round(Math.atan2(position.x - target.x, target.y - position.y) * 180 / Math.PI)
        const half = Math.min(100, 100 * scale * size * (grow?.(deg) ?? 1))
        return png(200, 40, (x, y) => (Math.abs(x + 0.5 - 100) < half && Math.abs(y + 0.5 - 20) < 9 ? [args.bare && !same ? 9 : 200, 1, 1] : [0, 0, 0])).toString('base64')
      })
      return { shots }
    },
    async close() { state.closed = true; return true },
  }
}

const manifestOf = async dir => JSON.parse(await readFile(join(dir, 'wish', 'film', 'r2', 'manifest.json'), 'utf8'))

test('机位：始终离板子中心一样远，上方向和视线垂直；转 90 度到板子右边，90 度俯视在正上方', () => {
  const stage = { center: { x: 100, y: 50, z: 3 }, distance: 1000, scale: 0.2 }
  for (const deg of [0, 35, 90, 200]) for (const el of [0, 45, 90]) {
    const { position, target, up } = cameraAt({ deg, el }, stage)
    const view = ['x', 'y', 'z'].map(axis => position[axis] - target[axis])
    assert.ok(Math.abs(Math.hypot(...view) - 1000) < 1e-6)
    assert.ok(Math.abs(Math.hypot(up.x, up.y, up.z) - 1) < 1e-9)
    assert.ok(Math.abs(view[0] * up.x + view[1] * up.y + view[2] * up.z) < 1e-6)
  }
  const near = (value, want) => assert.ok(Math.abs(value - want) < 1e-6, `${value} ${want}`)
  near(cameraAt({ deg: 90, el: 0 }, stage).position.x, 1100)
  near(cameraAt({ deg: 0, el: 0 }, stage).position.y, -950)
  near(cameraAt({ deg: 0, el: 90 }, stage).position.z, 1003)
})

test('画面里的板子有多大：按离中心最远的算；背景不是纯黑、不是图的认不出', () => {
  assert.equal(extent(png(20, 20, () => [0, 0, 0])), 0)
  assert.equal(extent(png(20, 20, (x, y) => (x === 0 && y === 10 ? [1, 0, 0] : [0, 0, 0]))), 0.95)
  assert.equal(extent(png(20, 20, (x, y) => (x === 10 && y === 14 ? [0, 0, 9] : [0, 0, 0]))), 0.45)
  assert.equal(extent(png(20, 20, () => [255, 255, 255])), undefined)
  assert.equal(extent(Buffer.from('不是图')), undefined)
})

test('补拍：转一圈、同角度的空板和装好的板、四层各一张；模型还原；清单里的图都在', async (t) => {
  const dir = await project(t)
  const editor = fakeEditor()
  const result = await filmBoard({ dir, step: 30 }, { editor })
  assert.deepEqual([result.state, result.spin, result.pair, result.layers], ['filmed', 12, 3, 4])
  const { studio } = await manifestOf(dir)
  assert.deepEqual(studio.spin.shots.map(({ deg }) => deg), [0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330])
  assert.equal(studio.camera.scale, editor.state.scales.at(-1))
  assert.deepEqual(studio.layers.shots.map(({ layer, pours }) => [layer, pours]), [['顶层', ['GND']], ['内层 1', undefined], ['内层 2', ['3V3']], ['底层', undefined]])
  const root = join(dir, 'wish', 'film', 'r2')
  for (const file of [...studio.spin.shots.map(s => s.file), ...studio.layers.shots.flatMap(s => [s.file, s.vector]), ...studio.pair.shots.flatMap(s => [s.bare, s.assembled])]) assert.ok(existsSync(join(root, file)), file)
  for (const { bare, assembled } of studio.pair.shots) assert.notDeepEqual(await readFile(join(root, bare)), await readFile(join(root, assembled)))
  assert.deepEqual((await readdir(root)).sort(), ['manifest.json', 'studio-1'])
  // 分批拍的只有头一批等模型加载，空板一批就拍完；定稿的机位 scale 都一样
  const bare = editor.state.calls.filter(call => call.bare)
  assert.equal(bare.length, 1)
  const last = new Set(editor.state.scales.slice(-18))
  assert.equal(last.size, 1)
  assert.ok([...last][0] * 3 > 0.86 && [...last][0] * 3 < 0.97)

  // 又重画过：标明补拍的已经过时
  await recordTake(dir, { revision: 2, subject: 'pcb', gate: 'drc' })
  assert.match((await manifestOf(dir)).studio.outdated, /要重拍/u)
  await filmBoard({ dir, step: 90 }, { editor: fakeEditor() })
  const again = (await manifestOf(dir)).studio
  assert.equal(again.outdated, undefined)
  assert.equal((await readdir(join(root, 'studio-2', 'spin'))).length, 4)
  assert.deepEqual((await readdir(root)).filter(name => name.startsWith('studio')), ['studio-2'], '旧的清掉')
})

test('补拍：一开始太大、太小都能调到合适；怎么调都不对时说明', async (t) => {
  for (const size of [0.2, 60]) {
    const editor = fakeEditor({ size })
    await filmBoard({ dir: await project(t), step: 90 }, { editor })
    const fill = editor.state.scales.at(-1) * size
    assert.ok(fill > 0.85 && fill < 0.98, String(fill))
  }
  await assert.rejects(filmBoard({ dir: await project(t), step: 90 }, { editor: fakeEditor({ size: 1e9 }) }), /调不出合适的大小/u)
})

test('补拍：指定大小时照用，不再自己找；写得不对的退回', async (t) => {
  const dir = await project(t)
  const editor = fakeEditor()
  await filmBoard({ dir, step: 90, scale: 0.21 }, { editor })
  assert.deepEqual([...new Set(editor.state.scales)], [0.21])
  assert.equal((await manifestOf(dir)).studio.camera.scale, 0.21)
  for (const scale of [0, -1, Number.NaN]) await assert.rejects(filmBoard({ dir, scale }, { editor }), { code: 'BAD_ARGS' })
})

test('补拍：两层板只拍两层；截错层的不收并写明；还没画好的、角度除不尽的不拍', async (t) => {
  const two = await filmBoard({ dir: await project(t, { layers: '2' }), step: 90 }, { editor: fakeEditor() })
  assert.equal(two.layers, 2)
  const wrong = await filmBoard({ dir: await project(t), step: 90 }, { editor: fakeEditor({ wrongLayer: 'inner2' }) })
  assert.deepEqual([wrong.state, wrong.layers, wrong.missed], ['partial', 4, ['内层 2的截图']])
  const early = await filmBoard({ dir: await project(t, { dfm: false }), step: 90 }, { editor: fakeEditor() })
  assert.deepEqual([early.state, early.layers, early.missed.length], ['partial', 4, 4])
  assert.match(early.missed[0], /^顶层的矢量图（dfm 还没有通过/u)
  await assert.rejects(filmBoard({ dir: await project(t, { status: 'fail' }) }, { editor: fakeEditor() }), { code: 'NOT_READY' })
  for (const step of [0, 7, 1.5, 180]) await assert.rejects(filmBoard({ dir: 'C:/x', step }, { editor: fakeEditor() }), { code: 'BAD_ARGS' })
})

test('补拍：横的窗口里长方形板转到斜角才最高，也不出画；转圈途中碰到边缘的写进 missed', async (t) => {
  // 只在 65 度附近特别大：先试的两个角度看不出来
  const tilted = fakeEditor({ grow: deg => (Math.abs(Math.abs(deg) - 63) < 3 ? 1.3 : 1) })
  await filmBoard({ dir: await project(t), step: 5 }, { editor: tilted })
  assert.ok(tilted.state.scales.at(-1) * 3 * 1.3 < 0.98)
  const odd = await filmBoard({ dir: await project(t), step: 90 }, { editor: fakeEditor({ grow: deg => (deg === 90 ? 2 : 1) }) })
  assert.match(odd.missed.join(), /1 张 3D 图里板子碰到了画面边缘/u)
})

test('补拍：改版后沿用上一版的 drc、dfm 也能拍；关掉采集时重画照样标过时', async (t) => {
  const dir = await project(t, { carried: true })
  assert.equal((await filmBoard({ dir, step: 90 }, { editor: fakeEditor() })).state, 'filmed')
  process.env.WISHPROOF_CAPTURE = '0'
  t.after(() => { delete process.env.WISHPROOF_CAPTURE })
  await recordTake(dir, { revision: 2, subject: 'pcb', gate: 'drc' })
  assert.match((await manifestOf(dir)).studio.outdated, /要重拍/u)
})

test('补拍：编辑器里换过工程、换副本换到一半的不拍，上一次的素材还在', async (t) => {
  const dir = await project(t)
  await filmBoard({ dir, step: 90 }, { editor: fakeEditor() })
  const pcb = JSON.parse(await readFile(join(dir, 'wish', 'pcb.json'), 'utf8'))
  await writeFile(join(dir, 'wish', 'pcb.json'), JSON.stringify({ ...pcb, project: { uuid: '旧副本' } }))
  await assert.rejects(filmBoard({ dir, step: 90 }, { editor: fakeEditor() }), /换过工程/u)
  await writeFile(join(dir, 'wish', 'pcb.json'), JSON.stringify(pcb))
  await writeFile(join(dir, 'wish', 'eda.json'), JSON.stringify({ projectUuid: 'u', schematic: 'user', board: { name: 'B' } }))
  await mkdir(join(dir, 'wish', 'sync', 'wish'), { recursive: true })
  await writeFile(join(dir, 'wish', 'sync', 'wish', 'swap.json'), '{}')
  await assert.rejects(filmBoard({ dir, step: 90 }, { editor: fakeEditor() }), /换副本换到一半断了/u)
  assert.ok(existsSync(join(dir, 'wish', 'film', 'r2', 'studio-1', 'spin', '000.png')))
})

test('补拍失败：上一次拍好的一张不少；空板和装好的一模一样时报错', async (t) => {
  const dir = await project(t)
  await filmBoard({ dir, step: 90 }, { editor: fakeEditor() })
  const root = join(dir, 'wish', 'film', 'r2')
  for (const [editor, why] of [[fakeEditor({ failBare: true }), /预览崩了/u], [fakeEditor({ same: true }), /一模一样/u]]) {
    await assert.rejects(filmBoard({ dir, step: 90 }, { editor }), why)
    assert.equal(editor.state.closed, true, '先关窗口再还原')
    assert.deepEqual((await readdir(root)).sort(), ['manifest.json', 'studio-1'])
    assert.equal((await readdir(join(root, 'studio-1', 'spin'))).length, 4)
    assert.equal(existsSync(modelsBackup(dir)), false)
  }
})

const AsyncFunction = (async () => {}).constructor

/**
 * 跑真实脚本的假编辑器：memory 是窗口里的板子，disk 是存盘的工程；清空以后编辑器会自己保存一次。
 * fail 是 {接口: 做什么}，在第几次调用时出错由它自己数。关窗口后内存照盘上的重来，还在跑的调用作废。
 */
function liveEditor({ fail = {}, disk = { a1: 'm1', a2: 'm2', a3: '' } } = {}) {
  const live = { disk: { ...disk }, memory: { ...disk }, group: undefined, preview: undefined, window: 0, log: [] }
  const refs = { a1: 'U1', a2: '', a3: '' }
  const eda = (window) => {
    const on = async (name, work) => {
      if (live.window !== window) return new Promise(() => {})
      const result = fail[name]?.(live)
      if (result instanceof Error) throw result
      return result === undefined ? work() : result
    }
    return {
      dmt_Project: { async getCurrentProjectInfo() { return { uuid: 'u', data: [{ itemType: 'Board', name: 'B', schematic: { uuid: 's' }, pcb: { uuid: 'p' } }] } } },
      dmt_EditorControl: {
        openDocument: () => on('openDocument', () => 'tab'), async waitForDocumentReady() { return true },
        openPcb3DPreview: () => on('openPcb3DPreview', () => { live.preview ??= { ...live.memory }; return '3d' }),
        closeDocument: () => on('closeDocument', () => { live.preview = undefined; return true }),
        getCurrentRenderedAreaImage: () => on('image', () => new Blob([live.preview.a1 === '' ? Buffer.from('空板') : png(200, 40, (x, y) => (Math.abs(x + 0.5 - 100) < 90 && y === 20 ? [9, 9, 9] : [0, 0, 0]))])),
      },
      pcb_3DPreview: { async getEngineInfo() { return { engine: 'webgpu' } }, async setCamera() {} },
      pcb_PrimitiveComponent: {
        async getAllPrimitiveId() { return [] },
        getAll: () => on('getAll', () => Object.keys(live.memory).map(id => ({ getState_PrimitiveId: () => id, getState_Designator: () => refs[id], getState_OtherProperty: () => ({ '3D Model': live.memory[id] }) }))),
        modify: (id, { otherProperty }) => on('modify', () => { live.memory[id] = otherProperty['3D Model']; live.log.push(`${id}=${otherProperty['3D Model']}`); if (live.group) live.disk = { ...live.memory } }),
      },
      pcb_Document: {
        save: () => on('save', () => { live.disk = { ...live.memory }; return true }),
        beginCommandGroup: () => on('begin', () => { if (live.group) throw new Error('已有打开的命令组'); live.group = { ...live.memory }; return { groupId: 'g' } }),
        rollbackCommandGroup: () => on('rollback', () => { live.memory = live.group; live.group = undefined; return true }),
      },
    }
  }
  const editor = {
    async shoot(dir, code, args) {
      if (code === LAYERS_CODE) return fakeEditor().shoot(dir, code, args)
      return new AsyncFunction('ARGS', 'eda', 'setTimeout', guarded(code))({ projectUuid: 'u', ...args }, eda(live.window), (work, ms) => setTimeout(work, ms > 20000 ? 60 : 0))
    },
    async close() { live.window += 1; live.memory = { ...live.disk }; live.group = undefined; live.preview = undefined; return true },
  }
  return { live, editor }
}
const OWN = { a1: 'm1', a2: 'm2', a3: '' }
const nth = (n, result) => { let count = 0; return () => (++count === n ? result() : undefined) }
/** 只在拍空板的那一段出错。 */
const whenBare = result => live => (live.group ? result(live) : undefined)
const shootBare = (dir, editor) => filmBoard({ dir, step: 90 }, { editor })

test('空板还原：正常拍完，窗口里和存盘的都是原样，备份删掉，命令组关上', async (t) => {
  const dir = await project(t)
  const { live, editor } = liveEditor()
  await shootBare(dir, editor)
  assert.deepEqual([live.memory, live.disk, live.group, live.preview], [OWN, OWN, undefined, undefined])
  assert.ok(live.log.includes('a1='), '确实清空过')
  assert.equal(existsSync(modelsBackup(dir)), false)
})

test('空板还原：截图、开预览、清空、关预览、回滚各自出错或卡住，存盘的工程最后都是原样', async (t) => {
  const boom = () => new Error('出错了')
  const hang = () => new Promise(() => {})
  for (const [name, result] of [['image', boom], ['image', hang], ['openPcb3DPreview', boom], ['modify', boom], ['modify', hang], ['rollback', boom], ['rollback', () => false]]) {
    const dir = await project(t)
    const { live, editor } = liveEditor({ fail: { [name]: whenBare(nth(1, result)) } })
    await assert.rejects(shootBare(dir, editor), undefined, name)
    assert.deepEqual([live.disk, live.group], [OWN, undefined], `${name} ${result}`)
    assert.equal(existsSync(modelsBackup(dir)), false, name)
  }
})

test('空板还原：存不了盘的不删备份、说没有还原；改版后、drc 没过时再跑也先还原', async (t) => {
  const dir = await project(t)
  let broken = true
  const { live, editor } = liveEditor({ fail: { save: () => (broken ? false : undefined) } })
  await assert.rejects(shootBare(dir, editor), /还没有还原/u)
  assert.equal(live.disk.a1, '', '自动保存进去的还是空的')
  assert.ok(existsSync(modelsBackup(dir)))

  broken = false
  const contract = JSON.parse(await readFile(join(dir, 'wish', 'contract.json'), 'utf8'))
  await writeFile(join(dir, 'wish', 'contract.json'), JSON.stringify({ ...contract, revision: 3, gates: { drc: { status: 'fail', revision: 3 } } }))
  await assert.rejects(shootBare(dir, editor), { code: 'NOT_READY' })
  assert.deepEqual([live.disk, live.memory], [OWN, OWN])
  assert.equal(existsSync(modelsBackup(dir)), false)
})

test('有没还原的备份时，run 每次都提醒', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-studio-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const items = [{ id: 'M1', kind: 'mechanical', role: 'board', source: 'assumed', text: '板子尺寸', value: '40x30mm' }, { id: 'M2', kind: 'mechanical', role: 'sides', source: 'user', text: '元件放哪面', value: '只放顶面' }, { id: 'MF1', kind: 'manufacturing', role: 'layers', source: 'user', text: '层数', value: '2' }]
  assert.equal((await runWish({ project_dir: dir, wish: '做一块板', items })).film_warning, undefined)
  await writeFile(modelsBackup(dir), '{}')
  assert.match((await runWish({ project_dir: dir })).film_warning, /先跑一次 wishproof film/u)
})

test('空板还原：以前留下的预览先关掉；备份坏了说清是哪个文件；别的工程的备份不照搬', async (t) => {
  const dir = await project(t)
  const { live, editor } = liveEditor()
  live.preview = { a1: '', a2: '', a3: '' }
  await shootBare(dir, editor)
  assert.deepEqual(live.disk, OWN)
  await writeFile(modelsBackup(dir), '{"models":')
  await assert.rejects(shootBare(dir, editor), /models-backup\.json 读不出来/u)
  await writeFile(modelsBackup(dir), JSON.stringify({ project: '别的', models: { a1: ['U1', '错的'] } }))
  await shootBare(dir, editor)
  assert.deepEqual(live.disk, OWN)
})

test('单层铜的矢量图：只有这一层，画幅相同，孔和板框在，背景透明；缺层的说清楚', () => {
  const pack = readGerberPackage(unzip(ZIP))
  const views = ['GTL', 'G1', 'G2', 'GBL'].map(key => copperView(pack, key, '#123456', key))
  assert.equal(new Set(views.map(svg => /viewBox="([^"]+)"/u.exec(svg)[1])).size, 1)
  assert.match(views[0], /M1 1L9 1/u)
  assert.match(views[1], /M1 1L19 1L19 9/u)
  assert.doesNotMatch(views[1], /M1 1L9 1"/u)
  for (const svg of views) { assert.match(svg, /M5 5L5 5" stroke="#000" stroke-width="1"/u); assert.doesNotMatch(svg, /<rect/u) }
  assert.throws(() => copperView({ layers: { GKO: pack.layers.GKO }, drills: [] }, 'G1', '#123456', '内层 1'), /缺板框或铜层 G1/u)
})

test('补拍的脚本：拍到 8 MB 之前先回去；最后一批才关预览；空板在命令组里改，拍完回滚再保存；出错时照样收尾', async () => {
  const board = { itemType: 'Board', name: 'B', schematic: { uuid: 's' }, pcb: { uuid: 'p' } }
  const make = (fail) => {
    const log = []
    let asked = 0 // 刚打开时引擎还没起来
    return { log, eda: {
      dmt_Project: { async getCurrentProjectInfo() { return { uuid: 'u', data: [board] } } },
      dmt_EditorControl: {
        async openDocument() { return 'tab' }, async waitForDocumentReady() { return true }, async openPcb3DPreview() { log.push('开预览'); return '3d' }, async closeDocument(tab) { log.push(`关 ${tab}`); return true },
        async getCurrentRenderedAreaImage(tab) { if (fail) throw new Error('截不了'); assert.equal(tab, '3d'); return new Blob([Buffer.alloc(1500000)]) },
      },
      pcb_3DPreview: { async getEngineInfo() { if (++asked < 4) throw new Error('读取 3D 预览引擎信息失败'); return { engine: 'webgpu' } }, async setCamera() { log.push('机位') } },
      pcb_PrimitiveComponent: { async getAllPrimitiveId() { return [] }, async getAll() { return [{ getState_PrimitiveId: () => 'c1' }] }, async modify(id, change) { log.push([id, change]) } },
      pcb_Document: { async save() { log.push('保存'); return true }, async beginCommandGroup() { log.push('开组'); return { groupId: 'g' } }, async rollbackCommandGroup(id) { log.push(`回滚 ${id}`); return true } },
    } }
  }
  const run = (fake, args) => new AsyncFunction('ARGS', 'eda', 'setTimeout', guarded(VIEW_CODE))({ projectUuid: 'u', ...args }, fake.eda, (work, ms) => setTimeout(work, ms > 20000 ? ms : 0))
  const many = make()
  const first = await run(many, { cameras: Array(9).fill({}), first: true, last: true })
  assert.equal(first.shots.length, 3, '每张 2 MB，第四张带不下')
  assert.deepEqual(many.log.filter(item => item === '关 3d').length, 1, '只关了以前留下的')
  const bare = make()
  await run(bare, { cameras: [{}], last: true, bare: true })
  assert.deepEqual(bare.log, ['开组', ['c1', { otherProperty: { '3D Model': '' } }], '开预览', '机位', '关 3d', '回滚 g', '保存'])
  const broken = make(true)
  await assert.rejects(run(broken, { cameras: [{}], bare: true }), /截不了/u)
  assert.deepEqual(broken.log.slice(-3), ['关 3d', '回滚 g', '保存'])
})

test('画图结果太大：先丢工程文件并写明，数据和最终截图留着；过程图不占返回的大小', async () => {
  const fit = (film, result) => new AsyncFunction('ARGS', 'eda', guarded(`let phaseAt = 0; const sleep = 0;\n${FILM_CODE}\nfilm.push(...ARGS.shots); return fitResult(ARGS.result);`))({ shots: film, result }, {})
  const big = 'A'.repeat(3000000)
  const heavy = await fit([], { png: big, epro2: 'A'.repeat(6000000) })
  assert.deepEqual([heavy.png === big, heavy.epro2, /带不回来/u.test(heavy.epro2Error)], [true, undefined, true])
})
