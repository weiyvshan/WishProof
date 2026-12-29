// PCB 阶段的两个闸门。做法来自 nxtos-hardware 的 lceda-pcb-design 技能：不用自动布线，
// 路径由 Agent 规划，程序在写入之前预检，分批写入，写完再查。
// drc：分三步要数据：板型 → 摆放（板框、每个器件的位置、朝向和位号丝印）→ 布线（走线、过孔、覆铜）。
//      摆放先单独核对并固定，程序据此给出每个焊盘的绝对坐标，Agent 照着布线，不用自己换算。
//      也收一次交齐的整份计划。程序在本地核对器件干涉、走线几何、间距和连通，不符合的退回；
//      通过才写进编辑器，保存后跑编辑器 DRC。
// geometry：从编辑器读回板上实际的图元，再做一遍本地检查（断头线、锐角、直角、未布通飞线）。
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EdaError } from '../eda.js'
import { filmMode, recordTake } from '../film.js'
import { readJson, writeWish } from '../json-file.js'
import { toBoard, toParts } from '../eda-pcb.js'
import { colorBox, countColors, cropPng, mirrorPng } from '../png-crop.js'
import { SIDE_TEXT, assignPorts, checkFixed, compareHoles, fixedPlaces, holeKeepouts, holePads, mechanicalBlock } from '../fixed.js'
import { boardOutline } from '../outline.js'
import { regionOf } from '../shape.js'
import { MM_PER_MIL } from '../manufacture.js'
import { LABEL_DEFAULT, PCB_RULES, PLACEMENT_KINDS, VIA_DEFAULT, labelLength, printedHeight, batches, checkBoard, copperLayers, issueKey, keepoutBoxes, planCurrents, resolvePlan, slotText, widthForCurrent } from '../pcb-check.js'
import { checkPours, forgivePours, predictPours } from '../pcb-pour.js'
import { lightRefs } from '../pcb-branch.js'
import { netPads, priorPlacement, priorRouting, renameAutoNets } from '../pcb-previous.js'
import { tidyTracks } from '../pcb-tidy.js'
import { hideWish, labelMaps } from '../label-map.js'
import { HIDE_FORMAT, readLayersItem } from '../make-value.js'
import { placeLabels } from '../label-place.js'
import { LAYER_FACE, LAYER_SIDE, SIDE_LAYER, boardSides, checkSides, missingZones } from '../sides.js'
import { boardChanges } from '../layout-read.js'
import { handEdits, boardState, markDrawing, readSaved, saveState, unsafeEdits } from '../board-state.js'
import { itemCurrents } from '../ledger.js'
import { assemblyNote, assemblyOf, placedRefs } from '../assembly.js'
import { moduleNotes, standardOnly } from '../module-use.js'
import { inferNetKind, saveProjectFile } from './schematic.js'

const SCHEMATIC_JSON = 'wish/schematic.json'
const PCB_JSON = 'wish/pcb.json'
const PARTS_JSON = 'wish/pcb-parts.json'
const PROFILE_JSON = 'wish/pcb-profile.json'
const PLACEMENT_JSON = 'wish/pcb-placement.json'

export const DEFAULT_GUIDE_PATH = fileURLToPath(new URL('../../skills/wishproof/pcb-layout.md', import.meta.url))
const GUIDE_HEADING = '## 布局布线规范'

/**
 * 布局布线规范：skills/wishproof/pcb-layout.md，或环境变量 WISHPROOF_PCB_GUIDE 指向的文件。
 * 取“布局布线规范”这个二级标题下面的全文，附在 drc 给 Agent 的说明里。文件读不到或没有这一节时抛错。
 */
export function loadPcbGuide(path = process.env.WISHPROOF_PCB_GUIDE || DEFAULT_GUIDE_PATH) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    throw new Error(`读不到 PCB 布局布线规范 ${path}`)
  }
  const start = text.indexOf(GUIDE_HEADING)
  if (start < 0) throw new Error(`PCB 布局布线规范 ${path} 里没有“${GUIDE_HEADING}”一节`)
  const rest = text.slice(start + GUIDE_HEADING.length)
  const end = rest.search(/^## /mu)
  return (end < 0 ? rest : rest.slice(0, end)).trim()
}

// 电路类型：板上有这类电路才下发对应的要求。判定只看原理图和封装，依据写在 because 里。
const NET_NAMES = (nets) => Object.entries(nets).flatMap(([name, net]) => [name, net.schematic].filter(Boolean))
const FEATURES = [
  { key: 'typec', title: 'Type-C 接口', describe: '板上有 Type-C 座（只取电也算）', find: ({ parts }) => parts.filter(part => /USB|TYPE-?C/iu.test(part.footprint ?? '')).map(part => `${part.ref}（${part.footprint}）`) },
  { key: 'usb_data', title: 'USB 数据线', impedance: true, describe: '板上接了 USB 的 D+、D− 数据线（Type-C 只取电、数据脚悬空的不算）', find: ({ names }) => names.filter(name => /^(USB_?)?D[+\-PMN]$|^USB_?D[PMN]$/iu.test(name)) },
  { key: 'can', title: 'CAN 总线', impedance: true, describe: '板上有 CANH、CANL 总线', find: ({ names }) => names.filter(name => /^CAN_?[HL]$/iu.test(name)) },
  { key: 'rf', title: '射频和天线', impedance: true, describe: '板上有射频走线或天线（板载天线、天线座、射频模块的天线脚）', find: ({ parts, names }) => [...parts.filter(part => /^(ANT|AE)\d/u.test(part.ref)).map(part => part.ref), ...names.filter(name => /^(ANT|RF)(_|$)/iu.test(name))] },
  { key: 'esd', title: 'ESD 保护器件', describe: '板上有 TVS、ESD 这类接口保护器件', find: ({ parts }) => parts.filter(part => /^(TVS|ESD)\d/u.test(part.ref)).map(part => part.ref) },
  { key: 'crystal', title: '晶振', describe: '板上有晶振或有源振荡器（芯片内置振荡器不算）', find: ({ parts }) => parts.filter(part => /^(Y|X|XTAL)\d/u.test(part.ref) || /XTAL|CRYSTAL|OSC/iu.test(part.footprint ?? '')).map(part => part.ref) },
  { key: 'switcher', title: '开关电源', describe: '板上有开关电源：降压、升压、电荷泵之外带电感的变换器（线性稳压、线性充电不算）', find: ({ parts }) => parts.filter(part => /^L\d/u.test(part.ref)).map(part => `${part.ref}（电感）`) },
  { key: 'thermal', title: '带散热焊盘的芯片', describe: '板上有芯片带底部散热焊盘（EP），或者有要靠铜皮散热的功率器件', find: ({ parts }) => parts.filter(part => /^U\d/u.test(part.ref) && part.pads.some(pad => pad.w * pad.h >= 2500)).map(part => part.ref) },
]

const PROFILE_TYPES = FEATURES.map(({ key, title, describe }) => ({ key, title, describe }))

// 由选定的电路类型拼出板型：名字、板上没有的类型、要提醒用户的事。
function assemble(features, layers = 2) {
  const board = layers === 4 ? '四层板' : '两层板'
  const has = new Set(features.map(feature => feature.key))
  const controlled = FEATURES.filter(feature => feature.impedance && has.has(feature.key)).map(feature => feature.title)
  return {
    name: `${controlled.length > 0 ? `含受控阻抗接口的${board}` : `低速${board}`}${features.length > 0 ? `（${features.map(feature => feature.title).join('、')}）` : '（只有通用电路）'}`,
    features,
    absent: FEATURES.filter(feature => !has.has(feature.key)).map(({ key, title }) => ({ key, title })),
    notes: controlled.length === 0
      ? []
      : layers === 4
        ? [`板上有${controlled.join('、')}，这类接口要求走线阻抗受控。四层板可以做：线宽、线距要按板厂的叠层算（嘉立创下单时选叠层，用它的阻抗计算工具），程序不核对阻抗。这个数没有出处时先告诉用户，不要自己取`]
        : [`板上有${controlled.join('、')}，这类接口要求走线阻抗受控，两层板做不了阻抗控制：先告诉用户，由用户决定改四层板还是接受不受控（低速率、走线很短时常见），不要自己决定`],
  }
}

/**
 * 程序按位号、封装名、网络名粗看出来的板型，只给 Agent 做参考：位号不规范的器件认不出来，
 * 带电感的滤波会被当成开关电源。板型由 Agent 判断（fixProfile），不用这个结果。
 */
export function boardProfile(parts, nets, layers = 2) {
  const context = { parts: Object.values(parts), names: NET_NAMES(nets) }
  const features = []
  for (const feature of FEATURES) {
    const found = [...new Set(feature.find(context))]
    if (found.length > 0) features.push({ key: feature.key, title: feature.title, because: found.slice(0, 6).join('、') })
  }
  return assemble(features, layers)
}

/**
 * 核对 Agent 交回的板型判断并整理成固定下来的样子。每一类都要写依据，依据里要提到板上的位号或网络名。
 * 返回 {profile, problems}。
 */
export function fixProfile(input, parts, nets, layers = 2) {
  const problems = []
  const features = []
  const words = [...Object.keys(parts), ...NET_NAMES(nets)].filter(word => !word.startsWith('$'))
  if (!Array.isArray(input?.features)) return { problems: ['profile.features 要写成数组；板上只有通用电路时写空数组'] }
  for (const [index, item] of input.features.entries()) {
    const type = FEATURES.find(feature => feature.key === item?.key)
    if (type === undefined) { problems.push(`profile.features[${index}] 的 key ${JSON.stringify(item?.key)} 不是认识的电路类型（${FEATURES.map(feature => feature.key).join('、')}）`); continue }
    if (features.some(feature => feature.key === type.key)) { problems.push(`${type.title}（${type.key}）写了两次`); continue }
    const because = typeof item.because === 'string' ? item.because.trim() : ''
    if (because === '' || !words.some(word => new RegExp(`(^|[^A-Za-z0-9_])${word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}([^A-Za-z0-9_]|$)`, 'u').test(because))) {
      problems.push(`${type.title}（${type.key}）的依据要写出板上的位号或网络名，说明为什么算这一类`)
      continue
    }
    features.push({ key: type.key, title: type.title, because })
  }
  if (problems.length > 0) return { problems }
  features.sort((a, b) => FEATURES.findIndex(feature => feature.key === a.key) - FEATURES.findIndex(feature => feature.key === b.key))
  return { profile: assemble(features, layers), problems }
}

export const PROFILE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['profile'],
  properties: {
    profile: {
      type: 'object',
      additionalProperties: false,
      required: ['features'],
      properties: {
        features: {
          type: 'array',
          description: '板上有的电路类型；只有通用电路时写空数组',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['key', 'because'],
            properties: { key: { type: 'string', enum: FEATURES.map(feature => feature.key) }, because: { type: 'string', minLength: 1, description: '依据：哪个位号、哪个网络，为什么算这一类' } },
          },
        },
      },
    },
  },
}

const PROFILE_INSTRUCTIONS = `布局之前先定板型：这块板上有哪几类电路。板型定下来之后，程序只下发适用的布局布线要求；板上没有的电路类型，它的要求不下发，免得把高速板、电源板的要求套到一块简单的板上。
以资深硬件工程师的身份，对照原理图的连接关系、器件型号和数据手册，按 types 逐类判断板上有没有，交回有的那几类，每一类写依据（哪个位号、哪个网络，为什么算）。
- 按电路实际的用途判断，不按位号和名字猜：Type-C 座只取电、数据脚没接的，不算 USB 数据线；电感用作滤波、不是变换器的，不算开关电源；芯片用内置振荡器的，不算晶振。
- 拿不准的问用户，不要为了保险多报：多报一类，就多一套用不上的要求。也不要漏报：漏了的那类要求不会下发。
- hints 是程序按位号、封装名和网络名粗看的结果，只供参考，可能漏也可能错。
- 交回之后板型就在这一版固定下来，记在 wish/pcb-profile.json；要改先 contract revise 开新版本再交。改版后器件和网络没变时板型自动沿用，变了会重新问。向用户汇报板型和依据。`

// 板型是照着这些东西判断的：器件、封装和网络变了，原来的判断就不算数。
const basisOf = (parts, nets) => createHash('sha256').update(JSON.stringify([Object.values(parts).map(part => [part.ref, part.lcsc, part.footprint]).sort(), Object.keys(nets).map(name => nets[name].schematic ?? name).sort()])).digest('hex').slice(0, 16)

/**
 * 按板型取规范里适用的条目。规范里标题写成“### [类型] 名称”的小节只在板上有这类电路时保留，
 * 其余小节是通用的，都保留。不给 profile 时全部保留。
 */
