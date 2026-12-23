import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { dropProgramWindow, programWindow } from '../src/eda.js'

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
