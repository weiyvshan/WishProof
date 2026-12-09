// 原理图阶段的两个闸门。
// erc：Agent 交回电路的连接关系（器件位号、网络、不连接的引脚）和画法（功能块、摆放、朝向），
//      程序先在本地核对，再按功能块排版、块内直接连线、跨块放网络标签、电源和地放符号，保存后跑编辑器的原理图检查。
// netlist：从编辑器导出网表，逐引脚对照交回的连接关系。
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { EdaError } from '../eda.js'
import { planSchematic, traceNets } from '../schematic-plan.js'

export const CIRCUIT_INSTRUCTIONS = `以资深硬件工程师的身份，按选型表和数据手册的典型应用写出电路的连接关系和画法，交回 components、blocks、nets、no_connect。画线和检查由程序完成。
连接关系：
- components：每个实际器件一个位号（ref，如 U1、R3、C2），lcsc 取选型表里的 C 编号。同一个 C 编号的器件个数，要等于选型表里这个编号的数量之和。
- nets：每个网络写网络名和它连接的全部引脚。引脚写成“位号.引脚号”，如 U1.8。引脚号以 parts 里各器件的引脚表为准，不要按引脚名去猜。
- 网络名只用大写字母、数字和 _ + - . /。电源和地用常见名称，如 GND、VBAT、VBUS、3V3；其他网络也要起有意义的名字，如 TRIG、LED_K。
- kind：power 画电源符号，ground 画地符号，analog_ground 画模拟地符号，signal 在同一功能块里直接连线、跨块放网络标签。省略时按网络名推断：GND、DGND、PGND、VSS 开头的是 ground，AGND 开头的是 analog_ground，VCC、VDD、VBUS、VBAT、VIN、VSYS 开头的和 3V3、5V、+12V 这类是 power，其余是 signal。推断不对时显式写 kind。
- 每个网络至少连两个引脚。每个引脚要么属于一个网络，要么列进 no_connect（有意悬空，例如不用的 555 CONT 脚）；一个引脚只能属于一个网络。
- 外围器件和接法按手册的典型应用来，取值以选型表为准。
画法（照工程师手绘的习惯）：
- blocks：按信号从左到右的顺序列出功能块，如 接口 → 保护、滤波 → 检测、控制 → 电源转换 → 输出、指示。每个器件只属于一个块；接口放第一块，输出和指示灯放最后一块。
- 每块画成一个框，框连框铺满整页。name 是框右下角的标题，写这块的功能，如“USB 电源路径切换”“掉电保持电源 MP5493”。
- notes（可选，至多 3 行）写在框内左上，讲工作条件和关键行为，如“掉电保持时 +5V 为 8~11V”“PWR_EN 低：+5P 经 U1 到 VUSB”。
- formulas（可选，至多 3 行）写在框内左下，列出决定关键参数的计算，代入选型表里的实际取值并算出结果，如“VCC = 0.8V × (1 + R16/R14) = 3.31V”“限流 = 600 / R4 = 1.8A”。公式要和手册一致。
- 预留、不贴的器件在 components 里写 dnp: true，画成灰色；它仍按正常器件写连接关系。
- rows：块内的摆放，行从上到下，行内从左到右，如 [["R6","R7"],["D2","R10","Q1"]]。串在通路上的器件放同一行、按信号顺序排；竖放的上拉、下拉、定时电阻和去耦电容与它服务的芯片放在同一行，排在所接引脚那一侧（接芯片左边的引脚就排在芯片前面），程序会把它对齐到那根引脚的引出线上。
- 同一块里的信号网络由程序直接连线，跨块的放网络标签；所以关系紧的器件放在同一块里，块与块之间只留少数几根信号。
- components 的 rotation（0、90、180、270，顺时针，与编辑器里显示的角度一致）和 mirror（水平镜像，先旋转后镜像）决定朝向。parts 里给出各引脚在 rotation 0 时朝哪边（side）。让芯片的输入引脚朝左、输出朝右；串在通路上的电阻、电感横放（两个引脚一左一右）；上拉、下拉电阻和去耦电容竖放（引脚一上一下），电源端朝上、地端朝下。`

const REF = /^[A-Z]{1,6}\d{1,3}$/u
const PIN_REF = /^([A-Z]{1,6}\d{1,3})\.([A-Za-z0-9_+-]+)$/u
const NET_NAME = /^[A-Z0-9_+\-./]{1,30}$/u
export const NET_KINDS = ['signal', 'power', 'ground', 'analog_ground']
const ROTATIONS = [0, 90, 180, 270]

