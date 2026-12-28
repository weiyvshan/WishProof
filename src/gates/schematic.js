// 原理图阶段的两个闸门。
// erc：Agent 交回电路的连接关系（器件位号、网络、不连接的引脚），并亲自编排整张图（图幅、器件坐标和朝向、
//      功能块的框、导线、网络标签、电源和地符号）。程序不摆放、不布线，只在本地核对连接和画图规范，
//      不符合的退回；核对通过才按坐标画进编辑器，保存后跑编辑器的原理图检查。
//      分两步要数据：先只交连接关系，核对后固定在 wish/schematic-connections.json；再交画法。也收一次交齐的。
// netlist：从编辑器导出网表，逐引脚对照交回的连接关系。
import { createHash } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { EdaError } from '../eda.js'
import { filmMode, recordTake, stepOrder } from '../film.js'
import { readJson, writeWish } from '../json-file.js'
import { checkValue } from '../library.js'
import { keptModules, mergeModules, moduleNotes, moduleTexts, PORTS_SCHEMA, readUse } from '../module-use.js'
import { carryDrawing, PLACE_SCHEMA, placeModules } from '../module-carry.js'
import { CIRCUIT_SCHEMA, inferNetKind, NET_KINDS, NET_NAME, PIN_REF, REF, ROTATIONS } from '../circuit-schema.js'
import { buildPlan, LINE, placedShape } from '../schematic-plan.js'
import { readBudget } from './budget.js'
import { removeAccount } from '../project-file.js'
import { loadStyle, StyleError } from '../schematic-style.js'
import { PAGE_SIZES } from '../layout.js'

export { CIRCUIT_SCHEMA, inferNetKind, NET_KINDS }

/**
 * 给 Agent 的说明：字段和坐标的写法在这里；画成什么样（画图规范）来自风格文件，原样附在后面。
 */
export function circuitInstructions(style = loadStyle(), stage) {
  const full = fullInstructions(style)
  if (stage === undefined) return full
  const connections = full.indexOf('\n连接关系：\n')
  const coords = full.indexOf('\n坐标：\n')
  if (stage === 'connections') {
    return `以资深硬件工程师的身份，按选型表和数据手册的典型应用写出电路的连接关系。分两步：这一步只交连接关系——每个器件的位号、每个网络连哪些引脚、哪些引脚有意悬空；程序核对后固定下来，下一步再编排原理图。不符合的列在 rejected 里退回。这一步 components 只写 ref、lcsc（预留不贴的加 dnp: true），不写坐标。${full.slice(connections, coords)}`
  }
  return `以资深硬件工程师的身份，像手绘一样亲自编排整张原理图：每个器件摆在哪、朝哪，每根线怎么走，标签和电源、地符号放在哪。连接关系已经核对并固定（${CONNECTIONS_JSON}，connections 里也列着），这一步只交画法：page、components（ref、x、y、rotation、mirror、attrs，不用再写 lcsc）、blocks、wires、labels、flags。画出来的连接要和固定的连接关系逐引脚一致；连接关系要改，就重新交 components（ref、lcsc）、nets、no_connect。程序不替你摆放、布线，只按你给的坐标画，画之前逐条核对连接和画图规范，不符合的列在 rejected 里退回。${full.slice(coords).replace('components 写 ref、lcsc、x、y', 'components 写 ref、x、y').replace('；预留不贴的写 dnp: true，画成灰色，仍按正常器件写连接关系', '')}`
}

function fullInstructions(style) {
  const S = style.config
  return `以资深硬件工程师的身份，按选型表和数据手册的典型应用写出电路的连接关系，并像手绘一样亲自编排整张原理图：每个器件摆在哪、朝哪，每根线怎么走，标签和电源、地符号放在哪。程序不替你摆放、布线，只按你给的坐标画，画之前逐条核对连接和画图规范，不符合的列在 rejected 里退回。
连接关系：
- components：每个实际器件一个位号（ref，如 U1、R3、C2），lcsc 取选型表里的 C 编号。同一个 C 编号的器件个数，要等于选型表里这个编号的数量之和。
- nets：每个网络写网络名和它连接的全部引脚。引脚写成“位号.引脚号”，如 U1.8。引脚号以 parts 里各器件的引脚表为准，不要按引脚名去猜。
- 网络名只用大写字母、数字和 _ + - . /。电源和地用常见名称，如 GND、VBAT、VBUS、3V3；其他网络也要起有意义的名字，如 TRIG、LED_K。
- kind：power、ground、analog_ground 用电源、地符号，signal 用导线或网络标签。省略时按网络名推断：GND、DGND、PGND、VSS 开头的是 ground，AGND 开头的是 analog_ground，VCC、VDD、VBUS、VBAT、VIN、VSYS 开头的和 3V3、5V、+12V 这类是 power，其余是 signal。推断不对时显式写 kind。
- 每个网络至少连两个引脚。每个引脚要么属于一个网络，要么列进 no_connect（有意悬空，程序打不连接标记，不接线）；一个引脚只能属于一个网络。
- 外围器件和接法按手册的典型应用来，取值以选型表为准。
坐标：
- 单位 10 mil，原点在图页左下角，Y 向上；所有坐标都落在 5 的格点上。
- page 写 A4（宽 1170、高 825）或 A3（宽 1654、高 1169）。合理布局能放进一张 A4 就用 A4，不为宽松改用 A3。可画区域是四周各缩进 30；右下角标题栏占 x 从“宽 − 720”到“宽 − 30”、y 30～220，框不能压上去。框不必铺满整页。
- parts 里给出每个器件符号在 rotation 0、不镜像时的外形 bbox，和各引脚相对锚点的坐标 x、y 与朝向 side。器件放在 (x, y)，引脚的绝对坐标 = (x, y) + 变换后的相对坐标。rotation 顺时针（与编辑器显示一致）：90 时 (px, py) → (py, −px)，180 时 → (−px, −py)，270 时 → (−py, px)；mirror 在旋转之后把横坐标取反。外形同样变换。引脚要落在 5 的格点上。
- components 写 ref、lcsc、x、y，以及 rotation（0、90、180、270）、mirror；预留不贴的写 dnp: true，画成灰色，仍按正常器件写连接关系。attrs 定好器件旁两行文字的左下角 {"designator":[x,y],"name":[x,y]}：位号在上，第二行在下（parts 里有 value 的显示取值，如“10kΩ”，其余显示型号 mpn），位号的 y 比第二行至少高 10。字高约 8、每个字符约宽 4.5。竖长的器件（如多脚连接器）可加 "vertical": true，第二行转 90° 竖着写在本体外侧，从左下角往上写。文字不压器件、导线、引脚号、标签、符号和别的文字。
画法（字段写法；画成什么样看后面的画图规范）：
- blocks：按信号从左到右列出功能块。每块写 name（框右下角的标题，写这块的功能，程序放在框内右下角，右边、下边各离框 ${S.frame.pad}）、refs（这块的器件位号，每个器件只属于一块）、frame（框的 [minX, minY, maxX, maxY]）；notes（可选，至多 3 条）讲工作条件和关键行为，formulas（可选，至多 3 条）列出决定关键参数的计算，代入实际取值并算出结果，公式要和手册一致。每条写成 {"text":"...","at":[x,y]}，at 是文字左下角；文字每个字符约宽 5、汉字 8、字高 10，行距 ${LINE}。
- 框里四周留 ${S.frame.pad}，器件外形、导线、标签、符号和所有文字都在这个范围里；框不重叠。
- wires：每根线写成一串拐点 [[x1,y1],[x2,y2],...]，只能横竖走。线的端点落在引脚上、别的线的端点上或别的线中间（T 形，程序会在接点处断开，让它连通）；引脚不能落在线段中间；一个接点可以接三根线（T 形）或四根线（十字）；线不能穿过或贴着器件外形走。
- labels：[{"net":"OUT","at":[x,y]}]，只用于信号网络。at 是引出的一段短线朝外的那一端，这一端不接别的东西。文字写在线的上方（竖线写在左侧），${S.label.textAt === 'outer' ? '朝右的短线文字右端对齐外端' : `朝右的短线文字从离里端 ${S.label.innerGap} 处写起`}，朝左、朝上、朝下的短线从外端往里写；每个字符约宽 5、汉字 8、字高 10，文字不伸出短线，短线不够长就退回；文字不能压到器件、别的线和别的文字。
- flags：[{"net":"GND","at":[x,y]}]，只用于电源和地。符号接在一段引线的末端，朝向就是这段引线伸出的方向。符号沿引线方向占 30、两侧各约 7～10（网络名长时更宽）。
画图规范（来自风格文件 ${style.source}；退回时标“规范「条目名」：”）：
${style.rules}`
}

