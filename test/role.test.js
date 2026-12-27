import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { boardReading } from '../src/board-reading.js'
import { readContract, runLedger } from '../src/ledger.js'
import { INTAKE_INSTRUCTIONS, INTAKE_SCHEMA, agentLedger, answerWish, runWish } from '../src/run.js'
import { ROLES } from '../src/roles.js'
import { contractTool } from '../dsh-plugin/index.js'

const M = (id, role, text, value, source = 'user') => ({ id, kind: 'mechanical', source, text, ...(value !== undefined ? { value } : {}), ...(role ? { role } : {}) })
const F1 = { id: 'F1', kind: 'function', source: 'user', text: '亮灯' }
const SIDE = M('M2', 'sides', '元件放哪面', '只放顶面', 'assumed')

async function project(t, items) {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-role-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  if (items) await runLedger('init', { project_dir: dir, wish: '板子 50x30mm', items })
  return dir
}

test('契约：结构约束必写 role，整块板恰好一条，拒绝的不落盘', async (t) => {
  const dir = await project(t)
  const refused = (items, pattern) => assert.rejects(runLedger('init', { project_dir: dir, wish: 'w', items }), { code: 'BAD_ITEM', message: pattern })
  await refused([M('M1', undefined, '板子尺寸', '50x30mm')], /^M1: 没有写 role。/u)
  await refused([M('M1', 'size', '板子尺寸', '50x30mm')], /^M1: mechanical 的 role 只能是 board/u)
  await refused([{ ...F1, role: 'board' }], /^F1: 只有 mechanical、manufacturing 约束写 role/u)
  await refused([SIDE], /没有哪条约束定下整块板的大小/u)
  await refused([M('M1', 'board_limit', '板子大小', '不超过 60x60mm')], /没有哪条约束定下整块板的大小/u)
  await refused([M('M1', 'board', '板子尺寸', '50x30mm'), M('M2', 'board', '屏幕尺寸', '27x27mm')], /M1（板子尺寸：50x30mm）、M2（屏幕尺寸：27x27mm） 都标了 role: board/u)
  const board = M('M1', 'board', '板子尺寸', '50x30mm')
  await refused([board, M('M2', 'sides', '元件放哪面', '只放顶面'), M('M3', 'sides', '元件放哪面', '两面都可以放')], /M2、M3 都标了 role: sides/u)
  await refused([board, M('M2', 'sides', '元件放哪面', '看情况')], /^M2（role: sides）: “看情况” 说不清/u)
  await refused([board, M('M2', 'keepout', '贴电池', '底面 20x10mm')], /^M2（role: keepout）: 没有写中心坐标/u)
  const MF = (id, role, value, source = 'user') => ({ id, kind: 'manufacturing', source, text: '位号丝印', value, ...(role ? { role } : {}) })
  await refused([MF('MF1', undefined, '2')], /^MF1: 没有写 role/u)
  await refused([MF('MF1', 'board', '50x30mm')], /^MF1: manufacturing 的 role 只能是 layers/u)
  await refused([MF('MF1', 'layers', '2'), MF('MF2', 'layers', '4')], /MF1、MF2 都标了 role: layers，层数只能有一条/u)
  await refused([MF('MF1', 'layers', '2 层，1.6mm')], /^MF1（role: layers）: .*不是层数/u)
  await refused([MF('MF1', 'labels', '差不多就行')], /^MF1（role: labels）: “差不多就行” 认不出/u)
  // 放宽要用户同意，不能是推出来的；还没问过的写成假设
  await refused([MF('MF1', 'labels', '放不下的可以不印', 'derived')], /要用户同意/u)
  await refused([board, M('M2', 'relax', '放宽', 'J1 背面可以放元件', 'derived')], /要用户同意/u)
  await refused([board, M('M2', 'relax', '放宽', 'SY8088（U2）的输入电容可以放另一面')], /只写位号，不写型号/u)
  await assert.rejects(readContract(dir), { code: 'NO_CONTRACT' })
  // 没有结构约束的不要求
  await runLedger('init', { project_dir: dir, wish: 'w', items: [F1] })
  await assert.rejects(agentLedger('upsert', { project_dir: dir, items: [M('M3', 'other', '安装孔', '3.2mm @ (4,4)')] }), { code: 'BAD_ITEM' })
  assert.deepEqual(Object.keys((await readContract(dir)).items), ['F1'])
})

