// 原理图画图风格：skills/wishproof/schematic-style.md，或环境变量 WISHPROOF_SCHEMATIC_STYLE 指向的文件。
// 文件里“## 画图规范”一节原样交给 Agent；末尾的 JSON 是程序核对用的参数。换风格就换这个文件，程序不改。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const DEFAULT_STYLE_PATH = fileURLToPath(new URL('../skills/wishproof/schematic-style.md', import.meta.url))

export class StyleError extends Error {}

const SIDES = ['top', 'bottom', 'left', 'right']
const RULE_KEYS = ['frame', 'wiring', 'pinLead', 'label', 'symbolUse', 'symbolDirection', 'attrs']
// 参数的样子：每项的类型；数组写成 ['sides']。
const SHAPE = {
  frame: { pad: 'number', fitSlack: 'number', grid: 'boolean' },
  wiring: { noWiresBetweenBlocks: 'boolean', noCrossing: 'boolean' },
  pinLead: { min: 'number', alongPin: 'boolean', noJunctionAtPin: 'boolean' },
  label: { textAt: ['outer', 'inner'], innerGap: 'number' },
  symbols: { power: 'sides', ground: 'sides', sidewaysFromPin: 'boolean' },
  attrs: { lineGap: 'number' },
}

/** 从风格文件的文字解析出 {rules（画图规范全文）, config, source}；缺东西就抛 StyleError，说清楚缺什么。 */
export function parseStyle(text, source = '风格文件') {
  const fail = message => { throw new StyleError(`${source}：${message}`) }
  const section = /^## 画图规范[ \t]*\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/mu.exec(text)
  if (!section || !section[1].trim()) fail('缺“## 画图规范”一节')
  const rules = section[1].trim()
  const block = /```json[ \t]*\r?\n([\s\S]*?)```/u.exec(text)
  if (!block) fail('缺程序核对的参数（```json 代码块）')
  let config
  try { config = JSON.parse(block[1]) } catch (error) { fail(`参数 JSON 解析不了：${error.message}`) }
  const problems = []
  for (const key of RULE_KEYS) {
    const name = config.rules?.[key]
    if (typeof name !== 'string' || !name.trim()) problems.push(`rules.${key} 要写条目名`)
    else if (!rules.includes(`**${name}**`)) problems.push(`rules.${key} 的条目名“${name}”在画图规范里找不到（要写成 **${name}**）`)
  }
  for (const [group, fields] of Object.entries(SHAPE)) {
    for (const [field, type] of Object.entries(fields)) {
      const value = config[group]?.[field]
      const where = `${group}.${field}`
      if (Array.isArray(type)) { if (!type.includes(value)) problems.push(`${where} 要写 ${type.join(' 或 ')}`) }
      else if (type === 'sides') { if (!Array.isArray(value) || value.length === 0 || value.some(v => !SIDES.includes(v))) problems.push(`${where} 要写方向列表，取 ${SIDES.join('、')}`) }
      else if (type === 'number') { if (typeof value !== 'number' || value < 0) problems.push(`${where} 要写不小于 0 的数`) }
      else if (typeof value !== type) problems.push(`${where} 要写 true 或 false`)
    }
  }
  if (problems.length) fail(problems.join('；'))
  return { rules, config, source }
}

/** 当前生效的风格文件路径。 */
export function stylePath(env = process.env) {
  return env.WISHPROOF_SCHEMATIC_STYLE || DEFAULT_STYLE_PATH
}

/** 读风格文件。每次都读，换了文件不用重启。 */
export function loadStyle(path = stylePath()) {
  let text
  try { text = readFileSync(path, 'utf8') } catch (error) { throw new StyleError(`读不到原理图风格文件 ${path}：${error.message}`) }
  return parseStyle(text, path)
}
