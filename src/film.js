// 演示素材：画板时顺手把对话文字、各阶段截图和清单存进 wish/film/，以后做演示视频用。只采集，不做分镜和合成。
// 过程画面错过就补不回来，所以默认开；环境变量 WISHPROOF_CAPTURE=0 关掉。
// 采集出任何问题都不影响画板：截图失败记在清单的 missed 里，文件写不进去只发一条警告。
//
// wish/film/r<版本>/
//   talk.jsonl     每次调用一行：交来的话和数据、程序的返回或报错
//   data/          每次交回的闸门数据，原样
//   manifest.json  takes 里每画一次一条：哪一步、什么时间、哪些图、数字和出处、结果
//   schematic-<n>/ pcb-<n>/  第 n 次画的截图，和当时的结果文件（清单里的数字出自它们）
//   studio-<n>/    板子画完以后补拍的 3D 图和单层图，见 board-film.js
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { callerInfo } from './caller.js'
import { replaceFile, retryBusy, withLock } from './file-lock.js'
import { readContract } from './ledger.js'
import { pngSize } from './png-crop.js'
import { CODE_VERSION } from './version.js'

export const filming = () => process.env.WISHPROOF_CAPTURE?.trim() !== '0'
/**
 * 交给画图脚本的采集方式：关掉时是 undefined，平时是 true（每个阶段一张），WISHPROOF_CAPTURE=full 时是 'full'：
 * 从空白图纸、空板画起，逐个放器件、分批连线布线，每一步一张。画一次要多花十来分钟，专门为拍过程重画时才开。
 */
export const filmMode = () => (!filming() ? undefined : process.env.WISHPROOF_CAPTURE?.trim() === 'full' ? 'full' : true)

// 画的是哪个闸门、每一步叫什么。keep 的图重画以后也留着，其余的过程图只留最近一次的。
const SUBJECTS = { schematic: '原理图', pcb: 'PCB' }
const STAGES = {
  step: { title: '过程' },
  imported: { title: '刚导入' },
  placed: { title: { schematic: '器件放好', pcb: '摆放后' } },
  wired: { title: '连线完成' },
  routed: { title: '布线后' },
  poured: { title: '覆铜后' },
  stopped: { title: '出错停下时', keep: true },
  final: { title: '最终', keep: true },
  top: { title: '最终，只看顶面', keep: true },
  bottom: { title: '最终，只看底面（已左右镜像）', keep: true },
}
const titleOf = (stage, subject, title) => title ?? STAGES[stage].title[subject] ?? STAGES[stage].title

const SHOT_MS = 25000
const SETTLE_MS = 30000
const RESULT_LIMIT = 8 * 1024 * 1024 - 200000

/**
 * 编辑器脚本里截过程图的一段，原理图和 PCB 两段画图脚本共用。要求外层有 phaseAt（分步计时）、sleep 和 guarded 套的 __eda、__aborted。
 * 直接用 __eda，不走 guarded 的限时：那边一超时整段画图都会停。这里自己限时，超时的那张不要了，它还没收尾时后面的也不截。
 * take 收到一个 going：被放弃的那次过一阵又会自己接着跑，每动一次编辑器之前先调用它，已经放弃就抛错停手，不和后面的步骤抢画布。
 */
