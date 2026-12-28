// 制造文件的三个闸门：dfm、bom、export。
// 都从编辑器把文件导出来，由程序读文件核对；不改板上的任何东西。
// - dfm：导出 Gerber，按文件头里的单位读出板框、钻孔、最细线宽，对照板子和工艺下限。
// - bom：导出 BOM，逐个位号对照原理图和选型表。
// - export：前面都过了，把整套制造文件（Gerber、BOM、贴片坐标）放到 wish/out-r<版本>/，再核对一遍并记下校验和。
//   Gerber 用 dfm 查过的那一份（不重新导出，两份证据里的校验和才一致），BOM 和贴片坐标从编辑器导出。
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { EdaError } from '../eda.js'
import { readJson } from '../json-file.js'
import { fixedPlaces } from '../fixed.js'
import { boardOutline } from '../outline.js'
import { regionOf } from '../shape.js'
import { MM_PER_MIL, checkBom, checkGerber, checkPlacement, decodeText, parseTable, readGerberPackage, unzip } from '../manufacture.js'
import { keepoutBoxes, PCB_RULES, resolvePlan } from '../pcb-check.js'
import { boardView } from '../board-view.js'
import { labelMaps } from '../label-map.js'
import { assemblyNote, assemblyOf, placedRefs } from '../assembly.js'
import { moduleNotes, standardOnly } from '../module-use.js'
import { heightLimits } from '../sides.js'
import { userSchematic } from '../user-schematic.js'
import { layerCount } from './pcb.js'

async function writeOut(projectDir, relative, content) {
  const path = join(projectDir, relative)
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, typeof content === 'string' || Buffer.isBuffer(content) ? content : `${JSON.stringify(content, null, 2)}\n`)
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

// 从编辑器取制造文件：{gerber?, bom?, pickAndPlace?}，每个是 Buffer。编辑器连不上时返回 {blocked}。
async function fetchFiles(editor, projectDir, want) {
  let got
  try {
    got = await editor.manufacture(projectDir, want)
  } catch (error) {
    if (error instanceof EdaError) return { blocked: `导出制造文件时${error.message}` }
    throw error
  }
  const files = {}
  for (const name of want) {
    const file = got[name]
    if (file?.base64 === undefined) return { failed: `编辑器没有导出 ${name}${file?.error ? `：${file.error}` : ''}` }
    files[name] = Buffer.from(file.base64, 'base64')
    if (file.size !== undefined && file.size !== files[name].length) return { failed: `${name} 没有取完整：编辑器里是 ${file.size} 字节，拿到 ${files[name].length} 字节` }
  }
  return { files }
}

const SIDE = { 1: 'T', 2: 'B' }

// 画板时的摆放（wish/pcb.json 的计划加封装）：每个器件在哪一面、哪个位置，贴片焊盘在哪。geometry 已经核对过板和计划一致。
async function placedBoard(projectDir, shape) {
  const plan = (await readJson(projectDir, 'wish/pcb.json'))?.plan
  const parts = (await readJson(projectDir, 'wish/pcb-parts.json'))?.parts
  if (plan?.components === undefined || parts === undefined) return {}
  const { board } = resolvePlan({ board: plan.board, components: plan.components }, parts, {})
  if (shape) board.region = regionOf(shape)
  const mm = value => value * MM_PER_MIL
  // 各焊盘中心的中点，贴片坐标文件里的 Mid 就是它。
  const middle = (ref) => {
    const own = board.pads.filter(pad => pad.ref === ref)
    const half = key => mm((Math.min(...own.map(pad => pad[key])) + Math.max(...own.map(pad => pad[key]))) / 2)
    return own.length > 0 ? { mid: [half('x'), half('y')] } : {}
  }
  return {
    // 要板厂贴的，按它们数两面各几个、有没有太小的封装。
    fitted: placedRefs((await readJson(projectDir, 'wish/schematic.json'))?.circuit),
    planned: new Map(board.comps.map(comp => [comp.ref, { side: SIDE[comp.layer], x: mm(comp.x), y: mm(comp.y), rotation: comp.rotation, ...middle(comp.ref) }])),
    pads: board.pads.filter(pad => SIDE[pad.layer] !== undefined).map(pad => ({ id: pad.id, side: SIDE[pad.layer], x: mm(pad.x), y: mm(pad.y) })),
    // 拼板的连接点要避开的：器件外框和天线净空。
    boxes: board.comps.map(comp => comp.box.map(mm)),
    antennas: keepoutBoxes(plan, []).filter(({ reason }) => /天线/u.test(reason)).map(({ box }) => box.map(mm)),
    footprints: Object.values(parts).map(({ ref, footprint }) => ({ ref, footprint })),
    // 有位号不印的板子要另交位号图。
    maps: labelMaps(board),
    hidden: board.labelsHidden?.size ?? 0,
    labels: [...new Set((board.labels ?? []).map(label => SIDE[label.layer]))],
  }
}

