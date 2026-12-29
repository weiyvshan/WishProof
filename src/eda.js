// 嘉立创EDA专业版的接入：通过 lceda-pro 命令行在编辑器里执行扩展 API（eda.*）。
// 这里只放只读的器件库查询；写工程的操作以后按闸门分别加。
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { LedgerError } from './ledger.js'
import { PACKAGES_CODE } from './package-check.js'

export class EdaError extends Error {
  constructor(message, detail) {
    super(message)
    this.name = 'EdaError'
    this.code = 'EDITOR'
    if (detail !== undefined) this.detail = detail
  }
}

const FALLBACK_PATHS = [
  'C:\\Program Files\\lceda-pro\\lceda-pro.exe',
  'D:\\Program Files\\lceda-pro\\lceda-pro.exe',
]

function executable() {
  if (process.env.LCEDA_PRO) return process.env.LCEDA_PRO
  return FALLBACK_PATHS.find(path => existsSync(path)) ?? 'lceda-pro'
}

/** 执行一条 lceda-pro 命令，返回它的 JSON 信封 {ok, value, error}。 */
export function cli(args, { timeoutMs = 60000 } = {}) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE // 继承这个变量时 lceda-pro 会当成纯 Node 运行
  return new Promise((resolve) => {
    execFile(executable(), args, { env, encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const text = (stdout || stderr || '').replace(/^\uFEFF/u, '').trim()
        const start = text.indexOf('{')
        if (start !== -1) {
          try {
            const envelope = JSON.parse(text.slice(start))
            if (typeof envelope.ok === 'boolean') return resolve(envelope)
          } catch {}
        }
        const message = error?.code === 'ENOENT'
          ? '找不到 lceda-pro。需要嘉立创EDA专业版客户端（V4.1.60 以上），并把 lceda-pro 加进 PATH 或用环境变量 LCEDA_PRO 指定路径'
          : (text || error?.message || 'lceda-pro 没有输出').slice(0, 500)
        resolve({ ok: false, error: { code: 'CLI', message } })
      })
  })
}

/** 选一个存活的编辑器会话：优先用参数或环境变量 WISHPROOF_SESSION 指定的。 */
export async function pickSession(preferred = process.env.WISHPROOF_SESSION) {
  const alive = await aliveSessions()
  if (preferred) {
    const hit = alive.find(session => session.sessionId === preferred || String(session.renderId) === String(preferred))
    if (hit === undefined) throw new EdaError(`会话 ${preferred} 不存在或已关闭`)
    return hit.sessionId
  }
  if (alive.length === 0) throw new EdaError('没有打开的嘉立创EDA专业版窗口。先打开客户端，再用 wishproof doctor 确认已连接')
  return alive[0].sessionId
}

/**
 * 在编辑器里执行一段 async 函数体，返回它的返回值。
 * 参数以常量 ARGS 注入源码开头（不走 --args，避开 Windows 命令行约 32 KB 的长度上限）。
 */
