// 在会话的工作区里找 WishProof 工程，列出每个工程导出的工程文件。
// 只用宿主的工作区文件接口（搜索、列目录、读文件），不读盘，Node 里可以直接测。

/** 工程页在宿主页签注册表里的身份，也是正文插槽的键。 */
export const PROJECTS_ID = '@local/dsh-wishproof/projects'
export const PROJECTS_KIND = 'wishproof-projects'

const CONTRACT = 'wish/contract.json'
const RUN_LOG = 'wish/run-log.jsonl'
const PROJECT_FILE = /^project-r(\d+)\.epro2$/u
const EXCLUDED = ['node_modules']
// 与 src/ledger.js 的 GATES 一致；客户端不引用服务端代码
const GATES = ['budget', 'core', 'selection', 'erc', 'netlist', 'module', 'integration', 'review', 'drc', 'geometry', 'dfm', 'bom', 'export']

/** 同宿主的 sessionFileAddress：路径逐段编码，盘符的冒号保留。 */
export function sessionFileAddress(sessionId, path) {
  const encode = segment => encodeURIComponent(segment).replace(/%3A/giu, ':')
  const normalized = String(path).replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '')
  return `dsh-resource://file/session/${encode(sessionId)}/${normalized.split('/').map(encode).join('/')}`
}

/** 搜索结果里带 wish/contract.json 的目录就是工程目录；工作区根本身是工程时为空串。 */
export function projectDirsOf(matches) {
  const dirs = new Set()
  for (const match of matches) {
    if (match.type !== 'file') continue
    const path = String(match.path).replaceAll('\\', '/')
    if (path === CONTRACT) dirs.add('')
    else if (path.endsWith(`/${CONTRACT}`)) dirs.add(path.slice(0, -CONTRACT.length - 1))
  }
  return [...dirs]
}

/**
 * wish 目录的条目里挑出工程文件，新的在前。
 * 同版有 drc 证据的是画完板子之后存的，否则是画完原理图之后存的。
 */
export function projectFilesOf(entries) {
  const names = new Set(entries.filter(entry => entry.type === 'file').map(entry => entry.name))
  const files = []
  for (const name of names) {
    const hit = PROJECT_FILE.exec(name)
    if (hit === null) continue
    const revision = Number(hit[1])
    files.push({ name, revision, stage: names.has(`drc-r${revision}.json`) ? 'pcb' : 'schematic' })
  }
  return files.sort((a, b) => b.revision - a.revision)
}

const timeOf = value => {
  const time = Date.parse(value)
  return Number.isNaN(time) ? 0 : time
}

/**
 * 从契约里取许愿原话、需求版本和进度。进度的算法同 src/ledger.js 的 summarize：
 * 闸门按顺序数，在当前版本上通过（或豁免）的才算，遇到第一个没过的停下。
 * 原理图由用户提供的工程里，没检查的闸门状态是 provided：能往下走，但不算通过。
 * passed 是停下前最后一个通过的闸门，complete 表示全部走完，provided 是其中没有检查的项数（没有时不带）。契约读不懂时各项为空，工程照样列出来。
 */
export function contractInfoOf(text) {
  const empty = { wish: '', revision: 0, passed: null, complete: false, updatedAt: 0 }
  let contract
  try {
    contract = JSON.parse(text)
  } catch {
    return empty
  }
  if (contract === null || typeof contract !== 'object') return empty
  const revision = Number.isInteger(contract.revision) ? contract.revision : 0
  const gates = contract.gates ?? {}
  let passed = null
  let provided = 0
  // 用户的原理图还没读好时（pending），以前的结果先不算数。
  let complete = contract.provided?.pending !== true
  for (const gate of GATES) {
    const record = gates[gate]
    // 前面的闸门重做过（redo），这个结果作废了。
    if (record === undefined || record.revision < revision || record.redo !== undefined || (record.status !== 'pass' && record.status !== 'waived' && record.status !== 'provided')) {
      complete = false
      break
    }
    if (record.status === 'provided') provided += 1
    else passed = gate
  }
  const times = [...Object.values(gates), ...(Array.isArray(contract.history) ? contract.history : [])].map(entry => timeOf(entry?.at))
  return { wish: typeof contract.wish === 'string' ? contract.wish : '', revision, passed, complete, ...(provided > 0 ? { provided } : {}), updatedAt: Math.max(0, ...times) }
}

/**
 * 读运行日志：最后一次运行的时间，以及这个会话（或它的子代理）有没有跑过这个工程。
 * 日志每行一个 JSON；读不懂的行跳过。
 */
