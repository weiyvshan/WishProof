// 结构约束说的是什么，由拆约束的模型标在 role 里，程序照标记取用，不从文字里猜。
const MECHANICAL = ['board', 'board_limit', 'board_detail', 'hole', 'place', 'sides', 'keepout', 'relax', 'other']
const MANUFACTURING = ['layers', 'labels', 'smt', 'panel', 'other']
/** 要写 role 的类别各有哪几种。 */
export const ROLES_OF = { mechanical: MECHANICAL, manufacturing: MANUFACTURING }
export const ROLES = [...new Set([...MECHANICAL, ...MANUFACTURING])]
/** 整份契约只能有一条的。 */
export const ONLY_ONE = { sides: '整块板的元件放哪面只能有一条；点名某个器件放哪面的标 place', layers: '层数只能有一条', smt: '贴片用哪一种只能有一条', panel: '拼板的要求只能有一条' }

/** 给模型看的说明，拆约束的说明、schema 和 DSH 插件都用这一份。 */
export const ROLE_HELP = 'mechanical 和 manufacturing 约束必写，别的类别不写。mechanical：board：整块板定下来的大小或轮廓，只能有一条；board_limit：只是板子大小的上限或下限，value 写“不超过 60x60mm”“不小于 40x20mm”或“宽不超过 25mm”；board_detail：另写一条的圆角、倒角、缺口、板内开槽；hole：安装孔，value 写“3.2mm @ (4,4) (46,4)”；place：连接器固定在哪、某个器件放哪面，text 写是哪个器件，value 写“朝左，中心离下边 15mm”或“放底面”；sides：整块板的元件放哪面，只能有一条，value 写“只放顶面”“只放底面”或“两面都可以放”；keepout：某块地方不放元件，value 写“底面 20x10mm @ (25,15)”，不写哪面就是两面都不放；relax：用户同意的放宽，value 写“J1 背面可以放元件”或“U2 的输入电容可以放另一面”；other：说的是别的，如屏幕、外壳、电池、底板、拼板的大小，元件限高。manufacturing：layers：层数，value 写“2”或“4”；labels：位号丝印哪些可以不印，value 写“放不下的可以不印”；smt：贴片用哪一种，value 写“标准型”或“经济型”；panel：拼板和工艺边，value 写“不拼板”或“拼板，…”；other：说的是别的，如板厂、板厚、表面工艺'

/** 契约表格里跟在内容后面的说明。 */
export const ROLE_NAMES = { board: '整块板', board_limit: '板子大小的限度', board_detail: '板框的一部分' }

/** 标明了说的是板框。 */
export const isBoardItem = item => Object.hasOwn(ROLE_NAMES, item.role ?? '')