/** 第一步交的：连接关系。 */
export const CONNECTIONS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['components', 'nets'],
  properties: {
    components: {
      type: 'array',
      minItems: 1,
      items: { type: 'object', additionalProperties: false, required: ['ref', 'lcsc'], properties: { ref: CIRCUIT_SCHEMA.properties.components.items.properties.ref, lcsc: CIRCUIT_SCHEMA.properties.components.items.properties.lcsc, dnp: CIRCUIT_SCHEMA.properties.components.items.properties.dnp } },
    },
    nets: CIRCUIT_SCHEMA.properties.nets,
    no_connect: CIRCUIT_SCHEMA.properties.no_connect,
  },
}

/** 第二步交的：画法。连接关系用已固定的那份。 */
export const DRAWING_SCHEMA = (() => {
  const { lcsc, dnp, ...placing } = CIRCUIT_SCHEMA.properties.components.items.properties
  const { nets, no_connect: noConnect, components, ...rest } = CIRCUIT_SCHEMA.properties
  return {
    type: 'object',
    additionalProperties: false,
    required: ['page', 'components', 'blocks', 'wires'],
    properties: { ...rest, components: { ...components, items: { ...components.items, required: ['ref', 'x', 'y', 'attrs'], properties: placing } } },
  }
})()

const CONNECTION_KEYS = ['components', 'nets', 'no_connect']
const DRAWING_KEYS = ['page', 'blocks', 'wires', 'labels', 'flags']

const MODULE_NOTE = `
用了模块库里模块的功能块（modules 里列着）：模块里的器件和内部连接由程序展开，不要写进 components 和 nets，也不要用它们占掉的位号（refs 里列着）。
- components、nets、no_connect 只写模块以外的器件；网络可以先只写一个模块外的引脚，模块的端口并进来后再核对。没有模块外的器件时写空数组。
- modules 写每个模块的端口接到工程的哪个网络，如 [{"block":"充电","ports":{"VBUS":"VBUS","VBAT":"VBAT","GND":"GND"}}]。必接的都要写；可选的不接就不写。`

const CARRY_NOTE = `
用了模块库里模块的功能块，画法可以照搬：module_drawings 里 ready 为 true 的，位号、网络名已经换好，单独核对过，size 是它占的宽和高。
- 照搬的写进 modules，如 [{"block":"充电","at":[30,480]}]，at 是它左下角放在图页的哪里；里面的器件、导线、标签、符号、说明文字都由程序放，不要再写进 components、wires、blocks。
- 要和同排、同列的框对齐就写 frame，把 at 定在框里合适的位置。要在这个框里添模块以外的器件（插座、按键、上拉电阻），也把框写大，画在模块占的那块地方外面：器件照常写进 components 和 wires，位号列进这一条的 refs。
- ready 为 false 的写了原因 why，这一块自己排；带了坐标的可以拿来改，坐标以框的左下角为原点。觉得照搬不合适的也可以自己排，不写进 modules 就行。`

const SCHEMATIC_JSON = 'wish/schematic.json'
const CONNECTIONS_JSON = 'wish/schematic-connections.json'
const CREATED_KEYS = ['components', 'wires', 'labels', 'flags', 'texts', 'frames']
const SNAPSHOT_KEYS = ['components', 'wires', 'texts', 'frames']
/** 几组图元 ID 按类合并、去重。 */
const unionIds = (...groups) => Object.fromEntries(CREATED_KEYS.map(key => [key, [...new Set(groups.flatMap(group => group?.[key] ?? []))]]))

/**
 * 把画图脚本带回的工程文件存成 wish/project-r<版本>.epro2。同一版里原理图和 PCB 两个闸门写同一个文件，后写的更全。
 * 写之前清空里面的编辑器账号信息，工程目录常会公开。
 * 返回要并进闸门结果的 project_file 和接在 note 后面的一句话；没导出来时只有说明，不影响闸门。
 * 账号信息没清掉时照样存，另带 warning：闸门不通过时 note 里没有 tail，也要接上它。
 */
export async function saveProjectFile(projectDir, revision, drawn) {
  const missing = reason => ({ tail: `。工程文件没导出来（${reason}），不影响这个闸门` })
  if (!drawn.epro2) return drawn.epro2Error ? missing(drawn.epro2Error) : { tail: '' }
  const bytes = Buffer.from(drawn.epro2, 'base64')
  // epro2 是 ZIP 容器，开头应是 PK
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return missing('编辑器返回的不是 epro2')
  const path = `wish/project-r${revision}.epro2`
  await mkdir(join(projectDir, 'wish'), { recursive: true })
  const { bytes: cleaned, warning } = removeAccount(bytes)
  await writeFile(join(projectDir, path), cleaned)
  const note = warning ? `。${path}：${warning}` : ''
  return { project_file: path, tail: `。整个工程存了一份在 ${path}，宿主里装了查看器时点开它可以缩放、点选着看${note}`, ...(warning ? { warning: note } : {}) }
}

/** 选型表按 C 编号汇总：型号、数量之和、用途、功能块。 */
function selectedParts(selection) {
  const parts = new Map()
  for (const row of selection.parts) {
    const part = parts.get(row.lcsc) ?? { lcsc: row.lcsc, mpn: row.library?.mpn ?? row.mpn, qty: 0, roles: [], block: row.block, ...(row.value ? { value: row.value } : {}) }
    part.qty += row.qty
    part.roles.push(`${row.block}/${row.role}${row.value ? ` ${row.value}` : ''}`)
    parts.set(row.lcsc, part)
  }
  return parts
}

/**
 * 本地核对电路连接关系。返回 {problems, circuit}；circuit 里网络名已转大写。
 * symbols：{C编号: {pins: [{number, name}], error?}}。
 * single 是可以只有一个引脚的网络：单独画一个模块时，对外的端口就是这样。
 */
