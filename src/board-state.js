// 板子上次画完、存好的样子，和它现在的样子比：看得出用户在编辑器里手工改过哪里。
// 存在 wish/pcb-saved.json：{at, revision, state}，画板前另记 drawing（没画完、没存好就断了的留着它）；
// 用户同意覆盖手工改动的，记在 overwrite 里。
import { readJson, writeWish } from './json-file.js'

const SAVED = 'pcb-saved.json'
const TOL = 0.11 // mil，编辑器读出的坐标只精确到 0.1
const round = value => Math.round(value * 100) / 100
const LAYERS = { 1: '顶层', 2: '底层', 15: '内层 1', 16: '内层 2' }
const FACES = { 1: '顶面', 2: '底面' }
const at = (x, y) => `(${Math.round(x)}, ${Math.round(y)})`

/** 从编辑器读回的板（{components, copper}，坐标是编辑器的），只留比较用得上的。 */
export function boardState({ components, copper }) {
  return {
    comps: Object.fromEntries(components.map(({ ref, layer, x, y, rotation, label }) => [ref, {
      layer, x: round(x), y: round(y), rotation: ((Math.round(rotation) % 360) + 360) % 360,
      ...(label ? { label: { x: round((label.bbox?.minX + label.bbox?.maxX) / 2) || 0, y: round((label.bbox?.minY + label.bbox?.maxY) / 2) || 0, visible: label.visible !== false } } : {}),
    }])),
    // 同一段线从哪头画都算一样
    lines: copper.lines.map(({ net, layer, x1, y1, x2, y2, width }) => { const flip = x1 > x2 || (x1 === x2 && y1 > y2); return { net, layer, at: (flip ? [x2, y2, x1, y1] : [x1, y1, x2, y2]).map(round), width } }),
    vias: copper.vias.map(({ net, x, y, hole, diameter }) => ({ net, at: [x, y, hole, diameter].map(round) })),
    pours: copper.pours.map(({ net, layer, shape }) => ({ net, layer, ...(shape ? { shape: JSON.stringify(shape, (_, value) => (typeof value === 'number' ? Math.round(value) : value)) } : {}) })),
    regions: (copper.regions ?? []).map(({ layer, bbox }) => ({ layer, at: [bbox.minX, bbox.minY, bbox.maxX, bbox.maxY].map(round) })),
    texts: (copper.texts ?? []).map(({ text, layer, x, y, rotation, size }) => ({ text, layer, at: [x, y, rotation, size].map(round) })),
    holes: (copper.holes ?? []).map(({ number, x, y, diameter }) => ({ number, at: [x, y, diameter ?? 0].map(round) })),
    outline: copper.polylines.filter(({ layer }) => layer === 11).map(({ bbox }) => ({ at: [bbox.minX, bbox.minY, bbox.maxX, bbox.maxY].map(round) })),
    arcs: copper.arcs ?? 0,
    cutouts: copper.cutouts?.length ?? 0,
  }
}

const sameNumbers = (a, b) => a.length === b.length && a.every((value, i) => Math.abs(value - b[i]) <= TOL)
// 网络不比：原理图重画、重新导入后自动编号的网络会改名，线没有动过。
const same = (a, b) => a.layer === b.layer && a.width === b.width && a.text === b.text && a.number === b.number && (a.at === undefined ? a.net === b.net && a.shape === b.shape : sameNumbers(a.at, b.at))

/** 两份清单各自多出来的：{gone, added}。 */
function apart(before, now) {
  const left = [...now]
  const gone = before.filter((item) => {
    const index = left.findIndex(other => same(item, other))
    if (index >= 0) left.splice(index, 1)
    return index < 0
  })
  return { gone, added: left }
}

const some = (list, limit = 6) => `${list.slice(0, limit).join('、')}${list.length > limit ? ` 等 ${list.length} 个` : ''}`
const KINDS = [
  ['lines', '段走线', item => `${item.net || '无网络'} ${LAYERS[item.layer] ?? `第 ${item.layer} 层`} ${at(item.at[0], item.at[1])} → ${at(item.at[2], item.at[3])}`],
  ['vias', '个过孔', item => `${item.net || '无网络'} ${at(...item.at)}`],
  ['pours', '块覆铜', item => `${item.net || '无网络'} ${LAYERS[item.layer] ?? `第 ${item.layer} 层`}`],
  ['regions', '块禁止区域', item => at(...item.at)],
  ['texts', '处丝印文字', item => `“${item.text}” ${at(...item.at)}`],
  ['holes', '个带孔的焊盘', item => at(...item.at)],
  ['outline', '个板框', item => `${Math.round(item.at[2] - item.at[0])} × ${Math.round(item.at[3] - item.at[1])} mil`],
]