test('契约：改版时换一条当整块板可以，删光、变成两条不行；只改 role 也算改了要求', async (t) => {
  const dir = await project(t, [M('M1', 'board', '板子尺寸', '50x30mm'), M('M2', 'other', '底板尺寸', '80x60mm')])
  await runLedger('lock', { project_dir: dir, ids: ['M1', 'M2'] })
  const revise = more => agentLedger('revise', { project_dir: dir, reason: '改板子', unlock_approved_by: '板子改成 60x40', ...more })
  await assert.rejects(revise({ remove: ['M1'] }), { code: 'BAD_ITEM' })
  await assert.rejects(revise({ items: [M('M3', 'board', '板子尺寸', '60x40mm')] }), { code: 'BAD_ITEM' })
  await assert.rejects(agentLedger('revise', { project_dir: dir, reason: 'x', items: [M('M2', 'board', '底板尺寸', '80x60mm')] }), { code: 'LOCKED' })
  assert.equal((await readContract(dir)).revision, 1)
  const swapped = await revise({ remove: ['M1'], items: [M('M3', 'board', '板子尺寸', '60x40mm')] })
  assert.deepEqual(swapped.board, { id: 'M3', says: '板子尺寸：60 × 40 mm', source: '用户说的' })
  assert.match(await readFile(join(dir, 'wish', 'contract.md'), 'utf8'), /\| M3 \| mechanical \| 板子尺寸（整块板） \| 60x40mm/u)
  // 没动结构约束的不带
  assert.equal((await agentLedger('upsert', { project_dir: dir, items: [F1] })).board, undefined)
})

test('run：没标 role 的退回；确认假设时把认成多大念给用户听，用户明说的也带上', async (t) => {
  const dir = await project(t)
  const wish = '做一块 5 厘米乘三厘米的小灯板'
  const back = await runWish({ project_dir: dir, wish, items: [F1, M('M1', undefined, '板子尺寸', '50x30mm'), SIDE] })
  assert.deepEqual([back.state, back.board], ['needs_items', undefined])
  assert.match(back.rejected.reason, /M1: 没有写 role/u)
  const asked = await runWish({ project_dir: dir, wish, items: [F1, M('M1', 'board', '板子尺寸', '50x30mm'), SIDE] })
  assert.equal(asked.state, 'needs_input')
  assert.deepEqual(asked.questions.map(item => item.id), ['M2'])
  assert.deepEqual(asked.board, { id: 'M1', says: '板子尺寸：50 × 30 mm。别的要求：元件放哪面：只放顶面', source: '用户说的' }, '厘米、中文数字都对得上，不提醒')
  assert.match(asked.hint, /board\.says 和 board\.check 也念给用户/u)
  // 回答里改了数，role 还在
  await agentLedger('upsert', { project_dir: dir, items: [M('M1', 'board', '板子尺寸', '50x30mm')] })
  await answerWish({ project_dir: dir, answers: [{ id: 'M2' }], approved_by: '可以' })
  assert.equal((await readContract(dir)).items.M2.role, 'sides')
  // 没有假设要确认时，刚拆完约束那一次也带
  const other = await project(t)
  const direct = await runWish({ project_dir: other, wish: '40x20mm 的灯板', items: [F1, M('M1', 'board', '板子尺寸', '40x20mm')], runners: {} })
  assert.deepEqual([direct.state, direct.board.says], ['blocked', '板子尺寸：40 × 20 mm'])
  assert.equal((await runWish({ project_dir: other, runners: {} })).board, undefined, '后面不再重复')
})

