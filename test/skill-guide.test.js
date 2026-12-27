import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createBudgetRunner } from '../src/gates/budget.js'
import { GATES } from '../src/ledger.js'
import { answerWish, runWish } from '../src/run.js'
import { skillGuide } from '../src/skill-guide.js'

const ROOT = fileURLToPath(new URL('../skills/wishproof/', import.meta.url))
// Windows 上检出的文件可能是 \r\n 换行。
const read = async path => (await readFile(path, 'utf8')).replaceAll('\r\n', '\n')
const main = await read(join(ROOT, 'SKILL.md'))

async function project(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-guide-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('技能说明：每个闸门都有自己的文件，主文件的表里都指到了，没有没人指的文件', async () => {
  const files = await readdir(join(ROOT, 'guide'))
  for (const step of ['intake', 'layout', ...GATES]) {
    assert.ok(existsSync(skillGuide(step)), step)
    assert.ok(!skillGuide(step).includes('\\'))
    const row = main.split('\n').find(line => line.startsWith('|') && (step === 'intake' ? line.includes('拆约束') : step === 'layout' ? line.includes('wish_layout') : line.includes(`\`${step}\``)) && line.includes('guide/'))
    assert.ok(row?.includes(`guide/${skillGuide(step).split('/').at(-1)}`), `${step} 在主文件的表里没有指到它的文件`)
  }
  for (const file of files) assert.ok(main.includes(`(guide/${file})`), `${file} 在主文件里没有提到`)
  assert.equal(skillGuide('nope'), undefined)
})

test('技能说明：文件之间的链接都指得到', async () => {
  const files = ['SKILL.md', 'schematic-style.md', 'pcb-layout.md', ...(await readdir(join(ROOT, 'guide'))).map(file => `guide/${file}`)]
  for (const file of files) {
    const text = await read(join(ROOT, file))
    for (const [, target] of text.matchAll(/\]\((?!https?:)([^)#\s]+)\)/gu)) assert.ok(existsSync(join(ROOT, dirname(file), target)), `${file} 里的链接 ${target} 指不到`)
  }
})

test('技能说明：主文件只放每次都用得上的，闸门的细节不写回来', () => {
  assert.ok(main.length < 6000, `主文件 ${main.length} 字：闸门的细节写进 guide/ 里对应的文件`)
})

test('技能说明：JSON 例子都能解析，预算的例子真的过得了核对', async () => {
  for (const file of await readdir(join(ROOT, 'guide'))) {
    const text = await read(join(ROOT, 'guide', file))
    for (const [, block] of text.matchAll(/```json\n([\s\S]*?)```/gu)) {
      const body = block.trim().replace(/^"fixed":/u, '{"fixed":').replace(/\]$/u, match => (block.trim().startsWith('"fixed"') ? `${match}}` : match))
      assert.doesNotThrow(() => JSON.parse(body), `${file}：${block.slice(0, 80)}`)
    }
  }
  const budget = await read(skillGuide('budget'))
  const { data } = JSON.parse(/```json\n([\s\S]*?)```/u.exec(budget)[1])
  const items = [['F1', 'function', '测温湿度'], ['E2', 'electrical', 'USB 供电', '5V 500mA'], ['I1', 'interface', '串口输出']]
  const contract = { revision: 1, items: Object.fromEntries(items.map(([id, kind, text, value]) => [id, { id, kind, source: 'user', text, ...(value ? { value } : {}) }])), gates: {} }
  const result = await createBudgetRunner()({ projectDir: tmpdir(), contract, data: data.budget, check: true })
  assert.ok(result.checked, JSON.stringify(result.needs?.rejected ?? result))
})

test('run：第一次要数据和停下来时带上说明文件，被退回重交时不重复给', async (t) => {
  const dir = await project(t)
  const first = await runWish({ project_dir: dir, wish: '做一块板' })
  assert.equal(first.guide, skillGuide('intake'))
  const items = [{ id: 'F1', kind: 'function', source: 'user', text: '测温' }, { id: 'M1', kind: 'mechanical', role: 'board', source: 'user', text: '板子尺寸', value: '椭圆 50x30mm' }, { id: 'MF1', kind: 'manufacturing', role: 'layers', source: 'assumed', text: '层数', value: '2' }]
  assert.equal((await runWish({ project_dir: dir, wish: '做一块板', items: [] })).guide, undefined)
  const asked = await runWish({ project_dir: dir, wish: '做一块板', items })
  assert.equal(asked.state, 'needs_input')
  assert.equal(asked.guide, asked.warning === undefined ? undefined : skillGuide('intake'))

  const other = await project(t)
  await runWish({ project_dir: other, wish: '做一块板', items: [items[0], { ...items[1], value: '50x30mm' }, items[2]] })
  await answerWish({ project_dir: other, answers: [{ id: 'MF1' }], approved_by: '可以' })
  const runners = { budget: async ({ data }) => (data === undefined ? { needs: { instructions: '交预算' } } : data.bad ? { needs: { instructions: '交预算', rejected: ['不对'] } } : { status: 'fail', evidence: 'x', note: '不过' }) }
  assert.equal((await runWish({ project_dir: other, runners })).guide, skillGuide('budget'))
  assert.equal((await runWish({ project_dir: other, data: { budget: { bad: true } }, runners })).guide, undefined)
  assert.equal((await runWish({ project_dir: other, data: { budget: {} }, runners })).guide, skillGuide('budget'))
})
