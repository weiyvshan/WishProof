import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fetchDatasheet, fetchPdf, fileNameFor } from '../src/datasheet.js'

const PDF = Buffer.from('%PDF-1.7\nbody\n%%EOF\n')

/** 按地址返回预设内容的假 fetch，记下访问过的地址。 */
function fakeFetch(routes) {
  const seen = []
  const impl = async (url) => {
    seen.push(url)
    const body = routes[url]
    if (body === undefined) return new Response('not found', { status: 404 })
    return new Response(body, { status: 200 })
  }
  impl.seen = seen
  return impl
}

async function project(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-ds-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const library = {
  async getByLcscIds(ids) {
    return ids.includes('C7593') ? [{ lcsc: 'C7593', mpn: 'NE555DR', datasheet: 'https://item.example.com/ne555.html' }] : []
  },
}

test('直接拿到 PDF；短跳转页里提取 PDF 链接；普通网页和残缺 PDF 不收', async () => {
  assert.ok((await fetchPdf('https://a.test/x.pdf', fakeFetch({ 'https://a.test/x.pdf': PDF }))).data.equals(PDF))

  const redirect = '<script>window.top.location.href = "https://b.test/real.pdf";</script>'
  const fetched = await fetchPdf('https://a.test/C1.pdf', fakeFetch({ 'https://a.test/C1.pdf': redirect, 'https://b.test/real.pdf': PDF }))
  assert.ok(fetched.data.equals(PDF))

  const page = `<html>${'x'.repeat(5000)}<a href="y.pdf"></a></html>`
  await assert.rejects(fetchPdf('https://a.test/p.html', fakeFetch({ 'https://a.test/p.html': page })), /网页/)
  await assert.rejects(fetchPdf('https://a.test/bad.pdf', fakeFetch({ 'https://a.test/bad.pdf': '%PDF-1.4 truncated' })), /结束标记/)
  await assert.rejects(fetchPdf('file:///etc/passwd', fakeFetch({})), /HTTP/)
})

test('按 C 编号下载：库里登记的地址不行就换立创服务，存成型号命名的文件', async (t) => {
  const dir = await project(t)
  const fetchImpl = fakeFetch({ 'https://item.example.com/ne555.html': `<html>${'x'.repeat(3000)}</html>`, 'https://datasheet.lcsc.com/lcsc/C7593.pdf': PDF })
  const result = await fetchDatasheet({ projectDir: dir, lcsc: 'c7593', library, fetchImpl })
  assert.equal(result.status, 'downloaded')
  assert.equal(result.file, 'datasheets/NE555DR.pdf')
  assert.equal(result.mpn, 'NE555DR')
  assert.deepEqual(fetchImpl.seen, ['https://item.example.com/ne555.html', 'https://datasheet.lcsc.com/lcsc/C7593.pdf'])
  assert.ok((await readFile(join(dir, 'datasheets', 'NE555DR.pdf'))).equals(PDF))

  const again = await fetchDatasheet({ projectDir: dir, lcsc: 'C7593', library, fetchImpl })
  assert.equal(again.status, 'already_present')

  await writeFile(join(dir, 'datasheets', 'NE555DR.pdf'), '%PDF-other')
  await assert.rejects(fetchDatasheet({ projectDir: dir, lcsc: 'C7593', library, fetchImpl }), { code: 'EXISTS' })
})

/** 立创商城手册页的骨架：页面默认显示 manuals 里的第一份。 */
function szlcscPage(lcsc, manuals) {
  const productRecord = { productCode: lcsc, fileTypeVOList: [
    { fileType: 'pdf_property', detailVOList: manuals.map(fileUrl => ({ fileUrl })) },
    { fileType: 'certification_data_property', detailVOList: [{ fileUrl: '/upload/public/pdf/source/20260101/ROHS.pdf' }] },
  ] }
  return `<html>${'x'.repeat(5000)}<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { webData: { productRecord } } } })}</script></html>`
}

test('立创商城手册页：取上传日期最新的手册，列出其他版本，认证文件不算，器件不对不收', async (t) => {
  const dir = await project(t)
  const page = 'https://item.example.com/ne555.html'
  const old = '/upload/public/pdf/source/20221123/OLD.pdf'
  const latest = '/upload/public/pdf/source/20241012/NEW.pdf'
  const fetchImpl = fakeFetch({ [page]: szlcscPage('C7593', [old, latest]), [`https://atta.szlcsc.com${latest}`]: PDF })
  const result = await fetchDatasheet({ projectDir: dir, lcsc: 'C7593', library, fetchImpl })
  assert.equal(result.url, `https://atta.szlcsc.com${latest}`)
  assert.deepEqual(result.others, [`https://atta.szlcsc.com${old}`])
  assert.match(result.note, /版本/)
  assert.deepEqual(fetchImpl.seen, [page, `https://atta.szlcsc.com${latest}`])

  await assert.rejects(fetchPdf(page, fakeFetch({ [page]: szlcscPage('C1', [old]) }), { lcsc: 'C7593' }), /是 C1，不是 C7593/)
  await assert.rejects(fetchPdf(page, fakeFetch({ [page]: szlcscPage('C7593', []) }), { lcsc: 'C7593' }), /没有 PDF/)
})

test('传得慢但一直有数据就等到传完，停住不动才算超时', async () => {
  const slow = (chunks, gap, close) => async (url, { signal }) => new Response(new ReadableStream({
    async start(controller) {
      signal.addEventListener('abort', () => { try { controller.error(signal.reason) } catch { /* 已经传完 */ } })
      for (const chunk of chunks) {
        await new Promise(done => setTimeout(done, gap))
        controller.enqueue(chunk)
      }
      if (close) controller.close()
    },
  }))
  const chunks = [...PDF].map(byte => Uint8Array.of(byte))
  const got = await fetchPdf('https://a.test/x.pdf', slow(chunks, 20, true), { stallMs: 250 })
  assert.ok(got.data.equals(PDF))
  await assert.rejects(fetchPdf('https://a.test/x.pdf', slow(chunks.slice(0, 3), 1, false), { stallMs: 250 }), /0\.25 秒没有收到数据/)
})

test('网站拦截或要求人机验证时不换身份重试，报错写明手工放文件的办法', async (t) => {
  const dir = await project(t)
  const calls = []
  const blocked = async (url, init) => {
    calls.push([url, init.headers])
    return url.includes('item.example.com') ? new Response('<title>405</title>', { status: 405 }) : new Response('', { status: 404 })
  }
  await assert.rejects(fetchDatasheet({ projectDir: dir, lcsc: 'C7593', library, fetchImpl: blocked }), (error) => {
    assert.equal(error.code, 'DOWNLOAD')
    assert.match(error.message, /HTTP 405，网站拦截了自动访问/)
    assert.match(error.message, /用浏览器打开 https:\/\/item\.example\.com\/ne555\.html/)
    assert.ok(error.message.includes(join(dir, 'datasheets', 'NE555DR.pdf')))
    assert.match(error.message, /datasheet\.file 写 datasheets\/NE555DR\.pdf/)
    return true
  })
  assert.deepEqual(calls, [['https://item.example.com/ne555.html', undefined], ['https://datasheet.lcsc.com/lcsc/C7593.pdf', undefined]])

  const captcha = `<html>${'x'.repeat(3000)}请完成人机验证</html>`
  await assert.rejects(fetchPdf('https://a.test/p.html', fakeFetch({ 'https://a.test/p.html': captcha })), /要求人机验证/)
})

test('参数和型号核对', async (t) => {
  const dir = await project(t)
  const fetchImpl = fakeFetch({})
  await assert.rejects(fetchDatasheet({ projectDir: dir, lcsc: '7593', library, fetchImpl }), { code: 'BAD_ARGS' })
  await assert.rejects(fetchDatasheet({ projectDir: dir, lcsc: 'C1', library, fetchImpl }), { code: 'NOT_FOUND' })
  await assert.rejects(fetchDatasheet({ projectDir: dir, lcsc: 'C7593', mpn: 'LM358', library, fetchImpl }), /不一致/)
  await assert.rejects(fetchDatasheet({ projectDir: dir, lcsc: 'C7593', fetchImpl }), /缺少型号/)
  await assert.rejects(fetchDatasheet({ projectDir: dir, lcsc: 'C7593', mpn: 'NE555DR', out: '../x', fetchImpl }), /工程目录/)
  await assert.rejects(fetchDatasheet({ projectDir: dir, lcsc: 'C7593', mpn: 'NE555DR', fetchImpl }), { code: 'DOWNLOAD' })
})

test('文件名去掉 Windows 不允许的字符，避开保留名', () => {
  assert.equal(fileNameFor('AO3400A/T'), 'AO3400A_T')
  assert.equal(fileNameFor('CON'), '_CON')
  assert.equal(fileNameFor('ABC. '), 'ABC')
  assert.throws(() => fileNameFor(' . '))
})
