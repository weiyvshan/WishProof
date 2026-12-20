// 器件库里的封装和符号在选型时就能查出来的问题：选定之后才发现，要等到画图或导出制造文件才报错，返工一整轮。
// - 符号上几个引脚用了同一个编号：程序按引脚号画图、对网表，分不清它们，正式画图会失败。
// - 封装丝印的线比板厂下限细：导出 Gerber 后 dfm 过不了，而封装里的丝印在布局布线计划里改不了。
// 读数据的脚本在编辑器里跑；判断是纯计算。
import { PCB_RULES, silkFloorMm } from './pcb-check.js'

const MM_PER_MIL = 0.0254
const TOL = 0.002 // 毫米，和制造文件核对用的容差一致
const round = value => Math.round(value * 1000) / 1000

// 按 C 编号读符号的引脚号和封装丝印层上画线图元的线宽（mil）。
// 封装源码一行一个图元：{"type":"POLY",...}||{...layerId, width...}|。丝印层是 3（顶）和 4（底）。
// FILL 是实心区域，它的 width 是轮廓线，不算细线；文字和属性不在这里查。
export const PACKAGES_CODE = `const out = {};
const devs = [].concat((await eda.lib_Device.getByLcscIds(ARGS.ids)) || []);
for (const d of devs) {
  const lcsc = (d.otherProperty && d.otherProperty['Supplier Part']) || d.supplierId;
  const item = out[lcsc] = {};
  try {
    const g = await eda.lib_Symbol.getGeometry(d.symbol.uuid, d.symbol.libraryUuid);
    item.pins = g.pins.map(p => String(p.pinNumber));
  } catch (e) { item.pinsError = String((e && e.message) || e); }
  try {
    const source = await eda.lib_Footprint.getDocumentSource(d.footprint.uuid, d.footprint.libraryUuid);
    if (typeof source !== 'string') throw new Error('读不到封装源码');
    item.silk = [];
    for (const line of source.split('\\n')) {
      const cut = line.indexOf('||');
      if (cut < 0) continue;
      let head, body;
      try { head = JSON.parse(line.slice(0, cut)); body = JSON.parse(line.slice(cut + 2).replace(/\\|\\s*$/, '')); } catch (e) { continue; }
      if (!['POLY', 'LINE', 'ARC'].includes(head.type)) continue;
      if ((body.layerId !== 3 && body.layerId !== 4) || typeof body.width !== 'number') continue;
      item.silk.push(body.width);
    }
  } catch (e) { item.silkError = String((e && e.message) || e); }
}
return out;`

/**
 * 一个器件的封装和符号有没有选型时就该拦下的问题。
 * pkg：{pins?: string[], silk?: number[]}（PACKAGES_CODE 的一项）；读不到的那一样不查。
 * 返回问题的文字，没有问题时是空数组。
 */
export function packageProblems(pkg, { rules = PCB_RULES } = {}) {
  const problems = []
  if (pkg === undefined || pkg === null) return problems
  if (Array.isArray(pkg.pins)) {
    const count = new Map()
    for (const number of pkg.pins) count.set(number, (count.get(number) ?? 0) + 1)
    const repeated = [...count].filter(([, times]) => times > 1)
    if (repeated.length > 0) {
      problems.push(`库里的符号有引脚共用编号（${repeated.map(([number, times]) => `${times} 个引脚都叫 ${number}`).join('，')}）：程序按引脚号画图和对网表，分不清它们，正式画图会失败。换一个每个引脚各有编号的型号`)
    }
  }
  if (Array.isArray(pkg.silk)) {
    const floor = silkFloorMm(rules)
    const thin = new Map()
    for (const width of pkg.silk) {
      const mm = width * MM_PER_MIL
      if (mm < floor - TOL) thin.set(round(mm), (thin.get(round(mm)) ?? 0) + 1)
    }
    if (thin.size > 0) {
      const listed = [...thin].sort((a, b) => a[0] - b[0]).map(([mm, times]) => `${times} 段 ${mm} mm`).join('、')
      problems.push(`库里的封装丝印太细（${listed}，下限 ${round(floor)} mm）：导出制造文件后 dfm 过不了，封装里的丝印在布局布线时改不了。换一个封装丝印合格的型号（同一种封装，不同厂家的器件在库里用的封装图可能不一样，逐个用 run 核对）`)
    }
  }
  return problems
}

/**
 * 用器件库把一批 C 编号的封装和符号查一遍。library 没有 packages 方法时（测试里的假库）不查。
 * 返回 Map：C 编号 → 问题数组（没问题的不在里面）。
 */
export async function checkPackages(library, ids, options) {
  const found = new Map()
  if (typeof library?.packages !== 'function' || ids.length === 0) return found
  const packages = await library.packages([...new Set(ids)])
  for (const [lcsc, pkg] of Object.entries(packages ?? {})) {
    const problems = packageProblems(pkg, options)
    if (problems.length > 0) found.set(lcsc, problems)
  }
  return found
}
