// 结构约束说的是什么，由拆约束的模型标在 role 里，程序照标记取用，不从文字里猜。
export const ROLES = ['board', 'board_limit', 'board_detail', 'other']

/** 给模型看的说明，拆约束的说明、schema 和 DSH 插件都用这一份。 */
export const ROLE_HELP = 'mechanical 约束必写，别的类别不写。board：整块板定下来的大小或轮廓，只能有一条；board_limit：只是板子大小的上限或下限，value 写“不超过 60x60mm”“不小于 40x20mm”或“宽不超过 25mm”；board_detail：另写一条的圆角、倒角、缺口、板内开槽；other：说的是别的，如屏幕、外壳、电池、底板、拼板的大小，安装孔，连接器位置，元件放哪面，禁放区'

/** 契约表格里跟在内容后面的说明。 */
export const ROLE_NAMES = { board: '整块板', board_limit: '板子大小的限度', board_detail: '板框的一部分' }

/** 标明了说的是板框：安装孔、连接器、放哪面都不用再从里面认。 */
export const isBoardItem = item => Object.hasOwn(ROLE_NAMES, item.role ?? '')
