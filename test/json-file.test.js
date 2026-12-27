import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ensureProject } from '../src/eda-schematic.js'
import { readBudget } from '../src/gates/budget.js'
import { readJson, writeWish } from '../src/json-file.js'

async function folder(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-json-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'wish'))
  return dir
}

test('读 JSON：只有文件不存在才算没有；读不了、内容坏了都报出来，写明是哪个文件', async (t) => {
  const dir = await folder(t)
  assert.equal(await readJson(dir, 'wish/a.json'), undefined)
  assert.equal(await readJson(join(dir, '没有的目录'), 'wish/a.json'), undefined)
  await writeWish(dir, 'a.json', { x: 1 })
  assert.deepEqual(await readJson(dir, 'wish/a.json'), { x: 1 })
  await writeFile(join(dir, 'wish', 'a.json'), '{"x":')
  await assert.rejects(readJson(dir, 'wish/a.json'), { code: 'BAD_FILE', message: /a\.json 不是能读的 JSON/u })
  await mkdir(join(dir, 'wish', 'b.json'))
  await assert.rejects(readJson(dir, 'wish/b.json'), { code: 'BAD_FILE', message: /b\.json 读不了/u })
})

test('写 wish 下的文件：目录没有就建，文字照原样写', async (t) => {
  const dir = join(await folder(t), 'new')
  await writeWish(dir, 'a.md', '# 标题\n')
  assert.equal(await readFile(join(dir, 'wish', 'a.md'), 'utf8'), '# 标题\n')
})

test('工程记录坏了要停下：当成没有的话会另建一个编辑器工程', async (t) => {
  const dir = await folder(t)
  await writeFile(join(dir, 'wish', 'eda.json'), '{坏了')
  await assert.rejects(ensureProject(dir), { code: 'BAD_FILE' })
  await writeFile(join(dir, 'wish', 'budget.json'), '')
  await assert.rejects(readBudget(dir), { code: 'BAD_FILE' })
})

test('读 JSON 文件的写法只有一份', async () => {
  const src = new URL('../src/', import.meta.url)
  for (const file of (await readdir(src, { recursive: true })).filter(name => name.endsWith('.js') && name !== 'json-file.js')) {
    const text = await readFile(new URL(file.replaceAll('\\', '/'), src), 'utf8')
    assert.doesNotMatch(text, /(?:function|const) (?:readJson|writeWish)\b/u, `${file} 又写了一份`)
  }
})
