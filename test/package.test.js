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
  required.push('skills/wishproof/pcb-layout.md')
  for (const file of await readdir(join(ROOT, 'skills/wishproof/guide'))) required.push(`skills/wishproof/guide/${file}`)
  // 语言文件必须在包根目录的 locale/ 下：宿主读 meta.detail 时直接读 locale/<语言>.json，不走 exports。
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  for (const locale of await readdir(join(ROOT, 'locale'))) {
    required.push(`locale/${locale}`)
    // 声明了详情文档就必须随包带上，文档里引用的图片也是（缺了宿主会报错，不会退回 README）。
    const detail = JSON.parse(await readFile(join(ROOT, 'locale', locale), 'utf8')).meta.detail
    if (detail === undefined) continue
    required.push(detail)
    const body = await readFile(join(ROOT, detail), 'utf8')
    assert.match(body.trim(), /^!\[[^\]]+\]\([^)]+\)$/u, `${detail} 只放一行图片`)
    for (const [, image] of body.matchAll(/!\[[^\]]*\]\(([^)]+)\)/gu)) required.push(posix(join(ROOT, dirname(detail), image)))
  }

  const missing = required.map(path => path.replace(/^\.\//u, '')).filter(path => !files.has(path))
  assert.deepEqual(missing, [], `npm 包缺少：${missing.join('、')}`)
})

test('详情页的预览图是自包含、无文字的 640×300 SVG', async () => {
  const svg = await readFile(join(ROOT, 'dsh-plugin', 'detail', 'preview.svg'), 'utf8')
  assert.match(svg, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="640" height="300" viewBox="0 0 640 300">/u)
  assert.doesNotMatch(svg, /<(text|foreignObject|script|style|image|animate)\b|href=|url\(|\son[a-z]+=/iu)
})
