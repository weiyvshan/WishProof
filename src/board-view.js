// 从导出的 Gerber 和钻孔文件画裸板的实物效果图：阻焊、露出的焊盘、丝印、孔和板框。一面一张 SVG，浏览器能直接打开、放大。
// 照制造文件画，不经过编辑器，所以看到的就是板厂收到的那一份。没有画器件。
const COLOR = { mask: '#0b5a33', covered: '#14763f', laminate: '#cbb98a', pad: '#e3c25b', silk: '#f4f4ef' }
const n = value => String(Math.round(value * 1000) / 1000)
const path = points => `M${points.map(([x, y]) => `${n(x)} ${n(y)}`).join('L')}Z`

/** 一个光圈印在 (x, y) 的样子。 */
function stamp({ shape, size, params, polygon }, x, y) {
  if (polygon) return `<path d="${path(polygon.map(([px, py]) => [px + x, py + y]))}"/>`
  const [w, h] = size
  if (shape === 'C') return `<circle cx="${n(x)}" cy="${n(y)}" r="${n(w / 2)}"/>`
  if (shape === 'RoundRect') {
    // 四个圆心连成的四边形，外面包一圈半径；焊盘转了角度时圆心也跟着转。
    const [r, ax, ay, bx, by] = params
    return `<path d="${path([[ax, ay], [bx, by], [-ax, -ay], [-bx, -by]].map(([px, py]) => [px + x, py + y]))}" stroke="currentColor" stroke-width="${n(2 * r)}" stroke-linejoin="round"/>`
  }
  const round = shape === 'O' ? ` rx="${n(Math.min(w, h) / 2)}"` : ''
  return `<rect x="${n(x - w / 2)}" y="${n(y - h / 2)}" width="${n(w)}" height="${n(h)}"${round}/>`
}

/** 一层的全部图形，颜色用 currentColor。 */
function shapes(layer) {
  if (layer === undefined) return ''
  const lines = new Map()
  for (const { x1, y1, x2, y2, aperture, arc } of layer.strokes) {
    const width = layer.apertures[aperture]?.size?.[0] ?? 0
    // 原地起落的一笔是一个圆点，SVG 里零长度的线也要写出来才有圆头。
    lines.set(width, `${lines.get(width) ?? ''}M${n(x1)} ${n(y1)}${(arc ?? [[x2, y2]]).map(([x, y]) => `L${n(x)} ${n(y)}`).join('')}`)
  }
  return [
    // 每块填充单独一条路径：并在一起时，方向相反的两块叠着的地方会互相抵消成洞。
    ...layer.contours.map(points => `<path d="${path(points)}"/>`),
    ...[...lines].map(([width, d]) => `<path d="${d}" fill="none" stroke="currentColor" stroke-width="${n(width)}" stroke-linecap="round" stroke-linejoin="round"/>`),
    ...layer.flashes.map(({ x, y, aperture }) => stamp(layer.apertures[aperture], x, y)),
  ].join('')
}

/** 板框层的线段首尾接成一圈圈的点；接不成圈的返回 undefined。 */
function loops(layer) {
  const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.01
  const left = layer.strokes.filter(s => !near([s.x1, s.y1], [s.x2, s.y2]) || s.arc).map(s => [[s.x1, s.y1], ...(s.arc ?? [[s.x2, s.y2]])])
  const out = []
  while (left.length > 0) {
    const loop = left.pop()
    while (!near(loop[0], loop.at(-1))) {
      const i = left.findIndex(piece => near(piece[0], loop.at(-1)) || near(piece.at(-1), loop.at(-1)))
      if (i === -1) return undefined
      const [piece] = left.splice(i, 1)
      loop.push(...(near(piece[0], loop.at(-1)) ? piece : piece.reverse()).slice(1))
    }
    out.push(loop)
  }
  const span = loop => (Math.max(...loop.map(p => p[0])) - Math.min(...loop.map(p => p[0]))) * (Math.max(...loop.map(p => p[1])) - Math.min(...loop.map(p => p[1])))
  return out.sort((a, b) => span(b) - span(a))
}

/**
 * 画一层铜：透明背景，只有这一层的铜，按板框裁好、打好孔，加一圈板框线。各层画幅相同，都从顶面往下看、不镜像，叠起来就对齐。
 * key 是 readGerberPackage 里的层名（GTL、G1、G2、GBL）。有画不准的写法时抛 Error。
 */
