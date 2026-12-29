import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { BOARDS_CODE, COPY_CODE } from '../src/eda-layout.js'
import { DRAW_CODE, MANUFACTURE_CODE, scriptArgs } from '../src/eda-pcb.js'
import { NETLIST_CODE, checkBinding, editorSchematic, guarded } from '../src/eda-schematic.js'
import { bindLayout, projectUuid, selectable } from '../src/layout-bind.js'

const SOURCE = 'a'.repeat(32)
const COPY = 'c'.repeat(32)
const OTHER = 'b'.repeat(32)
const AsyncFunction = (async () => {}).constructor
const script = (code, eda, ARGS) => new AsyncFunction('eda', 'ARGS', guarded(code))(eda, ARGS)

const raw = (n, more = {}) => ({ name: `Board${n}`, schematic: { type: 'Schematic', uuid: `s${n}`, name: `SCH${n}`, pages: n }, pcb: { type: 'PCB', uuid: `p${n}`, name: `PCB${n}` }, ...more })
const CBB = { name: 'amp', schematic: { type: 'CBB Schematic', uuid: 'x', name: 'amp', pages: 1 }, pcb: { type: 'CBB PCB', uuid: 'y', name: 'amp' } }

async function folder(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-layout-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}
const recordOf = async dir => JSON.parse(await readFile(join(dir, 'wish', 'eda.json'), 'utf8'))

function fakeEditor(boards, { loose = [], open = false } = {}) {
  const calls = []
  return {
    calls,
    async copy({ uuid, name }) { calls.push('copy'); return { uuid: COPY, name, source: { uuid, name: '用户的板子', team: 't1' } } },
    async boards() { calls.push('boards'); return { boards, loose } },
    async openByUser() { return open },
  }
}

test('认工程：UUID、链接都行，取的是工程不是文档；名字、文档编号不认', () => {
  assert.equal(projectUuid(` ${SOURCE.toUpperCase()} `), SOURCE)
  assert.equal(projectUuid(`https://pro.lceda.cn/editor#id=${SOURCE},tab=*${OTHER}@${SOURCE}`), SOURCE)
  assert.equal(projectUuid(`https://pro.lceda.cn/editor#tab=*${OTHER},id=${SOURCE}`), SOURCE)
  for (const text of [undefined, '', '我的工程', `https://pro.lceda.cn/editor#tab=*${OTHER}`, 'f'.repeat(64), `x#id=${'f'.repeat(64)}`]) assert.throws(() => projectUuid(text), { code: 'BAD_ARGS' })
})

test('列板子：复用模块和没有原理图的不列，没有 PCB 的列出来并写明', () => {
  const found = selectable([raw(1), CBB, raw(2, { schematic: null }), raw(3, { pcb: null }), raw(4, { schematic: { type: 'Schematic', uuid: 's4', name: 'x', pages: 0 } })])
  assert.deepEqual(found.map(item => [item.name, item.pcb?.uuid, item.problem]), [['Board1', 'p1', undefined], ['Board3', undefined, '这块板子没有 PCB']])
})

test('只有一块板子：直接选定，记下来源和板子；再运行不重复复制', async (t) => {
  const dir = await folder(t)
  const editor = fakeEditor([CBB, raw(1)])
  const bound = await bindLayout({ dir, project: SOURCE }, { editor })
  assert.deepEqual([bound.state, bound.board, bound.warning], ['bound', { name: 'Board1', schematic: 'SCH1', pages: 1, pcb: 'PCB1' }, undefined])
  const record = await recordOf(dir)
  assert.deepEqual([record.projectUuid, record.schematic, record.board], [COPY, 'user', { name: 'Board1', schematic: 's1', pcb: 'p1' }])
  assert.deepEqual([record.source.uuid, record.source.name, record.source.team], [SOURCE, '用户的板子', 't1'])
  assert.match(record.projectName, /^wishproof-/u)

  const again = await bindLayout({ dir, project: SOURCE }, { editor })
  assert.deepEqual([again.state, again.already], ['bound', true])
  assert.deepEqual(editor.calls, ['copy', 'boards'])
  await assert.rejects(bindLayout({ dir, project: SOURCE, board: 'Board2' }, { editor }), { code: 'EXISTS' })
  await assert.rejects(bindLayout({ dir, project: OTHER }, { editor }), { code: 'EXISTS', message: /另一个工程/u })
  await assert.rejects(bindLayout({ dir, project: COPY }, { editor }), { code: 'BAD_ARGS', message: /副本/u })
})

test('几块板子：停下让用户选，选好后接着用同一个副本', async (t) => {
  const dir = await folder(t)
  const editor = fakeEditor([raw(1), raw(2)])
  const asked = await bindLayout({ dir, project: SOURCE }, { editor })
  assert.deepEqual([asked.state, asked.boards.map(item => item.name), asked.rejected], ['needs_board', ['Board1', 'Board2'], undefined])
  assert.equal((await recordOf(dir)).board, undefined)
  assert.match((await bindLayout({ dir, project: SOURCE, board: 'board2' }, { editor })).rejected, /没有叫“board2”/u)
  assert.equal((await bindLayout({ dir, board: 'Board2' }, { editor })).state, 'bound', '绑定过的目录可以不再给工程')
  assert.equal((await recordOf(dir)).board.pcb, 'p2')
  assert.equal(editor.calls.filter(call => call === 'copy').length, 1)
})

