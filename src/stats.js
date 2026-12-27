// 运行记录的统计：退回的问题归到哪条规则、每个闸门交了几次、花了多久。
// 退回的问题是给 Agent 看的一句话，里面带着位号、坐标、网络名。这里把这些会变的部分去掉，
// 剩下的骨架当规则名：同一条检查不管落在哪个器件上，都归到同一个名字下。
// 骨架是从文字里推出来的，不是检查代码里写死的编号：改了退回的措辞，规则名跟着变。
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readJson } from './json-file.js'
import { GATES } from './ledger.js'
import { CODE_VERSION } from './version.js'

const HAN = /\p{Script=Han}/gu
const RULE_LIMIT = 30 // 规则名最多留这么多字
const IDLE_MS = 30 * 60 * 1000 // 两条记录隔得比这久，算停顿（等用户、隔夜），不计入耗时
export const UNRECORDED = '（旧记录，没记规则）'

const hanCount = text => (text.match(HAN) ?? []).length

/** 一段文字的骨架：只留汉字和全小写的字段名（tracks、attrs.name），位号、网络名、数字、坐标都去掉。 */
function skeleton(text) {
  const kept = []
  for (const token of text.matchAll(/\p{Script=Han}+|[A-Za-z_$][\w$.]*/gu)) {
    const word = token[0]
    if (/^\p{Script=Han}/u.test(word)) { kept.push(word); continue }
    if (/^[a-z_]+(\.[a-z_]+)*$/.test(word)) kept.push(` ${word} `)
  }
  return kept.join('').replace(/\s+/g, ' ').trim().replace(/^的\s*/u, '')
}

/**
 * 一条退回的问题归到哪条规则。
 * names：这块板上会出现在问题里的名字（功能块名），先整个去掉，免得同一条规则按块分成几条。
 */
export function ruleOf(message, names = []) {
  if (typeof message !== 'string') return '（不是文字）'
  let text = message
  let prefix = ''
  const style = /^规范「(.+?)」：/u.exec(text)
  if (style !== null) {
    prefix = `规范「${style[1]}」`
    text = text.slice(style[0].length)
  }
  for (const name of [...names].sort((a, b) => b.length - a.length)) if (name !== '') text = text.split(name).join(' ')
  // 引号和括号里的是具体内容（文字、坐标、料号），方向是具体取值。
  let before
  do {
    before = text
    text = text.replace(/“[^“”]*”|"[^"]*"|（[^（）]*）|\([^()]*\)|\[[^[\]]*\]/gu, ' ')
  } while (text !== before)
  text = text.replace(/朝[上下左右]/gu, '朝某侧')
  // 用户自己画的原理图里网络名可能是小写或中文，骨架分不出来：按提到网络的几种固定说法去掉。
  text = text
    .replace(/^\S+(?= 在第 \d+ 层)/u, ' ')
    .replace(/(网络|的电源) [^\s：，；。]+/gu, '$1 ')
    .replace(/^currents\.\S+(?= 要写成)/u, 'currents ')
  // 没有系统预算的老工程拿不到功能块名：按问题里提到功能块的几种固定说法去掉块名。
  text = text
    .replace(/(^|和 )[^，：]+? 的(说明|公式|标题)/gu, '$1功能块的$2')
    .replace(/^[^，：的]+? 和 [^，：的]+? 的框重叠/u, '功能块和功能块的框重叠')
    .replace(/^[^，：的]+? 的框(?!里)/u, '功能块的框')
    .replace(/不在 [^，：]+? 的框里/gu, '不在功能块的框里')
    .replace(/超出了 [^，：]+? 框里的区域/gu, '超出了功能块框里的区域')
  // 冒号后面多半是改法，逗号后面多半是补充：前半句够长就只留前半句，太短（如“网络 VBUS：”）就接着往后取。
  let rule = ''
  for (const part of text.split(/[：，；。]/u)) {
    rule = `${rule} ${skeleton(part)}`.trim()
    if (hanCount(rule) >= 6) break
  }
  rule = [...rule].slice(0, RULE_LIMIT).join('').trim()
  if (rule === '') rule = '（没有可归类的文字）'
  return prefix === '' ? rule : `${prefix} ${rule}`
}

/** 一份退回清单按规则分组：Map 规则名 → 这条规则的各条问题在清单里的序号，都按清单里的先后。 */
export function groupRules(rejected, names = []) {
  const groups = new Map()
  for (const [index, message] of rejected.entries()) {
    const rule = ruleOf(message, names)
    if (groups.has(rule)) groups.get(rule).push(index)
    else groups.set(rule, [index])
  }
  return groups
}

/** 一份退回清单按规则计数：{规则名: 条数}，条数多的在前。 */
export function countRules(rejected, names = []) {
  const groups = groupRules(Array.isArray(rejected) ? rejected : [], names)
  return sorted(Object.fromEntries([...groups].map(([rule, indexes]) => [rule, indexes.length])))
}

