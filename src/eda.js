// 嘉立创EDA专业版的接入：通过 lceda-pro 命令行在编辑器里执行扩展 API（eda.*）。
// 这里只放只读的器件库查询；写工程的操作以后按闸门分别加。
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
  const listed = await cli(['session', 'list'], { timeoutMs: 20000 })
  if (!listed.ok) throw new EdaError(`读不到编辑器会话：${listed.error?.message ?? '未知错误'}`, listed.error)
  const alive = (listed.value ?? []).filter(session => session.status === 'alive')
  if (preferred) {
    const hit = alive.find(session => session.sessionId === preferred || String(session.renderId) === String(preferred))
    if (hit === undefined) throw new EdaError(`会话 ${preferred} 不存在或已关闭`)
    return hit.sessionId
  }
  if (alive.length === 0) throw new EdaError('没有打开的嘉立创EDA专业版窗口。先打开客户端，再用 wishproof doctor 确认已连接')
  return alive[0].sessionId
}

/** 在编辑器里执行一段 async 函数体（通过 __CLI__.args 取参数），返回它的返回值。 */
export async function invoke(code, args, { session, timeoutMs = 60000 } = {}) {
  const sessionId = await pickSession(session)
  // 源码走文件，避开 Windows 命令行长度和引号转义。
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-eda-'))
  try {
    const file = join(dir, 'code.js')
    await writeFile(file, code, 'utf8')
    const argv = ['invoke', '--session', sessionId, '--ext-uuid', 'eda', '--timeout', String(timeoutMs), '--code-file', file]
    if (args !== undefined) argv.push('--args', JSON.stringify(args))
    const result = await cli(argv, { timeoutMs: timeoutMs + 30000 })
    if (!result.ok) throw new EdaError(`编辑器执行失败：${result.error?.message ?? '未知错误'}`, result.error)
    return result.value
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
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
    key: KEY_PREFIX.test(designator) && !/LED/iu.test(lcscName),
    needsDatasheet: DATASHEET_PREFIX.test(designator),
    flags,
  }
}

const GET_CODE = `const r = await eda.lib_Device.getByLcscIds(__CLI__.args.ids);
return [].concat(r || []).map(i => ({ name: i.name, supplierId: i.supplierId, manufacturer: i.manufacturer, footprintName: i.footprintName, otherProperty: i.otherProperty }));`

const SEARCH_CODE = `const a = __CLI__.args;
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
