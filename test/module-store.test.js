import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkModule, moduleDigest } from '../src/library.js'
import { bindingDigest, bindModule, circuitDigest } from '../src/module-bind.js'
import { drawModule } from '../src/module-draw.js'
import { approveModule, editModule, fileDigest, listModules, readyToApprove, retireModule, scanLibrary } from '../src/module-store.js'

/** 编造的、内容齐全的模块。 */
const module = () => ({
  format: 1, id: 'sensor-x', version: 1, status: 'draft', trust: 'reference',
  card: { category: '传感器', measures: ['温度'], function: '测温', core: 'U1', not_for: [], notes: [] },
  parts: [{ ref: 'U1', kind: 'ic', mpn: 'X100', package: 'SOT-23', source_ref: 'U1' }],
  nets: [{ name: 'VDD', kind: 'power', pins: ['U1.1(VDD)'] }, { name: 'GND', kind: 'ground', pins: ['U1.2(VSS)'] }],
  no_connect: [],
  ports: [{ net: 'VDD', role: 'power_in', required: true, min_v: 2, max_v: 5, max_ma: 1, cite: [{ source: 'ds', page: 1 }] }, { net: 'GND', role: 'ground', required: true }],
  params: [], texts: [], changes: [],
  sources: [{ id: 'ds', role: 'primary', type: 'datasheet', mpn: 'X100', version: 'A', pages: [1] }],
})
const DRAWING = { format: 1, frame: [100, 100] }
const BINDING = { format: 1, parts: [{ ref: 'U1', lcsc: 'C1' }] }

