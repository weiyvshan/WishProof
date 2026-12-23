// 取 KiCad 工程文件：本机目录，或 GitHub 仓库的某个提交。只取一个工程要用到的文件，不克隆整个仓库。
import { createHash } from 'node:crypto'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, posix, relative, resolve } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { parseSexpr, renameSheetFiles, sheetFiles, stripPowerFlags } from './kicad.js'
import { LedgerError } from './ledger.js'

const KICAD_FILE = /\.(kicad_pro|kicad_sch|kicad_pcb|sch)$/u
const LICENSE_FILE = /^(licen[cs]e|copying)[^/]*$/iu
const SKIP_DIR = /^(\.git|node_modules|.*-backups|_autosave.*)$/u
const FILE_LIMIT = 64 * 1024 * 1024

const bad = message => new LedgerError('BAD_KICAD', message)

/**
 * 在一批文件路径（/ 分隔）里认出各个工程：[{dir, name}]。
 * 有 .kicad_pro 就按它认；没有时按 .kicad_pcb、.kicad_sch 的文件名认。
 */
export function findProjects(paths) {
  const of = extension => paths.filter(path => path.endsWith(extension)).map(path => ({ dir: posix.dirname(path), name: posix.basename(path, extension) }))
  const projects = of('.kicad_pro')
  if (projects.length > 0) return projects
  const boards = of('.kicad_pcb')
  return boards.length > 0 ? boards : of('.kicad_sch').filter((item, _, all) => all.length === 1)
}

const label = project => posix.join(project.dir, project.name)

function chooseProject(paths, wanted, where) {
  const projects = findProjects(paths)
  if (projects.length === 0) throw bad(`${where}里没有找到 KiCad 工程（.kicad_pro、.kicad_pcb）`)
  // 报错里列的是带目录的写法，照抄要能选中，所以先按它找，没有再按工程名找。
  const exact = projects.filter(project => label(project) === wanted)
  const hits = wanted === undefined ? projects : exact.length > 0 ? exact : projects.filter(project => project.name === wanted)
  if (hits.length === 1) return hits[0]
  const list = projects.slice(0, 30).map(label).join('、')
  throw bad(hits.length === 0 ? `${where}里没有叫 ${wanted} 的工程。有这些：${list}` : `${where}里有 ${hits.length} 个工程，用 --project 指定一个：${list}`)
}

/** 找文件：先按原样，没有时忽略大小写（Windows 上的 KiCad 打得开），唯一对上才算。 */
function finder(paths) {
  const known = new Set(paths)
  const loose = new Map()
  for (const path of paths) loose.set(path.toLowerCase(), loose.has(path.toLowerCase()) ? undefined : path)
  return path => (known.has(path) ? path : loose.get(path.toLowerCase()))
}
const beside = (from, file) => posix.join(posix.dirname(from), file.replaceAll('\\', '/'))

/** 顶层原理图。一般就是和工程同名的那张；KiCad 10 可以有几张，写在 .kicad_pro 里。 */
function topSheets(project, setup) {
  let listed = []
  try { listed = JSON.parse(setup ?? '{}').schematic?.top_level_sheets ?? [] } catch { /* 读不了时按同名的来 */ }
  return [...new Set([`${project.name}.kicad_sch`, ...listed.map(sheet => sheet?.filename).filter(name => typeof name === 'string' && name.endsWith('.kicad_sch'))])]
}

/**
 * 取一个工程要用的文件：同名的 .kicad_pro、.kicad_pcb，顶层原理图和它一层层引用的子图。
 * 同目录里别的工程、没被引用的旧图都不带，免得一起导进去。
 * @param {string[]} paths 全部文件路径
 * @param {(path: string) => Promise<Buffer>} read
 * @returns {Promise<{name, files, roots: string[], notes: string[], skipped?: string}>} skipped：有原理图却没能导入的原因
 */
