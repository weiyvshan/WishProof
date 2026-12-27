// 文件锁：同一份文件“读出来、改、写回去”的过程一次只让一个进程做，免得两个会话互相盖掉。
// 锁是旁边的一个小文件，用独占方式新建，建成的就是占着的。占着的时间只有几毫秒，所以等不到多半是出了问题。
// 占着锁的进程中途退出时锁会留下：同一台机器上那个进程已经不在，或锁放得太久，就当它没人要了，清掉。
import { randomUUID } from 'node:crypto'
import { readFileSync, readlinkSync } from 'node:fs'
import { link, open, readFile, readdir, rename, stat, unlink } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'

const WAIT_MS = 15000
const STALE_MS = 10000 // 正常只占几毫秒；看不出进程死活（别的机器、写了一半的锁）时按这个算

const DENIED_MS = 1000 // 建不了锁、锁文件又不存在，超过这么久就是目录写不进去，不是有人占着

// 进程号只在同一个进程表里才有意义。WSL、共用主机名的容器和 Windows 的主机名一样，进程表不一样，
// 只认主机名会把还活着的当成退出了。所以把系统、启动标识、进程命名空间都算进来。
function processTable() {
  const read = work => { try { return work() } catch { return '' } }
  if (process.platform !== 'linux') return `${hostname()}/${process.platform}`
  return [hostname(), 'linux', read(() => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()), read(() => readlinkSync('/proc/self/ns/pid'))].join('/')
}
/** 写进锁里的“在哪台机器的哪个进程表里”。 */
export const PROCESS_TABLE = processTable()

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY']) // Windows 上杀毒、索引或别的读者正开着文件时会短暂出现
export const isTransient = error => TRANSIENT.has(error?.code)

/** Windows 上文件正被别的程序开着时，改名、删除会短暂失败：隔一会再试几次。 */
export async function retryBusy(work) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work()
    } catch (error) {
      if (!TRANSIENT.has(error.code) || attempt >= 9) throw error
      await sleep(10 * (attempt + 1))
    }
  }
}

/** 整份替换：先写到旁边的临时文件再改名，读的一方看不到写了一半的内容。临时文件的名字每次都不同。 */
export async function replaceFile(path, content, { ready = async () => {} } = {}) {
  const tmp = `${path}.${randomUUID().slice(0, 8)}.tmp`
  try {
    const file = await open(tmp, 'wx')
    try { await file.writeFile(content, 'utf8') } finally { await file.close() }
    await retryBusy(async () => { await ready(); await rename(tmp, path) })
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
}

/** 清掉写到一半被中断的进程留下的临时文件。只在占着锁时调用。 */
export async function sweepTemp(dir, pattern) {
  for (const name of await readdir(dir).catch(() => [])) {
    if (!pattern.test(name)) continue
    const info = await stat(join(dir, name)).catch(() => undefined)
    if (info !== undefined && Date.now() - info.mtimeMs > STALE_MS) await unlink(join(dir, name)).catch(() => {})
  }
}

const tokenOf = async path => JSON.parse(await readFile(path, 'utf8').catch(() => 'null') || 'null')

function running(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code !== 'ESRCH'
  }
}

/** 一个锁文件是哪一次建的：内容加修改时间。改名不影响它。 */
async function identity(path) {
  const info = await stat(path).catch(() => undefined)
  const text = info && await readFile(path, 'utf8').catch(() => undefined)
  return text === undefined ? undefined : { text, age: Date.now() - info.mtimeMs, id: `${text}@${info.mtimeMs}` }
}

/** 锁有没有人要：没人要时返回它的标识，还有人占着或已经没了返回 undefined。 */
async function abandoned(path) {
  const found = await identity(path)
  if (found === undefined) return undefined
  const { text, age, id } = found
  let owner
  try { owner = JSON.parse(text) } catch {}
  const dead = owner?.host === PROCESS_TABLE && Number.isInteger(owner.pid) && !running(owner.pid)
  return dead || age > STALE_MS ? id : undefined
}

/**
 * 只删标识对得上的那一个。看和删之间文件可能已经换成别人新建的，按路径直接删会误删：
 * 先改名拿到手（只有一个进程拿得到），看清是不是要删的，不是就放回去。
 */
async function take(path, id) {
  const mine = `${path}.${randomUUID().slice(0, 8)}.tmp`
  try {
    await retryBusy(() => rename(path, mine))
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  if ((await identity(mine))?.id !== id) await link(mine, path).catch(() => {})
  await retryBusy(() => unlink(mine)).catch(() => {})
}

async function create(path, content) {
  let file
  try {
    file = await open(path, 'wx')
  } catch (error) {
    if (error.code === 'EEXIST') return undefined
    // Windows 上刚删掉、还没真正消失的文件会报 EPERM；目录写不进去也是。由调用的一方看它持续多久。
    if (TRANSIENT.has(error.code)) return error
    throw error
  }
  try { await file.writeFile(content, 'utf8') } finally { await file.close() }
  return true
}

// 清掉没人要的锁。两个进程可能同时看中同一个旧锁：慢的那个再删，删掉的就是快的那个刚建的新锁。
// 所以清理本身也要排队，进去之后再看一遍是不是还是那个旧锁。
async function clear(path, seen) {
  const guard = `${path}.clear`
  if ((await create(guard, randomUUID())) !== true) {
    // 清到一半退出的进程会留下它，同样按放了多久清掉。
    const old = await identity(guard)
    if (old !== undefined && old.age > STALE_MS) await take(guard, old.id)
    return
  }
  const own = (await identity(guard))?.id
  try {
    // 动手之前再看一眼：清理权可能已经被别人当成旧的收走了。
    if ((await abandoned(path)) === seen && own !== undefined && (await identity(guard))?.id === own) await take(path, seen)
  } finally {
    if (own !== undefined && (await identity(guard))?.id === own) await retryBusy(() => unlink(guard)).catch(() => {})
  }
}

/**
 * 占着 path 这个锁做 work，做完放掉。work 收到一个 held()：写回之前调用，锁已经不是自己的就抛错
 * （进程被挂起太久，锁让别人清掉了）。目录要先建好。等不到时调用 busy() 取要抛的错误。
 */
export async function withLock(path, work, { waitMs = WAIT_MS, busy = () => new Error(`${path} 一直被占着`) } = {}) {
  const token = randomUUID()
  const content = JSON.stringify({ pid: process.pid, host: PROCESS_TABLE, token })
  const deadline = Date.now() + waitMs
  let deniedSince
  for (;;) {
    const got = await create(path, content)
    if (got === true) break
    if (got !== undefined && (await stat(path).catch(() => undefined)) === undefined) {
      deniedSince ??= Date.now()
      if (Date.now() - deniedSince > DENIED_MS) throw got
    } else deniedSince = undefined
    const seen = await abandoned(path)
    // 旧锁正被别的程序开着，一时清不掉：接着等，等不到再报。
    if (seen !== undefined) await clear(path, seen).catch((error) => { if (!isTransient(error)) throw error })
    if (Date.now() > deadline) throw busy()
    await sleep(5 + Math.random() * 20)
  }
  const mine = async () => (await tokenOf(path).catch(() => undefined))?.token === token
  try {
    return await work(async () => { if (!(await mine())) throw busy() })
  } finally {
    if (await mine()) await retryBusy(() => unlink(path)).catch(() => {})
  }
}
