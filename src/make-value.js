// 制造要求（层数、位号不印、贴片方式、拼板）和用户同意的放宽，value 的写法和读法。
// 和板框、安装孔一样，整句对得上才认：认错了会把用户要的位号省掉，或者放宽用户没同意的规则。
import { normalize } from './board-value.js'

const valueOf = item => (normalize(item.value).trim() !== '' ? item.value : item.text)
const tight = item => normalize(valueOf(item)).trim().replace(/[,;.\s]+$/u, '')

// ---------- 层数 ----------

const LAYERS_FORMAT = '层数写成“2”或“4”'
const NUMBERS = { 一: 1, 二: 2, 两: 2, 双: 2, 四: 4, 六: 6, 八: 8, 十: 10 }

export function readLayersItem(item) {
  const match = /^(?:层数\s*:?\s*)?(\d+|[一二两双四六八十])\s*(?:层?(?:板|PCB)|层)?$/iu.exec(tight(item))
  const layers = tight(item) === '双面板' ? 2 : match && (NUMBERS[match[1]] ?? Number(match[1]))
  return layers > 0 ? { layers } : { problem: `“${tight(item)}” 不是层数：说明放进 text，板厚、铜厚另写一条。${LAYERS_FORMAT}` }
}

// ---------- 贴片用哪一种、拼板 ----------

export function readSmtItem(item) {
  const match = /^(?:嘉立创)?(?:用|选|要)?\s*(标准|经济)型(?:\s*(?:贴片|贴装|PCBA|SMT))?$/iu.exec(tight(item))
  return match ? { tier: match[1] === '标准' ? 'standard' : 'economic' } : { problem: `“${tight(item)}” 不是贴片方式：写成“标准型”或“经济型”，理由放进 text；单面贴还是双面贴写成 role 为 sides 的 mechanical 约束` }
}

const PANEL_FORMAT = '拼板写成“不拼板”“拼板，2x2”“加工艺边，5mm”或“不拼板，加工艺边”，第一句说做不做，后面的说明会原样告诉用户'

export function readPanelItem(item) {
  const [first, ...rest] = tight(item).split(/[,;]/u).map(part => part.trim())
  const refused = /^(?:不|不要|不用|无需|无须|不需要)\s*拼[板版]$/u.test(first)
  const wanted = /^(?:拼[板版]|(?:要|需要|板厂)?\s*(?:拼[板版](?:\s*\d+\s*x\s*\d+)?|加?\s*(?:\d+(?:\.\d+)?\s*(?:mm|毫米)\s*)?工艺边(?:\s*\d+(?:\.\d+)?\s*(?:mm|毫米))?)|\d+\s*x\s*\d+\s*拼[板版])$/u.test(first)
  if (!refused && !wanted) return { problem: `“${first}” 说不清要不要拼板。${PANEL_FORMAT}` }
  // 不拼板但加工艺边的，也做得成
  return { refused: refused && !rest.some(part => /工艺边/u.test(part) && !/不|别|无需|无须|免/u.test(part)) }
}

// ---------- 位号不印 ----------

//   放不下的可以不印；R1~R5、C3 放不下可以不印；除 J1、U2 外，放不下的可以不印；J1 必须印；全部必须印
const plain = text => (text ?? '').replace(/[，、和及与]/gu, ',').replace(/：/gu, ':').replace(/[～~–—]/gu, '-').replace(/[。；;,\s]+$/u, '').trim()
const REF = '[A-Za-z][A-Za-z0-9_+]*'
const LIST = `${REF}(?:\\s*-\\s*${REF})?(?:\\s*[,\\s]\\s*${REF}(?:\\s*-\\s*${REF})?)*`
const OF = '\\s*(?:的)?(?:位号)?(?:丝印)?\\s*'
const MAY = '(?:可以|允许|同意)?不(?:用)?印'
const RULES = [
  ['all', new RegExp(`^(?:位号(?:丝印)?)?放不下的?(?:位号)?(?:丝印)?(?:时|都|就)?${MAY}$`, 'u')],
  ['only', new RegExp(`^(${LIST})${OF}放不下的?(?:时|就|都)?${MAY}$`, 'u')],
  ['but', new RegExp(`^除了?\\s*(${LIST})\\s*(?:以外|之外|外)?\\s*,?\\s*(?:其余|其他|别的)?的?放不下的?(?:都|就)?${MAY}$`, 'u')],
  ['must', new RegExp(`^(${LIST})${OF}(?:都)?(?:必须|一定要|要)印$`, 'u')],
  ['none', /^(?:位号)?(?:全部|全都|都|所有位号)(?:都)?(?:必须|一定要|要)印$/u],
]
const LABELS_FORMAT = '只认这几种写法：“放不下的可以不印”“R1~R5、C3 放不下可以不印”“除 J1、U2 外，放不下的可以不印”“J1 必须印”“全部必须印”'
export const HIDE_FORMAT = '{"kind":"manufacturing","role":"labels","source":"user","text":"位号丝印","value":"放不下的可以不印"}；只同意其中几个时 value 写“R1~R5、C3 放不下可以不印”，有几个一定要印时写“除 J1、U2 外，放不下的可以不印”'

