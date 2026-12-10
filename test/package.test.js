import assert from 'node:assert/strict'
import { execSync } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const posix = path => relative(ROOT, path).replaceAll('\\', '/')

/** 从入口出发，沿相对路径的 import 收集插件运行时要用到的全部文件。 */
async function runtimeFiles(entry) {
  const seen = new Set()
  async function visit(file) {
    if (seen.has(file)) return
    seen.add(file)
    const source = await readFile(file, 'utf8')
    for (const [, spec] of source.matchAll(/(?:from|import\()\s*'(\.{1,2}\/[^']+)'/gu)) {
      await visit(join(dirname(file), spec))
    }
  }
  await visit(entry)
  return [...seen].map(posix)
}

test('npm 包带齐插件入口依赖的源码、技能和清单里声明的文件', async () => {
  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
  const [packed] = JSON.parse(execSync('npm pack --dry-run --json --ignore-scripts', { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))
  const files = new Set(packed.files.map(f => f.path))

  const required = await runtimeFiles(join(ROOT, pkg.exports['.']))
  for (const dir of await readdir(join(ROOT, 'skills'), { withFileTypes: true })) {
    if (dir.isDirectory()) required.push(`skills/${dir.name}/SKILL.md`)
  }
  required.push('skills/wishproof/schematic-style.md')
  required.push(pkg.dsh.bundle.patch, pkg.exports['./icon'], pkg.bin.wishproof)
  for (const locale of await readdir(join(ROOT, 'dsh-plugin', 'locale'))) required.push(`dsh-plugin/locale/${locale}`)

  const missing = required.map(path => path.replace(/^\.\//u, '')).filter(path => !files.has(path))
  assert.deepEqual(missing, [], `npm 包缺少：${missing.join('、')}`)
})
