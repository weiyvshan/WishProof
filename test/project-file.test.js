import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PROJECT_FILE_CODE, PROJECT_FILE_LIMIT, guarded } from '../src/eda-schematic.js'
import { saveProjectFile } from '../src/gates/schematic.js'

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 250, 251, 252])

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