export const FILM_CODE = `const film = [];
// 编辑器一次最多带回 8 MB，图先放在窗口里，画完由 collectFilm 分批取。只留最近一次的。
const filmStore = { id: String(Date.now()) + Math.random(), shots: [] };
if (ARGS.film) globalThis.__wishproofFilm = filmStore;
let filmMs = 0, filmLost;
// 保存和最终截图之前，先等被放弃的那次收尾：它可能还欠着一次图层恢复，会和这两步撞在一起。
async function filmSettle() {
  if (!filmLost) return;
  const started = Date.now();
  let timer;
  await Promise.race([filmLost, new Promise(done => { timer = setTimeout(done, ${SETTLE_MS}); })]);
  clearTimeout(timer);
  filmMs += Date.now() - started;
  phaseAt += Date.now() - started;
}
async function filmBase64(f) {
  if (!f) throw new Error('编辑器没有返回图片');
  const buf = new Uint8Array(await f.arrayBuffer());
  let s = '';
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  return btoa(s);
}
// 编辑器一次最多带回 8 MB（V4.1.140 实测），超了整个画图结果都丢。太大时先丢工程文件，再丢单面截图、全图。
function fitResult(result) {
  const over = () => new Blob([JSON.stringify(result)]).size > ${RESULT_LIMIT};
  if (result.epro2 && over()) { delete result.epro2; result.epro2Error = '工程文件和截图加起来太大，编辑器一次带不回来'; }
  if (result.sides && over()) result.sides = {};
  if (result.png && over()) { delete result.png; result.pngError = '画完的数据太大，编辑器一次带不回全图'; }
  return result;
}
// 逐步拍的一张，只在 full 时拍。
const filmStep = (title, take) => ARGS.film === 'full' ? filmShot('step', take, title) : undefined;
async function filmShot(stage, take, title) {
  if (!ARGS.film) return;
  const started = Date.now();
  let timer, late;
  try {
    if (__aborted || __replaced()) throw new Error(__aborted ? '编辑器没有响应' : '又开始画了新的一次');
    if (filmLost) throw new Error('前一张截图卡住了，还没收尾');
    const going = () => { if (late) throw new Error(late); if (__replaced()) throw new Error('又开始画了新的一次'); };
    const work = Promise.resolve(take(going));
    const got = await Promise.race([work, new Promise((_, no) => { timer = setTimeout(() => { late = '截图超过 ${SHOT_MS / 1000} 秒没有返回'; const lost = work.then(() => {}, () => {}).then(() => { if (filmLost === lost) filmLost = undefined; }); filmLost = lost; no(new Error(late)); }, ${SHOT_MS}); })]);
    const { png, ...more } = typeof got === 'string' ? { png: got } : got;
    film.push({ stage, ...(title ? { title } : {}), at: new Date().toISOString(), slot: filmStore.shots.push(png) - 1, ...more });
  } catch (e) {
    film.push({ stage, ...(title ? { title } : {}), at: new Date().toISOString(), error: String((e && e.message) || e) });
  } finally {
    clearTimeout(timer);
    const spent = Date.now() - started;
    filmMs += spent;
    phaseAt += spent; // 截图的时间单独记，不算进画图的那一步
  }
}
`

/** 从窗口里取回过程图。slots 是要哪几张，差不多 8 MB 就先回去；done 时清掉。 */
export const FETCH_CODE = `const held = globalThis.__wishproofFilm;
if (!held || held.id !== ARGS.id) throw new Error('过程图已经不在编辑器里了');
if (ARGS.done) { delete globalThis.__wishproofFilm; return { shots: [] }; }
const shots = [];
let size = 0;
for (const slot of ARGS.slots) {
  const png = held.shots[slot];
  if (shots.length && size + png.length > 7000000) break;
  shots.push(png);
  size += png.length;
}
return { shots };`

/** 把画图结果里的过程图取齐，放回各自的 png。取不回来的写明原因，不抛错：板子已经画好了。 */
export async function collectFilm(drawn, fetch) {
  const waiting = (drawn?.film ?? []).filter(shot => shot.slot !== undefined)
  try {
    for (let at = 0; at < waiting.length;) {
      const { shots } = await fetch({ id: drawn.filmId, slots: waiting.slice(at).map(shot => shot.slot) })
      if (!Array.isArray(shots) || shots.length === 0) throw new Error('编辑器没有返回图片')
      for (const png of shots) waiting[at++].png = png
    }
    if (waiting.length > 0) await fetch({ id: drawn.filmId, done: true })
  } catch (error) {
    for (const shot of waiting) if (shot.png === undefined) shot.error = `没有取回来：${error.message}`
  }
  for (const shot of waiting) delete shot.slot
  return drawn
}

/**
 * 逐步拍原理图时的顺序：一个功能块一个功能块地来。返回重新排过的计划，steps 是每样东西属于哪一块。
 * 只换先后，画出来的图一样。
 */
export function stepOrder(plan, blocks) {
  const inside = ([x, y]) => blocks.findIndex(({ frame }) => x >= frame.minX && x <= frame.maxX && y >= frame.minY && y <= frame.maxY)
  const sort = (items, blockOf) => {
    const rows = items.map(item => ({ item, block: blockOf(item) })).sort((a, b) => a.block - b.block)
    return [rows.map(row => row.item), rows.map(row => blocks[row.block]?.name ?? '')]
  }
  const [components, component] = sort(plan.components, ({ ref }) => blocks.findIndex(({ refs }) => refs.includes(ref)))
  const [wires, wire] = sort(plan.wires, group => inside(group[0]))
  const [labels, label] = sort(plan.labels, ({ x, y }) => inside([x, y]))
  const [flags, flag] = sort(plan.flags, ({ x, y }) => inside([x, y]))
  return { ...plan, components, wires, labels, flags, steps: { component, wire, label, flag } }
}