test('提醒：用户刚说完时核对一次数字；标的和内容不像、形状对不上；只提醒不拦', () => {
  const made = (wish, items) => ({ wish, revision: 1, history: [], items: Object.fromEntries(items.map(item => [item.id, item])) })
  const heard = (words, value, ...more) => boardReading(made('w', [M('M1', 'board', '板子尺寸', value), ...more]), { words }).check?.join('；') ?? ''
  // 换算对得上的不提醒
  for (const [words, value] of [
    ['5cm x 3cm', '50x30mm'], ['5x3 cm', '50x30mm'], ['50*30 的板子', '50x30mm'], ['５０ｘ３０毫米', '50x30mm'], ['五厘米乘三厘米', '50x30mm'], ['二十五乘四十毫米', '25x40mm'], ['一百二乘三十', '120x30mm'], ['一百五十乘八十', '150x80mm'],
    ['半径 2 厘米的圆板', '圆形，直径 40mm'], ['半径1.5英寸圆板', '圆形，直径 76.2mm'], ['2 英寸见方', '50.8x50.8mm'], ['2000mil x 1200mil', '50.8x30.48mm'], ['四厘米半见方', '45x45mm'], ['1分米见方', '100x100mm'], ['长 60mm，宽 40mm', '60x40mm'], ['板子 50x30\n宽一点，60', '60x30mm'],
  ]) assert.equal(heard(words, value), '', words)
  // 编出来的数不能用别的数凑
  for (const [words, value] of [['做一块灯板', '50x30mm'], ['5V 2A 的充电板', '50x20mm'], ['ESP32-C3 温湿度板，5V 供电', '50x30mm'], ['3 颗 LED、5V 供电的灯板', '50x30mm'], ['做 10 块两层板，5V 供电', '100x50mm'], ['一个小板子，两路输出，三个按键', '30x20mm'], ['做 50 块，用 30mA 的灯', '50x30mm']]) assert.match(heard(words, value), /^M1 写的是用户说的，但用户的话里没找到/u, words)
  assert.match(heard('板子 50x40', '50x30mm'), /没找到 30：/u)
  const board = M('M1', 'board', '板子尺寸', '50x30mm')
  const check = (wish, ...items) => boardReading(made(wish, items)).check?.join('；') ?? ''
  assert.equal(check('做一块灯板', board), '', '不是刚说完时不核对数字')
  assert.equal(boardReading(made('w', [{ ...board, value: '50x30mm，圆角 R3' }]), { words: '四个角倒圆', before: made('w', [board]) }).check, undefined, '大小没变不再问')
  assert.equal(boardReading(made('w', [M('M1', 'board', '板子外形（结构图 DXF）', '48.5x31.2mm')]), { words: '照结构图做' }).check, undefined)

  for (const text of ['屏幕尺寸', 'OLED 尺寸', '显示器大小', '外壳内腔尺寸', '底板尺寸', 'Display size']) assert.match(check('w', { ...board, text }), /标的是整块板，内容写的却是/u, text)
  for (const text of ['板子尺寸（给天线和电池让出位置）', '屏幕驱动板尺寸', '电池保护板尺寸', 'ESP32 模块板尺寸', '板子尺寸，配外壳', 'STM32 最小系统板尺寸']) assert.equal(check('w', { ...board, text }), '', text)
  assert.match(boardReading(made('w', [{ ...board, text: '灯板尺寸' }])).says, /（契约里写的是“灯板尺寸”）$/u)
  assert.match(check('w', { ...board, text: '板子最大尺寸' }), /像是上限或下限/u)
  assert.match(check('w', { ...board, text: '板子尺寸（带圆角）' }), /提到“圆角”/u)
  // 板框的一部分标成了 other：不会画，要说出来
  for (const [text, value] of [['板子尺寸', '60x40mm'], ['板子尺寸', '60x40mm，圆角 R3'], ['整板尺寸', '60mm x 40mm'], ['板子四角圆角', 'R3'], ['板框四角圆角 R3'], ['缺口', '右边，中心离下边 10mm，宽 8mm，深 5mm'], ['板内开槽', '20x2mm @ (25,15)'], ['板子大小', '不超过 40x20mm'], ['板子形状', '圆形']]) assert.match(check('w', board, M('M2', 'other', text, value)), /^M2（.*像在说板框，标的却是 other/u, `${text} ${value}`)
  for (const [text, value] of [['底板尺寸', '20x10mm'], ['屏幕尺寸', '27x27mm'], ['外壳开槽', '20x2mm @ (25,15)']]) assert.equal(check('w', board, M('M2', 'other', text, value)), '', text)
  // 安装孔、固定位置标成了 other，或只写在内容里
  for (const [text, value, role] of [['安装孔', '3.2mm @ (4,4)', 'hole'], ['四角安装孔 3.2mm (4,4) (46,4)', undefined, 'hole'], ['Type-C 口', '朝左，中心离下边 15mm', 'place'], ['Type-C 放底面', undefined, 'place'], ['L1', '放底面', 'place']]) assert.match(check('w', board, M('M2', 'other', text, value)), new RegExp(`role 改成 ${role}`, 'u'), text)
  for (const [text, value] of [['四角 M3 安装孔'], ['安装孔', '4 个，孔径 3.2mm，离板边 4mm'], ['定位孔', '3.2mm @ (4,4)'], ['四角打 M3 孔']]) assert.match(check('w', board, M('M2', 'other', text, value)), /role 改成 hole，value 写孔径和每个孔的坐标/u, text)
  for (const [text, value] of [['Type-C 口', '在左边'], ['USB 口', '板子左侧中间'], ['Type-C 口靠左边'], ['按键在背面'], ['电池座', '底面'], ['电池座装在底面']]) assert.match(check('w', board, M('M2', 'other', text, value)), /role 改成 place/u, `${text} ${value}`)
  // 放在板子中间的写成 other 是对的，只有放哪面要另写
  for (const [text, value] of [['LED 放在板子正中间', '中心离左边 25mm，离下边 15mm'], ['指示灯 D1', '板子正中间，离左边 25mm，离下边 15mm'], ['蜂鸣器位置', '中心离左边 10mm，离下边 10mm'], ['LED', '中心 (25,15)']]) assert.equal(check('w', board, M('M2', 'other', text, value)), '', text)
  assert.match(check('w', board, M('M2', 'other', '按键放背面正中间', '放底面，中心 (25,15)')), /放哪面另写一条 role 为 place/u)
  for (const [text, value] of [['电池贴在底面，厚 5mm'], ['不要安装孔'], ['连接器高度', '5mm'], ['底面元件限高', '2mm'], ['外壳开口朝左'], ['天线附近 5mm 不放元件'], ['安装孔周围不放元件', '底面 6x6mm @ (4,4)']]) assert.equal(check('w', board, M('M2', 'other', text, value)), '', text)
  assert.match(check('w', board, M('M2', 'hole', '安装孔，接地', '3.2mm @ (5,5)')), /内容里写了接地、接网络/u)
  for (const [text, value, what] of [['安装孔，接 GND', '3.2mm @ (5,5)', '接地、接网络'], ['安装孔，接机壳地', '3.2mm @ (5,5)', '接地、接网络'], ['安装孔，只避让顶面', '3.2mm @ (5,5)，避让 6mm', '只避让一面'], ['4 个安装孔', '3.2mm @ (5,5) (45,5)', '4 个孔（坐标有 2 个）'], ['四角安装孔', '3.2mm @ (5,5)', '4 个孔（坐标有 1 个）']]) assert.ok(check('w', board, M('M2', 'hole', text, value)).includes(`内容里写了${what}`), text)
  for (const text of ['安装孔（不需要接地）', '安装孔，无须接地', '安装孔，无避让要求', '左下角安装孔', 'M3 安装孔']) assert.equal(check('w', board, M('M2', 'hole', text, '3.2mm @ (5,5)')), '', text)
  for (const [text, value, what] of [['Type-C 口，中心离下边 15mm', '朝左', '位置'], ['Type-C 口，x=-1mm', '朝左，中心离下边 15mm', '位置'], ['Type-C 口在左侧', '放底面', '朝哪边'], ['Type-C 口，放底面', '放顶面，朝左', '另一面'], ['Type-C 口，朝右', '朝左', '另一个方向']]) assert.ok(check('w', board, M('M2', 'place', text, value)).includes(`内容里写了${what}`), text)
  for (const [text, value] of [['Type-C 口', '朝左，中心离下边 15mm'], ['左侧 Type-C 口', '朝左'], ['L1', '放底面']]) assert.equal(check('w', board, M('M2', 'place', text, value)), '', text)
  assert.match(check('w', board, M('M2', 'place', 'Type-C 口，放底面', '朝左，中心离下边 15mm')), /内容里写了放哪一面/u)
  for (const [text, value] of [['安装孔，不接地', '3.2mm @ (5,5)'], ['安装孔，接地', '3.2mm @ (5,5)，焊盘 6mm，接 GND']]) assert.equal(check('w', board, M('M2', 'hole', text, value)), '', text)
  // 制造要求和放宽标错了，或写在别的类别里
  const MF = (role, text, value) => ({ id: 'MF1', kind: 'manufacturing', role, source: 'user', text, ...(value ? { value } : {}) })
  for (const [text, value, role] of [['位号丝印', '放不下的可以不印', 'labels'], ['贴片用经济型', undefined, 'smt'], ['板厂加工艺边', undefined, 'panel'], ['层数', '4', 'layers'], ['四层板', undefined, 'layers']]) assert.match(check('w', board, MF('other', text, value)), new RegExp(`^MF1（.*role 改成 ${role}$`, 'u'), text)
  for (const text of ['J1 背面可以放元件', 'U2 的输入电容可以放另一面', 'SY8088（U2）的输入电容可以放另一面']) assert.match(check('w', board, M('M2', 'other', text)), /role 改成 relax/u, text)
  assert.match(check('w', board, { id: 'E1', kind: 'electrical', source: 'user', text: 'U2 的输入电容可以放另一面' }), /另写一条 mechanical 约束，role 写 relax/u)
  assert.match(check('w', board, { id: 'C1', kind: 'cost', source: 'user', text: '贴片用经济型，省钱' }), /另写一条 manufacturing 约束，role 写 smt/u)
  assert.equal(check('w', board, { id: 'C1', kind: 'cost', source: 'user', text: '贴片用经济型，省钱' }, MF('smt', '贴片方式', '经济型')), '', '已经另写了的不提醒')
  for (const [text, value] of [['板厂与工艺：嘉立创 FR-4 1.6mm，嘉立创贴片', 'JLCPCB'], ['板厚', '1.6mm'], ['丝印', '板边文字不印']]) assert.equal(check('w', board, MF('other', text, value)), '', text)
  // 说到电容、背面、位号，但不是放宽、也不是不印的
  for (const [kind, text] of [['electrical', 'U1 每个电源脚放 100nF 去耦电容，底面铺地'], ['electrical', 'U2 的输入电容放在顶面靠近引脚'], ['electrical', 'U3 输出电容 22uF 贴片，背面散热焊盘接地'], ['function', 'U1 背面可以贴散热片'], ['function', '四块灯板可以拼板成一块大屏'], ['function', '支持 SMT 标准型 Type-C 座充电']]) assert.equal(check('w', board, { id: 'E1', kind, source: 'user', text }), '', text)
  for (const text of ['位号要印，不印 logo', '丝印只印位号，不印型号和阻值', '丝印要求：位号清晰，不显示元件值', '三防漆两层']) assert.equal(check('w', board, MF('other', text)), '', text)
  assert.match(check('w', board, M('M2', 'other', 'C5 滤波电容放底面')), /role 改成 place/u)
  // 实际拆需求时碰到的误报
  for (const text of ['不开安装孔', '安装孔：不设']) assert.equal(check('w', board, M('M2', 'other', text)), '', text)
  assert.equal(check('w', board, M('M2', 'hole', '四角各一个安装孔，不接地', '3.2mm @ (4,4) (46,4) (4,26) (46,26)')), '')
  const middle = M('M4', 'other', '按键放在背面正中间', '按键中心 (25,15)')
  assert.match(check('w', board, middle), /放哪面另写一条/u)
  assert.equal(check('w', board, middle, M('M3', 'place', '按键', '放底面')), '', '另写了 place 的不再提醒')
  assert.match(boardReading(made('w', [board, M('M5', 'board_limit', '板子大小', '不超过 60x40mm')])).says, /别的要求：板子大小：不超过 60x40mm$/u)
  assert.equal(boardReading(made('w', [{ ...board, confirmedBy: '可以' }])).source, '用户确认过的')
  // 整块板放哪面、禁放区
  for (const [text, value, role] of [['元件放哪面', '只放顶面', 'sides'], ['两面都可以放元件', undefined, 'sides'], ['底面 20x10mm @ (25,15) 不放元件', undefined, 'keepout'], ['底面贴电池，不能放元件', '20x10mm @ (25,15)', 'keepout']]) assert.match(check('w', board, M('M2', 'other', text, value)), new RegExp(`role 改成 ${role}`, 'u'), text)
  assert.match(check('w', board, M('M2', 'keepout', '底面贴电池', '20x10mm @ (25,15)')), /内容里写了放哪一面/u)
  assert.equal(check('w', board, M('M2', 'keepout', '底面贴电池', '底面 20x10mm @ (25,15)')), '')
  for (const text of ['双面贴片', '所有元件都放在底层']) {
    const said = { id: 'MF1', kind: 'manufacturing', role: 'other', source: 'user', text }
    assert.match(check('w', board, said), /和契约里 role 为 sides 的那条对不上/u, text)
    assert.equal(check('w', board, said, M('M2', 'sides', '元件放哪面', text === '双面贴片' ? '两面都可以放' : '只放底面')), '', text)
  }
  for (const [text, sides] of [['双面板，单面贴片', '只放顶面'], ['双面喷锡，单面贴装', '只放顶面'], ['贴片方式：双面', '两面都可以放'], ['双面 SMT', '两面都可以放']]) {
    const said = { id: 'MF1', kind: 'manufacturing', role: 'other', source: 'user', text }
    assert.equal(check('w', board, said, M('M2', 'sides', '元件放哪面', sides)), '', text)
    assert.match(check('w', board, said, M('M2', 'sides', '元件放哪面', sides === '只放顶面' ? '两面都可以放' : '只放顶面')), /对不上/u, text)
  }
  // 限高、只说某个器件或某块地方的，不是整块板放哪面
  for (const text of ['底面元件不能高于 2mm', '底面元件不超过 2mm 高', '外壳净高 8mm，顶面元件不能超过 8mm', '安装孔周围 3mm 顶面不放元件']) assert.equal(check('w', board, M('M2', 'other', text)), '', text)
  assert.match(check('w', board, M('M2', 'other', '按键背面不放元件')), /role 改成 keepout/u)
  assert.match(check('w', board, M('M2', 'sides', 'L1 放哪面', '只放底面')), /像某个器件：是的话 role 改成 place/u)
  assert.match(check('w', board, M('M2', 'place', '元件放哪面', '放底面')), /像整块板的元件：是的话 role 改成 sides/u)
  assert.match(check('w', board, M('M2', 'sides', '两面都可以放', '只放顶面')), /另一种放法/u)
  for (const [text, value] of [['天线净空，顶面和底面都不放元件', '20x6mm @ (25,15)'], ['按键在顶面，背面对应位置不放元件', '底面 6x6mm @ (25,15)'], ['OLED 屏背面不放元件', '顶面 27x27mm @ (25,15)']]) assert.equal(check('w', board, M('M2', 'keepout', text, value)), '', text)
  assert.match(check('w', board, M('M2', 'keepout', '两面都不放', '底面 20x10mm @ (25,15)')), /两面都不放/u)
  for (const text of ['双面板', '两面都铺地']) assert.equal(check('w', board, { id: 'MF1', kind: 'manufacturing', role: 'other', source: 'user', text }), '', text)
  for (const text of ['圆形呼吸灯板', '圆板', '圆盘灯板', '异型板', 'a round LED board']) assert.match(check('w', board, { ...F1, text }), /契约里的板子是普通矩形/u, text)
  const round = made('做一块圆形的呼吸灯板', [{ ...board, source: 'assumed' }])
  assert.match(boardReading(round, { words: round.wish }).check[0], /用户许愿时说“圆形的呼吸灯板”/u)
  assert.equal(boardReading(round, { words: '算了，改成矩形 50x30', before: made('w', [M('M1', 'board', '板子尺寸', '圆形，直径 40mm')]) }).check, undefined, '用户改主意了不再拿许愿的话比')
  // 说明里解释建议值怎么来的，不算上限
  for (const text of ['板子尺寸（用户只说不超过 60x60mm，建议值）', '板子尺寸（按最大的模组定）', '板子尺寸（直角，不要圆角）']) assert.equal(check('w', { ...board, text }), '', text)
  // 画不出的形状不说成矩形
  assert.match(check('做一块椭圆的灯板', { ...board, value: '椭圆，50x30mm' }), /^M1（板子尺寸：椭圆，50x30mm）程序画不出“椭圆”/u)
  for (const text of ['12 颗 LED 在板上排成圆形', '圆形屏幕驱动板', '圆形旋钮控制板', '圆形太阳能板供电', 'L形排针转接板', 'PCB 天线用 L 形匹配网络']) assert.equal(check('w', board, { ...F1, text }), '', text)
  assert.equal(boardReading(made('w', [board, M('M3', 'board_detail', '四角圆角', 'R3')])).says, '板子尺寸：50 × 30 mm，不是普通矩形（板子尺寸：50x30mm；四角圆角：R3）')
})

