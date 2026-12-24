// 给人看的审核页：原理图按模块涂色，点器件看归属和理由，要用户定的事单独列出来。
// 一个 HTML 文件，双击就能开，不联网；里面有别人的原理图，和分配表放在一起，不提交。
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { drawSheets } from './kicad-draw.js'
import { samePart } from './kicad-import.js'
import { sheetLocator, localSource } from './kicad-source.js'
import { placedSymbols } from './kicad.js'
import { LedgerError } from './ledger.js'
import { checkModule, STAGE_NAMES } from './library.js'
import { bindingDigest, circuitDigest, readBinding, renumbered } from './module-bind.js'
import { homeArea, readJson, readNetlist } from './module-cut.js'
import { checkPlan, readPlan, reviewOf } from './module-plan.js'
import { LIBRARIES } from './module-store.js'

const PAGE = new URL('./module-review.html', import.meta.url)
const squash = text => text.toUpperCase().replace(/[^A-Z0-9]/gu, '')
const ROLE = { power_in: '电源输入', power_out: '电源输出', ground: '地', signal_in: '信号输入', signal_out: '信号输出', signal_bidir: '信号双向', open_drain: '开漏输出', passive: '其他' }

const linkTo = (target, file) => relative(dirname(target), file).replaceAll('\\', '/').split('/').map(encodeURIComponent).join('/')

/** 库里已有的旧版：改了什么要让人一眼看出来。看的就是库里那份，或库里没有时是 undefined。 */
async function inLibrary(folder, data, binding, libraries) {
  for (const { dir } of libraries) {
    const old = join(dir, String(data.id))
    if (data.id === undefined || resolve(old) === resolve(folder)) continue
    const found = await readFile(join(old, 'module.json'), 'utf8').then(JSON.parse).catch(() => undefined)
    if (found === undefined) continue
    const bound = await readBinding(old, found).catch(() => undefined)
    return {
      version: found.version,
      changes: found.changes.length,
      same: circuitDigest(found) === circuitDigest(data) && bound !== undefined && binding !== undefined && bindingDigest(bound) === bindingDigest(binding),
      notes: new Set(found.card.notes.map(note => note.text)),
      needs: new Set(found.ports.flatMap(port => (port.needs ?? []).map(need => `${port.net}：${need}`))),
    }
  }
  return undefined
}

/** 切好的模块里给人看的部分；没有时是 undefined。 */
async function readDraft(folder, netlist, target, libraries = []) {
  const data = await readFile(join(folder, 'module.json'), 'utf8').then(JSON.parse, (error) => { if (error.code === 'ENOENT') return undefined; throw error })
  if (data === undefined) return undefined
  const mine = new Set(data.parts.map(part => part.source_ref))
  const outside = net => netlist.parts.filter(part => !mine.has(part.ref) && part.pins.some(pin => pin.net === net)).map(part => part.ref)
  const { errors, gaps } = checkModule({ ...data, status: 'draft' })
  const binding = await readBinding(folder, data)
  const before = await inLibrary(folder, data, binding, libraries)
  const image = join(folder, 'schematic.png')
  const drawn = await readFile(join(folder, 'drawn.json')).then(() => true, () => false)
  const origin = new Map(data.parts.map(part => [part.ref, part.source_ref ?? part.ref]))
  return {
    status: data.status,
    ...(data.approval ? { approval: { by: data.approval.by, at: data.approval.at, delegated: data.approval.delegated === true } } : {}),
    // 图画好了、还没经用户自己批准的，要问入不入库：分配审过不算，那时还没有图。
    waiting: drawn && (data.approval === undefined || data.approval.delegated === true),
    // 图嵌进页面，单独拿走这个文件也看得到；点开看的是原文件。
    ...(drawn ? { image: linkTo(target, image), picture: `data:image/png;base64,${(await readFile(image)).toString('base64')}` } : {}),
    ...(before ? { update: { from: before.version, to: data.version, same: before.same, why: data.changes.slice(before.changes).map(change => change.what) } } : {}),
    changes: data.changes.slice(1).map(change => `${change.what}（${change.why}）`),
    ...(binding && !binding.stale ? { bound: Object.fromEntries(binding.parts.map(part => [origin.get(part.ref), `${part.lcsc} ${part.mpn}`])), swapped: renumbered(binding.parts).map(({ ref, map }) => ({ ref, map, why: binding.parts.find(part => part.ref === ref).pins_why ?? '' })) } : {}),
    ports: data.ports.map((port) => {
      const refs = outside(data.nets.find(net => net.name === port.net)?.source_net)
      return { net: port.net, role: ROLE[port.role], outside: port.role === 'ground' || refs.length === 0 ? '' : `原图接 ${refs.slice(0, 6).join('、')}${refs.length > 6 ? ' 等' : ''}` }
    }),
    notes: data.card.notes.map((note) => {
      const cite = note.cite?.[0]
      const source = cite && data.sources?.find(item => item.id === cite.source)
      // 页面上的手册只有核心芯片那一本；出自别的资料的写出名字，不给能点的页码。
      const other = source?.mpn !== undefined && source.mpn !== data.parts.find(part => part.ref === data.card.core)?.mpn
      return { text: note.text, ...(other ? { from: `${source.title ?? source.mpn} 第 ${cite.page} 页` } : { page: cite?.page }), ...(note.stage ? { stage: note.stage.map(item => STAGE_NAMES[item]).join('、') } : {}), ...(before && !before.notes.has(note.text) ? { fresh: true } : {}) }
    }),
    ...(before ? { needs: data.ports.flatMap(port => (port.needs ?? []).map(need => `${port.net}：${need}`)).filter(need => !before.needs.has(need)) } : {}),
    gaps: [...errors, ...gaps],
  }
}

