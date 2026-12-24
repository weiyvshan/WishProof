import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { LICENSES } from '../src/library.js'
import { scanLibrary } from '../src/module-store.js'

const dir = fileURLToPath(new URL('../library', import.meta.url))

test('公开库里的模块都读得通过：内容、定料、画法、截图是批准的那一份', async () => {
  const { modules, skipped } = await scanLibrary([{ dir, private: false }])
  assert.deepEqual(skipped, [])
  assert.ok(modules.length > 0)
  for (const { id, dir: folder, data, binding } of modules) {
    assert.notEqual(data.status, 'draft', id)
    assert.deepEqual(binding.parts.map(part => part.ref).sort(), data.parts.filter(part => !part.dnp || binding.parts.some(item => item.ref === part.ref)).map(part => part.ref).sort(), `${id} 每个器件都定了料`)
    for (const source of data.sources.filter(item => item.type === 'project')) {
      assert.ok(LICENSES.includes(source.license), id)
      assert.ok((await readFile(join(folder, 'LICENSE'), 'utf8')).length > 500, `${id} 带许可证原文`)
    }
    for (const name of ['module.json', 'binding.json', 'module.md']) assert.doesNotMatch(await readFile(join(folder, name), 'utf8'), /[A-Z]:[\\/]|\/home\/|\/Users\//u, `${id}/${name} 不带本机路径`)
  }
})