test('改大小时的几种说法：抄对了不提醒，抄错了提醒', () => {
  const made = value => ({ wish: '板子 50x30mm', revision: 1, history: [], items: { M1: M('M1', 'board', '板子尺寸', value) } })
  const heard = (words, from, to, text) => { const now = made(to); if (text) now.items.M1.text = text; return boardReading(now, { words, before: made(from) }).check?.join() ?? '' }
  for (const [words, from, to] of [
    ['改成 60x40', '50x30mm', '60x40mm'], ['加长 10mm', '50x30mm', '60x30mm'], ['宽再加 5mm', '50x30mm', '50x35mm'], ['长宽各加 1cm', '50x30mm', '60x40mm'], ['50x30 有点小，长改到 60', '50x30mm', '60x30mm'],
    ['从 50x30 改成长 60', '50x30mm', '60x30mm'], ['板子加宽到 40，屏幕换 27x27 的', '50x30mm', '50x40mm'], ['板子从 70x45 加长到 80', '70x45mm', '80x45mm'], ['那就改成矩形吧', '椭圆 50x30mm', '50x30mm'], ['四角倒圆', '50x30mm', '50x30mm，圆角 R3'],
  ]) assert.equal(heard(words, from, to), '', words)
  for (const [words, from, to] of [['改成 60x40', '50x30mm', '60x30mm'], ['加长 10mm', '50x30mm', '65x30mm'], ['长改到 60', '50x30mm', '60x35mm'], ['可以', '50x30mm', '60x40mm']]) assert.notEqual(heard(words, from, to), '', words)
  assert.match(heard('板子改成 60x40', '50x35mm', '60x45mm', '板子外形（结构图 DXF）'), /用户说的是 60 × 40/u)
})

