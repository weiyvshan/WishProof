// 板框：契约里要的是什么样的板框，读回来的是不是矩形。纯计算，不碰编辑器。
// 程序只画矩形板框。别的形状不能悄悄画成矩形，认不出的尺寸不能悄悄跳过，都要说出来。

const MIL_PER_MM = 1 / 0.0254

export const RECTANGLE_ONLY = '程序目前只能画矩形板框，不支持圆形、圆角、斜角、缺口和板内开槽'

// 长乘宽，至少一处写着毫米；后面可以再乘一个板厚（50x30x1.6mm 是 50 × 30，不是 30 × 1.6）。
const SIZE = /(?<![\d.])(\d+(?:\.\d+)?)\s*(mm|毫米)?\s*[x×*]\s*(\d+(?:\.\d+)?)(?![\d.])\s*(mm|毫米)?(?:\s*[x×*]\s*\d+(?:\.\d+)?\s*(mm|毫米)?)?/giu
// 写了尺寸的样子：带长度单位的数，或两个数相乘。
const LENGTH = /\d\s*(?:mm|毫米|cm|厘米|mil|inch|英寸|寸)|\d\s*[x×*]\s*\d/iu

const SHAPES = /圆形|圆板|圆盘|半圆|椭圆|圆角|倒角|切角|斜角|缺角|缺口|开槽|挖槽|挖空|镂空|异形|异型|不规则|环形|弧形|[三五六七八多]边形|三角形|梯形|菱形|[LTUH]\s*[形型]|\b(?:round|rounded|circular|circle|oval|chamfer(?:ed)?|notch(?:ed)?|cutouts?|hexagon(?:al)?|irregular)\b/giu
const DIAMETER = /直径|半径|[φΦø⌀]|\bR\s?\d+(?:\.\d+)?|\b(?:diameter|radius)\b/giu

// 说的是板子本身（不是板厂、板载、板材、板厚、板上的东西，也不是面板、盖板）。
const BOARD = /(?<![面盖背挡隔力])板(?!厂|载|级|材|厚|上|对板|间|端)|\bPCB\b|\bboard\b/iu
const OUTLINE = /外形|形状|轮廓|尺寸|大小|四角|四周|边角|板框|\b(?:outline|dimensions?|size|shape)\b/iu
const SIZE_WORD = /尺寸|大小|长宽|边长|直径|半径|外形|\b(?:size|dimensions?|diameter)\b/iu
// 别的东西的形状：圆形按键、外壳开缺口、覆铜挖空，都不是板框的要求。
const OTHERS = /外壳|机壳|壳体|壳|电池|按键|按钮|旋钮|屏|孔|螺丝|螺柱|铜|焊盘|丝印|金手指|天线|走线|网络|匹配|器件|元件|连接器|接口|插座|支架|排成|排列/u
const OTHERS_SIZE = new RegExp(`(?:${OTHERS.source})的?(?:尺寸|大小|外形|形状|轮廓|直径)?`, 'gu')
// 安装孔另有写法（见 fixed.js），里面的孔径、间距不是板子的尺寸。
export const HOLE_WORD = /(?:安装|螺丝|螺钉|固定)孔|mounting\s*holes?/iu
const NEGATED = /(?:不|无|没|非|免)[^，,；;。]{0,4}$/u

const clausesOf = text => text.split(/[，,。；;、（）()\n]/u).map(clause => clause.trim()).filter(Boolean)

/** 这条约束专讲安装孔；“板子尺寸（含安装孔）”讲的是板子，不算。 */
export function isHoleItem(item) {
  if (HOLE_WORD.test(item.text)) return !/外形|形状|轮廓|尺寸|大小|板框/u.test(item.text.replace(OTHERS_SIZE, ''))
  return HOLE_WORD.test(item.value ?? '') && !aboutBoard(item)
}

/** 这条 mechanical 约束说的是不是板子的外形：先看内容，内容里看不出来再看取值。 */
function aboutBoard(item) {
  if (HOLE_WORD.test(item.text) && isHoleItem(item)) return false
  if (OTHERS.test(item.text)) return OUTLINE.test(item.text.replace(OTHERS_SIZE, ''))
  return BOARD.test(item.text) || OUTLINE.test(item.text) || BOARD.test(item.value ?? '')
}

function rectangle(text) {
  for (const match of (text ?? '').matchAll(SIZE)) {
    if (match[2] || match[4] || match[5]) return { width: Number(match[1]), height: Number(match[3]) }
  }
  return undefined
}

