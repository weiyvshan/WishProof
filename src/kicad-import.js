// 把一个 KiCad 工程导入嘉立创EDA 并分析：取文件 → 导入 → 读回 → 和 KiCad 的 PCB 逐引脚核对 → 出网表和报告。
// 导入接口是 beta，会出错而不报错，所以每次都核对；核对不过照样出报告，但 ok 为 false。
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { editorLibrary } from './eda.js'
import { editorKicad } from './eda-kicad.js'
import { buildNetlist, compareCounts, compareFields, comparePins, drawnAreas, isAutoNet, isWired, pinTable, placedSymbols, placementTexts, readBoard, settleParts } from './kicad.js'
import { githubSource, localSource, prepareImport, sheetLocator } from './kicad-source.js'
import { LedgerError } from './ledger.js'
import { removeAccount } from './project-file.js'

const byRef = (a, b) => a.localeCompare(b, 'en', { numeric: true })
const prefixOf = ref => /^[A-Za-z]+/u.exec(ref)?.[0].toUpperCase() ?? ref
// 型号决定电路能不能用的器件：芯片、晶体管、二极管、电感、晶振、模组。
const NEEDS_MPN = new Set(['U', 'IC', 'Q', 'D', 'L', 'Y', 'X', 'MOD'])
const PASSIVE = new Set(['R', 'C', 'RN', 'CN', 'FB', 'TP', 'H', 'JP', 'FID', 'MH'])
/** 名字像电源或地的网络。 */
export const POWER_NET = /^[+-]|(^|[/_])(V(BUS|CC|DD|IN|OUT|SYS|BAT|EE|SS|REF|AA|PP|USB)|GND|AGND|DGND|PGND|BATT?|\d+V\d*)/iu
/** netlist.json 的格式版本。版本不对的是早先导出的，缺不贴标记、引脚类型或原图的分块，不能拿来切模块。 */
export const NETLIST_FORMAT = 2

const squash = value => String(value).toUpperCase().replace(/[^A-Z0-9]/gu, '')
/** 作者写的型号和立创编号查出来的是不是同一个料：去掉标点后一个包含另一个就算（尾缀常有省略）。 */
export function samePart(written, found) {
  const [a, b] = [squash(written), squash(found)]
  return a.length >= 3 && b.length >= 3 && (a.includes(b) || b.includes(a))
}

/** 核对作者填的立创编号：{checked, missing: [...], mismatch: [{ref, written, lcsc, found}]}。阻容的数值写法不统一，不核对。 */
export async function checkLcsc(parts, library) {
  const wanted = parts.filter(part => part.lcsc && !PASSIVE.has(prefixOf(part.ref)))
  if (wanted.length === 0) return { checked: 0, missing: [], mismatch: [] }
  const found = new Map((await library.getByLcscIds([...new Set(wanted.map(part => part.lcsc))])).map(item => [item.lcsc, item]))
  const result = { checked: wanted.length, missing: [], mismatch: [] }
  for (const part of wanted) {
    const item = found.get(part.lcsc)
    // 有型号就只比型号：数值栏常写通用名（AMS1117），拿它比会把 3.3V 和 5V 的当成同一个。
    // 型号里带着这个立创编号的，和 LED、SW_Push 这类不带数字的泛称，都不是型号，没法比。
    const written = [part.mpn, part.value].filter(name => name && !name.includes(part.lcsc) && /\d/u.test(name))
    if (item === undefined) result.missing.push({ ref: part.ref, lcsc: part.lcsc })
    else if (written.length > 0 && !samePart(written[0], item.mpn)) result.mismatch.push({ ref: part.ref, written: written[0], lcsc: part.lcsc, found: item.mpn })
  }
  return result
}