async function collect(paths, project, read) {
  const find = finder(paths)
  const at = name => find(posix.join(project.dir, name))
  // 顶层的几个文件一起取，再一层层取子图。
  const heads = ['kicad_pro', 'kicad_pcb', 'kicad_sch'].map(extension => at(`${project.name}.${extension}`)).filter(Boolean)
  const fetched = new Map(await Promise.all(heads.map(async path => [path, await read(path)])))
  const load = async path => fetched.get(path) ?? read(path)
  const files = new Map([...fetched].filter(([path]) => !path.endsWith('.kicad_sch')))
  const setup = at(`${project.name}.kicad_pro`)
  const tops = topSheets(project, fetched.get(setup)?.toString('utf8')).map(name => [name, at(name)])
  const roots = tops.map(([, path]) => path).filter(Boolean)
  const lost = tops.filter(([name, path], i) => path === undefined && (i > 0 || roots.length > 0)).map(([name]) => name)
  if (lost.length > 0 && !(lost.length === 1 && lost[0] === `${project.name}.kicad_sch`)) throw bad(`工程 ${project.name} 列的顶层原理图找不到：${lost.join('、')}`)
  let queue = roots
  while (queue.length > 0) {
    const loaded = await Promise.all(queue.map(load))
    const next = []
    queue.forEach((path, i) => {
      files.set(path, loaded[i])
      for (const file of sheetFiles(parseSexpr(loaded[i].toString('utf8')))) {
        const target = find(beside(path, file))
        if (target === undefined) throw bad(`${path} 引用的子图 ${file} 找不到，工程不完整`)
        if (!files.has(target) && !queue.includes(target) && !next.includes(target)) next.push(target)
      }
    })
    queue = next
  }
  const names = [...files.keys()]
  let skipped
  if (roots.length === 0) {
    const others = paths.filter(path => posix.dirname(path) === project.dir && path.endsWith('.kicad_sch'))
    if (at(`${project.name}.sch`) !== undefined) skipped = '原理图是 KiCad 5 以前的 .sch 旧格式，没有导入：用 KiCad 6 以上打开工程另存一次，再导入'
    else if (others.length > 0) skipped = `没有和工程同名的 ${project.name}.kicad_sch，原理图没有导入。目录里有：${others.map(path => posix.basename(path)).join('、')}`
  }
  if (!names.some(path => /\.kicad_(sch|pcb)$/u.test(path))) throw bad(`工程 ${project.name} 里没有能导入的 .kicad_sch 或 .kicad_pcb${skipped ? `。${skipped}` : ''}`)
  const local = path => {
    const name = posix.relative(project.dir, path)
    if (name.startsWith('../')) throw bad(`子图 ${path} 在工程目录外面，导入接口只认工程目录里的文件`)
    return name
  }
  return {
    name: project.name,
    files: [...files].map(([path, data]) => [local(path), data]).sort(([a], [b]) => (a < b ? -1 : 1)),
    roots: roots.map(local),
    notes: roots.length > 1 ? [`工程有 ${roots.length} 张顶层原理图（${roots.map(local).join('、')}），导入接口支不支持没有实测，看核对结果`] : [],
    ...(skipped ? { skipped } : {}),
  }
}

/** 由一张图里写的子图引用找到工程里的文件名。files 是 collect 给出的文件。 */
export function sheetLocator(files) {
  const find = finder(files.map(([name]) => name))
  return (from, file) => find(beside(from, file))
}

async function walk(root, skip, dir = root) {
  const out = []
  if (dir === skip) return out // 结果目录放在工程里时，不把自己存的副本当成工程
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) { if (!SKIP_DIR.test(entry.name)) out.push(...await walk(root, skip, join(dir, entry.name))) }
    else if (KICAD_FILE.test(entry.name)) out.push(relative(root, join(dir, entry.name)).replaceAll('\\', '/'))
  }
  return out
}

