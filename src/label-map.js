// 位号不印的板子用的两样东西：契约里用户同意哪些不印，和一张把每个位号都标在器件上的位号图。纯计算，不碰编辑器。
//
// 贴片靠坐标文件和 BOM，不靠丝印位号；焊接、维修的人要靠它找器件，所以不印的必须在位号图上查得到。
import { padBox } from './pcb-check.js'

// 同意不印是用户的取舍，认错了就会把用户要的位号省掉，所以只认下面几种固定写法，整句都要对得上；
// 对不上又提到了位号不印的，当作没同意，告诉 Agent 改写。
//   放不下的可以不印；R1~R5、C3 放不下可以不印；除 J1、U2 外，放不下的可以不印；J1 必须印；全部必须印
const plain = text => (text ?? '').replace(/[，、和及与]/gu, ',').replace(/：/gu, ':').replace(/[～~–—]/gu, '-').replace(/[。；;,\s]+$/u, '').trim()
const REF = '[A-Za-z][A-Za-z_]*\\d+(?:_[A-Za-z0-9]+)*'
const LIST = `${REF}(?:\\s*-\\s*${REF})?(?:\\s*[,\\s]\\s*${REF}(?:\\s*-\\s*${REF})?)*`
const OF = '\\s*(?:的)?(?:位号)?(?:丝印)?\\s*'
const MAY = '(?:可以|允许|同意)?不(?:用)?印'
const RULES = [
  ['all', new RegExp(`^放不下的?(?:位号)?(?:丝印)?(?:都|就)?${MAY}$`, 'u')],
  ['only', new RegExp(`^(${LIST})${OF}放不下的?(?:时|就|都)?${MAY}$`, 'u')],
  ['but', new RegExp(`^除了?\\s*(${LIST})\\s*(?:以外|之外|外)?\\s*,?\\s*(?:其余|其他|别的)?的?放不下的?(?:都|就)?${MAY}$`, 'u')],
  ['must', new RegExp(`^(${LIST})${OF}(?:都)?(?:必须|一定要|要)印$`, 'u')],
  ['none', /^(?:位号)?(?:全部|全都|都|所有位号)(?:都)?(?:必须|一定要|要)印$/u],
]
const ABOUT = /不[^,:]{0,3}印|省略|省掉|省去|隐藏|不[^,:]{0,2}显示/u
export const HIDE_FORMAT = '{"kind":"manufacturing","source":"user","text":"位号丝印","value":"放不下的可以不印"}；只同意其中几个时 value 写“R1~R5、C3 放不下可以不印”，有几个一定要印时写“除 J1、U2 外，放不下的可以不印”'

/** “R1-R5,C3” → R1、R2、…、R5、C3（大写）；两头前缀不一样、顺序反了的认不出来。 */
function refsIn(list) {
  const out = new Set()
  for (const [, from, to] of list.toUpperCase().matchAll(/([A-Z][A-Z0-9_]*)(?:\s*-\s*([A-Z][A-Z0-9_]*))?/gu)) {
    if (to === undefined) { out.add(from); continue }
    const [a, b] = [from, to].map(ref => /^(.*?)(\d+)$/u.exec(ref))
    if (a === null || b === null || a[1] !== b[1] || Number(b[2]) < Number(a[2]) || Number(b[2]) - Number(a[2]) > 999) return undefined
    for (let i = Number(a[2]); i <= Number(b[2]); i += 1) out.add(`${a[1]}${i}`)
  }
  return out
}

/**
 * 契约里用户同意哪些位号放不下时不印。几条合起来算，写了必须印的优先。只认来源是 user 的。
 * 返回 {id, allows(ref), unclear}：id 是同意所在的约束编号，没有同意时没有；unclear 是提到了、但写法认不准的编号。
 */
export function hideWish(contract) {
  const ids = []
  const unclear = []
  const [only, keep] = [new Set(), new Set()]
  let all = false
  let none = false
  for (const item of Object.values(contract?.items ?? {})) {
    if (item.source !== 'user' || !['manufacturing', 'mechanical'].includes(item.kind)) continue
    const [text, value] = [plain(item.text), plain(item.value)]
    if (!/位号/u.test(`${text}:${value}`)) continue
    const said = value === '' ? text.replace(/^位号(?:丝印|文字)?\s*:?\s*(?=.)/u, '') : value
    // 标题里另有限定（“底面位号丝印”）的，光看取值会把范围放大。
    const plainTitle = value === '' || /^位号(?:丝印|文字|标注)?$/u.test(text)
    const rule = RULES.map(([name, pattern]) => ({ name, match: pattern.exec(said) })).find(({ match }) => match !== null)
    const refs = rule?.match[1] === undefined ? undefined : refsIn(rule.match[1])
    if (rule === undefined || !plainTitle || (rule.match[1] !== undefined && refs === undefined)) {
      if (ABOUT.test(`${text}:${value}`)) unclear.push(item.id)
      continue
    }
    if (rule.name === 'none') { none = true; continue }
    if (rule.name === 'must') { for (const ref of refs) keep.add(ref); continue }
    ids.push(item.id)
    if (rule.name === 'only') for (const ref of refs) only.add(ref)
    else all = true
    if (rule.name === 'but') for (const ref of refs) keep.add(ref)
  }
  const agreed = ids.length > 0 && !none
  return { ...(agreed ? { id: ids.join('、') } : {}), unclear, allows: ref => agreed && !keep.has(ref.toUpperCase()) && (all || only.has(ref.toUpperCase())) }
}