export function guideFor(guide, profile) {
  const has = new Set(profile?.features.map(feature => feature.key))
  return guide.split(/^(?=### )/mu).map((block) => {
    const tag = /^### \[([a-z_]+)\] /u.exec(block)
    if (tag === null) return block
    if (profile !== undefined && !has.has(tag[1])) return ''
    return block.replace(/^### \[[a-z_]+\] /u, '### ')
  }).join('').trim()
}

/**
 * 布局布线的说明。stage：placement（摆放）、routing（布线），省略时两步合在一起（整份计划一次交齐）。
 * 规范全文每一步都带上：规范文件可以整份换掉，程序不按标题去拆它。
 */
export function pcbInstructions(rules = PCB_RULES, guide = loadPcbGuide(), profile, stage, layers = 2) {
  const scope = profile === undefined ? '' : `
这块板的板型：${profile.name}。${profile.features.length > 0 ? `判定依据：${profile.features.map(feature => `${feature.title}——${feature.because}`).join('；')}。` : ''}
下面的规范只列了这块板适用的条目。${profile.absent.length > 0 ? `板上没有${profile.absent.map(feature => feature.title).join('、')}，这几类电路的要求已经略去，不要凭印象把它们套上来（例如给低速信号做等长、阻抗、禁止换层），简单的板按简单的做。` : ''}板型判定和你看到的电路不符时，先告诉用户，不要自己换一套要求。${profile.notes.length > 0 ? `\n注意：${profile.notes.join('；')}。` : ''}`
  const body = stage === 'placement'
    ? `${pcbIntro('placement', layers)}\n${pcbCoords(rules, 'placement', layers)}\n${pcbPlacement(rules)}`
    : stage === 'routing'
      ? `${pcbIntro('routing', layers)}\n${pcbCoords(rules, 'routing', layers)}\n${pcbRouting(rules, layers)}`
      : `${pcbIntro(undefined, layers)}\n${pcbCoords(rules, undefined, layers)}\n${pcbPlacement(rules)}\n${pcbRouting(rules, layers)}`
  return `${body}${scope}
下面是布局布线规范，${stage === 'routing' ? '布线时逐条照做（摆放的条目在上一步已经核对过），' : stage === 'placement' ? '摆放时照做其中布局和丝印的条目，布线的条目下一步用，摆放时就给走线留出通道；' : '布局布线时逐条照做，'}看截图时逐条复查。标“程序核对”的程序会查，其余的靠你把关：

${layers === 4 ? `${FOUR_LAYER_GUIDE}\n\n` : ''}${guideFor(guide, profile)}`
}

// 规范是按两层板写的；四层板时先讲清楚哪些条目要换个做法。
const FOUR_LAYER_GUIDE = `### 四层板怎么读下面的规范

这块板是四层板：顶层（1）和底层（2）走线，内层 1（15）整层铺地，内层 2（16）整层铺主电源，两个内层不走线。下面的规范是按两层板写的，碰到这几处按四层板的做法来：

1. 规范里说“底层的地”“接到底层”的地方，四层板指内层 1 的地平面：地焊盘旁边打一个 GND 过孔就接上了，不用拉线。
2. 电源同理：接在主电源上的焊盘旁边打一个过孔接到内层 2 的电源平面，不用在外层拉长电源线。稳压器的输入、输出和大电流的那一小段仍在外层用宽线或铜皮接，再打过孔下到平面。
3. 底层可以正常走信号线，不必只放短跳线；内层 1 的地是完整的，底层的线不会切断回流路径。
4. 顶层、底层要不要再铺地，看板子：铺了就按“地要连成片”的条目打过孔缝到内层 1。
5. 阻抗受控的线（USB、射频）走顶层，参考面是紧挨着的内层 1 地平面；线宽、线距按板厂叠层算，程序不核对。
6. 板载天线的净空区四层都不能有铜：在 keepouts 里写一块禁铺区把净空区框住，四层的覆铜都会在这里挖开。`

function pcbIntro(stage, layers = 2) {
  const boardName = layers === 4 ? '四层板' : '两层板'
  const common = '程序不替你摆放、不自动布线，只按你给的坐标画；画之前逐条预检，不符合的列在 rejected 里退回。只做到连通不算完成，下面的规则都要满足。'
  if (stage === 'placement') return `以资深硬件工程师的身份，给这块${boardName}做布局。分两步：这一步先摆放——板框、每个器件摆在哪、朝哪；位号丝印由程序放，你给它留出地方；程序核对摆放并固定下来，再给出每个焊盘的绝对坐标，下一步照着布线。${common}`
  if (stage === 'routing') return `以资深硬件工程师的身份，给这块${boardName}布线：每条线从哪个焊盘出发、在哪拐弯、走哪一层，过孔打在哪，怎么覆铜。摆放已经核对并固定（wish/pcb-placement.json），pads 是每个焊盘摆好之后的绝对坐标，照着用，不用自己换算。布线时发现摆放要改，就重新交 board 和 components（有丝印文字时连 texts 一起），摆放重新核对固定后再交走线。${common}`
  return `以资深硬件工程师的身份，给这块${boardName}做布局和布线：每个器件摆在哪、朝哪，每条线从哪个焊盘出发、在哪拐弯、走哪一层，过孔打在哪。${common}`
}

function pcbCoords(rules, stage, layers = 2) {
  const lines = ['坐标：', '- 单位 mil（1 mm = 39.37 mil）。板框左下角在原点，Y 轴向上；带 outline 时板框不是矩形，或板内有开槽，原点是外接矩形的左下角。']
  if (stage !== 'routing') {
    lines.push('- board 写 width、height，要等于契约里的板子尺寸（异形板写外接矩形的）。')
    lines.push('- parts 给出每个器件的封装：bbox 是旋转 0 时含丝印的外框 [minX, minY, maxX, maxY]，pads 是各焊盘相对器件原点的位置、宽高和网络。器件放在 (x, y)、逆时针旋转 rotation（0、90、180、270）后，焊盘的绝对坐标 = (x, y) + 旋转后的相对坐标：90 时 (px, py) → (−py, px)，180 时 → (−px, −py)，270 时 → (py, −px)。')
    lines.push('- 放在底面（side 写 bottom）的器件：坐标仍然按从顶面看，原点不变；封装先上下镜像再旋转，就是先把 (px, py) 换成 (px, −py)，再按上面的式子转。外框、定位孔、连接器的开口方向都这样换。贴片焊盘跟着到底层（2），通孔焊盘两面都有。')
  } else {
    lines.push('- pads 是每个焊盘的绝对坐标：id 是“位号.焊盘号”，x、y 是中心，w、h 是宽高，rot 是焊盘自身的转角，shape 是形状。components 是各器件外框的绝对位置 box [minX, minY, maxX, maxY]。有 slots 时是封装里槽孔、定位孔（板上挖空、没有铜的地方）的绝对位置。')
  }
  lines.push(layers === 4
    ? '- 层：1 是顶层，2 是底层，15 是内层 1，16 是内层 2。走线只写在 1、2 上；15、16 只铺整层平面。贴片焊盘只在器件所在的那一层；layer 为 12 的是通孔焊盘，每一层都能接。过孔都是通孔，四层都通。'
    : '- 层：1 是顶层，2 是底层。贴片焊盘只在器件所在的那一层；layer 为 12 的是通孔焊盘，两层都能接。')
  return lines.join('\n')
}

function pcbPlacement(rules) {
  return `布局：
- 有 assembly 时，里面是贴片下单对板子的要求（选哪一种、要不要拼板）：现在就告诉用户，用户定了怎么拼、要改外形的，先写进契约再摆。
- 有 module_notes 时，里面是所用模块的布局布线要求，位号已经换成这块板的，逐条做到；要改板子外形的先问用户、改契约。
- 先放位置由结构决定的器件：连接器、开关、指示灯放在板边、朝外；板边连接器的外框要伸出板框时把位号列进 board.overhang。
- 按功能块分区，跟着信号流向摆（电源输入 → 电源变换 → 主电路 → 输出），同一功能块的器件挨在一起。芯片的外围器件按数据手册的典型应用和 Layout 建议摆。
- 每个芯片电源脚的去耦电容紧贴这个引脚，小容量的最近。反馈、定时这类高阻节点的器件贴着芯片引脚，走线短。
- 同类器件方向一致、排列整齐。器件外框（bbox，含丝印）之间至少留 ${rules.body} mil，不能共用丝印线，斜对着的按直线距离算；焊盘离板边至少 ${rules.edge} mil。parts 里带 slots 的器件有定位孔，别的器件的焊盘离它至少 ${rules.slot} mil，要从旁边出线的焊盘给走线留出绕开它的通道。
- 要直连的两个焊盘先对齐（同一条水平线、竖直线或 45° 线上），再用直线连。器件之间给走线留出通道：两个焊盘之间要穿一条线，焊盘边到边至少要 ${rules.clearance * 2 + 10} mil（线宽 10 mil、两边各 ${rules.clearance} mil 间距）。
位号丝印（由程序放，components 里不用写 label；摆器件时要给位号留出地方）：
- 程序在每个器件的外框旁边找位置：离自己的外框不超过 ${rules.labelFar} mil、不比离别的器件更近，不压器件外框、焊盘、过孔的孔，不出板，位号之间不重叠。整板用一个主字号，最挤的地方统一用另一个小字号；${LABEL_DEFAULT.size} 印出来约 1 mm（嘉立创写的下限），器件挤得位号摆不整齐时整板缩小，最小 ${rules.labelSize}（约 ${printedHeight(rules.labelSize).toFixed(2)} mm）。位号尽量居中对着器件，附近同类器件放在同一侧；全板横写，只有横着放不下、或者一排会首尾挤成一串时才竖写。布线之后知道过孔在哪了，会再放一遍避开孔。
- 给位号留地方：每个器件至少有一侧空出一块。横写要深 ${rules.labelFull + 10} mil 左右、宽不小于 parts 的 label.length（字号 ${LABEL_DEFAULT.size} 时文字的长度）加 ${2 * rules.labelGap}；竖写反过来，深 label.length 加 10、宽 ${rules.labelFull + 2 * rules.labelGap}。走线上面可以放丝印，不用避开走线，过孔的孔要避开。
- 排成一排的器件（中心对齐、外框相距不超过 ${rules.labelRow} mil 的两脚贴片器件；方阵按挨得更紧的方向算），位号要放在同一侧并对齐，所以这一侧要整排都空出来。字号 ${LABEL_DEFAULT.size} 要放得下，相邻器件的中心距还得不小于最长的 label.length 加 ${rules.labelGap}（横写），或不小于 ${rules.labelFull + rules.labelGap}（竖写）：竖着并排的小电阻电容挤在一起时，字会缩小。外框大小差得多的（0402 和 0805）不要紧挨着排成一排，位号对不齐。
- 位号实在找不到地方时会退回，写明被什么挡着：挪开器件腾地方。板子塞满挪不开的，问用户要不要这些不印、另出位号图；没有用户同意不能不印。返回里说有位号缩小了的，想印清楚一些也是挪器件。
- 只有非要放在某个位置时才写 label：{x, y, rotation, size}。x、y 是文字框中心的绝对坐标；rotation 只用 0（横写）或 90（竖写，从下往上读）；字号 s 时文字长约 (length − ${LABEL_DEFAULT.stroke}) × s ÷ ${LABEL_DEFAULT.size} + ${LABEL_DEFAULT.stroke}。程序照写的放，按上面的规则核对，挪了器件要跟着改；同一排其余的位号会跟它对齐。
- 光靠位号看不出怎么接、怎么用的，在 texts 里加丝印文字：没有防反接的电源和电池插座标“+”“-”，按键标名字（RST、BOOT）。{text, x, y, rotation, size}，坐标、朝向、字号的写法和 label 一样，位置要自己定，只印在顶面；画之前按每个字约 0.6 倍字号估长度，画完按实际的文字框再查。这些字是给用的人看的，字号用 ${rules.labelFull}，放不下就挪器件，不要缩小。
- 芯片电源网络上的去耦电容，最近的一颗离芯片这个网络的焊盘不超过 ${rules.decap} mil。
正反面：
- sides.allowed 是契约允许放的面。只许放顶面时全部放顶面；放不下就停下来告诉用户，由用户选加大板子还是改成两面放，改了契约再继续，不要自己放到底面。
- 两面都可以放时，先放契约指定了面的器件，其余优先放顶面；顶面放不下，或者放底面明显更好（例如去耦电容正对着芯片的电源脚）时才放底面。放底面的器件写 side: "bottom"，并在 because 里写明契约哪一条要求的，或者为什么不放顶面。
- 同一面的器件才比外框间距，贴片器件可以正背面重叠；通孔脚会穿到另一面，另一面的器件外框要避开它。4 只以上通孔脚的连接器，背面整块留空（要在背面焊接和返修），契约写明可以放的除外（sides.backs）。sides.zones 是契约定的禁放区，写着哪一面就管哪一面，没写的两面都管。
- 底面的器件也有位号，同样由程序放，占的是底面的地方。自己写 label 时坐标按从顶面看，rotation 同样只用 0、90：字由编辑器镜像，从背面看是正的。
- 去耦电容放在芯片另一面时，除了直线距离，布线后还要查过孔：芯片电源脚经过孔到电容焊盘一共不超过 ${rules.decapPath} mil，电容和芯片的地脚 ${rules.decapGround} mil 以内都要有接地过孔。摆放时就在芯片的电源脚、地脚旁边给过孔留出位置。开关电源芯片的输入端至少一颗电容和芯片放同一面。`
}

function pcbRouting(rules, layers = 2) {
  const text = `布线：
- 有 module_notes 时，里面是所用模块的布局布线要求，位号已经换成这块板的，逐条做到；做不到的告诉用户。
- 顺序：关键信号（反馈、定时、复位）→ 电源 → 普通信号 → 最后覆铜。电流大于 1 A 的主干在布局时就留出通道。
- tracks 每条写 net、layer、width 和一串拐点 points。tracks、vias、pours、currents 里的网络名一律写 nets 的 name（编辑器里的名字，块内直连的是 $1N… 这样的自动名），schematic 只是原理图里的原名。点可以写 "位号.焊盘号"（如 "U1.4"，程序换成这个焊盘的中心）或 [x, y]。线头必须落在同网络的焊盘中心、过孔中心或另一段同网络走线上，不留断头。
- 只走 0°、45°、90° 方向。走线中间的拐弯用 45° 倒角，不留 90° 直角；任何两段线的夹角都不小于 90°。在焊盘、过孔上两条线垂直引出，以及 T 形接头不算拐弯。焊盘中心常不是整数，斜线的拐点照着焊盘坐标算：45° 时横、竖走的距离相等。
- 从细长焊盘（长宽比大于 1.15）出线：先沿焊盘长轴走出焊盘，再拐弯；拐点放在焊盘外。
- 线宽：信号线常用 10 mil，最细 ${rules.minWidth} mil；电源网络至少 ${rules.powerWidth} mil，并按电流核对（IPC-2221，1 oz 外层、温升 10 ℃：1 A 约需 ${Math.ceil(widthForCurrent(1))} mil，2 A 约需 ${Math.ceil(widthForCurrent(2))} mil）。引脚比要求的线宽还窄时，离焊盘中心 ${rules.neck} mil 以内可以收窄到焊盘的宽度，出来以后马上加宽或打过孔。currents 写出每个电源网络的最大电流和出处：{"网络": {"amps": 电流（A）, "from": "约束编号"}}，from 是契约里写着这个电流的那一条，程序会拿它和契约对。契约里没有这个数（用户没说，或者是你从数据手册、几路相加算出来的）：先向用户确认，用 contract upsert 记成一条 electrical 约束（取值里写上电流，如 520mA；加上 "scope":"drc"，表示只用于画板，不用重做前面的闸门），再引用它。不要自己取一个数。
- 不同网络的铜之间至少 ${rules.clearance} mil；走线、过孔离板边至少 ${rules.edge} mil，离槽孔（slots）至少 ${rules.slot} mil，哪个网络都一样，每一层都要让开。间距按铜的边算：线中心到焊盘边至少 ${rules.clearance} mil 加半个线宽。
- vias 写 net、x、y，默认孔径 ${VIA_DEFAULT.hole}、外径 ${VIA_DEFAULT.diameter} mil；自己写 hole、diameter 时孔径不小于 ${rules.viaHole}、单边环宽不小于 ${rules.viaRing} mil。过孔不打在焊盘上（不做塞孔时焊料会被孔吸走），打在焊盘外，用短线引回焊盘中心。每个过孔都要真的换层：至少两层各有走线或同网络覆铜接它。
- 去耦电容和芯片不在同一面时：电源脚和电容的电源焊盘各用短线接到同一个过孔（网络有内层平面时可以各接一个），两段加起来不超过 ${rules.decapPath} mil；电容的地脚、芯片离这个电源脚最近的地脚，${rules.decapGround} mil 以内各有一个接上的接地过孔，可以是同一个。底层的贴片焊盘走线写 layer 2。
- pours 写整板覆铜，每层最多一块。POUR_HOWTO两层板的做法：两层都铺 GND；底层以地为主，顶层走不通、要绕大圈时打两个过孔从底层短跳，不要为了保住底层的地让走线绕远；顶层的地焊盘靠顶层覆铜连通，被走线围住、覆铜进不去的地焊盘在旁边打一个 GND 过孔接到底层。
- keepouts 写禁铺区（没有就不写）：{"x1", "y1", "x2", "y2", "reason"}，矩形两个对角的坐标，reason 写为什么。禁铺区贯穿所有铜层：覆铜在这里挖开，里面不走线、不打过孔、不能有焊盘。板载天线的净空区按模组手册的尺寸写一块，天线朝板边放，净空区尽量贴着板边。加 "pour_only": true 时只挖覆铜，走线、过孔、焊盘照常，给温度传感器隔热用；里面的地焊盘接不到覆铜，要拉线到外面的 GND 过孔。
交回之后：程序把计划写进编辑器，保存，跑编辑器 DRC 和飞线检查，再按覆铜实际铺出来的样子查孤岛和细颈：顶层被走线切出来的地铜（约 ${Math.round(rules.pourIsland / 100) / 10} 千平方 mil 以上）里面要有 GND 过孔或通孔地焊盘接到底层；两大块地铜之间不能只靠约 ${rules.pourNeck} mil 以下的细铜条连着。覆铜进不去的同网络焊盘会被报成未连接：补过孔或直接拉线。`
  return text.replace('POUR_HOWTO', layers === 4 ? '四层板的做法：内层 1（15）铺 GND，内层 2（16）铺主电源（如 3V3），这两块必须有；顶层、底层按需要再铺 GND。地焊盘和主电源焊盘旁边各打一个过孔接到平面。下面是' : '')
}

const POINT = { anyOf: [{ type: 'string', description: '"位号.焊盘号"，取这个焊盘的中心' }, { type: 'array', minItems: 2, maxItems: 2, items: { type: 'number' } }] }

export const PCB_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['board', 'components', 'tracks'],
  properties: {
    board: {
      type: 'object',
      additionalProperties: false,
      required: ['width', 'height'],
      properties: {
        width: { type: 'number', description: '板宽，mil' },
        height: { type: 'number', description: '板高，mil' },
        overhang: { type: 'array', items: { type: 'string' }, description: '外框允许伸出板框的板边连接器位号' },
        fixed: {
          type: 'array',
          description: '契约里固定了位置或指定了放哪面的器件，各是哪一个',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['constraint', 'ref', 'because'],
            properties: {
              constraint: { type: 'string', description: '契约里的约束编号，如 M3' },
              ref: { type: 'string', description: '器件位号' },
              opening: { type: 'string', enum: ['left', 'right', 'up', 'down'], description: '封装放在顶面、旋转 0 时开口（或操作面）朝哪边；契约只指定了放哪面、没说朝哪边时不用写' },
              because: { type: 'string', description: '开口方向的依据：手册封装图，或焊盘在哪一侧；只指定了面的写为什么是这个器件' },
            },
          },
        },
      },
    },
    components: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['ref', 'x', 'y'],
        properties: {
          ref: { type: 'string' },
          x: { type: 'number' },
          y: { type: 'number' },
          rotation: { type: 'integer', enum: [0, 90, 180, 270] },
          side: { type: 'string', enum: ['top', 'bottom'], description: '放在哪一面，缺省 top（顶面）' },
          because: { type: 'string', description: '放在底面时必须写：契约哪一条要求的，或者为什么不放顶面' },
          label: {
            type: 'object',
            additionalProperties: false,
            required: ['x', 'y'],
            properties: { x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'integer', enum: [0, 90] }, size: { type: 'number', description: `字号，缺省 ${LABEL_DEFAULT.size}` } },
            description: '位号丝印，不写就由程序放；非要放在某处时才写：x、y 是文字框的中心（板上的绝对坐标），rotation 0 横写、90 竖写（从下往上）',
          },
        },
      },
    },
    texts: {
      type: 'array',
      description: '自己加的顶层丝印文字：电池插座的 +、-，按键名，板名和版本',
      items: { type: 'object', additionalProperties: false, required: ['text', 'x', 'y'], properties: { text: { type: 'string', description: '只写一行' }, x: { type: 'number', description: '文字框中心' }, y: { type: 'number' }, rotation: { type: 'integer', enum: [0, 90] }, size: { type: 'number', description: `字号，缺省 ${LABEL_DEFAULT.size}` } } },
    },
    tracks: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['net', 'layer', 'width', 'points'],
        properties: { net: { type: 'string' }, layer: { type: 'integer', enum: [1, 2] }, width: { type: 'number' }, points: { type: 'array', minItems: 2, items: POINT } },
      },
    },
    vias: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['net', 'x', 'y'],
        properties: { net: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, hole: { type: 'number' }, diameter: { type: 'number' } },
      },
    },
    keepouts: {
      type: 'array',
      description: '禁铺区：贯穿所有铜层的矩形，里面不铺铜、不走线、不打过孔',
      items: { type: 'object', additionalProperties: false, required: ['x1', 'y1', 'x2', 'y2', 'reason'], properties: { x1: { type: 'number' }, y1: { type: 'number' }, x2: { type: 'number' }, y2: { type: 'number' }, reason: { type: 'string', description: '为什么这里不能有铜' }, pour_only: { type: 'boolean', description: '只挖覆铜，走线、过孔、焊盘照常；给温度传感器隔热用' } } },
    },
    pours: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['net', 'layer'], properties: { net: { type: 'string' }, layer: { type: 'integer', enum: [1, 2, 15, 16], description: '1 顶层、2 底层；四层板另有 15 内层 1、16 内层 2' } } },
    },
    currents: {
      type: 'object',
      description: '电源网络 → 最大电流和它在契约里的出处',
      additionalProperties: {
        type: 'object',
        additionalProperties: false,
        required: ['amps', 'from'],
        properties: { amps: { type: 'number', description: '最大电流（A）' }, from: { type: 'string', description: '契约里写着这个电流的约束编号，如 E3' } },
      },
    },
  },
}

