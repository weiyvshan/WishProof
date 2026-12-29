import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { TOOLS, apply, callerOf, contractTool, createDatasheetTool, createInfoTool, createKicadTool, createBoardTool, createLayoutTool, dxfTool, createLibTool, createRunTool, createSkillProvider, runTool } from '../dsh-plugin/index.js'
import { EdaError } from '../src/eda.js'
import { CODE_VERSION, versionStatus } from '../src/version.js'

const SKILLS = fileURLToPath(new URL('../skills/', import.meta.url))

test('技能提供方列出并加载 wishproof 技能', async () => {
  const provider = createSkillProvider(SKILLS)
  const candidates = await provider.list()
  const candidate = candidates.find(entry => entry.name === 'wishproof')
  assert.ok(candidate, '目录里应有 wishproof')
  assert.equal(candidate.provider, provider.name)
  assert.equal(typeof candidate.rank, 'number')
  const skill = await provider.get(candidate)
  assert.match(skill.content, /需求契约/)
  assert.ok(!skill.content.startsWith('---'), '正文不带 frontmatter')
})

test('wish_run 的运行日志记下发起调用的会话，子代理另记父会话', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const exec = header => ({ agent: { session: { header } }, signal: new AbortController().signal })
  assert.deepEqual(callerOf(exec({ id: 's1' })), { session: 's1' })
  assert.deepEqual(callerOf(exec({ id: 's2', parentSession: 's1', origin: 'subagent' })), { session: 's2', parent_session: 's1' })
  assert.equal(callerOf({ signal: new AbortController().signal }), undefined)
  assert.equal(callerOf(exec({ id: '' })), undefined)

  await runTool.execute({ action: 'run', project_dir: dir, wish: '做一块呼吸灯板' }, exec({ id: 's1' }))
  await runTool.execute({ action: 'run', project_dir: dir, wish: '做一块呼吸灯板' }, exec({ id: 's2', parentSession: 's1' }))
  await runTool.execute({ action: 'run', project_dir: dir, wish: '做一块呼吸灯板' })
  const lines = (await readFile(join(dir, 'wish', 'run-log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(lines.map(line => [line.session, line.parent_session]), [['s1', undefined], ['s2', 's1'], [undefined, undefined]])
  assert.deepEqual(lines.map(line => line.host), ['DSH', 'DSH', 'DSH'], '宿主自动记成 DSH，拿不到会话时也记')
  assert.ok(lines.every(line => line.code === CODE_VERSION))
})

test('代码版本：加载的和磁盘上的不一样才算旧，算不出来时不下结论', () => {
  assert.deepEqual(versionStatus(), { code: CODE_VERSION, stale: false })
  const old = versionStatus({ loaded: '0.1.0+aaaaaaaaaa', disk: '0.1.0+bbbbbbbbbb' })
  assert.equal(old.stale, true)
  assert.equal(old.disk_code, '0.1.0+bbbbbbbbbb')
  assert.match(old.stale_note, /完全退出宿主再启动/)
  assert.deepEqual(versionStatus({ loaded: 'unknown' }), { code: 'unknown' })
  assert.deepEqual(versionStatus({ loaded: '0.1.0+aaaaaaaaaa', disk: 'unknown' }), { code: '0.1.0+aaaaaaaaaa' })
})

test('wish_run 跑的是旧代码时在返回里说出来，不旧时不带', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const version = () => versionStatus({ loaded: '0.1.0+aaaaaaaaaa', disk: '0.1.0+bbbbbbbbbb' })
  const args = { action: 'run', project_dir: dir, wish: '做一块呼吸灯板' }
  const stale = JSON.parse(await createRunTool({ version }).execute(args))
  assert.equal(stale.state, 'needs_items', '流程照常返回')
  assert.equal(stale.stale_code.code, '0.1.0+aaaaaaaaaa')
  assert.match(stale.stale_code.note, /旧代码/)
  assert.equal(JSON.parse(await runTool.execute(args)).stale_code, undefined)
})

test('wish_kicad：参数原样交给导入流程，路径不是绝对路径、编辑器没连上都作为结果返回', async () => {
  const seen = []
  const tool = createKicadTool({ run: async (args) => { seen.push(args); if (args.project === 'x') throw new EdaError('没有打开的窗口'); return { ok: true } } })
  const dir = tmpdir()
  assert.deepEqual(JSON.parse(await tool.execute({ output_dir: dir, repo: 'a/b', commit: 'c' })), { ok: true })
  assert.deepEqual([seen[0].dir, seen[0].repo, seen[0].commit, seen[0].src], [dir, 'a/b', 'c', undefined])
  assert.deepEqual(JSON.parse(await tool.execute({ output_dir: dir, src: dir, project: 'x' })), { rejected: 'EDITOR', reason: '没有打开的窗口' })
  for (const args of [{ output_dir: 'out', src: dir }, { output_dir: dir, src: 'hw' }]) assert.equal(JSON.parse(await tool.execute(args)).rejected, 'BAD_ARGS')
  assert.equal(seen.length, 2)
})

test('wish_layout：参数原样交给读原理图，网络种类换成按名字查的；路径不对、编辑器没连上都作为结果返回', async () => {
  const calls = []
  const tool = createLayoutTool({ run: async (args) => { calls.push(args); return { state: 'ready' } } })
  const dir = join(tmpdir(), 'board')
  assert.deepEqual(JSON.parse(await tool.execute({ project_dir: dir, project: 'x', confirm: '好', kinds: [{ net: '5V_USB', kind: 'power' }] })), { state: 'ready' })
  assert.deepEqual(calls[0], { dir, project: 'x', board: undefined, confirm: '好', kinds: { '5V_USB': 'power' }, fresh: false })
  await tool.execute({ project_dir: dir, fresh: true, kinds: [] })
  assert.deepEqual([calls[1].fresh, calls[1].kinds], [true, undefined])
  assert.equal(JSON.parse(await tool.execute({ project_dir: 'board' })).rejected, 'BAD_ARGS')
  const offline = createLayoutTool({ run: async () => { throw new EdaError('没连上') } })
  assert.deepEqual(JSON.parse(await offline.execute({ project_dir: dir })), { rejected: 'EDITOR', reason: '没连上' })
})

test('wish_board：再查一遍、同意覆盖、导出，用户的原话交到该去的地方；缺原话由程序退回', async () => {
  const calls = []
  const tool = createBoardTool({ recheck: async (args) => { calls.push(['recheck', args]); return { state: 'clean' } }, make: async (args) => { calls.push(['export', args]); return { state: 'exported' } } })
  const dir = join(tmpdir(), 'board')
  await tool.execute({ action: 'recheck', project_dir: dir })
  await tool.execute({ action: 'overwrite', project_dir: dir, words: '不要了' })
  await tool.execute({ action: 'overwrite', project_dir: dir })
  await tool.execute({ action: 'export', project_dir: dir, words: '照样导出' })
  assert.deepEqual(calls, [['recheck', { dir }], ['recheck', { dir, overwrite: '不要了' }], ['recheck', { dir, overwrite: '' }], ['export', { dir, anyway: '照样导出' }]])
  assert.equal(JSON.parse(await tool.execute({ action: 'recheck', project_dir: 'board' })).rejected, 'BAD_ARGS')
})

test('wish_dxf：读图转成约束，路径不对、图里没写单位都作为结果返回', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'board.dxf')
  await writeFile(file, ['0', 'SECTION', '2', 'ENTITIES', '0', 'CIRCLE', '8', '0', '10', '0', '20', '0', '40', '20', '0', 'ENDSEC', '0', 'EOF', ''].join('\n'))
  assert.equal(JSON.parse(await dxfTool.execute({ project_dir: dir, file })).rejected, 'NEED_UNIT')
  assert.equal(JSON.parse(await dxfTool.execute({ project_dir: dir, file, unit: 'mm' })).items[0].value, '圆形，直径 40mm')
  assert.equal(JSON.parse(await dxfTool.execute({ project_dir: dir, file: 'board.dxf' })).rejected, 'BAD_ARGS')
})

