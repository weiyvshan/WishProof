// 模块库：扫描、批准、停用。
//
// 库里只有批准过的模块，改动一律在草稿目录里做，批准时整个换进库里。批准绑定内容摘要：
// 图、数据、定料、网表核对都要是同一份内容，之后改了一个字都对不上，要重新批准。
import { createHash } from 'node:crypto'
import { cp, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LedgerError } from './ledger.js'
import { checkModule, moduleDigest } from './library.js'
import { bindingDigest, readBinding } from './module-bind.js'
import { bad, compareSource, readJson, readNetlist } from './module-cut.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
/** 公开的和私有的模块库。私有的不提交。 */
export const LIBRARIES = [{ dir: join(ROOT, 'library'), private: false }, { dir: join(ROOT, 'library-private'), private: true }]
const FILES = ['module.json', 'drawing.json', 'drawn.json', 'binding.json', 'schematic.png', 'module.md', 'LICENSE']
export const fileDigest = async file => createHash('sha256').update(await readFile(file)).digest('hex')
const optional = file => readJson(file).catch((error) => { if (error.code === 'BAD_MODULE' && /找不到/u.test(error.message)) return undefined; throw error })
const save = (file, data) => writeFile(file, `${JSON.stringify(data, null, 2)}\n`)
const today = now => [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(part => String(part).padStart(2, '0')).join('-')

/** 真实的路径：盘符大小写、目录联接不同的写法指的是同一处。还不存在的照原样。 */
const real = async (path) => { const full = resolve(path); return realpath(full).catch((error) => { if (error.code === 'ENOENT') return full; throw error }) }

/** 正式原理图、定料和截图是不是同一次画出来的：返回问题。 */
async function checkDrawn(folder, data, drawing, binding, drawn) {
  const problems = []
  if (binding === undefined) problems.push('还没有定料：wishproof module bind')
  else if (binding.stale) problems.push('定料以后器件或连接改过，要重新定料')
  if (drawing === undefined || drawn === undefined) return [...problems, '还没有画正式原理图：wishproof module draw']
  if (drawn.module !== moduleDigest(data, drawing)) problems.push('画图以后内容改过，要重新画')
  else if (binding !== undefined && drawn.binding !== bindingDigest(binding)) problems.push('画图以后换过料，要重新画')
  const image = await fileDigest(join(folder, 'schematic.png')).catch(() => undefined)
  if (image === undefined) problems.push('没有原理图截图 schematic.png，没法审')
  else if (image !== drawn.image) problems.push('schematic.png 不是那次画出来的')
  return problems
}

/**
 * 扫一遍模块库。坏掉的模块不影响别的，列在 skipped 里。
 * @returns {Promise<{modules: {id, dir, private, data, drawing, binding}[], skipped: {dir, why}[]}>}
 */
export async function scanLibrary(libraries = LIBRARIES) {
  const modules = []
  const skipped = []
  for (const { dir, private: hidden } of libraries) {
    const names = await readdir(dir, { withFileTypes: true }).catch((error) => { if (error.code === 'ENOENT') return []; throw error })
    for (const { name } of names.filter(item => item.isDirectory() && !item.name.startsWith('_')).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const folder = join(dir, name)
      try {
        const data = await readJson(join(folder, 'module.json'))
        const drawing = await optional(join(folder, 'drawing.json'))
        const { errors } = checkModule(data, { folder: name, drawing })
        if (errors.length > 0) { skipped.push({ dir: folder, why: errors.join('；') }); continue }
        const binding = await readBinding(folder, data)
        const broken = await checkDrawn(folder, data, drawing, binding, await optional(join(folder, 'drawn.json')))
        if (broken.length > 0) { skipped.push({ dir: folder, why: `批准以后改过：${broken.join('；')}` }); continue }
        if (modules.some(item => item.id === data.id)) { skipped.push({ dir: folder, why: `和另一个库里的 ${data.id} 重名` }); continue }
        modules.push({ id: data.id, dir: folder, private: hidden === true, data, drawing, binding })
      } catch (error) {
        skipped.push({ dir: folder, why: error.message })
      }
    }
  }
  return { modules, skipped }
}

/** 按草稿查：以前批准、停用过的记录不影响。 */
const asDraft = ({ approval: _approval, retired: _retired, ...data }) => ({ ...data, status: 'draft' })

/** 批准之前要齐的：内容没有缺口，正式原理图是照这份内容画的、网表核对过，开源来源能对回原网表。返回缺什么。 */
export async function readyToApprove({ dir, from }) {
  const folder = resolve(dir)
  const problems = []
  const data = await readJson(join(folder, 'module.json'))
  const drawing = await optional(join(folder, 'drawing.json'))
  const drawn = await optional(join(folder, 'drawn.json'))
  const { errors, gaps } = checkModule(asDraft(data), { folder: basename(folder), drawing })
  problems.push(...errors, ...gaps)
  // 只在批准时要求：以前批准的没有这一项，不能因此读不通过。
  if (data.card?.category === '传感器' && data.card.measures === undefined) problems.push('传感器没有写测什么：card.measures')
  if (errors.length > 0) return { data, drawing, problems }
  const binding = await readBinding(folder, data)
  problems.push(...await checkDrawn(folder, data, drawing, binding, drawn))
  if (data.sources.find(source => source.role === 'primary')?.type === 'project') {
    if (await readFile(join(folder, 'LICENSE')).catch(() => undefined) === undefined) problems.push('缺来源工程的许可证原文 LICENSE')
    if (from === undefined) problems.push('没有给 --from，没法逐脚对回原工程的网表')
    else problems.push(...compareSource(asDraft(data), await readNetlist(from)).differences)
  }
  return { data, drawing, binding, problems }
}

/**
 * 批准一个草稿，换进模块库。
 * @param {{dir: string, words: string, by?: string, delegated?: boolean, from?: string, private?: boolean}} options
 *   words 是用户同意的原话；delegated 表示用户授权别人代审，words 写授权的原话，by 写代审的是谁
 */
export async function approveModule({ dir, words, by = '用户', delegated = false, from, private: hidden = false }, { libraries = LIBRARIES, now = new Date() } = {}) {
  if (typeof words !== 'string' || words.trim() === '') throw new LedgerError('BAD_ARGS', '缺少 --words：用户同意的原话')
  if (typeof by !== 'string' || by.trim() === '') throw new LedgerError('BAD_ARGS', '--delegate 要写代审的是谁')
  const folder = await real(dir)
  const target = libraries.find(item => item.private === hidden)
  const homes = await Promise.all(libraries.map(item => real(item.dir)))
  const inside = homes.includes(resolve(folder, '..'))
  const approval = data => ({ by, words: words.trim(), at: today(now), sha256: data, ...(delegated ? { delegated: true } : {}) })
  if (inside) {
    // 代审通过、已经在库里的，用户看过以后补上自己的确认。内容要和代审时一样。
    const data = await readJson(join(folder, 'module.json'))
    const drawing = await optional(join(folder, 'drawing.json'))
    const { errors } = checkModule(data, { folder: basename(folder), drawing })
    errors.push(...await checkDrawn(folder, data, drawing, await readBinding(folder, data), await optional(join(folder, 'drawn.json'))))
    if (errors.length > 0) throw bad(`${data.id} 现在就有错：${errors.join('；')}`)
    if (data.status !== 'usable' || data.approval.delegated !== true) throw bad(`${data.id} 不是等你确认的状态`)
    if (delegated) throw bad(`${data.id} 已经代审过了，要用户自己确认`)
    await save(join(folder, 'module.json'), { ...data, approval: approval(data.approval.sha256) })
    return { state: 'confirmed', id: data.id, dir: folder }
  }
  const { data, drawing, binding, problems } = await readyToApprove({ dir: folder, from })
  if (problems.length > 0) return { state: 'rejected', problems }
  const { modules, skipped } = await scanLibrary(libraries)
  const old = modules.find(item => item.id === data.id)
  const damaged = skipped.find(item => basename(item.dir) === data.id)
  if (damaged) return { state: 'rejected', problems: [`库里已有的 ${damaged.dir} 读不通过，不知道是第几版，先把它修好或移走：${damaged.why}`] }
  const digest = moduleDigest(data, drawing)
  if (old !== undefined && (moduleDigest(old.data, old.drawing) !== digest || bindingDigest(old.binding) !== bindingDigest(binding)) && data.version !== old.data.version + 1) return { state: 'rejected', problems: [`库里已有 ${data.id} 第 ${old.data.version} 版，内容或用料不同：version 要写成 ${old.data.version + 1}`] }
  if (old !== undefined && resolve(old.dir) !== resolve(target.dir, data.id)) return { state: 'rejected', problems: [`${data.id} 在 ${old.dir} 里，不能再放进另一个库`] }

  // 先在旁边拼好，再整个换进去：中途失败不会留下半个模块。
  const place = join(target.dir, data.id)
  const fresh = join(target.dir, `_new-${data.id}`)
  await rm(fresh, { recursive: true, force: true })
  await mkdir(fresh, { recursive: true })
  for (const name of FILES) await cp(join(folder, name), join(fresh, name)).catch((error) => { if (error.code !== 'ENOENT') throw error })
  await save(join(fresh, 'module.json'), { ...asDraft(data), status: 'usable', approval: approval(digest) })
  // 旧的先挪开再换：有程序开着里面的文件时，挪不动就整个停下，不会删掉一半。
  const aside = join(target.dir, `_old-${data.id}`)
  await rm(aside, { recursive: true, force: true })
  try {
    await rename(place, aside).catch((error) => { if (error.code !== 'ENOENT') throw error })
    await rename(fresh, place).catch(async (error) => { await rename(aside, place).catch(() => {}); throw error })
  } catch (error) {
    if (!['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error
    throw bad(`换不进 ${place}：有程序正开着这个文件夹或里面的文件，关掉再试。库里原来的那版没有动`)
  }
  await rm(aside, { recursive: true, force: true })
  await rm(folder, { recursive: true, force: true })
  return { state: 'approved', id: data.id, version: data.version, dir: place, ...(delegated ? { note: '代审通过，等用户确认' } : {}) }
}

/** 把库里的模块拷成草稿，版本加一，去掉批准和停用的记录。改好后重新定料、画图、批准，才换掉库里的。 */
export async function editModule({ id, out = join(ROOT, 'library-draft') }, { libraries = LIBRARIES } = {}) {
  const { modules, skipped } = await scanLibrary(libraries)
  const found = modules.find(item => item.id === id)
  const broken = skipped.find(item => basename(item.dir) === id)
  if (found === undefined) throw bad(broken ? `${broken.dir} 读不通过：${broken.why}` : `库里没有 ${id}`)
  const dir = join(resolve(out), id)
  if (await readdir(dir).then(() => true, () => false)) throw bad(`${dir} 已经有一份草稿了，先处理它`)
  await mkdir(resolve(out), { recursive: true })
  await cp(found.dir, dir, { recursive: true })
  await save(join(dir, 'module.json'), { ...asDraft(found.data), version: found.data.version + 1 })
  return { state: 'draft', id, version: found.data.version + 1, dir, note: '改完在 changes 里写明改了什么、为什么，再依次 bind、draw、approve' }
}

/** 停用库里的一个模块：不再被选用，用过它的工程下次 run 时会提醒。 */
export async function retireModule({ id, reason }, { libraries = LIBRARIES, now = new Date() } = {}) {
  if (typeof reason !== 'string' || reason.trim() === '') throw new LedgerError('BAD_ARGS', '缺少 --reason：停用原因')
  const found = (await scanLibrary(libraries)).modules.find(item => item.id === id)
  if (found === undefined) throw bad(`库里没有 ${id}`)
  if (found.data.status === 'retired') throw bad(`${id} 已经停用：${found.data.retired.reason}`)
  await save(join(found.dir, 'module.json'), { ...found.data, status: 'retired', retired: { reason: reason.trim(), at: today(now) } })
  return { state: 'retired', id, dir: found.dir }
}

/** 库里有哪些模块，给人看的一行一个。 */
export async function listModules(libraries = LIBRARIES) {
  const { modules, skipped } = await scanLibrary(libraries)
  return {
    modules: modules.map(({ id, data, private: hidden }) => ({ id, version: data.version, category: data.card.category, function: data.card.function, status: data.status, trust: data.trust, ...(hidden ? { private: true } : {}), ...(data.approval?.delegated ? { waiting: '代审通过，等用户确认' } : {}) })),
    skipped,
  }
}
