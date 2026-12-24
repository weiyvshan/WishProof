import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { drawSheets, pinEnds, placer } from '../src/kicad-draw.js'
import { parseSexpr, placedSymbols } from '../src/kicad.js'
import { fillPage, reviewModules } from '../src/module-review.js'

const LIB = `(lib_symbols
  (symbol "L:R" (pin_numbers hide) (pin_names (offset 0)) (symbol "R_0_1" (rectangle (start -1 -2) (end 1 2) (stroke (width 0)) (fill (type none))))
    (symbol "R_1_1" (pin passive line (at 0 5 270) (length 3) (name "~" (effects)) (number "1" (effects))) (pin passive line (at 0 -5 90) (length 3) (name "~" (effects)) (number "2" (effects)))))
  (symbol "L:U" (symbol "U_0_1" (rectangle (start -5 -5) (end 5 5) (stroke (width 0)) (fill (type background))) (arc (start -1 5) (mid 0 4) (end 1 5)))
    (symbol "U_1_1" (pin input line (at -8 2 0) (length 3) (name "~{EN}" (effects)) (number "1" (effects))) (pin input line (at 9 9 0) (length 3) hide (name "NC" (effects)) (number "9" (effects))))
    (symbol "U_2_1" (pin input line (at -8 -2 0) (length 3) (name "B<1>" (effects)) (number "2" (effects)))))
  (symbol "power:GND" (power) (symbol "GND_1_1" (pin power_in line (at 0 0 270) (length 0) hide (name "GND" (effects)) (number "1" (effects))))))`
const symbol = (ref, lib, at, extra = '', value = '1k') => `(symbol (lib_id "${lib}") (at ${at}) ${extra} (uuid "u-${ref}-${at}") (property "Reference" "${ref}" (at 10 20 0) (effects (font (size 1.27 1.27)))) (property "Value" "${value}" (at 10 24 0) (effects (font (size 1.27 1.27)))))`
const page = body => `(kicad_sch (version 20231120) (uuid "top") (paper "A4") ${LIB} ${body})`
const render = (body) => { const files = new Map([['x.kicad_sch', page(body)]]); return drawSheets(files, placedSymbols(files, ['x.kicad_sch'], { project: 'x', locate: () => undefined })) }

test('符号的旋转和镜像：引脚落在 KiCad 画的位置', () => {
  const library = new Map([['L:R', parseSexpr(page('')).find(item => item[0] === 'lib_symbols')[1]]])
  // 1 脚在符号上方 5。KiCad 逆时针转，图页的 Y 向下。
  for (const [at, extra, first] of [['50 50 0', '', [50, 45]], ['50 50 90', '', [45, 50]], ['50 50 180', '', [50, 55]], ['50 50 270', '', [55, 50]], ['50 50 0', '(mirror x)', [50, 55]], ['50 50 90', '(mirror y)', [55, 50]], ['50 50 90', '(mirror x)', [45, 50]]]) {
    const node = parseSexpr(symbol('R1', 'L:R', at, extra))
    assert.deepEqual(pinEnds(node, library)[0], { number: '1', at: first }, `${at} ${extra}`)
    assert.deepEqual(placer(node).xf([0, 5]), first)
  }
})

test('画图：器件带位号和外框，隐藏的不画，特殊字符不会变成标签', () => {
  const [sheet] = render(`${symbol('R1', 'L:R', '50 50 0', '', '<b>&\\"x')} ${symbol('U1', 'L:U', '100 100 0', '(unit 1)')} ${symbol('U1', 'L:U', '150 100 0', '(unit 2)')} ${symbol('#PWR1', 'power:GND', '50 60 0', '', 'GND')}
    (wire (pts (xy 50 55) (xy 50 60))) (junction (at 50 58)) (no_connect (at 9 9)) (global_label "CLK" (at 20 20 180)) (label "net" (at 30 30 0)) (text "note\\nline" (at 5 5 0)) (polyline (pts (xy 0 0) (xy 9 0)))`)
  assert.deepEqual([sheet.width, sheet.height, Object.keys(sheet.boxes)], [297, 210, ['R1', 'U1']])
  assert.deepEqual(sheet.boxes.R1, [[49, 45, 51, 55]])
  assert.equal(sheet.boxes.U1.length, 2, '多单元各有一个框')
  assert.equal(sheet.svg.match(/class="part"/gu).length, 3)
  assert.match(sheet.svg, /&lt;b&gt;&amp;&quot;x/u)
  assert.doesNotMatch(sheet.svg, /<b>/u)
  assert.match(sheet.svg, /text-decoration="overline">EN<\/tspan>/u)
  assert.match(sheet.svg, /B&lt;1&gt;/u)
  assert.doesNotMatch(sheet.svg, />NC</u, '隐藏的引脚')
  assert.match(sheet.svg, /class="mark"[\s\S]*GND/u, '电源符号画出来，但不算器件')
  for (const kind of ['wire', 'dot', 'open', 'tag', 't-label', 'body']) assert.match(sheet.svg, new RegExp(`class="${kind}"`, 'u'))
  assert.match(sheet.svg, /M99 95A1 1 0 0 \d 101 95/u, '圆弧过三点')
  assert.doesNotMatch(sheet.svg, /NaN|undefined/u)
})