/** 本机的 KiCad 工程：给目录，或目录里的 .kicad_pro / .kicad_sch / .kicad_pcb。只读，不改原文件。 */
export async function localSource(path, { project, skip } = {}) {
  // 取磁盘上的真实写法：Windows 上路径大小写写得不一样也是同一个工程。
  const full = await realpath(resolve(path)).catch(() => { throw bad(`找不到 ${resolve(path)}`) })
  const info = await stat(full)
  const file = info.isFile() ? /^(.*)\.kicad_(pro|sch|pcb)$/u.exec(basename(full)) : undefined
  if (info.isFile() && file === null) throw bad(`${full} 不是 KiCad 工程文件`)
  const root = info.isFile() ? dirname(full) : full
  const paths = await walk(root, skip === undefined ? undefined : await realpath(resolve(skip)).catch(() => undefined))
  const chosen = file ? { dir: '.', name: file[1] } : chooseProject(paths, project, full)
  const licenses = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isFile() && LICENSE_FILE.test(entry.name))
  return {
    ...await collect(paths, chosen, name => readFile(join(root, name))),
    licenses: await Promise.all(licenses.map(async entry => [entry.name, await readFile(join(root, entry.name))])),
    origin: { type: 'local', path: root, project: label(chosen) },
  }
}

const REPO = /^(?:https?:\/\/(?:www\.)?github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/u

/**
 * GitHub 上的 KiCad 工程，锁定到一个提交。不给 commit 时取默认分支的最新提交，并记下是哪一个。
 * @param {{repo: string, commit?: string, path?: string, project?: string, fetchImpl?: typeof fetch}} options path 是仓库里的子目录
 */
export async function githubSource({ repo, commit, path = '', project, fetchImpl = fetch }) {
  const match = REPO.exec(String(repo).trim())
  if (match === null) throw bad(`只认 GitHub 仓库地址，如 https://github.com/esp-rs/esp-rust-board；收到的是 ${repo}`)
  const [, owner, name] = match
  const get = async (url, headers = {}) => {
    let reason
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await fetchImpl(url, { headers: { 'user-agent': 'wishproof', ...headers }, signal: AbortSignal.timeout(120000) })
        if (response.ok) return Buffer.from(await response.arrayBuffer())
        reason = `HTTP ${response.status}`
        if (response.status === 403 || response.status === 429) reason += '，可能是 GitHub 接口的访问次数用完了（不登录每小时 60 次）：过一小时再试，或设环境变量 GITHUB_TOKEN，或克隆到本机后用 --src'
        if (response.status < 500) break
      } catch (error) {
        reason = error.cause?.code ?? error.message
      }
    }
    throw new LedgerError('DOWNLOAD', `下载失败（${reason}）：${url}`)
  }
  // 令牌只发给 api.github.com，下载文件的地址不带。
  const token = process.env.GITHUB_TOKEN
  const api = async route => JSON.parse(await get(`https://api.github.com/repos/${owner}/${name}/${route}`, { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) }))
  const { sha } = await api(`commits/${encodeURIComponent(commit ?? 'HEAD')}`)
  const tree = await api(`git/trees/${sha}?recursive=1`)
  const base = path.replaceAll('\\', '/').replace(/^\.?\/+|\/+$/gu, '')
  // 文件名由对方仓库决定。git 允许名字里有反斜杠和冒号，在 Windows 上会变成别处的路径，这样的一律不碰。
  const blobs = tree.tree.filter(item => item.type === 'blob' && !/[\\:\u0000-\u001F]|(^|\/)\.\.?(\/|$)/u.test(item.path))
  const sizes = new Map(blobs.map(item => [item.path, item.size]))
  const paths = blobs.map(item => item.path).filter(item => KICAD_FILE.test(item) && (base === '' || item.startsWith(`${base}/`)))
  const where = `${owner}/${name}${base === '' ? '' : `/${base}`} `
  if (tree.truncated && paths.length === 0) throw bad(`${where}文件太多，GitHub 没有列全；用 --src 指向克隆到本机的目录`)
  const chosen = chooseProject(paths, project, where)
  const raw = async item => {
    if (sizes.get(item) > FILE_LIMIT) throw bad(`${item} 有 ${Math.round(sizes.get(item) / 1048576)} MB，太大`)
    const data = await get(`https://raw.githubusercontent.com/${owner}/${name}/${sha}/${item.split('/').map(encodeURIComponent).join('/')}`)
    if (data.length !== sizes.get(item)) throw new LedgerError('DOWNLOAD', `${item} 没下载全：应有 ${sizes.get(item)} 字节，收到 ${data.length}`)
    return data
  }
  // 许可证可能在仓库根目录，也可能在工程自己的目录里。
  const licenses = blobs.map(item => item.path).filter(item => LICENSE_FILE.test(posix.basename(item)) && ['.', chosen.dir].includes(posix.dirname(item)))
  const [collected, texts] = await Promise.all([
    collect(paths, chosen, raw),
    Promise.all(licenses.map(async item => [item.replaceAll('/', '_'), await raw(item)])),
  ])
  return {
    ...collected,
    licenses: texts,
    origin: { type: 'github', repo: `https://github.com/${owner}/${name}`, commit: sha, project: label(chosen) },
  }
}