/** 摆放这一步交的：板框和器件。 */
export const PLACEMENT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['board', 'components'],
  properties: { board: PCB_SCHEMA.properties.board, components: PCB_SCHEMA.properties.components, texts: PCB_SCHEMA.properties.texts },
}

/** 布线这一步交的：走线、过孔、覆铜、电流。摆放用已固定的那份。 */
export const ROUTING_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['tracks'],
  properties: { tracks: PCB_SCHEMA.properties.tracks, vias: PCB_SCHEMA.properties.vias, pours: PCB_SCHEMA.properties.pours, keepouts: PCB_SCHEMA.properties.keepouts, currents: PCB_SCHEMA.properties.currents },
}

const PLACEMENT_KEYS = ['board', 'components', 'texts']
const ROUTING_KEYS = ['tracks', 'vias', 'pours', 'keepouts', 'currents']
/** 两份丝印文字合在一起，内容和位置都一样的只留一条。 */
const mergeTexts = (...lists) => [...new Map(lists.flat().map(({ text, x, y }) => [JSON.stringify([text.trim(), x, y]), { text: text.trim(), x, y }])).values()]
const pick = (plan, keys) => Object.fromEntries(keys.filter(key => plan?.[key] !== undefined).map(key => [key, plan[key]]))
const withoutLabel = drop => plan => (Array.isArray(plan?.components) ? { ...plan, components: plan.components.map((item) => {
  if (!drop(item?.label)) return item
  const { label, ...rest } = item
  return rest
}) } : plan)
// 程序放的位号不算计划的内容，每次重新放：收到计划、给 Agent 看上一版时都去掉。
const withoutAuto = withoutLabel(label => label === null || label?.auto === true)
/** 把程序放好的位号写进计划，带 auto，存档和导出时看得到画的是什么。 */
const withAuto = (plan, board) => {
  const auto = new Map([...(board.labels ?? []).filter(label => label.auto).map(({ ref, x, y, rotation, size }) => [ref, { x, y, rotation, size, auto: true }]), ...[...(board.labelsHidden ?? [])].map(ref => [ref, { hidden: true, auto: true }])])
  return { ...plan, components: plan.components.map(item => (auto.has(item.ref) ? { ...item, label: auto.get(item.ref) } : item)) }
}
/** 程序放位号的结果：放了几个，哪些放不下 1 mm 高的字。 */
/** 不印的里面，挪开过孔就印得下的。 */
const viaNote = (board) => {
  const list = [...(board.labelsHiddenByVia ?? [])]
  return list.length === 0 ? '' : `；其中 ${list.slice(0, 6).map(([ref, vias]) => `${ref} 是被 ${vias} 的过孔占的`).join('，')}，挪开过孔就能印`
}
function autoLabelNote(board, rules, hide) {
  const auto = (board.labels ?? []).filter(label => label.auto)
  const hidden = [...(board.labelsHidden ?? [])]
  const left = hidden.length > 0 ? `${hidden.length} 个位号放不下，按契约 ${hide?.id} 不印：${hidden.slice(0, 20).join('、')}${hidden.length > 20 ? ' 等' : ''}${viaNote(board)}。画完另出位号图` : ''
  if (auto.length === 0) return left
  const small = auto.filter(label => label.size < rules.labelFull)
  const bySize = [...new Set(small.map(label => label.size))].sort((a, b) => b - a).map(size => [size, small.filter(label => label.size === size).map(label => label.ref)])
  const text = bySize.map(([size, refs]) => (refs.length === auto.length ? `全部用字号 ${size}` : `字号 ${size} 的有 ${refs.length} 个：${refs.slice(0, 12).join('、')}${refs.length > 12 ? ' 等' : ''}`)).join('；')
  return `程序放了 ${auto.length} 个位号丝印${small.length > 0 ? `，${text}。字号 ${rules.labelFull} 印出来才有 1 mm，用小了是为了放得下、排得整齐。想印清楚一些：成排的把器件间距拉开，其余的把旁边的器件或过孔挪开` : ''}${left ? `。${left}` : ''}`
}
/** 有位号放不下时，告诉 Agent 挪不开了还能怎么办：不印要用户同意。 */
function roomAdvice(issues, hide) {
  if (!issues.some(issue => issue.kind === 'label_no_room' && !issue.message.includes('挪开过孔就行'))) return []
  const now = [
    hide.id === undefined ? '' : `契约 ${hide.id} 已经同意了一部分，不包括这几个，要加就改那一条`,
    hide.unclear.length === 0 ? '' : `契约 ${hide.unclear.join('、')} 提到了位号不印，但写法程序认不准，当作没同意`,
  ].filter(Boolean).join('；')
  return [`位号放不下的，先挪器件腾地方。板子已经塞满、挪不开的，告诉用户是哪些，由用户选：加大板子、改成两面放，或者这些位号不印、另出一张标全位号的位号图。用户同意不印才能用 contract upsert 写进契约${now ? `（${now}）` : ''}：${HIDE_FORMAT}。写好后把摆放原样重交`]
}
/** 读回来只有程序放的位号有问题：文字的实际长度和估的不一样，重放一次就好。 */
const onlyAuto = (issues, board) => issues.every(issue => issue.kind.startsWith('label_')) && (board.labels ?? []).length > 0 && board.labels.every(label => label.auto)
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const STEP_BATCH = 8 // 逐步拍时每拍一张画多少条线