export function runLogInfoOf(text, sessionId) {
  let lastAt = 0
  let mine = false
  for (const line of String(text).split('\n')) {
    if (line.trim() === '') continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    lastAt = Math.max(lastAt, timeOf(entry?.at))
    if (sessionId !== undefined && (entry?.session === sessionId || entry?.parent_session === sessionId)) mine = true
  }
  return { lastAt, mine }
}

const baseName = path => String(path).replaceAll('\\', '/').split('/').filter(part => part !== '').pop() ?? ''

/**
 * 给同名的工程补一段能区分它们的上级路径：从父目录往上取，取到在同名的几个里唯一为止。
 * 不同名的工程 hint 为空。
 * @param projects 带 name 和 dir（工作区相对路径）的工程
 * @returns 同顺序的 hint；工作区根本身那个工程的 hint 为 null，由页面显示“工作区根目录”；
 *   直接放在工作区根下的工程没有上级路径，hint 为空串
 */
export function disambiguate(projects) {
  const parentsOf = dir => dir.split('/').filter(part => part !== '').slice(0, -1)
  return projects.map((project) => {
    const twins = projects.filter(other => other !== project && other.name === project.name)
    if (twins.length === 0) return ''
    if (project.dir === '') return null
    const mine = parentsOf(project.dir)
    const others = twins.map(other => parentsOf(other.dir))
    for (let take = 1; take <= mine.length; take += 1) {
      const suffix = mine.slice(-take).join('/')
      if (others.every(parents => parents.slice(-take).join('/') !== suffix)) return suffix
    }
    // 上级路径是别的工程上级路径的尾巴（如 examples 和 a/examples）：给全路径，对方会多出能区分的那段
    return mine.join('/')
  })
}

const joinPath = (dir, rest) => dir === '' ? rest : `${dir}/${rest}`

/**
 * 找出工作区里的全部工程。
 * @param files 宿主的 remote.workspaceFiles（search、list、readBytes，返回 { ok, value } 或 { ok: false, error }）
 * @returns {{ ok: true, projects: object[], partial: boolean } | { ok: false, reason: string }}
 *   projects 本会话跑过的在前，其余按最近动过的时间倒序；partial 表示宿主的搜索到了上限，可能有工程没列出来
 */
export async function loadProjects(files, sessionId, signal) {
  // .gitignore 里的目录也要找：重跑记录、临时工程常被忽略掉
  const found = await files.search(sessionId, { query: 'contract.json', excludedPaths: EXCLUDED, includeHidden: false, respectGitignore: false }, signal)
  if (!found.ok) return { ok: false, reason: reasonOf(found.error) }
  const decode = result => result.ok ? new TextDecoder().decode(result.value.data) : ''
  const projects = await Promise.all(projectDirsOf(found.value.matches).map(async (dir) => {
    const [listing, contract, runLog] = await Promise.all([
      files.list(sessionId, joinPath(dir, 'wish'), signal),
      files.readBytes(sessionId, joinPath(dir, CONTRACT), {}, signal),
      files.readBytes(sessionId, joinPath(dir, RUN_LOG), {}, signal),
    ])
    const info = contractInfoOf(decode(contract))
    const log = runLogInfoOf(decode(runLog), sessionId)
    // 工作区根本身是工程时，相对路径里没有目录名，从契约的绝对路径里取
    const absolute = contract.ok ? String(contract.value.absolutePath ?? '').replaceAll('\\', '/') : ''
    const name = dir !== '' ? baseName(dir) : baseName(absolute.replace(/\/wish\/contract\.json$/u, ''))
    return {
      dir,
      name,
      wish: info.wish,
      revision: info.revision,
      passed: info.passed,
      complete: info.complete,
      ...(info.provided ? { provided: info.provided } : {}),
      updatedAt: Math.max(info.updatedAt, log.lastAt),
      mine: log.mine,
      files: (listing.ok ? projectFilesOf(listing.value.entries) : []).map(file => ({ ...file, path: joinPath(dir, `wish/${file.name}`) })),
    }
  }))
  projects.sort((a, b) => Number(b.mine) - Number(a.mine) || b.updatedAt - a.updatedAt || a.dir.localeCompare(b.dir))
  const hints = disambiguate(projects)
  return { ok: true, projects: projects.map((project, index) => ({ ...project, hint: hints[index] })), partial: Boolean(found.value.truncated || found.value.incomplete) }
}

function reasonOf(error) {
  return String(error?.message ?? error?.code ?? error ?? '')
}