/** “R1-R5,C3” → R1、R2、…、R5、C3（大写）；两头前缀不一样、顺序反了的认不出来。 */
function refsIn(list) {
  const out = new Set()
  for (const [, from, to] of list.toUpperCase().matchAll(/([A-Z][A-Z0-9_+]*)(?:\s*-\s*([A-Z][A-Z0-9_+]*))?/gu)) {
    if (to === undefined) { out.add(from); continue }
    const [a, b] = [from, to].map(ref => /^(.*?)(\d+)$/u.exec(ref))
    if (a === null || b === null || a[1] !== b[1] || Number(b[2]) < Number(a[2]) || Number(b[2]) - Number(a[2]) > 999) return undefined
    for (let i = Number(a[2]); i <= Number(b[2]); i += 1) out.add(`${a[1]}${i}`)
  }
  return out
}

/** 读一条位号不印：{rule: 'all' | 'only' | 'but' | 'must' | 'none', refs?}。 */
export function readLabelsItem(item) {
  const value = plain(item.value)
  const said = value === '' ? plain(item.text).replace(/^位号(?:丝印|文字)?\s*:?\s*(?=.)/u, '') : value
  // “R1~R5 的位号丝印”“底面位号丝印”：范围写在内容里，光看取值会放大成整块板
  if (value !== '' && !/^(?:丝印位号|位号(?:丝印|文字|标注)?)$/u.test(plain(item.text))) return { problem: `内容写的是“${item.text}”：只写“位号丝印”，管哪几个位号写进 value，程序不分哪一面、哪种器件。${LABELS_FORMAT}` }
  if (/^(?:位号)?(?:全部|全都|都|一律)(?:都)?不(?:要|用)?印$|^不(?:要)?印位号$/u.test(said)) return { problem: `程序做不到全部不印，只能省掉放不下的：告诉用户，同意的话写“放不下的可以不印”。${LABELS_FORMAT}` }
  const [rule, match] = RULES.map(([name, pattern]) => [name, pattern.exec(said)]).find(([, found]) => found !== null) ?? []
  const refs = match?.[1] === undefined ? undefined : refsIn(match[1])
  if (rule === undefined || (match[1] !== undefined && refs === undefined)) return { problem: `“${said}” 认不出。${LABELS_FORMAT}` }
  return { rule, ...(refs ? { refs } : {}) }
}

// ---------- 用户同意的放宽 ----------

const RELAX_FORMAT = '放宽写成“J1 背面可以放元件”（通孔脚多的连接器）或“U2 的输入电容可以放另一面”（开关电源芯片），只写位号，不写型号，几个位号用顿号隔开'
// 用户原理图里的位号可以是 SWD、DC-IN、排针1；“连接器”这样没有字母和数字的不是位号
const PART_REF = '(?=[\\p{L}\\p{N}_+-]*[A-Za-z0-9])[\\p{L}\\p{N}_+-]+?'
const RELAX = [
  ['backs', '(?:的)?\\s*(?:背面|反面|另一面|对面)\\s*(?:都)?\\s*(?:可以|允许|能)\\s*(?:摆放|放置|放|摆|贴)\\s*(?:元器件|元件|器件)?'],
  ['waived', '(?:的)?\\s*(?:电源)?\\s*输入电容\\s*(?:都)?\\s*(?:可以|允许|能)\\s*(?:摆放|放置|放|摆|贴)\\s*(?:在|到)?\\s*(?:另一面|对面|背面|反面)'],
].map(([name, tail]) => [name, new RegExp(`^(${PART_REF}(?:\\s*[,和与及]\\s*${PART_REF})*)\\s*${tail}$`, 'u')])

/** 读一条放宽（role: relax）：{backs: 位号[]} 或 {waived: 位号[]}。 */
export function readRelaxItem(item) {
  const text = tight(item)
  for (const [name, pattern] of RELAX) {
    const match = pattern.exec(text)
    if (match) return { [name]: match[1].split(/\s*[,和与及]\s*/u).map(ref => ref.toUpperCase()) } // 位号不分大小写
  }
  return { problem: `“${text}” 认不出。${RELAX_FORMAT}` }
}