/** 贴片下单前要告诉用户的事：选哪一种、要不要拼板、底面器件的角度。 */
function orderNote(board, contract, single) {
  const { planned, width, height } = board
  const sides = [...(planned?.values() ?? [])].map(item => item.side)
  const bottom = sides.filter(side => side === 'B').length
  const fitted = [...(planned ?? new Map())].filter(([ref]) => board.fitted.has(ref)).map(([, item]) => item.side)
  const found = assemblyOf({ width, height, layers: board.layers, top: fitted.filter(side => side === 'T').length, bottom: fitted.filter(side => side === 'B').length, footprints: (board.footprints ?? []).filter(({ ref }) => board.fitted.has(ref)), standardOnly: single }, contract)
  const note = assemblyNote(found, { width, height, region: board.region, parts: board.boxes, antennas: board.antennas })
  const order = `${note ? `。${note}` : ''}${found.problem ? `。${found.problem}` : ''}`
  if (bottom === 0) return order
  return `。顶面 ${sides.length - bottom} 个器件、底面 ${bottom} 个${order}。底面器件的角度，板厂的约定没有查到，下单前在贴片预览里逐个核对有极性的器件和芯片的 1 脚`
}

// 这一版 geometry 查过的板：尺寸换成毫米，带上过孔数和契约里的层数。
async function checkedBoard(projectDir, contract) {
  const revision = contract.revision
  const geometry = await readJson(projectDir, `wish/geometry-r${revision}.json`)
  if (geometry?.board?.width === undefined) return undefined
  const { shape } = boardOutline(contract)
  return { ...(await placedBoard(projectDir, shape)), ...(shape ? { region: regionOf(shape, MM_PER_MIL) } : {}), width: geometry.board.width * MM_PER_MIL, height: geometry.board.height * MM_PER_MIL, vias: geometry.checked?.vias, layers: layerCount(contract), holes: fixedPlaces(contract).holes.map(({ id, x, y, diameter, plated }) => ({ id, ...(plated ? { plated: true } : {}), x: x * MM_PER_MIL, y: y * MM_PER_MIL, diameter: diameter * MM_PER_MIL })) }
}

function inspectGerber(bytes, board, rules) {
  let files
  try {
    files = unzip(bytes)
  } catch (error) {
    return { summary: {}, issues: [{ kind: 'unreadable', message: `Gerber 包打不开：${error.message}` }] }
  }
  const pack = readGerberPackage(files)
  return { ...checkGerber(pack, board, { rules }), pack, names: files.map(file => file.name) }
}

/**
 * dfm 在这一版查过的那份 Gerber：证据里记的文件还在、校验和没变才返回它的内容。
 * 编辑器每次导出的包都不一样（里面带导出时间），export 再导一次就和 dfm 记的校验和对不上，所以复用这一份。
 */
export async function checkedGerber(projectDir, revision) {
  const dfm = await readJson(projectDir, `wish/dfm-r${revision}.json`)
  if (dfm?.revision !== revision || dfm.gerber?.file === undefined || (dfm.issues ?? []).length > 0) return undefined
  const bytes = await readFile(join(projectDir, dfm.gerber.file)).catch(() => undefined)
  return bytes !== undefined && sha256(bytes) === dfm.gerber.sha256 ? bytes : undefined
}

