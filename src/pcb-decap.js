// 去耦电容离芯片够不够近。电容可以和芯片同面，也可以放在板子的另一面。
//
// 程序分不清电源脚和接到电源的使能、复位脚，所以按“芯片 + 电源网络”算，一颗合格就行，不逐脚要求。
// 同面（引脚和电容的电源焊盘有共同的铜层，通孔焊盘每层都有）：直线距离不超过 rules.decap。
// 没有同面的合格，才看另一面的，四条都满足才算：
//   1. 直线距离不超过 rules.decap；
//   2. 引脚到过孔加过孔到电容不超过 rules.decapPath；网络有内层平面时可以用两个过孔，平面上那段不算；
//   3. 电容的地脚、离这个电源脚最近的芯片地脚，rules.decapGround 以内都有接地过孔；
//   4. 开关电源芯片的输入端必须有同面的电容（降压芯片的高频回路不能穿过过孔），契约里用户同意的除外。
// 数字的依据：同面 200 mil 来自 TI SLVA959B；过孔路径 200 mil 是自己定的，比 Microchip 对换层电容的 250 mil 略严；
// 接地过孔 100 mil 是经验值；第 4 条来自 ROHM 60AN066E。距离都是直线，不是实际走线的长度。

const TOL = 0.15
const round = value => Math.round(value * 10) / 10
const nearest = pairs => pairs.reduce((best, pair) => (best === undefined || pair.distance < best.distance ? pair : best), undefined)
const least = values => values.reduce((best, value) => Math.min(best, value), Infinity)

/**
 * board、nets、rules 同 checkBoard。padToPoint(pad, x, y) 是焊盘边缘到一点的距离。
 * joined(pad, through, layer)：焊盘和过孔（或通孔焊盘）在 layer 这一层上有没有用铜连着。
 * waived：{位号: 约束编号}，用户同意输入电容放另一面的芯片。
 * 返回 [{kind, message}]：decap_far、decap_side、decap_loop 摆放时就能查；decap_via 要等布线之后。
 */
// 用户自己的原理图里，芯片也有叫 IC1 的，位号也有小写、带下划线的。只放宽到这里：CN1 是插座，不能当成电容。
const CHIP = /^(?:U|IC)[_-]?\d/iu
const CAP = /^C[_-]?\d/iu
const COIL = /^L[_-]?\d/iu

