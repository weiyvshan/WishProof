// 演示素材的采集：对话、过程图、清单，以及采集出问题时不影响画板。
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CANVAS_CODE, DRAW_CODE } from '../src/eda-pcb.js'
import { TURN_CODE, guarded } from '../src/eda-schematic.js'
import { FETCH_CODE, FILM_CODE, collectFilm, filmMode, filmed, recordRejection, recordTake, recordVerdict, stepOrder } from '../src/film.js'
import { modelsBackup } from '../src/film-backup.js'
import { openLayout } from '../src/layout-sync.js'
import { readContract, runLedger } from '../src/ledger.js'
import { agentLedger, answerWish, checkWish, runWish } from '../src/run.js'

delete process.env.WISHPROOF_CAPTURE // 本机关掉了采集也照测

async function project(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-film-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** 临时改环境变量，测完改回来。 */
function env(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const old = process.env[name]
    process.env[name] = value
    t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old })
  }
}

const json = async (...path) => JSON.parse(await readFile(join(...path), 'utf8'))
const talk = async (dir, revision) => (await readFile(join(dir, 'wish', 'film', `r${revision}`, 'talk.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))

const ITEMS = [
  { id: 'F1', kind: 'function', source: 'user', text: '555 驱动 LED 呼吸' },
  { id: 'M1', kind: 'mechanical', role: 'board', source: 'assumed', text: '板子尺寸', value: '40x30mm' },
  { id: 'M2', kind: 'mechanical', role: 'sides', source: 'assumed', text: '元件放哪面', value: '只放顶面' },
  { id: 'MF1', kind: 'manufacturing', role: 'layers', source: 'assumed', text: '层数', value: '2' },
]
const WISH = '做一块 555 呼吸灯板'
const WORDS = '都行，板子就 40x30 吧'

test('对话：许愿、确认、改版的原话和程序的返回都记下，按版本分文件夹，不会被提交', async (t) => {
  env(t, { WISHPROOF_HOST: '测试宿主', WISHPROOF_MODEL: '测试模型', WISHPROOF_REPLAY: '1' })
  const dir = await project(t)
  await runWish({ project_dir: dir, wish: WISH })
  await runWish({ project_dir: dir, wish: WISH, items: ITEMS })
  await answerWish({ project_dir: dir, answers: ['M1', 'M2', 'MF1'].map(id => ({ id })), approved_by: WORDS })
  const said = await talk(dir, 1)
  assert.deepEqual(said.map(entry => entry.action), ['run', 'run', 'answer'])
  assert.equal(said[0].given.wish, WISH)
  assert.equal(said[0].returned.state, 'needs_items')
  assert.equal(said[0].returned.instructions, undefined, '说明和数据格式不是对话')
  assert.deepEqual(said[1].given.items, ITEMS)
  assert.equal(said[2].given.approved_by, WORDS)
  assert.deepEqual([said[2].host, said[2].model, said[2].replay], ['测试宿主', '测试模型', true])

  const why = '壳子变小了'
  await agentLedger('revise', { project_dir: dir, reason: why, unlock_approved_by: why, affects: ['drc'], items: [{ ...ITEMS[1], source: 'user', value: '35x30mm' }] })
  const next = await talk(dir, 2)
  assert.equal(next.length, 1)
  assert.deepEqual([next[0].action, next[0].given.reason], ['contract revise', why])
  await agentLedger('status', { project_dir: dir })
  assert.equal((await talk(dir, 2)).length, 1, '只查状态的不记')
  assert.equal(await readFile(join(dir, 'wish', 'film', '.gitignore'), 'utf8'), '*\n')
})

test('对话：交回的闸门数据另存成文件，报错照记；写错目录不凭空建文件夹', async (t) => {
  const dir = await project(t)
  await runWish({ project_dir: dir, wish: WISH, items: ITEMS.map(item => ({ ...item, source: 'user' })) })
  await writeFile(join(dir, 'given.json'), JSON.stringify({ drc: { board: { width: 1 } } }))
  await assert.rejects(runWish({ project_dir: dir, data_file: 'given.json' }), { code: 'BAD_ARGS' })
  const last = (await talk(dir, 1)).at(-1)
  assert.equal(last.error.code, 'BAD_ARGS')
  assert.deepEqual(await json(dir, 'wish', 'film', 'r1', last.data.drc), { board: { width: 1 } })
  assert.deepEqual(last.given, undefined)

  const wrong = await project(t)
  await assert.rejects(runWish({ project_dir: wrong }), { code: 'BAD_ARGS' })
  assert.deepEqual(await readdir(wrong), [])
})

test('WISHPROOF_CAPTURE=0：什么都不存', async (t) => {
  env(t, { WISHPROOF_CAPTURE: '0' })
  const dir = await project(t)
  await runWish({ project_dir: dir, wish: WISH, items: ITEMS })
  await recordTake(dir, { revision: 1, subject: 'pcb', gate: 'drc' })
  assert.ok(existsSync(join(dir, 'wish', 'contract.json')))
  assert.equal(existsSync(join(dir, 'wish', 'film')), false)
})

const shot = (stage, content = stage) => ({ stage, at: '2026-12-28T00:00:00.000Z', png: Buffer.from(content).toString('base64') })

test('清单：重画时删掉上一次的过程图，留下最终截图和退回原因；没截到的写明原因', async (t) => {
  const dir = await project(t)
  await mkdir(join(dir, 'wish'))
  await writeFile(join(dir, 'wish', 'pcb-r3.png'), '第一次的最终图')
  await writeFile(join(dir, 'wish', 'pcb.json'), '第一次的数')
  await writeFile(join(dir, 'wish', 'drc-r3.json'), '第一次的结果')
  const base = { revision: 3, subject: 'pcb', gate: 'drc' }
  await recordTake(dir, { ...base, film: [shot('imported'), shot('routed')], finals: { final: 'wish/pcb-r3.png', bottom: undefined }, numbers: { 走线: { value: 4, from: 'wish/pcb.json' } } })
  await recordVerdict(dir, { gate: 'geometry', status: 'pass', evidence: 'x' })
  await recordVerdict(dir, { gate: 'drc', status: 'fail', evidence: 'wish/drc-r3.json', note: '2 项违规' })
  const film = join(dir, 'wish', 'film', 'r3')
  const [first] = (await json(film, 'manifest.json')).takes
  assert.deepEqual(first.shots.map(({ stage, title, file }) => [stage, title, file]), [['imported', '刚导入', 'pcb-1/1-imported.png'], ['routed', '布线后', 'pcb-1/2-routed.png'], ['final', '最终', 'pcb-1/3-final.png']])
  assert.deepEqual(first.missed.map(({ stage, why }) => [stage, why]), [['bottom', '没有截到']])
  assert.deepEqual(first.numbers, { 走线: { value: 4, from: 'pcb-1/pcb.json' } })
  assert.deepEqual(first.result, { status: 'fail', evidence: 'pcb-1/drc-r3.json', note: '2 项违规' })

  // 出处存了副本：原来的文件被下一次盖掉，照样查得到
  await writeFile(join(dir, 'wish', 'pcb.json'), '第二次的数')
  await writeFile(join(dir, 'wish', 'pcb-r3.png'), '第二次的最终图')
  await recordTake(dir, { ...base, film: [shot('imported'), { stage: 'placed', at: 'x', error: '画面没有刷新' }], finals: { final: 'wish/pcb-r3.png' } })
  await recordTake(dir, { ...base, subject: 'schematic', gate: 'erc', film: [shot('stopped')], error: '画线失败' })
  await recordVerdict(dir, { gate: 'drc', status: 'pass', evidence: 'wish/drc-r3.json' })
  const { takes } = await json(film, 'manifest.json')
  assert.deepEqual(takes.map(take => [take.id, take.result?.status, take.error]), [['pcb-1', 'fail', undefined], ['pcb-2', 'pass', undefined], ['schematic-1', undefined, '画线失败']])
  assert.deepEqual(takes[0].shots.map(({ stage }) => stage), ['final'])
  assert.ok(takes[0].redrawn)
  assert.deepEqual((await readdir(join(film, 'pcb-1'))).sort(), ['3-final.png', 'drc-r3.json', 'pcb.json'])
  assert.equal(await readFile(join(film, 'pcb-1', 'pcb.json'), 'utf8'), '第一次的数')
  assert.equal(await readFile(join(film, 'pcb-1', '3-final.png'), 'utf8'), '第一次的最终图')
  assert.equal(await readFile(join(film, 'pcb-2', '3-final.png'), 'utf8'), '第二次的最终图')
  assert.equal(takes[1].missed[0].why, '画面没有刷新')
  // 清单里的每张图都在，文件夹里也没有清单外的图
  for (const take of takes) assert.deepEqual((await readdir(join(film, take.id))).filter(name => name.endsWith('.png')).sort(), take.shots.map(({ file }) => file.split('/')[1]).sort())
})

test('清单：上一次的过程图删不掉，新的一次照样存全；通过后又退回的记下原因', async (t) => {
  const dir = await project(t)
  await mkdir(join(dir, 'wish'))
  const base = { revision: 1, subject: 'pcb', gate: 'drc' }
  await recordTake(dir, { ...base, film: [shot('imported'), shot('placed')] })
  await recordVerdict(dir, { gate: 'drc', status: 'pass', evidence: 'wish/drc-r1.json' })
  await writeFile(join(dir, 'wish', 'pcb-r1.png'), '压线的图')
  await recordRejection(dir, { revision: 1, gate: 'drc', evidence: 'wish/pcb-r1.png', note: 'U1 压线' })
  // 改版以后沿用上一版的图，又被退回：记到上一版那次画图上
  await recordRejection(dir, { revision: 2, gate: 'drc', evidence: 'wish/pcb-r1.png', note: '孔偏了' })
  await writeFile(join(dir, 'wish', 'pcb-r1.png'), '改好的图')
  const film = join(dir, 'wish', 'film', 'r1')
  // 换成同名的非空文件夹：rm 不带 recursive 删不掉，和被别的程序占着一样
  await rm(join(film, 'pcb-1', '2-placed.png'))
  await mkdir(join(film, 'pcb-1', '2-placed.png'))
  await recordTake(dir, { ...base, film: [shot('imported'), shot('placed')] })
  const { takes } = await json(film, 'manifest.json')
  assert.deepEqual(takes.map(take => [take.id, take.shots.map(({ stage }) => stage)]), [['pcb-1', ['placed']], ['pcb-2', ['imported', 'placed']]])
  assert.equal(takes[0].result.status, 'pass')
  assert.deepEqual(takes[0].rejected.map(({ note, revision, evidence }) => [note, revision, evidence]), [['U1 压线', 1, 'pcb-1/rejected-1-pcb-r1.png'], ['孔偏了', 2, 'pcb-1/rejected-2-pcb-r1.png']])
  assert.equal(await readFile(join(film, takes[0].rejected[0].evidence), 'utf8'), '压线的图')

  // 这次没记成（清单写不进去）：结论不能记到上一次头上，编号也不盖掉已经存下的图
  const kept = await readFile(join(film, 'manifest.json'), 'utf8')
  await writeFile(join(film, 'manifest.json'), '{坏的')
  const warned = new Promise(resolve => process.once('warning', resolve))
  await recordTake(dir, { ...base, film: [shot('imported')] })
  await warned
  await writeFile(join(film, 'manifest.json'), kept)
  await recordVerdict(dir, { gate: 'drc', status: 'fail', note: '第三次' })
  assert.equal(await readFile(join(film, 'manifest.json'), 'utf8'), kept)
  await mkdir(join(film, 'pcb-3'))
  await recordTake(dir, { ...base, film: [shot('imported')] })
  assert.equal((await json(film, 'manifest.json')).takes.at(-1).id, 'pcb-4')
})

/** 假设全部确认、预算交了数据才走得到的工程太长，这里直接造一个执行器，画完由 run 登记。 */
const drawing = (dir, extra = async () => {}) => ({ budget: async ({ contract }) => {
  await recordTake(dir, { revision: contract.revision, subject: 'schematic', gate: 'budget', film: [shot('placed')] })
  await extra()
  return { status: 'pass', evidence: 'wish/budget.json', note: '画好了' }
} })

test('手工退回的原因记到那次画图上；画到一半契约被改版，话和图留在同一版并写明没登记', async (t) => {
  const dir = await project(t)
  await runWish({ project_dir: dir, wish: WISH, items: ITEMS.map(item => ({ ...item, source: 'user' })) })
  await runWish({ project_dir: dir, runners: drawing(dir) })
  await agentLedger('gate', { project_dir: dir, gate: 'budget', status: 'fail', evidence: 'wish/schematic-r1.png', note: 'U1 压线' })
  const change = () => runLedger('revise', { project_dir: dir, reason: '换尺寸', unlock_approved_by: '换', affects: ['budget'], items: [{ ...ITEMS[1], source: 'user', value: '35x30mm' }] })
  await assert.rejects(runWish({ project_dir: dir, runners: drawing(dir, change) }), { code: 'CHANGED' })
  assert.equal((await readContract(dir)).revision, 2)
  const { takes } = await json(dir, 'wish', 'film', 'r1', 'manifest.json')
  assert.deepEqual(takes.map(take => [take.result.status, take.rejected?.[0].note]), [['pass', 'U1 压线'], ['refused', undefined]])
  assert.equal((await talk(dir, 1)).at(-1).error.code, 'CHANGED')
  assert.equal(existsSync(join(dir, 'wish', 'film', 'r2')), false)

  // 契约坏了读不出版本：记到最近的一版后面
  await agentLedger('upsert', { project_dir: dir, items: [{ id: 'F2', kind: 'function', source: 'user', text: '加一个开关' }] }).catch(() => {})
  await writeFile(join(dir, 'wish', 'contract.json'), '{坏的')
  await assert.rejects(runWish({ project_dir: dir }))
  assert.match((await talk(dir, 2)).at(-1).error.message, /JSON/u)
})

test('对话：并行交的数据各存各的；写错格式的照原样记；本机路径换成占位', async (t) => {
  const dir = await project(t)
  await runWish({ project_dir: dir, wish: WISH, items: ITEMS })
  await Promise.all([1, 2, 3, 4, 5].map(width => assert.rejects(checkWish({ project_dir: dir, data: { drc: { width } } }))))
  const said = (await talk(dir, 1)).filter(entry => entry.action === 'check')
  const widths = await Promise.all(said.map(async entry => (await json(dir, 'wish', 'film', 'r1', entry.data.drc)).width))
  assert.deepEqual(widths.sort(), [1, 2, 3, 4, 5])
  await assert.rejects(runWish({ project_dir: dir, data: { pcb: { x: 1 } } }))
  assert.deepEqual((await talk(dir, 1)).at(-1).given, { data: { pcb: { x: 1 } } })

  const back = await filmed('测试', dir, { given: {} }, async () => ({ note: `在 ${join(dir, 'wish', 'a.json')} 和 ${dir.replaceAll('\\', '/')}/b、${join(homedir(), 'c.txt')}、C:\\Users\\ADMINI~1\\d` }))
  assert.match(back.note, /a\.json/u)
  assert.ok(back.note.includes(dir), '返回给调用方的不改')
  assert.match((await talk(dir, 1)).at(-1).returned.note, /^在 <工程目录>[\\/]wish[\\/]a\.json 和 <工程目录>\/b、<用户目录>[\\/]c\.txt、<用户目录>\\d$/u)
})

test('素材写不进去只发警告，不抛错', async (t) => {
  const dir = await project(t)
  await mkdir(join(dir, 'wish'))
  await writeFile(join(dir, 'wish', 'film'), '这里是个文件，建不了文件夹')
  const warned = new Promise(resolve => process.once('warning', resolve))
  await recordTake(dir, { revision: 1, subject: 'pcb', gate: 'drc' })
  assert.match((await warned).message, /演示素材没有存下来/u)
})

const AsyncFunction = (async () => {}).constructor

/** 假画布，照实测的脾气：板子改了画面不动，缩放只换视角；图层显示改过再改回来，隔 delay 毫秒才画出现在的内容。 */
function pcbCanvas({ delay = 1500, stuck = false, hang } = {}) {
  const state = { clock: 0, board: '空板', shown: '旧板', view: '', due: undefined, layers: [1, 2, 13].map(id => ({ id, layerStatus: 1 })), sets: [] }
  state.toggle = (id, status) => {
    state.sets.push(`${id}:${status}`)
    state.layers.find(layer => layer.id === id).layerStatus = status
    if (!stuck && state.sets.length % 2 === 0) state.due = state.clock + delay
  }
  const eda = {
    pcb_Layer: {
      async getAllLayers() { await hang?.(); return state.layers.map(layer => ({ ...layer })) },
      async setLayerVisible(id) { state.toggle(id, 1) },
      async setLayerInvisible(id) { state.toggle(id, 2) },
    },
    pcb_Document: { async zoomToBoardOutline() { state.view = '板框' } },
    dmt_EditorControl: {
      async zoomToAllPrimitives() { state.view = '全部' },
      async getCurrentRenderedAreaImage() {
        if (state.due !== undefined && state.clock >= state.due) { state.shown = state.board; state.due = undefined }
        return new Blob([Buffer.from(`${state.view}/${state.shown}`)])
      },
    },
  }
  const body = `const ARGS = { film: true };\nconst captureImage = async api => Buffer.from(await (await api.dmt_EditorControl.getCurrentRenderedAreaImage()).arrayBuffer()).toString();\n${CANVAS_CODE}\nlet off; const going = () => { if (off) throw new Error(off); };\nreturn { canvas: whole => () => canvas(whole)(going), stop: () => { off = '放弃了'; } };`
  const make = new AsyncFunction('__eda', 'sleep', 'Date', body)
  return { state, make: () => make(eda, async (ms) => { state.clock += ms }, { now: () => state.clock }) }
}

test('PCB 过程图：缩放后还是旧画面的不收，触发刷新、画出现在的内容才收，图层显示照样恢复', async () => {
  const { state, make } = pcbCanvas()
  const { canvas } = await make()
  state.board = '刚导入'
  assert.equal(await canvas(true)(), '全部/刚导入')
  state.board = '摆好了'
  assert.equal(await canvas(false)(), '板框/摆好了')
  assert.deepEqual(state.sets, ['13:2', '13:1', '13:2', '13:1'], '只切文档层，别的层不碰')

  // 编辑器自己先刷新了，再触发也不变：同样的画幅下和上一张不同，照收，不标存疑
  state.board = state.shown = '布好线'
  assert.equal(await canvas(false)(), '板框/布好线')

  // 怎么都不刷新：第一张分不清，标出来；和上一张一样的不收
  const { canvas: dead } = await pcbCanvas({ stuck: true }).make()
  assert.deepEqual(await dead(false)(), { png: '板框/旧板', doubt: '触发刷新以后画面没有变化，可能是旧画面' })
  await assert.rejects(dead(false)(), /没有刷新出来/u)

  // 卡住时被放弃，过一阵又恢复：不再动画布
  let resume
  const late = pcbCanvas({ hang: () => new Promise((resolve) => { resume = resolve }) })
  const { canvas: slow, stop } = await late.make()
  const work = slow(false)()
  while (resume === undefined) await new Promise(resolve => setImmediate(resolve))
  stop()
  resume()
  await assert.rejects(work, /放弃了/u)
  assert.deepEqual(late.state.sets, [])
})
/** 跑一段套了 guarded 的脚本；setTimeout 立刻到点，不用真等。 */
const script = (body, ARGS, eda = {}, timer = setTimeout) => new AsyncFunction('ARGS', 'eda', 'setTimeout', guarded(`let phaseAt = 0;\n${FILM_CODE}\n${body}`))(ARGS, eda, timer)

test('编辑器脚本：截图出错、卡住都不抛错，卡住的收尾之前不再截；没开采集时一张不截', async () => {
  const body = `const order = [];
await filmShot('imported', async () => { order.push('imported'); return 'AA'; });
await filmShot('placed', async () => { throw new Error('没刷新'); });
let free;
await filmShot('routed', () => new Promise(done => { free = done; }));
await filmShot('wired', async () => 'CC');
free?.();
await filmSettle();
await filmShot('stopped', () => new Promise(() => {}));
await filmSettle();
await filmShot('poured', async () => { order.push('poured'); return 'BB'; });
await filmStep('只在逐步拍时有', async () => 'DD');
return { film: film.map(({ slot, ...shot }) => ({ ...shot, png: filmStore.shots[slot] })), order };`
  const { film, order } = await script(body, { film: true }, {}, (work, ms) => setTimeout(work, ms / 1000))
  assert.deepEqual(film.map(({ stage, png, error }) => [stage, png ?? error.slice(0, 7)]), [['imported', 'AA'], ['placed', '没刷新'], ['routed', '截图超过 25'], ['wired', '前一张截图卡住'], ['stopped', '截图超过 25'], ['poured', '前一张截图卡住']])
  assert.deepEqual(order, ['imported'])
  assert.deepEqual(await script(body, {}), { film: [], order: [] })
})

test('过程图：先留在窗口里，分批取回，取完清掉；取不回来的写明，不抛错', async () => {
  const window = {}
  const run = (code, ARGS) => new AsyncFunction('ARGS', 'eda', 'globalThis', guarded(code))(ARGS, {}, window)
  const big = 'A'.repeat(3000000)
  const draw = () => run(`let phaseAt = 0;\n${FILM_CODE}\nfor (const c of 'abcde') await filmStep('第 ' + c, async () => c + '${big}');\nawait filmStep('坏的', async () => { throw new Error('没刷新'); });\nreturn { film, filmId: filmStore.id };`, { film: 'full' })
  const drawn = await draw()
  assert.ok(JSON.stringify(drawn).length < 2000)
  let calls = 0
  await collectFilm(drawn, (args) => { calls += 1; return run(FETCH_CODE, args) })
  assert.deepEqual(drawn.film.map(({ title, png, error }) => [title, png?.[0] ?? error]), [['第 a', 'a'], ['第 b', 'b'], ['第 c', 'c'], ['第 d', 'd'], ['第 e', 'e'], ['坏的', '没刷新']])
  assert.equal(calls, 4, '每次两张，最后一次是清掉')
  assert.equal(window.__wishproofFilm, undefined)
  const lost = await draw()
  delete window.__wishproofFilm
  await collectFilm(lost, args => run(FETCH_CODE, args))
  assert.match(lost.film[0].error, /没有取回来：过程图已经不在编辑器里了/u)
  assert.deepEqual(await collectFilm({ error: '没画成' }, () => assert.fail('没有图不用取')), { error: '没画成' })
})

test('重画时留哪些过程图：没拍到图的、出错的不顶替旧的；逐步拍的只被另一次逐步拍的顶替', async (t) => {
  const dir = await project(t)
  await mkdir(join(dir, 'wish'))
  const take = (film, more = {}) => recordTake(dir, { revision: 1, subject: 'pcb', gate: 'drc', film, ...more })
  const left = async () => (await json(dir, 'wish', 'film', 'r1', 'manifest.json')).takes.map(({ shots }) => shots.map(({ stage }) => stage).join())
  await take([shot('step'), shot('step')])
  await take([{ stage: 'step', at: 'x', error: '没有取回来' }])
  assert.deepEqual(await left(), ['step,step', ''])
  await take([shot('imported')], { error: '覆铜：出错' })
  await take([shot('imported'), shot('routed')])
  assert.deepEqual(await left(), ['step,step', '', '', 'imported,routed'])
  await take([shot('step')])
  assert.deepEqual(await left(), ['', '', '', '', 'step'])
})

test('编辑器脚本：又开始画新的一次，旧的那次马上停手，不再动编辑器', async () => {
  const window = {}
  const log = []
  let resume
  const eda = { sch_X: { create: async (name) => { log.push(name); if (name === '旧 1') await new Promise((done) => { resume = done }) } } }
  const run = name => new AsyncFunction('eda', 'globalThis', guarded(`${TURN_CODE}for (const i of [1, 2]) await eda.sch_X.create('${name} ' + i);`))(eda, window)
  const old = run('旧')
  await run('新')
  resume()
  await assert.rejects(old, /又开始画了新的一次/u)
  assert.deepEqual(log, ['旧 1', '新 1', '新 2'])
})

test('逐步拍原理图：按功能块排先后，东西一样不多一样不少', () => {
  const blocks = [{ name: '电源', refs: ['U1'], frame: { minX: 0, minY: 0, maxX: 100, maxY: 100 } }, { name: '主控', refs: ['U2', 'R1'], frame: { minX: 110, minY: 0, maxX: 200, maxY: 100 } }]
  const plan = { page: 'A4', components: [{ ref: 'U2' }, { ref: 'U1' }, { ref: 'R1' }], wires: [[[150, 5, 160, 5]], [[5, 5, 9, 5]]], labels: [{ net: 'A', x: 120, y: 9 }], flags: [{ net: 'GND', x: 180, y: 9 }, { net: 'GND', x: 20, y: 9 }] }
  const ordered = stepOrder(plan, blocks)
  assert.deepEqual(ordered.components.map(({ ref }) => ref), ['U1', 'U2', 'R1'])
  assert.deepEqual(ordered.steps, { component: ['电源', '主控', '主控'], wire: ['电源', '主控'], label: ['主控'], flag: ['电源', '主控'] })
  assert.deepEqual([ordered.wires, ordered.page], [[plan.wires[1], plan.wires[0]], 'A4'])
})

test('采集方式：关掉、平时、逐步', (t) => {
  const mode = (value) => { env(t, { WISHPROOF_CAPTURE: value }); return filmMode() }
  assert.deepEqual([mode('0'), mode('1'), mode('full')], [undefined, true, 'full'])
})

test('清单：逐步拍的每张写这一步在做什么，文件名补零，按名字排就是先后', async (t) => {
  const dir = await project(t)
  await mkdir(join(dir, 'wish'))
  await recordTake(dir, { revision: 1, subject: 'pcb', gate: 'drc', film: Array.from({ length: 12 }, (_, i) => ({ ...shot('step'), title: `摆放 R${i + 1}` })) })
  const [take] = (await json(dir, 'wish', 'film', 'r1', 'manifest.json')).takes
  assert.deepEqual([take.shots[0].title, take.shots[11].title], ['摆放 R1', '摆放 R12'])
  assert.deepEqual(take.shots.map(({ file }) => file).sort(), take.shots.map(({ file }) => file))
})

test('编辑器脚本：编辑器已经卡住时不再截图', async () => {
  const eda = { sch_X: { create: () => new Promise(() => {}) } }
  const film = await script(`try { await eda.sch_X.create(); } catch (e) {}\nawait filmShot('stopped', async () => 'AA');\nreturn film;`, { film: true }, eda, (work, ms) => setTimeout(work, ms / 1000))
  assert.equal(film[0].error, '编辑器没有响应')
})

test('画板中途出错：报错写明停在哪一步，出错时的画面也留一张', async () => {
  const board = { itemType: 'Board', name: 'B', schematic: { uuid: 's', name: 'S', page: [{ uuid: 'g', name: 'P1' }] }, pcb: { uuid: 'p', name: 'P' } }
  let shown = 0
  const eda = {
    dmt_Project: { async getCurrentProjectInfo() { return { uuid: 'u', data: [board] } } },
    dmt_EditorControl: { async openDocument() { return 'tab' }, async waitForDocumentReady() { return true }, async zoomToAllPrimitives() {}, async getCurrentRenderedAreaImage() { return new Blob([`画面${Math.min(shown, 2)}`]) } },
    pcb_Document: { async importChanges() { return false } },
    pcb_Layer: { async getAllLayers() { return [{ id: 13, layerStatus: 1 }] }, async setLayerVisible() { shown += 2 }, async setLayerInvisible() {} },
    pcb_PrimitiveComponent: { async getAllPrimitiveId() { return [] } },
  }
  const out = await new AsyncFunction('ARGS', 'eda', 'setTimeout', guarded(DRAW_CODE))({ projectUuid: 'u', film: true }, eda, (work, ms) => setTimeout(work, ms / 20))
  assert.equal(out.error, '从原理图导入变更：importChanges 返回 false')
  assert.deepEqual(out.film.map(({ stage, error }) => [stage, error]), [['stopped', undefined]])
})

test('只做布局布线的工程：layout 的来回也记下，命令行和 DSH 都走这里', async (t) => {
  const dir = await project(t)
  await mkdir(join(dir, 'wish'))
  await assert.rejects(openLayout({ dir, project: 'https://x', confirm: ' ', fresh: false }), { code: 'BAD_ARGS' })
  const [entry] = await talk(dir, 1)
  assert.deepEqual([entry.action, entry.given, entry.error.code], ['layout', { project: 'https://x', confirm: ' ' }, 'BAD_ARGS'])
  // 拍空板没还原好：换副本之前先要还原，备份不动
  await writeFile(modelsBackup(dir), '{}')
  await assert.rejects(openLayout({ dir, sync: true }), /先跑一次 wishproof film/u)
  assert.ok(existsSync(modelsBackup(dir)))
})