/** 照 Gerber 画两面的实物效果图。画不出来不影响闸门，说明原因。 */
async function saveViews(projectDir, revision, pack) {
  if (pack === undefined) return { note: '' }
  try {
    const files = {}
    for (const [side, name] of [['T', 'top'], ['B', 'bottom']]) {
      files[name] = `wish/board-r${revision}-${name}.svg`
      await writeOut(projectDir, files[name], boardView(pack, side))
    }
    return { files, note: `。照这份 Gerber 画的裸板效果图在 ${files.top}、${files.bottom}（底面已左右镜像），浏览器能打开放大：给用户看，也用来看丝印压没压焊盘` }
  } catch (error) {
    return { note: `。裸板效果图没画成（${error.message}），不影响这个闸门` }
  }
}

/** 用户自己的原理图里，封装丝印太细、用户看过同意了的：丝印的下限放到他同意的那个线宽，结果里照实写出来。 */
async function silkRules(projectDir, rules) {
  const agreed = (await userSchematic(projectDir))?.confirmed?.find(item => item.kind === 'thin_silk')
  if (agreed === undefined) return { rules, note: '' }
  return { rules: { ...rules, silkWidth: Math.min(rules.silkWidth, agreed.thinnest / MM_PER_MIL) }, note: `。${agreed.refs.join('、')} 的封装丝印比 ${Math.round(rules.silkWidth * MM_PER_MIL * 100) / 100} mm 的下限细，用户同意过，印出来可能淡或断线` }
}

/** 选型表按 C 编号汇总：lcsc → {mpn, qty}。 */
export function selectedParts(selection) {
  const parts = new Map()
  for (const row of selection?.parts ?? []) {
    const part = parts.get(row.lcsc) ?? { mpn: row.library?.mpn ?? row.mpn, qty: 0 }
    part.qty += row.qty
    parts.set(row.lcsc, part)
  }
  return parts
}

/**
 * 设计里该有哪些器件：components 是该进 BOM 的，refs 是板上全部的位号，source 是写在说明里的出处。
 * 原理图由用户提供时按它的 C 编号核对，没有选型表；aside 是要用户自己处理的：没有 C 编号的，设成不进 BOM 的，和预留不贴的。
 */
async function designed(projectDir) {
  const user = await userSchematic(projectDir)
  if (user !== undefined) {
    if (!user.ready) return { blocked: user.reason }
    const all = user.circuit.components
    const aside = all.flatMap(item => (item.no_bom ? [{ ...item, why: '原理图里设成不进 BOM，不贴' }] : item.lcsc === '' ? [{ ...item, why: '没有立创 C 编号，自备或不贴' }] : []))
    return { user: true, components: all.filter(item => !item.no_bom).map(({ ref, lcsc, mpn }) => ({ ref, lcsc, mpn })), refs: all.map(item => item.ref), aside, offBoard: user.confirmed.filter(item => item.kind === 'not_on_board').flatMap(item => item.refs), source: '用户的原理图', from: 'wish/schematic.json' }
  }
  const schematic = await readJson(projectDir, 'wish/schematic.json')
  const selection = await readJson(projectDir, 'wish/selection.json')
  if (schematic?.circuit === undefined) return { blocked: '缺 wish/schematic.json，先过 erc 闸门' }
  if (selection?.parts === undefined) return { blocked: '缺 wish/selection.json，先过 selection 闸门' }
  // 预留不贴的画在图上、在板上有焊盘，但不进 BOM；选型表的数量是连它们一起算的，要减掉。
  const all = schematic.circuit.components
  const spare = all.filter(component => component.dnp)
  const parts = selectedParts(selection)
  for (const { lcsc } of spare) {
    const part = parts.get(lcsc)
    if (part === undefined) continue
    part.qty -= 1
    if (part.qty <= 0) parts.delete(lcsc)
  }
  const row = lcsc => selection.parts.find(part => part.lcsc === lcsc)
  const aside = spare.map(({ ref, lcsc }) => ({ ref, dnp: true, value: row(lcsc)?.value, mpn: row(lcsc)?.library?.mpn ?? row(lcsc)?.mpn, footprint: row(lcsc)?.library?.footprint, why: '预留，不贴' }))
  return { components: all.filter(component => !component.dnp).map(({ ref, lcsc }) => ({ ref, lcsc })), refs: all.map(component => component.ref), parts, aside, offBoard: [], source: '原理图、选型表', from: 'wish/selection.json' }
}