/** 没写 kind 时按网络名推断画法。 */
export function inferNetKind(name) {
  if (/^AGND/u.test(name)) return 'analog_ground'
  if (/^(GND|DGND|PGND|SGND|VSS)/u.test(name)) return 'ground'
  if (/^(VCC|VDD|VBUS|VBAT|VIN|VSYS)/u.test(name) || /^\+?\d+(\.\d+)?V\d*$/u.test(name) || /^\d+V\d+$/u.test(name)) return 'power'
  return 'signal'
}

export const CIRCUIT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['components', 'blocks', 'nets'],
  properties: {
    components: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['ref', 'lcsc'],
        properties: {
          ref: { type: 'string', pattern: REF.source },
          lcsc: { type: 'string', pattern: '^C\\d+$' },
          rotation: { type: 'integer', enum: ROTATIONS, description: '顺时针旋转角度（与编辑器显示一致），缺省 0' },
          mirror: { type: 'boolean', description: '水平镜像（先旋转后镜像），缺省 false' },
          dnp: { type: 'boolean', description: '预留、不贴，画成灰色；缺省 false' },
        },
      },
    },
    blocks: {
      type: 'array',
      minItems: 1,
      description: '功能块，按信号从左到右的顺序',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'rows'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 30, description: '框右下角的标题' },
          notes: { type: 'array', maxItems: 3, items: { type: 'string', minLength: 1, maxLength: 60 }, description: '框内左上的说明：工作条件、关键行为' },
          formulas: { type: 'array', maxItems: 3, items: { type: 'string', minLength: 1, maxLength: 60 }, description: '框内左下的计算公式，代入实际取值' },
          rows: { type: 'array', minItems: 1, items: { type: 'array', minItems: 1, items: { type: 'string', pattern: REF.source } }, description: '块内摆放：行从上到下，行内从左到右' },
        },
      },
    },
    nets: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'pins'],
        properties: {
          name: { type: 'string', pattern: NET_NAME.source },
          kind: { type: 'string', enum: NET_KINDS, description: '画法；省略时按网络名推断' },
          pins: { type: 'array', minItems: 2, items: { type: 'string', pattern: PIN_REF.source } },
        },
      },
    },
    no_connect: { type: 'array', items: { type: 'string', pattern: PIN_REF.source } },
  },
}

const SCHEMATIC_JSON = 'wish/schematic.json'

async function readJson(projectDir, file) {
  const raw = await readFile(join(projectDir, file), 'utf8').catch(() => undefined)
  return raw === undefined ? undefined : JSON.parse(raw)
}