/** 契约里的板子尺寸（mechanical 类、取值形如 50x30mm），换成 mil；没有时返回 undefined。 */
export const boardSize = contract => boardOutline(contract).size

/**
 * 核对计划里的电流有没有出处：每个网络都要引用一条契约约束，数值和那条约束里写的电流一致。
 * board 是 resolvePlan 的结果。返回问题清单。
 */
export function currentProblems(board, contract) {
  const problems = []
  const ask = '先向用户确认这个电流，用 contract upsert 记成一条 electrical 约束（取值里写上电流，加上 "scope":"drc"，表示只用于画板），再引用它'
  for (const [net, amps] of Object.entries(board.currents ?? {})) {
    const from = board.currentFrom?.[net]
    if (from === undefined) { problems.push(`currents.${net} 没有写出处：写成 {"amps": ${amps}, "from": "约束编号"}，from 是契约里写着这个电流的那一条。契约里没有就${ask}，不要自己取数`); continue }
    const item = contract.items[from]
    if (item === undefined) { problems.push(`currents.${net} 引用的 ${from} 不在契约里`); continue }
    const stated = itemCurrents(item)
    if (stated.length === 0) problems.push(`currents.${net} 引用的 ${from}（${item.text}${item.value ? `：${item.value}` : ''}）里没有写电流。${ask}`)
    else if (!stated.some(value => Math.abs(value - amps) <= value * 0.01)) problems.push(`currents.${net} 写的 ${amps} A 和 ${from} 里的 ${stated.map(value => `${value} A`).join('、')} 对不上：照契约写；${item.scope === 'drc' ? `${from} 本身写错了的，用 contract revise 改它（affects 写 drc）；` : ''}这个网络的电流确实不同（比如几路相加），${ask}`)
  }
  // 标了只用于画板的，前面的闸门都没看过它：这里也没引用，就是写了一条谁都没核对的要求。
  const cited = new Set(Object.values(board.currentFrom ?? {}))
  for (const item of Object.values(contract.items)) {
    if (item.scope === 'drc' && !cited.has(item.id)) problems.push(`约束 ${item.id}（${item.text}）标了只用于画板（scope 为 drc），currents 里没有哪个网络引用它：是走线的电流就引用上；是整板的要求（输入能供多少、负载要多少）就用 contract revise 去掉 scope，让前面的闸门重做；已经用不上了，就用 contract revise 把它 remove（affects 写 drc）`)
  }
  return problems
}

/** 契约里的层数（role: layers）；没有时返回 undefined。 */
export function layerCount(contract) {
  const item = Object.values(contract.items).find(({ role }) => role === 'layers')
  return item && readLayersItem(item).layers
}

/**
 * 板上的网络：名字以编辑器里的为准（块内直连的网络在编辑器里是自动命名的），
 * 画法（电源、地、信号）按原理图连接关系里同一个引脚所在的网络来定。
 */
export function boardNets(parts, circuit) {
  const byPin = new Map()
  for (const net of circuit?.nets ?? []) for (const pin of net.pins) byPin.set(pin, net)
  const nets = {}
  for (const part of Object.values(parts)) {
    for (const pad of part.pads) {
      if (pad.net === '') continue
      const source = byPin.get(`${part.ref}.${pad.number}`)
      nets[pad.net] ??= { kind: source?.kind ?? inferNetKind(source?.name ?? pad.net), ...(source && source.name !== pad.net ? { schematic: source.name } : {}), pads: [] }
      nets[pad.net].pads.push(`${part.ref}.${pad.number}`)
    }
  }
  return nets
}

/** 原理图由用户提供时：板子是从副本现在的原理图导进来的，和读好、核对过的那份不一样就不能画。返回零条或一条说明。 */
function copyChanged(schematic, parts) {
  const changes = boardChanges(schematic.circuit, parts, schematic.board_footprints)
  return changes.length > 0 ? [`副本里的原理图和读的时候不一样了，有 ${changes.length} 处：${changes.slice(0, 5).join('；')}。告诉用户，由他定：要照新的原理图更新板子，就运行 wishproof layout，只重做受影响的部分；不要这些改动，就在副本里撤销、保存后再来`] : []
}

/**
 * 封装是从板上摆好的器件反算的，编辑器给的焊盘坐标只有 0.1 mil 的精度，同一个封装在不同位置、朝向下
 * 反算出来会差 0.1 mil。Agent 是照着这些数算坐标的，所以第一次读到的记下来，之后只要每个焊盘都
 * 差在 0.15 mil 以内就沿用记下的；差得多说明封装真的换了，用新的。外框变了（焊盘没变）只换外框。
 */
export function steady(parts, cached = {}) {
  const out = {}
  for (const [ref, part] of Object.entries(parts)) {
    const old = cached[ref]
    const same = old !== undefined && old.footprint === part.footprint && old.pads.length === part.pads.length && part.pads.every((pad, index) => {
      const before = old.pads[index]
      return before.number === pad.number && before.shape === pad.shape && Math.abs(before.x - pad.x) <= 0.15 && Math.abs(before.y - pad.y) <= 0.15 && Math.abs(before.w - pad.w) <= 0.15 && Math.abs(before.h - pad.h) <= 0.15
    })
    // 外框单独比：焊盘没动、只改了封装的丝印（线宽、标记）时外框也会变，位号离谁近是按外框算的，要用新读到的。
    const sameBox = same && Array.isArray(old.bbox) && old.bbox.length === part.bbox.length && part.bbox.every((value, index) => Math.abs(value - old.bbox[index]) <= 0.15)
    out[ref] = same
      ? { ...old, ...(sameBox ? {} : { bbox: part.bbox }), lcsc: part.lcsc, pads: old.pads.map((before, index) => ({ ...before, net: part.pads[index].net })), slots: part.slots, slotsUnknown: part.slotsUnknown, ...(part.label ? { label: part.label } : {}) }
      // 位号设成不印以后在编辑器里量不到大小：同一个封装的，用上次量的。
      : part.label === undefined && old?.label !== undefined ? { ...part, label: old.label } : part
  }
  return out
}

const brief = part => ({
  ref: part.ref,
  lcsc: part.lcsc,
  footprint: part.footprint,
  bbox: part.bbox,
  pads: part.pads.map(({ number, net, layer, x, y, rot, shape, w, h }) => ({ number, net, layer, x, y, ...(rot ? { rot } : {}), shape, w, h })),
  // 封装里不带铜的定位孔、槽孔：圆是 {x, y, r}，其余是 {points}。
  ...(part.slots?.length > 0 ? { slots: part.slots } : {}),
  // 位号丝印在默认字号下的长度（沿文字方向，含笔画）。
  ...(part.label ? { label: { text: part.label.text, length: labelLength(part.label, LABEL_DEFAULT.size) } } : {}),
})

// exact：契约里有固定坐标时长宽不能对调，不然坐标就对不上了。
function sizeProblem(plan, size, exact = false) {
  if (size === undefined) return undefined
  const fits = (w, h) => Math.abs(plan.board.width - w) <= 1 && Math.abs(plan.board.height - h) <= 1
  if (fits(size.width, size.height) || (!exact && fits(size.height, size.width))) return undefined
  return `板框 ${plan.board.width} × ${plan.board.height} mil 不等于契约 ${size.id} 的 ${size.text}（${Math.round(size.width * 10) / 10} × ${Math.round(size.height * 10) / 10} mil）${exact ? '；契约里写了坐标或形状，长宽不能对调' : ''}`
}

// 槽孔读不到的器件没法查，结果里照实写出来，不当成没有问题。
const unknownSlots = board => (board.slotsUnknown?.length > 0 ? `。${board.slotsUnknown.join('、')} 的封装读不到槽孔，铜到槽孔的间距没有在本地查，以编辑器 DRC 为准` : '')

const hasCoordinates = ({ holes, ports }, sides) => holes.length > 0 || sides.zones.length > 0 || ports.some(port => port.along !== undefined || port.front !== undefined)

// 结果里写明固定位置各核对了什么。
function fixedSummary({ holes, ports }, plan) {
  // 有朝向的是固定了位置的连接器，没有的只指定了放哪面
  const matched = located => ports.filter(port => (port.facing !== undefined) === located).map(port => `${port.constraint} 对应 ${plan.board.fixed?.find(entry => entry.constraint === port.constraint)?.ref}`)
  const [located, sided] = [matched(true), matched(false)]
  const plated = holes.filter(hole => hole.plated).length
  return `${holes.length > 0 ? `、${holes.length} 个安装孔${plated > 0 ? `（${plated} 个镀铜、接网络）` : ''}` : ''}${located.length > 0 ? `、固定位置的连接器（${located.join('，')}）` : ''}${sided.length > 0 ? `、点名放哪面的器件（${sided.join('，')}）` : ''}`
}

// 随说明下发的异形板框：坐标换成 mil。
function shapeHint(shape) {
  if (shape === undefined) return {}
  return {
    outline: {
      note: '契约定的板框和板内开槽，由程序画，不用写进计划。path 是一圈轮廓：起点、L 后面是直线的各个端点、ARC 后面是转角（度，正为逆时针）和终点。器件、焊盘、走线、过孔都要在轮廓里面，离它和离开槽都按离板边算；开槽上方可以有器件本体，不能有铜。覆铜照样写整板，编辑器会沿轮廓和开槽让开',
      path: shape.outer,
      ...(shape.cutouts.length > 0 ? { cutouts: shape.cutouts } : {}),
    },
  }
}

// 随说明下发的固定位置：坐标换成 mil。
function fixedHint({ holes, ports }, mounts) {
  if (holes.length + ports.length === 0) return {}
  return {
    fixed: {
      note: '契约定死的位置，不能动。安装孔由程序画，不用写进计划；避让半径以内不放器件；不镀铜的孔，这个圈里也不铺铜、不走线、不打过孔。带 pad 的是镀铜的孔，当成一个焊盘：同网络的覆铜会自己接上，哪层都没有同网络覆铜时要拉线，走线的点写 pad.id。连接器在 board.fixed 里写明是哪个器件；along 是沿板边方向的中心（外框的中心），front 是端面（外框朝外那条边）；带 side 的要放在那一面',
      ...(holes.length > 0 ? { holes: holes.map(({ id, number, x, y, diameter, zone, clearLayer }) => { const pad = mounts.find(item => item.ref === number); return { id, x, y, diameter, zone, ...(clearLayer ? { only: `避让圈只管${LAYER_FACE[clearLayer]}` } : {}), ...(pad ? { pad: { id: pad.id, net: pad.net, diameter: pad.w } } : {}) } }) } : {}),
      ...(ports.length > 0 ? { ports: ports.map(({ constraint, text, facing, layer, along, front }) => ({ constraint, text, ...(facing !== undefined ? { facing: `朝${SIDE_TEXT[facing]}` } : {}), ...(layer !== undefined ? { side: LAYER_SIDE[layer] } : {}), ...(along !== undefined ? { [facing === 'left' || facing === 'right' ? 'along_y' : 'along_x']: Math.round(along * 10) / 10 } : {}), ...(front !== undefined ? { [facing === 'left' || facing === 'right' ? 'front_x' : 'front_y']: Math.round(front * 10) / 10 } : {}) })) } : {}),
    },
  }
}

