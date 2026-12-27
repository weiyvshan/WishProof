// 位号丝印由程序找位置。Agent 写了坐标的照用，没写的在这里放：和 checkBoard 查位号用的是同一套规则（silkFaults），
// 另外多留一点余量，因为编辑器里文字框的实际大小和估算的差零点几 mil。
//
// 目标是放得下，也要整齐，像人排的一样：
// - 字号：整板一个主字号，挤的地方统一用另一个小字号，不会大大小小（写了坐标的除外）。
// - 位置：居中对着器件，离外框一样远；放不下才滑动、拉开。
// - 朝向：全板横写；横写放不下，或者一排的位号会首尾挤成一串时，这一处才竖写，一排一致。附近同类器件取同一侧。
//
// 排成一排的器件，位号要在同一侧并对齐，所以一排当一个整体找；不成排的单独一个。每个整体按“做法”试：
// 哪一侧、横写还是竖写、字号、离外框多远。定了做法，一排里每个位号只剩沿边滑动，用动态规划一次排好。
// 几个整体抢同一块地方时，后放的先占，被挤掉的重新找；越常被挤的越难再挤，几轮下来就让开了。
// 没有随机数：同样的摆放每次得出同样的结果。
import { PCB_RULES, boxGap, boxInsideGap, componentRows, labelBox, labelFar, labelLength, labelSide, labelsAligned, layerOf, padBox, silkFaults } from './pcb-check.js'

const SPARE = 1.5 // 比规则多留的距离（mil）：换字号后的文字长度是估的，每头会差 1 mil 左右
const TIGHT_SPARE = 0.5 // 实在没有地方、只能用最小字号贴着下限放时，沿文字方向留的；字高是准的，不留
const APART = 4 // 位号之间、位号和丝印文字之间
const GAPS = [5, 3, 8, 12, 16, 20, 25, 30, 35] // 离自己外框多远，前面的优先
const TIGHT_GAPS = [2, 1, 0.5, ...GAPS]
const TIGHT = 60 // 贴着下限放的代价：有别的放法就不用
const SIDES = ['above', 'right', 'below', 'left']
const SIDE_TEXT = { above: '上方', below: '下方', left: '左侧', right: '右侧' }
// 每种器件喜欢放在哪一侧，数越大越不喜欢。横放、竖放指外框明显一头长的小器件，其余（芯片、连接器）按 other。
const TASTE = {
  h: { above: 0, below: 3, right: 8, left: 10 },
  v: { right: 0, left: 2, above: 5, below: 8 },
  other: { above: 0, below: 3, right: 6, left: 8 },
}
const UPRIGHT = 150 // 竖写的代价：全板的字朝一个方向，比用小字号（SMALLER）还要紧
const TAIL = 12 // 一排的位号首尾相接时，隔不到这么远就读成一串，竖写更清楚
const SMALL = 200 // 长边不超过这么多才分横放、竖放
const AROUND = 400 // 这么近的同类器件，位号的放法要一样
const SMALLER = 120 // 同一遍里用小字号的代价：能用主字号就用
const MIXED = 25 // 比较主字号时，每个用了小字号的另外算的代价
const MOST = 0.25 // 小字号只给最挤的几处：超过这个比例，多出来的每个再算 HALF，免得一块板一半大一半小
const HALF = 100
const FAINT = 0.8 // 比较主字号时，字号每小 1 的代价：印出来不到 1 mm 就越来越难认，换来明显更整齐才值得
const CLEAR = 20 // 离别的器件比离自己的多出这么多，才不会认错；位号之间也想隔这么远，挤的时候可以近到 APART
const EVICT = 400 // 挤掉别人的代价，比任何一种做法都贵
// 用户同意不印时，不印一个的代价：小电阻、电容、磁珠先省，要靠位号认的（芯片、连接器、按键、有极性的）留到最后。
// 比任何一种放法加起来都贵：同意的是放不下的才不印，不能为了整齐、字大就省掉放得下的。
const HIDE_MINOR = 5000
const HIDE_MAJOR = 50000
const isMinor = (comp, pads) => /^(?:R|C|L|FB)\d/u.test(comp.ref) && pads === 2 && Math.max(span(comp.box, 0), span(comp.box, 1)) <= SMALL
const ROUNDS = 40 // 平均每个整体最多重放几次
const IDLE = 6 // 平均每个整体重放这么多次还没有进展就停

