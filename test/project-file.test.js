import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PROJECT_FILE_CODE, PROJECT_FILE_LIMIT, guarded } from '../src/eda-schematic.js'
import { saveProjectFile } from '../src/gates/schematic.js'
import { zip } from '../src/kicad-source.js'
import { unzip } from '../src/manufacture.js'
import { removeAccount } from '../src/project-file.js'

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 250, 251, 252])

// 编造的账号。昵称里放上引号、花括号和中文，这些都不能让清理提前断开。
const ACCOUNT = { uuid: '0123456789abcdef0123456789abcdef', nickname: '测试"}{员', username: 'demo_user_01', avatar: '//example.com/avatar.png' }
const head = (docType, user) => `{"type":"DOCHEAD","ticket":1}||${JSON.stringify({ docType, client: 'c1', uuid: `${docType}-1`, editVersion: '4.1.140', user })}|`
const epru = (...users) => [head('SYMBOL', {}), '{"type":"TEXT","ticket":2}||{"value":"温湿度 25℃ \\"user\\":{\\"x\\":1}"}|', ...users.map((user, i) => head(i ? 'PCB' : 'SCH_PAGE', user)), ''].join('\n')
const IMAGE = Buffer.from([0, 255, 128, 10, 13, 200])
const project = text => zip([['IMAGE/', Buffer.alloc(0)], ['IMAGE/a.webp', IMAGE], ['project2.json', Buffer.from('{"title":"示例"}')], ['示例.epru', Buffer.from(text)]])
const contents = bytes => unzip(bytes, { directories: true }).map(({ name, data }) => [name, data.toString('latin1')])

/** 在假的编辑器里跑导出脚本，走和真脚本一样的超时保护。 */
function exportWith(getProjectFile) {
  const eda = { sys_FileManager: { getProjectFile } }
  return new AsyncFunction('eda', guarded(`${PROJECT_FILE_CODE}\nreturn await projectFile();`))(eda)
}

test('编辑器脚本把工程导出成 epro2，字节原样带回', async () => {
  const calls = []
  const out = await exportWith(async (...args) => {
    calls.push(args)
    return { size: ZIP.length, arrayBuffer: async () => ZIP.buffer.slice(ZIP.byteOffset, ZIP.byteOffset + ZIP.length) }
  })
  assert.deepEqual(calls, [['wishproof', undefined, 'epro2']])
  assert.deepEqual(Buffer.from(out.epro2, 'base64'), ZIP)
})

test('导不出工程文件时只带回原因，不抛错', async () => {
  assert.match((await exportWith(async () => { throw new Error('没有下载工程权限') })).epro2Error, /没有下载工程权限/u)
  assert.match((await exportWith(async () => undefined)).epro2Error, /没有返回工程文件/u)
  const big = await exportWith(async () => ({ size: PROJECT_FILE_LIMIT + 1, arrayBuffer: async () => assert.fail('太大的文件不该读') }))
  assert.match(big.epro2Error, /超过 24 MB/u)
  assert.equal(big.epro2, undefined)
})

test('工程文件按需求版本存到 wish 下', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-project-file-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const saved = await saveProjectFile(dir, 2, { epro2: ZIP.toString('base64') })
  assert.equal(saved.project_file, 'wish/project-r2.epro2')
  assert.match(saved.tail, /wish\/project-r2\.epro2/u)
  assert.deepEqual(await readFile(join(dir, 'wish', 'project-r2.epro2')), ZIP)
})

test('没带回工程文件或内容不对时不写文件，说明原因', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-project-file-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  assert.deepEqual(await saveProjectFile(dir, 1, {}), { tail: '' })
  const denied = await saveProjectFile(dir, 1, { epro2Error: '没有下载工程权限' })
  assert.equal(denied.project_file, undefined)
  assert.match(denied.tail, /没导出来（没有下载工程权限）/u)
  const garbage = await saveProjectFile(dir, 1, { epro2: Buffer.from('<html>').toString('base64') })
  assert.equal(garbage.project_file, undefined)
  assert.match(garbage.tail, /不是 epro2/u)
  assert.deepEqual(await readdir(dir), [])
})

test('有账号信息：只把 user 清空，其余内容一个字节不变', () => {
  const { bytes, warning } = removeAccount(project(epru(ACCOUNT, ACCOUNT)))
  assert.equal(warning, undefined)
  assert.deepEqual(contents(bytes), contents(project(epru({}, {}))))
  for (const value of Object.values(ACCOUNT)) assert.ok(!contents(bytes).some(([, text]) => text.includes(Buffer.from(JSON.stringify(value).slice(1, -1)).toString('latin1'))), value)
})

test('没有账号信息：原样返回，不重新打包', () => {
  const input = project(epru({}, {}))
  assert.deepEqual(removeAccount(input), { bytes: input })
})

test('文件损坏：原样返回并说明没清掉，不抛错', () => {
  const input = project(epru(ACCOUNT))
  const badSum = Buffer.from(input)
  badSum[badSum.lastIndexOf('IMAGE/a.webp') - 46 + 16] ^= 1
  for (const [broken, why] of [[input.subarray(0, input.length - 30), /不是 ZIP/u], [ZIP, /不是 ZIP/u], [badSum, /IMAGE\/a\.webp 的校验和不对/u]]) {
    const result = removeAccount(broken)
    assert.deepEqual(result.bytes, broken)
    assert.match(result.warning, /没有清掉/u)
    assert.match(result.warning, why)
  }
})

test('账号信息换了写法、清不掉时要说明', () => {
  const nested = removeAccount(project(epru({ ...ACCOUNT, team: { id: 1 } })))
  assert.match(nested.warning, /还有编辑器的账号信息/u)
  const elsewhere = removeAccount(project(`${epru(ACCOUNT)}{"type":"META"}||{"nickname":"测试员"}|\n`))
  assert.match(elsewhere.warning, /还有编辑器的账号信息/u)
  assert.ok(!contents(elsewhere.bytes).some(([, text]) => text.includes(ACCOUNT.username)), '认识的那部分照样清掉')
})

test('存工程文件时清掉账号信息；清不掉也照样存，说明里写清楚', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-project-file-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const saved = await saveProjectFile(dir, 1, { epro2: project(epru(ACCOUNT)).toString('base64') })
  assert.equal(saved.warning, undefined)
  assert.doesNotMatch(saved.tail, /账号/u)
  assert.deepEqual(contents(await readFile(join(dir, saved.project_file))), contents(project(epru({}))))

  const broken = await saveProjectFile(dir, 2, { epro2: ZIP.toString('base64') })
  assert.equal(broken.project_file, 'wish/project-r2.epro2')
  for (const text of [broken.tail, broken.warning]) assert.match(text, /project-r2\.epro2：.*账号信息.*没有清掉/u)
})