export function checkCircuit(data, parts, symbols, { scope, single = new Set() } = {}) {
  const problems = []
  // scope 为 connections 时只核对连接关系：位号、料号和数量、网络、引脚；坐标和画法不看。
  const drawing = scope !== 'connections'
  if (data === null || typeof data !== 'object' || !Array.isArray(data.components) || !Array.isArray(data.nets)) {
    return { problems: [drawing ? '需要 {"page":"A4","components":[...],"blocks":[...],"nets":[...],"no_connect":[...],"wires":[...],"labels":[...],"flags":[...]}' : '需要 {"components":[{"ref":"U1","lcsc":"C123"}],"nets":[...],"no_connect":[...]}'] }
  }
  for (const key of Object.keys(data)) if (!(drawing ? ['page', 'components', 'blocks', 'nets', 'no_connect', 'wires', 'labels', 'flags'] : CONNECTION_KEYS).includes(key)) problems.push(`不认识的字段 ${key}${key === 'rows' ? '（现在由你直接给出器件坐标和导线，不再写 rows）' : ''}`)
  if (drawing && !Object.hasOwn(PAGE_SIZES, data.page)) problems.push(`page 要写 ${Object.keys(PAGE_SIZES).join(' 或 ')}`)

  const components = new Map()
  const counts = new Map()
  for (const [index, component] of data.components.entries()) {
    const at = `components[${index}]`
    if (!REF.test(component?.ref ?? '')) { problems.push(`${at}.ref 要写成大写字母加数字，如 U1、R12`); continue }
    if (components.has(component.ref)) { problems.push(`位号 ${component.ref} 重复`); continue }
    for (const key of Object.keys(component)) if (!(drawing ? ['ref', 'lcsc', 'x', 'y', 'rotation', 'mirror', 'dnp', 'attrs'] : ['ref', 'lcsc', 'dnp']).includes(key)) problems.push(`${component.ref} 有不认识的字段 ${key}${drawing ? '' : '（这一步只写 ref、lcsc、dnp，坐标下一步再交）'}`)
    if (drawing && (!Number.isInteger(component.x) || !Number.isInteger(component.y))) problems.push(`${component.ref} 要写坐标 x、y（整数，5 的倍数）`)
    const attrs = component.attrs
    if (attrs !== undefined && !(isPoint(attrs?.designator) && isPoint(attrs?.name) && Object.keys(attrs).every(k => ['designator', 'name', 'vertical'].includes(k)) && [undefined, true, false].includes(attrs.vertical))) problems.push(`${component.ref} 的 attrs 要写成 {"designator":[x,y],"name":[x,y]}，竖长器件可加 "vertical": true`)
    if (component.rotation !== undefined && !ROTATIONS.includes(component.rotation)) problems.push(`${component.ref} 的 rotation 只能是 0、90、180、270`)
    if (component.mirror !== undefined && typeof component.mirror !== 'boolean') problems.push(`${component.ref} 的 mirror 要写 true 或 false`)
    if (component.dnp !== undefined && typeof component.dnp !== 'boolean') problems.push(`${component.ref} 的 dnp 要写 true 或 false`)
    const part = parts.get(component.lcsc)
    if (part === undefined) { problems.push(`${component.ref} 的 ${component.lcsc} 不在选型表里`); continue }
    const symbol = symbols[component.lcsc]
    if (symbol === undefined) { problems.push(`${component.ref}：器件库里读不到 ${component.lcsc} 的符号`); continue }
    if (symbol.error !== undefined) { problems.push(`${component.ref}：读不到 ${component.lcsc} 的符号引脚（${symbol.error}），可能是多子部件符号，暂不支持`); continue }
    components.set(component.ref, {
      ref: component.ref,
      lcsc: component.lcsc,
      x: Number.isInteger(component.x) ? component.x : 0,
      y: Number.isInteger(component.y) ? component.y : 0,
      rotation: ROTATIONS.includes(component.rotation) ? component.rotation : 0,
      mirror: component.mirror === true,
      dnp: component.dnp === true,
      ...(isPoint(attrs?.designator) && isPoint(attrs?.name) ? { attrs: { designator: attrs.designator, name: attrs.name, ...(attrs.vertical === true ? { vertical: true } : {}) } } : {}),
      pins: new Set(symbol.pins.map(pin => pin.number)),
    })
    counts.set(component.lcsc, (counts.get(component.lcsc) ?? 0) + 1)
  }
  for (const part of parts.values()) {
    const count = counts.get(part.lcsc) ?? 0
    if (count !== part.qty) problems.push(`${part.lcsc}（${part.mpn}）选型表里共 ${part.qty} 个，电路里有 ${count} 个`)
  }

  const blocks = drawing ? checkBlocks(data.blocks, components, problems) : []

  const used = new Map() // "U1.8" → 网络名
  const take = (pinRef, owner) => {
    const match = PIN_REF.exec(pinRef ?? '')
    if (match === null) { problems.push(`${owner}：引脚 ${JSON.stringify(pinRef)} 要写成“位号.引脚号”，如 U1.8`); return false }
    const component = components.get(match[1])
    if (component === undefined) { problems.push(`${owner}：没有器件 ${match[1]}`); return false }
    if (!component.pins.has(match[2])) {
      problems.push(`${owner}：${match[1]}（${component.lcsc}）没有引脚 ${match[2]}，有 ${[...component.pins].join('、')}`)
      return false
    }
    if (used.has(pinRef)) { problems.push(`${pinRef} 同时出现在 ${used.get(pinRef)} 和 ${owner}`); return false }
    used.set(pinRef, owner)
    return true
  }

  const nets = []
  const names = new Set()
  for (const [index, net] of data.nets.entries()) {
    const name = String(net?.name ?? '').trim().toUpperCase()
    if (!NET_NAME.test(name)) { problems.push(`nets[${index}] 的网络名 ${JSON.stringify(net?.name)} 不合法，只用大写字母、数字和 _ + - . /`); continue }
    if (names.has(name)) { problems.push(`网络 ${name} 重复，同一网络的引脚写在一起`); continue }
    names.add(name)
    for (const key of Object.keys(net)) if (!['name', 'kind', 'pins'].includes(key)) problems.push(`网络 ${name} 有不认识的字段 ${key}`)
    if (net.kind !== undefined && !NET_KINDS.includes(net.kind)) { problems.push(`网络 ${name} 的 kind 只能是 ${NET_KINDS.join(' / ')}`); continue }
    if (!Array.isArray(net.pins) || net.pins.length < (single.has(name) ? 1 : 2)) { problems.push(`网络 ${name} 至少要连两个引脚`); continue }
    const pins = net.pins.filter(pin => take(pin, `网络 ${name}`))
    nets.push({ name, kind: net.kind ?? inferNetKind(name), pins })
  }
  const noConnect = (data.no_connect ?? []).filter(pin => take(pin, 'no_connect'))

  for (const component of components.values()) {
    const missing = [...component.pins].filter(pin => !used.has(`${component.ref}.${pin}`))
    if (missing.length > 0) problems.push(`${component.ref} 的引脚 ${missing.join('、')} 没有接，也没列进 no_connect`)
  }

  // 画法：导线、标签、符号的格式。
  const wires = []
  if (!drawing) { /* 画法下一步再看 */ } else if (!Array.isArray(data.wires)) problems.push('wires 要写成导线的数组，每根是一串拐点 [[x1,y1],[x2,y2],...]')
  else data.wires.forEach((line, i) => {
    if (!Array.isArray(line) || line.length < 2 || !line.every(isPoint)) problems.push(`wires[${i}] 要写成至少两个点的折线 [[x1,y1],[x2,y2],...]，坐标是整数`)
    else wires.push(line.map(([x, y]) => [x, y]))
  })
  const marks = (field) => {
    const out = []
    const list = (drawing ? data[field] : undefined) ?? []
    if (!Array.isArray(list)) { problems.push(`${field} 要写成 [{"net":"...","at":[x,y]}]`); return out }
    list.forEach((item, i) => {
      const net = String(item?.net ?? '').trim().toUpperCase()
      if (!isPoint(item?.at) || net === '' || Object.keys(item).some(k => k !== 'net' && k !== 'at')) { problems.push(`${field}[${i}] 要写成 {"net":"...","at":[x,y]}`); return }
      if (!names.has(net)) { problems.push(`${field}[${i}] 的 ${net} 不在 nets 里`); return }
      out.push({ net, at: [item.at[0], item.at[1]] })
    })
    return out
  }
  const labels = marks('labels')
  const flags = marks('flags')
  return {
    problems,
    circuit: {
      page: Object.hasOwn(PAGE_SIZES, data.page) ? data.page : 'A4',
      components: [...components.values()].map(({ pins, dnp, attrs, ...rest }) => ({ ...rest, ...(dnp ? { dnp: true } : {}), ...(attrs ? { attrs } : {}) })),
      blocks,
      nets,
      no_connect: noConnect,
      wires,
      labels,
      flags,
    },
  }
}

