#!/usr/bin/env node
// wishproof 命令行：任何 Agent 宿主都可以通过它使用内核。输出一律是一行 JSON。
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fetchDatasheet } from './datasheet.js'
import { doctor } from './doctor.js'
import { importDxf } from './dxf.js'
import { editorLibrary, queryLibrary } from './eda.js'
import { importKicad } from './kicad-import.js'
import { runLayout } from './layout-read.js'
import { ACTIONS, LedgerError } from './ledger.js'
import { bindModule } from './module-bind.js'
import { checkFolder } from './module-cut.js'
import { drawModule } from './module-draw.js'
import { cutPlanned, planModules } from './module-plan.js'
import { reviewModules } from './module-review.js'
import { approveModule, editModule, listModules, retireModule } from './module-store.js'
import { agentLedger, answerWish, checkWish, defaultRunners, runWish } from './run.js'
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
  wishproof layout     --dir <工程目录> --project <工程链接或 UUID> [--board <板名>] [--confirm "<用户原话>"] [--fresh]
                       # 原理图是用户现成的，只做布局布线：复制整个工程，读选定的板子，原工程只读。几块板子时先列出来，带 --board 再跑；
                       # 原工程改过、还没开工时加 --fresh 重新复制
  wishproof module plan  --from <kicad 的结果目录> [--plan <JSON 文件>]                     # 分配整块板的器件：不给 --plan 时返回材料和写法，给了就核对
  wishproof module cut   --from <kicad 的结果目录> --plan <分配表定稿> --id <模块> [--out library-draft]   # 按定稿切出一个模块，写成草稿
  wishproof module bind  --dir <模块目录> [--from <kicad 的结果目录>] [--args <JSON 文件>]     # 给每个器件对上立创的料：不给 --args 时返回要求和候选，给了就到库里核对
  wishproof module draw  --dir <模块目录> [--args <JSON 文件>] [--check]                       # 画模块的正式原理图：不给 --args 时返回要画什么，--check 只在本地核对
  wishproof module approve --dir <模块目录> --words <用户的原话> [--from <kicad 的结果目录>] [--private] [--delegate <谁代审>]   # 批准，换进模块库；代审过的再批准一次就是用户确认
  wishproof module edit   --id <模块>                            # 把库里的模块拷成草稿来改，版本加一
  wishproof module retire --id <模块> --reason <原因>            # 停用
  wishproof module list                                          # 模块库里有什么
  wishproof module review --from <kicad 的结果目录> --plan <分配表定稿> [--out <文件>]       # 生成给人看的审核页：原理图按模块涂色，点器件看理由
  wishproof module check --dir <模块目录> [--from <kicad 的结果目录>]                       # 检查模块；给了 --from 再逐引脚核对回原网表
  wishproof dxf      --dir <工程目录> --file <DXF 文件> [--unit mm|cm|inch|mil] [--layer <图层>] [--scale 1] [--hole-max 6.3]
                       # 读结构图，把板框、开槽、安装孔转成契约的约束；整张图纸时先列候选，再带 --pick <编号> [--features 1,3 或 none] 跑
  wishproof stats    --dir <工程目录> [--dir <另一个工程>...] [--top 10] [--md]   # 统计运行记录：每个闸门交了几次、退回的问题按规则各多少条；--md 输出给人看的表
  wishproof doctor                                              # 编辑器连没连上、现在是哪一版代码（code）