/** 要用户自己处理的器件，说明里的一句话。坐标文件里仍有它们（V4.1.140 实测）。 */
function asideNote({ aside, offBoard }) {
  const off = offBoard.length > 0 ? `。原理图里设成不转到 PCB 的 ${offBoard.join('、')} 不在板上，BOM 和贴片坐标里都没有，要用的话用户自己备` : ''
  if (aside.length === 0) return off
  const list = (match, text) => { const refs = aside.filter(match).map(item => item.ref); return refs.length > 0 ? [`${refs.slice(0, 20).join('、')}${refs.length > 20 ? ` 等 ${refs.length} 个` : ''}${text}`] : [] }
  return `。另外告诉用户：${[...list(item => item.dnp, ' 是预留的，不进 BOM、不贴'), ...list(item => !item.dnp && !item.no_bom, ' 没有立创 C 编号，自备或不贴'), ...list(item => item.no_bom, ' 在原理图里设成不进 BOM，不贴')].join('；')}。贴片坐标里仍有它们的位置，下单时核对${off}`
}

/** 同一份清单存成表格，和制造文件放在一起。开头的 BOM 标记让 Excel 按 UTF-8 打开。 */
const asideTable = aside => `\uFEFF${[['位号', '数值', '型号', '封装', '说明'], ...aside.map(item => [item.ref, item.value, item.mpn, item.footprint, item.why])].map(row => row.map(cell => `"${String(cell ?? '').replaceAll('"', '""')}"`).join(',')).join('\r\n')}\r\n`

const listed = (messages, limit = 6) => `${messages.slice(0, limit).join('；')}${messages.length > limit ? `；另有 ${messages.length - limit} 项见证据文件` : ''}`

/**
 * 构造 dfm 闸门的执行器。
 * @param {{editor: {manufacture: Function}, rules?: object}} options
 */
export function createDfmRunner({ editor, rules = PCB_RULES }) {
  return async function dfm({ projectDir, contract }) {
    const revision = contract.revision
    const board = await checkedBoard(projectDir, contract)
    if (board === undefined) return { blocked: `缺 wish/geometry-r${revision}.json，先过 geometry 闸门` }
    const fetched = await fetchFiles(editor, projectDir, ['gerber'])
    if (fetched.blocked) return { blocked: fetched.blocked }
    const evidence = `wish/dfm-r${revision}.json`
    if (fetched.failed) return { status: 'fail', evidence: `wish/geometry-r${revision}.json`, note: fetched.failed }
    const gerber = `wish/out-r${revision}/gerber.zip`
    await writeOut(projectDir, gerber, fetched.files.gerber)
    const silk = await silkRules(projectDir, rules)
    const { summary, issues, pack } = inspectGerber(fetched.files.gerber, board, silk.rules)
    const views = await saveViews(projectDir, revision, pack)
    await writeOut(projectDir, evidence, {
      revision,
      ...(views.files ? { views: views.files } : {}),
      gerber: { file: gerber, bytes: fetched.files.gerber.length, sha256: sha256(fetched.files.gerber) },
      limits: { unit: 'mm', drill: rules.viaHole * MM_PER_MIL, copperWidth: rules.minWidth * MM_PER_MIL, silkWidth: silk.rules.silkWidth * MM_PER_MIL },
      ...summary,
      issues,
    })
    if (issues.length > 0) {
      return { status: 'fail', evidence, note: `制造文件有 ${issues.length} 项问题：${listed(issues.map(issue => issue.message))}。板子在这一版已经过了 drc 和 geometry，要改先用 contract revise 开新版本（affects 从 drc 起）` }
    }
    const thin = summary.thinnest ?? {}
    return {
      status: 'pass',
      evidence,
      note: `读了导出的 Gerber（${Object.keys(summary.layers).length} 个图层文件${board.layers === 4 ? '，含两个内层' : ''}、${summary.drills.length} 个钻孔文件）：板框是闭合的${board.region ? `，形状和契约一致${board.region.cutouts.length > 0 ? `，${board.region.cutouts.length} 个开槽都在` : ''}，外接矩形 ` : '矩形，'}${summary.board.width} × ${summary.board.height} mm，和板子一致；${summary.holes} 个孔都在板内${board.holes.length > 0 ? `，其中 ${board.holes.length} 个安装孔的位置、孔径、镀不镀铜都与契约一致` : ''}、孔径不小于 ${Math.round(rules.viaHole * MM_PER_MIL * 1000) / 1000} mm；铜层最细线 ${Math.min(...[thin.GTL, thin.GBL, thin.G1, thin.G2].filter(value => value !== undefined))} mm，丝印最细线 ${thin.GTO ?? thin.GBO ?? '（没有丝印线）'} mm${silk.note}。丝印压不压焊盘、阻焊桥、拼版和板厂的下单选项程序没有查${views.note}`,
    }
  }
}

