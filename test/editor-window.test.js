import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { EdaError, dropProgramWindow, programWindow } from '../src/eda.js'
import { recover, usersWindow } from '../src/eda-schematic.js'

/** 假的 lceda-pro：记下每条命令，按 sessions 回答 session list，open 时开一个新会话。 */
function fakeCli(sessions) {
  const calls = []
  let next = 1
  const run = async args => {
    calls.push(args.join(' '))
    if (args[0] === 'session' && args[1] === 'list') return { ok: true, value: sessions }
    if (args[0] === 'session' && args[1] === 'close') {
      const hit = sessions.find(s => s.sessionId === args[3])
      if (hit) hit.status = 'closed'
      return { ok: true, value: {} }
    }
    if (args[0] === 'open') {
      const sessionId = `new${next++}`
      // 不写 --headless 时按 4.1.140 的默认：隐藏。
      const flag = args.indexOf('--headless')
      sessions.push({ sessionId, status: 'alive', origin: 'cli', headless: flag === -1 || args[flag + 1] !== 'false' })
      return { ok: true, value: { sessionId } }
    }
    return { ok: false, error: { message: 'unexpected' } }
  }
  return { run, calls }
}

async function home(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-home-'))
  const saved = process.env.WISHPROOF_HOME
  process.env.WISHPROOF_HOME = dir
  t.after(async () => {
    if (saved === undefined) delete process.env.WISHPROOF_HOME
    else process.env.WISHPROOF_HOME = saved
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

test('程序窗口：全程只开一个，活着就复用，不动用户的窗口', async (t) => {
  const dir = await home(t)
  const { run, calls } = fakeCli([{ sessionId: 'user1', status: 'alive', origin: 'user', title: '某工程 | 嘉立创EDA' }])
  const first = await programWindow({ headless: false, run })
  const second = await programWindow({ headless: false, run })
  assert.equal(first, second)
  assert.equal(calls.filter(c => c.startsWith('open')).length, 1, '第二次复用，不再开窗口')
  assert.ok(!calls.some(c => c.includes('user1')), '不碰用户的窗口')
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'editor.json'), 'utf8')), { current: first, opened: [first] })
})

test('程序窗口：登记的窗口没了或可见/隐藏不对时，先用 --destroy 关掉自己开过的窗口再开新的', async (t) => {
  await home(t)
  const sessions = []
  const { run, calls } = fakeCli(sessions)
  const visible = await programWindow({ headless: false, run })
  const hidden = await programWindow({ headless: true, run })
  assert.notEqual(visible, hidden)
  assert.ok(calls.includes(`session close --session ${visible} --destroy true`), '换成隐藏窗口前把可见的关掉')
  assert.equal(sessions.filter(s => s.status === 'alive').length, 1, '始终只有一个程序窗口')

  // 会话被结束、窗口可能还在（session close 不加 --destroy 时就是这样）：重开前仍按登记去 destroy 一次。
  sessions.find(s => s.sessionId === hidden).status = 'closed'
  const again = await programWindow({ headless: true, run })
  assert.ok(calls.includes(`session close --session ${hidden} --destroy true`))
  assert.notEqual(again, hidden)
})

test('程序窗口：卡住时关掉，下次重开；不是自己登记的会话不关', async (t) => {
  await home(t)
  const { run, calls } = fakeCli([{ sessionId: 'other', status: 'alive', origin: 'cli' }])
  const id = await programWindow({ headless: true, run })
  assert.equal(await dropProgramWindow('other', { run }), false)
  assert.ok(!calls.some(c => c.includes('other')))
  assert.equal(await dropProgramWindow(id, { run }), true)
  const next = await programWindow({ headless: true, run })
  assert.notEqual(next, id)
})

test('用户开着这个工程的窗口：接手它；同名的别的工程、关掉的、程序开的都不算；开了两个的分不清就停', async () => {
  const record = { projectUuid: 'u1', projectName: 'wishproof-x' }
  const at = (sessionId, more = {}) => ({ sessionId, status: 'alive', origin: 'user', title: 'wishproof-x | 嘉立创EDA', ...more })
  const find = (sessions, uuid = 'u1') => usersWindow(record, sessions, async () => ({ uuid }))
  assert.equal(await find([at('a')]), 'a')
  assert.equal(await find([at('a')], 'u2'), undefined)
  assert.equal(await find([at('a', { origin: 'cli' }), at('b', { status: 'closed' }), at('c', { title: 'wishproof-x2 | 嘉立创EDA' }), at('d', { title: null })]), undefined)
  await assert.rejects(find([at('a'), at('b')]), /同时开在你的 2 个编辑器窗口里/u)
  await assert.rejects(usersWindow(record, [at('a')], async () => { throw new EdaError('timed out') }), /没有回应.*提示框/u)
  assert.equal(await usersWindow(undefined, [at('a')]), undefined, '还没建工程的不找')
})

test('卡在用户的窗口里：不替他关，请他自己关', async (t) => {
  await home(t)
  assert.match(await recover({ sessionId: 'user1', user: true }, '编辑器 60 秒没有响应'), /卡在你自己的窗口里，程序不替你关/u)
  assert.equal(await recover({ sessionId: 'user1', user: true }, '别的错'), '别的错')
})