const sorted = counts => Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh')))

/** 这个工程里会出现在退回问题里的名字：系统预算里的功能块名。没有预算时为空。 */
export async function projectNames(projectDir) {
  const budget = await readJson(projectDir, 'wish/budget.json').catch(() => undefined) // 只用来归类，读不了不耽误统计
  const blocks = budget?.blocks ?? budget?.budget?.blocks
  return Array.isArray(blocks) ? blocks.map(block => block?.name).filter(name => typeof name === 'string' && name.trim() !== '') : []
}

async function readLog(projectDir) {
  const raw = await readFile(join(projectDir, 'wish', 'run-log.jsonl'), 'utf8').catch(() => undefined)
  if (raw === undefined) return undefined
  const entries = []
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    try { entries.push(JSON.parse(line)) } catch { /* 写到一半的行不算 */ }
  }
  return entries
}

const emptyGate = () => ({ checks: 0, checks_rejected: 0, runs_rejected: 0, passed: 0, failed: 0, problems: 0, active_s: 0, rules: {} })

function addRules(into, rules) {
  for (const [rule, count] of Object.entries(rules)) into[rule] = (into[rule] ?? 0) + count
}

/**
 * 一个工程的运行记录统计。
 * 每个闸门：checks / checks_rejected 预检几次、其中几次有问题，
 * runs_rejected 正式交被退回几次，passed / failed 登记了几次通过、不通过，problems 退回的问题总条数，
 * rules 这些问题按规则的条数，active_s 花在这个闸门上的秒数。
 * 耗时的算法：相邻两条记录的间隔记在后一条所在的闸门上；隔了 30 分钟以上的算停顿，单独记在 idle 里。
 * 它包含模型思考、写脚本、等用户回答的时间，程序分不开。
 */
export async function projectStats(projectDir) {
  const entries = await readLog(projectDir)
  if (entries === undefined) return { dir: projectDir, missing: true }
  const names = await projectNames(projectDir)
  const gates = {}
  const who = { hosts: new Set(), models: new Set(), sessions: new Set(), codes: new Set() }
  let unversioned = 0
  let last
  let idle = 0
  let idleMs = 0
  for (const entry of entries) {
    const at = Date.parse(entry.at)
    const gap = last !== undefined && Number.isFinite(at) ? at - last : 0
    if (Number.isFinite(at)) last = at
    if (entry.host) who.hosts.add(entry.host)
    if (entry.model) who.models.add(entry.model)
    if (entry.session) who.sessions.add(entry.session)
    if (entry.code) who.codes.add(entry.code)
    else unversioned += 1
    if (!GATES.includes(entry.stage)) continue
    const gate = gates[entry.stage] ??= emptyGate()
    if (gap > IDLE_MS) { idle += 1; idleMs += gap } else gate.active_s += gap / 1000
    if (entry.requested || entry.invalidated || entry.reopened || entry.blocked !== undefined) continue
    const list = Array.isArray(entry.rejected) ? entry.rejected : undefined
    const count = list !== undefined ? list.length : typeof entry.rejected === 'number' ? entry.rejected : 0
    if (entry.check) {
      gate.checks += 1
      if (entry.ok === false) gate.checks_rejected += 1
    } else if (entry.ok === false) {
      gate.runs_rejected += 1
    } else if (entry.status !== undefined) {
      if (entry.status === 'pass') gate.passed += 1
      else if (entry.status === 'fail') gate.failed += 1
      continue
    } else continue
    if (count === 0) continue
    gate.problems += count
    if (entry.rules !== null && typeof entry.rules === 'object') addRules(gate.rules, entry.rules)
    else if (list !== undefined) addRules(gate.rules, countRules(list, names))
    else addRules(gate.rules, { [UNRECORDED]: count })
  }
  const ordered = {}
  for (const name of GATES) {
    if (gates[name] === undefined) continue
    ordered[name] = { ...gates[name], active_s: Math.round(gates[name].active_s), rules: sorted(gates[name].rules) }
  }
  const first = Date.parse(entries[0]?.at)
  return {
    dir: projectDir,
    entries: entries.length,
    ...(Number.isFinite(first) ? { from: entries[0].at, to: entries.at(-1).at } : {}),
    ...(who.hosts.size > 0 ? { hosts: [...who.hosts] } : {}),
    ...(who.models.size > 0 ? { models: [...who.models] } : {}),
    ...(who.sessions.size > 0 ? { sessions: who.sessions.size } : {}),
    idle: { gaps: idle, seconds: Math.round(idleMs / 1000) },
    // 这份记录是哪几版代码跑出来的；stale 为真是其中有和现在这版不一样的，或有没记版本的旧记录。
    code: { versions: [...who.codes], unversioned, stale: unversioned > 0 || [...who.codes].some(code => code !== CODE_VERSION) },
    gates: ordered,
  }
}