export async function invoke(code, args, { session, timeoutMs = 60000 } = {}) {
  const sessionId = await pickSession(session)
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-eda-'))
  try {
    const file = join(dir, 'code.js')
    await writeFile(file, `const ARGS = ${JSON.stringify(args ?? {})};\n${code}`, 'utf8')
    const argv = ['invoke', '--session', sessionId, '--ext-uuid', 'eda', '--timeout', String(timeoutMs), '--code-file', file]
    const result = await cli(argv, { timeoutMs: timeoutMs + 30000 })
    if (!result.ok) throw new EdaError(`编辑器执行失败：${result.error?.message ?? '未知错误'}`, result.error)
    return result.value
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** 列出存活的会话。 */
export async function aliveSessions() {
  const listed = await cli(['session', 'list'], { timeoutMs: 20000 })
  if (!listed.ok) throw new EdaError(`读不到编辑器会话：${listed.error?.message ?? '未知错误'}`, listed.error)
  return (listed.value ?? []).filter(session => session.status === 'alive')
}

/** 列出全部会话（含已结束的），每个带 sessionId、status、origin（cli / user）、headless、title。 */
export async function listSessions({ run = cli } = {}) {
  const listed = await run(['session', 'list'], { timeoutMs: 20000 })
  if (!listed.ok) throw new EdaError(`读不到编辑器会话：${listed.error?.message ?? '未知错误'}`, listed.error)
  return listed.value ?? []
}

/**
 * 关掉程序自己开的窗口。按 lceda-pro 帮助：`session close` 对命令行开的可见窗口只结束会话、窗口留着，
 * 要加 --destroy 才连窗口一起关；关不掉（卡住）时用 `session abort` 强制关。只能用在自己开的会话上。
 */
export async function closeWindow(sessionId, { run = cli } = {}) {
  const closed = await run(['session', 'close', '--session', sessionId, '--destroy', 'true'], { timeoutMs: 30000 })
  if (closed.ok) return true
  const aborted = await run(['session', 'abort', '--session', sessionId], { timeoutMs: 30000 })
  return aborted.ok
}

// 程序专用窗口的登记：current 是在用的会话，opened 是程序开过、还没确认关掉的会话。
// 放在用户目录下，所有许愿工程共用一个窗口，换工程在同一窗口里切换。
const registryFile = () => join(process.env.WISHPROOF_HOME ?? join(homedir(), '.wishproof'), 'editor.json')
async function readRegistry() {
  const raw = await readFile(registryFile(), 'utf8').catch(() => undefined)
  try { return { current: undefined, opened: [], ...(raw ? JSON.parse(raw) : {}) } } catch { return { current: undefined, opened: [] } }
}
async function writeRegistry(registry) {
  await mkdir(join(registryFile(), '..'), { recursive: true })
  await writeFile(registryFile(), `${JSON.stringify(registry, null, 2)}
`, 'utf8')
}

/**
 * 返回程序专用窗口的会话 ID，整个程序只用这一个窗口。
 * 登记的窗口还活着、可见/隐藏也对得上就接着用；否则先把程序开过的窗口都关掉（--destroy），再新开一个。
 * 开发阶段默认开可见窗口，方便看着它画；环境变量 WISHPROOF_HEADLESS=1 时开隐藏窗口。
 * 只关自己登记过的会话，不动用户打开的窗口。
 */
export async function programWindow({ headless = process.env.WISHPROOF_HEADLESS === '1', run = cli } = {}) {
  const registry = await readRegistry()
  const sessions = await listSessions({ run })
  const current = sessions.find(s => s.sessionId === registry.current && s.status === 'alive' && s.origin === 'cli')
  if (current && Boolean(current.headless) === headless) return current.sessionId
  for (const id of new Set([...registry.opened, ...(registry.current ? [registry.current] : [])])) await closeWindow(id, { run })
  // 可见、隐藏都要写明：open 的默认值随版本变（4.1.128 默认可见，4.1.140 默认隐藏）。
  // 靠默认值时开出来的窗口对不上要求，下一次调用又会关掉重开。
  const opened = await run(['open', '--headless', String(headless)], { timeoutMs: 120000 })
  if (!opened.ok || !opened.value?.sessionId) throw new EdaError(`打不开编辑器窗口：${opened.error?.message ?? '没有返回会话'}`, opened.error)
  await writeRegistry({ current: opened.value.sessionId, opened: [opened.value.sessionId] })
  return opened.value.sessionId
}

/** 关掉程序专用窗口：卡住时，或者做完了要让出来时，下次用时重开。不是程序开的（用户的窗口）不关，返回 false。 */
export async function dropProgramWindow(sessionId, { run = cli } = {}) {
  const registry = await readRegistry()
  if (registry.current !== sessionId && !registry.opened.includes(sessionId)) return false
  const closed = await closeWindow(sessionId, { run })
  await writeRegistry({ current: undefined, opened: closed ? registry.opened.filter(id => id !== sessionId) : registry.opened })
  return closed
}

// ---- 器件库 ----

// 关键器件：芯片、晶体管、电感、连接器、晶振、变压器、磁珠、二极管、继电器、保险丝、开关、模组（阻容和 LED 不算）。
// 库里的前缀不统一，Type-C 母座有写 USBC 的。
const KEY_PREFIX = /^(U|IC|Q|L|J|CN|USB[A-Z]*|X|Y|T|FB|D|K|F|SW|MOD)$/u
// 芯片和模组必须按数据手册选外围器件。
const DATASHEET_PREFIX = /^(U|IC|MOD)$/u

/** 把器件库返回的对象整理成选型要用的字段。 */
export function normalizeDevice(raw) {
  const other = raw?.otherProperty ?? {}
  const lcsc = String(other['Supplier Part'] ?? raw?.supplierId ?? '').trim()
  const lcscName = String(other['LCSC Part Name'] ?? '')
  const designator = String(other.Designator ?? '').replace(/\?+$/u, '').trim()
  const flags = []
  if (/停产/u.test(lcscName)) flags.push('discontinued')
  if (/^C99\d{6,}$/u.test(lcsc)) flags.push('community')
  return {
    lcsc,
    mpn: String(other['Manufacturer Part'] ?? raw?.name ?? '').trim(),
    manufacturer: String(other.Manufacturer ?? raw?.manufacturer ?? ''),
    footprint: String(other['Supplier Footprint'] || raw?.footprintName || other['3D Model Title'] || ''),
    partClass: String(other['JLCPCB Part Class'] ?? ''),
    lcscName,
    value: other.Value === undefined ? undefined : String(other.Value),
    datasheet: String(other.Datasheet ?? ''),
    designator,
    // 瞬态抑制管、静电保护管才有：长期能加的工作电压（伏）。库里写成“6V”；没有的不写。
    ...(Number.parseFloat(other['Reverse Stand-Off Voltage (Vrwm)']) > 0 ? { standoff_v: Number.parseFloat(other['Reverse Stand-Off Voltage (Vrwm)']) } : {}),
    key: KEY_PREFIX.test(designator) && !/LED/iu.test(lcscName),
    needsDatasheet: DATASHEET_PREFIX.test(designator),
    flags,
  }
}

const known = value => (value === undefined || value === '' || value === '-' ? undefined : String(value))
/** 器件的规格参数。库里没写的字段是 undefined。 */
export function normalizeDetails(raw) {
  const other = raw?.otherProperty ?? {}
  return {
    ...normalizeDevice(raw),
    tolerance: known(other.Tolerance),
    voltage: known(other['Voltage Rating']) ?? known(other['Voltage-Supply(Max)']),
    dielectric: known(other['Temperature Coefficient']),
    color: known(other['Illumination Color']),
    pins: raw?.pins,
    ...(raw?.pinsError ? { pinsError: raw.pinsError } : {}),
  }
}

const GET_CODE = `const r = await eda.lib_Device.getByLcscIds(ARGS.ids);
return [].concat(r || []).map(i => ({ name: i.name, supplierId: i.supplierId, manufacturer: i.manufacturer, footprintName: i.footprintName, otherProperty: i.otherProperty }));`

const DETAILS_CODE = `const out = [];
for (const d of [].concat((await eda.lib_Device.getByLcscIds(ARGS.ids)) || [])) {
  const item = { name: d.name, supplierId: d.supplierId, manufacturer: d.manufacturer, footprintName: d.footprintName, otherProperty: d.otherProperty };
  try {
    const g = await eda.lib_Symbol.getGeometry(d.symbol.uuid, d.symbol.libraryUuid);
    item.pins = g.pins.map(p => ({ number: String(p.pinNumber), name: String(p.pinName == null ? '' : p.pinName) }));
  } catch (e) { item.pinsError = String((e && e.message) || e); }
  out.push(item);
}
return out;`

const SEARCH_CODE = `const a = ARGS;
const r = await eda.lib_Device.search(a.key, undefined, undefined, undefined, a.size, a.page);
return [].concat(r || []).map(i => ({ name: i.name, supplierId: i.supplierId, manufacturer: i.manufacturer, footprintName: i.footprintName, otherProperty: i.otherProperty }));`

const rank = item => (item.flags.includes('discontinued') ? 2 : item.flags.includes('exact') ? 0 : 1)

/** 默认的器件库：查编辑器里的嘉立创系统库。测试时换成假的。 */
export function editorLibrary({ session } = {}) {
  return {
    /** 按 C 编号取器件；库里没有的编号不出现在结果里。 */
    async getByLcscIds(ids) {
      if (ids.length === 0) return []
      const raw = await invoke(GET_CODE, { ids }, { session })
      return raw.map(normalizeDevice)
    },
    /** 取器件的规格参数和符号的每个引脚：在 getByLcscIds 的字段上加 tolerance、voltage、dielectric、color、pins。 */
    async details(ids) {
      if (ids.length === 0) return []
      const raw = await invoke(DETAILS_CODE, { ids }, { session })
      return raw.map(normalizeDetails)
    },
    /** 按 C 编号读符号的引脚号和封装丝印的线宽，选型时查封装问题用：{C编号: {pins?, silk?}}。 */
    async packages(ids) {
      if (ids.length === 0) return {}
      return invoke(PACKAGES_CODE, { ids }, { session, timeoutMs: 120000 })
    },
    /** 关键字模糊搜索。默认滤掉 C99 社区器件；型号与关键字完全相同的排在最前，停产的排最后。 */
    async search(key, { size = 20, page = 1, community = false } = {}) {
      const raw = await invoke(SEARCH_CODE, { key, size, page }, { session })
      const all = raw.map(normalizeDevice)
      const visible = community ? all : all.filter(item => !item.flags.includes('community'))
      const items = visible
        .map(item => (item.mpn.toUpperCase() === key.toUpperCase() ? { ...item, flags: [...item.flags, 'exact'] } : item))
        // 型号完全相同的排前面，停产的排最后。
        .sort((a, b) => rank(a) - rank(b))
      return { count: items.length, hiddenCommunity: all.length - visible.length, items }
    },
  }
}

// 搜索结果为空时说明是哪一种空，免得只能换关键词瞎试。
function emptyReason(key, found, page) {
  if (found.count > 0) return undefined
  if (found.hiddenCommunity > 0) {
    return `搜到 ${found.hiddenCommunity} 个，全是 C99 开头的社区器件，已隐藏（选型不接受社区器件）。系统库里没有叫这个名字的器件：换厂家的完整型号或同类器件的型号再搜；只想看一眼这些社区器件，带上 community`
  }
  if (page > 1) return `第 ${page} 页没有结果：前面几页已经是全部了`
  return `库里没有和“${key}”匹配的器件（不是被隐藏，是一个都没搜到）。换个写法再搜：只留型号的前半段（去掉封装、卷带后缀），或者换成厂家的完整型号；已经知道 C 编号就用 get 核对。同一个词不用重搜`
}

/**
 * 器件库查询，命令行 `wishproof lib` 和工具 `wish_lib` 共用。
 * search 按关键字搜；get 按 C 编号核对，库里没有的列在 missing。
 * @param {object} library
 * @param {{action: string, key?: string, size?: number, page?: number, community?: boolean, lcsc?: string[] | string}} query
 */
export async function queryLibrary(library, { action, key, size = 20, page = 1, community = false, lcsc } = {}) {
  if (action === 'search') {
    const word = String(key ?? '').trim()
    if (word === '') throw new LedgerError('BAD_ARGS', 'search 需要 key（型号或料号）')
    for (const [name, value] of [['size', size], ['page', page]]) {
      if (!Number.isInteger(value) || value < 1) throw new LedgerError('BAD_ARGS', `${name} 要是正整数`)
    }
    const found = await library.search(word, { size, page, community: community === true })
    const why = emptyReason(word, found, page)
    return why === undefined ? found : { ...found, note: why }
  }
  if (action === 'get') {
    const list = Array.isArray(lcsc) ? lcsc : String(lcsc ?? '').split(/[,\s]+/u)
    const ids = [...new Set(list.map(id => String(id).trim().toUpperCase()).filter(Boolean))]
    if (ids.length === 0) throw new LedgerError('BAD_ARGS', 'get 需要 lcsc（C 编号，可以多个）')
    const items = await library.getByLcscIds(ids)
    const found = new Set(items.map(item => item.lcsc))
    return { items, missing: ids.filter(id => !found.has(id)) }
  }
  throw new LedgerError('BAD_ARGS', 'action 取 search 或 get')
}