const isPoint = p => Array.isArray(p) && p.length === 2 && p.every(Number.isInteger)

/** 核对功能块：每块有名字、框和器件，每个器件恰好属于一块。 */
function checkBlocks(blocks, components, problems) {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    problems.push('blocks 要按信号从左到右列出功能块：[{"name":"...","notes":[{"text":"...","at":[x,y]}],"formulas":[{"text":"...","at":[x,y]}],"refs":["U1","R1"],"frame":[minX,minY,maxX,maxY]}]')
    return []
  }
  const seen = new Map()
  const out = []
  for (const [index, block] of blocks.entries()) {
    const at = `blocks[${index}]`
    const name = String(block?.name ?? '').trim()
    if (name === '' || name.length > 30) problems.push(`${at}.name 要写块名，不超过 30 字`)
    const lines = key => {
      const value = block?.[key] ?? []
      const ok = item => typeof item?.text === 'string' && item.text.trim() !== '' && item.text.trim().length <= 60 && isPoint(item.at) && Object.keys(item).length === 2
      if (!Array.isArray(value) || value.length > 3 || !value.every(ok)) {
        problems.push(`${at}（${name}）的 ${key} 要写成至多 3 条 {"text":"...","at":[x,y]}，at 是文字左下角，放在所说明的电路旁，每条不超过 60 字`)
        return []
      }
      return value.map(item => ({ text: item.text.trim(), at: item.at }))
    }
    const notes = lines('notes')
    const formulas = lines('formulas')
    for (const key of Object.keys(block ?? {})) if (!['name', 'notes', 'formulas', 'refs', 'frame'].includes(key)) problems.push(`${at} 有不认识的字段 ${key}${key === 'rows' ? '（现在由你直接给出器件坐标，用 refs 列出这块的器件、frame 给出框）' : key === 'note' ? '（说明改写在 notes 里）' : ''}`)
    const f = block?.frame
    if (!Array.isArray(f) || f.length !== 4 || !f.every(Number.isInteger) || f[0] >= f[2] || f[1] >= f[3]) {
      problems.push(`${at}（${name}）的 frame 要写成框的 [minX, minY, maxX, maxY]，整数，min 小于 max`)
      continue
    }
    if (!Array.isArray(block?.refs) || block.refs.length === 0) {
      problems.push(`${at}（${name}）的 refs 要列出这块的器件位号，如 ["U1","R1"]`)
      continue
    }
    const refs = []
    for (const ref of block.refs) {
      if (!components.has(ref)) { problems.push(`${at}（${name}）里的 ${ref} 不在 components 里`); continue }
      if (seen.has(ref)) { problems.push(`${ref} 同时出现在 ${seen.get(ref)} 和 ${name}`); continue }
      seen.set(ref, name)
      refs.push(ref)
    }
    out.push({ name, notes, formulas, refs, frame: { minX: f[0], minY: f[1], maxX: f[2], maxY: f[3] } })
  }
  const missing = [...components.keys()].filter(ref => !seen.has(ref))
  if (missing.length > 0) problems.push(`${missing.join('、')} 没放进任何功能块`)
  return out
}

/**
 * 按 Agent 的画法生成画图计划，并核对：画法和画图规范的问题（buildPlan），
 * 以及按图算出的连通关系与交回的连接关系是否一致。返回 {plan, problems, named, moves}。
 */
export function planDrawing(circuit, symbols, parts = new Map(), style = loadStyle()) {
  const values = Object.fromEntries([...parts.values()].filter(part => part.value).map(part => [part.lcsc, part.value]))
  const { plan, problems, named, pins, moves, used } = buildPlan(circuit, symbols, values, style)
  const withNamed = { ...circuit, nets: circuit.nets.map(net => ({ ...net, named: named.includes(net.name) })) }
  const at = new Map(plan.components.flatMap(c => Object.entries(c.pins).map(([n, p]) => [`${c.ref}.${n}`, p])))
  // 网表差异里的引脚带上坐标，方便对着图改。
  const diffs = compareNetlist(withNamed, groupByRef(pins, circuit)).map(diff => diff.replace(/^([A-Z]{1,6}\d{1,3}\.[A-Za-z0-9_+-]+)(?= )/u, pin => (at.has(pin) ? `${pin}（在 (${at.get(pin).join(', ')})）` : pin)))
  return { plan, problems: [...problems, ...diffs.map(diff => `连接：${diff}`)], named, moves, used }
}

function groupByRef(pins, circuit) {
  const byRef = new Map(circuit.components.map(c => [c.ref, { ref: c.ref, lcsc: c.lcsc, pins: {} }]))
  for (const [pin, net] of Object.entries(pins)) {
    const [ref, number] = pin.split('.')
    byRef.get(ref).pins[number] = net
  }
  return [...byRef.values()]
}

/** 上一版的画法原样交回给 Agent，去掉程序加的 named。 */
const withoutNamed = circuit => ({ ...circuit, nets: circuit.nets.map(({ named, ...net }) => net), blocks: circuit.blocks.map(({ frame: f, ...block }) => ({ ...block, frame: [f.minX, f.minY, f.maxX, f.maxY] })) })

const describe = violation => `${violation.rule}（${violation.type}）：${(violation.primitives ?? []).map(p => (p.designator ? `${p.designator}.${p.name}` : p.name)).join('、')}`

/**
 * 编辑器检查里要管的。只接一个引脚的端口网络（单独画模块时才有），引出的短线会各报一条悬空警告，这是预期的；
 * 线头有没有标签本地核对过，连接还要逐脚对网表。多出来的照样算问题。
 */
function unexpected(violations, circuit) {
  const loose = circuit.nets.filter(net => net.pins.length === 1).length
  const dangling = violations.filter(item => item.rule === 'SHOWDANDLING' && item.type === 'warn')
  return dangling.length <= loose ? violations.filter(item => !dangling.includes(item)) : violations
}

/**
 * 构造 erc 闸门的执行器。
 * @param {{editor: {symbols: Function, draw: Function}, single?: Set<string>}} options single 见 checkCircuit
 */
