// 改版、同步原理图之后，上一版的摆放和走线哪些还能用：给 Agent 当起点，只改受影响的部分。
// 按焊盘比，不看改版的原因：一个焊盘还在原来的位置、原来的网络上，接它的线就还能用。

const TOL = 0.6 // mil，和画板后核对焊盘位置用的一样
const inOrder = (a, b) => a.localeCompare(b, 'en', { numeric: true })

/** 摆好的板上每个网络有哪些焊盘、在哪：{网络: [[位号.焊盘号, x, y, 层], ...]}。画板时存进 wish/pcb.json，下一版拿它比。 */
export function netPads(board) {
  const out = {}
  for (const { id, net, x, y, layer } of board.pads) if (net !== '') (out[net] ??= []).push([id, Math.round(x * 100) / 100, Math.round(y * 100) / 100, layer])
  for (const list of Object.values(out)) list.sort((a, b) => inOrder(a[0], b[0]) || a[1] - b[1] || a[2] - b[2])
  return out
}

const samePad = (a, b) => a[0] === b[0] && a[3] === b[3] && Math.abs(a[1] - b[1]) <= TOL && Math.abs(a[2] - b[2]) <= TOL

const AUTO_NET = /^\$\d+N\d+$/u

/**
 * 编辑器给没命名的网络自动编号（$1N85），换个工程、重画一次原理图就会变。交回的走线里写着旧编号的，
 * 按它接的焊盘换成现在的名字：一个编号接到的焊盘现在都在同一个自动编号的网络上才换，说不准的不动，照旧报出来。
 */
export function renameAutoNets(routing, parts) {
  const netAt = new Map(Object.values(parts).flatMap(part => part.pads.map(pad => [`${part.ref}.${pad.number}`, pad.net])))
  const found = new Map()
  for (const track of Array.isArray(routing.tracks) ? routing.tracks : []) {
    const { net, points } = track ?? {}
    if (!AUTO_NET.test(net) || !Array.isArray(points)) continue
    for (const point of points) if (netAt.has(point)) found.set(net, (found.get(net) ?? new Set()).add(netAt.get(point)))
  }
  const names = new Map([...found].filter(([, now]) => now.size === 1).map(([old, now]) => [old, [...now][0]]).filter(([, now]) => AUTO_NET.test(now)))
  // 两个旧编号不能并成一个网络；换成的名字别处还在用、又说不准那是哪个的，也不换
  const used = [...['tracks', 'vias', 'pours'].flatMap(key => (Array.isArray(routing[key]) ? routing[key].map(item => item?.net) : [])), ...Object.keys(routing.currents ?? {})]
  const taken = [...names.values(), ...new Set(used.filter(net => !names.has(net)))]
  for (const [old, now] of [...names]) if (taken.filter(name => name === now).length > 1) names.delete(old)
  const rename = name => names.get(name) ?? name
  const list = items => (Array.isArray(items) ? items.map(item => (names.has(item?.net) ? { ...item, net: rename(item.net) } : item)) : items)
  return {
    ...routing,
    ...Object.fromEntries(['tracks', 'vias', 'pours'].filter(key => routing[key] !== undefined).map(key => [key, list(routing[key])])),
    ...(routing.currents !== null && typeof routing.currents === 'object' && !Array.isArray(routing.currents) ? { currents: Object.fromEntries(Object.entries(routing.currents).map(([net, value]) => [rename(net), value])) } : {}),
  }
}

/** 上一版的摆放：去掉已经没有的器件，列出新增的。placement 是上一版的 {board, components, texts}。 */
export function priorPlacement({ board, components = [], ...rest }, parts) {
  const has = ref => parts[ref] !== undefined
  const known = new Set(components.map(item => item.ref))
  const added = Object.keys(parts).filter(ref => !known.has(ref)).sort(inOrder)
  const removed = [...known].filter(ref => !has(ref)).sort(inOrder)
  return {
    board: board && { ...board, ...(board.overhang ? { overhang: board.overhang.filter(has) } : {}), ...(board.fixed ? { fixed: board.fixed.filter(item => has(item.ref)) } : {}) },
    components: components.filter(item => has(item.ref)),
    ...rest,
    ...(added.length > 0 ? { added } : {}),
    ...(removed.length > 0 ? { removed } : {}),
  }
}

