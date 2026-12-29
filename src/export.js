// 制造文件：默认由用户在编辑器界面里导出，用户要程序做时才用 wishproof export。
// - handover：板子做完时交给用户的东西，手工导出时要对着看：没有 C 编号的器件、贴片怎么下单、没核对什么。
// - exportBoard：先把板子查一遍（见 recheck.js），再从编辑器导出 Gerber、BOM、贴片坐标，放到 wish/out-r<版本>/ 并核对。
//   文件核对出问题照样给，列出来由用户判断；板子本身有错误的先停下来问。
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { EdaError } from './eda.js'
import { readJson } from './json-file.js'
import { fixedPlaces } from './fixed.js'
import { boardOutline } from './outline.js'
import { regionOf } from './shape.js'
import { MM_PER_MIL, checkBom, checkGerber, checkPlacement, decodeText, parseTable, readGerberPackage, unzip } from './manufacture.js'
import { keepoutBoxes, PCB_RULES, resolvePlan } from './pcb-check.js'
import { boardView } from './board-view.js'
import { labelMaps } from './label-map.js'
import { assemblyNote, assemblyOf, placedRefs } from './assembly.js'
import { moduleNotes, standardOnly } from './module-use.js'
import { heightLimits } from './sides.js'
import { userSchematic } from './user-schematic.js'
import { layerCount } from './gates/pcb.js'
import { skillGuide } from './skill-guide.js'
import { editorLayout } from './eda-layout.js'
import { editorPcb } from './eda-pcb.js'
import { filmed } from './film.js'
import { LedgerError } from './ledger.js'
import { examine } from './recheck.js'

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