/** 字号从大到小：先用印出来 1 mm 的，放不下才缩小。 */
const sizesOf = rules => [...new Set([rules.labelFull, 55, 50, 45, rules.labelSize])].filter(size => size <= rules.labelFull && size >= rules.labelSize)
const grow = ([x0, y0, x1, y1], by) => [x0 - by, y0 - by, x1 + by, y1 + by]
const span = (box, axis) => box[axis + 2] - box[axis]
/** 沿文字方向每头加长。 */
const stretch = ([x0, y0, x1, y1], rotation, by) => (rotation === 0 ? [x0 - by, y0, x1 + by, y1] : [x0, y0 - by, x1, y1 + by])
const boxAround = points => [Math.min(...points.map(([x]) => x)), Math.min(...points.map(([, y]) => y)), Math.max(...points.map(([x]) => x)), Math.max(...points.map(([, y]) => y))]
const mid = (box, axis) => (box[axis] + box[axis + 2]) / 2

/** 沿器件的边滑动时中心可以落在哪些位置：居中、两头对齐、每隔几 mil 一个，至少有一小半还对着器件。 */
function slides(comp, axis, length) {
  const centre = mid(comp.box, axis)
  const reach = Math.max(0, (span(comp.box, axis) + length) / 2 - Math.min(span(comp.box, axis), length) * 0.4)
  const step = Math.max(6, reach / 20)
  const out = [0]
  for (let shift = step; shift <= reach; shift += step) out.push(shift, -shift)
  const flush = Math.abs(span(comp.box, axis) - length) / 2
  if (flush > 1 && flush <= reach) out.push(flush, -flush)
  return out.map(shift => ({ cost: shift === 0 ? 0 : 16 + Math.min(20, Math.abs(shift) * 0.5), centre: centre + shift }))
}

/** 器件怎么放的：h 横放，v 竖放，other 分不出横竖或太大。 */
function poseOf({ box }) {
  const [w, h] = [span(box, 0), span(box, 1)]
  if (Math.max(w, h) > SMALL || Math.max(w, h) < Math.min(w, h) * 1.2) return 'other'
  return w > h ? 'h' : 'v'
}

/** 异形板框只留这一带附近的几段：离板边远的不用查，近的也不用和整圈轮廓比。 */
function regionNear(region, zone, rules) {
  if (region === undefined) return undefined
  const cutouts = region.cutouts.filter(cutout => boxGap(zone, boxAround(cutout.points)) <= 0)
  const edges = region.outer.map((point, i) => [point, region.outer[(i + 1) % region.outer.length]]).filter(edge => boxGap(zone, boxAround(edge)) <= rules.labelGap + SPARE)
  // 附近一段轮廓都没有：整块都在板内（器件自己就在里面）。
  return edges.length === 0 && boxInsideGap(region.outer, zone, edges) > 0 ? { cutouts } : { outer: region.outer, edges, cutouts }
}

/**
 * 给没写坐标的位号找位置，写进 board.labels（带 auto: true）；上次程序放的先去掉重放。
 * 放不下的记在 board.labelsUnplaced（位号 → 说明，一排只有第一个带说明，其余是空的），checkBoard 会报出来。
 * board：resolvePlan 的结果，板框形状、过孔、禁铺区都已经填好。holes：契约定的安装孔 [{x, y, diameter}]。
 * hide：用户同意放不下的不印（label-map.js 的 hideWish），同意了的不报放不下，记在 board.labelsHidden；
 * 其中去掉过孔就印得下的，是哪几个过孔占的记在 board.labelsHiddenByVia。
 * 返回 {placed: [{ref, size}]}。
 */