/**
 * 上一版的走线：接的焊盘都没动的照用。old 是上一版的 {tracks, vias, pours, keepouts, currents}，before、now 是两版的 netPads。
 * 有变化时另带 redo：open 是要重新接的焊盘 {网络: [位号.焊盘号]}，tracks 是接在动过的焊盘上、不能照用的旧走线。
 */
export function priorRouting(old, before, now) {
  // 自动命名的网络会改名：共有的焊盘最多的那个就是它现在的名字。
  const netOf = new Map(Object.entries(now).flatMap(([net, pads]) => pads.map(pad => [pad[0], net])))
  const names = new Map()
  for (const [net, pads] of Object.entries(before)) {
    if (now[net] !== undefined && pads.some(pad => netOf.get(pad[0]) === net)) { names.set(net, net); continue }
    const votes = new Map()
    for (const [id] of pads) if (netOf.has(id)) votes.set(netOf.get(id), (votes.get(netOf.get(id)) ?? 0) + 1)
    const best = [...votes].sort((a, b) => b[1] - a[1])[0]
    // 原来的名字还在的是另一个网络，不能并进去。
    if (best !== undefined && before[best[0]] === undefined) names.set(net, best[0])
  }

  const open = {}
  const moved = new Map() // 旧网络 → 动过的旧焊盘
  const kept = new Set()
  for (const [net, pads] of Object.entries(before)) {
    const left = [...(now[names.get(net)] ?? [])]
    for (const pad of pads) {
      const index = left.findIndex(item => samePad(item, pad))
      if (index >= 0) kept.add(`${names.get(net)}|${left.splice(index, 1)[0].join('|')}`)
      else moved.set(net, [...(moved.get(net) ?? []), pad])
    }
  }
  for (const [net, pads] of Object.entries(now)) {
    const fresh = [...new Set(pads.filter(pad => !kept.has(`${net}|${pad.join('|')}`)).map(pad => pad[0]))]
    if (fresh.length > 0 && pads.length > 1) open[net] = fresh
  }

  const at = (point, [id, x, y]) => (typeof point === 'string' ? point === id : Math.abs(point[0] - x) <= 1 && Math.abs(point[1] - y) <= 1)
  const touches = (net, point) => (moved.get(net) ?? []).some(pad => at(point, pad))
  const tracks = []
  const loose = []
  for (const track of old.tracks ?? []) {
    const net = names.get(track.net)
    if (net === undefined || track.points.some(point => touches(track.net, point))) loose.push(track)
    else tracks.push({ ...track, net })
  }
  // 拆掉的线原来串着别的焊盘：那头没有别的线接着了，也要重新接。
  for (const track of loose) {
    const net = names.get(track.net)
    if (net === undefined || now[net].length < 2) continue
    for (const pad of now[net]) {
      if (!track.points.some(point => at(point, pad)) || tracks.some(item => item.net === net && item.points.some(point => at(point, pad)))) continue
      open[net] = [...new Set([...(open[net] ?? []), pad[0]])].sort(inOrder)
    }
  }
  const renamed = list => list.filter(item => names.has(item.net)).map(item => ({ ...item, net: names.get(item.net) }))
  const changed = Object.keys(open).length > 0 || loose.length > 0
  return {
    ...old,
    tracks,
    ...(old.vias ? { vias: renamed(old.vias) } : {}),
    ...(old.pours ? { pours: renamed(old.pours) } : {}),
    ...(old.currents ? { currents: Object.fromEntries(Object.entries(old.currents).filter(([net]) => names.has(net)).map(([net, value]) => [names.get(net), value])) } : {}),
    ...(changed ? { redo: { open, tracks: loose, note: 'open 是要重新接的焊盘（新增的、挪过的、换了网络的，和原来靠它们串着的）；这里的 tracks 是原来接在动过的焊盘上的走线，只供参考。外面的 tracks、vias 没受影响，照用；拆掉旧走线后剩下的断头、多余的过孔要一起清掉，新器件压到旧走线的要绕开' } } : {}),
  }
}