// 板上的摆放（计划加封装）：每个器件在哪一面、哪个位置，贴片焊盘在哪。plan 不给时用画板时存下的。
async function placedBoard(projectDir, shape, plan) {
  plan ??= (await readJson(projectDir, 'wish/pcb.json'))?.plan
  const parts = (await readJson(projectDir, 'wish/pcb-parts.json'))?.parts
  if (plan?.components === undefined || parts === undefined) return {}
  const { board, problems } = resolvePlan({ board: plan.board, components: plan.components }, parts, {})
  // 手工摆成了程序不认的样子（如转了 45°）：没有可以对照的位置，只查文件自己对不对得上
  if (problems.length > 0) return {}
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

// 拿来核对的板：尺寸换成毫米，带上过孔数和契约里的层数。plan、board 是刚从编辑器读回的（见 recheck.js 的 examine），不给时用上次画的。
async function knownBoard(projectDir, contract, { plan, board } = {}) {
  const { shape } = boardOutline(contract)
  const drawn = plan ?? (await readJson(projectDir, 'wish/pcb.json'))?.plan
  const { width, height } = board ?? drawn.board
  return {
    ...(await placedBoard(projectDir, shape, drawn)), ...(shape ? { region: regionOf(shape, MM_PER_MIL) } : {}), width: width * MM_PER_MIL, height: height * MM_PER_MIL, ...(board ? { vias: board.vias.length } : {}), layers: layerCount(contract),
    holes: fixedPlaces(contract).holes.map(({ id, x, y, diameter, plated }) => ({ id, ...(plated ? { plated: true } : {}), x: x * MM_PER_MIL, y: y * MM_PER_MIL, diameter: diameter * MM_PER_MIL })),
  }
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

/** 现在这块板用 wishproof export 导出、核对过没有问题的 Gerber；板子之后又画过、改过，或文件被动过的返回 undefined。 */
export async function checkedGerber(projectDir, revision) {
  const [made, drawn] = await Promise.all([readJson(projectDir, `wish/export-r${revision}.json`), readJson(projectDir, 'wish/pcb.json')])
  if (made?.gerber?.file === undefined || made.drawn !== drawn?.at || made.gerber.issues > 0) return undefined
  const bytes = await readFile(join(projectDir, made.gerber.file)).catch(() => undefined)
  return bytes !== undefined && sha256(bytes) === made.gerber.sha256 ? bytes : undefined
}

/** 照 Gerber 画两面的实物效果图。画不出来不影响导出，说明原因。 */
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
    return { note: `。裸板效果图没画成（${error.message}），不影响导出的文件` }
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
  if (schematic?.circuit === undefined) return { blocked: '缺 wish/schematic.json，还没有画过原理图' }
  if (selection?.parts === undefined) return { blocked: '缺 wish/selection.json，还没有选型' }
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

const SELF_SUPPLIED = 'wish/self-supplied.csv'

/** 板子做完时交给用户的东西。只读本地文件，顺手把自备器件的清单存成表格。 */
export async function handover(projectDir, contract) {
  const [record, bound, design] = await Promise.all([readJson(projectDir, 'wish/pcb.json'), readJson(projectDir, 'wish/eda.json'), designed(projectDir)])
  if (record?.plan === undefined) return undefined // PCB 由用户自己画
  const { revision } = contract
  const board = await knownBoard(projectDir, contract)
  if (design.aside?.length > 0) await writeOut(projectDir, SELF_SUPPLIED, Buffer.from(asideTable(design.aside), 'utf8'))
  else await rm(join(projectDir, SELF_SUPPLIED), { force: true })
  const order = board.planned ? orderNote(board, contract, await standardOnly(projectDir, contract)).replace(/^。/u, '') : ''
  const aside = design.blocked ? '' : asideNote(design).replace(/^。(?:另外告诉用户：)?/u, '')
  const limits = heightLimits(contract)
  const reminders = await moduleNotes(projectDir, contract, 'deliver')
  return {
    note: '制造文件没有导出，也没有核对。默认由用户自己在编辑器里导出，把下面几项告诉用户；用户要程序导出时才运行 wishproof export',
    open: `工程“${record.project?.name ?? bound?.projectName}”${bound?.board ? `里的板子“${bound.board.name}”` : '的 PCB'}，从编辑器的“导出”菜单导出 Gerber、BOM 和坐标文件`,
    remind: '手工改过板子的话，导出前说一声“查一下”，程序会把板子再查一遍。窗口开着就行，不用关',
    ...(aside ? { self_supplied: aside, ...(design.aside.length > 0 ? { self_supplied_file: SELF_SUPPLIED } : {}) } : {}),
    ...(board.maps?.length > 0 ? { label_maps: board.maps.map(({ name }) => `wish/label-map-r${revision}-${name}.svg`), label_maps_note: `板上有 ${board.hidden} 个器件没有印位号，图上标全了，焊接时对着看` } : {}),
    ...(order ? { order } : {}),
    ...(limits.length > 0 ? { height: `契约限制了元件高度（${limits.join('；')}），程序没有元件高度的数据，没有核对，请用户对照手册` } : {}),
    ...(reminders.length > 0 ? { module_notes: reminders } : {}),
    unchecked: '程序没有查的：阻焊桥、定位点、拼版、底面器件在板厂那边的角度、下单页面的选项、库存和价格。下单是用户的事',
  }
}

const NAMES = { gerber: 'gerber.zip', bom: 'bom.csv', pickAndPlace: 'pick-and-place.csv' }

/**
 * 命令 `wishproof export`：用户要程序导出时用。返回 state：
 * - board_errors：板子有错误，或副本的原理图和板子对不上，没有导出。告诉用户，他说照样导出才带 --anyway 再跑；
 * - exported：文件在 wish/out-r<版本>/，problems 是核对文件时看出来的，供用户判断。
 */
export async function exportBoard({ dir, anyway }, { editor = editorPcb(), layout = editorLayout(), rules = PCB_RULES, check = examine } = {}) {
  const words = anyway?.trim()
  if (words === '') throw new LedgerError('BAD_ARGS', '--anyway 要写用户说照样导出的原话')
  return filmed('export', dir, { given: anyway === undefined ? {} : { anyway } }, async () => ({ ...await make(dir, words, { editor, layout, rules, check }), guide: skillGuide('export') }))
}

async function make(dir, words, { editor, layout, rules, check }) {
  try {
    const { plan, board: read, contract, ...checked } = await check({ dir }, { editor, layout, rules })
    if (checked.state !== 'clean' && words === undefined) return { ...checked, state: 'board_errors', hint: '没有导出。把 errors 和 schematic_changes 告诉用户，由用户定：改好再来；或者照样导出，就带 --anyway "<用户的原话>" 再运行。不要替用户决定' }
    const { revision } = contract
    const design = await designed(dir)
    if (design.blocked) throw new LedgerError('NOT_READY', design.blocked)
    const fetched = await fetchFiles(editor, dir, Object.keys(NAMES))
    const failure = fetched.blocked ?? fetched.failed
    if (failure) throw new LedgerError('EXPORT_FAILED', failure)

    const out = `wish/out-r${revision}`
    await rm(join(dir, out), { recursive: true, force: true }) // 板子改过的，上一次的文件不能混在里面
    const files = {}
    const save = async (key, name, bytes) => {
      files[key] = { file: `${out}/${name}`, bytes: bytes.length, sha256: sha256(bytes) }
      await writeOut(dir, files[key].file, bytes)
    }
    for (const [key, name] of Object.entries(NAMES)) await save(key, name, fetched.files[key])
    if (design.aside.length > 0) await save('aside', 'self-supplied.csv', Buffer.from(asideTable(design.aside), 'utf8'))
    const board = await knownBoard(dir, contract, { plan, board: read })
    for (const { name, svg } of board.maps ?? []) await save(`label_map_${name}`, `label-map-${name}.svg`, Buffer.from(svg, 'utf8'))

    const silk = await silkRules(dir, rules)
    const gerber = inspectGerber(fetched.files.gerber, board, silk.rules)
    const bom = checkBom(parseTable(decodeText(fetched.files.bom)), design.components, design.parts)
    const placement = checkPlacement(parseTable(decodeText(fetched.files.pickAndPlace)), design.refs, gerber.pack?.layers.GKO?.box, board.planned)
    const views = await saveViews(dir, revision, gerber.pack)
    const problems = [...gerber.issues.map(issue => issue.message), ...bom.problems, ...placement.problems]
    const evidence = `wish/export-r${revision}.json`
    await writeOut(dir, evidence, {
      revision,
      at: new Date().toISOString(),
      drawn: (await readJson(dir, 'wish/pcb.json')).at,
      files,
      ...(views.files ? { views: views.files } : {}),
      limits: { unit: 'mm', drill: rules.viaHole * MM_PER_MIL, copperWidth: rules.minWidth * MM_PER_MIL, silkWidth: silk.rules.silkWidth * MM_PER_MIL },
      gerber: { ...files.gerber, contents: gerber.names ?? [], ...gerber.summary, issues: gerber.issues.length },
      bom: { lines: bom.lines },
      placement: { unit: 'mm', components: placement.placed },
      ...(words !== undefined && checked.state !== 'clean' ? { anyway: words, board_errors: checked.errors, schematic_changes: checked.schematic_changes } : {}),
      problems,
    })
    const size = gerber.summary.board
    return {
      state: 'exported',
      dir: out,
      evidence,
      ...(problems.length > 0 ? { problems, problems_note: '文件照样给了用户，这几项是核对时看出来的，可能是真问题，也可能是程序误报：逐条告诉用户，由他判断。不要改导出的文件来让它对上' } : {}),
      ...(checked.state !== 'clean' ? { board_errors: checked.errors, ...(checked.schematic_changes ? { schematic_changes: checked.schematic_changes } : {}) } : {}),
      ...(checked.changes.length > 0 ? { changes: checked.changes } : {}),
      ...(checked.suggestions.length > 0 ? { suggestions: checked.suggestions } : {}),
      note: `Gerber${size ? `（${size.width} × ${size.height} mm，${gerber.summary.holes} 个孔）` : ''}、BOM（${bom.lines.length} 行）、贴片坐标（${placement.placed.length} 个器件）${problems.length === 0 ? `互相对得上，也和${design.source}${board.planned ? '、板上每个器件的面、位置和角度' : ''}一致` : `核对出 ${problems.length} 项`}${board.planned ? '' : '。有器件手工摆成了程序不认的角度，贴片坐标没有和板子对照'}${silk.note}${views.note}${orderNote(board, contract, await standardOnly(dir, contract))}${asideNote(design)}。下单是用户的事：把 ${out}/ 交给用户，不要替用户下单`,
    }
  } finally {
    await layout.release?.()
    await editor.release?.()
  }
}