export function placeLabels(board, parts, { rules = PCB_RULES, holes = [], hide } = {}) {
  if (board.labels === undefined) return { placed: [] }
  board.labels = board.labels.filter(label => label.auto !== true)
  board.labelsUnplaced = new Map()
  board.labelsHidden = new Set()
  board.labelsHiddenByVia = new Map()
  const given = new Map(board.labels.map(label => [label.ref, label]))
  const compOf = new Map(board.comps.map(comp => [comp.ref, comp]))
  const wanted = board.comps.filter(comp => parts[comp.ref]?.label !== undefined && !given.has(comp.ref))
  if (wanted.length === 0) return { placed: [] }

  // 写了坐标的位号和自己加的文字不动，当障碍；安装孔也是。
  const still = [...board.labels.map(label => ({ box: label.box, layer: layerOf(label), by: `${label.ref} 的位号丝印` })), ...(board.texts ?? []).map(text => ({ box: text.box, layer: layerOf(text), by: `丝印文字“${text.text}”` }))]
  const boxes = board.pads.map(padBox)
  const maxLength = Math.max(...wanted.map(comp => labelLength(parts[comp.ref].label, rules.labelFull)), rules.labelFull)
  const reach = rules.labelFar + maxLength + rules.labelGap + 10
  // 每个器件只和附近的东西比，板子大了也不慢。
  const local = new Map(wanted.map((comp) => {
    const zone = grow(comp.box, reach)
    const near = box => boxGap(zone, box) <= 0
    const pads = board.pads.map((pad, index) => index).filter(index => near(boxes[index]))
    const around = ({ x, y }, radius) => near([x - radius, y - radius, x + radius, y + radius])
    return [comp.ref, {
      board: { ...board, region: regionNear(board.region, zone, rules), pads: pads.map(index => board.pads[index]), comps: board.comps.filter(other => near(other.box)), vias: board.vias.filter(via => around(via, via.hole / 2)) },
      boxes: pads.map(index => boxes[index]),
      still: still.filter(item => item.layer === layerOf(comp) && near(item.box)),
      holes: holes.filter(hole => around(hole, hole.diameter / 2)),
    }]
  }))

  /** 固定的东西里谁挡着这个位置；没有就是 undefined。 */
  const blocked = (label, tight = false) => {
    const around = local.get(label.ref)
    const fault = silkFaults({ ...label, box: tight ? stretch(label.box, label.rotation, TIGHT_SPARE) : grow(label.box, SPARE) }, around.board, { rules, boxes: around.boxes, quick: true })[0]
      ?? labelFar(label, around.board, { rules, spare: tight ? TIGHT_SPARE : SPARE })
    if (fault) return fault.by
    const hole = around.holes.find(({ x, y, diameter }) => boxGap(label.box, [x, y, x, y]) < diameter / 2 + TIGHT_SPARE)
    if (hole) return '安装孔'
    return around.still.find(item => boxGap(label.box, item.box) < APART)?.by
  }

  const mayHide = ref => hide?.id !== undefined && hide.allows(ref)
  const padCount = new Map()
  for (const pad of board.pads) padCount.set(pad.ref, (padCount.get(pad.ref) ?? 0) + 1)
  const hideCost = ref => (!mayHide(ref) ? Infinity : isMinor(compOf.get(ref), padCount.get(ref)) ? HIDE_MINOR : HIDE_MAJOR)

  // 一排里写了坐标的几个不动，其余的照它们的样子对齐。
  const rows = componentRows(board, rules).map(row => ({ direction: row.direction, refs: row.refs, pins: row.refs.map(ref => given.get(ref)).filter(Boolean) }))
  const inRow = new Set(rows.flatMap(row => row.refs))
  const units = [
    ...rows.map(row => ({ ...row, comps: row.refs.filter(ref => local.has(ref)).map(ref => compOf.get(ref)) })),
    ...wanted.filter(comp => !inRow.has(comp.ref)).map(comp => ({ refs: [comp.ref], pins: [], comps: [comp] })),
  ].filter(unit => unit.comps.length > 0)

  for (const unit of units) {
    unit.pose = poseOf(unit.comps[0])
    unit.at = [0, 1].map(axis => unit.comps.reduce((sum, comp) => sum + mid(comp.box, axis), 0) / unit.comps.length)
    unit.options = optionsOf(unit)
    // 哪个字号都没有留了余量的地方：贴着下限再找。
    if (!unit.options.some(option => !option.partial)) unit.options = [...unit.options, ...optionsOf(unit, true)].sort((a, b) => a.base - b.base)
  }
  // 位号离自己的器件最远到哪是有数的：只有这么近的两个整体才会互相影响，大板子上不用和全板比。
  const touching = 2 * (rules.labelFar + maxLength) + CLEAR
  for (const unit of units) unit.near = units.filter(other => other !== unit && unit.comps.some(a => other.comps.some(b => layerOf(a) === layerOf(b) && boxGap(a.box, b.box) <= touching)))
  for (const unit of units) unit.peers = units.filter(other => other !== unit && other.pose === unit.pose && layerOf(other.comps[0]) === layerOf(unit.comps[0]) && Math.hypot(other.at[0] - unit.at[0], other.at[1] - unit.at[1]) <= AROUND)
  function optionsOf({ direction, refs, comps, pins }, tight = false) {
    const out = []
    // 一排里已经写了坐标的位号自己就不在同一侧、没对齐时，对齐谁都不对：先各放各的，由检查去报那几个。
    const pinSide = pins.length > 0 ? labelSide(pins[0], compOf.get(pins[0].ref)) : undefined
    const settled = pinSide !== undefined && pins.every(pin => labelSide(pin, compOf.get(pin.ref)) === pinSide) && labelsAligned(direction, pins)
    for (const size of settled ? [...new Set([pins[0].size, ...sizesOf(rules)])] : sizesOf(rules)) {
      for (const rotation of [0, 90]) {
        for (const side of settled ? [pinSide] : SIDES) {
          const across = side === 'above' || side === 'below' ? 1 : 0 // 离开器件的方向：1 是 y，0 是 x
          const along = 1 - across
          const positive = side === 'above' || side === 'right'
          const length = comp => (rotation === (across === 1 ? 0 : 90) ? labelLength(parts[comp.ref].label, size) : size)
          const depth = comp => (rotation === (across === 1 ? 0 : 90) ? size : labelLength(parts[comp.ref].label, size))
          const deepest = Math.max(...comps.map(depth))
          // 一排的公共线：沿排的方向滑动时，大家离外框的那条边（或中心）在一条线上；隔着排的方向放时，大家中心相同。
          const shared = direction !== undefined && along === (direction === 'h' ? 0 : 1)
          const edge = positive ? Math.max(...comps.map(comp => comp.box[across + 2])) : Math.min(...comps.map(comp => comp.box[across]))
          const lines = []
          if (settled && shared) for (const at of [pins[0].box[across], mid(pins[0].box, across), pins[0].box[across + 2]]) lines.push({ at, kind: lines.length })
          else for (const gap of tight ? TIGHT_GAPS : GAPS) lines.push({ gap })
          for (const line of lines) {
            const centreOf = (comp) => {
              if (line.kind !== undefined) return line.at + (1 - line.kind) * depth(comp) / 2
              if (!shared) return positive ? comp.box[across + 2] + line.gap + depth(comp) / 2 : comp.box[across] - line.gap - depth(comp) / 2
              // 横排只认下边和中心对齐，所以放下方时按中心对；放上方是下边对，竖排两边都是靠器件的那条边对。
              if (side === 'below') return edge - line.gap - deepest / 2
              return positive ? edge + line.gap + depth(comp) / 2 : edge - line.gap - depth(comp) / 2
            }
            const domains = comps.map((comp) => {
              // 隔着排放时大家的中心要对齐，滑动的量由整排一起定，只留居中一种。
              const free = direction === undefined || shared ? slides(comp, along, length(comp)) : [{ cost: 0, centre: mid((settled ? pins[0] : comps[0]).box, along) }]
              return free.flatMap(({ cost, centre }) => {
                const [x, y] = (along === 0 ? [centre, centreOf(comp)] : [centreOf(comp), centre]).map(value => Math.round(value * 1000) / 1000)
                const label = { ref: comp.ref, layer: layerOf(comp), x, y, rotation, size, visible: true, box: labelBox(parts[comp.ref].label, { x, y, rotation, size }), auto: true }
                return blocked(label, tight) === undefined ? [{ label, cost: cost + crowd(label, comp, refs) }] : []
              })
            })
            // 一排里有的没地方：用户同意这几个不印时，其余的还能这么放。
            const partial = domains.some(domain => domain.length === 0)
            if (partial && (domains.every(domain => domain.length === 0) || domains.some((domain, i) => domain.length === 0 && !mayHide(comps[i].ref)))) continue
            // 滑动不改变公共线，每个取一种位置就能看出对没对齐。
            if (direction !== undefined && !labelsAligned(direction, [...(settled ? pins : []), ...domains.flatMap(domain => domain.slice(0, 1)).map(({ label }) => label)])) continue
            const base = comps.reduce((sum, comp) => sum + TASTE[poseOf(comp)][side], 0) / comps.length + (rotation === 0 ? 0 : UPRIGHT) + (line.gap === undefined ? 0 : Math.abs(line.gap - 5) * 2) + (tight ? TIGHT : 0)
            out.push({ base: base * comps.length, size, side, rotation, partial, pinned: settled && size === pins[0].size, axis: direction === 'v' ? 1 : 0, domains })
          }
        }
      }
    }
    return out.sort((a, b) => a.base - b.base)
  }
  /** 离别的器件和离自己的差不多近时，看的人会认错：宁可换个地方。同一排的按顺序对着看，不会认错，不算。 */
  function crowd(label, comp, row) {
    const own = boxGap(label.box, comp.box)
    const other = Math.min(...local.get(comp.ref).board.comps.filter(item => item.ref !== comp.ref && !row.includes(item.ref) && layerOf(item) === layerOf(comp)).map(item => boxGap(label.box, item.box)), Infinity)
    return Math.max(0, own + CLEAR - other)
  }

  const taken = new Map() // 整体 → 现在的放法 {labels, side, rotation, size}；labels 里没有的就是不印的
  let hiding = false // 这时每个位号都可以选择不印
  let bare // 去掉过孔重放一遍的板子，说明原因时用，只算一次
  const history = new Map()
  let sizes = {} // 这一遍用的主字号 main 和小字号 small
  /** 这种字号这一遍能不能用、代价多大。跟着写了坐标的位号走的，用它的字号。 */
  const sizeCost = ({ size, pinned }) => (pinned || size === sizes.main ? 0 : size === sizes.small ? SMALLER : Infinity)
  /** 和附近同类器件的放法不一样的代价。 */
  const oddness = (unit, option) => {
    const peers = unit.peers.map(peer => taken.get(peer)).filter(found => found?.labels.length > 0)
    if (peers.length === 0) return 0
    return (peers.filter(peer => peer.rotation !== option.rotation).length * 12 + peers.filter(peer => peer.side !== option.side).length * 10) / peers.length
  }
  const others = unit => unit.near.flatMap(key => (taken.get(key)?.labels ?? []).map(label => ({ key, label })))
  /**
   * 在现有的位号之间给一个整体找代价最小的放法。force：放不下时可以挤掉别人。
   * hiding 时放不下的可以不印；这时只有换来的更要紧（芯片换电阻）才挤掉别人。
   */
  const find = (unit, force) => {
    const busy = others(unit)
    const skip = hiding ? unit.comps.map(comp => hideCost(comp.ref)) : undefined
    let best
    if (skip?.every(cost => cost < Infinity)) best = { cost: skip.reduce((sum, cost) => sum + cost, 0), labels: [] }
    for (const option of unit.options) {
      if (option.partial && !hiding) continue
      if (best !== undefined && option.base >= best.cost) break
      const extra = (sizeCost(option) + oddness(unit, option)) * unit.comps.length
      if (extra === Infinity || (best !== undefined && option.base + extra >= best.cost)) continue
      const found = arrange({ ...option, base: option.base + extra }, ({ box, layer }) => {
        let cost = 0
        for (const { key, label } of busy) {
          if (layerOf(label) !== layer) continue
          const gap = boxGap(box, label.box)
          if (gap >= APART) { cost += Math.max(0, CLEAR - gap); continue }
          if (!force) return Infinity
          cost += hiding ? hideCost(label.ref) * 1.5 : EVICT * (1 + history.get(key))
        }
        return cost
      }, skip)
      if (found !== undefined && (best === undefined || found.cost < best.cost)) best = { ...found, side: option.side, rotation: option.rotation, size: option.size }
    }
    return best
  }

  // 可选的地方少的先放。
  const choices = unit => unit.options.reduce((sum, option) => sum + Math.min(...option.domains.map(domain => domain.length)), 0)
  const settle = (list) => {
    const queue = list.map(unit => ({ unit, room: choices(unit) })).sort((a, b) => a.room - b.room).map(({ unit }) => unit)
    // 挤来挤去、等着放的一直没变少时，再挤也没用。
    let fewest = Infinity
    for (let left = units.length * ROUNDS, idle = 0; queue.length > 0 && left > 0 && idle < units.length * IDLE; left -= 1, idle += 1) {
      if (queue.length < fewest) { fewest = queue.length; idle = 0 }
      const unit = queue.shift()
      const found = (hiding ? undefined : find(unit, false)) ?? find(unit, true)
      if (found !== undefined) put(unit, found, queue)
    }
  }
  function put(unit, found, queue) {
    const hit = new Set(others(unit).filter(({ label }) => found.labels.some(mine => layerOf(mine) === layerOf(label) && boxGap(mine.box, label.box) < APART)).map(({ key }) => key))
    for (const key of hit) {
      taken.delete(key)
      history.set(key, history.get(key) + 1)
      queue.push(key)
    }
    taken.set(unit, found)
  }
  chooseSizes()
  const missing = units.filter(unit => !taken.has(unit))
  if (missing.length > 0) {
    for (const unit of missing) unit.options = [...unit.options, ...optionsOf(unit, true)].sort((a, b) => a.base - b.base)
    sizes = { main: sizes.main, small: sizes.small ?? rules.labelSize }
    settle(missing)
    if (units.some(unit => !taken.has(unit))) {
      sizes = { main: sizes.main, small: rules.labelSize }
      settle(units.filter(unit => !taken.has(unit)))
    }
  }
  polish()

  for (const unit of units) {
    if (taken.has(unit)) {
      const { labels } = taken.get(unit)
      board.labels.push(...labels)
      for (const { ref } of unit.comps) if (!labels.some(label => label.ref === ref)) board.labelsHidden.add(ref)
      continue
    }
    const why = explain(unit)
    for (const [index, { ref }] of unit.comps.entries()) board.labelsUnplaced.set(ref, index === 0 ? why : '')
  }
  if (board.labelsHidden.size > 0 && board.vias.length > 0) {
    const open = { ...board, vias: [] }
    placeLabels(open, parts, { rules, holes, hide })
    for (const ref of board.labelsHidden) {
      const label = open.labels.find(item => item.ref === ref)
      const hit = label === undefined ? [] : board.vias.filter(({ x, y, hole }) => boxGap(label.box, [x, y, x, y]) < hole / 2 + SPARE)
      if (hit.length > 0) board.labelsHiddenByVia.set(ref, hit.map(({ x, y }) => `(${x}, ${y})`).join('、'))
    }
  }
  board.labels.sort((a, b) => board.comps.indexOf(compOf.get(a.ref)) - board.comps.indexOf(compOf.get(b.ref)))
  return { placed: board.labels.filter(label => label.auto).map(({ ref, size }) => ({ ref, size })) }

  /** 挤来挤去时退到差一些的地方的，大家都定下来以后再各自看看能不能放得更好；还没放下的也再试一次。 */
  function polish() {
    for (let round = 0, before; round < 8; round += 1) {
      for (const unit of units) {
        const found = find(unit, false)
        if (found !== undefined) taken.set(unit, found)
      }
      const now = JSON.stringify([...taken.values()].map(({ labels }) => labels.map(({ x, y, size }) => [x, y, size])))
      if (now === before) break
      before = now
    }
  }

  /**
   * 定整板的字号：每种主字号都排一遍，放不下的统一用一个小字号；比谁放得全、放得整齐、字大。
   * 字大但只能东放一个西放一个，不如小一号、都在该在的地方。留在 taken 里的是选中的那一遍。
   */
  function chooseSizes() {
    const all = sizesOf(rules)
    // 哪个字号都没有地方的，换字号也没用：不为它们把各种字号都试一遍。
    const doomed = units.filter(unit => !unit.options.some(option => !option.partial)).reduce((sum, unit) => sum + unit.comps.length, 0)
    let best
    const attempt = (main, small) => {
      sizes = { main, small }
      hiding = false
      taken.clear()
      for (const unit of units) history.set(unit, 0)
      settle(units)
      if (hide?.id !== undefined) {
        hiding = true
        settle(units.filter(unit => !taken.has(unit)))
      }
      polish()
      const result = { sizes, taken: new Map(taken), lost: 0, hidden: 0, score: 0 }
      for (const unit of units) {
        const found = taken.get(unit)
        if (found === undefined) { result.lost += unit.comps.length; continue }
        const shown = found.labels.length
        result.hidden += unit.comps.length - shown
        result.score += found.cost
        if (shown === 0) continue
        const less = found.size === small ? MIXED - SMALLER : 0
        result.score += less * unit.comps.length + Math.max(0, rules.labelFull - found.size) * FAINT * shown
      }
      const few = [...taken].reduce((sum, [, found]) => sum + (found.size === small ? found.labels.length : 0), 0)
      result.score += Math.max(0, few - wanted.length * MOST) * HALF
      result.left = result.lost + result.hidden - doomed // 换个字号也许放得下的还有几个
      return result
    }
    const consider = (result) => { if (best === undefined || result.lost < best.lost || (result.lost === best.lost && result.score < best.score)) best = result }
    for (const [index, main] of all.entries()) {
      // 最小的字号太难认，只在别的都放不全时才整板用。
      if (index === all.length - 1 && best !== undefined && best.lost <= doomed) break
      const alone = attempt(main)
      consider(alone)
      if (alone.left <= 0) continue
      // 小字号先试最小的：它都放不全，中间的更放不全；放得全再从大到小找第一个放得全的。
      const smaller = all.slice(index + 1)
      if (smaller.length === 0) continue
      const least = attempt(main, smaller.at(-1))
      consider(least.left > 0 ? least : smaller.slice(0, -1).map(small => () => attempt(main, small)).reduce((found, next) => found ?? (result => (result.left <= 0 ? result : undefined))(next()), undefined) ?? least)
    }
    sizes = best.sizes
    taken.clear()
    for (const [unit, found] of best.taken) taken.set(unit, found)
  }

  /** 放不下的说清楚：是不是过孔占的、每一侧被什么挡着、要空出多大。一排只说一次。 */
  function explain({ comps, refs, options }) {
    const size = rules.labelSize
    const lengthOf = (comp, at = size) => Math.ceil(labelLength(parts[comp.ref].label, at))
    const room = at => `${Math.max(...comps.map(comp => lengthOf(comp, at))) + 2 * rules.labelGap} × ${at + 2 * rules.labelGap} mil`
    const need = `每个最小要空出 ${room(size)}（字号 ${size}，连四周的空隙），横竖都行；放得下字号 ${rules.labelFull} 要 ${room(rules.labelFull)}`
    const who = refs.length > 1 ? `${refs.join('、')} 排成一排，位号要在同一侧对齐，找不到地方放` : `${refs[0]} 的位号找不到地方放`
    const vias = viasIn(comps)
    if (vias.length > 0) return `${who}：本来放得下，被 ${vias.slice(0, 4).map(({ x, y }) => `(${x}, ${y})`).join('、')} 的过孔占了。挪开过孔就行，不用动摆放`
    if (options.length > 0) {
      const near = label => comps.some(comp => layerOf(label) === layerOf(comp) && boxGap(label.box, comp.box) <= rules.labelFar + lengthOf(comp))
      const rivals = [...new Set([...taken.values()].flatMap(({ labels }) => labels).filter(near).map(label => label.ref))]
      return `${who}：能放的位置和${rivals.length > 0 ? `${rivals.slice(0, 6).join('、')} 的位号` : '别的位号'}抢在一起。把这几个器件挪开一些，${need}`
    }
    const walls = []
    const uneven = []
    for (const side of SIDES) {
      const across = side === 'above' || side === 'below' ? 1 : 0
      const positive = side === 'above' || side === 'right'
      const hits = comps.flatMap((comp) => {
        const by = new Set()
        for (const rotation of [0, 90]) {
          const [, , halfW, halfH] = labelBox(parts[comp.ref].label, { x: 0, y: 0, rotation, size })
          const half = [halfW, halfH][across]
          const centre = [mid(comp.box, 0), mid(comp.box, 1)]
          centre[across] = positive ? comp.box[across + 2] + 1 + half : comp.box[across] - 1 - half
          const [x, y] = centre
          const why = blocked({ ref: comp.ref, layer: layerOf(comp), x, y, rotation, size, box: labelBox(parts[comp.ref].label, { x, y, rotation, size }) }, true)
          if (why === undefined) return []
          by.add(why)
        }
        return [`${refs.length > 1 ? `${comp.ref} ` : ''}有${[...by].join('和')}`]
      })
      if (hits.length > 0) walls.push(`${SIDE_TEXT[side]}${refs.length > 1 ? ' ' : ''}${hits.join('，')}`)
      else uneven.push(SIDE_TEXT[side])
    }
    const why = [walls.join('；'), uneven.length === 0 ? '' : refs.length > 1 ? `${uneven.join('、')}单个放得下，一排对齐了就有的够不着或压到别的` : `${uneven.join('、')}空得不够`].filter(Boolean).join('；')
    return `${who}：${why}。把挡着的挪开一些，${need}${uneven.length > 0 && refs.length > 1 ? '。外框大小差得多的不要紧挨着排成一排：拉开距离，或者换个朝向' : ''}`
  }

  /** 去掉过孔就放得下时，是哪几个过孔占了地方。 */
  function viasIn(comps) {
    if (board.vias.length === 0) return []
    if (bare === undefined) {
      bare = { ...board, vias: [] }
      placeLabels(bare, parts, { rules, holes })
    }
    if (comps.some(({ ref }) => bare.labelsUnplaced.has(ref))) return []
    const hit = labels => board.vias.filter(({ x, y, hole }) => labels.some(label => boxGap(label.box, [x, y, x, y]) < hole / 2 + SPARE))
    const own = hit(bare.labels.filter(label => comps.some(comp => comp.ref === label.ref)))
    return own.length > 0 ? own : hit(bare.labels.filter(label => label.auto))
  }
}