test('图纸大小：竖放、自定义、没写', () => {
  const size = (paper) => { const files = new Map([['x.kicad_sch', page(symbol('R1', 'L:R', '1 1 0')).replace('(paper "A4")', paper)]]); const [{ width, height }] = drawSheets(files, placedSymbols(files, ['x.kicad_sch'], { project: 'x', locate: () => undefined })); return [width, height] }
  assert.deepEqual([size('(paper "A4" portrait)'), size('(paper "User" 100 80)'), size('')], [[210, 297], [100, 80], [297, 210]])
})

const part = (ref, value, pins) => ({ ref, value, footprint: 'L:X', side: 'top', pins: pins.map(([number, net]) => ({ number, name: '', net })) })
async function folder(t) {
  const from = await mkdtemp(join(tmpdir(), 'wishproof-review-'))
  t.after(() => rm(from, { recursive: true, force: true }))
  for (const dir of ['plan', 'source', 'datasheets', 'lib/sensor-x']) await mkdir(join(from, dir), { recursive: true })
  const put = (name, data) => writeFile(join(from, name), typeof data === 'string' ? data : JSON.stringify(data))
  await put('netlist.json', { format: 2, verified: true, ok: true, source: { name: 'x', type: 'local', project: 'x' }, areas: [{ texts: ['A'], refs: ['R1', 'R2', 'U1'] }], parts: [part('U1', 'SHT99', [['1', 'A'], ['2', 'B']]), part('R1', '1k', [['1', 'A'], ['2', 'B']]), part('R2', '1k', [['1', 'A'], ['2', 'B']])] })
  await put('import.json', { source: { name: 'x', licenses: [] } })
  await put('source/x.kicad_pro', '{}')
  await put('source/x.kicad_sch', page(`${symbol('U1', 'L:U', '100 100 0', '(unit 1)')} ${symbol('R1', 'L:R', '50 50 0')} ${symbol('R2', 'L:R', '60 50 0')}`))
  await put('datasheets/SHT99-DIS.pdf', '')
  const plan = by => ({ modules: [{ id: 'sensor-x', category: '传感器', function: '测温', why: 'x', core: 'U1', parts: [{ ref: 'U1', why: `${by} </script><img src=x>` }, { ref: 'R1', why: `${by} 手册第 3 页要求` }] }], left: [{ ref: 'R2', why: `${by} 共用` }] })
  await put('plan/a.json', plan('a'))
  await put('plan/b.json', plan('b'))
  return { from, put, plan }
}
const dataOf = async file => JSON.parse(/<script id="data"[^>]*>(.*?)<\/script>/su.exec(await readFile(file, 'utf8'))[1])

