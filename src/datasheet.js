// 下载器件数据手册到工程目录。来源依次是器件库里登记的手册地址、立创的数据手册服务；
// 只收真正的 PDF（检查文件头和结束标记）。立创商城的手册页再解析一层，取出里面的 PDF 地址；其他网页一律不收。
// 网站拦截自动访问或要求人机验证时不绕过，在报错里写明怎么手工放文件。
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { LedgerError } from './ledger.js'

const LIMIT = 64 * 1024 * 1024
const STALL_MS = 25000
const SZLCSC_FILES = 'https://atta.szlcsc.com'
const RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/iu

/** 把型号变成能在 Windows 上用的文件名。 */
export function fileNameFor(mpn) {
  const name = String(mpn).replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_').trim().replace(/[ .]+$/u, '').slice(0, 120).replace(/[ .]+$/u, '')
  if (name === '') throw new LedgerError('BAD_ARGS', '型号无法用作文件名')
  return RESERVED.test(name.split('.')[0]) ? `_${name}` : name
}

/**
 * 限时按“多久没有收到数据”算，不按总时长算：有的厂商官网传得慢，几 MB 的手册要一分钟，但一直在传。
 * 不冒充浏览器：立创商城会拦下假的浏览器标识，用 Node 自带的标识可以正常访问。
 */
async function download(url, fetchImpl, stallMs) {
  if (!/^https?:\/\//iu.test(url)) throw new Error('只支持 HTTP(S) 地址')
  const controller = new AbortController()
  let timer
  const wait = () => {
    clearTimeout(timer)
    timer = setTimeout(() => controller.abort(new Error(`${stallMs / 1000} 秒没有收到数据`)), stallMs)
  }
  wait()
  try {
    const response = await fetchImpl(url, { redirect: 'follow', signal: controller.signal })
    if ([401, 403, 405, 429].includes(response.status)) throw new Error(`HTTP ${response.status}，网站拦截了自动访问`)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const chunks = []
    let size = 0
    for await (const chunk of response.body ?? []) {
      wait()
      size += chunk.length
      if (size > LIMIT) throw new Error('文件超过 64 MiB')
      chunks.push(chunk)
    }
    return { url: response.url || url, data: Buffer.concat(chunks) }
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason
    throw error.cause?.code ? new Error(`连接失败（${error.cause.code}）`) : error
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

const isPdf = data => data.subarray(0, 5).toString('latin1') === '%PDF-'

/**
 * 立创商城手册页（item.szlcsc.com/datasheet/…）里登记的手册地址，按上传日期从新到旧；不是这种页面时返回 undefined。
 * 同一个器件可能挂着新旧几版，页面默认显示的不一定是最新的。
 */
function szlcscManuals(page, lcsc) {
  const json = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/u.exec(page)?.[1]
  if (json === undefined) return undefined
  let product
  try {
    product = JSON.parse(json).props?.pageProps?.webData?.productRecord
  } catch {
    return undefined
  }
  if (!product) return undefined
  if (lcsc !== undefined && product.productCode !== lcsc) throw new Error(`页面上的器件是 ${product.productCode}，不是 ${lcsc}`)
  const uploaded = path => /\/(\d{8})\//u.exec(path)?.[1] ?? ''
  return [].concat(product.fileTypeVOList ?? [])
    .filter(group => group?.fileType === 'pdf_property')
    .flatMap(group => group.detailVOList ?? [])
    .map(file => String(file?.fileUrl ?? ''))
    .filter(path => /\.pdf$/iu.test(path))
    .sort((a, b) => uploaded(b).localeCompare(uploaded(a)))
    .map(path => new URL(path, SZLCSC_FILES).href)
}

/**
 * 取一份 PDF。网页只认两种：立创商城的手册页，和立创料号地址先回的很短的跳转页。只从里面取 PDF 地址，不执行脚本。
 * 手册页上还有别的版本时，地址列在 others 里。
 */
export async function fetchPdf(url, fetchImpl = fetch, { lcsc, stallMs = STALL_MS } = {}) {
  let got = await download(url, fetchImpl, stallMs)
  let others = []
  if (!isPdf(got.data)) {
    const page = got.data.toString('utf8')
    const manuals = szlcscManuals(page, lcsc)
    if (manuals?.length === 0) throw new Error('立创商城的手册页上没有 PDF')
    let target = manuals?.[0]
    others = manuals?.slice(1) ?? []
    if (target === undefined && got.data.length < 2000) {
      const match = /(?:window\.top\.location\.href\s*=\s*|(?:href|src)\s*=\s*)["']([^"']+\.pdf(?:\?[^"']*)?)["']/iu.exec(page.replaceAll('\\/', '/').replaceAll('&amp;', '&'))
      if (match !== null) target = new URL(match[1], got.url).href
    }
    if (target === undefined) throw new Error(/captcha|人机验证|安全验证|滑动验证/iu.test(page) ? '网站要求人机验证' : '返回的是网页，没有拿到 PDF')
    got = await download(target, fetchImpl, stallMs)
  }
  if (!isPdf(got.data) || !got.data.subarray(-4096).toString('latin1').includes('%%EOF')) throw new Error('PDF 文件头或结束标记无效')
  return { ...got, others }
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
  if (!label) throw new LedgerError('BAD_ARGS', '缺少型号：连上编辑器自动查，或用 mpn 给出核实过的型号')
  sources.push(`https://datasheet.lcsc.com/lcsc/${code}.pdf`)

  const dir = resolve(projectDir, out)
  const inside = relative(projectDir, dir)
  if (inside.startsWith('..') || isAbsolute(inside)) throw new LedgerError('BAD_ARGS', '手册只能存到工程目录里')
  const path = join(dir, `${fileNameFor(label)}.pdf`)
  const file = relative(projectDir, path).replaceAll('\\', '/')
  const errors = []
  for (const source of sources) {
    let got
    try {
      got = await fetchPdf(source, fetchImpl, { lcsc: code })
    } catch (error) {
      errors.push(`${source}：${error.message}`)
      continue
    }
    await mkdir(dir, { recursive: true })
    let status = 'downloaded'
    try {
      await writeFile(path, got.data, { flag: 'wx' })
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      if (!(await readFile(path)).equals(got.data)) {
        throw new LedgerError('EXISTS', `${relative(projectDir, path)} 已存在且内容不同。核对后删掉旧文件，或用 out 换个目录`)
      }
      status = 'already_present'
    }
    return {
      status,
      lcsc: code,
      mpn: label,
      file,
      url: got.url,
      bytes: got.data.length,
      sha256: createHash('sha256').update(got.data).digest('hex'),
      ...(got.others.length > 0 ? { others: got.others, note: '页面上挂着几份手册，下载的是上传日期最新的一份。引用页码前先确认版本' } : {}),
    }
  }
  throw new LedgerError('DOWNLOAD', [
    `没有下载到 ${code}（${label}）的手册：`,
    ...errors,
    `请用户自己下载：用浏览器打开 ${sources[0].startsWith('https://datasheet.lcsc.com/') ? `厂商官网或立创商城，按 ${code} 找到手册` : sources[0]}，把 PDF 存成 ${path}。`,
    `放好后不用再运行 datasheet，选型里的 datasheet.file 写 ${file}。`,
  ].join('\n'))
}
