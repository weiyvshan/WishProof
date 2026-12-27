// 单独画一个模块的正式原理图：把模块和定好的料合成一个临时工程的输入，走现成的 erc、netlist 两个闸门——
// 本地核对连接和画图规范，在嘉立创EDA 里画出来，跑编辑器检查，再导出网表逐脚对照。
//
// 所有模块共用一个审阅工程（仓库的 library-draft/_module-review，和模块放在哪无关），每次先清掉上一个模块再画，不为每个模块在账号里建工程。
// 画法存成 drawing.json：坐标以模块自己的框左下角为原点，和画在图页哪里无关。
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EdaError } from './eda.js'
import { editorSchematic } from './eda-schematic.js'
import { CIRCUIT_SCHEMA, circuitInstructions, createErcRunner, createNetlistRunner } from './gates/schematic.js'
import { checkModule, checkValue, moduleDigest, renderText, splitPin, STAGE_NAMES } from './library.js'
import { bindingDigest, readBinding, onlyDraft } from './module-bind.js'
import { bad, needJson } from './module-cut.js'
import { pageGeometry } from './layout.js'
import { fileDigest } from './module-store.js'
import { cropPng, pngSize } from './png-crop.js'

const REVIEW = fileURLToPath(new URL('../library-draft/_module-review', import.meta.url))

const { lcsc: _lcsc, dnp: _dnp, ...PLACE } = CIRCUIT_SCHEMA.properties.components.items.properties
const { wires, labels, flags } = CIRCUIT_SCHEMA.properties
const POINT = { type: 'array', minItems: 2, items: { type: 'integer' } }
/** 画模块时交的画法。 */
export const DRAW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['frame', 'components', 'wires', 'labels', 'flags', 'texts'],
  properties: {
    frame: { ...POINT, description: '框的宽和高，5 的倍数；坐标原点是框的左下角' },
    components: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['ref', 'x', 'y', 'attrs'], properties: PLACE } },
    wires,
    labels,
    flags,
    texts: { type: 'array', description: '说明文字放哪；内容在 module.json 里，已经代入数值', items: { type: 'object', additionalProperties: false, required: ['id', 'at'], properties: { id: { type: 'string' }, at: POINT } } },
  },
}

const EXTRA = `这次只画一个模块，和上面不同的地方：
- 只有一个功能块，不写 page、blocks。frame 写框的 [宽, 高]，所有坐标以框的左下角为原点。
- texts 列出每条说明文字放哪，内容已经定好（texts 里有代入数值后的样子），只写 id 和 at。
- 每个对外的信号端口都要有网络标签，电源和地用符号；端口网络可以只接一个引脚。
- 引脚号写立创符号的（parts 里列着），和 module.json 里的可能不同，程序已经换算好。`

/** 模块 + 定料 → 立创引脚号写的连接关系。 */
export function moduleCircuit(data, binding) {
  const bound = new Map(binding.parts.map(part => [part.ref, part]))
  const missing = data.parts.filter(part => !bound.has(part.ref)).map(part => part.ref)
  if (missing.length > 0) throw bad(`${missing.join('、')} 还没有定料，画不了：不贴的也要选一颗料才有符号`)
  const swap = (text) => { const { ref, pin } = splitPin(text); return `${ref}.${bound.get(ref).pins.find(item => item.module === pin).library}` }
  const extra = binding.parts.flatMap(part => (part.extra ?? []).map(item => ({ pin: `${part.ref}.${item.library}`, net: item.net })))
  return {
    components: data.parts.map(part => ({ ref: part.ref, lcsc: bound.get(part.ref).lcsc, ...(part.dnp ? { dnp: true } : {}) })),
    nets: data.nets.map(net => ({ name: net.name, kind: net.kind, pins: [...net.pins.map(swap), ...extra.filter(item => item.net === net.name).map(item => item.pin)] })),
    no_connect: [...[...data.no_connect, ...(data.unspecified ?? [])].map(swap), ...extra.filter(item => item.net === 'NC').map(item => item.pin)],
  }
}