test('审核页：一个文件，带上图、归属、理由、手册和要定的事', async (t) => {
  const { from, put, plan } = await folder(t)
  const final = { ...plan('a'), drafts: ['a.json', 'b.json'], questions: [{ refs: ['R1'], ask: '改不改？', why: '手册第 3 页', suggest: '改' }] }
  await put('plan/final.json', final)
  const options = { from, plan: join(from, 'plan', 'final.json'), library: join(from, 'lib') }
  assert.deepEqual(await reviewModules(options), { page: join(from, 'plan', 'review.html'), modules: 1, questions: 1, drafts: [] })
  const data = await dataOf(join(from, 'plan', 'review.html'))
  assert.equal(data.modules[0].parts[0].why, 'a </script><img src=x>', '理由里的标签不会冲破页面')
  assert.deepEqual([data.modules[0].short, data.modules[0].book, data.modules[0].near], ['传感器 SHT99', '../datasheets/SHT99-DIS.pdf', [{ ref: 'R2', why: 'a 共用' }]])
  assert.deepEqual([data.questions[0].module, data.questions[0].book], ['sensor-x', '../datasheets/SHT99-DIS.pdf'])
  assert.deepEqual([Object.keys(data.sheets[0].boxes).sort(), data.problems], [['R1', 'R2', 'U1'], []])
  assert.ok(!(await readFile(join(from, 'plan', 'review.html'), 'utf8')).includes('__DATA__'))

  // 切好的草稿：接口、注意事项、还缺什么。
  await put('lib/sensor-x/module.json', { parts: [{ ref: 'U1', source_ref: 'U1' }, { ref: 'R1', source_ref: 'R1' }], nets: [{ name: 'A', source_net: 'A' }], ports: [{ net: 'A', role: 'signal_in' }], no_connect: [], changes: [], card: { notes: [{ text: '远离热源', cite: [{ source: 'ds', page: 2 }] }] } })
  assert.deepEqual((await reviewModules(options)).drafts, ['sensor-x'])
  await put('lib/sensor-x/drawn.json', {})
  await put('lib/sensor-x/schematic.png', '')
  await reviewModules(options)
  const { draft } = (await dataOf(join(from, 'plan', 'review.html'))).modules[0]
  assert.deepEqual([draft.picture, draft.image, draft.approval, draft.bound, draft.waiting], ['data:image/png;base64,', '../lib/sensor-x/schematic.png', undefined, undefined, true])
  assert.deepEqual([draft.ports, draft.notes], [[{ net: 'A', role: '信号输入', outside: '原图接 R2' }], [{ text: '远离热源', page: 2 }]])
  assert.ok(draft.gaps.length > 0)

  // 没画图的不问入不入库；画好的要用户自己批准过才算完，代审的不算。
  const module = JSON.parse(await readFile(join(from, 'lib/sensor-x/module.json'), 'utf8'))
  const waits = async (approval) => { await put('lib/sensor-x/module.json', { ...module, approval }); await reviewModules(options); return (await dataOf(join(from, 'plan', 'review.html'))).modules[0].draft.waiting }
  assert.deepEqual([await waits({ by: '子代理', at: '2026-12-25', delegated: true }), await waits({ by: '用户', at: '2026-12-25' })], [true, false])
  await rm(join(from, 'lib/sensor-x/drawn.json'))
  assert.equal(await waits(undefined), false)

  // 审过的结论带进页面；审过之后器件变了的要重新审。
  const at = '2026-12-25'
  await put('plan/final.json', { ...final, reviews: [{ topic: 'sensor-x', words: '没问题', at, refs: ['R1', 'U1'] }, { topic: 'left', words: '没问题', at, refs: ['R9'] }, { topic: '改不改？', words: '按建议', at }] })
  await reviewModules(options)
  const reviewed = await dataOf(join(from, 'plan', 'review.html'))
  assert.deepEqual([reviewed.modules[0].review, reviewed.leftReview, reviewed.questions[0].review], [{ words: '没问题', at, stale: false }, { words: '没问题', at, stale: true }, { words: '按建议', at, stale: false }])

  // 还没定下来的也能看，但写明问题。
  await put('plan/final.json', { ...final, modules: [{ ...final.modules[0], parts: [final.modules[0].parts[0]] }], left: [...final.left, { ref: 'R1', why: 'x' }], questions: undefined })
  assert.match((await reviewModules(options)).problems.join(), /R1 说法不一/u)
  await assert.rejects(reviewModules({ from }), { code: 'BAD_ARGS' })
})

test('写进页面的数据原样读得回来', () => {
  const data = { a: '</script>$&$1<!--', b: '\u2028' }
  assert.deepEqual(JSON.parse(fillPage('<<__DATA__>>', data).slice(2, -2)), data)
  assert.ok(!fillPage('__DATA__', data).includes('<'))
})

test('审核页：库里已有旧版时，标出这一版新加、改过的说明和要求', async (t) => {
  const { from, put, plan } = await folder(t)
  await put('plan/final.json', { ...plan('a'), drafts: ['a.json', 'b.json'] })
  const module = (version, notes, needs, more = {}) => ({ id: 'sensor-x', version, parts: [{ ref: 'U1', source_ref: 'U1', mpn: 'X' }], nets: [{ name: 'A', source_net: 'A' }], ports: [{ net: 'A', role: 'signal_in', needs }], no_connect: [], sources: [{ id: 'ds', mpn: 'X' }, { id: 'guide', mpn: 'Y', title: '设计指南' }], card: { core: 'U1', notes }, ...more })
  await mkdir(join(from, 'old', 'sensor-x'), { recursive: true })
  await put('old/sensor-x/module.json', module(1, [{ text: '远离热源' }, { text: '旧的' }], ['要上拉'], { changes: [{ what: '切出', why: 'x' }] }))
  await put('lib/sensor-x/module.json', module(2, [{ text: '远离热源' }, { text: '铣槽', stage: ['choose', 'layout'], cite: [{ source: 'guide', page: 8 }] }], ['要上拉', '接 3.3V'], { changes: [{ what: '切出', why: 'x' }, { what: '补说明', why: 'y' }] }))
  const file = join(from, 'plan', 'review.html')
  const draftOf = async (libraries) => { await reviewModules({ from, plan: join(from, 'plan', 'final.json'), library: join(from, 'lib') }, { libraries }); return (await dataOf(file)).modules[0].draft }
  const draft = await draftOf([{ dir: join(from, 'old') }])
  assert.deepEqual(draft.update, { from: 1, to: 2, same: false, why: ['补说明'] })
  assert.deepEqual(draft.needs, ['A：接 3.3V'])
  assert.deepEqual(draft.notes, [{ text: '远离热源' }, { text: '铣槽', from: '设计指南 第 8 页', stage: '挑模块、布局布线', fresh: true }])
  // 库里没有旧版的，和以前一样。
  const alone = await draftOf([])
  assert.deepEqual([alone.update, alone.needs, alone.notes.some(note => note.fresh)], [undefined, undefined, false])
})
