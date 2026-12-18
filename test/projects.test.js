import assert from 'node:assert/strict'
import { test } from 'node:test'
import { contractInfoOf, disambiguate, loadProjects, projectDirsOf, projectFilesOf, runLogInfoOf, sessionFileAddress } from '../dsh-plugin/client/projects.js'

const ok = value => ({ ok: true, value })

/** 假的宿主工作区文件接口：tree 的键是工作区相对路径，值是文件内容。 */
function fakeFiles(tree, { truncated = false } = {}) {
  const calls = []
  return {
    calls,
    async search(sessionId, request) {
      calls.push(['search', sessionId, request])
      const matches = Object.keys(tree).filter(path => path.split('/').pop().includes(request.query)).map(path => ({ path, type: 'file' }))
      return ok({ matches, truncated, incomplete: false })
    },
    async list(sessionId, path) {
      const entries = Object.keys(tree).filter(file => file.startsWith(`${path}/`) && !file.slice(path.length + 1).includes('/'))
        .map(file => ({ name: file.slice(path.length + 1), type: 'file' }))
      return entries.length > 0 ? ok({ path, entries, truncated: false }) : { ok: false, error: { code: 'workspace-file/not-found' } }
    },
    async readBytes(sessionId, path) {
      return path in tree ? ok({ absolutePath: `D:/work/space/${path}`, data: new TextEncoder().encode(tree[path]), eof: true }) : { ok: false, error: { code: 'workspace-file/not-found' } }
    },
  }
}

const pass = (revision, at = '2026-01-01T00:00:00Z') => ({ status: 'pass', revision, at })
const contract = (wish, at, revision = 1) => JSON.stringify({ wish, revision, gates: { budget: pass(revision), core: pass(revision), selection: pass(revision), erc: pass(revision, at) }, history: [{ revision: 1, at: '2026-01-01T00:00:00Z' }] })
const log = (...entries) => entries.map(entry => JSON.stringify({ at: '2026-01-01T00:00:00Z', stage: 'erc', ...entry })).join('\n')

test('文件地址逐段编码，盘符的冒号保留', () => {
  assert.equal(sessionFileAddress('s 1', 'a b\\wish\\project-r2.epro2'), 'dsh-resource://file/session/s%201/a%20b/wish/project-r2.epro2')
  assert.equal(sessionFileAddress('s1', './wish/x#1.epro2'), 'dsh-resource://file/session/s1/wish/x%231.epro2')
  assert.equal(sessionFileAddress('s1', 'D:\\p\\wish\\project-r1.epro2'), 'dsh-resource://file/session/s1/D:/p/wish/project-r1.epro2')
})

test('只有 wish/contract.json 所在的目录算工程', () => {
  assert.deepEqual(projectDirsOf([
    { path: 'wish/contract.json', type: 'file' },
    { path: 'examples/a/wish/contract.json', type: 'file' },
    { path: 'examples\\b\\wish\\contract.json', type: 'file' },
    { path: 'docs/contract.json', type: 'file' },
    { path: 'x/wish/contract.json.bak', type: 'file' },
    { path: 'y/wish/contract.json', type: 'directory' },
    { path: 'z/mywish/contract.json', type: 'file' },
  ]), ['', 'examples/a', 'examples/b'])
})

test('工程文件按版本倒序，有 drc 证据的那版标成带 PCB', () => {
  const entries = ['project-r1.epro2', 'project-r10.epro2', 'project-r2.epro2', 'drc-r2.json', 'drc-r10.json', 'erc-r1.json', 'project-r3.epro2.bak', 'schematic-r1.png']
    .map(name => ({ name, type: 'file' }))
  entries.push({ name: 'project-r9.epro2', type: 'directory' })
  assert.deepEqual(projectFilesOf(entries), [
    { name: 'project-r10.epro2', revision: 10, stage: 'pcb' },
    { name: 'project-r2.epro2', revision: 2, stage: 'pcb' },
    { name: 'project-r1.epro2', revision: 1, stage: 'schematic' },
  ])
})

test('契约里取许愿原话、版本、进度和最近的时间，读不懂的契约不报错', () => {
  assert.deepEqual(contractInfoOf(contract('呼吸灯', '2026-12-14T08:00:00Z', 2)),
    { wish: '呼吸灯', revision: 2, passed: 'erc', complete: false, updatedAt: Date.parse('2026-12-14T08:00:00Z') })
  // 旧版本上通过的闸门不算，进度停在它前面
  const stale = JSON.stringify({ revision: 3, gates: { budget: pass(3), core: pass(3), selection: pass(3), erc: pass(3), netlist: pass(3), drc: pass(2) } })
  assert.equal(contractInfoOf(stale).passed, 'netlist')
  const none = JSON.stringify({ revision: 1, gates: { erc: pass(1) } })
  assert.equal(contractInfoOf(none).passed, null)
  const gates = Object.fromEntries(['budget', 'core', 'selection', 'erc', 'netlist', 'module', 'integration', 'review', 'drc', 'geometry', 'dfm', 'bom'].map(gate => [gate, pass(1)]))
  const all = JSON.stringify({ revision: 1, gates: { ...gates, export: { status: 'waived', revision: 1 } } })
  assert.deepEqual([contractInfoOf(all).passed, contractInfoOf(all).complete], ['export', true])
  const empty = { wish: '', revision: 0, passed: null, complete: false, updatedAt: 0 }
  assert.deepEqual(contractInfoOf('{'), empty)
  assert.deepEqual(contractInfoOf('null'), empty)
  assert.equal(contractInfoOf('{"wish":3}').wish, '')
})