test('选不了的板子：没有板子、没有 PCB、重名都说明怎么办，不记成选定', async (t) => {
  const dir = await folder(t)
  await assert.rejects(bindLayout({ dir, project: SOURCE }, { editor: fakeEditor([CBB], { loose: ['散图'] }) }), { code: 'NO_BOARD', message: /散图/u })
  await assert.rejects(bindLayout({ dir, project: SOURCE }, { editor: fakeEditor([raw(1, { pcb: null })]) }), { code: 'NO_PCB', message: /在副本里给它新建/u })
  assert.match((await bindLayout({ dir, project: SOURCE, board: 'Board1' }, { editor: fakeEditor([raw(1), raw(1)]) })).rejected, /2 块/u)
  assert.equal((await recordOf(dir)).board, undefined)
})

test('重新复制：没开工可以换副本，并说出旧副本；开工后不行；自建的工程不能绑', async (t) => {
  const dir = await folder(t)
  const editor = fakeEditor([raw(1)], { open: true })
  const first = await bindLayout({ dir, project: SOURCE }, { editor })
  assert.match(first.warning, /没保存的改动/u)
  const next = await bindLayout({ dir, fresh: true }, { editor })
  assert.deepEqual([next.state, next.already, next.replaced], ['bound', undefined, first.copy.name])
  const contract = gates => writeFile(join(dir, 'wish', 'contract.json'), JSON.stringify({ schema: 1, revision: 1, items: {}, gates, history: [] }))
  await contract({ budget: { status: 'provided', revision: 1 }, erc: { status: 'pass', revision: 1 } })
  assert.equal((await bindLayout({ dir, fresh: true }, { editor })).state, 'bound', '只过了原理图那几步，可以换')
  await contract({ drc: { status: 'fail', revision: 1 } })
  await assert.rejects(bindLayout({ dir, fresh: true }, { editor }), { code: 'STARTED' })
  const begun = await folder(t)
  await mkdir(join(begun, 'wish'))
  await writeFile(join(begun, 'wish', 'contract.json'), JSON.stringify({ schema: 1, revision: 1, items: {}, gates: { budget: { status: 'pass', revision: 1 } }, history: [] }))
  await assert.rejects(bindLayout({ dir: begun, project: SOURCE }, { editor }), { code: 'EXISTS', message: /已经开工/u })

  const own = await folder(t)
  await mkdir(join(own, 'wish'))
  await writeFile(join(own, 'wish', 'eda.json'), JSON.stringify({ projectUuid: OTHER, projectName: 'wishproof-x' }))
  await assert.rejects(bindLayout({ dir: own, project: SOURCE }, { editor }), { code: 'EXISTS', message: /自己画的/u })
})

test('用户的原理图不画；记录指着原工程、还没选板子时都不往下走', async (t) => {
  const dir = await folder(t)
  await bindLayout({ dir, project: SOURCE }, { editor: fakeEditor([raw(1)]) })
  const schematic = editorSchematic()
  await assert.rejects(schematic.draw(dir, {}), { code: 'EDITOR', message: /不改它/u })
  await assert.rejects(schematic.snapshot(dir), { code: 'EDITOR', message: /不改它/u })

  const record = await recordOf(dir)
  assert.doesNotThrow(() => checkBinding(record))
  assert.doesNotThrow(() => checkBinding({ projectUuid: OTHER }), '自建的工程照旧')
  assert.throws(() => checkBinding({ ...record, projectUuid: SOURCE }), /不碰原工程/u)
  assert.throws(() => checkBinding({ ...record, projectUuid: undefined }), /不碰原工程/u)
  const { board, ...unselected } = record
  assert.throws(() => checkBinding(unselected), /--board/u)
  assert.doesNotThrow(() => checkBinding(unselected, { selecting: true }))
})

const treeBoard = (n, pcb = `p${n}`) => ({ itemType: 'Board', name: `Board${n}`, schematic: { itemType: 'Schematic', uuid: `s${n}`, name: `SCH${n}`, page: [{ uuid: `page${n}`, name: '1' }] }, pcb: { itemType: 'PCB', uuid: pcb, name: `PCB${n}` } })
function project(data, uuid = COPY) {
  const opened = []
  return { opened, eda: {
    dmt_Project: { getCurrentProjectInfo: async () => ({ uuid, data }) },
    dmt_EditorControl: { openDocument: async (id) => { opened.push(id); return `tab-${id}` }, waitForDocumentReady: async () => true },
    sch_PrimitiveComponent: { getAll: async () => [] },
    sch_Document: { waitForAllDocsConsistent: async () => true },
    sch_Netlist: { getNetlist: async () => '{"components":{}}' },
    pcb_PrimitiveComponent: { getAllPrimitiveId: async () => [] },
  } }
}