/** 相对坐标 → 图页上的坐标，框放在可画区域的左上角。放不进 A4 时用 A3。 */
export function placeOnPage(drawing, data) {
  const [width, height] = drawing.frame
  const page = ['A4', 'A3'].map(pageGeometry).find(({ area }) => width <= area.maxX - area.minX && height <= area.maxY - area.minY)
  if (page === undefined) return { problems: [`框 ${width}×${height} 连 A3 都放不下`] }
  const [dx, dy] = [page.area.minX, Math.floor((page.area.maxY - height) / 5) * 5]
  const move = ([x, y]) => [x + dx, y + dy]
  const place = new Map(drawing.texts.map(item => [item.id, item.at]))
  const problems = [
    ...data.texts.filter(text => !place.has(text.id)).map(text => `说明文字 ${text.id} 没有写放在哪`),
    ...[...place.keys()].filter(id => !data.texts.some(text => text.id === id)).map(id => `texts 里的 ${id} 不是模块的说明文字`),
  ]
  if (problems.length > 0) return { problems }
  const lines = kind => data.texts.filter(text => text.kind === kind).map(text => ({ text: renderText(text.text, data), at: move(place.get(text.id)) }))
  return {
    problems,
    drawing: {
      page: page.size,
      components: drawing.components.map(({ attrs, ...item }) => ({ ...item, x: item.x + dx, y: item.y + dy, attrs: { ...attrs, designator: move(attrs.designator), name: move(attrs.name) } })),
      blocks: [{ name: blockName(data), refs: data.parts.map(part => part.ref), frame: [dx, dy, dx + width, dy + height], notes: lines('note'), formulas: lines('formula') }],
      wires: drawing.wires.map(line => line.map(move)),
      labels: drawing.labels.map(item => ({ ...item, at: move(item.at) })),
      flags: drawing.flags.map(item => ({ ...item, at: move(item.at) })),
    },
  }
}

/** 截图是整张图纸，裁到模块的框，四周留一点。 */
function cropToFrame(png, { page, blocks: [{ frame: [x1, y1, x2, y2] }] }) {
  const size = pngSize(png)
  if (size === undefined) return png
  const { width, height } = pageGeometry(page)
  // 横竖同一个比例，图纸四周留的白边一样宽。
  const scale = (size.width - size.height) / (width - height)
  const margin = (size.width - width * scale) / 2
  const pad = 14
  return cropPng(png, [margin + (x1 - pad) * scale, margin + (height - y2 - pad) * scale, (x2 - x1 + 2 * pad) * scale, (y2 - y1 + 2 * pad) * scale])
}

/** 框右下角的标题。 */
const blockName = (data) => { const core = data.parts.find(part => part.ref === data.card.core)?.mpn; return `${data.card.category} ${core ?? data.id.split('-').slice(1).join('-').toUpperCase()}`.slice(0, 30) }

/** 临时工程的选型表：erc 闸门从这里认 C 编号、数量和第二行显示的取值。 */
const selectionOf = (data, binding) => ({ revision: 1, parts: binding.parts.map((part) => { const value = data.parts.find(item => item.ref === part.ref)?.value; return { block: blockName(data), role: part.ref, lcsc: part.lcsc, mpn: part.mpn, qty: 1, ...(value ? { value } : {}), library: { mpn: part.mpn } } }) })

const cell = value => String(value ?? '').replaceAll('|', '\\|').replace(/\s+/gu, ' ')
const table = (heads, rows) => [`| ${heads.join(' | ')} |`, `|${heads.map(() => '---').join('|')}|`, ...rows.map(row => `| ${row.map(cell).join(' | ')} |`), '']
const ROLE = { power_in: '电源输入', power_out: '电源输出', ground: '地', signal_in: '信号输入', signal_out: '信号输出', signal_bidir: '信号双向', open_drain: '开漏输出', passive: '其他' }