test('板框的一部分改了、删了，也把现在的板子念回来', async (t) => {
  const dir = await project(t, [M('M1', 'board', '板子尺寸', '50x30mm'), M('M3', 'board_detail', '四角圆角', 'R3', 'assumed'), M('M4', 'hole', '安装孔', '3.2mm @ (6,6)')])
  assert.match((await answerWish({ project_dir: dir, answers: [{ id: 'M3', value: 'R5' }], approved_by: '圆角 5 吧' })).board.says, /四角圆角：R5/u)
  assert.equal((await agentLedger('revise', { project_dir: dir, reason: '圆角不要了', remove: ['M3'], unlock_approved_by: '圆角不要了' })).board.says, '板子尺寸：50 × 30 mm。别的要求：安装孔：3.2mm @ (6,6)')
})

test('回答成本时顺带说了贴片方式：程序不认的当场说', async (t) => {
  const dir = await project(t, [F1, M('M1', 'board', '板子尺寸', '50x30mm'), { id: 'C1', kind: 'cost', source: 'assumed', text: '成本目标', value: '20 元以内' }])
  assert.match((await answerWish({ project_dir: dir, answers: [{ id: 'C1', value: '20 元以内，贴片用经济型' }], approved_by: '20 元，贴片用经济型' })).board.check[0], /^C1（.*role 写 smt/u)
})