const filmDir = projectDir => join(projectDir, 'wish', 'film')
const revisionDir = (projectDir, revision) => join(filmDir(projectDir), `r${revision}`)

/** 采集的事出错只发警告：素材没存下来不能让画板失败。 */
async function quietly(work) {
  if (!filming()) return
  try {
    await work()
  } catch (error) {
    process.emitWarning(`演示素材没有存下来：${error?.message ?? error}`)
  }
}

/** 建好这一版的文件夹。里面有用户的原话，自带一份 .gitignore，在谁的仓库里都不会被提交。 */
export async function openFolder(projectDir, revision) {
  const dir = revisionDir(projectDir, revision)
  await mkdir(dir, { recursive: true })
  await writeFile(join(filmDir(projectDir), '.gitignore'), '*\n', { flag: 'wx' }).catch((error) => { if (error.code !== 'EEXIST') throw error })
  return dir
}

/** 每条记录共有的：代码版本、宿主和模型、是不是重放。是不是重放程序看不出来，由运行的人用 WISHPROOF_REPLAY=1 说明。 */
function origin() {
  const { host, model } = callerInfo()
  return { ...(host ? { host } : {}), ...(model ? { model } : {}), replay: process.env.WISHPROOF_REPLAY?.trim() === '1', code: CODE_VERSION }
}

const LOCAL = [[homedir(), '<用户目录>'], [tmpdir(), '<临时目录>'], [resolve(fileURLToPath(new URL('..', import.meta.url))), '<wishproof>']]
/** 素材是拿来公开的：报错和说明里的本机路径（带用户名）换成占位。 */
function redact(value, projectDir) {
  const places = [[resolve(projectDir), '<工程目录>'], ...LOCAL].filter(([path]) => /[^\\/:]{2}/u.test(path)).sort((a, b) => b[0].length - a[0].length)
    .map(([path, name]) => [new RegExp(path.split(/[\\/]/u).map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('[\\\\/]+') + '(?![\\w-])', 'giu'), name])
  places.push([/[a-z]:[\\/]+users[\\/]+[^\\/\s]{1,6}~\d+/giu, '<用户目录>']) // Windows 的短路径，如 C:\Users\ADMINI~1
  const walk = item => (typeof item === 'string' ? places.reduce((text, [pattern, name]) => text.replace(pattern, () => name), item)
    : Array.isArray(item) ? item.map(walk)
      : item !== null && typeof item === 'object' ? Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, walk(inner)])) : item)
  return walk(value)
}

/** 最近的一版：契约读不出来时，这次的话记到它后面。 */
async function latest(projectDir) {
  const names = await readdir(filmDir(projectDir)).catch(() => [])
  return Math.max(1, ...names.map(name => Number(/^r(\d+)$/u.exec(name)?.[1] ?? 1)))
}

/**
 * 做一次调用，并把来回的话记进演示素材。data 是交来的闸门数据，没有就不写。
 * 记到开始时的版本，和这次画的图放在一起；renews 的是改版，记到改出来的新版本。
 */
export async function filmed(action, projectDir, { given, data, renews = false }, work) {
  if (!filming()) return work()
  const revision = async () => (await readContract(projectDir).catch(() => undefined))?.revision
  const before = renews ? undefined : await revision()
  const record = async outcome => recordTalk(projectDir, { action, revision: before ?? await revision(), given, data, ...outcome })
  let returned
  try {
    returned = await work()
  } catch (error) {
    await record({ error })
    throw error
  }
  await record({ returned })
  return returned
}

/**
 * 记一次调用：given 是交来的参数（用户的话、约束、理由），data 是 {闸门: 数据}，另存成文件；returned 和 error 二选一。
 * 只给已经有 wish/ 的工程和刚许愿的工程记：参数写错目录时不能凭空建出文件夹。
 */
