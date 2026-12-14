import assert from 'node:assert/strict'
import { execSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { BINARY_EXTENSIONS, EXTENSIONS, bytesOf, fileNameOf } from '../dsh-plugin/client/address.js'

const ROOT = fileURLToPath(new URL('../', import.meta.url))

test('从宿主的资源地址取出解码后的文件名', () => {
  assert.equal(fileNameOf('dsh-resource://file/session/s1/wish/board.epro2'), 'board.epro2')
  assert.equal(fileNameOf('dsh-resource://file/session/s1/D%3A%5Cproj%5Cwish%5C%E5%91%BC%E5%90%B8%E7%81%AF.epcb2'), '呼吸灯.epcb2')
  assert.equal(fileNameOf('dsh-resource://file/session/s1/a%2Fb%2FP1.esch2?x=1#L3'), 'P1.esch2')
  assert.equal(fileNameOf('dsh-resource://file/session/s1/bad%E0%A4%A.esch2'), 'bad%E0%A4%A.esch2')
})

test('只把完整内容交给查看器', () => {
  const data = new Uint8Array([1, 2, 3])
  assert.equal(bytesOf({ kind: 'bytes', data }), data)
  assert.deepEqual(bytesOf({ kind: 'text', text: 'ab', eof: true }), new Uint8Array([97, 98]))
  assert.equal(bytesOf({ kind: 'text', text: 'ab', eof: false }), undefined)
  assert.equal(bytesOf({ kind: 'renderer' }), undefined)
})

test('二进制后缀都在认领的后缀里', () => {
  for (const ext of BINARY_EXTENSIONS) assert.ok(EXTENSIONS.includes(ext), ext)
  assert.ok(!EXTENSIONS.includes('eprj3'), '.eprj3 只是文件夹工程的索引，单个文件打不开')
})

test('客户端产物按宿主的模块格式登记，随包发布，只向宿主要 react', async () => {
  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.dsh.client.platform, 'web')
  const entry = pkg.exports['./client'].replace(/^\.\//u, '')
  const [packed] = JSON.parse(execSync('npm pack --dry-run --json --ignore-scripts', { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))
  const files = new Set(packed.files.map(f => f.path))
  assert.ok(files.has(entry), `npm 包缺少 ${entry}`)
  assert.ok(files.has('dsh-plugin/client.LICENSES.txt'), 'npm 包缺少打进产物的第三方代码的许可证')

  const source = await readFile(join(ROOT, entry), 'utf8')
  const code = source.replace(/^\/\*![\s\S]*?\*\/\s*/u, '')
  // 模块 id 必须等于包名，宿主靠它把工厂和包对上
  assert.ok(code.startsWith(`window.__ModuleLoader__.load({id:${JSON.stringify(pkg.name)},factory:require=>{`))
  const requested = new Set([...code.matchAll(/\brequire\("([^"]+)"\)/gu)].map(match => match[1]))
  assert.deepEqual([...requested], ['react'])
  // 查看器原本会在 window 上拦截文件拖放、改 html/body 的样式，打包时必须去掉
  assert.doesNotMatch(code, /addEventListener\("(?:dragover|drop)"/u)
  assert.doesNotMatch(code, /html,body\{|#app\{/u)
})

test('客户端产物求值时只登记工厂，不执行查看器代码', async () => {
  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
  const source = await readFile(join(ROOT, pkg.exports['./client']), 'utf8')
  let loaded
  // 工厂要到浏览器里才能执行（查看器的库会探测 DOM），这里只确认登记这一步在没有 DOM 时也不报错
  const fakeWindow = { __ModuleLoader__: { load: module => { loaded = module } } }
  new Function('window', source)(fakeWindow)
  assert.equal(loaded.id, pkg.name)
  assert.equal(typeof loaded.factory, 'function')
})