/** 有位号不印时，每一面有器件的各出一张位号图：[{name: 'top' | 'bottom', svg}]；都印了就不用出。 */
export function labelMaps(board) {
  const hidden = board.labelsHidden ?? new Set()
  if (hidden.size === 0) return []
  return [[1, 'top'], [2, 'bottom']].map(([layer, name]) => ({ name, svg: labelMap(board, layer, hidden) })).filter(({ svg }) => svg !== undefined)
}

const n = value => String(Math.round(value * 100) / 100)
const escape = text => String(text).replace(/[&<>"]/gu, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char])

/**
 * 一面的位号图（SVG）：板框、器件外框、焊盘，位号写在每个器件的外框里；不印的用底色标出来，1 脚涂深。
 * layer：1 顶面、2 底面。底面左右镜像，就是翻过板子看到的样子，字照样是正的。这一面没有器件时没有图。
 * board：resolvePlan 的结果（异形板带 region）；hidden：不印的位号。
 */
export function labelMap(board, layer, hidden = new Set()) {
  const comps = board.comps.filter(comp => comp.layer === layer)
  if (comps.length === 0) return undefined
  const boxes = comps.map(comp => comp.box)
  const pad = 40
  const [minX, minY] = [Math.min(0, ...boxes.map(box => box[0])) - pad, Math.min(0, ...boxes.map(box => box[1])) - pad]
  const [maxX, maxY] = [Math.max(board.width, ...boxes.map(box => box[2])) + pad, Math.max(board.height, ...boxes.map(box => box[3])) + pad]
  const [width, height] = [maxX - minX, maxY - minY]
  const at = (x, y) => [layer === 1 ? x - minX : maxX - x, maxY - y]
  const rect = ([x0, y0, x1, y1], look) => { const [a, b] = [at(x0, y1), at(x1, y0)]; return `<rect x="${n(Math.min(a[0], b[0]))}" y="${n(a[1])}" width="${n(x1 - x0)}" height="${n(y1 - y0)}" ${look}/>` }
  const ring = points => `M${points.map(([x, y]) => at(x, y).map(n).join(' ')).join('L')}Z`
  const outline = board.region ? [board.region.outer, ...board.region.cutouts.map(cutout => cutout.points)].map(ring).join('') : ring([[0, 0], [board.width, 0], [board.width, board.height], [0, board.height]])
  const name = (comp) => {
    const [w, h] = [comp.box[2] - comp.box[0], comp.box[3] - comp.box[1]]
    const upright = h > w * 1.2
    // 字按外框定大小，再小的器件也写在自己框里：这是矢量图，放大就能看清。
    const size = Math.min(60, (upright ? h : w) * 0.9 / (comp.ref.length * 0.62), (upright ? w : h) * 0.8)
    const [x, y] = at((comp.box[0] + comp.box[2]) / 2, (comp.box[1] + comp.box[3]) / 2)
    return `<text x="${n(x)}" y="${n(y)}" font-size="${n(size)}"${upright ? ` transform="rotate(-90 ${n(x)} ${n(y)})"` : ''}>${escape(comp.ref)}</text>`
  }
  const own = new Set(comps.map(comp => comp.ref))
  const pads = board.pads.filter(item => own.has(item.ref)).map(item => rect(padBox(item), `fill="${item.number === '1' ? '#8a97a6' : '#d5dbe2'}"`))
  const missing = comps.filter(comp => hidden.has(comp.ref)).map(comp => comp.ref)
  const title = [`${layer === 1 ? '顶面' : '底面（翻过板子看）'}位号图，${comps.length} 个器件`, ...(missing.length > 0 ? [`黄底的 ${missing.length} 个板上没有印位号`] : [])]
  // 标题按图宽缩小，小板子也不会被切掉：汉字按一个字宽，数字、空格按 0.6 个。
  const widest = Math.max(...title.map(line => [...line].reduce((sum, char) => sum + (char.codePointAt(0) < 0x2000 ? 0.6 : 1), 0)))
  const size = Math.min(36, (width - 2 * pad) / widest)
  const head = size * 1.5 * title.length + 10
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 ${n(-head)} ${n(width)} ${n(height + head)}" width="${n(width)}" height="${n(height + head)}" role="img" aria-label="${title.join('，')}">
<rect x="0" y="${n(-head)}" width="${n(width)}" height="${n(height + head)}" fill="#fff"/>
${title.map((line, i) => `<text x="${pad}" y="${n(size * 1.5 * (i + 1) - head)}" font-family="sans-serif" font-size="${n(size)}" fill="#222">${line}</text>`).join('\n')}
<path d="${outline}" fill="none" stroke="#222" stroke-width="4" fill-rule="evenodd"/>
${comps.map(comp => rect(comp.box, `fill="${hidden.has(comp.ref) ? '#ffe9a8' : '#fff'}" stroke="#5b6b7c" stroke-width="2"`)).join('')}
${pads.join('')}
<g font-family="Consolas, monospace" font-weight="bold" fill="#0b2e59" stroke="#fff" stroke-width="3" paint-order="stroke" text-anchor="middle" dominant-baseline="central">${comps.map(name).join('')}</g>
</svg>
`
}