export function recordTalk(projectDir, { action, revision, given, data, returned, error }) {
  return quietly(async () => {
    if (typeof projectDir !== 'string' || !isAbsolute(projectDir)) return
    if (!existsSync(join(projectDir, 'wish')) && (returned === undefined || given?.wish === undefined)) return
    const dir = await openFolder(projectDir, revision ?? await latest(projectDir))
    const at = new Date().toISOString()
    const files = {}
    for (const [gate, value] of Object.entries(data ?? {})) {
      if (!/^[a-z]+$/u.test(gate)) continue
      await mkdir(join(dir, 'data'), { recursive: true })
      // 同一毫秒里可能并行交好几份
      files[gate] = `data/${at.replace(/[-:.]/gu, '')}-${gate}-${randomUUID().slice(0, 6)}.json`
      await writeFile(join(dir, files[gate]), `${JSON.stringify(value, null, 1)}\n`, { encoding: 'utf8', flag: 'wx' })
    }
    // 给 Agent 的说明和数据格式每次都一样，不是对话。
    const { instructions: _i, schema: _s, guide: _g, ...said } = returned ?? {}
    await appendFile(join(dir, 'talk.jsonl'), `${JSON.stringify(redact({
      at, action, ...(Object.keys(given ?? {}).length > 0 ? { given } : {}), ...(Object.keys(files).length > 0 ? { data: files } : {}),
      ...(error === undefined ? { returned: said } : { error: { ...(error.code ? { code: error.code } : {}), message: error.message } }), ...origin(),
    }, projectDir))}\n`, 'utf8')
  })
}

export async function editManifest(projectDir, revision, change) {
  const dir = await openFolder(projectDir, revision)
  const path = join(dir, 'manifest.json')
  await withLock(`${path}.lock`, async (held) => {
    const manifest = await readFile(path, 'utf8').then(JSON.parse, (error) => { if (error.code === 'ENOENT') return { revision, takes: [] }; throw error })
    await change(manifest, dir)
    await replaceFile(path, `${JSON.stringify(redact(manifest, projectDir), null, 2)}\n`, { ready: held })
  })
}

// 刚画完、还没登记结论的那次：{工程|闸门 → {revision, id}}。没记成的不在里面，结论不会错记到上一次头上。
const drawn = new Map()

/** 结果文件复制一份到这次的文件夹：原来的下次重画会被盖掉，清单里的数字就查不到出处了。返回副本的路径，不在 wish/ 下或复制不了的照写原来的。 */
async function keepCopy(projectDir, dir, id, source, prefix = '') {
  if (!/^wish\/[^/]+$/u.test(source)) return source
  const file = `${id}/${prefix}${basename(source)}`
  return copyFile(join(projectDir, source), join(dir, file)).then(() => file, () => source)
}

/**
 * 这次的过程图能不能顶替以前那次的：出错停下的、一张过程图都没存下的不能；逐步拍的只能被另一次逐步拍的顶替。
 * 过程画面错过就补不回来，不能为了新的把旧的丢了。
 */
function replaces(fresh, old) {
  const process = take => take.shots.filter(shot => !STAGES[shot.stage].keep)
  const stepped = take => process(take).some(shot => shot.stage === 'step')
  return fresh.error === undefined && process(fresh).length > 0 && (!stepped(old) || stepped(fresh))
}

/** 前几次的过程图删掉，最终截图和结果留着：讲“出错后怎么处理”要用。正被别的程序开着、删不掉的先留着，下次再删。 */
async function dropShots(dir, takes) {
  for (const take of takes) {
    const left = []
    for (const shot of take.shots) {
      const gone = !STAGES[shot.stage].keep && await retryBusy(() => rm(join(dir, shot.file), { force: true })).then(() => true, () => false)
      if (gone) take.redrawn = '后来重画过，这次的过程图已删'
      else left.push(shot)
    }
    take.shots = left
  }
}

/** 补拍过的，板子又重画了：在清单里标明。补拍不看采集开关，所以这里也不看。 */
async function markOutdated(projectDir, revision) {
  const manifest = await readFile(join(revisionDir(projectDir, revision), 'manifest.json'), 'utf8').then(JSON.parse).catch(() => undefined)
  if (manifest?.studio === undefined) return
  await editManifest(projectDir, revision, (found) => { found.studio.outdated = '拍完以后又重画过，和现在的板子可能不一样，要重拍' }).catch((problem) => { process.emitWarning(`补拍的素材没有标成过时：${problem.message}`) })
}

/**
 * 记一次画图。film 是编辑器脚本带回的过程图；finals 是 {阶段: 工程里的图片路径}，复制一份，下次重画会盖掉原来的；
 * numbers 是 {名字: {value, from}}，from 是数字出自工程里的哪个文件，也复制一份；error 是中途停下的原因。
 * 先存好这次的，再清理以前的：过程画面错过就补不回来。
 */