/** 页面要的全部数据。 */
export function reviewData({ netlist, plan, drafts, sheets, books = [], modules = new Map() }) {
  const { problems, disagreements } = checkPlan(netlist, plan, drafts)
  const values = Object.fromEntries(netlist.parts.map(part => [part.ref, part.value]))
  const owner = new Map([...plan.modules.flatMap(module => module.parts.map(part => [part.ref, { ...part, module: module.id }])), ...plan.left.map(part => [part.ref, part])])
  const keyed = books.map(file => ({ file, name: file.split('/').at(-1).replace(/\.pdf$/iu, ''), keys: [squash(file.split('/').at(-1).replace(/\.pdf$/iu, ''))] }))
  /** 模块的手册：按核心芯片的数值栏对文件名。 */
  const bookOf = module => module?.core && keyed.find(book => samePart(values[module.core] ?? '', book.name))?.file
  for (const module of plan.modules) if (module.category === '主控') for (const book of keyed) if (book.file === bookOf(module)) book.main = true
  const said = (topic) => { const review = reviewOf(plan, topic); return review && { words: review.words, at: review.at, stale: review.stale === true, ...(review.delegated ? { delegated: true } : {}) } }
  const { source } = netlist
  return {
    title: source.name,
    key: `${source.commit ?? ''}:${source.project ?? source.name}`,
    count: netlist.parts.length,
    values,
    books: keyed,
    problems,
    disagreements: disagreements.map(({ ref, settled }) => ({ ref, settled })),
    modules: plan.modules.map((module) => {
      const refs = new Set(module.parts.map(part => part.ref))
      const area = homeArea(netlist, refs, module.core)
      return {
        id: module.id,
        short: `${module.category} ${module.core ? values[module.core] || module.core : module.id.split('-').slice(1).join('-').toUpperCase()}`,
        function: module.function,
        core: module.core,
        book: bookOf(module),
        parts: module.parts.map(({ ref, why }) => ({ ref, why })),
        // 只列原作者画在同一块里的：接在同一条电源上的太多，全列出来反而看不过来。
        near: (area?.refs ?? []).filter(ref => !refs.has(ref) && owner.has(ref)).map((ref) => { const mine = owner.get(ref); return { ref, why: mine.module ? `归 ${mine.module}。${mine.why}` : mine.why } }),
        draft: modules.get(module.id),
        review: said(module.id),
      }
    }),
    left: plan.left.map(({ ref, why }) => ({ ref, why })),
    leftReview: said('left'),
    questions: (plan.questions ?? []).map((question) => { const id = question.refs.map(ref => owner.get(ref)?.module).find(Boolean); return { ...question, review: said(question.ask), module: id, book: bookOf(plan.modules.find(module => module.id === id)) } }),
    sheets,
  }
}

/** 数据写进页面。JSON 放在 script 标签里，里面的 < 要换掉，免得提前结束标签。 */
export const fillPage = (page, data) => page.replace('__DATA__', () => JSON.stringify(data).replaceAll('<', '\\u003c'))

/**
 * 生成审核页，默认放在分配表旁边。
 * @param {{from: string, plan: string, library?: string, out?: string}} options from 是 wishproof kicad 的结果目录；library 是放草稿的目录
 */
export async function reviewModules({ from, plan: file, library = 'library-draft', out }, { libraries = LIBRARIES } = {}) {
  if (file === undefined) throw new LedgerError('BAD_ARGS', '缺少 --plan（分配表定稿）')
  const netlist = await readNetlist(from)
  const { plan, drafts } = await readPlan(file)
  const target = resolve(out ?? join(dirname(resolve(file)), 'review.html'))
  const { name } = (await readJson(join(resolve(from), 'import.json'))).source
  const source = await localSource(join(resolve(from), 'source'), { project: name })
  const files = new Map(source.files.filter(([item]) => item.endsWith('.kicad_sch')).map(([item, data]) => [item, data.toString('utf8')]))
  const sheets = drawSheets(files, placedSymbols(files, source.roots, { project: name, locate: sheetLocator(source.files) }))
  const books = (await readdir(join(resolve(from), 'datasheets')).catch(() => [])).filter(item => /\.pdf$/iu.test(item))
    .map(item => linkTo(target, join(resolve(from), 'datasheets', item)))
  const modules = new Map()
  // 草稿优先：正在改的比库里的新。
  for (const { id } of plan.modules ?? []) for (const dir of [resolve(library), ...libraries.map(item => item.dir)]) { const draft = modules.has(id) ? undefined : await readDraft(join(dir, id), netlist, target, libraries); if (draft) modules.set(id, draft) }
  const data = reviewData({ netlist, plan, drafts, sheets, books, modules })
  await writeFile(target, fillPage(await readFile(PAGE, 'utf8'), data))
  return { page: target, modules: data.modules.length, questions: data.questions.length, drafts: [...modules.keys()], ...(data.problems.length > 0 ? { problems: data.problems } : {}) }
}