test('改了制造要求里的贴片方式：和放哪面对不上的当场说', async (t) => {
  const smt = (text, value, source) => ({ id: 'MF2', kind: 'manufacturing', role: 'other', source, text, ...(value ? { value } : {}) })
  const dir = await project(t, [F1, M('M1', 'board', '板子尺寸', '50x30mm'), M('M2', 'sides', '元件放哪面', '只放顶面'), smt('单面贴片', undefined, 'assumed')])
  assert.match((await answerWish({ project_dir: dir, answers: [{ id: 'MF2', text: '双面贴片', value: '双面' }], approved_by: '双面贴片吧' })).board.check[0], /^MF2（双面贴片：双面）说的元件放哪面/u)
  const other = await project(t, [F1, M('M1', 'board', '板子尺寸', '50x30mm')])
  assert.match((await agentLedger('upsert', { project_dir: other, items: [smt('双面贴片', undefined, 'user')] })).board.check[0], /对不上/u)
  assert.equal((await agentLedger('upsert', { project_dir: other, items: [{ id: 'MF3', kind: 'manufacturing', role: 'layers', source: 'user', text: '层数', value: '2' }] })).board.says, '板子尺寸：50 × 30 mm。别的要求：层数：2')
})

test('answer 改了板子大小：当场念回来，数字抄错的提醒', async (t) => {
  const dir = await project(t, [F1, M('M1', 'board', '板子尺寸', '50x30mm', 'assumed'), SIDE])
  const wrong = await answerWish({ project_dir: dir, answers: [{ id: 'M1', value: '60x30mm' }, { id: 'M2' }], approved_by: '板子改成 60x40，其他可以' })
  assert.equal(wrong.board.says, '板子尺寸：60 × 30 mm。别的要求：元件放哪面：只放顶面')
  assert.deepEqual(wrong.board.check, ['M1 写的是 60 × 30 mm，用户说的是 60 × 40 mm：请用户核对'])
  const other = await project(t, [F1, M('M1', 'board', '板子尺寸', '50x35mm', 'assumed'), SIDE])
  const caught = await answerWish({ project_dir: other, answers: [{ id: 'M1', value: '65x35mm' }], approved_by: '宽一点，60，层数改成 4 层' })
  assert.match(caught.board.check[0], /没找到 65/u)
  assert.match(caught.hint, /^先把 board\.says 和 board\.check 念给用户/u)
  const agreed = await project(t, [F1, M('M1', 'board', '板子尺寸', '50x35mm', 'assumed')])
  assert.equal((await answerWish({ project_dir: agreed, answers: [{ id: 'M1' }], approved_by: '可以，做 10 块' })).board.check, undefined, '原样同意的不核对')
  await assert.rejects(answerWish({ project_dir: other, answers: [{ id: 'M2', value: '只放顶面' }, { id: 'M1' }], approved_by: '可以' }), { code: 'BAD_ARGS' })
})

test('契约：板框写法不对的当场退回；画不出的形状记下来', async (t) => {
  const dir = await project(t)
  await assert.rejects(runLedger('init', { project_dir: dir, wish: 'w', items: [M('M1', 'board', '板子尺寸', '50x30mm，公差 ±0.2mm')] }), { code: 'BAD_ITEM', message: /^M1（role: board）: “公差 ±0.2mm” 不是板框的写法/u })
  await runLedger('init', { project_dir: dir, wish: 'w', items: [M('M1', 'board', '板子尺寸', '椭圆 50x30mm')] })
})

test('给模型的说明、schema 和 DSH 插件里都有 role，取值一致', () => {
  assert.match(INTAKE_INSTRUCTIONS, /每条 mechanical 约束都要写 role/u)
  assert.deepEqual(INTAKE_SCHEMA.properties.items.items.properties.role.enum, ROLES)
  assert.deepEqual(contractTool.parameters.items.items.properties.role.enum, ROLES)
})