export async function recordTake(projectDir, { revision, subject, gate, film = [], finals = {}, numbers = {}, error }) {
  if (subject === 'pcb') await markOutdated(projectDir, revision)
  const key = `${projectDir}|${gate}`
  drawn.delete(key)
  return quietly(async () => {
    let id
    await editManifest(projectDir, revision, async (manifest, dir) => {
      // 上次图存下了、清单却没写成的，文件夹还在：换下一个号，不盖掉它
      let number = manifest.takes.filter(take => take.subject === subject).length + 1
      while (existsSync(join(dir, `${subject}-${number}`))) number += 1
      id = `${subject}-${number}`
      await mkdir(join(dir, id))
      const [shots, missed] = [[], []]
      const digits = String(film.length + Object.keys(finals).length).length
      const add = async (stage, at, save, { doubt, title } = {}) => {
        const file = `${id}/${String(shots.length + missed.length + 1).padStart(digits, '0')}-${stage}.png`
        try {
          await save(join(dir, file))
          const { width, height } = pngSize(await readFile(join(dir, file))) ?? {}
          shots.push({ stage, title: titleOf(stage, subject, title), file, at, ...(width ? { width, height } : {}), ...(doubt ? { doubt } : {}) })
        } catch (problem) {
          missed.push({ stage, title: titleOf(stage, subject, title), at, why: problem.message })
        }
      }
      for (const shot of film) await add(shot.stage, shot.at, (path) => { if (shot.png === undefined) throw new Error(shot.error); return writeFile(path, Buffer.from(shot.png, 'base64')) }, shot)
      const at = new Date().toISOString()
      for (const [stage, source] of Object.entries(finals)) await add(stage, at, (path) => { if (source === undefined) throw new Error('没有截到'); return copyFile(join(projectDir, source), path) })
      const copies = new Map()
      for (const { from } of Object.values(numbers)) if (!copies.has(from)) copies.set(from, await keepCopy(projectDir, dir, id, from))
      const sourced = Object.fromEntries(Object.entries(numbers).map(([name, { value, from }]) => [name, { value, from: copies.get(from) }]))
      manifest.takes.push({ id, subject, what: SUBJECTS[subject], gate, at, ...origin(), shots, ...(missed.length > 0 ? { missed } : {}), ...(copies.size > 0 ? { numbers: sourced } : {}), ...(error ? { error } : {}) })
    })
    drawn.set(key, { revision, id })
    await editManifest(projectDir, revision, (manifest, dir) => {
      const fresh = manifest.takes.find(take => take.id === id)
      return dropShots(dir, manifest.takes.filter(take => take.subject === subject && take.id !== id && replaces(fresh, take)))
    })
  })
}

/** 画完登记以后，把结论补到刚画的那一次上。这次没有画图、或者素材没记成的不记。 */
export function recordVerdict(projectDir, { gate, status, evidence, note }) {
  const key = `${projectDir}|${gate}`
  const last = drawn.get(key)
  drawn.delete(key)
  if (last === undefined) return Promise.resolve()
  return quietly(() => editManifest(projectDir, last.revision, async (manifest, dir) => {
    const take = manifest.takes.find(item => item.id === last.id)
    if (take === undefined) return
    take.result = { status, ...(evidence ? { evidence: await keepCopy(projectDir, dir, take.id, evidence) } : {}), ...(note ? { note } : {}) }
  }))
}

/**
 * 已经有结论的又被退回：看了图不满意，或后面的闸门查出了问题。原因记到最近一次画图的 rejected 里，原来的结论不改。
 * 改版后沿用的是上一版的图，这一版没画过时往前找。
 */
export function recordRejection(projectDir, { revision, gate, evidence, note }) {
  return quietly(async () => {
    for (let at = revision; at >= 1; at -= 1) {
      const path = join(revisionDir(projectDir, at), 'manifest.json')
      if (!existsSync(path) || !JSON.parse(await readFile(path, 'utf8')).takes.some(item => item.gate === gate)) continue
      await editManifest(projectDir, at, async (manifest, dir) => {
        const take = manifest.takes.findLast(item => item.gate === gate)
        const before = take.rejected ?? []
        take.rejected = [...before, {
          at: new Date().toISOString(), revision,
          ...(evidence ? { evidence: await keepCopy(projectDir, dir, take.id, evidence, `rejected-${before.length + 1}-`) } : {}), ...(note ? { note } : {}),
        }]
      })
      return
    }
  })
}
