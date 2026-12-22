import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PACKAGES_CODE, checkPackages, packageProblems, slotGaps } from '../src/package-check.js'
import { runWish } from '../src/run.js'
import { projectStats, statsMarkdown, statsWish } from '../src/stats.js'
import { CODE_VERSION } from '../src/version.js'

// 取自嘉立创系统库的两个 Type-C 座（mil，封装自己的坐标），只留靠近定位孔的焊盘。
// USB4105-GF-A（C3020560）：编辑器 DRC 报焊盘 B1、B12 和槽孔间距 5.71 mil，要 6。
const USB4105 = {
  pads: [
    { num: 'B1', x: 120.08, y: 93.39, angle: 0, shape: { padType: 'RECT', width: 11.811, height: 45.276, radius: 0 } },
    { num: 'A9', x: 100.39, y: 93.4, angle: 0, shape: { padType: 'RECT', width: 11.811, height: 45.276, radius: 0 } },
    { num: 'B12', x: -120.08, y: 93.39, angle: 0, shape: { padType: 'RECT', width: 11.811, height: 45.276, radius: 0 } },
    { num: '2', x: 170.08, y: 71.14, angle: 0, shape: { padType: 'OVAL', width: 31.496, height: 70.866 } },
  ],
  slots: [[['CIRCLE', 113.78, 52.25, 12.795]], [['CIRCLE', -113.78, 52.25, 12.795]]],
}
// TYPE-C-31-M-12（C165948）：同一块板上换成它之后 DRC 通过。
const TYPE_C_31 = {
  pads: [
    { num: 'B1A12', x: 125.99, y: 97.405, angle: 0, shape: { padType: 'POLYGON', path: [114.173, 122.999, 'L', 114.173, 71.819, 125.984, 71.819, 125.985, 71.819, 137.796, 71.819, 137.796, 122.999, 125.985, 122.999, 125.984, 122.999, 114.173, 122.999] } },
    { num: 'B4A9', x: 94.5, y: 97.405, angle: 0, shape: { padType: 'POLYGON', path: [106.306, 71.819, 'L', 106.306, 122.999, 94.495, 122.999, 94.494, 122.999, 82.683, 122.999, 82.683, 71.819, 94.494, 71.819, 94.495, 71.819, 106.306, 71.819] } },
  ],
  slots: [[['CIRCLE', -114.17, 47.465, 11.811]], [['CIRCLE', 114.17, 47.465, 11.811]]],
}

test('封装：焊盘离自己的槽孔不到 6 mil 的退回，数和编辑器 DRC 报的一致', () => {
  const gaps = Object.fromEntries(slotGaps(USB4105).map(item => [item.pad, Math.round(item.gap * 1000) / 1000]))
  assert.equal(gaps.B1, 5.711)
  assert.equal(gaps.B12, 5.711)
  const [problem, ...rest] = packageProblems(USB4105)
  assert.equal(rest.length, 0)
  assert.match(problem, /焊盘 B1 离槽孔 5\.71 mil、焊盘 B12 离槽孔 5\.71 mil，要 6 mil/)
  assert.match(problem, /换一个封装合格的型号/)
  assert.doesNotMatch(problem, /A9|焊盘 2 /, '够远的焊盘不列')
})

test('封装：槽孔离得够远的不报；多边形焊盘、槽孔的两种 path 写法都认', () => {
  assert.deepEqual(packageProblems(TYPE_C_31), [])
  assert.equal(Math.round(Math.min(...slotGaps(TYPE_C_31).map(item => item.gap)) * 100) / 100, 12.54)
  // 一条轮廓直接写（不套一层数组）也认；多边形槽孔按边算。
  const flat = { pads: USB4105.pads, slots: [['CIRCLE', 113.78, 52.25, 12.795]] }
  assert.match(packageProblems(flat)[0], /焊盘 B1 离槽孔 5\.71 mil/)
  const square = { pads: [{ num: '1', x: 0, y: 0, angle: 0, shape: { padType: 'RECT', width: 20, height: 10 } }], slots: [[13, -5, 'L', 23, -5, 23, 5, 13, 5]] }
  assert.match(packageProblems(square)[0], /焊盘 1 离槽孔 3 mil/)
  // 焊盘转了 90°：宽和高对调，原来离得远的一边贴过来了。
  const turned = { pads: [{ num: '1', x: 0, y: 0, angle: 90, shape: { padType: 'RECT', width: 10, height: 20 } }], slots: [[13, -5, 'L', 23, -5, 23, 5, 13, 5]] }
  assert.match(packageProblems(turned)[0], /离槽孔 3 mil/)
  assert.deepEqual(packageProblems({ ...turned, pads: [{ ...turned.pads[0], angle: 0 }] }), [])
  // 槽孔压在焊盘上：间距是 0。
  assert.match(packageProblems({ pads: square.pads, slots: [['CIRCLE', 0, 0, 2]] })[0], /离槽孔 0 mil/)
})