/** 从统一格式的网表里归纳：器件分类、电源网络、只接了一个引脚的命名网络、缺型号的关键器件、不贴和不进 BOM 的器件。 */
export function analyze(netlist) {
  const kinds = new Map()
  for (const part of netlist.parts) {
    const prefix = prefixOf(part.ref)
    kinds.set(prefix, [...(kinds.get(prefix) ?? []), part.ref])
  }
  return {
    kinds: [...kinds].map(([prefix, refs]) => ({ prefix, count: refs.length, refs })).sort((a, b) => b.count - a.count || byRef(a.prefix, b.prefix)),
    power: netlist.nets.filter(net => POWER_NET.test(net.name) && net.pins.length > 1).map(net => ({ net: net.name, pins: net.pins.length })),
    lonely: netlist.nets.filter(net => net.pins.length === 1 && !isAutoNet(net.name)).map(net => ({ net: net.name, pin: net.pins[0] })),
    noMpn: netlist.parts.filter(part => NEEDS_MPN.has(prefixOf(part.ref)) && !part.mpn).map(part => ({ ref: part.ref, value: part.value })),
    dnp: netlist.parts.filter(part => part.dnp).map(part => part.ref),
    dnpOnlyPcb: netlist.parts.filter(part => part.dnp_only_pcb).map(part => part.ref),
    stale: netlist.parts.filter(part => part.schematic_value !== undefined).map(part => ({ ref: part.ref, board: part.value, schematic: part.schematic_value })),
    noBom: netlist.parts.filter(part => part.no_bom).map(part => part.ref),
  }
}

// ---- 报告 ----

const LIST = 30
const cell = value => String(value ?? '').replace(/\|/gu, '\\|').replace(/\s+/gu, ' ')
const listed = (items, show = String) => `${items.slice(0, LIST).map(show).join('、')}${items.length > LIST ? ` 等 ${items.length} 个` : ''}`
const table = (heads, rows) => [`| ${heads.join(' | ')} |`, `|${heads.map(() => '---').join('|')}|`, ...rows.slice(0, 200).map(row => `| ${row.map(cell).join(' | ')} |`), ...(rows.length > 200 ? [`\n只列了前 200 行，共 ${rows.length} 行。`] : [])]
const pinGroup = item => `${item.net === '' ? '（悬空）' : item.net}：${item.pins.slice(0, 6).join('、')}${item.pins.length > 6 ? ` 等 ${item.pins.length} 个` : ''}`

/** 一份核对结果里的问题，一条一句。 */
export function describeDiff(diff) {
  return [
    ...(diff.missingParts.length > 0 ? [`少了有接线的器件：${listed(diff.missingParts)}`] : []),
    ...(diff.extraParts.length > 0 ? [`多出器件：${listed(diff.extraParts)}`] : []),
    ...(diff.missingPins.length > 0 ? [`少了有接线的引脚：${listed(diff.missingPins)}`] : []),
    ...diff.merged.map(item => `网络 ${item.net} 把本来分开的 ${item.from.length} 个网络连到了一起：${item.from.slice(0, 10).map(pinGroup).join('；')}`),
    ...diff.split.map(item => `网络 ${item.net} 断开了：${item.into.slice(0, 10).map(pinGroup).join('；')}`),
  ]
}

