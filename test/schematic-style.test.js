import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { circuitInstructions } from '../src/gates/schematic.js'
import { DEFAULT_STYLE_PATH, StyleError, loadStyle, parseStyle, stylePath } from '../src/schematic-style.js'

test('默认风格文件：画图规范和参数都读得出来，条目名都在正文里', () => {
  const style = loadStyle(DEFAULT_STYLE_PATH)
  assert.match(style.rules, /^原理图要画成工程师手绘的样子/u)
  assert.doesNotMatch(style.rules, /程序核对的参数/u)
  assert.equal(style.config.frame.pad, 15)
  assert.equal(style.config.label.textAt, 'outer')
  for (const name of Object.values(style.config.rules)) assert.ok(style.rules.includes(`**${name}**`), name)
  // 给 Agent 的说明里附上风格全文，参数也按风格填。
  const text = circuitInstructions(style)
  assert.ok(text.includes(style.rules))
  assert.match(text, /框里四周留 15/u)
})

test('风格文件缺节、缺参数、条目名对不上、取值不对时说清楚', async () => {
  const raw = await readFile(DEFAULT_STYLE_PATH, 'utf8')
  const broken = (text, pattern) => assert.throws(() => parseStyle(text, 'x.md'), e => e instanceof StyleError && pattern.test(e.message))
  broken(raw.replace('## 画图规范', '## 规范'), /x\.md：缺“## 画图规范”一节/u)
  broken(raw.replace('```json', '```'), /缺程序核对的参数/u)
  broken(raw.replace('"frame": "框"', '"frame": "方框"'), /rules\.frame 的条目名“方框”在画图规范里找不到/u)
  broken(raw.replace('"textAt": "outer"', '"textAt": "middle"'), /label\.textAt 要写 outer 或 inner/u)
  broken(raw.replace('"power": ["top", "bottom"]', '"power": ["up"]'), /symbols\.power 要写方向列表/u)
  broken(raw.replace('"pad": 15, ', ''), /frame\.pad 要写不小于 0 的数/u)
})

test('环境变量指定别的风格文件；读不到时报 StyleError', () => {
  assert.equal(stylePath({}), DEFAULT_STYLE_PATH)
  assert.equal(stylePath({ WISHPROOF_SCHEMATIC_STYLE: 'D:/styles/mine.md' }), 'D:/styles/mine.md')
  assert.throws(() => loadStyle('D:/no/such/style.md'), e => e instanceof StyleError && /读不到原理图风格文件/u.test(e.message))
})