/** 给人看的说明，全部由 module.json 生成，不单独维护。 */
export function moduleMarkdown(data) {
  const limit = value => (typeof value === 'object' && value !== null ? (() => { const param = data.params.find(item => item.id === value.param); return `${param.default}（可调）` })() : value)
  const cites = item => (item.cite ?? []).map(({ source: id, page }) => {
    const source = data.sources.find(entry => entry.id === id)
    // 同一颗芯片引了两版手册时写明是哪一版，页码不通用。
    const twice = data.sources.filter(entry => entry.mpn !== undefined && entry.mpn === source?.mpn).length > 1
    return `${source?.mpn ?? id} 手册${twice ? ` ${source.version} ` : ''}第 ${page} 页`
  }).join('、')
  const primary = data.sources.find(source => source.role === 'primary')
  return [
    `# ${data.id}`, '', `${data.card.function}${data.card.measures ? `。测${data.card.measures.join('、')}` : ''}`, '', '![原理图](schematic.png)', '',
    ...(data.card.not_for.length > 0 ? ['**不适用：**', '', ...data.card.not_for.map(item => `- ${item}`), ''] : []),
    ...(data.card.notes.length > 0 ? ['**注意：**', '', ...data.card.notes.map(note => `- ${note.stage ? `【${note.stage.map(stage => STAGE_NAMES[stage]).join('、')}】` : ''}${note.when ? `${note.when}：` : ''}${note.text}${cites(note) ? `（${cites(note)}）` : ''}`), ''] : []),
    '## 对外的端口', '', ...table(['端口', '类型', '必接', '电压 V', '最大电流 mA', '外部要满足', '出处'], data.ports.map(port => [port.net, ROLE[port.role], port.required ? '是' : '', port.min_v === undefined ? '' : `${limit(port.min_v)}～${limit(port.max_v)}`, limit(port.max_ma), (port.needs ?? []).join('；'), cites(port) || port.basis])),
    ...(data.params.length > 0 ? ['## 可以调的', '', ...table(['参数', '算式', '现在', '允许范围', '出处'], data.params.map(param => [param.id, param.expr, `${param.default}${param.unit}`, `${param.min}～${param.max}${param.unit}`, cites(param) || param.basis]))] : []),
    '## 器件', '', ...table(['位号', '型号或取值', '封装', '其他'], data.parts.map(part => [part.ref, part.mpn ?? part.value ?? part.color, part.package, [part.tolerance, part.voltage_v && `≥${part.voltage_v}V`, part.dielectric, part.color && part.mpn && part.color, part.dnp && '不贴', part.optional].filter(Boolean).join('，')])),
    '## 来源', '', ...data.sources.map(source => `- ${source.role === 'primary' ? '电路取自' : '核对用'}：${[source.title ?? source.mpn, source.url, source.commit && `提交 ${source.commit}`, source.license, source.attribution, source.version].filter(Boolean).join('，')}`), '',
    ...(data.changes.length > 0 ? ['和来源不一样的地方：', '', ...data.changes.map(change => `- ${change.date ?? ''} ${change.what}（${change.why}）`), ''] : []),
  ].join('\n')
}

/**
 * 画一个模块。不给 drawing 时返回要画什么；check 为 true 时只在本地核对。
 * 画好以后写 drawing.json、schematic.png、module.md。
 * @param {{dir: string, drawing?: object, check?: boolean}} options
 */