export function createErcRunner({ editor, single }) {
  return Object.assign(async function erc({ projectDir, contract, data, check = false }) {
    const selection = await readJson(projectDir, 'wish/selection.json')
    if (selection === undefined) return { blocked: '缺 wish/selection.json，先过选型闸门' }
    const parts = selectedParts(selection)
    const { kept, blocked } = await keptModules(projectDir, contract)
    if (blocked) return { blocked }
    const use = kept.length > 0 ? await readUse(projectDir) : undefined
    if (kept.length > 0 && use === undefined) return { blocked: '用了模块库里的模块，但缺 wish/module-use.json：重过一次选型闸门' }
    if (kept.some(item => !use.modules.some(({ block, id, version }) => block === item.block && id === item.id && version === item.version))) return { blocked: 'wish/module-use.json 和契约里的模块对不上（选型以后换过模块）：把 selection 登记为 fail，重过一次选型' }
    let style
    try {
      style = loadStyle()
    } catch (error) {
      if (error instanceof StyleError) return { blocked: `原理图风格文件不能用：${error.message}` }
      throw error
    }

    let symbols
    try {
      symbols = await editor.symbols([...parts.keys()])
    } catch (error) {
      if (error instanceof EdaError) return { blocked: `要读器件符号的引脚，但${error.message}` }
      throw error
    }
    const previous = await readJson(projectDir, SCHEMATIC_JSON)
    const prior = previous?.circuit ? withoutNamed(previous.circuit) : undefined
    // 连接关系是照着选型表写的：这一版里核对过、选型表没变的才算数。
    const basis = createHash('sha256').update(JSON.stringify([[...parts.values()].map(part => [part.lcsc, part.qty]).sort(), ...(kept.length > 0 ? [kept.map(item => [item.block, item.sha256]), use.modules] : [])])).digest('hex').slice(0, 16)
    const stored = await readJson(projectDir, CONNECTIONS_JSON)
    let fixed = stored?.revision === contract.revision && stored?.basis === basis ? stored : undefined
    const symbolOf = part => symbols[part.lcsc]
    // 给 Agent 看的上一版连接关系去掉模块展开出来的，照抄才不会和展开的重复。
    const expanded = new Set(Object.values(stored?.module_blocks ?? {}).flat())
    const ownPins = pins => (pins ?? []).filter(pin => !expanded.has(pin.split('.')[0]))

    const notesHere = await moduleNotes(projectDir, contract, 'circuit')
    /** 模块的画法换成这个工程的样子；搬不了的写明原因。 */
    const carry = connections => kept.map(item => carryDrawing(item, use, connections, symbols, {
      check: circuit => planDrawing(circuit, symbols, parts, style),
      // 不连接的引脚不接线，不算线的落点。
      pinsAt: (components, noConnect) => components.flatMap(c => [...placedShape(symbols[c.lcsc], c.rotation, c.mirror).pins.values()].filter(pin => !noConnect.includes(`${c.ref}.${pin.number}`)).map(pin => `${c.x + pin.at[0]},${c.y + pin.at[1]}`)),
    }, style))
    const needsConnections = rejected => ({
      needs: {
        stage: 'connections',
        instructions: `${circuitInstructions(style, 'connections')}${kept.length > 0 ? MODULE_NOTE : ''}`,
        schema: kept.length > 0 ? { ...CONNECTIONS_SCHEMA, required: [...CONNECTIONS_SCHEMA.required, 'modules'], properties: { ...CONNECTIONS_SCHEMA.properties, modules: PORTS_SCHEMA } } : CONNECTIONS_SCHEMA,
        ...(kept.length > 0 ? { modules: kept.map(({ block, id, data: module }) => ({ block, module: id, refs: Object.fromEntries(use.modules.find(item => item.block === block).parts.map(part => [part.ref, use.refs[`${block} ${part.ref}`]])), ports: module.ports.map(({ net, role, required, interfaces, needs: wants }) => ({ port: net, role, required, ...(interfaces ? { interfaces } : {}), ...(wants ? { needs: wants } : {}) })) })) } : {}),
        ...(notesHere.length > 0 ? { module_notes: notesHere } : {}),
        parts: [...parts.values()].map(part => ({
          ...part,
          pins: symbolOf(part)?.pins?.map(({ number, name }) => ({ number, name })) ?? [],
          ...(symbolOf(part)?.error ? { error: symbolOf(part).error } : {}),
        })),
        ...(rejected !== undefined ? { rejected } : {}),
        ...(prior ? { previous: { revision: previous.revision, components: prior.components.filter(({ ref }) => !expanded.has(ref)).map(({ ref, lcsc, dnp }) => ({ ref, lcsc, ...(dnp ? { dnp } : {}) })), nets: prior.nets.map(net => ({ ...net, pins: ownPins(net.pins) })).filter(net => net.pins.length > 0), no_connect: ownPins(prior.no_connect) } } : {}),
        hint: rejected !== undefined
          ? '被退回了：按 rejected 逐条改连接关系，用 run 重新交回：{"data":{"erc":{"components":[...],"nets":[...],"no_connect":[...]}}}'
          : '先交连接关系：按 instructions 写出器件位号、网络和有意悬空的引脚，用 run 交回：{"data":{"erc":{"components":[{"ref":"U1","lcsc":"C123"}],"nets":[...],"no_connect":[...]}}}。核对通过后再编排原理图。有 previous 时是上一版，只改受影响的部分',
      },
    })
    const needsDrawing = (connections, rejected, note = '') => ({
      needs: {
        stage: 'drawing',
        instructions: `${circuitInstructions(style, 'drawing')}${kept.length > 0 ? CARRY_NOTE : ''}`,
        schema: kept.length > 0 ? { ...DRAWING_SCHEMA, required: DRAWING_SCHEMA.required.filter(name => name !== 'blocks'), properties: { ...DRAWING_SCHEMA.properties, modules: PLACE_SCHEMA } } : DRAWING_SCHEMA,
        ...(kept.length > 0 ? { module_blocks: connections.module_blocks, module_texts: moduleTexts(kept, use), module_drawings: carry(connections).map(({ block, ready, why, size, refs, ...drawing }) => (ready ? { block, ready, size, refs } : { block, ready, why, ...(size ? { size, refs, ...drawing } : {}) })) } : {}),
        connections: { path: CONNECTIONS_JSON, components: connections.components, nets: connections.nets, no_connect: connections.no_connect },
        parts: [...parts.values()].map(part => ({
          ...part,
          ...(symbolOf(part)?.bbox ? { bbox: symbolOf(part).bbox } : {}),
          pins: symbolOf(part)?.pins?.map(({ number, name, side, x, y }) => ({ number, name, side, x, y })) ?? [],
          ...(symbolOf(part)?.error ? { error: symbolOf(part).error } : {}),
        })),
        ...(rejected !== undefined ? { rejected } : {}),
        ...(prior ? { previous: { revision: previous.revision, page: prior.page, components: prior.components.map(({ lcsc, dnp, ...placed }) => placed), blocks: prior.blocks, wires: prior.wires, labels: prior.labels, flags: prior.flags } } : {}),
        hint: rejected !== undefined
          ? '被退回了：按 rejected 逐条改画法（坐标、导线、标签、符号、框），用 run 重新交回全部画法：{"data":{"erc":{"page":"A4","components":[...],"blocks":[...],"wires":[...],"labels":[...],"flags":[...]}}}。问题出在连接关系上就重新交 components、nets、no_connect'
          : `${note}连接关系已固定（${CONNECTIONS_JSON}）。按 instructions 和 parts 里的外形、引脚坐标亲自编排整张图，用 run 交回：{"data":{"erc":{"page":"A4","components":[{"ref":"U1","x":300,"y":400,"attrs":{...}}],"blocks":[...],"wires":[...],"labels":[...],"flags":[...]}}}。有 previous 时是上一版的画法，只改受影响的部分`,
      },
    })
    if (data === undefined) return fixed !== undefined ? needsDrawing(fixed) : needsConnections()
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return (fixed !== undefined ? needsDrawing(fixed, ['erc 的数据要写成一个对象']) : needsConnections(['erc 的数据要写成一个对象']))

    const connecting = data.nets !== undefined || data.no_connect !== undefined
    const drawingGiven = DRAWING_KEYS.some(key => data[key] !== undefined)
    let full = data
    if (connecting && kept.length > 0) {
      if (drawingGiven) return needsConnections(['用了模块时分两步交：先只交 components、nets、no_connect 和 modules，展开核对后再交画法'])
      const wrong = []
      checkValue(data.modules ?? null, PORTS_SCHEMA, 'modules', wrong)
      if (!Array.isArray(data.nets) || !Array.isArray(data.components)) wrong.push('components、nets 要写成数组，模块以外没有就写空数组')
      if (wrong.length > 0) return needsConnections(wrong)
      const budget = await readBudget(projectDir)
      const merged = mergeModules(data, kept, use.modules, data.modules, use.refs, new Map((budget?.rails ?? []).map(rail => [rail.name.trim().toUpperCase(), rail])))
      if (merged.problems.length > 0) return needsConnections(merged.problems)
      const { problems, circuit: connected } = checkCircuit(merged.circuit, parts, symbols, { scope: 'connections', single })
      // 选型时写了不放或换了料、选型表里却还留着：只报数量不对，会让人把它补到图上。
      const dropped = kept.flatMap(({ block, binding }) => { const now = use.modules.find(item => item.block === block).parts; return binding.parts.filter(part => now.find(item => item.ref === part.ref)?.lcsc !== part.lcsc).map(part => ({ block, ref: part.ref, lcsc: part.lcsc })) })
      const hints = dropped.filter(({ lcsc }) => problems.some(problem => problem.startsWith(`${lcsc}（`))).map(({ block, ref, lcsc }) => `“${block}”的 ${ref}（${lcsc}）选型时写了不放或换了料：它要是还留在选型表里，把 selection 登记为 fail，从 parts 里删掉，不要补到图上`)
      if (problems.length > 0) return needsConnections([...problems, ...hints])
      fixed = { revision: contract.revision, basis, at: new Date().toISOString(), components: connected.components.map(({ ref, lcsc, dnp }) => ({ ref, lcsc, ...(dnp ? { dnp } : {}) })), nets: connected.nets, no_connect: connected.no_connect, module_blocks: merged.blocks }
      if (check) return { checked: { stage: 'connections', note: `展开模块后连接关系没有问题：${fixed.components.length} 个器件、${fixed.nets.length} 个网络。预检不固定连接关系` } }
      await writeWish(projectDir, 'schematic-connections.json', fixed)
      return needsDrawing(fixed, undefined, '模块已经展开，连接关系核对通过。')
    } else if (connecting) {
      // 连接关系单独核对：位号、料号和数量、网络、引脚。
      const subset = { components: Array.isArray(data.components) ? data.components.map(c => ({ ref: c?.ref, lcsc: c?.lcsc, ...(c?.dnp !== undefined ? { dnp: c.dnp } : {}) })) : data.components, nets: data.nets, ...(data.no_connect !== undefined ? { no_connect: data.no_connect } : {}) }
      const { problems, circuit: connected } = checkCircuit(subset, parts, symbols, { scope: 'connections', single })
      if (problems.length > 0) return needsConnections(problems)
      fixed = { revision: contract.revision, basis, at: new Date().toISOString(), components: connected.components.map(({ ref, lcsc, dnp }) => ({ ref, lcsc, ...(dnp ? { dnp } : {}) })), nets: connected.nets, no_connect: connected.no_connect }
      if (check && !drawingGiven) return { checked: { stage: 'connections', note: `连接关系没有问题：${fixed.components.length} 个器件、${fixed.nets.length} 个网络。预检不固定连接关系` } }
      if (!check) await writeWish(projectDir, 'schematic-connections.json', fixed)
      if (!drawingGiven) return needsDrawing(fixed, undefined, '连接关系核对通过。')
    } else {
      if (fixed === undefined) return needsConnections(['还没有固定连接关系：先交 components（ref、lcsc）、nets、no_connect，核对通过后再交画法'])
      let drawing = data
      if (data.modules !== undefined) {
        const wrong = []
        if (kept.length === 0) wrong.push('这个工程没有用模块库里的模块，不写 modules')
        else checkValue(data.modules, PLACE_SCHEMA, 'modules', wrong)
        if (wrong.length > 0) return needsDrawing(fixed, wrong)
        const merged = placeModules(data, carry(fixed))
        if (merged.problems.length > 0) return needsDrawing(fixed, merged.problems)
        drawing = merged.data
      }
      // 画法这一步：器件的料号和连接关系用固定的那份。
      const byRef = new Map(fixed.components.map(c => [c.ref, c]))
      const given = Array.isArray(drawing.components) ? drawing.components : []
      const mismatch = []
      const seen = new Set()
      for (const c of given) {
        const known = byRef.get(c?.ref)
        if (known === undefined) { mismatch.push(`${c?.ref} 不在已固定的连接关系里：要加器件先重新交 components、nets、no_connect`); continue }
        if (c.lcsc !== undefined && c.lcsc !== known.lcsc) mismatch.push(`${c.ref} 的 lcsc 写的是 ${c.lcsc}，连接关系里是 ${known.lcsc}：画法这一步不用写 lcsc，要换器件先重新交连接关系`)
        seen.add(c.ref)
      }
      const unplaced = fixed.components.map(c => c.ref).filter(ref => !seen.has(ref))
      if (unplaced.length > 0) mismatch.push(`${unplaced.join('、')} 在连接关系里，components 里没有摆`)
      if (mismatch.length > 0) return needsDrawing(fixed, mismatch)
      full = { ...drawing, components: given.map(c => ({ ...c, lcsc: byRef.get(c.ref).lcsc, ...(byRef.get(c.ref).dnp ? { dnp: true } : {}) })), nets: fixed.nets.map(({ name, kind, pins }) => ({ name, kind, pins })), no_connect: fixed.no_connect }
    }

    const { problems, circuit } = checkCircuit(full, parts, symbols, { single })
    if (problems.length > 0) return needsDrawing(fixed, problems)
    const { plan, problems: drawing, named } = planDrawing(circuit, symbols, parts, style)
    if (drawing.length > 0) return needsDrawing(fixed, drawing)
    if (check) return { checked: { stage: 'drawing', note: `连接和画法的本地核对没有问题：${circuit.components.length} 个器件、${circuit.wires.length} 根导线。编辑器的原理图检查要正式交了才跑` } }

    // 画之前先记下要删的图元和图页现状（标记 pending）。整段画图超时时，脚本里新建的图元 ID 传不回来，
    // 下次重画时，现在图上有、而上次快照里没有的图元，就是画了一半的那些，和要删的一起删掉。
    let remove = previous?.created ?? {}
    if (editor.snapshot !== undefined) {
      let now
      try {
        now = await editor.snapshot(projectDir, { description: contract.wish })
      } catch (error) {
        if (error instanceof EdaError) return { blocked: `读原理图现状时${error.message}` }
        throw error
      }
      if (previous?.pending?.before !== undefined) {
        const before = previous.pending.before
        remove = unionIds(remove, Object.fromEntries(SNAPSHOT_KEYS.map(key => [key, (now[key] ?? []).filter(id => !(before[key] ?? []).includes(id))])))
      }
      await writeWish(projectDir, 'schematic.json', { ...(previous ?? {}), created: unionIds(remove), pending: { at: new Date().toISOString(), revision: contract.revision, before: now } })
    }

    let drawn
    try {
      // 单独画一个模块的不是一块板，不采集。
      const film = single ? undefined : filmMode()
      drawn = await editor.draw(projectDir, { ...(film === 'full' ? stepOrder(plan, circuit.blocks) : plan), remove, ...(film ? { film } : {}) }, { description: contract.wish })
    } catch (error) {
      if (error instanceof EdaError) return { blocked: `画原理图时${error.message}` }
      throw error
    }
    const revision = contract.revision
    // 中途出错时要删的图元未必删完，把它们并进来，下次重画一起删（已删掉的再删一次无害）。
    const undone = drawn.error !== undefined ? remove : {}
    const merge = (key, ids) => [...new Set([...(undone[key] ?? []), ...ids])]
    const created = {
      components: merge('components', Object.values(drawn.created?.components ?? {})),
      wires: merge('wires', drawn.created?.wires ?? []),
      labels: merge('labels', drawn.created?.labels ?? []),
      flags: merge('flags', drawn.created?.flags ?? []),
      texts: merge('texts', drawn.created?.texts ?? []),
      frames: merge('frames', drawn.created?.frames ?? []),
    }
    await writeWish(projectDir, 'schematic.json', {
      revision,
      at: new Date().toISOString(),
      project: { uuid: drawn.project.projectUuid, name: drawn.project.projectName },
      circuit: { ...circuit, nets: circuit.nets.map(net => ({ ...net, named: named.includes(net.name) })) },
      created,
      ...(drawn.timings ? { timings: drawn.timings } : {}),
      ...(drawn.stats ? { stats: drawn.stats } : {}),
    })
    const film = extra => (single ? undefined : recordTake(projectDir, { revision, subject: 'schematic', gate: 'erc', film: drawn.film, ...extra }))
    if (drawn.error !== undefined) {
      await film({ error: drawn.error })
      return { status: 'fail', evidence: SCHEMATIC_JSON, note: `画图中途出错：${drawn.error}。已画的图元记在 ${SCHEMATIC_JSON}，下次重画会先删掉` }
    }
    if (drawn.saved !== true) {
      await film({ error: '保存失败' })
      return { status: 'fail', evidence: SCHEMATIC_JSON, note: '图画好了，但保存失败；关掉窗口后会丢，重跑 run 再画一次' }
    }
    if (!drawn.png) await rm(join(projectDir, 'wish', `schematic-r${revision}.png`), { force: true }).catch(() => {})
    else await writeFile(join(projectDir, 'wish', `schematic-r${revision}.png`), Buffer.from(drawn.png, 'base64'))
    const exported = await saveProjectFile(projectDir, revision, drawn)
    const evidence = `wish/erc-r${revision}.json`
    const wrong = unexpected(drawn.drc, circuit)
    await writeWish(projectDir, `erc-r${revision}.json`, { revision, project: drawn.project.projectName, saved: drawn.saved, ...(exported.project_file ? { project_file: exported.project_file } : {}), problems: wrong.length, violations: drawn.drc })
    const count = (value, from) => ({ value, from })
    await film({
      finals: { final: drawn.png ? `wish/schematic-r${revision}.png` : undefined },
      numbers: {
        器件: count(circuit.components.length, SCHEMATIC_JSON),
        功能块: count(circuit.blocks.length, SCHEMATIC_JSON),
        网络: count(circuit.nets.length, SCHEMATIC_JSON),
        编辑器检查出的问题: count(wrong.length, evidence),
      },
    })
    if (wrong.length > 0) {
      return { status: 'fail', evidence, note: `编辑器原理图检查有 ${wrong.length} 项：${wrong.slice(0, 5).map(describe).join('；')}${exported.warning ?? ''}` }
    }
    return { status: 'pass', evidence, note: `${circuit.components.length} 个器件、${circuit.blocks.length} 个功能块、${circuit.nets.length} 个网络，画法核对和编辑器原理图检查都无问题。${drawn.png ? `原理图截图在 wish/schematic-r${revision}.png` : `这次没有带回原理图截图（${drawn.pngError ?? '没有截到'}），请用户在编辑器里看`}：你能看图就打开它，对照画图规范里程序判断不了的条目（风格文件 ${style.source} 里没标“程序核对”的，以及标了的条目里程序没核对的部分）；看不了图就把路径告诉用户、请用户看，不要说自己看过。要改的，先用 contract gate 把 erc 登记为 fail（evidence 写截图路径，note 写哪里不对），再用 run 重交画法，连接关系不用重交${exported.tail}`, ...(drawn.png ? { image: `wish/schematic-r${revision}.png` } : {}), ...(exported.project_file ? { project_file: exported.project_file } : {}) }
  }, { check: true })
}