test('运行日志里认出本会话和它的子代理，读不懂的行跳过', () => {
  const text = [log({ session: 'other' }), '{坏行', log({ at: '2026-12-14T08:00:00Z', session: 'sub', parent_session: 's1' }), ''].join('\n')
  assert.deepEqual(runLogInfoOf(text, 's1'), { lastAt: Date.parse('2026-12-14T08:00:00Z'), mine: true })
  assert.equal(runLogInfoOf(text, 'sub').mine, true)
  assert.equal(runLogInfoOf(text, 's9').mine, false)
  assert.equal(runLogInfoOf(log({}), undefined).mine, false, '命令行跑的日志没有会话')
  assert.deepEqual(runLogInfoOf('', 's1'), { lastAt: 0, mine: false })
})

test('同名工程补最短能区分的上级路径，不同名的不补', () => {
  const projects = [
    { name: 'case1', dir: 'examples/runs/dsh/case1' },
    { name: 'case1', dir: 'examples/case1' },
    { name: 'case1', dir: 'old/runs/dsh/case1' },
    { name: 'blink', dir: 'examples/blink' },
    { name: 'case1', dir: '' },
    { name: 'case1', dir: 'case1' },
  ]
  assert.deepEqual(disambiguate(projects), ['examples/runs/dsh', 'examples', 'old/runs/dsh', '', null, ''])
})

test('本会话跑过的工程在前，其余按最近动过的排序，各自带自己的工程文件', async () => {
  const files = fakeFiles({
    'old/wish/contract.json': contract('旧板子', '2026-12-01T00:00:00Z'),
    'old/wish/project-r1.epro2': '',
    'new/wish/contract.json': contract('新板子', '2026-12-14T00:00:00Z'),
    'new/wish/project-r1.epro2': '',
    'new/wish/project-r2.epro2': '',
    'new/wish/drc-r2.json': '{}',
    'fresh/wish/contract.json': '{',
    'docs/contract.json': '{}',
    'mine/board/wish/contract.json': contract('本会话的板子', '2025-01-01T00:00:00Z'),
    'mine/board/wish/run-log.jsonl': log({ session: 'sub', parent_session: 's1' }),
    'a/board/wish/contract.json': contract('别的板子', '2025-01-01T00:00:00Z'),
    'a/board/wish/run-log.jsonl': log({ at: '2026-12-15T00:00:00Z', session: 'other' }),
  })
  const result = await loadProjects(files, 's1')
  assert.equal(result.ok, true)
  assert.equal(result.partial, false)
  assert.deepEqual(result.projects.map(project => [project.dir, project.name, project.hint, project.mine, project.files.map(file => `${file.path}:${file.stage}`)]), [
    ['mine/board', 'board', 'mine', true, []],
    ['a/board', 'board', 'a', false, [], ],
    ['new', 'new', '', false, ['new/wish/project-r2.epro2:pcb', 'new/wish/project-r1.epro2:schematic']],
    ['old', 'old', '', false, ['old/wish/project-r1.epro2:schematic']],
    ['fresh', 'fresh', '', false, []],
  ])
  assert.equal(result.projects[1].updatedAt, Date.parse('2026-12-15T00:00:00Z'), '运行日志里的时间也算动过')
  assert.deepEqual([result.projects[2].wish, result.projects[2].passed, result.projects[2].revision], ['新板子', 'erc', 1])
  const [, sessionId, request] = files.calls[0]
  assert.equal(sessionId, 's1')
  assert.equal(request.respectGitignore, false, '被 .gitignore 忽略的工程目录也要找到')
  assert.deepEqual(request.excludedPaths, ['node_modules'])
})

test('工作区根本身是工程；搜索到上限时标 partial', async () => {
  const files = fakeFiles({ 'wish/contract.json': contract('根工程', '2026-12-14T00:00:00Z'), 'wish/project-r1.epro2': '' }, { truncated: true })
  const result = await loadProjects(files, 's1')
  assert.equal(result.partial, true)
  assert.deepEqual(result.projects.map(project => [project.dir, project.name, project.files.map(file => file.path)]), [['', 'space', ['wish/project-r1.epro2']]])
})

test('宿主搜索失败时返回原因，不抛错', async () => {
  const files = { search: async () => ({ ok: false, error: { code: 'workspace-file/search-failed', message: 'rg 没启动' } }) }
  assert.deepEqual(await loadProjects(files, 's1'), { ok: false, reason: 'rg 没启动' })
})