async function writeWish(projectDir, name, content) {
  await mkdir(join(projectDir, 'wish'), { recursive: true })
  await writeFile(join(projectDir, 'wish', name), typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`, 'utf8')
}

/** 选型表按 C 编号汇总：型号、数量之和、用途、功能块。 */
function selectedParts(selection) {
  const parts = new Map()
  for (const row of selection.parts) {
    const part = parts.get(row.lcsc) ?? { lcsc: row.lcsc, mpn: row.library?.mpn ?? row.mpn, qty: 0, roles: [], block: row.block }
    part.qty += row.qty
    part.roles.push(`${row.block}/${row.role}${row.value ? ` ${row.value}` : ''}`)
    parts.set(row.lcsc, part)
  }
  return parts
}

/**
 * 本地核对电路连接关系。返回 {problems, circuit}；circuit 里网络名已转大写。
 * symbols：{C编号: {pins: [{number, name}], error?}}。
 */
export function checkCircuit(data, parts, symbols) {
  const problems = []
  if (data === null || typeof data !== 'object' || !Array.isArray(data.components) || !Array.isArray(data.nets)) {
    return { problems: ['需要 {"components":[...],"blocks":[...],"nets":[...],"no_connect":[...]}'] }
  }
  for (const key of Object.keys(data)) if (!['components', 'blocks', 'nets', 'no_connect'].includes(key)) problems.push(`不认识的字段 ${key}`)

  const components = new Map()
  const counts = new Map()
  for (const [index, component] of data.components.entries()) {
    const at = `components[${index}]`
    if (!REF.test(component?.ref ?? '')) { problems.push(`${at}.ref 要写成大写字母加数字，如 U1、R12`); continue }
    if (components.has(component.ref)) { problems.push(`位号 ${component.ref} 重复`); continue }
    for (const key of Object.keys(component)) if (!['ref', 'lcsc', 'rotation', 'mirror', 'dnp'].includes(key)) problems.push(`${component.ref} 有不认识的字段 ${key}`)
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
      rotation: ROTATIONS.includes(component.rotation) ? component.rotation : 0,
      mirror: component.mirror === true,
      dnp: component.dnp === true,
      pins: new Set(symbol.pins.map(pin => pin.number)),
    })
    counts.set(component.lcsc, (counts.get(component.lcsc) ?? 0) + 1)
  }
  for (const part of parts.values()) {
    const count = counts.get(part.lcsc) ?? 0
    if (count !== part.qty) problems.push(`${part.lcsc}（${part.mpn}）选型表里共 ${part.qty} 个，电路里有 ${count} 个`)
  }

  const blocks = checkBlocks(data.blocks, components, problems)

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
    if (!Array.isArray(net.pins) || net.pins.length < 2) { problems.push(`网络 ${name} 至少要连两个引脚`); continue }
    const pins = net.pins.filter(pin => take(pin, `网络 ${name}`))
    nets.push({ name, kind: net.kind ?? inferNetKind(name), pins })
  }
  const noConnect = (data.no_connect ?? []).filter(pin => take(pin, 'no_connect'))

  for (const component of components.values()) {
    const missing = [...component.pins].filter(pin => !used.has(`${component.ref}.${pin}`))
    if (missing.length > 0) problems.push(`${component.ref} 的引脚 ${missing.join('、')} 没有接，也没列进 no_connect`)
  }
  return {
    problems,
    circuit: {
      components: [...components.values()].map(({ ref, lcsc, rotation, mirror, dnp }) => ({ ref, lcsc, rotation, mirror, ...(dnp ? { dnp: true } : {}) })),
      blocks,
      nets,
      no_connect: noConnect,
    },
  }
}

/** 核对功能块：每块有名字、说明和摆放，每个器件恰好出现一次。 */
function checkBlocks(blocks, components, problems) {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    problems.push('blocks 要按信号从左到右列出功能块：[{"name":"...","notes":["..."],"formulas":["..."],"rows":[["U1","R1"]]}]')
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
      if (!Array.isArray(value) || value.length > 3 || value.some(line => typeof line !== 'string' || line.trim() === '' || line.trim().length > 60)) {
        problems.push(`${at}（${name}）的 ${key} 要写成至多 3 行的字符串数组，每行不超过 60 字`)
        return []
      }
      return value.map(line => line.trim())
    }
    const notes = lines('notes')
    const formulas = lines('formulas')
    for (const key of Object.keys(block ?? {})) if (!['name', 'notes', 'formulas', 'rows'].includes(key)) problems.push(`${at} 有不认识的字段 ${key}${key === 'note' ? '（说明改写在 notes 里）' : ''}`)
    if (!Array.isArray(block?.rows) || block.rows.length === 0 || block.rows.some(row => !Array.isArray(row) || row.length === 0)) {
      problems.push(`${at}（${name}）的 rows 要写成非空的行，如 [["U1","R1"],["C1"]]`)
      continue
    }
    const rows = []
    for (const row of block.rows) {
      const kept = []
      for (const ref of row) {
        if (!components.has(ref)) { problems.push(`${at}（${name}）里的 ${ref} 不在 components 里`); continue }
        if (seen.has(ref)) { problems.push(`${ref} 同时出现在 ${seen.get(ref)} 和 ${name}`); continue }
        seen.set(ref, name)
        kept.push(ref)
      }
      if (kept.length > 0) rows.push(kept)
    }
    if (rows.length > 0) out.push({ name, notes, formulas, rows })
  }
  const missing = [...components.keys()].filter(ref => !seen.has(ref))
  if (missing.length > 0) problems.push(`${missing.join('、')} 没放进任何功能块`)
  return out
}

/** 生成画图计划，并按计划自检连通关系。 */
export function planDrawing(circuit, symbols) {
  const result = planSchematic(circuit, symbols)
  if (result.plan === undefined) return { ...result, selfCheck: [] }
  const { pins, issues } = traceNets(result.plan)
  const named = { ...circuit, nets: circuit.nets.map(net => ({ ...net, named: result.named.includes(net.name) })) }
  const diffs = compareNetlist(named, groupByRef(pins, circuit))
  return { ...result, selfCheck: [...issues, ...diffs] }
}

function groupByRef(pins, circuit) {
  const byRef = new Map(circuit.components.map(c => [c.ref, { ref: c.ref, lcsc: c.lcsc, pins: {} }]))
  for (const [pin, net] of Object.entries(pins)) {
    const [ref, number] = pin.split('.')
    byRef.get(ref).pins[number] = net
  }
  return [...byRef.values()]
}

const describe = violation => `${violation.rule}（${violation.type}）：${(violation.primitives ?? []).map(p => (p.designator ? `${p.designator}.${p.name}` : p.name)).join('、')}`

/**
 * 构造 erc 闸门的执行器。
 * @param {{editor: {symbols: Function, draw: Function}}} options
 */
export function createErcRunner({ editor }) {
  return async function erc({ projectDir, contract, data }) {
    const selection = await readJson(projectDir, 'wish/selection.json')
    if (selection === undefined) return { blocked: '缺 wish/selection.json，先过选型闸门' }
    const parts = selectedParts(selection)

    let symbols
    try {
      symbols = await editor.symbols([...parts.keys()])
    } catch (error) {
      if (error instanceof EdaError) return { blocked: `要读器件符号的引脚，但${error.message}` }
      throw error
    }
    const previous = await readJson(projectDir, SCHEMATIC_JSON)
    const needs = rejected => ({
      needs: {
        instructions: CIRCUIT_INSTRUCTIONS,
        schema: CIRCUIT_SCHEMA,
        parts: [...parts.values()].map(part => ({
          ...part,
          pins: symbols[part.lcsc]?.pins?.map(({ number, name, side }) => ({ number, name, side })) ?? [],
          ...(symbols[part.lcsc]?.error ? { error: symbols[part.lcsc].error } : {}),
        })),
        ...(rejected !== undefined ? { rejected } : {}),
        ...(previous?.circuit ? { previous: { revision: previous.revision, ...previous.circuit } } : {}),
        hint: rejected !== undefined
          ? '连接关系被退回，按 rejected 逐条改正后，用 run 重新交回全部内容：{"data":{"erc":{...}}}'
          : '按 instructions 和 parts 里的引脚表写出连接关系和画法，用 run 交回：{"data":{"erc":{"components":[...],"blocks":[...],"nets":[...],"no_connect":[...]}}}。有 previous 时是上一版，只改受影响的部分',
      },
    })
    if (data === undefined) return needs()

    const { problems, circuit } = checkCircuit(data, parts, symbols)
    if (problems.length > 0) return needs(problems)
    const { plan, overflow, warnings, named, selfCheck } = planDrawing(circuit, symbols)
    if (overflow.length > 0) return needs([`一页 A3 也放不下这些功能块（${overflow.join('、')}），还不支持多页原理图：减少块内的行数、缩短说明和公式，让各块更紧凑`])
    if (selfCheck.length > 0) return { blocked: `画图计划自检不过（程序的问题，不是连接关系的问题）：${selfCheck.slice(0, 5).join('；')}` }

    let drawn
    try {
      drawn = await editor.draw(projectDir, { ...plan, remove: previous?.created ?? {} }, { description: contract.wish })
    } catch (error) {
      if (error instanceof EdaError) return { blocked: `画原理图时${error.message}` }
      throw error
    }
    const revision = contract.revision
    // 中途出错时上一版的图元未必删完，把上一版记录的 ID 并进来，下次重画一起删（已删掉的再删一次无害）。
    const kept = drawn.error !== undefined ? previous?.created ?? {} : {}
    const merge = (key, ids) => [...new Set([...(kept[key] ?? []), ...ids])]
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
      placements: plan.components.map(({ ref, x, y, rotation, mirror, dnp }) => ({ ref, x, y, rotation, mirror, ...(dnp ? { dnp } : {}) })),
      warnings,
      created,
    })
    if (drawn.error !== undefined) {
      return { status: 'fail', evidence: SCHEMATIC_JSON, note: `画图中途出错：${drawn.error}。已画的图元记在 ${SCHEMATIC_JSON}，下次重画会先删掉` }
    }
    if (drawn.saved !== true) {
      return { status: 'fail', evidence: SCHEMATIC_JSON, note: '图画好了，但保存失败；关掉窗口后会丢，重跑 run 再画一次' }
    }
    if (drawn.png) await writeFile(join(projectDir, 'wish', `schematic-r${revision}.png`), Buffer.from(drawn.png, 'base64'))
    const evidence = `wish/erc-r${revision}.json`
    await writeWish(projectDir, `erc-r${revision}.json`, { revision, project: drawn.project.projectName, saved: drawn.saved, violations: drawn.drc })
    if (drawn.drc.length > 0) {
      return { status: 'fail', evidence, note: `编辑器原理图检查有 ${drawn.drc.length} 项：${drawn.drc.slice(0, 5).map(describe).join('；')}` }
    }
    const crowded = warnings.length > 0 ? `；版面提醒：${warnings.slice(0, 5).join('；')}` : ''
    return { status: 'pass', evidence, note: `${circuit.components.length} 个器件、${circuit.blocks.length} 个功能块、${circuit.nets.length} 个网络，编辑器原理图检查无违规；原理图截图 wish/schematic-r${revision}.png${crowded}` }
  }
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
    return { status: 'pass', evidence, note: '网表与连接关系逐引脚一致' }
  }
}