/**
 * 逐引脚对照：期望来自交回的连接关系，实际来自编辑器网表。返回差异列表。
 * 块内直接连线的网络在编辑器里是自动命名的，所以按“哪些引脚连在一起”对照；
 * 画了网络标签或电源、地符号的网络（named 不是 false）还要对上网络名。
 */
export function compareNetlist(circuit, actual) {
  const diffs = []
  const byRef = new Map(actual.map(component => [component.ref, component]))
  const actualOf = new Map()
  for (const component of circuit.components) {
    const got = byRef.get(component.ref)
    if (got === undefined) { diffs.push(`原理图里没有 ${component.ref}`); continue }
    if (got.lcsc !== component.lcsc) diffs.push(`${component.ref} 是 ${got.lcsc || '无 C 编号'}，应为 ${component.lcsc}`)
    for (const [number, net] of Object.entries(got.pins)) actualOf.set(`${component.ref}.${number}`, String(net ?? '').toUpperCase())
  }
  const wanted = new Set(circuit.components.map(component => component.ref))
  for (const component of actual) if (!wanted.has(component.ref)) diffs.push(`原理图里多了 ${component.ref}（${component.lcsc}）`)

  const owner = new Map() // 实际网络名 → 期望网络名
  const expected = new Set()
  for (const net of circuit.nets) {
    const groups = new Map()
    for (const pin of net.pins) {
      expected.add(pin)
      if (!actualOf.has(pin)) continue
      const got = actualOf.get(pin)
      if (got === '') { diffs.push(`${pin} 悬空，应接 ${net.name}`); continue }
      groups.set(got, [...(groups.get(got) ?? []), pin])
    }
    if (groups.size > 1) diffs.push(`网络 ${net.name} 断开了：${[...groups].map(([name, pins]) => `${pins.join('、')} 在 ${name}`).join('；')}`)
    for (const name of groups.keys()) {
      if (owner.has(name) && owner.get(name) !== net.name) diffs.push(`网络 ${owner.get(name)} 和 ${net.name} 连在了一起（${name}）`)
      owner.set(name, net.name)
      if (net.named !== false && groups.size === 1 && name !== net.name) diffs.push(`网络 ${net.name} 在图上叫 ${name}`)
    }
  }
  for (const pin of circuit.no_connect) {
    expected.add(pin)
    const got = actualOf.get(pin)
    if (got) diffs.push(`${pin} 应悬空，接在了 ${got}`)
  }
  for (const [pin, got] of actualOf) {
    if (!expected.has(pin) && got !== '') diffs.push(`${pin} 接在 ${got}，连接关系里没有它`)
  }
  return diffs
}