export async function drawModule({ dir, drawing, check = false }, { editor = editorSchematic(), work = REVIEW } = {}) {
  const folder = resolve(dir)
  const data = await needJson(join(folder, 'module.json'))
  onlyDraft(data)
  const { errors } = checkModule(data)
  if (errors.length > 0) throw bad(`module.json 有错，先改好：${errors.join('；')}`)
  const binding = await readBinding(folder, data)
  if (binding === undefined) throw bad('还没有定料：先跑 wishproof module bind')
  if (binding.stale) throw bad('定料以后器件或连接改过，重新跑一次 wishproof module bind')
  const circuit = moduleCircuit(data, binding)
  const symbols = await editor.symbols([...new Set(binding.parts.map(part => part.lcsc))])
  const texts = data.texts.map(({ id, kind, text }) => ({ id, kind, text: renderText(text, data) }))
  const ask = (rejected, previous = drawing) => ({
    state: rejected ? 'rejected' : 'needs_drawing',
    ...(rejected ? { problems: rejected } : { instructions: `${circuitInstructions(undefined, 'drawing')}\n${EXTRA}`, schema: DRAW_SCHEMA, title: blockName(data), connections: circuit, texts,
      parts: binding.parts.map(part => ({ ref: part.ref, lcsc: part.lcsc, shows: data.parts.find(item => item.ref === part.ref)?.value ?? part.mpn, bbox: symbols[part.lcsc]?.bbox, pins: symbols[part.lcsc]?.pins?.map(({ number, name, side, x, y }) => ({ number, name, side, x, y })), ...(symbols[part.lcsc]?.error ? { error: symbols[part.lcsc].error } : {}) })),
      ...(previous ? { previous } : {}) }),
  })
  if (drawing === undefined) return ask(undefined, await needJson(join(folder, 'drawing.json')).then(({ format: _format, symbols: _symbols, ...rest }) => rest, () => undefined))
  const wrong = []
  checkValue(drawing, DRAW_SCHEMA, '', wrong)
  const placed = wrong.length > 0 ? { problems: wrong } : placeOnPage(drawing, data)
  if (placed.problems.length > 0) return ask(placed.problems)

  // 重画没过时，不能留着上一次的结论。
  if (!check) await rm(join(folder, 'drawn.json'), { force: true })
  await mkdir(join(work, 'wish'), { recursive: true })
  await writeFile(join(work, 'wish', 'selection.json'), JSON.stringify(selectionOf(data, binding), null, 2))
  const contract = { revision: 1, wish: '模块库审阅用：每次只画一个模块，画之前会清空' }
  const single = new Set(data.ports.map(port => port.net))
  const { page, blocks, components, ...rest } = placed.drawing
  const lcsc = new Map(circuit.components.map(item => [item.ref, item]))
  const full = { page, blocks, ...rest, nets: circuit.nets, no_connect: circuit.no_connect, components: components.map(item => ({ ...lcsc.get(item.ref), ...item })) }
  const drawn = await createErcRunner({ editor, single })({ projectDir: work, contract, data: full, check })
  if (drawn.blocked) throw new EdaError(drawn.blocked)
  if (drawn.needs) return ask(drawn.needs.rejected ?? ['画法没有通过，但没有说明原因'])
  if (check) return { state: 'checked', note: drawn.checked.note }
  if (drawn.status !== 'pass') return { state: 'failed', problems: [drawn.note] }
  const compared = await createNetlistRunner({ editor })({ projectDir: work, contract })
  if (compared.blocked) throw new EdaError(compared.blocked)
  if (compared.status !== 'pass') return { state: 'failed', problems: [compared.note] }
  const saved = { format: 1, ...drawing, symbols: Object.fromEntries(binding.parts.map(part => [part.ref, symbols[part.lcsc].pins.map(({ number, name, x, y }) => ({ number, name, offset: [x, y] }))])) }
  await writeFile(join(folder, 'drawing.json'), `${JSON.stringify(saved, null, 2)}\n`)
  await writeFile(join(folder, 'module.md'), moduleMarkdown(data))
  const image = drawn.image === undefined ? undefined : join(folder, 'schematic.png')
  if (image) await writeFile(image, cropToFrame(await readFile(join(work, drawn.image)), placed.drawing))
  else await rm(join(folder, 'schematic.png'), { force: true })
  if (image) await writeFile(join(folder, 'drawn.json'), `${JSON.stringify({ format: 1, at: new Date().toISOString(), module: moduleDigest(data, saved), binding: bindingDigest(binding), image: await fileDigest(image), checks: '编辑器原理图检查没有问题，网表逐脚一致' }, null, 2)}\n`)
  const actual = JSON.parse(await readFile(join(work, 'wish', 'netlist-r1.json'), 'utf8')).components
  return { state: 'drawn', files: ['drawing.json', 'module.md', ...(image ? ['schematic.png'] : [])], pins: actual.reduce((sum, item) => sum + Object.keys(item.pins).length, 0), note: compared.note }
}