test('封装：没有槽孔、读不到焊盘、认不出的形状都不查，不误报', () => {
  assert.deepEqual(packageProblems({ pads: USB4105.pads }), [])
  assert.deepEqual(packageProblems({ slots: USB4105.slots }), [])
  assert.deepEqual(packageProblems({ pads: [{ num: '1', x: 0, y: 0, shape: { padType: 'STAR' } }, { num: '2' }], slots: [['CIRCLE', 0, 0, 5], 'x', ['ARC?', 1]] }), [])
  assert.deepEqual(packageProblems({ pads: [], slots: [] }), [])
})

test('封装：读数据的脚本取焊盘和多层上的实心区域；丝印、引脚的问题和槽孔的问题一起报', async () => {
  assert.match(PACKAGES_CODE, /head\.type === 'PAD'/)
  assert.match(PACKAGES_CODE, /head\.type === 'FILL' && body\.layerId === 12/)
  const library = { async packages() { return { C3020560: { pins: ['1', '1'], silk: [2.953], ...USB4105 }, C165948: { pins: ['1', '2'], silk: [10], ...TYPE_C_31 } } } }
  const found = await checkPackages(library, ['C3020560', 'C165948'])
  assert.deepEqual([...found.keys()], ['C3020560'])
  assert.equal(found.get('C3020560').length, 3)
})

test('代码版本：加载时算好，记进每条运行日志；统计里能看出记录是不是现在这版代码跑的', async (t) => {
  assert.match(CODE_VERSION, /^\d+\.\d+\.\d+\+[0-9a-f]{10}$/)
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-version-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await runWish({ project_dir: dir, wish: '做一块 555 呼吸灯板', items: [{ id: 'F1', kind: 'function', source: 'user', text: '555 驱动 LED 呼吸' }], runners: {} })
  const file = join(dir, 'wish', 'run-log.jsonl')
  const entries = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.ok(entries.length > 0)
  for (const entry of entries) assert.equal(entry.code, CODE_VERSION)

  const fresh = await projectStats(dir)
  assert.deepEqual(fresh.code, { versions: [CODE_VERSION], unversioned: 0, stale: false })
  assert.match(statsMarkdown(await statsWish({ dirs: [dir] })), /和现在一样/)

  // 旧代码跑出来的记录：版本对不上，要说出来。
  await writeFile(file, `${JSON.stringify({ at: '2026-12-21T01:44:00.000Z', stage: 'core', requested: true, code: '0.1.0+0000000000' })}\n${JSON.stringify({ at: '2026-12-21T01:45:00.000Z', stage: 'core', requested: true })}\n`, 'utf8')
  const stale = await projectStats(dir)
  assert.deepEqual(stale.code, { versions: ['0.1.0+0000000000'], unversioned: 1, stale: true })
  const all = await statsWish({ dirs: [dir] })
  assert.equal(all.code, CODE_VERSION)
  assert.match(statsMarkdown(all), /0\.1\.0\+0000000000，另有 1 条没记版本，现在是 .+不是同一版代码跑的/)

  const old = await mkdtemp(join(tmpdir(), 'wishproof-version-'))
  t.after(() => rm(old, { recursive: true, force: true }))
  await mkdir(join(old, 'wish'))
  await writeFile(join(old, 'wish', 'run-log.jsonl'), `${JSON.stringify({ at: '2026-12-21T01:44:00.000Z', stage: 'core', requested: true })}\n`, 'utf8')
  assert.equal((await projectStats(old)).code.stale, true)
  assert.match(statsMarkdown(await statsWish({ dirs: [old] })), /没记代码版本/)
})