// 自动命名的网络：$ 开头。子图里的网络前面带着子图的编号（$1I5\VCC），看最后一段是不是人起的。
const AUTO_NET = { test: name => name.split(/[\\/]/u).pop().startsWith('$') }
const pinOrder = (a, b) => a.localeCompare(b, 'en', { numeric: true })

/**
 * 两版网表逐引脚对比。before、after：[{ref, lcsc, pins: {引脚号: 网络}}]（编辑器导出的网表）。
 * 自动命名的网络（$ 开头）每次重画名字会变，所以按“哪些引脚连在一起”对：后一版的每个网络配上前一版里
 * 和它共有引脚最多的那个，再列出各自多了、少了哪些引脚。
 * 返回 {components: {added, removed, changed}, nets: [{name, was?, kind, added, removed}], pins: {total, changed, same}}。
 */
export function diffNetlist(before, after) {
  const index = (list) => {
    const lcsc = new Map()
    const netOf = new Map()
    const members = new Map()
    for (const component of list) {
      lcsc.set(component.ref, component.lcsc || '')
      for (const [number, net] of Object.entries(component.pins ?? {})) {
        const pin = `${component.ref}.${number}`
        const name = String(net ?? '')
        netOf.set(pin, name)
        if (name !== '') members.set(name, [...(members.get(name) ?? []), pin])
      }
    }
    return { lcsc, netOf, members }
  }
  const a = index(before)
  const b = index(after)
  const components = {
    added: [...b.lcsc.keys()].filter(ref => !a.lcsc.has(ref)).sort(pinOrder).map(ref => ({ ref, lcsc: b.lcsc.get(ref) })),
    removed: [...a.lcsc.keys()].filter(ref => !b.lcsc.has(ref)).sort(pinOrder).map(ref => ({ ref, lcsc: a.lcsc.get(ref) })),
    changed: [...b.lcsc.keys()].filter(ref => a.lcsc.has(ref) && a.lcsc.get(ref) !== b.lcsc.get(ref)).sort(pinOrder).map(ref => ({ ref, from: a.lcsc.get(ref), to: b.lcsc.get(ref) })),
  }
  // 配对：共有引脚多的先配，一个前一版的网络只配一次。
  const overlaps = []
  for (const [name, pins] of b.members) {
    const counts = new Map()
    for (const pin of pins) {
      const old = a.netOf.get(pin)
      if (old) counts.set(old, (counts.get(old) ?? 0) + 1)
    }
    for (const [old, count] of counts) overlaps.push({ name, old, count })
  }
  overlaps.sort((x, y) => y.count - x.count || pinOrder(x.name, y.name) || pinOrder(x.old, y.old))
  const pairOf = new Map()
  const taken = new Set()
  for (const { name, old } of overlaps) {
    if (pairOf.has(name) || taken.has(old)) continue
    pairOf.set(name, old)
    taken.add(old)
  }
  const label = (name, pins) => (AUTO_NET.test(name) ? `（未命名：${[...pins].sort(pinOrder).slice(0, 4).join('、')}${pins.length > 4 ? ' 等' : ''}）` : name)
  const nets = []
  for (const [name, pins] of b.members) {
    const old = pairOf.get(name)
    if (old === undefined) { nets.push({ name: label(name, pins), kind: 'new', added: [...pins].sort(pinOrder), removed: [] }); continue }
    const was = a.members.get(old)
    const added = pins.filter(pin => !was.includes(pin)).sort(pinOrder)
    const removed = was.filter(pin => !pins.includes(pin)).sort(pinOrder)
    const renamed = name !== old && !(AUTO_NET.test(name) && AUTO_NET.test(old))
    if (added.length > 0 || removed.length > 0 || renamed) nets.push({ name: label(name, pins), ...(renamed ? { was: label(old, was) } : {}), kind: 'changed', added, removed })
  }
  for (const [old, was] of a.members) if (!taken.has(old)) nets.push({ name: label(old, was), kind: 'gone', added: [], removed: [...was].sort(pinOrder) })
  // 逐引脚：这个引脚自己换了网络（接上、断开、挪到别的网络），或者它所在的器件是新增、删除的，算变了。
  // 同一个网络上别的引脚多了少了，不算这个引脚变。
  const all = [...new Set([...a.netOf.keys(), ...b.netOf.keys()])]
  const moved = new Set(nets.flatMap(net => [...net.added, ...net.removed]))
  const changed = all.filter(pin => !a.netOf.has(pin) || !b.netOf.has(pin) || moved.has(pin)).sort(pinOrder)
  return { components, nets, pins: { total: all.length, changed, same: all.length - changed.length } }
}