/**
 * 构造 bom 闸门的执行器。
 * @param {{editor: {manufacture: Function}}} options
 */
export function createBomRunner({ editor }) {
  return async function bom({ projectDir, contract }) {
    const revision = contract.revision
    const design = await designed(projectDir)
    if (design.blocked) return { blocked: design.blocked }
    const fetched = await fetchFiles(editor, projectDir, ['bom'])
    if (fetched.blocked) return { blocked: fetched.blocked }
    const evidence = `wish/bom-r${revision}.json`
    if (fetched.failed) return { status: 'fail', evidence: design.from, note: fetched.failed }
    const file = `wish/bom-r${revision}.csv`
    await writeOut(projectDir, file, fetched.files.bom)
    const { lines, problems } = checkBom(parseTable(decodeText(fetched.files.bom)), design.components, design.parts)
    await writeOut(projectDir, evidence, { revision, file, sha256: sha256(fetched.files.bom), components: design.components.length, lines, ...(design.aside.length > 0 ? { aside: design.aside } : {}), problems })
    if (problems.length > 0) return { status: 'fail', evidence, note: `BOM 和设计对不上，有 ${problems.length} 项：${listed(problems)}` }
    return { status: 'pass', evidence, note: `BOM 有 ${lines.length} 行、${design.components.length} 个器件，${design.user ? '每个位号的 C 编号、型号都和用户的原理图一致，料选得合不合适没有检查' : '每个位号的 C 编号和原理图一致，型号和数量与选型表一致'}。库存和价格程序查不到，下单前在板厂页面核对${asideNote(design)}` }
  }
}

/**
 * 构造 export 闸门的执行器：导出整套制造文件并核对。
 * @param {{editor: {manufacture: Function}, rules?: object}} options
 */
