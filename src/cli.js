#!/usr/bin/env node
// wishproof 命令行：任何 Agent 宿主都可以通过它使用内核。输出一律是一行 JSON。
import { access, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { COMMANDS, readOptions } from './cli-args.js'
import { filmBoard } from './board-film.js'
import { fetchDatasheet } from './datasheet.js'
import { doctor } from './doctor.js'
import { importDxf } from './dxf.js'
import { editorLibrary, queryLibrary } from './eda.js'
import { importKicad } from './kicad-import.js'
import { exportBoard } from './export.js'
import { openLayout } from './layout-read.js'
import { ACTIONS, LedgerError } from './ledger.js'
import { bindModule } from './module-bind.js'
import { checkFolder } from './module-cut.js'
import { drawModule } from './module-draw.js'
import { cutPlanned, planModules } from './module-plan.js'
import { reviewModules } from './module-review.js'
import { approveModule, editModule, listModules, retireModule } from './module-store.js'
import { agentLedger, answerWish, checkWish, defaultRunners, runWish } from './run.js'
import { recheckBoard } from './recheck.js'
import { statsMarkdown, statsWish } from './stats.js'

const USAGE = `用法：
  wishproof run      --dir <工程目录> [--wish "<一句话需求>"] [--args <JSON 文件>] [--data <JSON 文件>]   # 从当前状态往前推，停在需要外部输入或还没实现的地方
  wishproof check    --dir <工程目录> --data <JSON 文件>        # 只预检一个闸门的数据（budget、erc、module、integration、drc）：返回问题清单，不画、不登记
  wishproof answer   --dir <工程目录> [--args <JSON 文件>]      # 回答 run 提出的问题：{"answers":[{"id":"M1","value":"50x30mm"}],"approved_by":"用户回答的原话"}
  wishproof contract <${ACTIONS.join('|')}> --dir <工程目录> [--args <JSON 文件>]
  wishproof lib search --key <型号或料号> [--size 20] [--page 1] [--community]   # 搜嘉立创系统器件库
  wishproof lib get    --lcsc <C编号,C编号...>                                 # 按 C 编号核对器件
  wishproof datasheet  --dir <工程目录> --lcsc <C编号> [--mpn <型号>] [--out datasheets]   # 下载数据手册到工程目录
  wishproof kicad      --dir <结果目录> --src <KiCad 工程目录或文件> [--project <工程名>]        # 导入嘉立创EDA，逐引脚核对，出网表和分析报告
  wishproof kicad      --dir <结果目录> --repo <GitHub 仓库> [--commit <提交号>] [--path <仓库里的目录>] [--project <工程名>]
                       # 同一份文件再跑会接着用上次导入的工程；加 --fresh 重新导入
  wishproof layout     --dir <工程目录> --project <工程链接或 UUID> [--board <板名>] [--confirm "<用户原话>"] [--args <JSON 文件>] [--fresh]
                       # 原理图是用户现成的，只做布局布线：复制整个工程，读选定的板子，原工程只读。几块板子时先列出来，带 --board 再跑；
                       # 开工前把要确认的列出来问一次，用户同意后带 --confirm 再跑，副本的 PCB 这时清空；用户说网络认错了的，
                       # 用 --args 交 {"confirm":"<用户原话>","kinds":{"5V_USB":"power"}}；复制之后不再看原工程，要改原理图就在副本里改，再不带参数运行一次：
                       # 列出改了什么，只重做受影响的部分。还没开始画板、想从原工程重新来时加 --fresh
  wishproof recheck    --dir <工程目录> [--overwrite "<用户原话>"]
                       # 用户手工改过板子以后再查一遍：只读，错误和建议分开列；没有错误就记成新的基准，以后从它接着改。
                       # 用户不要手工改动、同意重画盖掉的，带 --overwrite 记下原话，再 run
  wishproof export     --dir <工程目录> [--anyway "<用户原话>"]
                       # 用户要程序导出制造文件时才用：先把板子查一遍，再导出 Gerber、BOM、贴片坐标并核对，放在 wish/out-r<版本>/。
                       # 板子有错误时先停下来，用户说照样导出才带 --anyway
  wishproof module plan  --from <kicad 的结果目录> [--plan <JSON 文件>]                     # 分配整块板的器件：不给 --plan 时返回材料和写法，给了就核对
  wishproof module cut   --from <kicad 的结果目录> --plan <分配表定稿> --id <模块> [--out library-draft]   # 按定稿切出一个模块，写成草稿
  wishproof module bind  --dir <模块目录> [--from <kicad 的结果目录>] [--args <JSON 文件>]     # 给每个器件对上立创的料：不给 --args 时返回要求和候选，给了就到库里核对
  wishproof module draw  --dir <模块目录> [--args <JSON 文件>] [--check]                       # 画模块的正式原理图：不给 --args 时返回要画什么，--check 只在本地核对
  wishproof module approve --dir <模块目录> --words <用户的原话> [--from <kicad 的结果目录>] [--private] [--delegate <谁代审>]   # 批准，换进模块库；代审过的再批准一次就是用户确认
  wishproof module edit   --id <模块>                            # 把库里的模块拷成草稿来改，版本加一
  wishproof module retire --id <模块> --reason <原因>            # 停用
  wishproof module list                                          # 模块库里有什么
  wishproof module review --from <kicad 的结果目录> --plan <分配表定稿> [--library <模块库目录>] [--out <文件>]       # 生成给人看的审核页：原理图按模块涂色，点器件看理由
  wishproof module check --dir <模块目录> [--from <kicad 的结果目录>]                       # 检查模块；给了 --from 再逐引脚核对回原网表
  wishproof dxf      --dir <工程目录> --file <DXF 文件> [--unit mm|cm|inch|mil] [--layer <图层>] [--scale 1] [--hole-max 6.3]
                       # 读结构图，把板框、开槽、安装孔转成契约的约束；整张图纸时先列候选，再带 --pick <编号> [--features 1,3 或 none] 跑
  wishproof film     --dir <工程目录> [--step 5] [--scale <倍数>]   # 板子画好以后补拍演示素材：3D 转一圈（每隔几度一张）、同角度的空板和装好的板、每层铜一张
  wishproof stats    --dir <工程目录> [--dir <另一个工程>...] [--top 10] [--md]   # 统计运行记录：每个闸门交了几次、退回的问题按规则各多少条；--md 输出给人看的表
  wishproof doctor                                              # 编辑器连没连上、现在是哪一版代码（code）

--args 指向一个 JSON 文件，内容是该操作的参数（wish、items、data、ids、reason、gate、status、evidence…）。
省略 --args 且标准输入不是终端时，从标准输入读 JSON。
run 不调用模型。新工程第一次 run 返回 needs_items：按其中的 instructions 和 schema 拆出约束，
写成 {"wish":"...","items":[...]} 用 --args 交回（wish 也可以用 --wish 给）。run 只在给了 --args 时读文件，不读标准输入。
闸门要数据时 run 返回 needs_data（guide 是这一步的说明文件，动手前先读），按 instructions 和 schema 产出后写成 {"data":{"<闸门>":{...}}} 用 --args 交回；
也可以把 {"<闸门>":{...}} 写成工程目录里的文件，用 --data 给出相对路径。坐标多的计划用脚本生成，先 check 到没有问题再 run。
板子查完就算做完，制造文件默认由用户在编辑器里导出，要对着看的东西在 run 返回的 handover 里。闸门不能用 contract gate 手工登记通过。
设环境变量 WISHPROOF_HOST、WISHPROOF_MODEL 时，运行记录的每一条都带上宿主和模型的名字，stats 里能看到。
对话文字和画图过程的截图默认存进 wish/film/，做演示视频用；WISHPROOF_CAPTURE=0 关掉，=full 时从空白画起、每一步一张。照存档数据重画时设 WISHPROOF_REPLAY=1，素材里会标明是重放。
run、check、lib、datasheet、module bind 可以加 --session <会话ID> 指定编辑器窗口，默认用第一个打开的。
参数和值之间用空格；写错的参数会报出来，不会执行。`

async function readStdin() {
  if (process.stdin.isTTY) return ''
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  return text
}

function projectDir(given) {
  if (given['--dir'] === undefined) throw new LedgerError('BAD_ARGS', '缺少 --dir')
  return resolve(given['--dir'])
}

/** --args 的文件：先按当前目录找，没有再到工程目录里找（--data 就是按工程目录算的）。 */
async function argsFile(given) {
  const places = [resolve(given['--args']), ...(typeof given['--dir'] === 'string' ? [resolve(given['--dir'], given['--args'])] : [])]
  for (const path of places) if (await access(path).then(() => true, () => false)) return path
  throw new LedgerError('NO_FILE', `找不到 --args 的文件，找过 ${[...new Set(places)].join('、')}`)
}

async function readArgs(given) {
  const raw = given['--args'] !== undefined ? await readFile(await argsFile(given), 'utf8') : await readStdin()
  return raw.trim() === '' ? {} : JSON.parse(raw)
}

// 数字参数：没给时是 undefined，写错时报出来。
function numeric(given, name) {
  const value = given[name]
  if (value === undefined) return undefined
  if (!Number.isFinite(Number(value))) throw new LedgerError('BAD_ARGS', `${name} 要写数`)
  return Number(value)
}

const library = given => editorLibrary({ session: given['--session'] })

async function run(given) {
  const args = given['--args'] !== undefined ? await readArgs(given) : {}
  return runWish({
    project_dir: projectDir(given),
    wish: given['--wish'] ?? args.wish,
    items: args.items,
    data: args.data,
    data_file: given['--data'],
    runners: defaultRunners({ session: given['--session'] }),
  })
}

function lib(action, given) {
  return queryLibrary(library(given), {
    action,
    key: given['--key'],
    size: numeric(given, '--size'),
    page: numeric(given, '--page'),
    community: given['--community'],
    lcsc: given['--lcsc'],
  })
}

function approve(given) {
  const by = given['--delegate']
  return approveModule({ dir: projectDir(given), words: given['--words'], from: given['--from'], private: given['--private'] === true, ...(by === undefined ? {} : { by, delegated: true }) })
}

async function dxf(given) {
  const dir = projectDir(given)
  const file = given['--file']
  if (file === undefined) throw new LedgerError('BAD_ARGS', '缺少 --file')
  const features = given['--features']
  return importDxf({
    project_dir: dir,
    file: resolve(file),
    unit: given['--unit'],
    layer: given['--layer'],
    pick: numeric(given, '--pick'),
    features: features === undefined ? undefined : features === 'none' ? [] : features.split(',').map(Number),
    scale: numeric(given, '--scale'),
    hole_max: numeric(given, '--hole-max'),
  })
}

async function layout(given) {
  const args = given['--args'] === undefined ? {} : await readArgs(given)
  if (args.confirm !== undefined && given['--confirm'] !== undefined) throw new LedgerError('BAD_ARGS', '--confirm 和 --args 文件里的 confirm 只给一个')
  return openLayout({ dir: projectDir(given), project: given['--project'], board: given['--board'], confirm: given['--confirm'] ?? args.confirm, kinds: args.kinds, fresh: given['--fresh'] === true })
}

async function stats(given) {
  if (given['--dir'] === undefined) throw new LedgerError('BAD_ARGS', '缺少 --dir')
  const top = numeric(given, '--top')
  if (top !== undefined && !(Number.isInteger(top) && top > 0)) throw new LedgerError('BAD_ARGS', '--top 要写正整数')
  const result = await statsWish({ dirs: given['--dir'], top })
  if (!given['--md']) return result
  process.stdout.write(statsMarkdown(result))
  return undefined
}

// 名字和 cli-args.js 里的 COMMANDS 一一对应。contract 另外要操作名，见 main。
const HANDLERS = {
  run,
  check: given => checkWish({ project_dir: projectDir(given), data_file: given['--data'], runners: defaultRunners({ session: given['--session'] }) }),
  answer: async given => answerWish({ ...(await readArgs(given)), project_dir: projectDir(given) }),
  'lib search': given => lib('search', given),
  'lib get': given => lib('get', given),
  datasheet: given => fetchDatasheet({ projectDir: projectDir(given), lcsc: given['--lcsc'], mpn: given['--mpn'], out: given['--out'] ?? 'datasheets', library: library(given) }),
  kicad: given => importKicad({ dir: projectDir(given), src: given['--src'], repo: given['--repo'], commit: given['--commit'], path: given['--path'], project: given['--project'], fresh: given['--fresh'] === true }),
  layout,
  recheck: given => recheckBoard({ dir: projectDir(given), overwrite: given['--overwrite'] }),
  export: given => exportBoard({ dir: projectDir(given), anyway: given['--anyway'] }),
  'module plan': given => planModules({ from: given['--from'], plan: given['--plan'] }),
  'module cut': given => cutPlanned({ from: given['--from'], plan: given['--plan'], id: given['--id'], out: given['--out'] }),
  'module bind': async given => bindModule({ dir: projectDir(given), from: given['--from'], choices: given['--args'] === undefined ? undefined : await readArgs(given) }, { library: library(given) }),
  'module draw': async given => drawModule({ dir: projectDir(given), drawing: given['--args'] === undefined ? undefined : await readArgs(given), check: given['--check'] === true }),
  'module approve': approve,
  'module edit': given => editModule({ id: given['--id'] }),
  'module retire': given => retireModule({ id: given['--id'], reason: given['--reason'] }),
  'module list': () => listModules(),
  'module review': given => reviewModules({ from: given['--from'], plan: given['--plan'], library: given['--library'], out: given['--out'] }),
  'module check': given => checkFolder({ dir: projectDir(given), from: given['--from'] }),
  dxf,
  film: given => filmBoard({ dir: projectDir(given), step: numeric(given, '--step'), scale: numeric(given, '--scale') }),
  stats,
  doctor: () => doctor(),
}

async function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${USAGE}\n`)
    return undefined
  }
  const [command, second, ...others] = argv
  if (command === 'contract') {
    if (!ACTIONS.includes(second)) throw new LedgerError('BAD_ACTION', `contract 后面跟 ${ACTIONS.join('、')}`)
    const given = readOptions('contract', others)
    return agentLedger(second, { ...(await readArgs(given)), project_dir: projectDir(given) })
  }
  const actions = Object.keys(COMMANDS).filter(name => name.startsWith(`${command} `)).map(name => name.slice(command.length + 1))
  if (actions.length > 0 && !actions.includes(second)) throw new LedgerError('BAD_ARGS', `${command} 后面跟 ${actions.join('、')}`)
  const name = actions.length > 0 ? `${command} ${second}` : command
  if (Object.hasOwn(HANDLERS, name)) return HANDLERS[name](readOptions(name, actions.length > 0 ? others : argv.slice(1)))
  process.stderr.write(`${command === undefined ? '' : `没有 ${command} 这个命令\n\n`}${USAGE}\n`)
  process.exitCode = 2
  return undefined
}

try {
  const value = await main()
  if (value !== undefined) process.stdout.write(`${JSON.stringify({ ok: true, value })}\n`)
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, code: error.code ?? 'ERROR', error: error.message })}\n`)
  process.exitCode = 1
}