test('wish_info：doctor 报编辑器和代码版本，stats 统计运行记录，参数不对作为结果返回', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const online = createInfoTool({ probe: async () => ({ ok: true, value: { connected: true } }) })
  const healthy = JSON.parse(await online.execute({ action: 'doctor' }))
  assert.deepEqual([healthy.code, healthy.stale, healthy.editor.connected], [CODE_VERSION, false, true])
  const offline = createInfoTool({ probe: async () => ({ ok: false, error: { message: '没连上' } }) })
  assert.deepEqual(JSON.parse(await offline.execute({ action: 'doctor' })).editor, { connected: false, error: '没连上' })

  await runTool.execute({ action: 'run', project_dir: dir, wish: '做一块呼吸灯板' })
  const stats = JSON.parse(await online.execute({ action: 'stats', project_dirs: [dir] }))
  assert.deepEqual(stats.projects[0].hosts, ['DSH'])
  assert.equal(stats.projects[0].code.stale, false)
  for (const bad of [{ action: 'stats' }, { action: 'stats', project_dirs: ['relative'] }, { action: 'stats', project_dirs: [dir], top: 0 }, { action: 'x' }]) {
    assert.equal(JSON.parse(await online.execute(bad)).rejected, 'BAD_ARGS', JSON.stringify(bad))
  }
})