/** 手工改过哪里，一条一句；没改过是空数组。before 没有时当空板。parts 为 false 时不看器件多了少了（从原理图导入会自己加减）。 */
export function handEdits(before, now, { parts = true } = {}) {
  const out = []
  const empty = { comps: {}, lines: [], vias: [], pours: [], regions: [], texts: [], holes: [], outline: [], arcs: 0, cutouts: 0 }
  const old = before ?? empty
  // 没有画过的板：器件、焊盘和板框可能是导入带来的、用户给的，不算改动；有没有走线、覆铜才说明问题。
  for (const [ref, comp] of before === undefined ? [] : Object.entries(now.comps)) {
    const was = old.comps[ref]
    if (was === undefined) { if (parts) out.push(`板上多了 ${ref}`); continue }
    if (was.layer !== comp.layer) out.push(`${ref} 换到了${FACES[comp.layer]}`)
    else if (!sameNumbers([was.x, was.y], [comp.x, comp.y])) out.push(`${ref} 从 ${at(was.x, was.y)} 挪到 ${at(comp.x, comp.y)}`)
    if (was.layer === comp.layer && was.rotation !== comp.rotation) out.push(`${ref} 从 ${was.rotation}° 转到 ${comp.rotation}°`)
    else if (was.label && comp.label && was.layer === comp.layer && was.label.visible !== comp.label.visible) out.push(`${ref} 的位号${comp.label.visible ? '显示出来了' : '隐藏了'}`)
    else if (was.label && comp.label && was.layer === comp.layer && !sameNumbers([was.label.x - was.x, was.label.y - was.y], [comp.label.x - comp.x, comp.label.y - comp.y])) out.push(`${ref} 的位号挪了位置`)
  }
  if (parts && before !== undefined) for (const ref of Object.keys(old.comps)) if (now.comps[ref] === undefined) out.push(`板上没有 ${ref} 了`)
  for (const [key, unit, show] of KINDS) {
    if (before === undefined && (key === 'holes' || key === 'outline')) continue
    const { gone, added } = apart(old[key], now[key])
    if (gone.length > 0) out.push(`少了 ${gone.length} ${unit}：${some(gone.map(show))}`)
    if (added.length > 0) out.push(`多了 ${added.length} ${unit}：${some(added.map(show))}`)
  }
  if (old.arcs !== now.arcs) out.push(`圆弧走线从 ${old.arcs} 段变成 ${now.arcs} 段`)
  if (before !== undefined && old.cutouts !== now.cutouts) out.push(`板内开槽从 ${old.cutouts} 个变成 ${now.cutouts} 个`)
  return out
}

export const readSaved = projectDir => readJson(projectDir, `wish/${SAVED}`)
/** 画板前记一笔，画完存好才去掉。 */
export const markDrawing = async projectDir => writeWish(projectDir, SAVED, { ...await readSaved(projectDir), drawing: true })
/** 画完存好的，或用户手工改过、核对过的样子，以后拿它比。 */
export const saveState = (projectDir, revision, actual) => writeWish(projectDir, SAVED, { at: new Date().toISOString(), revision, state: boardState(actual) })
/** 用户同意覆盖手工改动：只对他看到的那个样子算数，之后又改了要重新问。 */
export const agreeOverwrite = async (projectDir, words, actual) => writeWish(projectDir, SAVED, { ...await readSaved(projectDir), overwrite: { words, at: new Date().toISOString(), state: boardState(actual) } })

/**
 * 重画会盖掉的手工改动；没有，或者用户同意盖掉的，返回空数组。
 * 上次没画完的也照样比：窗口关掉以后，板上还是更早存好的那一版，有差别就可能是用户这期间改的。
 * 头一次就没画完的没有可比的，板上的东西只能是程序留下的。
 */
export function unsafeEdits(saved, actual) {
  if (saved?.drawing && saved.state === undefined) return []
  const now = boardState(actual)
  if (saved?.overwrite && handEdits(saved.overwrite.state, now, { parts: false }).length === 0) return []
  return handEdits(saved?.state, now, { parts: false })
}