// 随说明下发的正反面要求。
const sidesHint = ({ allowed, from, zones, waived, backs }) => ({
  sides: {
    allowed: allowed.map(layer => LAYER_SIDE[layer]),
    from: from ?? '契约没写元件放哪面，按只放顶面算',
    ...(zones.length > 0 ? { zones: zones.map(({ id, layer, box, circle }) => ({ id, side: layer ? LAYER_SIDE[layer] : 'both', ...(circle ? { circle } : { box }) })) } : {}),
    ...(Object.keys(waived).length > 0 ? { waived: Object.entries(waived).map(([ref, id]) => `${ref} 的输入电容可以放另一面（契约 ${id}）`) } : {}),
    ...(Object.keys(backs).length > 0 ? { backs: Object.entries(backs).map(([ref, id]) => `${ref} 背面可以放元件（契约 ${id}）`) } : {}),
  },
})

/** 有文字印出来不到 1 mm 时照实写：放不下缩小了字号的，下单前要让用户知道。 */
function smallText(board, rules) {
  const small = [...(board.labels ?? []), ...(board.texts ?? [])].filter(item => item.size < rules.labelFull)
  if (small.length === 0) return ''
  const names = small.map(item => `${item.text ?? item.ref}（${item.size}）`)
  return `。${small.length} 处丝印文字印出来不到 1 mm（${names.slice(0, 12).join('、')}${names.length > 12 ? ' 等' : ''}，括号里是字号），最小约 ${printedHeight(Math.min(...small.map(item => item.size))).toFixed(2)} mm，低于嘉立创写的下限，可能看不清，下单前告诉用户`
}

// 结果里写明底面放了哪些、为什么。
function sidesSummary(board, plan, { waived }) {
  const bottom = board.comps.filter(comp => comp.layer === 2)
  if (bottom.length === 0) return ''
  const why = new Map((plan.components ?? []).map(item => [item.ref, item.because]))
  return `。底面有 ${bottom.length} 个器件：${bottom.slice(0, 12).map(({ ref }) => `${ref}（${why.get(ref) ?? '没写理由'}）`).join('、')}${bottom.length > 12 ? ' 等' : ''}${Object.entries(waived).map(([ref, id]) => `；${ref} 的输入电容按契约 ${id} 可以放另一面`).join('')}`
}

/**
 * 顶面、底面各一张截图：核对截到的确实是那一面（这一面的铜的颜色要比另一面多），底面的左右镜像，存成 wish/pcb-r<版本>-top.png、-bottom.png。
 * 编辑器刷新得慢，截错、截不到都有可能：不对的不存，返回存下的 {top?, bottom?}。
 */