test('wish_contract 把规则拒绝作为结果返回', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const created = JSON.parse(await contractTool.execute({ action: 'init', project_dir: dir, wish: '做一块呼吸灯板' }))
  assert.equal(created.summary.revision, 1)
  const rejected = JSON.parse(await contractTool.execute({ action: 'gate', project_dir: dir, gate: 'geometry', status: 'fail' }))
  assert.equal(rejected.rejected, 'BAD_ARGS')
  // 闸门都有执行器：不能手工登记通过，冒充程序登记也不行；没过或豁免可以登记。
  for (const gate of ['drc', 'geometry']) {
    const skipped = JSON.parse(await contractTool.execute({ action: 'gate', project_dir: dir, gate, status: 'pass', evidence: 'x', approved_by: '可以', by: 'program' }))
    assert.equal(skipped.rejected, 'NOT_MANUAL')
  }
  const failed = JSON.parse(await contractTool.execute({ action: 'gate', project_dir: dir, gate: 'geometry', status: 'fail', evidence: '丝印压焊盘' }))
  assert.equal(failed.summary.gates.find(gate => gate.gate === 'geometry').state, 'fail')
})

test('wish_run 推进流程，并把规则拒绝作为结果返回', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const items = [
    { id: 'F1', kind: 'function', source: 'user', text: '呼吸灯', value: '' },
    { id: 'MF1', kind: 'manufacturing', role: 'layers', source: 'assumed', text: '层数', value: '2' },
  ]
  const tool = runTool

  const pending = JSON.parse(await tool.execute({ action: 'run', project_dir: dir, wish: '做一块呼吸灯板' }))
  assert.equal(pending.state, 'needs_items')
  const asked = JSON.parse(await tool.execute({ action: 'run', project_dir: dir, wish: '做一块呼吸灯板', items }))
  assert.equal(asked.state, 'needs_input')
  assert.deepEqual(asked.questions.map(q => q.id), ['MF1'])

  const answered = JSON.parse(await tool.execute({ action: 'answer', project_dir: dir, answers: [{ id: 'MF1' }], approved_by: '两层就行' }))
  assert.deepEqual(answered.remaining, [])
  const budget = JSON.parse(await tool.execute({ action: 'run', project_dir: dir }))
  assert.equal(budget.state, 'needs_data')
  assert.equal(budget.gate, 'budget')
  const wrongGate = JSON.parse(await tool.execute({ action: 'run', project_dir: dir, data: { drc: {} } }))
  assert.equal(wrongGate.rejected, 'BAD_ARGS')

  const rejected = JSON.parse(await tool.execute({ action: 'answer', project_dir: dir, answers: [{ id: 'X9' }], approved_by: '可以' }))
  assert.equal(rejected.rejected, 'NO_ITEM')
})

const fakeLibrary = (calls = []) => ({ session } = {}) => ({
  async search(key, options) {
    calls.push({ session, key, options })
    return { count: 1, hiddenCommunity: 0, items: [{ lcsc: 'C7593', mpn: 'NE555DR', flags: [] }] }
  },
  async getByLcscIds(ids) {
    calls.push({ session, ids })
    return ids.includes('C7593') ? [{ lcsc: 'C7593', mpn: 'NE555DR', datasheet: '' }] : []
  },
})

