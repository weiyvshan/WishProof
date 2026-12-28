// 电源网络里只供小电流的支路：反馈取样、使能上拉、分压检测这类，末端只接着大电阻。
// 整条电源网络都按满电流加宽的话，几十微安的取样线也会画成几十 mil 宽，贴着反馈脚走，反而坏事。
const TOL = 0.2
const OHMS = /^(\d+(?:\.\d+)?)\s*([kKM]?)\s*(?:Ω|ohms?|R)?$/u
const INFIX = /^(\d+)([RkKM])(\d+)$/u // 4K7、1R5
const SCALE = { '': 1, R: 1, k: 1e3, K: 1e3, M: 1e6 }
const LIGHT = 1000 // Ω。40 V 以内流过它不超过 40 mA，最细的走线也够

/** 阻值写法换成欧姆；读不懂的返回 undefined（小写 m 是毫，不认）。 */
export function ohms(text) {
  const value = String(text ?? '').trim()
  const plain = OHMS.exec(value)
  if (plain) return Number(plain[1]) * SCALE[plain[2]]
  const infix = INFIX.exec(value)
  return infix ? Number(`${infix[1]}.${infix[3]}`) * SCALE[infix[2]] : undefined
}

/** 原理图里 1 kΩ 以上的电阻的位号。只看电阻自己的取值，读不到取值的当作要走大电流。 */
export const lightRefs = components => new Set((components ?? []).filter(({ ref, value }) => /^R[_-]?\d/iu.test(ref) && ohms(value) >= LIGHT).map(({ ref }) => ref))

const spot = (track, x, y) => {
  const [dx, dy] = [track.x2 - track.x1, track.y2 - track.y1]
  const square = dx * dx + dy * dy
  const t = square === 0 ? 0 : Math.max(0, Math.min(1, ((x - track.x1) * dx + (y - track.y1) * dy) / square))
  return Math.hypot(x - track.x1 - t * dx, y - track.y1 - t * dy) <= TOL ? t : undefined
}

/**
 * 这一段走线是不是只供小电流：把它拿掉，一头连着的铜里只有 light 里的电阻，别的都在另一头。
 * 绕成环的（拿掉以后两头还连着）、一头什么都没接的，都不算。
 */
export function isLightBranch(board, index, light) {
  const cut = board.tracks[index]
  const { net } = cut
  // 同一个网络的铜：走线、过孔、焊盘、覆铜。覆铜接到哪里都算要走大电流。
  const tracks = board.tracks.filter(track => track.net === net && track !== cut)
  const vias = board.vias.filter(via => via.net === net)
  const pads = board.pads.filter(pad => pad.net === net)
  const poured = new Set(board.pours.filter(pour => pour.net === net).map(pour => pour.layer))
  const on = (pad, layer) => pad.layer === 12 || pad.layer === layer
  if (poured.has(cut.layer)) return false
  const near = (track, x, y) => spot(track, x, y) !== undefined
  const meet = (a, b) => a.layer === b.layer && [[a, b], [b, a]].some(([p, q]) => near(p, q.x1, q.y1) || near(p, q.x2, q.y2))
  const nextTo = item => (item.width !== undefined && item.x1 !== undefined
    ? [...tracks.filter(other => other !== item && meet(item, other)), ...vias.filter(via => near(item, via.x, via.y)), ...pads.filter(pad => on(pad, item.layer) && near(item, pad.x, pad.y))]
    : tracks.filter(track => (item.ref === undefined || on(item, track.layer)) && near(track, item.x, item.y)))
  /** 从 start 出发能走到的铜里，有没有要走大电流的。 */
  const heavy = (start) => {
    const seen = new Set([start])
    for (const item of seen) {
      if (item.ref !== undefined && !light.has(item.ref)) return true
      if (item.x1 !== undefined ? poured.has(item.layer) : item.ref === undefined ? poured.size > 0 : [...poured].some(layer => on(item, layer))) return true
      for (const other of nextTo(item)) seen.add(other)
    }
    return false
  }
  // 每样挨着它的铜，挨在哪个位置（0 是一头，1 是另一头）。
  const touching = []
  for (const track of tracks) {
    if (track.layer !== cut.layer) continue
    const where = [spot(cut, track.x1, track.y1), spot(cut, track.x2, track.y2)].filter(t => t !== undefined)
    if (near(track, cut.x1, cut.y1)) where.push(0)
    if (near(track, cut.x2, cut.y2)) where.push(1)
    for (const t of new Set(where)) touching.push([t, track])
  }
  for (const item of [...vias, ...pads.filter(pad => on(pad, cut.layer))]) { const t = spot(cut, item.x, item.y); if (t !== undefined) touching.push([t, item]) }
  const loaded = touching.filter(([, item]) => heavy(item)).map(([t]) => t)
  const idle = touching.filter(([, item]) => !heavy(item)).map(([t]) => t)
  const all = (list, test) => list.every(test)
  return idle.length > 0 && (all(loaded, t => t < 0.001) ? idle.some(t => t > 0.999) : all(loaded, t => t > 0.999) && idle.some(t => t < 0.001))
}