export function copperView(pack, key, color, name) {
  const { GKO: outline, [key]: copper } = pack.layers
  if (outline?.box === undefined || copper === undefined) throw new Error(`缺板框或铜层 ${key}`)
  if (copper.odd?.length > 0) throw new Error(`Gerber 里有这里画不准的写法：${copper.odd.join('、')}`)
  const rings = loops(outline)
  if (rings === undefined) throw new Error('板框没有闭合')
  const [minX, minY, maxX, maxY] = outline.box
  const pad = 1
  const [width, height] = [maxX - minX + 2 * pad, maxY - minY + 2 * pad]
  const holes = pack.drills.flatMap(drill => drill.holes).map(({ x, y, x2 = x, y2 = y, diameter }) => `<path d="M${n(x)} ${n(y)}L${n(x2)} ${n(y2)}" stroke="#000" stroke-width="${n(diameter)}" stroke-linecap="round"/>`).join('')
  const frame = rings.map(path).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n(width)} ${n(height)}" width="${n(width * 40)}" height="${n(height * 40)}" role="img" aria-label="${name}的铜">
<defs><mask id="copper-${key}" maskUnits="userSpaceOnUse" x="${n(minX - pad)}" y="${n(minY - pad)}" width="${n(width)}" height="${n(height)}"><path d="${frame}" fill="#fff" fill-rule="evenodd"/>${holes}</mask></defs>
<g transform="matrix(1 0 0 -1 ${n(pad - minX)} ${n(maxY + pad)})">
<g mask="url(#copper-${key})"><g color="${color}" fill="currentColor">${shapes(copper)}</g></g>
<path d="${frame}" fill="none" stroke="${color}" stroke-width="0.15" stroke-linejoin="round"/>
</g>
</svg>
`
}

/**
 * 画一面。pack 是 readGerberPackage 的结果，side 是 'T' 或 'B'；底面左右镜像，就是翻过板子看到的样子。
 * 有画不准的写法时抛 Error，不画一张似是而非的图。
 */
export function boardView(pack, side) {
  const { GKO: outline, [`G${side}L`]: copper, [`G${side}S`]: opening, [`G${side}O`]: silk } = pack.layers
  if (outline?.box === undefined || copper === undefined || opening === undefined) throw new Error('缺板框、铜层或阻焊层')
  const odd = [...new Set([copper, opening, silk].flatMap(layer => layer?.odd ?? []))]
  if (odd.length > 0) throw new Error(`Gerber 里有这里画不准的写法：${odd.join('、')}`)
  const rings = loops(outline)
  if (rings === undefined) throw new Error('板框没有闭合')
  const [minX, minY, maxX, maxY] = outline.box
  const pad = 1
  const [width, height] = [maxX - minX + 2 * pad, maxY - minY + 2 * pad]
  const holes = pack.drills.flatMap(drill => drill.holes).map(({ x, y, x2 = x, y2 = y, diameter }) => `<path d="M${n(x)} ${n(y)}L${n(x2)} ${n(y2)}" stroke="#000" stroke-width="${n(diameter)}" stroke-linecap="round"/>`).join('')
  // Gerber 的 Y 向上，SVG 的向下。
  const view = side === 'T' ? `matrix(1 0 0 -1 ${n(pad - minX)} ${n(maxY + pad)})` : `matrix(-1 0 0 -1 ${n(maxX + pad)} ${n(maxY + pad)})`
  const all = `x="${n(minX - pad)}" y="${n(minY - pad)}" width="${n(width)}" height="${n(height)}"`
  const area = `maskUnits="userSpaceOnUse" ${all}`
  const id = side === 'T' ? 'top' : 'bottom'
  const layer = (color, body, more = '') => (body === '' ? '' : `<g color="${color}" fill="currentColor"${more}>${body}</g>`)
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n(width)} ${n(height)}" width="${n(width * 16)}" height="${n(height * 16)}" role="img" aria-label="${side === 'T' ? '顶面' : '底面'}实物效果图">
<defs>
<mask id="${id}-board" ${area}><path d="${rings.map(path).join('')}" fill="#fff" fill-rule="evenodd"/>${holes}</mask>
<mask id="${id}-open" ${area}>${layer('#fff', shapes(opening))}</mask>
<mask id="${id}-shut" ${area}><rect ${all} fill="#fff"/>${layer('#000', shapes(opening))}</mask>
</defs>
<g transform="${view}"><g mask="url(#${id}-board)">
<rect ${all} fill="${COLOR.mask}"/>
${layer(COLOR.covered, shapes(copper))}
<g mask="url(#${id}-open)"><rect ${all} fill="${COLOR.laminate}"/>${layer(COLOR.pad, shapes(copper))}</g>
${layer(COLOR.silk, shapes(silk), ` mask="url(#${id}-shut)"`)}
</g></g>
</svg>
`
}