/**
 * 一种做法里，每个位号沿边滑到哪：相邻的不碰，总代价最小。domains 按排的先后，axis 是排的方向（0 是 x），penalty 给出和别的位号冲突的代价。
 * skip：每个不印的代价，不能不印时没有。返回 {cost, labels}；排不下时返回 undefined。
 */
function arrange({ base, axis, rotation, domains }, penalty, skip) {
  const inLine = (rotation === 0) === (axis === 0) // 文字顺着排的方向，前后首尾相接
  // last 是这一步为止最后印出来的那个：沿排的方向不交错，所以只和它比就够了。
  let layer = [{ cost: 0 }]
  for (const [index, domain] of domains.entries()) {
    const next = []
    for (const { label, cost } of domain) {
      const own = cost + penalty(label)
      if (own === Infinity) continue
      let best
      for (const before of layer) {
        if (best !== undefined && before.cost >= best.cost) continue
        const gap = before.last === undefined ? Infinity : label.box[axis] - before.last.box[axis + 2]
        if (gap < APART) continue
        const total = before.cost + (inLine ? Math.max(0, TAIL - gap) * 40 : 0)
        if (best === undefined || total < best.cost) best = { cost: total, before }
      }
      if (best !== undefined) next.push({ label, last: label, cost: best.cost + own, before: best.before })
    }
    if (skip !== undefined && skip[index] < Infinity) for (const before of layer) next.push({ last: before.last, cost: before.cost + skip[index], before })
    if (next.length === 0) return undefined
    layer = next
  }
  let last = layer.reduce((best, item) => (item.cost < best.cost ? item : best))
  const cost = base + last.cost
  const labels = []
  for (; last !== undefined; last = last.before) if (last.label !== undefined) labels.unshift(last.label)
  return { cost, labels }
}