/** 几个工程合在一起：每个闸门的数相加，规则的条数相加。 */
function total(projects) {
  const gates = {}
  for (const project of projects) {
    for (const [name, gate] of Object.entries(project.gates ?? {})) {
      const sum = gates[name] ??= emptyGate()
      for (const key of Object.keys(sum)) if (key !== 'rules') sum[key] += gate[key]
      addRules(sum.rules, gate.rules)
    }
  }
  const ordered = {}
  for (const name of GATES) if (gates[name] !== undefined) ordered[name] = { ...gates[name], rules: sorted(gates[name].rules) }
  return ordered
}

/**
 * 统计一个或几个工程的运行记录。
 * @param {{dirs: string[], top?: number}} args top：每个闸门只列条数最多的前几条规则，缺省全列
 */
export async function statsWish({ dirs, top }) {
  const projects = await Promise.all(dirs.map(dir => projectStats(dir)))
  const found = projects.filter(project => !project.missing)
  const trim = gates => (top === undefined ? gates : Object.fromEntries(Object.entries(gates).map(([name, gate]) => [name, { ...gate, rules: Object.fromEntries(Object.entries(gate.rules).slice(0, top)) }])))
  return {
    code: CODE_VERSION,
    projects: projects.map(project => (project.missing ? project : { ...project, gates: trim(project.gates) })),
    ...(found.length > 1 ? { total: trim(total(found)) } : {}),
    note: `规则名是从退回的文字里去掉位号、坐标、网络名后剩下的骨架，改了措辞就会变。active_s 是相邻两条记录的间隔之和，含模型思考和等用户的时间，隔了 ${IDLE_MS / 60000} 分钟以上的算停顿、不计入。${UNRECORDED}是加上规则统计之前的预检记录，只有条数`,
  }
}

function codeNote(code, current) {
  if (code.versions.length === 0) return '没记代码版本（加上版本记录之前跑的）'
  const others = code.versions.filter(version => version !== current)
  const old = code.unversioned > 0 ? `，另有 ${code.unversioned} 条没记版本` : ''
  if (others.length === 0) return `代码版本 ${current}（和现在一样）${old}`
  return `代码版本 ${code.versions.join('、')}${old}，现在是 ${current}：不是同一版代码跑的，闸门查的东西可能不一样`
}

const minutes = seconds => (seconds >= 60 ? `${Math.round(seconds / 6) / 10} 分` : `${seconds} 秒`)

function gateTable(gates) {
  const lines = ['| 闸门 | 预检（有问题/总数） | 正式交被退回 | 通过 | 不通过 | 问题条数 | 耗时 |', '|---|---|---|---|---|---|---|']
  for (const [name, gate] of Object.entries(gates)) {
    lines.push(`| ${name} | ${gate.checks_rejected}/${gate.checks} | ${gate.runs_rejected} | ${gate.passed} | ${gate.failed} | ${gate.problems} | ${minutes(gate.active_s)} |`)
  }
  return lines
}

function ruleTable(gates) {
  const rows = []
  for (const [name, gate] of Object.entries(gates)) for (const [rule, count] of Object.entries(gate.rules)) rows.push([name, rule, count])
  if (rows.length === 0) return ['没有退回的问题。']
  rows.sort((a, b) => b[2] - a[2])
  return ['| 闸门 | 规则 | 条数 |', '|---|---|---|', ...rows.map(([name, rule, count]) => `| ${name} | ${rule.replaceAll('|', '\\|')} | ${count} |`)]
}

/** statsWish 的结果写成给人看的 Markdown。 */
export function statsMarkdown(stats) {
  const out = []
  const section = (title, gates) => out.push(`## ${title}`, '', ...gateTable(gates), '', '退回的问题按规则：', '', ...ruleTable(gates), '')
  for (const project of stats.projects) {
    if (project.missing) { out.push(`## ${project.dir}`, '', '没有运行记录（wish/run-log.jsonl）。', ''); continue }
    const facts = [
      `${project.entries} 条记录`,
      project.from ? `${project.from} ～ ${project.to}` : '',
      project.hosts ? `宿主 ${project.hosts.join('、')}` : '',
      project.models ? `模型 ${project.models.join('、')}` : '',
      project.idle.gaps > 0 ? `停顿 ${project.idle.gaps} 次共 ${minutes(project.idle.seconds)}` : '',
      codeNote(project.code, stats.code),
    ].filter(Boolean).join('；')
    section(project.dir, project.gates)
    out.splice(out.lastIndexOf(`## ${project.dir}`) + 1, 0, '', facts)
  }
  if (stats.total !== undefined) section(`合计（${stats.projects.filter(project => !project.missing).length} 个工程）`, stats.total)
  out.push(stats.note, '')
  return out.join('\n')
}
