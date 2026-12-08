// 下载器件数据手册到工程目录。来源依次是器件库里登记的手册地址、立创的数据手册服务；
// 只收真正的 PDF（检查文件头和结束标记），网页一律不收。
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { LedgerError } from './ledger.js'

const LIMIT = 64 * 1024 * 1024
const RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/iu

/** 把型号变成能在 Windows 上用的文件名。 */
export function fileNameFor(mpn) {
  const name = String(mpn).replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_').trim().replace(/[ .]+$/u, '').slice(0, 120).replace(/[ .]+$/u, '')
  if (name === '') throw new LedgerError('BAD_ARGS', '型号无法用作文件名')
  return RESERVED.test(name.split('.')[0]) ? `_${name}` : name
}

async function download(url, fetchImpl) {
  if (!/^https?:\/\//iu.test(url)) throw new Error('只支持 HTTP(S) 地址')
  const response = await fetchImpl(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, redirect: 'follow', signal: AbortSignal.timeout(25000) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const data = Buffer.from(await response.arrayBuffer())
  if (data.length > LIMIT) throw new Error('文件超过 64 MiB')
  return { url: response.url || url, data }
}

const isPdf = data => data.subarray(0, 5).toString('latin1') === '%PDF-'

/** 取一份 PDF。立创的料号地址有时先回一个很短的跳转页，只从里面提取 .pdf 链接，不执行脚本。 */
export async function fetchPdf(url, fetchImpl = fetch) {
  let got = await download(url, fetchImpl)
  if (!isPdf(got.data)) {
    const page = got.data.length < 2000 ? got.data.toString('utf8').replaceAll('\\/', '/').replaceAll('&amp;', '&') : ''
    const match = /(?:window\.top\.location\.href\s*=\s*|(?:href|src)\s*=\s*)["']([^"']+\.pdf(?:\?[^"']*)?)["']/iu.exec(page)
    if (match === null) throw new Error('返回的是网页，没有拿到 PDF')
    got = await download(new URL(match[1], got.url).href, fetchImpl)
  }
  if (!isPdf(got.data) || !got.data.subarray(-4096).toString('latin1').includes('%%EOF')) throw new Error('PDF 文件头或结束标记无效')
  return got
}

/**
 * 下载一个器件的手册到 <projectDir>/<out>/<型号>.pdf。
 * @param {{projectDir: string, lcsc: string, mpn?: string, url?: string, out?: string, library?: object, fetchImpl?: Function}} args
 */
export async function fetchDatasheet({ projectDir, lcsc, mpn, url, out = 'datasheets', library, fetchImpl = fetch }) {
  const code = String(lcsc ?? '').trim().toUpperCase()
  if (!/^C\d+$/u.test(code)) throw new LedgerError('BAD_ARGS', '需要立创 C 编号，如 C7593')
  let label = mpn?.trim()
  let sources = url ? [url] : []
  if (library !== undefined && (label === undefined || sources.length === 0)) {
    const [device] = await library.getByLcscIds([code])
    if (device === undefined) throw new LedgerError('NOT_FOUND', `器件库里没有 ${code}`)
    if (label !== undefined && label !== device.mpn) throw new LedgerError('BAD_ARGS', `给出的型号 ${label} 与器件库的 ${device.mpn} 不一致`)
    label = device.mpn
    if (sources.length === 0 && /^https?:\/\//iu.test(device.datasheet)) sources.push(device.datasheet)
  }
  if (!label) throw new LedgerError('BAD_ARGS', '缺少型号：连上编辑器自动查，或用 --mpn 给出核实过的型号')
  sources.push(`https://datasheet.lcsc.com/lcsc/${code}.pdf`)

  const dir = resolve(projectDir, out)
  const inside = relative(projectDir, dir)
  if (inside.startsWith('..') || isAbsolute(inside)) throw new LedgerError('BAD_ARGS', '手册只能存到工程目录里')
  const errors = []
  for (const source of sources) {
    let got
    try {
      got = await fetchPdf(source, fetchImpl)
    } catch (error) {
      errors.push(`${source}：${error.message}`)
      continue
    }
    await mkdir(dir, { recursive: true })
    const path = join(dir, `${fileNameFor(label)}.pdf`)
    let status = 'downloaded'
    try {
      await writeFile(path, got.data, { flag: 'wx' })
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      if (!(await readFile(path)).equals(got.data)) {
        throw new LedgerError('EXISTS', `${relative(projectDir, path)} 已存在且内容不同。核对后删掉旧文件，或用 --out 换个目录`)
      }
      status = 'already_present'
    }
    return {
      status,
      lcsc: code,
      mpn: label,
      file: relative(projectDir, path).replaceAll('\\', '/'),
      url: got.url,
      bytes: got.data.length,
      sha256: createHash('sha256').update(got.data).digest('hex'),
    }
  }
  throw new LedgerError('DOWNLOAD', `没有下载到 ${code} 的手册：\n${errors.join('\n')}`)
}