function renderNetlistDiff(diff, from, to) {
  const { components, nets, pins } = diff
  const none = components.added.length + components.removed.length + components.changed.length + nets.length === 0
  const lines = [
    '# 改版前后网表对比',
    '',
    `第 ${from} 版（wish/netlist-r${from}.json）→ 第 ${to} 版（wish/netlist-r${to}.json），都是编辑器导出的网表。按“哪些引脚连在一起”逐引脚对比，自动命名的网络只是名字变了不算。`,
    '',
    none ? '结论：没有差异。' : `结论：器件新增 ${components.added.length} 个、删除 ${components.removed.length} 个、换料 ${components.changed.length} 个；${nets.length} 个网络有变化；${pins.total} 个引脚里 ${pins.changed.length} 个的连接变了，${pins.same} 个没变。`,
    '',
  ]
  if (components.added.length + components.removed.length + components.changed.length > 0) {
    lines.push('## 器件', '', '| 位号 | 变化 | C 编号 |', '|---|---|---|',
      ...components.added.map(item => `| ${item.ref} | 新增 | ${item.lcsc} |`),
      ...components.removed.map(item => `| ${item.ref} | 删除 | ${item.lcsc} |`),
      ...components.changed.map(item => `| ${item.ref} | 换料 | ${item.from} → ${item.to} |`), '')
  }
  if (nets.length > 0) {
    const kind = { new: '新网络', changed: '有改动', gone: '没有了' }
    lines.push('## 网络', '', '| 网络 | 变化 | 多了的引脚 | 少了的引脚 |', '|---|---|---|---|',
      ...nets.map(net => `| ${net.name}${net.was ? `（原来叫 ${net.was}）` : ''} | ${kind[net.kind]} | ${net.added.join('、')} | ${net.removed.join('、')} |`), '')
  }
  if (pins.changed.length > 0) lines.push('## 连接变了的引脚', '', pins.changed.join('、'), '')
  return lines.join('\n')
}

/** 更早一版留下的网表：wish/netlist-r<N>.json 里 N 最大、又小于当前版本的那一份。 */
async function previousNetlist(projectDir, revision) {
  for (let n = revision - 1; n >= 1; n--) {
    const record = await readJson(projectDir, `wish/netlist-r${n}.json`)
    if (Array.isArray(record?.components)) return { revision: n, components: record.components }
  }
  return undefined
}

/**
 * 改版：和上一版留下的网表逐引脚对比，改了什么、没改什么写进 wish/netlist-diff-r<版本>，评审时给用户看。
 * 返回接在 note 后面的一句话，没有上一版时是空的。
 */
export async function netlistDiffNote(projectDir, revision, actual) {
  const previous = await previousNetlist(projectDir, revision)
  if (previous === undefined) return ''
  const diff = diffNetlist(previous.components, actual)
  await writeWish(projectDir, `netlist-diff-r${revision}.json`, { revision, from: previous.revision, ...diff })
  await writeWish(projectDir, `netlist-diff-r${revision}.md`, renderNetlistDiff(diff, previous.revision, revision))
  const { components, nets, pins } = diff
  return `。和第 ${previous.revision} 版的网表逐引脚对比：器件新增 ${components.added.length} 个、删除 ${components.removed.length} 个、换料 ${components.changed.length} 个，${nets.length} 个网络有变化，${pins.changed.length} 个引脚的连接变了、${pins.same} 个没变，见 wish/netlist-diff-r${revision}.md。对照这次改版的原因看：改到的是不是都该改，不该动的有没有被动到`
}

/**
 * 构造 netlist 闸门的执行器。
 * @param {{editor: {netlist: Function}}} options
 */
export function createNetlistRunner({ editor }) {
  return async function netlist({ projectDir, contract }) {
    const schematic = await readJson(projectDir, SCHEMATIC_JSON)
    if (schematic?.circuit === undefined) return { blocked: `缺 ${SCHEMATIC_JSON}，先过 erc 闸门画出原理图` }
    let actual
    try {
      actual = await editor.netlist(projectDir)
    } catch (error) {
      if (error instanceof EdaError) return { blocked: `要导出网表，但${error.message}` }
      throw error
    }
    const revision = contract.revision
    const diffs = compareNetlist(schematic.circuit, actual)
    await writeWish(projectDir, `netlist-r${revision}.json`, { revision, components: actual })
    const evidence = `wish/netlist-check-r${revision}.md`
    await writeWish(projectDir, `netlist-check-r${revision}.md`, [
      '# 网表对照',
      '',
      `需求契约第 ${revision} 版。编辑器导出的网表（wish/netlist-r${revision}.json）逐引脚对照交回的连接关系（${SCHEMATIC_JSON}，第 ${schematic.revision} 版画出）。`,
      '',
      `器件 ${schematic.circuit.components.length} 个，网络 ${schematic.circuit.nets.length} 个，不连接引脚 ${schematic.circuit.no_connect.length} 个。`,
      '',
      diffs.length === 0 ? '结论：一致。' : `结论：有 ${diffs.length} 处不一致。`,
      '',
      ...diffs.map(diff => `- ${diff}`),
      '',
    ].join('\n'))
    if (diffs.length > 0) return { status: 'fail', evidence, note: `网表有 ${diffs.length} 处与连接关系不一致：${diffs.slice(0, 5).join('；')}` }
    return { status: 'pass', evidence, note: `网表与连接关系逐引脚一致${await netlistDiffNote(projectDir, revision, actual)}` }
  }
}