async function saveSides(projectDir, revision, sides, board) {
  const saved = {}
  const zoom = `wish/pcb-r${revision}-zoom`
  await rm(join(projectDir, zoom), { recursive: true, force: true }) // 同一版重画过的，旧图对不上了
  for (const [index, name] of ['top', 'bottom'].entries()) {
    if (typeof sides?.[name] !== 'string') continue
    const png = Buffer.from(sides[name], 'base64')
    const colors = sides.colors ?? []
    const counts = colors.length === 2 && colors.every(color => /^#[0-9a-f]{6}/iu.test(color ?? '')) ? countColors(png, colors) : undefined
    if (counts === undefined || counts[index] <= counts[1 - index]) continue
    saved[name] = `wish/pcb-r${revision}-${name}.png`
    await writeFile(join(projectDir, saved[name]), name === 'bottom' ? mirrorPng(png) : png)
    // 按板框裁成几块，看走线用：整板一张图缩小了看，几 mil 的小弯看不出来。
    const box = colorBox(png, sides.outline)
    for (const [i, part] of (box ? zoomTiles(board, box) : []).entries()) {
      await mkdir(join(projectDir, zoom), { recursive: true })
      const image = cropPng(png, part)
      await writeFile(join(projectDir, zoom, `${name}-${i + 1}.png`), name === 'bottom' ? mirrorPng(image) : image)
      saved.zoom = zoom
    }
  }
  return saved
}

export const describe = violation => `${violation.errorType}${violation.obj1Type ? `（${violation.obj1Type}${violation.obj2Type ? ` 与 ${violation.obj2Type}` : ''}）` : ''}${violation.position ? ` 在 (${Math.round(violation.position.x)}, ${Math.round(violation.position.y)})` : ''}`

/**
 * 从编辑器读回的板再查一遍（覆铜的填充另查）。drc 画完就查，geometry 重新读一次再查，用的是同一套：
 * 编辑器存下的图元和计划不完全一样（会合并、拆开走线），在 drc 这一步发现，改了计划就能重交；
 * 等 drc 登记通过之后才由 geometry 发现，就只能开新版本了。
 * actual：{components, copper, ratlines}。返回 {board, keepouts, issues}。
 */
export function readBack(actual, { plan, contract, schematic, light, rules, oldTexts = [], accepted = [] }) {
  const places = fixedPlaces(contract, rules)
  const keepouts = [...keepoutBoxes(plan), ...holeKeepouts(places.holes, plan.board)]
  const { size, shape } = boardOutline(contract)
  const sides = boardSides(contract, size)
  const board = toBoard(actual, { overhang: plan.board?.overhang ?? [], keepouts, shape, texts: plan.texts ?? [] })
  board.currents = planCurrents(plan)
  board.labelsHidden = new Set((plan.components ?? []).filter(item => item.label?.hidden).map(item => item.ref))
  const issues = []
  if (board.width === undefined) issues.push({ kind: 'no_outline', message: '板上没有板框（第 11 层没有折线）' })
  else {
    if (board.outlineProblem !== undefined) issues.push({ kind: 'outline_shape', message: `${board.outlineProblem}。间距和覆铜是按契约的板框核对的，对这块板不作数。契约没错的话，由用户在编辑器里删掉现在的板框和开槽并保存，再由程序重画；要改板框就改契约` })
    const wrongSize = sizeProblem({ board }, size, shape !== undefined || hasCoordinates(places, sides))
    if (wrongSize !== undefined) issues.push({ kind: 'board_size', message: wrongSize })
    const parts = Object.fromEntries(actual.components.map(component => [component.ref, { ref: component.ref, footprint: component.footprint, pads: component.pads }]))
    const nets = boardNets(parts, schematic?.circuit)
    if (schematic?.source === 'user') issues.push(...copyChanged(schematic, parts).map(message => ({ kind: 'copy_changed', message })))
    // 两脚器件翻不翻面，焊盘位置可能一样，要单独核对放在哪一面。放错面会引出一串断头线，所以先报这个。
    const planned = new Map((plan.components ?? []).map(item => [item.ref, SIDE_LAYER[item.side ?? 'top']]))
    for (const comp of board.comps) if (planned.has(comp.ref) && planned.get(comp.ref) !== comp.layer) issues.push({ kind: 'side_mismatch', message: `${comp.ref} 在编辑器里放在${LAYER_FACE[comp.layer]}，计划要放${LAYER_FACE[planned.get(comp.ref)]}` })
    issues.push(...checkBoard(board, { rules, nets, waived: sides.waived, light }))
    const mounts = holePads(places.holes, nets)
    const { assigned, problems } = assignPorts(plan, places.ports, toParts(actual.components))
    issues.push(...problems.map(message => ({ kind: 'port_unassigned', message })), ...mounts.problems.map(message => ({ kind: 'hole_net', message })), ...compareHoles(places.holes, board.holes, mounts.pads), ...checkFixed(board, { holes: places.holes, assigned }), ...checkSides(board, sides, assigned))
    if (board.textsMissing?.length > 0) issues.push({ kind: 'text_missing', message: `计划里的丝印文字${board.textsMissing.map(text => `“${text}”`).join('、')}在顶层丝印上没有，或位置不对` })
    const kept = oldTexts.filter(old => !(plan.texts ?? []).some(text => text.text.trim() === old.text && Math.abs(text.x - old.x) < 0.6 && Math.abs(text.y - old.y) < 0.6) && (actual.copper.texts ?? []).some(item => item.layer === 3 && item.text === old.text && Math.abs(item.x - old.x) < 0.6 && Math.abs(item.y - old.y) < 0.6))
    if (kept.length > 0) issues.push({ kind: 'text_stale', message: `上次画的丝印文字${kept.map(({ text, x, y }) => `“${text}”(${x}, ${y})`).join('、')}还留在板上，没有删掉` })
    if (board.zones !== undefined) issues.push(...missingZones(sides.zones, board.zones))
    // 计划里的每块禁铺区，编辑器里都要有一块盖住它的禁止覆铜区域。
    if (board.regions !== undefined) {
      for (const keepout of keepouts) {
        const covered = board.regions.some(region => region.box[0] <= keepout.box[0] + 3 && region.box[1] <= keepout.box[1] + 3 && region.box[2] >= keepout.box[2] - 3 && region.box[3] >= keepout.box[3] - 3)
        if (!covered) issues.push({ kind: 'keepout_missing', message: `计划里的禁铺区 ${keepout.id} [${keepout.box.join(', ')}] 在编辑器里没有对应的禁止区域` })
      }
    }
  }
  if (actual.copper.arcs > 0) issues.push({ kind: 'arc', message: `板上有 ${actual.copper.arcs} 段圆弧走线，本地检查不认圆弧，改成直线和 45° 倒角` })
  const known = new Set(accepted)
  return { board, keepouts, issues: issues.filter(issue => !known.has(issueKey(issue))) }
}

/**
 * drc 的开头：读原理图和契约，从编辑器（预检时用上次读到的）读封装，核对能不能画。
 * 返回 {blocked}，或后面几步共用的 {ctx}。
 */
async function openBoard({ editor, rules, projectDir, contract, check }) {
  const schematic = await readJson(projectDir, SCHEMATIC_JSON)
  if (schematic?.circuit === undefined) return { blocked: `缺 ${SCHEMATIC_JSON}，先过 erc 闸门画出原理图` }
  const layers = layerCount(contract)
  if (layers !== undefined && layers !== 2 && layers !== 4) return { blocked: `契约要求 ${layers} 层板，PCB 闸门目前只做两层板和四层板` }
  const block = mechanicalBlock(contract)
  if (block !== undefined) return { blocked: block.reason }
  const places = fixedPlaces(contract, rules)
  const hide = hideWish(contract) // 用户同意放不下的位号不印
  const layerTotal = layers ?? 2
  const stack = { layers: copperLayers(layerTotal) }
  const { size, shape } = boardOutline(contract)
  const sides = boardSides(contract, size)

  // 预检不碰编辑器：封装用上次读到的那份；从没读过时才去读。
  const cached = (await readJson(projectDir, PARTS_JSON))?.parts
  let parts
  let fromEditor = false
  // 加上槽孔检查之前存下的那份没有槽孔的数据，不能用它预检，当作没读过。
  const complete = cached !== undefined && Object.values(cached).every(part => part.slots !== undefined || part.slotsUnknown !== undefined)
  if (check && complete) parts = cached
  else {
    try {
      // 画板会删掉板上原来的板框和开槽。不是程序画过的、又和契约不一样的先停下，不替用户删；一开始就查，不等计划都交了才说。
      // 用户在编辑器里手工改过的，重画会盖掉：先停下来问。
      const saved = await readSaved(projectDir)
      const edits = unsafeEdits(saved, await editor.state(projectDir))
      if (edits.length > 0) return { blocked: `板子被手工改过，重画会盖掉这些改动，所以没有动它：${edits.join('；')}。告诉用户，由用户选：在他的版本上接着改，就先运行 wishproof recheck，查过没有错误会记成新的基准，再 run；不要这些改动，就运行 wishproof recheck --overwrite "<用户的原话>"，再 run。不要替用户选${saved?.drawing ? '。上次重画没有画完，这些也可能是那次留下的，请用户在编辑器里看一眼' : ''}` }
      const known = [...(shape ? [shape] : []), ...((await readJson(projectDir, PCB_JSON))?.shapes ?? [])]
      const drawn = await editor.outline(projectDir, known)
      if (drawn !== undefined) return { blocked: `编辑器里已经有一个板框，和契约的不一样，也不是程序画的：${drawn}。画板会把它删掉重画，所以没有动它。告诉用户，由用户选：不要这个板框，就在编辑器里删掉它和板内的开槽、保存后再运行；想要的就是这个形状，把它写进契约；要保留它，PCB 由用户自己画，用 contract gate 把 drc、geometry 都登记成 waived，note 写用户原话` }
      parts = await editor.footprints(projectDir)
    } catch (error) {
      if (error instanceof EdaError) return { blocked: `读封装时${error.message}` }
      throw error
    }
    parts = steady(parts, cached)
    fromEditor = true
  }
  // 副本被改过的那份不存，否则改回来以后预检还拿它比。
  const moved = schematic.source === 'user' ? copyChanged(schematic, parts) : []
  if (moved.length > 0) return { blocked: moved[0] }
  if (fromEditor) await writeWish(projectDir, 'pcb-parts.json', { parts })
  const unreadable = Object.values(parts).flatMap(part => part.problems ?? [])
  if (unreadable.length > 0) return { blocked: `有焊盘的形状程序读不懂，没法做间距检查：${unreadable.slice(0, 5).join('；')}` }
  const nets = boardNets(parts, schematic.circuit)
  const mounts = holePads(places.holes, nets)
  if (mounts.problems.length > 0) return { blocked: `${mounts.problems.join('；')}。原理图里有的网络：${Object.entries(nets).map(([name, net]) => net.schematic ?? name).slice(0, 30).join('、')}。告诉用户，用 contract revise 改这条约束，或者改原理图` }
  stack.mounts = mounts.pads
  const previous = await readJson(projectDir, PCB_JSON)
  return { ctx: { editor, rules, projectDir, contract, check, schematic, layerTotal, stack, size, shape, sides, places, hide, parts, nets, light: await smallLoads(projectDir, schematic), previous, accepted: new Set(previous?.hand?.accepted ?? []), basis: basisOf(parts, nets) } }
}

/** 按计划算出板子，补上契约定的安装孔（连同周围的禁铺区）和连接器，再一起检查。 */
function resolveBoard({ rules, parts, nets, light, stack, places, shape, sides, hide, accepted }, plan) {
  const { board, problems } = resolvePlan(plan, parts, nets, stack)
  const { assigned, problems: unassigned, notes } = assignPorts(plan, places.ports, parts)
  if (shape !== undefined) board.region = regionOf(shape)
  if (problems.length === 0) {
    board.keepouts.push(...holeKeepouts(places.holes, board))
    // 没写坐标的位号在这里放。布线之后再算一次：过孔的位置这时才知道。
    placeLabels(board, parts, { rules, holes: places.holes, hide })
  }
  return { board, notes, problems: [...problems, ...unassigned], inspect: () => [...checkBoard(board, { rules, nets, waived: sides.waived, light }), ...checkFixed(board, { holes: places.holes, assigned }), ...checkSides(board, sides, assigned)].filter(issue => !accepted.has(issueKey(issue))) }
}

/**
 * 第一步，定板型：Agent 判断，程序核对后固定在 wish/pcb-profile.json，规范只下发适用的条目。
 * 返回 {result}（要停下来），或 {profile, data, note}：data 是板型以外还没用的数据，note 说明这次刚固定。
 */
async function settleProfile({ projectDir, contract, check, parts, nets, basis, layerTotal }, given) {
  let data = given
  const stored = await readJson(projectDir, PROFILE_JSON)
  let fixed = stored?.basis === basis ? stored : undefined
  const needsProfile = rejected => ({
    needs: {
      stage: 'profile',
      instructions: PROFILE_INSTRUCTIONS,
      schema: PROFILE_SCHEMA,
      types: PROFILE_TYPES,
      hints: boardProfile(parts, nets, layerTotal).features,
      parts: Object.values(parts).map(part => ({ ref: part.ref, lcsc: part.lcsc, footprint: part.footprint, pads: part.pads.map(pad => `${pad.number}:${nets[pad.net]?.schematic ?? pad.net}`).join(' ') })),
      nets: Object.entries(nets).map(([name, net]) => ({ name, ...net })),
      ...(rejected !== undefined ? { rejected } : {}),
      ...(stored?.profile ? { previous: { revision: stored.revision, name: stored.profile.name, features: stored.profile.features, note: '器件或网络变了，上一版的板型不再沿用，重新判断' } } : {}),
      hint: '先定板型，再做布局。用 run 交回：{"data":{"drc":{"profile":{"features":[{"key":"typec","because":"J1 是 Type-C 座，只接了 VBUS、CC 和 GND"}]}}}}；板上只有通用电路时 features 写空数组',
    },
  })
  let justFixed = false
  if (check && data?.profile !== undefined) return { needs: { stage: 'profile', rejected: ['板型不做预检，直接用 run 交'] } }
  if (data?.profile !== undefined) {
    // 这一版里亲自定过的不能再改；从上一版沿用过来的可以重新判断一次（改版就是为了改板型时走这条路）。
    if (fixed !== undefined && fixed.revision === contract.revision && fixed.carried === undefined) {
      return { needs: { stage: 'profile', rejected: [`板型已在第 ${fixed.revision} 版固定为“${fixed.profile.name}”，不能在同一版里改。确实判断错了，告诉用户并用 contract revise 开新版本（affects 从 drc 起）再交`], profile: fixed.profile, hint: '板型不用再交，直接交布局布线计划' } }
    }
    const { profile: judged, problems } = fixProfile(data.profile, parts, nets, layerTotal)
    if (problems.length > 0) return needsProfile(problems)
    fixed = { revision: contract.revision, at: new Date().toISOString(), basis, profile: judged, hints: boardProfile(parts, nets, layerTotal).features }
    await writeWish(projectDir, 'pcb-profile.json', fixed)
    justFixed = true
    data = undefined
  }
  if (fixed === undefined) return needsProfile(data !== undefined ? ['还没有定板型：先交板型（profile），板型固定之后再交布局布线计划'] : undefined)
  if (fixed.revision !== contract.revision) {
    // 器件和网络没变，上一版的板型沿用到这一版。
    fixed = { ...fixed, revision: contract.revision, carried: fixed.carried ?? fixed.revision }
    await writeWish(projectDir, 'pcb-profile.json', fixed)
  }
  // 板型的名字和提醒跟层数有关：层数改了（两层改四层）就按现在的层数重新拼。
  const profile = assemble(fixed.profile.features, layerTotal)
  return { profile, data, note: justFixed ? `板型已固定为“${profile.name}”，记在 wish/pcb-profile.json。` : '' }
}

/** 贴片下单对板子的要求。会改板子外形、要拼板的，摆放之前就说（early）；摆好以后用 orderOf 按实际放在哪一面再算一次。 */
async function assemblyFor({ projectDir, contract, schematic, parts, layerTotal, size, shape, sides }) {
  const single = await standardOnly(projectDir, contract)
  const fitted = placedRefs(schematic.circuit)
  const assembly = (box, sides = {}) => assemblyOf({ width: box.width * MM_PER_MIL, height: box.height * MM_PER_MIL, layers: layerTotal, ...sides, footprints: Object.values(parts).filter(({ ref }) => fitted.has(ref)), standardOnly: single }, contract)
  const inMm = box => ({ width: box.width * MM_PER_MIL, height: box.height * MM_PER_MIL, ...(shape ? { region: regionOf(shape, MM_PER_MIL) } : {}) })
  // 还没摆，不知道会不会两面都放：契约许两面放的，把那样会怎样也先说。
  const early = (() => {
    if (!size) return ''
    const now = assemblyNote(assembly(size), inMm(size))
    const both = now === '' && sides.allowed.length > 1 ? assemblyNote(assembly(size, { top: 1, bottom: 1 }), inMm(size)) : ''
    return now || (both && `只放一面就没有特别要求；两面都放的话：${both}`)
  })()
  /** 摆好以后按实际放在哪一面再算一次。 */
  const orderOf = (laid) => {
    const count = layer => laid.comps.filter(comp => comp.layer === layer && fitted.has(comp.ref)).length
    const found = assembly(laid, { top: count(1), bottom: count(2) })
    return { problem: found.problem, note: assemblyNote(found, { ...inMm(laid), parts: laid.comps.map(comp => comp.box.map(value => value * MM_PER_MIL)) }) }
  }
  return { early, orderOf }
}

const netList = nets => Object.entries(nets).map(([name, net]) => ({ name, ...net }))

/** 要 Agent 交摆放。 */
function askPlacement({ rules, guide, profile, profileNote, layerTotal, size, shape, places, stack, sides, early, moduleHint, parts, nets, previous }, rejected) {
  const boardHint = size ? { board: { width: Math.round(size.width * 10) / 10, height: Math.round(size.height * 10) / 10, from: `${size.id} ${size.text}` } } : {}
  return {
    needs: {
      stage: 'placement',
      profile,
      instructions: pcbInstructions(rules, guide, profile, 'placement', layerTotal),
      schema: PLACEMENT_SCHEMA,
      ...boardHint,
      ...shapeHint(shape),
      ...fixedHint(places, stack.mounts),
      ...sidesHint(sides),
      ...(early ? { assembly: early } : {}),
      ...moduleHint,
      parts: Object.values(parts).map(brief),
      nets: netList(nets),
      ...(rejected !== undefined ? { rejected } : {}),
      ...(previous?.plan ? { previous: { revision: previous.revision, ...priorPlacement(pick(withoutAuto(previous.plan), PLACEMENT_KEYS), parts) } } : {}),
      hint: rejected !== undefined
        ? '被退回了：按 rejected 逐条改摆放，用 run 重新交回 board、components 和 texts（没有要加的文字时不写）：{"data":{"drc":{"board":{...},"components":[...],"texts":[...]}}}'
        : `${profileNote}先摆放：按 instructions 摆器件、放要加的丝印文字（位号由程序放），用 run 交回：{"data":{"drc":{"board":{...},"components":[...],"texts":[...]}}}。摆放核对通过后程序给出焊盘的绝对坐标，再交走线。有 previous 时是上一版，只改受影响的部分：added 是新增的器件，要摆进去；removed 是已经去掉的；其余的不动最好，走线才能接着用。里面写着 label 的是当时指定的位置，挪了器件就去掉`,
    },
  }
}

/** 要 Agent 布线。placed 是固定好的摆放，note 放在提示的开头。 */
function askRouting({ rules, guide, profile, layerTotal, shape, places, stack, moduleHint, orderOf, parts, nets, previous }, placed, rejected, note = '') {
  const resolved = resolvePlan(pick(placed, PLACEMENT_KEYS), parts, nets, stack).board
  const order = orderOf(resolved).note
  const prior = previous?.plan && previous.nets ? priorRouting(pick(previous.plan, ROUTING_KEYS), previous.nets, netPads(resolved)) : undefined
  return {
    needs: {
      stage: 'routing',
      profile,
      instructions: pcbInstructions(rules, guide, profile, 'routing', layerTotal),
      schema: ROUTING_SCHEMA,
      placement: { path: PLACEMENT_JSON, board: placed.board, ...(placed.texts?.length > 0 ? { texts: placed.texts } : {}) },
      ...shapeHint(shape),
      ...fixedHint(places, stack.mounts),
      ...(order ? { assembly: order } : {}),
      ...moduleHint,
      components: resolved.comps.map(comp => ({ ref: comp.ref, ...(comp.layer === 2 ? { side: 'bottom' } : {}), box: comp.box })),
      pads: resolved.pads.map(({ id, net, layer, x, y, rot, shape, w, h }) => ({ id, net, layer, x, y, ...(rot ? { rot } : {}), shape, w, h })),
      ...(resolved.slots.length > 0 ? { slots: resolved.slots.map(slot => ({ id: slot.id, at: slotText(slot) })) } : {}),
      nets: netList(nets),
      ...(rejected !== undefined ? { rejected } : {}),
      ...(prior !== undefined ? { previous: { revision: previous.revision, ...prior } } : {}),
      hint: rejected !== undefined
        ? '被退回了：按 rejected 逐条改走线，用 run 重新交回全部走线：{"data":{"drc":{"tracks":[...],"vias":[...],"pours":[...],"currents":{"网络":{"amps":0.5,"from":"E3"}}}}}。问题出在摆放上就重新交 board、components 和 texts'
        : `${note}摆放已固定（${PLACEMENT_JSON}），pads 是每个焊盘的绝对坐标。按 instructions 布线，用 run 交回：{"data":{"drc":{"tracks":[...],"vias":[...],"pours":[...],"currents":{"网络":{"amps":0.5,"from":"E3"}}}}}。${prior === undefined ? '' : prior.redo ? 'previous 是上一版里还能用的走线：照用，再按 previous.redo 接好动过的焊盘' : 'previous 是上一版的走线，焊盘都没动，只改受影响的部分'}`,
    },
  }
}

/** 第二步，摆放：单独核对，通过就固定在 wish/pcb-placement.json。返回 {needs}，或核对好的 {placement, note}；预检时只核对、不固定。 */
async function settlePlacement(ctx, data, before) {
  const { projectDir, contract, check, rules, places, sides, hide, size, shape, orderOf, basis, previous } = ctx
  // 摆放单独核对：只看器件、焊盘离板边、去耦和位号这些摆放定下来的东西。
  const placed = pick(withoutAuto(data), PLACEMENT_KEYS)
  // 摆放是整份替换的：漏写 texts 会把正负极这类文字悄悄去掉，所以要明说。
  const earlier = before?.texts ?? previous?.plan?.texts ?? []
  if (placed.texts === undefined && earlier.length > 0) return askPlacement(ctx, [`上一次有丝印文字${earlier.map(({ text }) => `“${text}”`).join('、')}，这次没有写 texts：要留就一起交（原来的是 ${JSON.stringify(earlier)}），不要了就写空数组`])
  const { board: laid, problems, inspect } = resolveBoard(ctx, placed)
  if (problems.length > 0) return askPlacement(ctx, problems)
  const wrongSize = sizeProblem(placed, size, shape !== undefined || hasCoordinates(places, sides))
  if (wrongSize !== undefined) return askPlacement(ctx, [wrongSize])
  const issues = inspect().filter(issue => PLACEMENT_KINDS.has(issue.kind))
  if (issues.length > 0) return askPlacement(ctx, [...issues.map(issue => issue.message), ...roomAdvice(issues, hide)])
  const order = orderOf(laid)
  if (order.problem) return askPlacement(ctx, [order.problem])
  // 字号写死在存下的摆放里：以后缺省值变了，已经定好的摆放不跟着变。
  const sized = item => ({ ...item, size: item.size ?? LABEL_DEFAULT.size })
  placed.components = placed.components.map(item => (item.label ? { ...item, label: sized(item.label) } : item))
  if (placed.texts) placed.texts = placed.texts.map(sized)
  const labelled = autoLabelNote(laid, rules, hide)
  const placement = { revision: contract.revision, basis, at: new Date().toISOString(), ...placed }
  if (!check) await writeWish(projectDir, 'pcb-placement.json', placement)
  return {
    placement,
    note: check
      ? `摆放没有问题：${laid.comps.length} 个器件。预检不固定摆放${labelled ? `。${labelled}` : ''}${order.note ? `。${order.note}` : ''}`
      : `摆放核对通过。${labelled ? `${labelled}。` : ''}`,
  }
}

const TIDY_NAME = 'pcb-tidy.json'
const GUESS_JSON = 'wish/pcb-pour-guess.json'
/** 走线能拉直很多时返回拉直后的 {data, before, after}，差不多直了的返回 undefined。拉直的结果过不了检查也当没有。 */
function tidier(ctx, data) {
  const { board } = resolveBoard(ctx, data)
  const { tracks, before, after } = tidyTracks(data.tracks, board, { rules: ctx.rules })
  if (before - after - (ctx.previous?.hand?.excess ?? 0) < Math.max(10, before * 0.1)) return undefined // 用户手工画的那些弯不算
  const again = resolveBoard(ctx, { ...data, tracks })
  return again.problems.length === 0 && again.inspect().length === 0 ? { data: { tracks }, before, after } : undefined
}

/** 只流过很小电流的电阻的位号。取值在原理图里，自己画图的工程在选型表里。 */
export async function smallLoads(projectDir, schematic) {
  const chosen = new Map(((await readJson(projectDir, 'wish/selection.json'))?.parts ?? []).map(part => [part.lcsc, part.value]))
  return lightRefs((schematic?.circuit?.components ?? []).map(item => ({ ref: item.ref, value: item.value ?? chosen.get(item.lcsc) })))
}

/** 第三步，布线：连同固定好的摆放一起核对。返回 {needs}、{checked}，或可以画的 {data, board, notes}。 */
async function settleRouting(ctx, placement, given) {
  const { contract, check, rules, places, sides, hide, size, shape, orderOf } = ctx
  const data = { ...pick(placement, PLACEMENT_KEYS), ...renameAutoNets(pick(given, ROUTING_KEYS), ctx.parts) }
  const { board, problems, notes, inspect } = resolveBoard(ctx, data)
  if (problems.length > 0) return askRouting(ctx, placement, problems)
  const unsourced = currentProblems(board, contract)
  if (unsourced.length > 0) return askRouting(ctx, placement, unsourced)
  // 摆放固定以后契约里还能补约束（板子尺寸、贴片用哪一种）：摆放是照补之前的契约核对的，这里再对一遍。
  const late = [sizeProblem(data, size, shape !== undefined || hasCoordinates(places, sides)), orderOf(board).problem].filter(Boolean)
  if (late.length > 0) return askPlacement(ctx, late)
  const issues = inspect()
  if (issues.length > 0) return askRouting(ctx, placement, [...issues.map(issue => issue.message), ...roomAdvice(issues, hide)])
  const tidied = tidier(ctx, data)
  if (tidied !== undefined) {
    await writeWish(ctx.projectDir, TIDY_NAME, { drc: { ...pick(given, ROUTING_KEYS), ...tidied.data } })
    return askRouting(ctx, placement, [`走线太碎：${tidied.before} 段里有 ${tidied.before - tidied.after} 段是多余的小弯，拉直以后只要 ${tidied.after} 段，头尾和过孔都不用动。多半是寻路脚本按格点走、焊盘中心又不在格点上留下的。拉直好的走线在 wish/${TIDY_NAME}（drc 这一项就能直接交），放大看过没问题就交它；也可以改自己的脚本`])
  }
  // 覆铜在本地先铺一遍。估出来的毛病退回一次；原样重交就照画，画完按真实的铜再查，估错了也不会卡住。
  const guessed = forgivePours(predictPours(board, { rules }), ctx.accepted)
  if (guessed.length > 0) {
    const digest = JSON.stringify(data)
    const told = (await readJson(ctx.projectDir, GUESS_JSON))?.digest
    if (check || told !== digest) {
      if (!check) await writeWish(ctx.projectDir, GUESS_JSON.slice('wish/'.length), { digest })
      return askRouting(ctx, placement, [...guessed.map(issue => issue.message), '上面几条覆铜的问题是画之前在本地估的，和编辑器实际铺出来的一般差不到 1 mil。改好再交；确信不是问题，用 run 把同一份原样再交一次，就会照画，画完按真实的铜再查'])
    }
  }
  if (check) return { checked: { stage: 'routing', note: `本地预检没有问题：${board.comps.length} 个器件、${board.tracks.length} 段走线、${board.vias.length} 个过孔、${board.pours.length} 块覆铜。覆铜的孤岛、细颈在本地估过；编辑器 DRC 要正式交了才查${unknownSlots(board)}${autoLabelNote(board, rules, hide) ? `。${autoLabelNote(board, rules, hide)}` : ''}` } }
  return { data, board, notes }
}

/** 板子在图里占 [left, top, wide, tall]，分成几块：每块约 1000 mil 见方，最多 3 × 3，从左上到右下一行一行排，边上各多带一点。 */
export function zoomTiles({ width, height }, [left, top, wide, tall]) {
  const [across, down] = [width, height].map(size => Math.max(1, Math.min(3, Math.round(size / 1000))))
  if (across * down === 1) return []
  const [w, h] = [wide / across, tall / down]
  return Array.from({ length: across * down }, (_, i) => [left + (i % across) * w - w * 0.03, top + Math.floor(i / across) * h - h * 0.03, w * 1.06, h * 1.06].map(Math.round))
}

/** 照核对过的计划画板、保存，返回闸门的结论。 */
async function drawBoard(ctx, { data: plan, board, notes }) {
  const { editor, rules, projectDir, contract, schematic, layerTotal, stack, shape, sides, places, profile, previous } = ctx
  const revision = contract.revision
  const data = withAuto(plan, board)
  const labels = new Map((board.labels ?? []).map(label => [label.ref, { x: label.x, y: label.y, rotation: label.rotation, size: label.size }]))
  for (const ref of board.labelsHidden ?? []) labels.set(ref, { hidden: true })
  // 板上可能还有的、程序以前画的文字。画到一半出错、没保存、超时，都说不清板上是哪一版，所以画之前先把这次的也记上，画成了才只留这次的。
  const planned = mergeTexts(board.texts ?? [])
  const oldTexts = mergeTexts(previous?.drawnTexts ?? previous?.plan?.texts ?? [])
  if (planned.length > 0) await writeWish(projectDir, 'pcb.json', { ...previous, drawnTexts: mergeTexts(oldTexts, planned) })
  // 逐步拍时一个功能块一个功能块地摆，走线分得细一些
  let film = filmMode()
  const blocks = film === 'full' ? schematic?.circuit?.blocks ?? [] : []
  const ordered = board.comps.map(comp => ({ comp, at: blocks.findIndex(({ refs }) => refs.includes(comp.ref)) })).map(({ comp, at }) => ({ comp, at, block: blocks[at]?.name })).sort((a, b) => a.at - b.at)
  // 板上有原理图功能块里没有的器件：逐步拍要清掉器件重新导入，会把它丢了，退回平时的拍法
  if (film === 'full' && ordered.some(({ at }) => at < 0)) film = true
  // 画了一半的不要：程序的窗口关掉就行，板上还是以前存好的那一版；用户的窗口要他自己关
  const leave = async () => (await editor.release?.() === 'user' ? '。画了一半的板还在用户的窗口里，没有保存：请他关掉那个窗口、选不保存，再运行' : '')
  await markDrawing(projectDir)
  let drawn
  try {
    drawn = await editor.draw(projectDir, {
      board: { width: board.width, height: board.height, inset: rules.edge, ...(shape ? { outline: shape.outer, cutouts: shape.cutouts.map(cutout => cutout.source) } : {}) },
      layers: layerTotal,
      holes: places.holes.map(({ number, x, y, diameter }) => { const pad = stack.mounts.find(item => item.ref === number); return { number, x, y, diameter, ...(pad ? { net: pad.net, pad: pad.w } : {}) } }),
      components: ordered.map(({ comp, block }) => ({
        ...(block ? { block } : {}),
        ref: comp.ref,
        x: comp.x,
        y: comp.y,
        rotation: comp.rotation,
        layer: comp.layer,
        pads: board.pads.filter(pad => pad.ref === comp.ref).map(pad => ({ number: pad.number, x: pad.x, y: pad.y, net: pad.net })),
        ...(labels.has(comp.ref) ? { label: labels.get(comp.ref) } : {}),
      })),
      batches: batches(board, film === 'full' ? STEP_BATCH : rules.batch),
      pours: board.pours,
      zones: sides.zones.map(({ layer, box, circle }) => ({ ...(layer ? { layer } : {}), box, ...(circle ? { circle } : {}) })),
      keepouts: board.keepouts.map(({ box, circle, pourOnly }) => ({ box, ...(circle ? { circle } : {}), ...(pourOnly ? { pourOnly } : {}) })),
      ...(board.texts ? { texts: board.texts.map(({ text, x, y, rotation, size }) => ({ text, x, y, rotation, size })) } : {}),
      // 上次画的文字要先删掉；用户自己加的不在里面。
      ...(oldTexts.length > 0 ? { oldTexts } : {}),
      ...(film ? { film } : {}),
    })
  } catch (error) {
    // 画了一半的不要：关掉窗口，板上还是以前存好的那一版
    if (error instanceof EdaError) return { blocked: `画 PCB 时${error.message}${await leave()}` }
    throw error
  }
  await writeWish(projectDir, 'pcb.json', {
    revision,
    at: new Date().toISOString(),
    ...(drawn.project ? { project: { uuid: drawn.project.projectUuid, name: drawn.project.projectName } } : {}),
    profile: { name: profile.name, features: profile.features },
    plan: data,
    nets: netPads(board),
    ...(previous?.hand ? { hand: previous.hand } : {}),
    // 程序画过的异形板框和开槽都记着：下次重画时认得出是自己画的，可以删。
    ...(shape || previous?.shapes ? { shapes: [...(shape ? [{ outer: shape.outer, cutouts: shape.cutouts }] : []), ...(previous?.shapes ?? []).filter(old => !shape || !sameJson(old, { outer: shape.outer, cutouts: shape.cutouts }))] } : {}),
    ...(oldTexts.length + planned.length > 0 ? { drawnTexts: drawn.error === undefined && drawn.saved === true ? planned : mergeTexts(oldTexts, planned) } : {}),
    written: { ...drawn.created, batches: drawn.batches },
    ...(drawn.timings ? { timings: drawn.timings } : {}),
  })
  const record = extra => recordTake(projectDir, { revision, subject: 'pcb', gate: 'drc', film: drawn.film, ...extra })
  const left = drawn.error !== undefined || drawn.saved !== true ? await leave() : ''
  if (drawn.error !== undefined) {
    await record({ error: drawn.error })
    return { status: 'fail', evidence: PCB_JSON, note: `画 PCB 中途出错：${drawn.error}${drawn.rolledBack ? '（出错的那一批已回滚）' : ''}。没有保存${left || '；重跑 run 会删掉板上的铜重画'}` }
  }
  if (drawn.saved !== true) {
    await record({ error: '保存失败' })
    return { status: 'fail', evidence: PCB_JSON, note: `板画好了，但保存失败${left || '；重跑 run 再画一次'}` }
  }
  if (drawn.components && drawn.copper) await saveState(projectDir, revision, drawn)
  return judgeBoard(ctx, { data, board, notes, drawn, oldTexts, record })
}

/** 画好、存好之后：留下截图和位号图，核对编辑器 DRC、飞线、覆铜和读回来的板。 */
async function judgeBoard({ rules, projectDir, contract, schematic, shape, sides, places, hide, light, previous }, { data, board, notes, drawn, oldTexts, record }) {
  const revision = contract.revision
  if (drawn.png) await writeFile(join(projectDir, 'wish', `pcb-r${revision}.png`), Buffer.from(drawn.png, 'base64'))
  const shots = await saveSides(projectDir, revision, drawn.sides, board)
  // 同一版重画、这次没截到的，不能留着上一次的让人去看；正被别的程序开着、删不掉的就算了
  for (const [name, taken] of [['', drawn.png], ['-top', shots.top], ['-bottom', shots.bottom]]) if (!taken) await rm(join(projectDir, 'wish', `pcb-r${revision}${name}.png`), { force: true }).catch(() => {})
  const shotText = `${shots.top ? `，只看顶面的是 ${shots.top}` : ''}${shots.bottom ? `，只看底面的是 ${shots.bottom}（已左右镜像，就是翻过板子看到的样子）` : ''}${shots.top && shots.bottom ? '' : `（${[shots.top ? '' : '顶面', shots.bottom ? '' : '底面'].filter(Boolean).join('、')}的单独截图这次没截到，看这张全图；底面的器件在全图里是暗的、反的）`}`
  const exported = await saveProjectFile(projectDir, revision, drawn)
  const maps = labelMaps(board)
  // 同一版重画过的，上一次的位号图和板子对不上了。
  for (const name of ['top', 'bottom']) await rm(join(projectDir, 'wish', `label-map-r${revision}-${name}.svg`), { force: true })
  for (const { name, svg } of maps) await writeWish(projectDir, `label-map-r${revision}-${name}.svg`, svg)
  const mapText = maps.length > 0 ? `。${board.labelsHidden.size} 个位号放不下，按契约 ${hide?.id} 没有印：${[...board.labelsHidden].join('、')}${viaNote(board)}。位号图在 ${maps.map(({ name }) => `wish/label-map-r${revision}-${name}.svg`).join('、')}，每个器件都标了位号，焊接、维修时对着看，告诉用户` : ''

  // 覆铜实际铺成什么样只有重建之后才知道，孤岛和细颈在这里查。
  const back = drawn.components && drawn.copper ? readBack(drawn, { plan: data, contract, schematic, light, rules, oldTexts, accepted: previous?.hand?.accepted }) : undefined
  const filled = back?.board
  const poured = filled ? forgivePours(checkPours(filled, { rules }), previous?.hand?.accepted) : []
  // 覆铜有问题时把读回的填充留下来：离线就能看细颈、孤岛在哪，不用改一次画一次。
  const pourFile = poured.length > 0 && filled.fills !== undefined ? `wish/pour-r${revision}.json` : undefined
  if (pourFile !== undefined) {
    await writeWish(projectDir, `pour-r${revision}.json`, {
      revision,
      note: '读回的覆铜填充。坐标是 mil，原点在板框左下角，和计划里的坐标一致。pieces 的每一块是 [外轮廓, 洞, ...]，轮廓是点列；spokes 是热焊盘的辐条。',
      board: { width: filled.width, height: filled.height },
      issues: poured,
      fills: filled.fills,
    })
  }
  const evidence = `wish/drc-r${revision}.json`
  await writeWish(projectDir, `drc-r${revision}.json`, {
    revision,
    project: drawn.project?.projectName,
    saved: drawn.saved,
    ...(exported.project_file ? { project_file: exported.project_file } : {}),
    written: { ...drawn.created, batches: drawn.batches.length },
    drc: drawn.drc,
    ratlines: drawn.ratlines,
    pours: poured,
    ...(back ? { read_back: back.issues } : {}),
    ...(pourFile ? { pour_file: pourFile } : {}),
  })
  const count = (value, from) => ({ value, from })
  await record({
    finals: { final: drawn.png ? `wish/pcb-r${revision}.png` : undefined, top: shots.top, bottom: shots.bottom },
    numbers: {
      器件: count(board.comps.length, PCB_JSON),
      走线: count(drawn.created.lines, PCB_JSON),
      过孔: count(drawn.created.vias, PCB_JSON),
      覆铜: count(drawn.created.pours, PCB_JSON),
      'DRC 违规': count(drawn.drc.totalCount, evidence),
      没布通的飞线: count(drawn.ratlines.total, evidence),
    },
  })
  const failed = []
  if (drawn.drc.failedItems > 0 || drawn.drc.state === 'incomplete') failed.push(`编辑器 DRC 有 ${drawn.drc.failedItems} 条规则没检查成，结果不完整`)
  if (drawn.drc.totalCount > 0) failed.push(`编辑器 DRC 有 ${drawn.drc.totalCount} 项违规：${drawn.drc.violations.slice(0, 5).map(describe).join('；')}`)
  else if (drawn.drc.state !== 'passed') failed.push(`编辑器 DRC 的状态是 ${drawn.drc.state}`)
  if (drawn.ratlines.total > 0) failed.push(`还有 ${drawn.ratlines.total} 条飞线没布通：${[...new Set(drawn.ratlines.items.map(item => item.net))].slice(0, 8).join('、')}`)
  if (board.keepouts.length > 0 && drawn.created.keepouts !== board.keepouts.length) failed.push(`计划里有 ${board.keepouts.length} 块禁铺区，编辑器里只画出 ${drawn.created.keepouts ?? 0} 块`)
  if (shape?.cutouts.length > 0 && drawn.created.cutouts !== shape.cutouts.length) failed.push(`契约里有 ${shape.cutouts.length} 个开槽，编辑器里只画出 ${drawn.created.cutouts ?? 0} 个`)
  if (places.holes.length > 0 && drawn.created.holes !== places.holes.length) failed.push(`契约里有 ${places.holes.length} 个安装孔，编辑器里只画出 ${drawn.created.holes ?? 0} 个`)
  if (poured.length > 0) failed.push(`覆铜有 ${poured.length} 项问题：${poured.slice(0, 6).map(issue => issue.message).join('；')}${pourFile ? `。读回的覆铜轮廓存在 ${pourFile}` : ''}`)
  if (back?.issues.length > 0) failed.push(`画完读回来的板有 ${back.issues.length} 项问题（计划预检时没有，编辑器存下的和计划不一样）：${back.issues.slice(0, 5).map(issue => issue.message).join('；')}。${onlyAuto(back.issues, board) ? '位号是程序放的，不用改计划：同一份走线原样重交，程序会按这次量到的文字大小重放' : '改计划重交'}`)
  if (failed.length > 0) return { status: 'fail', evidence, note: `${failed.join('；')}${exported.warning ?? ''}` }
  return {
    status: 'pass',
    evidence,
    note: `${board.comps.length} 个器件、${drawn.created.lines} 段走线、${drawn.created.vias} 个过孔、${drawn.created.pours} 块覆铜${board.texts ? `、${board.texts.length} 处丝印文字（${board.texts.map(({ text }) => text).join('、')}）` : ''}${board.keepouts.length > 0 ? `、${board.keepouts.length} 块禁铺区` : ''}${shape ? `、异形板框${shape.cutouts.length > 0 ? `和 ${shape.cutouts.length} 个开槽` : ''}` : ''}${fixedSummary(places, data)}，本地预检和编辑器 DRC 都无问题，飞线 0 条${unknownSlots(board)}${sidesSummary(board, data, sides)}${smallText(board, rules)}${mapText}。${notes.map(note => `${note}。`).join('')}${drawn.png ? `截图在 wish/pcb-r${revision}.png${shotText}${shots.zoom ? `。放大的分块图在 ${shots.zoom}/（从左上到右下编号，底面的已镜像），走线要看这几张：整板图缩小了看，碎线、绕线、粗细不对都看不出来` : ''}` : `这次没有带回全图（${drawn.pngError ?? '没有截到'}）${shots.top || shots.bottom ? shotText : ''}，请用户在编辑器里看`}。你能看图就打开它们，对照布局布线规范复查器件分区和朝向、电源和关键信号的走法、去耦电容离引脚多远，这些程序判断不了；看不了图就把路径告诉用户、请用户看，不要说自己看过。要改的，先用 contract gate 把 drc 登记为 fail（evidence 写截图路径，note 写哪里不对），再用 run 重交${exported.tail}`,
    ...(drawn.png ? { image: `wish/pcb-r${revision}.png` } : {}),
    ...(exported.project_file ? { project_file: exported.project_file } : {}),
  }
}

/**
 * 构造 drc 闸门的执行器：板型 → 摆放 → 布线 → 画。每一步要么停下来（要数据、预检结果、画不了），要么把定下来的东西交给下一步。
 * @param {{editor: {outline: Function, footprints: Function, draw: Function}, rules?: object}} options
 */
export function createDrcRunner({ editor, rules = PCB_RULES }) {
  return Object.assign(async function drc({ projectDir, contract, data: given, check = false }) {
    const opened = await openBoard({ editor, rules, projectDir, contract, check })
    if (opened.blocked !== undefined) return opened
    const { basis } = opened.ctx

    const typed = await settleProfile(opened.ctx, given)
    if (typed.needs !== undefined) return typed
    const { profile, data, note: profileNote } = typed
    let guide
    try { guide = loadPcbGuide() } catch (error) { return { blocked: error.message } }
    const notesHere = await moduleNotes(projectDir, contract, 'layout')
    const ctx = { ...opened.ctx, profile, profileNote, guide, moduleHint: notesHere.length > 0 ? { module_notes: notesHere } : {}, ...(await assemblyFor(opened.ctx)) }

    // 摆放：这一版里核对过、器件和网络没变的才算数。
    const stored = await readJson(projectDir, PLACEMENT_JSON)
    let placement = stored?.revision === contract.revision && stored?.basis === basis ? stored : undefined
    if (data === undefined) return placement !== undefined ? askRouting(ctx, placement) : askPlacement(ctx)

    const routing = ROUTING_KEYS.some(key => data[key] !== undefined)
    if (PLACEMENT_KEYS.some(key => data[key] !== undefined)) {
      const placed = await settlePlacement(ctx, data, placement)
      if (placed.placement === undefined) return placed
      placement = placed.placement
      if (!routing) return check ? { checked: { stage: 'placement', note: placed.note } } : askRouting(ctx, placement, undefined, placed.note)
    } else if (placement === undefined) {
      return askPlacement(ctx, ['还没有固定摆放：先交 board 和 components，摆放核对通过后再交走线'])
    }

    const routed = await settleRouting(ctx, placement, data)
    return routed.board === undefined ? routed : drawBoard(ctx, routed)
  }, { check: true })
}

/**
 * 构造 geometry 闸门的执行器：读回编辑器里的板，再查一遍。
 * @param {{editor: {read: Function}, rules?: object}} options
 */
export function createGeometryRunner({ editor, rules = PCB_RULES }) {
  return Object.assign(async function geometry({ projectDir, contract }) {
    const record = await readJson(projectDir, PCB_JSON)
    if (record?.plan === undefined) return { blocked: `缺 ${PCB_JSON}，先过 drc 闸门画出 PCB` }
    const schematic = await readJson(projectDir, SCHEMATIC_JSON)
    let actual
    try {
      actual = await editor.read(projectDir)
    } catch (error) {
      if (error instanceof EdaError) return { blocked: `读 PCB 时${error.message}` }
      throw error
    }
    // 刚画完就查的不会有改动；用户改过的板不能拿原来的计划去对。
    const saved = await readSaved(projectDir)
    const edits = saved?.state === undefined || saved.drawing ? [] : handEdits(saved.state, boardState(actual))
    if (edits.length > 0) return { blocked: `板子画完以后被手工改过：${edits.join('；')}。运行 wishproof recheck 把现在的板查一遍，没有错误就算过` }
    const { board, keepouts, issues } = readBack(actual, { accepted: record.hand?.accepted, plan: record.plan, contract, schematic, light: await smallLoads(projectDir, schematic), rules })
    if (board.width !== undefined) issues.push(...forgivePours(checkPours(board, { rules }), record.hand?.accepted))
    if (actual.ratlines.total > 0) issues.push({ kind: 'ratline', message: `编辑器里还有 ${actual.ratlines.total} 条飞线没布通：${[...new Set(actual.ratlines.items.map(item => item.net))].slice(0, 8).join('、')}` })

    const revision = contract.revision
    const evidence = `wish/geometry-r${revision}.json`
    const counts = {}
    for (const issue of issues) counts[issue.kind] = (counts[issue.kind] ?? 0) + 1
    await writeWish(projectDir, `geometry-r${revision}.json`, {
      revision,
      board: { width: board.width, height: board.height },
      checked: { components: board.comps.length, pads: board.pads.length, tracks: board.tracks.length, vias: board.vias.length, pours: board.pours.length, keepouts: keepouts.length },
      ratlines: actual.ratlines.total,
      counts,
      issues,
    })
    if (issues.length > 0) {
      return { status: 'fail', evidence, note: `读回的板有 ${issues.length} 项问题：${issues.slice(0, 5).map(issue => issue.message).join('；')}。drc 已在这一版通过，要改板子先用 contract revise 开新版本（affects 从 drc 起），再重交计划` }
    }
    return { status: 'pass', evidence, note: `读回 ${board.tracks.length} 段走线、${board.vias.length} 个过孔，断头线、锐角、直角拐弯、间距和连通都无问题，飞线 0 条${fixedSummary(fixedPlaces(contract, rules), record.plan) ? `；契约固定的位置都对得上：${fixedSummary(fixedPlaces(contract, rules), record.plan).slice(1)}` : ''}${unknownSlots(board)}` }
  }, { release: () => editor.release?.() })
}