export function createExportRunner({ editor, rules = PCB_RULES }) {
  return async function exportFiles({ projectDir, contract }) {
    const revision = contract.revision
    const board = await checkedBoard(projectDir, contract)
    if (board === undefined) return { blocked: `缺 wish/geometry-r${revision}.json，先过 geometry 闸门` }
    const design = await designed(projectDir)
    if (design.blocked) return { blocked: design.blocked }
    // Gerber 用 dfm 查过的那一份，不再导一次；那份不在或被改过才重新导出，下面照样整包核对。
    const reused = await checkedGerber(projectDir, revision)
    const fetched = await fetchFiles(editor, projectDir, reused ? ['bom', 'pickAndPlace'] : ['gerber', 'bom', 'pickAndPlace'])
    if (fetched.blocked) return { blocked: fetched.blocked }
    const evidence = `wish/export-r${revision}.json`
    if (fetched.failed) return { status: 'fail', evidence: `wish/geometry-r${revision}.json`, note: fetched.failed }
    if (reused) fetched.files.gerber = reused
    const dir = `wish/out-r${revision}`
    const names = { gerber: 'gerber.zip', bom: 'bom.csv', pickAndPlace: 'pick-and-place.csv' }
    const files = {}
    for (const [key, name] of Object.entries(names)) {
      await writeOut(projectDir, `${dir}/${name}`, fetched.files[key])
      files[key] = { file: `${dir}/${name}`, bytes: fetched.files[key].length, sha256: sha256(fetched.files[key]) }
    }
    if (design.aside.length > 0) {
      const table = Buffer.from(asideTable(design.aside), 'utf8')
      files.aside = { file: `${dir}/self-supplied.csv`, bytes: table.length, sha256: sha256(table) }
      await writeOut(projectDir, files.aside.file, table)
    }
    for (const name of ['top', 'bottom']) await rm(join(projectDir, dir, `label-map-${name}.svg`), { force: true })
    for (const { name, svg } of board.maps ?? []) {
      const file = `${dir}/label-map-${name}.svg`
      files[`label_map_${name}`] = { file, bytes: Buffer.byteLength(svg), sha256: sha256(Buffer.from(svg, 'utf8')) }
      await writeOut(projectDir, file, svg)
    }
    const gerber = inspectGerber(fetched.files.gerber, board, (await silkRules(projectDir, rules)).rules)
    const bom = checkBom(parseTable(decodeText(fetched.files.bom)), design.components, design.parts)
    const placement = checkPlacement(parseTable(decodeText(fetched.files.pickAndPlace)), design.refs, gerber.pack?.layers.GKO?.box, board.planned)
    const limits = heightLimits(contract)
    // 模块里要留到下单、写固件、测样板时才用得上的话，交付时讲给用户。
    const reminders = await moduleNotes(projectDir, contract, 'deliver')
    const problems = [...gerber.issues.map(issue => issue.message), ...bom.problems, ...placement.problems]
    await writeOut(projectDir, evidence, {
      revision,
      files,
      gerber: { from: reused ? `wish/dfm-r${revision}.json 查过的那一份` : '这一步重新导出的', contents: gerber.names ?? [], ...gerber.summary },
      bom: { lines: bom.lines.length },
      placement: { unit: 'mm', components: placement.placed },
      ...(reminders.length > 0 ? { module_notes: reminders } : {}),
      problems,
    })
    if (problems.length > 0) return { status: 'fail', evidence, note: `导出的制造文件有 ${problems.length} 项问题：${listed(problems)}` }
    return {
      status: 'pass',
      evidence,
      note: `制造文件导出到 ${dir}/：${[...Object.values(names), ...(files.aside ? ['self-supplied.csv'] : []), ...(board.maps ?? []).map(({ name }) => `label-map-${name}.svg`)].join('、')}。${board.hidden > 0 ? `板上有 ${board.hidden} 个器件没有印位号，label-map 是标全位号的位号图，连同制造文件一起交给用户。` : ''}${reused ? 'Gerber 就是 dfm 查过的那一份，校验和相同。' : ''}Gerber（${gerber.summary.board.width} × ${gerber.summary.board.height} mm，${gerber.summary.holes} 个孔）、BOM（${bom.lines.length} 行）、贴片坐标（${placement.placed.length} 个器件，都在板框内）互相对得上，也和${design.source}${board.planned ? '、画板时每个器件的面、位置和角度' : ''}一致；校验和记在证据文件里${orderNote(board, contract, await standardOnly(projectDir, contract))}${limits.length > 0 ? `。契约限制了元件高度（${limits.join('；')}），程序没有元件高度的数据，没有核对，请用户对照手册` : ''}${asideNote(design)}${design.aside.length > 0 ? `，清单在 ${dir}/self-supplied.csv` : ''}${reminders.length > 0 ? `。所用模块要提醒用户的：${reminders.map(({ block, notes }) => `${block}：${notes.join('；')}`).join('。')}` : ''}。下单是用户的事：把这些文件交给用户，不要替用户下单`,
    }
  }
}
