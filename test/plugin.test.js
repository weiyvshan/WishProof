import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { apply, contractTool, createSkillProvider, runTool } from '../dsh-plugin/index.js'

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

test('wish_contract 把规则拒绝作为结果返回', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const created = JSON.parse(await contractTool.execute({ action: 'init', project_dir: dir, wish: '做一块呼吸灯板' }))
  assert.equal(created.summary.revision, 1)
  const rejected = JSON.parse(await contractTool.execute({ action: 'gate', project_dir: dir, gate: 'drc', status: 'pass' }))
  assert.equal(rejected.rejected, 'BAD_ARGS')
})

test('wish_run 推进流程，并把规则拒绝作为结果返回', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const items = [
    { id: 'F1', kind: 'function', source: 'user', text: '呼吸灯', value: '' },
    { id: 'MF1', kind: 'manufacturing', source: 'assumed', text: '层数', value: '2' },
  ]
  const tool = runTool

  const pending = JSON.parse(await tool.execute({ action: 'run', project_dir: dir, wish: '做一块呼吸灯板' }))
  assert.equal(pending.state, 'needs_items')
  const asked = JSON.parse(await tool.execute({ action: 'run', project_dir: dir, wish: '做一块呼吸灯板', items }))
  assert.equal(asked.state, 'needs_input')
  assert.deepEqual(asked.questions.map(q => q.id), ['MF1'])

  const answered = JSON.parse(await tool.execute({ action: 'answer', project_dir: dir, answers: [{ id: 'MF1' }] }))
  assert.deepEqual(answered.remaining, [])
  const selection = JSON.parse(await tool.execute({ action: 'run', project_dir: dir }))
  assert.equal(selection.state, 'needs_data')
  assert.equal(selection.gate, 'selection')
  const wrongGate = JSON.parse(await tool.execute({ action: 'run', project_dir: dir, data: { drc: {} } }))
  assert.equal(wrongGate.rejected, 'BAD_ARGS')

  const rejected = JSON.parse(await tool.execute({ action: 'answer', project_dir: dir, answers: [{ id: 'X9' }] }))
  assert.equal(rejected.rejected, 'NO_ITEM')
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
  assert.match(warnings[0], /wish_contract 工具未注册/)
})