test('wish_lib 搜索和按 C 编号核对，参数不对和编辑器没连上都作为结果返回', async () => {
  const calls = []
  const tool = createLibTool({ library: fakeLibrary(calls) })

  const found = JSON.parse(await tool.execute({ action: 'search', key: ' NE555 ', session: 's1' }))
  assert.equal(found.items[0].lcsc, 'C7593')
  assert.deepEqual(calls[0], { session: 's1', key: 'NE555', options: { size: 20, page: 1, community: false } })

  const got = JSON.parse(await tool.execute({ action: 'get', lcsc: ['c7593', 'C1', 'C7593'] }))
  assert.deepEqual(got.items.map(item => item.lcsc), ['C7593'])
  assert.deepEqual(got.missing, ['C1'])
  assert.deepEqual(calls[1].ids, ['C7593', 'C1'])

  assert.equal(JSON.parse(await tool.execute({ action: 'search' })).rejected, 'BAD_ARGS')
  assert.equal(JSON.parse(await tool.execute({ action: 'search', key: 'NE555', size: 0 })).rejected, 'BAD_ARGS')
  assert.equal(JSON.parse(await tool.execute({ action: 'get', lcsc: [] })).rejected, 'BAD_ARGS')
  assert.equal(JSON.parse(await tool.execute({ action: 'buy' })).rejected, 'BAD_ARGS')

  assert.equal(found.note, undefined)
  const empty = (result, extra = {}) => createLibTool({ library: () => ({ async search() { return result } }) }).execute({ action: 'search', key: 'XYZ', ...extra }).then(JSON.parse)
  assert.match((await empty({ count: 0, hiddenCommunity: 0, items: [] })).note, /一个都没搜到/u)
  assert.match((await empty({ count: 0, hiddenCommunity: 6, items: [] })).note, /搜到 6 个，全是 C99 开头的社区器件/u)
  assert.match((await empty({ count: 0, hiddenCommunity: 0, items: [] }, { page: 3 })).note, /第 3 页没有结果/u)

  const offline = createLibTool({ library: () => ({ async search() { throw new EdaError('没有打开的嘉立创EDA专业版窗口') } }) })
  const blocked = JSON.parse(await offline.execute({ action: 'search', key: 'NE555' }))
  assert.equal(blocked.rejected, 'EDITOR')
  assert.match(blocked.reason, /没有打开/)
})

test('wish_datasheet 把手册存进工程目录，拒绝的情况作为结果返回', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pdf = Buffer.from('%PDF-1.7\nbody\n%%EOF\n')
  const fetchImpl = async url => (url === 'https://datasheet.lcsc.com/lcsc/C7593.pdf' ? new Response(pdf) : new Response('no', { status: 404 }))
  const tool = createDatasheetTool({ library: fakeLibrary(), fetchImpl })

  const saved = JSON.parse(await tool.execute({ project_dir: dir, lcsc: 'c7593' }))
  assert.equal(saved.status, 'downloaded')
  assert.equal(saved.file, 'datasheets/NE555DR.pdf')
  assert.ok((await readFile(join(dir, saved.file))).equals(pdf))

  assert.equal(JSON.parse(await tool.execute({ project_dir: dir, lcsc: 'C1' })).rejected, 'NOT_FOUND')
  assert.equal(JSON.parse(await tool.execute({ project_dir: dir, lcsc: 'C7593', out: '../x' })).rejected, 'BAD_ARGS')
  assert.equal(JSON.parse(await tool.execute({ project_dir: 'relative/dir', lcsc: 'C7593' })).rejected, 'BAD_ARGS')
  assert.equal(JSON.parse(await tool.execute({ project_dir: dir, lcsc: 'C7593', mpn: 'LM358' })).rejected, 'BAD_ARGS')
})

// DSH 的 defineTool 要求每个 object 类型的参数显式写 additionalProperties，否则整个工具注册不上。
test('工具参数里的每个 object 都显式声明 additionalProperties', () => {
  const missing = []
  function visit(schema, path) {
    if (schema === null || typeof schema !== 'object') return
    if (schema.type === 'object' && typeof schema.additionalProperties !== 'boolean') missing.push(path)
    for (const [key, child] of Object.entries(schema.properties ?? {})) visit(child, `${path}.${key}`)
    if (schema.items !== undefined) visit(schema.items, `${path}[]`)
  }
  for (const tool of TOOLS) {
    for (const [key, schema] of Object.entries(tool.parameters)) visit(schema, `${tool.name}.${key}`)
  }
  assert.deepEqual(missing, [])
})