export function checkDecaps({ board, nets, rules, padToPoint, joined, waived = {} }) {
  const issues = []
  const power = net => nets[net]?.kind === 'power'
  const ground = net => nets[net]?.kind === 'ground' || nets[net]?.kind === 'analog_ground'
  const byRef = new Map()
  for (const pad of board.pads) byRef.set(pad.ref, [...(byRef.get(pad.ref) ?? []), pad])

  const caps = []
  const coils = []
  for (const [ref, pads] of byRef) {
    if (pads.length !== 2) continue
    if (COIL.test(ref)) coils.push(pads.map(pad => pad.net))
    if (!CAP.test(ref)) continue
    const hot = pads.find(pad => power(pad.net))
    const cold = pads.find(pad => ground(pad.net))
    if (hot !== undefined && cold !== undefined) caps.push({ ref, pad: hot, cold })
  }
  // 能把铜接到另一面的：过孔和镀铜的通孔焊盘。
  const throughs = [
    ...board.vias.map((via, index) => ({ net: via.net, x: via.x, y: via.y, via: index })),
    ...board.pads.filter(pad => pad.layer === 12 && pad.net !== '').map(pad => ({ net: pad.net, x: pad.x, y: pad.y, pad })),
  ]
  /** 焊盘在自己那一层上连着的过孔，带上焊盘边缘到孔中心的距离。 */
  const reach = pad => throughs.filter(item => item.net === pad.net && (item.pad === pad || joined(pad, item, pad.layer))).map(item => ({ item, gap: item.pad === pad ? 0 : Math.max(0, padToPoint(pad, item.x, item.y)) }))

  // 电容在另一面时，电源、地各差在哪一段。
  const route = ({ pin, cap }, grounds) => {
    const faults = []
    let excess = 0
    const miss = (value, limit, near, none) => {
      if (value <= limit + TOL) return
      excess += Number.isFinite(value) ? value - limit : 1e6
      faults.push(Number.isFinite(value) ? near(round(value)) : none)
    }
    const fromPin = reach(pin)
    const fromCap = reach(cap.pad)
    const plane = board.pours.some(pour => pour.net === pin.net && pour.layer > 2)
    const shared = least(fromPin.flatMap(({ item, gap }) => fromCap.filter(other => other.item === item).map(other => gap + other.gap)))
    const split = plane ? least(fromPin.map(({ gap }) => gap)) + least(fromCap.map(({ gap }) => gap)) : Infinity
    miss(Math.min(shared, split), rules.decapPath,
      value => `${pin.id} 经过孔到 ${cap.pad.id} 一共 ${value} mil，超过 ${rules.decapPath} mil，过孔往这两个焊盘挪近`,
      `${pin.id} 和 ${cap.pad.id} 没有用过孔连起来（过孔要在两面各有线或覆铜接到这两个焊盘）`)
    miss(least(reach(cap.cold).map(({ gap }) => gap)), rules.decapGround,
      value => `${cap.cold.id} 离最近的接地过孔 ${value} mil，超过 ${rules.decapGround} mil`,
      `${cap.cold.id} 旁边没有接上的接地过孔`)
    // 芯片没有地焊盘时不查这一半。
    const own = nearest(grounds.map(pad => ({ pad, distance: Math.hypot(pad.x - pin.x, pad.y - pin.y) })))?.pad
    if (own !== undefined) {
      miss(least(reach(own).map(({ gap }) => gap)), rules.decapGround,
        value => `芯片的地脚 ${own.id} 离最近的接地过孔 ${value} mil，超过 ${rules.decapGround} mil`,
        `芯片的地脚 ${own.id} 旁边没有接上的接地过孔`)
    }
    return { cap, faults, excess }
  }

  for (const [ref, pads] of byRef) {
    if (!CHIP.test(ref)) continue
    const own = new Set(pads.map(pad => pad.net))
    // 有个脚和一颗两脚电感接在同一个信号网络上（开关节点），就当成开关电源芯片。
    const switching = coils.filter(ends => ends.some(net => net !== '' && !power(net) && !ground(net) && own.has(net)))
    const output = new Set(switching.flat())
    const grounds = pads.filter(pad => ground(pad.net))
    for (const net of new Set(pads.filter(pad => power(pad.net)).map(pad => pad.net))) {
      const pairs = caps.filter(cap => cap.pad.net === net).flatMap(cap => pads.filter(pin => pin.net === net).map(pin => ({
        cap,
        pin,
        distance: Math.hypot(pin.x - cap.pad.x, pin.y - cap.pad.y),
        same: pin.layer === 12 || cap.pad.layer === 12 || pin.layer === cap.pad.layer,
      })))
      if (pairs.length === 0) continue
      const close = pairs.filter(pair => pair.distance <= rules.decap + TOL)
      const beside = close.filter(pair => pair.same)
      if (beside.length > 0) {
        // 开关电源的输入电容，地这一头也要近：高频电流从电容流进芯片，再从芯片的地脚流回电容，两头都近环才小。
        if (switching.length === 0 || output.has(net) || grounds.length === 0) continue
        const back = nearest(beside.map(({ cap }) => ({ cap, ...nearest(grounds.map(pin => ({ pin, distance: Math.hypot(pin.x - cap.cold.x, pin.y - cap.cold.y) }))) })))
        if (back.distance > rules.decap + TOL) issues.push({ kind: 'decap_loop', message: `${ref} 是开关电源芯片，输入电容 ${back.cap.ref} 的电源脚够近，地却离芯片的地脚 ${back.pin.id} 有 ${round(back.distance)} mil，超过 ${rules.decap} mil，高频回路太大。把电容转个方向或挪一挪，让两个焊盘都靠近 ${ref} 的电源脚和地脚` })
        continue
      }
      if (close.length === 0) {
        const best = nearest(pairs)
        issues.push({ kind: 'decap_far', message: `${ref} 的电源 ${net}：最近的去耦电容 ${best.cap.ref} 离 ${best.pin.id} 有 ${Math.round(best.distance * 1000) / 1000} mil，超过 ${rules.decap} mil（约 ${Math.round(rules.decap * 0.254) / 10} mm）。把电容挪到电源脚旁边，电源先经过电容再进引脚` })
        continue
      }
      if (switching.length > 0 && !output.has(net) && waived[ref.toUpperCase()] === undefined) {
        issues.push({ kind: 'decap_side', message: `${ref} 是开关电源芯片，它的电源 ${net} 只在另一面有电容（${[...new Set(close.map(pair => pair.cap.ref))].join('、')}）：至少一颗要和 ${ref} 放同一面、离引脚 ${rules.decap} mil 以内，高频电流不能绕过过孔。外壳让这一面实在放不下时，停下来告诉用户原因，用户同意后用 contract revise 记一条“${ref} 的输入电容可以放另一面”（mechanical，role 写 relax，来源 user）` })
        continue
      }
      const routes = close.map(pair => route(pair, grounds)).sort((a, b) => a.excess - b.excess)
      if (routes[0].faults.length > 0) issues.push({ kind: 'decap_via', message: `${ref} 的电源 ${net}：去耦电容 ${routes[0].cap.ref} 在另一面，${routes[0].faults.join('；')}` })
    }
  }
  return issues
}