test('编辑器脚本：原理图和 PCB 都只开绑定的板子；搭配变了、工程不对就停；没绑定的照旧取第一块', async () => {
  const board = { name: 'Board2', schematic: 's2', pcb: 'p2' }
  const runs = [[NETLIST_CODE, 'page'], [MANUFACTURE_CODE, 'p']]
  for (const [code, prefix] of runs) {
    const run = async (data, args, uuid) => { const fake = project(data, uuid); await script(code, fake.eda, { projectUuid: COPY, want: [], ...args }); return fake.opened }
    assert.deepEqual(await run([treeBoard(1), treeBoard(2)], { bound: board }), [`${prefix}2`])
    assert.deepEqual(await run([treeBoard(1), treeBoard(2)], {}), [`${prefix}1`])
    await assert.rejects(run([treeBoard(1), treeBoard(2, 'p9')], { bound: board }), /“Board2”在副本里找不到/u)
    await assert.rejects(run([treeBoard(2)], { bound: board }, SOURCE), /当前窗口的工程不是/u)
  }
})

test('编辑器脚本的参数：绑定的板子不盖掉计划里的板框', () => {
  const plan = { board: { width: 600, height: 500 }, layers: 2 }
  const bound = { name: 'B', schematic: 's', pcb: 'p' }
  assert.deepEqual(scriptArgs(plan, { projectUuid: 'u' }), { ...plan, projectUuid: 'u', bound: undefined }, '没绑定的工程')
  assert.deepEqual(scriptArgs(plan, { projectUuid: 'u', board: bound }), { ...plan, projectUuid: 'u', bound })
  assert.throws(() => scriptArgs({ bound }, { projectUuid: 'u' }), { code: 'EDITOR' })
  // 画板的脚本从 board 取板框，从 bound 认板子，两样不混。
  assert.match(DRAW_CODE, /ARGS\.board\.width/u)
  assert.match(DRAW_CODE, /ARGS\.bound \?/u)
  assert.doesNotMatch(DRAW_CODE, /ARGS\.board\.(?:schematic|pcb|name)/u)
})

test('编辑器脚本：读板子带上类型，单独放着的原理图另列', async () => {
  const { eda } = project([treeBoard(1), { ...treeBoard(2), pcb: undefined, schematic: null }, { itemType: 'Schematic', name: '散图' }])
  assert.deepEqual(await script(BOARDS_CODE, eda, { projectUuid: COPY }), {
    boards: [{ name: 'Board1', schematic: { type: 'Schematic', uuid: 's1', name: 'SCH1', pages: 1 }, pcb: { type: 'PCB', uuid: 'p1', name: 'PCB1' } }, { name: 'Board2', schematic: null, pcb: null }],
    loose: ['散图'],
  })
})

test('编辑器脚本：复制放进原工程的团队；工程不存在、没权限、导入失败各说各的', async () => {
  const run = (more = {}) => {
    const imported = []
    const eda = {
      dmt_Team: { getAllTeamsInfo: async () => [{ uuid: 't0', name: '个人' }] },
      dmt_Project: { getProjectInfo: async uuid => ({ itemType: 'Project', uuid, friendlyName: '用户的板子', teamUuid: 't1' }), ...more.project },
      sys_FileManager: { getProjectFileByProjectUuid: async () => ({ size: 1 }), importProjectByProjectFile: async (...args) => { imported.push(args); return { uuid: COPY, friendlyName: args[3].newProjectName } }, ...more.files },
    }
    return script(COPY_CODE, eda, { uuid: SOURCE, name: 'wishproof-x' }).then(value => ({ value, imported }))
  }
  const { value, imported } = await run()
  assert.deepEqual(value, { uuid: COPY, name: 'wishproof-x', source: { uuid: SOURCE, name: '用户的板子', team: 't1' } })
  assert.deepEqual([imported[0][1], imported[0][3].operation, imported[0][3].newProjectOwnerTeamUuid], ['JLCEDA Pro', 'New Project', 't1'])
  await assert.rejects(run({ project: { getProjectInfo: async () => undefined } }), /找不到工程/u)
  await assert.rejects(run({ project: { getProjectInfo: async uuid => ({ itemType: 'CBB Project', uuid, friendlyName: 'amp' }) } }), /复用模块/u)
  await assert.rejects(run({ files: { getProjectFileByProjectUuid: async () => { throw new Error('没有下载库权限') } } }), /导不出工程“用户的板子”.*下载工程/u)
  await assert.rejects(run({ files: { importProjectByProjectFile: async () => undefined } }), /没有返回新工程/u)
  await assert.rejects(run({ files: { importProjectByProjectFile: async () => ({ uuid: SOURCE }) } }), /还是原工程/u)
})