function reportMarkdown({ record, netlist, analysis, checks, problems, notes, editor, texts, areas }) {
  const { source, board } = record
  const lines = [`# ${source.name}：KiCad 工程导入分析`, '']
  lines.push(`- 来源：${source.origin.type === 'github' ? `${source.origin.repo}，提交 \`${source.origin.commit}\`，工程 ${source.origin.project}` : source.origin.path}`)
  lines.push(`- 许可证文件：${source.licenses.length > 0 ? source.licenses.map(name => `source/${name}`).join('、') : '没有找到，使用前先问清楚'}`)
  lines.push(`- 嘉立创EDA 工程：${record.project.name}（编辑器 ${record.project.editor}）`)
  if (board) {
    lines.push(`- 板子：${board.copperLayers} 层${board.outline ? `，约 ${board.outline.width} × ${board.outline.height} mm` : ''}，走线 ${board.tracks} 段、过孔 ${board.vias} 个、覆铜区 ${board.zones} 个${board.minTrack ? `，最细走线 ${board.minTrack} mm` : ''}${board.minVia ? `，最小过孔 ${board.minVia}/${board.minViaDrill} mm` : ''}`)
  }
  lines.push(`- 器件 ${netlist.parts.length} 个，网络 ${netlist.nets.length} 个，悬空引脚 ${netlist.no_connect.length} 个`, '')

  lines.push('## 导入核对', '')
  if (checks.truth === 'none') lines.push(`**没有核对连接**：${checks.reason}。下面的连接直接取自导入后的原理图，用之前要人工对照原图。`, '')
  else lines.push('以 KiCad 的 PCB 文件为准，逐引脚核对哪些引脚连在一起（网络名不同不算错）。', '')
  if (problems.length > 0) lines.push(`**有 ${problems.length} 处不一致：**`, '', ...problems.map(problem => `- ${problem}`), '')
  for (const [name, diff] of [['PCB', checks.board], ['原理图', checks.schematic]]) {
    if (diff?.ok) lines.push(`- ${name}：一致，核对了 ${diff.parts} 个器件、${diff.pins} 个引脚`)
  }
  if (checks.schematic) {
    const { idleParts, boardOnly, schematicOnly, extraPins } = checks.schematic
    if (idleParts.length > 0) lines.push(`- 只在 PCB 上有、没有接线的（安装孔、丝印图案等）有 ${idleParts.length} 种：${idleParts.slice(0, 8).join('、')}${idleParts.length > 8 ? ' 等' : ''}`)
    if (boardOnly.length > 0) lines.push(`- 原工程就只画在 PCB 上、原理图里没有的：${listed(boardOnly)}`)
    if (schematicOnly.length > 0) lines.push(`- 原工程就只在原理图里、PCB 上没有的，它们的连接没有对照，没核对：${listed(schematicOnly)}`)
    if (extraPins.length > 0) lines.push(`- 原理图符号上有、封装上没有焊盘的引脚：${listed(extraPins)}`)
  }
  if (checks.fields && checks.fields.missing.length + checks.fields.lost.length === 0) lines.push(`- 原理图的器件都在，字段（数值、型号、料号等）${checks.fields.checked} 条全部保留`)
  if (record.power_flags_removed > 0) lines.push(`- 导入前去掉了 ${record.power_flags_removed} 个 PWR_FLAG 符号：它们不影响连接，留着会让导入接口把电源和地并成一个网络`)
  for (const note of notes) lines.push(`- ${note}`)
  lines.push('')

  lines.push('## 编辑器检查', '', '按嘉立创EDA 导入时设的规则查的，只作参考：原工程的规则可能不同，网络名变了也会报“网表不一致”。', '')
  if (editor.schematic.length > 0) lines.push(`- 原理图检查：${editor.ercError ? `没有跑成（${editor.ercError}）` : `${editor.erc.length} 项`}`)
  for (const pcb of editor.pcbs) lines.push(`- ${pcb.name}：没布通 ${pcb.unrouted ?? '未知'} 处；DRC ${pcb.drc ? `${pcb.drc.total} 项${pcb.drc.types.length > 0 ? `（${pcb.drc.types.map(type => `${type.name} ${type.count}`).join('、')}）` : ''}` : `没有跑成（${pcb.drcError}）`}`)
  lines.push('')

  lines.push('## 要人看的地方', '')
  const todo = []
  const lcsc = checks.lcsc
  if (lcsc.error) todo.push(`立创编号没有核对：${lcsc.error}`)
  for (const item of lcsc.mismatch ?? []) todo.push(`${item.ref} 写的是 ${item.written}，但作者填的立创编号 ${item.lcsc} 是 ${item.found}`)
  if (lcsc.missing?.length > 0) todo.push(`这些立创编号在系统库里查不到：${listed(lcsc.missing, item => `${item.ref}（${item.lcsc}）`)}`)
  if (analysis.noMpn.length > 0) todo.push(`没有单独的型号字段，只有数值：${listed(analysis.noMpn, item => `${item.ref}（${item.value}）`)}`)
  if (analysis.lonely.length > 0) todo.push(`起了名字却只接一个引脚的网络：${listed(analysis.lonely, item => `${item.net}（${item.pin}）`)}`)
  if (analysis.dnp.length > 0) todo.push(`原图写明不贴：${listed(analysis.dnp)}`)
  if (analysis.dnpOnlyPcb.length > 0) todo.push(`其中只有 PCB 标了不贴、原理图没有标：${listed(analysis.dnpOnlyPcb)}，可能是 PCB 没有同步`)
  if (analysis.stale.length > 0) todo.push(`原理图和 PCB 写的数值不同，网表用的是 PCB 的：${listed(analysis.stale, item => `${item.ref}（原理图 ${item.schematic || '空'}，PCB ${item.board || '空'}）`)}`)
  if (analysis.noBom.length > 0) todo.push(`原图勾了不进 BOM，但没有写明不贴：${listed(analysis.noBom)}。可能是不贴的，也可能是排针、测试点，对着原图确认`)
  if (texts.length > 0) todo.push(`原图上有这些不贴的文字，看它们挨着哪个器件：${listed(texts, item => `“${item.text}”（${item.file}）`)}`)
  lines.push(...(todo.length > 0 ? todo.map(item => `- ${item}`) : ['没有。']), '')

  if (areas.length > 0) lines.push('## 原图的分块', '', '原作者画的框和子图。', '', ...table(['子图', '写着', '器件'], areas.map(area => [area.sheet, area.texts.join(' / '), area.refs.join('、')])), '')
  lines.push('## 电源网络', '', '按网络名认的，可能有漏。', '', ...table(['网络', '引脚数'], analysis.power.map(item => [item.net, item.pins])), '')
  lines.push('## 器件', '', ...table(['位号', '数值', '型号', '立创编号（作者填的）', '封装', '引脚数', '备注'], netlist.parts.map(part => [part.ref, part.value, part.mpn, part.lcsc, part.footprint, part.pins.length, part.dnp ? '不贴' : part.no_bom ? '不进 BOM' : ''])), '')
  lines.push('逐引脚的连接见 `netlist.json`。', '')
  return lines.join('\n')
}

// ---- 主流程 ----

const slug = text => text.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 30) || 'project'

/** 导入后的原理图、PCB 整理成和 KiCad 那边一样的形状。 */
const importedSchematic = items => items.map(item => ({
  ref: item.props.Designator,
  value: item.props.Value ?? '',
  footprint: item.props['Origin Footprint'] ?? item.props.FootprintName ?? '',
  // 位号、数值不是使用者填的字段，不能拿去认型号和料号。
  fields: Object.fromEntries(Object.entries(item.props).filter(([key, value]) => typeof value === 'string' && !['Designator', 'Value', 'Name'].includes(key))),
  pads: item.pins.map(([number, name, net]) => ({ number, name, net })),
}))
const importedBoard = items => items.map(item => ({ ref: item.ref, pads: item.pads.map(([number, net]) => ({ number, net })) }))

const RESULTS = ['report.md', 'netlist.json', 'checks.json', 'project.epro2', 'schematic.png']
const place = origin => [origin.type, origin.repo ?? origin.path, origin.project].join(' ')

/** 读上一次的记录。目录里有别人的文件时报错，不覆盖；没有记录时返回 undefined。 */
async function readPrevious(out, origin) {
  const taken = why => new LedgerError('BAD_ARGS', `${out} ${why}，换一个单独的目录`)
  const raw = await readFile(join(out, 'import.json'), 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error })
  if (raw === undefined) {
    const present = new Set(await readdir(out).catch(error => { if (error.code === 'ENOENT') return []; throw error }))
    const clash = [...RESULTS, 'source'].filter(name => present.has(name))
    if (clash.length > 0) throw taken(`里已经有 ${clash.join('、')}，不是这个命令写的`)
    return undefined
  }
  let previous
  try { previous = JSON.parse(raw) } catch { /* 下面一并报 */ }
  if (previous?.tool !== 'wishproof kicad' || !previous.source?.origin) throw taken('里的 import.json 不是这个命令写的')
  if (place(previous.source.origin) !== place(origin)) throw taken(`里已经是另一个工程的结果（${place(previous.source.origin)}）`)
  return previous
}

/**
 * @param {{dir: string, src?: string, repo?: string, commit?: string, path?: string, project?: string, fresh?: boolean}} options
 *   dir 是放结果的目录；src 是本机的 KiCad 工程，repo 是 GitHub 仓库，两个给一个；fresh 为 true 时不用上次导入的工程，重新导入。
 * @returns {Promise<object>} ok 为 true 表示逐引脚核对一致。没有能对照的 PCB 时 verified、ok 都为 false。
 */
export async function importKicad({ dir, src, repo, commit, path, project, fresh = false }, { editor = editorKicad(), library = editorLibrary(), fetchImpl } = {}) {
  if (typeof dir !== 'string' || dir === '') throw new LedgerError('BAD_ARGS', '缺少 --dir（放结果的目录）')
  if ((src === undefined) === (repo === undefined)) throw new LedgerError('BAD_ARGS', '--src（本机的 KiCad 工程）和 --repo（GitHub 仓库）给一个，只能给一个')
  if (src !== undefined && (commit !== undefined || path !== undefined)) throw new LedgerError('BAD_ARGS', '--commit、--path 只和 --repo 一起用')
  const out = resolve(dir)
  const source = src !== undefined ? await localSource(src, { project, skip: out }) : await githubSource({ repo, commit, path, project, ...(fetchImpl ? { fetchImpl } : {}) })
  const previous = await readPrevious(out, source.origin)

  // 先在本地读一遍：文件不完整、格式太旧时在这里就停下，不去建工程。
  const texts = extension => new Map(source.files.filter(([name]) => name.endsWith(extension)).map(([name, data]) => [name, data.toString('utf8')]))
  const symbols = placedSymbols(texts('.kicad_sch'), source.roots, { project: source.name, locate: sheetLocator(source.files) })
  const board = [...texts('.kicad_pcb')].map(([name, data]) => readBoard(data, name))[0]
  const verified = board !== undefined && isWired(board.parts)
  const prepared = prepareImport(source.files)

  const inside = name => {
    const file = resolve(out, name)
    const step = relative(out, file)
    if (step === '' || step.startsWith('..') || isAbsolute(step)) throw new LedgerError('BAD_KICAD', `文件名会写到结果目录外面，不写：${name}`)
    return file
  }
  const write = async (name, data) => {
    const file = inside(name)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, data)
  }
  const json = value => `${JSON.stringify(value, null, 2)}\n`
  const originals = [...source.files, ...source.licenses].map(([name, data]) => [`source/${name}`, data])
  originals.forEach(([name]) => inside(name))
  // 上次的结果先清掉：这次半路失败时，不能留着旧的“一致”让人当成新文件的结论。只删自己写过的。
  if (previous) {
    for (const name of [...RESULTS, ...[...previous.source.files, ...previous.source.licenses].map(name => `source/${name}`)]) await rm(inside(name), { force: true })
  }

  const { parts: _parts, ...boardFacts } = board ?? {}
  const record = {
    tool: 'wishproof kicad',
    source: { name: source.name, origin: source.origin, files: source.files.map(([name]) => name), licenses: source.licenses.map(([name]) => name) },
    ...(board ? { board: boardFacts } : {}),
    sha256: prepared.sha256,
    power_flags_removed: prepared.powerFlagsRemoved,
  }
  // 同一份文件导入过就直接读那个工程，不再新建。
  const reuse = !fresh && previous?.sha256 === prepared.sha256 && previous.project?.uuid !== undefined
  if (reuse) record.project = previous.project
  await write('import.json', json(record))
  for (const [name, data] of originals) await write(name, data)
  if (!reuse) {
    const name = `wishproof-kicad-${slug(source.name)}-${Date.now().toString(36)}`
    record.project = {
      ...await editor.import({ zip: prepared.zip, name, description: source.origin.type === 'github' ? `${source.origin.repo} ${source.origin.commit}` : '' }),
      importedAt: new Date().toISOString(),
    }
    // 工程建好就记下来：后面读回失败时，重跑能接着用它，不会再建一个。
    await write('import.json', json(record))
  }
  const read = await editor.read({ ...record.project, expect: { schematic: symbols.length > 0, board: (board?.parts.length ?? 0) > 0 } })

  const schematic = importedSchematic(read.schematic)
  const checks = verified ? { truth: 'board' } : { truth: 'none', reason: board === undefined ? '工程里没有 PCB 文件，没有可靠的对照' : 'PCB 文件是空的，或者没有接网络，不能当对照' }
  const problems = []
  if (verified) {
    const [truth, copied] = [pinTable(board.parts), importedBoard(read.board)]
    checks.board = comparePins(truth, pinTable(copied))
    // PCB 是照抄过来的，多一个少一个焊盘都不对。
    checks.board.counts = compareCounts(board.parts, copied)
    problems.push(...describeDiff(checks.board).map(item => `PCB：${item}`))
    if (checks.board.counts.length > 0) problems.push(`PCB：封装或焊盘的个数不对：${listed(checks.board.counts, item => `${item.item} 应有 ${item.want} 个、实有 ${item.got} 个`)}`)
    checks.board.ok &&= checks.board.counts.length === 0
    if (symbols.length > 0) {
      checks.schematic = settleParts(comparePins(truth, pinTable(schematic)), symbols.map(symbol => symbol.ref))
      problems.push(...describeDiff(checks.schematic).map(item => `原理图：${item}`))
      // 器件在不在，原理图自己能对出来；连接不同就分不清是哪边的事。
      if (!checks.schematic.ok) problems.push('原理图和 PCB 的连接不同，可能是导入出错，也可能是原工程的原理图和 PCB 本来就没有同步，要打开原工程看')
    }
  }
  if (symbols.length > 0) {
    checks.fields = compareFields(symbols, new Map(read.schematic.map(item => [item.props.Designator, item.props])))
    const { missing, lost } = checks.fields
    if (missing.length > 0) problems.push(`原理图：导入后少了这些器件：${listed(missing)}`)
    if (lost.length > 0) problems.push(`器件字段有 ${lost.length} 条和原图不同：${listed(lost, item => `${item.ref} 的 ${item.field}“${item.want}”变成“${item.got}”`)}`)
  }
  if (source.skipped) problems.push(source.skipped)
  const notes = [...source.notes]
  if (verified && symbols.length === 0 && !source.skipped) notes.push('工程只有 PCB，没有原理图')
  if (reuse) notes.push(`用的是上次导入的工程（编辑器 ${record.project.editor}），没有重新导入；要重新导入加 --fresh`)
  const ok = verified && problems.length === 0

  const netlist = buildNetlist(verified ? board.parts : undefined, schematic, symbols)
  const analysis = analyze(netlist)
  const areas = drawnAreas(texts('.kicad_sch'), symbols)
  checks.lcsc = await checkLcsc(netlist.parts, library).catch(error => ({ error: error.message }))
  const { epro2, epro2Error, png, pngError, schematic: _schematic, board: _board, ...editorResult } = read
  const projectFile = epro2 ? removeAccount(Buffer.from(epro2, 'base64')) : undefined
  if (projectFile) await write('project.epro2', projectFile.bytes)
  if (png) await write('schematic.png', Buffer.from(png, 'base64'))
  await write('checks.json', json({ ok, verified, problems, ...checks, editor: editorResult }))
  await write('report.md', reportMarkdown({ record, netlist, analysis, checks, problems, notes, editor: read, texts: placementTexts(texts('.kicad_sch')), areas }))
  await write('netlist.json', json({ format: NETLIST_FORMAT, source: { name: source.name, ...source.origin }, verified, ok, ...netlist, areas }))

  const warnings = [epro2Error && `工程文件没有导出：${epro2Error}`, projectFile?.warning, pngError && `截图没有导出：${pngError}`].filter(Boolean)
  return {
    ok,
    verified,
    project: record.project.name,
    ...(source.origin.commit ? { commit: source.origin.commit } : {}),
    parts: netlist.parts.length,
    nets: netlist.nets.length,
    checked: { board: checks.board?.pins ?? 0, schematic: checks.schematic?.pins ?? 0, fields: checks.fields?.checked ?? 0 },
    ...(verified ? {} : { unverified: checks.reason }),
    ...(analysis.dnp.length > 0 ? { dnp: analysis.dnp } : {}),
    ...(analysis.noBom.length > 0 ? { no_bom: analysis.noBom } : {}),
    ...(problems.length > 0 ? { problems } : {}),
    ...(notes.length > 0 ? { notes } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    files: { report: 'report.md', netlist: 'netlist.json', checks: 'checks.json', record: 'import.json', source: 'source/', ...(epro2 ? { project_file: 'project.epro2' } : {}), ...(png ? { image: 'schematic.png' } : {}) },
  }
}
