// 把用户在编辑器里手工改过的板写回程序的计划，以后让 Agent 改别处就从它接着改。
// 计划表达不了的（圆弧走线、任意角度的器件、改过形状的覆铜）写不回去，说明原因。

const NEAR = 0.15 // mil，和检查里判断“接到焊盘中心”的容差一样
const LAYER_SIDE = { 1: 'top', 2: 'bottom' }
const round = value => Math.round(value * 100) / 100
const near = (a, b, tolerance = NEAR) => Math.abs(a[0] - b[0]) <= tolerance && Math.abs(a[1] - b[1]) <= tolerance
const keyOf = ([x, y]) => `${Math.round(x * 5)}|${Math.round(y * 5)}`

/** 一段段的走线串成折线：同网络、同层、同宽，两头相接、没有分叉的连在一起。 */
function chains(tracks) {
  const groups = new Map()
  for (const track of tracks) {
    const key = JSON.stringify([track.net, track.layer, track.width])
    groups.set(key, [...(groups.get(key) ?? []), { ends: [[track.x1, track.y1], [track.x2, track.y2]], used: false }])
  }
  const out = []
  for (const [key, segments] of groups) {
    const [net, layer, width] = JSON.parse(key)
    const at = new Map()
    for (const segment of segments) for (const end of segment.ends) at.set(keyOf(end), [...(at.get(keyOf(end)) ?? []), segment])
    const walk = (first, from) => {
      const points = [first.ends[from], first.ends[1 - from]]
      first.used = true
      for (;;) {
        const here = at.get(keyOf(points.at(-1)))
        const next = here.length === 2 ? here.find(segment => !segment.used) : undefined
        if (next === undefined) break
        next.used = true
        points.push(keyOf(next.ends[0]) === keyOf(points.at(-1)) ? next.ends[1] : next.ends[0])
      }
      out.push({ net, layer, width, points })
    }
    // 先从头走起：端点上不是正好两段的。剩下的是绕成圈的，随便从哪开始。
    for (const segment of segments) for (const end of [0, 1]) if (!segment.used && at.get(keyOf(segment.ends[end])).length !== 2) walk(segment, end)
    for (const segment of segments) if (!segment.used) walk(segment, 0)
  }
  return out
}

/**
 * plan 是上次画的计划，board 是读回的板（eda-pcb.js 的 toBoard），texts 是读回的顶层丝印文字（坐标相对板框）。
 * 返回新的计划。板框、电流、禁铺区和写给人看的理由照旧，器件、走线、过孔、覆铜和丝印照板上现在的。
 */
export function adoptPlan(plan, board, texts = []) {
  const old = new Map(plan.components.map(item => [item.ref, item]))
  const labels = new Map((board.labels ?? []).filter(label => label.visible && label.box).map(label => [label.ref, label]))
  const components = board.comps.map((comp) => {
    const { label: before, side: _, ...rest } = old.get(comp.ref) ?? { ref: comp.ref }
    const side = LAYER_SIDE[comp.layer]
    const now = labels.get(comp.ref)
    const center = now && [(now.box[0] + now.box[2]) / 2, (now.box[1] + now.box[3]) / 2]
    // 位号没动过的照旧（程序放的下次可以重新放），动过的就固定在用户放的地方
    const kept = now === undefined || (before && !before.hidden && near([before.x, before.y], center, 1) && (before.rotation ?? 0) === now.rotation)
    const label = kept ? before : { x: round(center[0]), y: round(center[1]), rotation: now.rotation, size: now.size }
    return {
      ...rest, x: round(comp.x), y: round(comp.y), rotation: ((Math.round(comp.rotation * 10) / 10 % 360) + 360) % 360,
      ...(side === 'bottom' ? { side, because: rest.because ?? '用户手工放到底面' } : {}),
      ...(label ? { label } : {}),
    }
  })
  const pads = board.pads.filter(pad => pad.net !== '')
  const count = new Map()
  for (const { id } of pads) count.set(id, (count.get(id) ?? 0) + 1)
  // 线头正好在焊盘中心的写成“位号.焊盘号”，器件以后挪了，看得出哪些线要重接
  const point = (net, layer, xy) => pads.find(pad => pad.net === net && (pad.layer === 12 || pad.layer === layer) && count.get(pad.id) === 1 && near([pad.x, pad.y], xy))?.id ?? xy.map(round)
  const tracks = chains(board.tracks).map(({ net, layer, width, points }) => ({ net, layer, width, points: points.map(xy => point(net, layer, xy)).filter((item, i, all) => i === 0 || JSON.stringify(item) !== JSON.stringify(all[i - 1])) })).filter(track => track.points.length > 1)
  const left = [...texts]
  const take = (match) => { const index = left.findIndex(match); return index < 0 ? undefined : left.splice(index, 1)[0] }
  const wanted = (plan.texts ?? []).map(item => ({ item, found: take(text => text.text === item.text.trim() && near([text.x, text.y], [item.x, item.y], 0.6)) }))
  const written = wanted.flatMap(({ item, found }) => {
    const text = found ?? take(other => other.text === item.text.trim())
    return text === undefined ? [] : [found && (item.rotation ?? 0) === text.rotation && item.size === text.size ? item : { ...item, x: round(text.x), y: round(text.y), rotation: text.rotation, size: text.size }]
  })
  return {
    ...plan,
    components,
    ...(plan.texts ? { texts: written } : {}),
    tracks,
    vias: board.vias.map(({ net, x, y, hole, diameter }) => ({ net, x: round(x), y: round(y), hole, diameter })),
    pours: board.pours.map(({ net, layer }) => ({ net, layer })),
  }
}

/** 写不回计划的原因，都写得回去时是空数组。before、now 是 board-state.js 的样子，problems 是展开新计划时报的。 */
export function unadoptable(before, now, board, copper, problems) {
  const loose = copper.lines.filter(line => [1, 2, 15, 16].includes(line.layer) && line.net === '').length
  const fresh = (key, same) => (before === undefined ? [] : now[key].filter(item => !before[key].some(old => same(old, item))))
  const pours = fresh('pours', (a, b) => a.net === b.net && a.layer === b.layer && a.shape === b.shape)
  const regions = fresh('regions', (a, b) => a.layer === b.layer && a.at.every((value, i) => Math.abs(value - b.at[i]) <= 1))
  return [
    ...(copper.arcs > 0 ? [`有 ${copper.arcs} 段圆弧走线`] : []),
    ...(loose > 0 ? [`有 ${loose} 段铜线没有网络`] : []),
    ...(pours.length > 0 ? [`${pours.map(({ net, layer }) => `第 ${layer} 层的 ${net} 覆铜`).join('、')}改过形状，程序只会铺整板`] : []),
    ...(regions.length > 0 ? [`多画了 ${regions.length} 块禁止区域`] : []),
    ...problems,
  ]
}