// ---- 打包 ----

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xEDB88320 : c >>> 1
  return c >>> 0
})
export function crc32(data) {
  let c = 0xFFFFFFFF
  for (const byte of data) c = CRC[(c ^ byte) & 0xFF] ^ (c >>> 8)
  return (c ^ 0xFFFFFFFF) >>> 0
}

/** 打成 ZIP。时间戳写死，同样的内容打出来的包一样。 */
export function zip(files) {
  const bodies = []
  const directory = []
  let offset = 0
  for (const [name, data] of files) {
    const path = Buffer.from(name, 'utf8')
    const packed = deflateRawSync(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034B50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // 文件名是 UTF-8
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(0x0021, 12) // 1980-01-01
    local.writeUInt32LE(crc32(data), 14)
    local.writeUInt32LE(packed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(path.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014B50, 0)
    entry.writeUInt16LE(20, 4)
    local.copy(entry, 6, 4, 28)
    entry.writeUInt32LE(offset, 42)
    bodies.push(local, path, packed)
    directory.push(entry, path)
    offset += local.length + path.length + packed.length
  }
  const central = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054B50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(central.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...bodies, central, end])
}

/** 子目录里的子图各起一个平铺的名字：{原路径 → 新名字}。 */
function flatNames(files) {
  const taken = new Set(files.map(([name]) => name).filter(name => !name.includes('/')))
  const names = new Map()
  for (const [name] of files) {
    if (!name.includes('/')) continue
    const base = name.replaceAll('/', '_')
    let flat = base
    for (let i = 2; taken.has(flat); i++) flat = base.replace(/(\.[^.]+)$/u, `_${i}$1`)
    taken.add(flat)
    names.set(name, flat)
  }
  return names
}

/**
 * 准备交给导入接口的压缩包，绕开它的两个毛病（4.1.140 实测），不改变电路：
 * - 原理图去掉 PWR_FLAG，原因见 stripPowerFlags。
 * - 子目录里的子图挪到顶层、改写引用：子图在子目录里又被放了几次时，它只导入第一份，其余的器件整块丢掉。
 * sha256 用来认“还是不是同一份”。
 */
export function prepareImport(files) {
  let removed = 0
  const flat = flatNames(files)
  const locate = sheetLocator(files)
  const prepared = files.map(([name, data]) => {
    if (!name.endsWith('.kicad_sch')) return [flat.get(name) ?? name, data]
    const result = stripPowerFlags(data.toString('utf8'))
    removed += result.removed
    const text = renameSheetFiles(result.text, file => {
      const target = locate(name, file)
      return target === undefined ? undefined : flat.get(target) ?? target
    })
    return [flat.get(name) ?? name, Buffer.from(text, 'utf8')]
  })
  const hash = createHash('sha256')
  for (const [name, data] of prepared) hash.update(`${name}\n${data.length}\n`).update(data)
  return { zip: zip(prepared), sha256: hash.digest('hex'), powerFlagsRemoved: removed, flattened: [...flat.keys()] }
}