/** 一条约束里要的非矩形形状，如 ['圆形', '直径']；没有时返回空数组。 */
function shapesIn(item) {
  const board = item.kind === 'mechanical' && aboutBoard(item)
  const found = new Set()
  for (const clause of [...clausesOf(item.text), ...clausesOf(item.value ?? '')]) {
    if (OTHERS.test(clause)) continue
    // 别的类别、或者不是专讲板框的约束，要同一句里提到板子才算（如“圆形呼吸灯板”）。
    if (!board && !BOARD.test(clause)) continue
    for (const pattern of board ? [SHAPES, DIAMETER] : [SHAPES]) {
      for (const match of clause.matchAll(pattern)) if (!NEGATED.test(clause.slice(0, match.index))) found.add(match[0])
    }
  }
  return [...found]
}

/**
 * 契约对板框的要求。
 * 返回 {size, unsupported}：size 是 {id, width, height, text}（mil），没写时为 undefined；
 * unsupported 是程序做不到或认不出的要求 [{id, text, reason}]，不为空时不能画板。
 */
export function boardOutline(contract) {
  const items = Object.values(contract.items)
  const mechanical = items.filter(item => item.kind === 'mechanical')
  const board = mechanical.filter(aboutBoard)
  const sized = (list, read) => {
    for (const item of list) {
      const found = rectangle(read(item))
      if (found) return { id: item.id, width: found.width * MIL_PER_MM, height: found.height * MIL_PER_MM, text: item.value ?? item.text }
    }
    return undefined
  }
  // 先找专讲板子的约束，免得把前面一条外壳、安装孔间距的尺寸当成板子的。
  const size = sized(board, item => item.value) ?? sized(board, item => item.text) ?? sized(mechanical.filter(item => !isHoleItem(item)), item => item.value)
  const unsupported = []
  for (const item of items) {
    const shapes = shapesIn(item)
    const text = `${item.text}${item.value !== undefined ? `：${item.value}` : ''}`
    if (shapes.length > 0) unsupported.push({ id: item.id, text, reason: `要求里有“${shapes.join('、')}”，不是矩形` })
    else if (size === undefined && board.includes(item) && SIZE_WORD.test(text) && LENGTH.test(text)) unsupported.push({ id: item.id, text, reason: '写了尺寸，但程序认不出长和宽，只认“50x30mm”这种写法（单位毫米）' })
  }
  return { size, unsupported }
}

/**
 * 首尾相接的一圈线段是不是矩形：每条都是直线，并且整条贴在外接矩形的一条边上。
 * segments：[{x1, y1, x2, y2, arc?}]。是矩形返回 undefined，不是时返回哪里不对。单位由 unit 注明。
 */
export function notRectangle(segments, { tolerance, unit }) {
  const show = value => Math.round(value * 100) / 100
  const xs = segments.flatMap(segment => [segment.x1, segment.x2])
  const ys = segments.flatMap(segment => [segment.y1, segment.y2])
  const [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
  const on = (a, b, edge) => Math.abs(a - edge) <= tolerance && Math.abs(b - edge) <= tolerance
  for (const { x1, y1, x2, y2, arc } of segments) {
    const where = `(${show(x1)}, ${show(y1)}) 到 (${show(x2)}, ${show(y2)}) ${unit}`
    if (arc) return `${where} 是弧线`
    if (!on(x1, x2, minX) && !on(x1, x2, maxX) && !on(y1, y2, minY) && !on(y1, y2, maxY)) return `${where} 这条边不在外接矩形上（斜边、缺口或圆角）`
  }
  return undefined
}

/**
 * 编辑器里一条板框折线（多边形源数组，mil）是不是矩形。是返回 undefined，不是或读不懂时返回原因。
 * 写法见 docs/lceda-pro/api/TPCB_PolygonSourceArray.json。
 */
export function polygonNotRectangle(source) {
  if (!Array.isArray(source) || source.length === 0) return '读不到板框的形状'
  if (source[0] === 'CIRCLE') return '板框是圆形'
  if (source[0] === 'R') {
    const [, , , , , rotation = 0, radius = 0] = source
    if (radius > 0) return `板框带圆角（半径 ${radius} mil）`
    return rotation % 90 === 0 ? undefined : `板框转了 ${rotation}°`
  }
  if (source.some(token => token === 'ARC' || token === 'CARC' || token === 'C')) return '板框有弧线边'
  const numbers = source.filter(token => token !== 'L')
  if (numbers.length < 6 || numbers.length % 2 !== 0 || !numbers.every(Number.isFinite)) return '板框的形状程序读不懂'
  const points = []
  for (let i = 0; i < numbers.length; i += 2) points.push([numbers[i], numbers[i + 1]])
  // 首尾不重合时编辑器会自动连上，这条边也要查。
  const segments = points.map(([x1, y1], index) => { const [x2, y2] = points[(index + 1) % points.length]; return { x1, y1, x2, y2 } })
  const problem = notRectangle(segments, { tolerance: 0.5, unit: 'mil' })
  return problem === undefined ? undefined : `板框从 ${problem}`
}