--args 指向一个 JSON 文件，内容是该操作的参数（wish、items、data、ids、reason、gate、status、evidence…）。
省略 --args 且标准输入不是终端时，从标准输入读 JSON。
run 不调用模型。新工程第一次 run 返回 needs_items：按其中的 instructions 和 schema 拆出约束，
写成 {"wish":"...","items":[...]} 用 --args 交回（wish 也可以用 --wish 给）。run 只在给了 --args 时读文件，不读标准输入。
闸门要数据时 run 返回 needs_data（guide 是这一步的说明文件，动手前先读），按 instructions 和 schema 产出后写成 {"data":{"<闸门>":{...}}} 用 --args 交回；
也可以把 {"<闸门>":{...}} 写成工程目录里的文件，用 --data 给出相对路径。坐标多的计划用脚本生成，先 check 到没有问题再 run。
dfm、bom、export 不用交数据：run 从编辑器导出制造文件并核对，文件在 wish/out-r<版本>/。闸门不能用 contract gate 手工登记通过。
设环境变量 WISHPROOF_HOST、WISHPROOF_MODEL 时，运行记录的每一条都带上宿主和模型的名字，stats 里能看到。
用到编辑器的命令（run 的选型核对、lib、datasheet）都可以加 --session <会话ID>，默认用第一个打开的窗口。`

function option(argv, name) {
  const index = argv.indexOf(name)
  if (index === -1) return undefined
  // 漏写了值就报，不能把下一个参数当成值，也不能当成没写。
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) throw new LedgerError('BAD_ARGS', `${name} 后面没有写值`)
  return value
}

async function readStdin() {
  if (process.stdin.isTTY) return ''
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  return text
}

function projectDir(argv) {
  const dir = option(argv, '--dir')
  if (dir === undefined) throw new LedgerError('BAD_ARGS', '缺少 --dir')
  return resolve(dir)
}

async function readArgs(argv) {
  const file = option(argv, '--args')
  const raw = file !== undefined ? await readFile(file, 'utf8') : await readStdin()
  return raw.trim() === '' ? {} : JSON.parse(raw)
}

async function contract(argv) {
  return agentLedger(argv[0], { ...(await readArgs(argv)), project_dir: projectDir(argv) })
}

async function run(argv) {
  const args = option(argv, '--args') !== undefined ? await readArgs(argv) : {}
  return runWish({
    project_dir: projectDir(argv),
    wish: option(argv, '--wish') ?? args.wish,
    items: args.items,
    data: args.data,
    data_file: option(argv, '--data'),
    runners: defaultRunners({ session: option(argv, '--session') }),
  })
}

async function lib(argv) {
  const [action, ...rest] = argv
  if (action !== 'search' && action !== 'get') throw new LedgerError('BAD_ARGS', 'lib 后面跟 search 或 get')
  return queryLibrary(editorLibrary({ session: option(rest, '--session') }), {
    action,
    key: option(rest, '--key'),
    size: Number(option(rest, '--size') ?? 20),
    page: Number(option(rest, '--page') ?? 1),
    community: rest.includes('--community'),
    lcsc: option(rest, '--lcsc'),
  })
}

async function datasheet(argv) {
  return fetchDatasheet({
    projectDir: projectDir(argv),
    lcsc: option(argv, '--lcsc'),
    mpn: option(argv, '--mpn'),
    out: option(argv, '--out') ?? 'datasheets',
    library: editorLibrary({ session: option(argv, '--session') }),
  })
}

async function kicad(argv) {
  return importKicad({ dir: projectDir(argv), src: option(argv, '--src'), repo: option(argv, '--repo'), commit: option(argv, '--commit'), path: option(argv, '--path'), project: option(argv, '--project'), fresh: argv.includes('--fresh') })
}

async function layout(argv) {
  return runLayout({ dir: projectDir(argv), project: option(argv, '--project'), board: option(argv, '--board'), confirm: option(argv, '--confirm'), fresh: argv.includes('--fresh') })
}

async function moduleCommand([action, ...rest]) {
  if (action === 'plan') return planModules({ from: option(rest, '--from'), plan: option(rest, '--plan') })
  if (action === 'cut') return cutPlanned({ from: option(rest, '--from'), plan: option(rest, '--plan'), id: option(rest, '--id'), out: option(rest, '--out') })
  if (action === 'bind') return bindModule({ dir: projectDir(rest), from: option(rest, '--from'), choices: option(rest, '--args') === undefined ? undefined : await readArgs(rest) }, { library: editorLibrary({ session: option(rest, '--session') }) })
  if (action === 'draw') return drawModule({ dir: projectDir(rest), drawing: option(rest, '--args') === undefined ? undefined : await readArgs(rest), check: rest.includes('--check') })
  if (action === 'approve') { const by = option(rest, '--delegate'); return approveModule({ dir: projectDir(rest), words: option(rest, '--words'), from: option(rest, '--from'), private: rest.includes('--private'), ...(by === undefined ? {} : { by, delegated: true }) }) }
  if (action === 'edit') return editModule({ id: option(rest, '--id') })
  if (action === 'retire') return retireModule({ id: option(rest, '--id'), reason: option(rest, '--reason') })
  if (action === 'list') return listModules()
  if (action === 'review') return reviewModules({ from: option(rest, '--from'), plan: option(rest, '--plan'), library: option(rest, '--library'), out: option(rest, '--out') })
  if (action === 'check') return checkFolder({ dir: projectDir(rest), from: option(rest, '--from') })
  throw new LedgerError('BAD_ARGS', 'module 后面跟 plan、cut、check、bind、draw、review、approve、edit、retire 或 list')
}

// 数字参数：没给时是 undefined，写错时报出来。
function numeric(argv, name) {
  const value = option(argv, name)
  if (value === undefined) return undefined
  if (value.trim() === '' || !Number.isFinite(Number(value))) throw new LedgerError('BAD_ARGS', `${name} 要写数`)
  return Number(value)
}

async function dxf(argv) {
  const dir = projectDir(argv)
  const file = option(argv, '--file')
  if (file === undefined) throw new LedgerError('BAD_ARGS', '缺少 --file')
  const features = option(argv, '--features')
  return importDxf({
    project_dir: dir,
    file: resolve(file),
    unit: option(argv, '--unit'),
    layer: option(argv, '--layer'),
    pick: numeric(argv, '--pick'),
    features: features === undefined ? undefined : features === 'none' ? [] : features.split(',').map(Number),
    scale: numeric(argv, '--scale'),
    hole_max: numeric(argv, '--hole-max'),
  })
}

async function answer(argv) {
  return answerWish({ ...(await readArgs(argv)), project_dir: projectDir(argv) })
}

function options(argv, name) {
  return argv.flatMap((value, index) => (value === name && argv[index + 1] !== undefined ? [argv[index + 1]] : []))
}

async function stats(argv) {
  const dirs = options(argv, '--dir')
  if (dirs.length === 0) throw new LedgerError('BAD_ARGS', '缺少 --dir')
  const top = option(argv, '--top')
  if (top !== undefined && !(Number.isInteger(Number(top)) && Number(top) > 0)) throw new LedgerError('BAD_ARGS', '--top 要写正整数')
  const result = await statsWish({ dirs, ...(top !== undefined ? { top: Number(top) } : {}) })
  if (!argv.includes('--md')) return result
  process.stdout.write(statsMarkdown(result))
  return undefined
}

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  if (command === 'run') return run(rest)
  if (command === 'check') return checkWish({ project_dir: projectDir(rest), data_file: option(rest, '--data'), runners: defaultRunners({ session: option(rest, '--session') }) })
  if (command === 'answer') return answer(rest)
  if (command === 'contract') return contract(rest)
  if (command === 'lib') return lib(rest)
  if (command === 'datasheet') return datasheet(rest)
  if (command === 'kicad') return kicad(rest)
  if (command === 'layout') return layout(rest)
  if (command === 'module') return moduleCommand(rest)
  if (command === 'dxf') return dxf(rest)
  if (command === 'stats') return stats(rest)
  if (command === 'doctor') return doctor()
  process.stderr.write(`${USAGE}\n`)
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