async function setup(t, edit = () => {}) {
  const root = await mkdtemp(join(tmpdir(), 'wishproof-store-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const libraries = [{ dir: join(root, 'library'), private: false }, { dir: join(root, 'library-private'), private: true }]
  const draft = async (change = edit, name = 'sensor-x') => {
    const dir = join(root, 'draft', name)
    await mkdir(dir, { recursive: true })
    const data = module()
    change(data)
    const put = (file, item) => writeFile(join(dir, file), typeof item === 'string' ? item : JSON.stringify(item))
    await put('module.json', data)
    await put('drawing.json', DRAWING)
    await put('binding.json', { ...BINDING, circuit: circuitDigest(data) })
    await put('schematic.png', 'png')
    await put('module.md', '#')
    await put('drawn.json', { module: moduleDigest(data, DRAWING), binding: bindingDigest(BINDING), image: await fileDigest(join(dir, 'schematic.png')) })
    return { dir, put, data }
  }
  return { root, libraries, draft }
}
const options = { now: new Date(2026, 0, 5) }

test('批准：整个换进库里，草稿不留；内容和批准时一样才是可用', async (t) => {
  const { libraries, draft } = await setup(t)
  const { dir } = await draft()
  await assert.rejects(approveModule({ dir, words: ' ' }, { libraries }), { code: 'BAD_ARGS' })
  const done = await approveModule({ dir, words: '可以' }, { libraries, ...options })
  assert.deepEqual([done.state, done.note], ['approved', undefined])
  assert.deepEqual((await readdir(join(libraries[0].dir, 'sensor-x'))).sort(), ['binding.json', 'drawing.json', 'drawn.json', 'module.json', 'module.md', 'schematic.png'])
  await assert.rejects(readdir(dir), { code: 'ENOENT' })
  const { modules: [found], skipped } = await scanLibrary(libraries)
  assert.deepEqual([found.data.status, found.data.approval.words, found.data.approval.at, found.private, found.binding.parts.length, skipped], ['usable', '可以', '2026-01-05', false, 1, []])
  assert.deepEqual(checkModule(found.data, { drawing: found.drawing }).errors, [])
})

test('没准备好的不批准，缺什么一次说清', async (t) => {
  const { draft, libraries } = await setup(t)
  for (const [name, edit, pattern] of [
    ['有缺口', async ({ put, data }) => put('module.json', { ...data, trust: 'measured' }), /trust_basis 要写依据/u],
    ['传感器没写测什么', async ({ put, data }) => { delete data.card.measures; await put('module.json', data) }, /没有写测什么/u],
    ['没定料', async ({ dir }) => rm(join(dir, 'binding.json')), /还没有定料/u],
    ['没画图', async ({ dir }) => rm(join(dir, 'drawn.json')), /还没有画正式原理图/u],
    ['画完改了说明', async ({ put, data }) => { data.card.function = '别的'; await put('module.json', data) }, /画图以后内容改过/u],
    ['画完换了料', async ({ put, data }) => put('binding.json', { ...BINDING, parts: [{ ref: 'U1', lcsc: 'C2' }], circuit: circuitDigest(data) }), /画图以后换过料/u],
    ['定料后改了连接', async ({ put, data }) => { data.nets[0].name = 'VCC'; data.ports[0].net = 'VCC'; await put('module.json', data) }, /定料以后器件或连接改过.*画图以后内容改过/u],
    ['截图换了', async ({ put }) => put('schematic.png', 'other'), /不是那次画出来的/u],
    ['截图没了', async ({ dir }) => rm(join(dir, 'schematic.png')), /没有原理图截图/u],
    ['有错', async ({ put, data }) => { data.nets.pop(); await put('module.json', data) }, /端口 GND/u],
  ]) {
    const item = await draft()
    await edit(item)
    const { state, problems } = await approveModule({ dir: item.dir, words: '可以' }, { libraries })
    assert.equal(state, 'rejected', name)
    assert.match(problems.join('；'), pattern, name)
  }
  assert.deepEqual((await scanLibrary(libraries)).modules, [])
  const project = await draft((data) => { data.sources[0] = { id: 'b', role: 'primary', type: 'project', url: 'x', commit: 'a'.repeat(40), license: 'MIT', attribution: 'x' }; delete data.ports[0].cite; data.ports[0].basis = 'x' })
  assert.match((await readyToApprove({ dir: project.dir })).problems.join(), /缺来源工程的许可证原文.*没有给 --from/u)
})

test('代审的标明等用户确认；用户确认后才去掉，内容变了不能确认', async (t) => {
  const { draft, libraries } = await setup(t)
  const { dir } = await draft()
  const done = await approveModule({ dir, words: '可以开子代理替我审', by: '子代理', delegated: true }, { libraries, ...options })
  assert.match(done.note, /等用户确认/u)
  assert.match((await listModules(libraries)).modules[0].waiting, /等用户确认/u)
  await assert.rejects(approveModule({ dir: done.dir, words: 'x', delegated: true }, { libraries }), /要用户自己确认/u)
  assert.equal((await approveModule({ dir: done.dir, words: '看过了' }, { libraries, ...options })).state, 'confirmed')
  const { data } = (await scanLibrary(libraries)).modules[0]
  assert.deepEqual([data.approval.by, data.approval.delegated, data.approval.words], ['用户', undefined, '看过了'])
  await assert.rejects(approveModule({ dir: done.dir, words: 'x' }, { libraries }), /不是等你确认的状态/u)
  await writeFile(join(done.dir, 'module.json'), JSON.stringify({ ...data, approval: { ...data.approval, delegated: true }, card: { ...data.card, function: '改了' } }))
  await assert.rejects(approveModule({ dir: done.dir, words: 'x' }, { libraries }), /现在就有错.*重新批准/u)
})

test('更新：内容变了版本要加一；不能放进另一个库', async (t) => {
  const { draft, libraries } = await setup(t)
  await approveModule({ dir: (await draft()).dir, words: '可以' }, { libraries })
  const changed = version => (data) => { data.card.function = '测温湿度'; data.version = version }
  for (const version of [1, 3]) assert.match((await approveModule({ dir: (await draft(changed(version))).dir, words: '可以' }, { libraries })).problems.join(), /version 要写成 2/u)
  assert.match((await approveModule({ dir: (await draft(changed(2))).dir, words: '可以', private: true }, { libraries })).problems.join(), /不能再放进另一个库/u)
  assert.equal((await approveModule({ dir: (await draft(changed(2))).dir, words: '可以' }, { libraries })).version, 2)
  assert.equal((await approveModule({ dir: (await draft(changed(2))).dir, words: '可以' }, { libraries })).state, 'approved', '内容没变可以重新批准')
  assert.equal((await scanLibrary(libraries)).modules.length, 1)
})

test('停用；坏模块、重名的跳过并说明，不影响别的', async (t) => {
  const { draft, libraries } = await setup(t)
  await approveModule({ dir: (await draft()).dir, words: '可以' }, { libraries })
  await assert.rejects(retireModule({ id: 'nope', reason: 'x' }, { libraries }), /库里没有 nope/u)
  await assert.rejects(retireModule({ id: 'sensor-x' }, { libraries }), { code: 'BAD_ARGS' })
  await cp(join(libraries[0].dir, 'sensor-x'), join(libraries[1].dir, 'sensor-x'), { recursive: true })
  await mkdir(join(libraries[0].dir, 'broken'))
  await writeFile(join(libraries[0].dir, 'broken', 'module.json'), '{')
  await mkdir(join(libraries[0].dir, '_new-x'))
  await mkdir(join(libraries[0].dir, 'a-empty'))
  const { modules, skipped } = await scanLibrary(libraries)
  assert.deepEqual(modules.map(item => item.id), ['sensor-x'])
  assert.deepEqual(skipped.map(item => item.why.replace(/.*(不是能读的 JSON|找不到|重名).*/u, '$1')), ['找不到', '不是能读的 JSON', '重名'])
  await retireModule({ id: 'sensor-x', reason: '芯片停产' }, { libraries, ...options })
  const data = JSON.parse(await readFile(join(libraries[0].dir, 'sensor-x', 'module.json'), 'utf8'))
  assert.deepEqual([data.status, data.retired], ['retired', { reason: '芯片停产', at: '2026-01-05' }])
  assert.deepEqual((await scanLibrary(libraries)).skipped.length, 3, '停用的还读得到')
  await assert.rejects(retireModule({ id: 'sensor-x', reason: 'x' }, { libraries }), /已经停用/u)
})

test('确认时路径换了写法也认得是库里的，不会当成草稿删掉', async (t) => {
  const { draft, libraries, root } = await setup(t)
  const done = await approveModule({ dir: (await draft()).dir, words: '代审', by: '子代理', delegated: true }, { libraries, ...options })
  await symlink(libraries[0].dir, join(root, 'alias'), 'junction')
  assert.equal((await approveModule({ dir: join(root, 'alias', 'sensor-x'), words: '看过了' }, { libraries })).state, 'confirmed')
  if (process.platform === 'win32') {
    const { data } = (await scanLibrary(libraries)).modules[0]
    await writeFile(join(done.dir, 'module.json'), JSON.stringify({ ...data, approval: { ...data.approval, delegated: true } }))
    assert.equal((await approveModule({ dir: done.dir.toUpperCase().replace('SENSOR-X', 'sensor-x'), words: '看过了' }, { libraries })).state, 'confirmed')
  }
  assert.equal((await scanLibrary(libraries)).modules.length, 1)
})

test('批准以后换了料、换了图，库里就不算数，也不能确认', async (t) => {
  const { draft, libraries } = await setup(t)
  const done = await approveModule({ dir: (await draft()).dir, words: '代审', delegated: true }, { libraries })
  const file = join(done.dir, 'binding.json')
  const before = await readFile(file, 'utf8')
  await writeFile(file, before.replace('C1', 'C2'))
  const { modules, skipped } = await scanLibrary(libraries)
  assert.deepEqual(modules, [])
  assert.match(skipped[0].why, /批准以后改过：画图以后换过料/u)
  await assert.rejects(approveModule({ dir: done.dir, words: 'x' }, { libraries }), /现在就有错：画图以后换过料/u)
  assert.match((await approveModule({ dir: (await draft()).dir, words: 'x' }, { libraries })).problems.join(), /读不通过，不知道是第几版/u)
  await writeFile(file, before)
  await writeFile(join(done.dir, 'schematic.png'), 'other')
  assert.match((await scanLibrary(libraries)).skipped[0].why, /不是那次画出来的/u)
})

test('只换料也要加版本；和原网表接得不一样的不批准，写成 usable 也一样', async (t) => {
  const { draft, libraries, root } = await setup(t)
  await approveModule({ dir: (await draft()).dir, words: '可以' }, { libraries })
  const item = await draft()
  const binding = { ...BINDING, parts: [{ ref: 'U1', lcsc: 'C2' }], circuit: circuitDigest(item.data) }
  await item.put('binding.json', binding)
  await item.put('drawn.json', { module: moduleDigest(item.data, DRAWING), binding: bindingDigest(binding), image: await fileDigest(join(item.dir, 'schematic.png')) })
  assert.match((await approveModule({ dir: item.dir, words: '可以' }, { libraries })).problems.join(), /内容或用料不同：version 要写成 2/u)

  const from = join(root, 'import')
  await mkdir(from)
  const pin = (number, name, net) => ({ number, name, net })
  await writeFile(join(from, 'netlist.json'), JSON.stringify({ format: 2, verified: true, ok: true, areas: [], source: { name: 'x', type: 'github', repo: 'x', commit: 'a'.repeat(40), project: 'x' }, parts: [{ ref: 'U1', value: 'X100', mpn: 'X100', footprint: 'Lib:SOT-23', pins: [pin('1', 'VDD', '/OUT'), pin('2', 'VSS', '/GND')] }, { ref: 'J1', value: 'J', footprint: 'Lib:J', pins: [pin('1', 'P', '/OUT'), pin('2', 'P', '/GND'), pin('3', 'P', '/VDD')] }] }))
  const sourced = (status, net) => (data) => {
    data.status = status
    data.sources[0] = { id: 'b', role: 'primary', type: 'project', url: 'x', commit: 'a'.repeat(40), license: 'MIT', attribution: 'x' }
    delete data.ports[0].cite
    data.ports[0].basis = 'x'
    data.nets[0].source_net = net
    data.nets[1].source_net = '/GND'
  }
  for (const status of ['draft', 'usable']) {
    const { dir } = await draft(sourced(status, '/VDD'))
    assert.match((await readyToApprove({ dir, from })).problems.join('；'), /U1\.1/u, status)
    assert.doesNotMatch((await readyToApprove({ dir: (await draft(sourced(status, '/OUT'))).dir, from })).problems.join('；'), /U1\.1/u, status)
  }
})

test('改库里的模块：拷成草稿、版本加一，改完批准第 2 版；库里的不能直接定料', async (t) => {
  const { draft, libraries, root } = await setup(t)
  const first = await approveModule({ dir: (await draft()).dir, words: '代审', by: '子代理', delegated: true }, { libraries })
  await assert.rejects(bindModule({ dir: first.dir }, { library: {} }), /是批准过的模块，不能直接改：先跑 wishproof module edit --id sensor-x/u)
  await assert.rejects(drawModule({ dir: first.dir }, { editor: {} }), /是批准过的模块/u)
  const out = join(root, 'drafts')
  await assert.rejects(editModule({ id: 'nope', out }, { libraries }), /库里没有 nope/u)
  const { dir, version } = await editModule({ id: 'sensor-x', out }, { libraries })
  const data = JSON.parse(await readFile(join(dir, 'module.json'), 'utf8'))
  assert.deepEqual([version, data.version, data.status, data.approval], [2, 2, 'draft', undefined])
  await assert.rejects(editModule({ id: 'sensor-x', out }, { libraries }), /已经有一份草稿/u)
  // 改了说明，重画（这里直接写画图的证据），批准第 2 版。
  data.card.function = '测温，改过'
  await writeFile(join(dir, 'module.json'), JSON.stringify(data))
  assert.match((await approveModule({ dir, words: '可以' }, { libraries })).problems.join(), /要重新画/u)
  const drawn = JSON.parse(await readFile(join(dir, 'drawn.json'), 'utf8'))
  await writeFile(join(dir, 'drawn.json'), JSON.stringify({ ...drawn, module: moduleDigest(data, DRAWING) }))
  assert.deepEqual([(await approveModule({ dir, words: '可以' }, { libraries })).version, (await listModules(libraries)).modules[0].waiting], [2, undefined])
  await assert.rejects(approveModule({ dir, words: 'x', by: ' ', delegated: true }, { libraries }), { code: 'BAD_ARGS' })
})

test('命令行：带值的参数漏了值要报，不能当成没写', async () => {
  for (const args of [['approve', '--dir', 'x', '--words', 'y', '--delegate'], ['approve', '--dir', 'x', '--words', '--private']]) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'module', ...args], { encoding: 'utf8' })
    assert.match(result.stdout + result.stderr, /BAD_ARGS.*后面没有写值/u)
  }
})