test('一个工具的定义被宿主拒绝时，其余工具照常注册', async () => {
  const registered = []
  const warnings = []
  const sections = []
  const pending = []
  const ctx = {
    logger: { warn: message => warnings.push(message) },
    skills: { registerProvider() {} },
    systemPrompt: { section: section => sections.push(section) },
    tools: { register: tool => registered.push(tool.name) },
    inject(_services, callback) { pending.push(callback(ctx)) },
  }
  const previous = process.env.DSH_INSTALL_DIR
  const install = await mkdtemp(join(tmpdir(), 'wishproof-dsh-'))
  try {
    const pkg = join(install, 'node_modules', '@deepseek-ai', 'dsh-tools')
    await mkdir(pkg, { recursive: true })
    await writeFile(join(install, 'package.json'), '{}')
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-tools', type: 'module', main: './index.js' }))
    await writeFile(join(pkg, 'index.js'), "export const defineTool = (tool) => { if (tool.name === 'wish_run') throw new Error('unsupported JSON schema'); return tool }\n")
    process.env.DSH_INSTALL_DIR = install
    apply(ctx)
    await Promise.all(pending)
  } finally {
    if (previous === undefined) delete process.env.DSH_INSTALL_DIR
    else process.env.DSH_INSTALL_DIR = previous
    await rm(install, { recursive: true, force: true })
  }
  assert.deepEqual(registered, ['wish_contract', 'wish_lib', 'wish_datasheet', 'wish_info', 'wish_layout', 'wish_board', 'wish_kicad', 'wish_dxf'])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /wish_run（unsupported JSON schema）/)
  // 原因也写进系统提示，Agent 和用户都看得到。
  assert.deepEqual(sections.map(section => section.name), ['wishproof:routing', 'wishproof:tools-missing'])
  assert.equal(sections[1].text, warnings[0])
  assert.doesNotMatch(sections[1].text, /wish_contract/)
})

test('apply 注册五个工具', async () => {
  const registered = []
  const pending = []
  const ctx = {
    skills: { registerProvider() {} },
    tools: { register: tool => registered.push(tool.name) },
    inject(services, callback) { if (services[0] === 'tools') pending.push(callback(ctx)) },
  }
  const previous = process.env.DSH_INSTALL_DIR
  const install = await mkdtemp(join(tmpdir(), 'wishproof-dsh-'))
  try {
    const pkg = join(install, 'node_modules', '@deepseek-ai', 'dsh-tools')
    await mkdir(pkg, { recursive: true })
    await writeFile(join(install, 'package.json'), '{}')
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-tools', type: 'module', main: './index.js' }))
    await writeFile(join(pkg, 'index.js'), 'export const defineTool = tool => tool\n')
    process.env.DSH_INSTALL_DIR = install
    apply(ctx)
    await Promise.all(pending)
  } finally {
    if (previous === undefined) delete process.env.DSH_INSTALL_DIR
    else process.env.DSH_INSTALL_DIR = previous
    await rm(install, { recursive: true, force: true })
  }
  assert.deepEqual(registered, ['wish_run', 'wish_contract', 'wish_lib', 'wish_datasheet', 'wish_info', 'wish_layout', 'wish_board', 'wish_kicad', 'wish_dxf'])
})

test('apply 在没有 tools 和 systemPrompt 服务时仍注册技能', async () => {
  const providers = []
  const warnings = []
  const ctx = {
    logger: { warn: message => warnings.push(message) },
    skills: { registerProvider: factory => providers.push(factory({ invalidate() {} })) },
    inject() {}, // 可选服务缺席：回调不会被调用
  }
  apply(ctx)
  assert.equal(providers.length, 1)
  assert.ok((await providers[0].list()).some(entry => entry.name === 'wishproof'))
})

test('apply 在 defineTool 解析不到时给出警告而不是抛错', async () => {
  const warnings = []
  const pending = []
  const ctx = {
    logger: { warn: message => warnings.push(message) },
    skills: { registerProvider() {} },
    systemPrompt: { section() {} },
    tools: { register() { throw new Error('不应走到这里') } },
    inject(_services, callback) { pending.push(callback(ctx)) },
  }
  apply(ctx)
  await Promise.all(pending)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /没注册上：wish_run、wish_contract、wish_lib、wish_datasheet、wish_info、wish_layout、wish_board、wish_kicad、wish_dxf（找不到宿主的 defineTool/)
})
