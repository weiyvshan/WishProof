#!/usr/bin/env node
// wishproof 命令行：任何 Agent 宿主都可以通过它使用内核。输出一律是一行 JSON。
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fetchDatasheet } from './datasheet.js'
import { cli, editorLibrary } from './eda.js'
import { ACTIONS, LedgerError, runLedger } from './ledger.js'
import { answerWish, defaultRunners, runWish } from './run.js'

const USAGE = `用法：
  wishproof run      --dir <工程目录> [--wish "<一句话需求>"] [--args <JSON 文件>]   # 从当前状态往前推，停在需要外部输入或还没实现的地方
  wishproof answer   --dir <工程目录> [--args <JSON 文件>]      # 回答 run 提出的问题：{"answers":[{"id":"M1","value":"50x30mm"}]}
  wishproof contract <${ACTIONS.join('|')}> --dir <工程目录> [--args <JSON 文件>]
  wishproof lib search --key <型号或料号> [--size 20] [--page 1] [--community]   # 搜嘉立创系统器件库
  wishproof lib get    --lcsc <C编号,C编号...>                                 # 按 C 编号核对器件
  wishproof datasheet  --dir <工程目录> --lcsc <C编号> [--mpn <型号>] [--out datasheets]   # 下载数据手册到工程目录
  wishproof doctor

--args 指向一个 JSON 文件，内容是该操作的参数（wish、items、data、ids、reason、gate、status、evidence…）。
省略 --args 且标准输入不是终端时，从标准输入读 JSON。
run 不调用模型。新工程第一次 run 返回 needs_items：按其中的 instructions 和 schema 拆出约束，
写成 {"wish":"...","items":[...]} 用 --args 交回（wish 也可以用 --wish 给）。run 只在给了 --args 时读文件，不读标准输入。
闸门要数据时 run 返回 needs_data，按 instructions 和 schema 产出后写成 {"data":{"<闸门>":{...}}} 用 --args 交回。
用到编辑器的命令（run 的选型核对、lib、datasheet）都可以加 --session <会话ID>，默认用第一个打开的窗口。`

function option(argv, name) {
  const index = argv.indexOf(name)
  return index === -1 ? undefined : argv[index + 1]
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
  return runLedger(argv[0], { ...(await readArgs(argv)), project_dir: projectDir(argv) })
}

async function run(argv) {
  const args = option(argv, '--args') !== undefined ? await readArgs(argv) : {}
  return runWish({
    project_dir: projectDir(argv),
    wish: option(argv, '--wish') ?? args.wish,
    items: args.items,
    data: args.data,
    runners: defaultRunners({ session: option(argv, '--session') }),
  })
}

async function lib(argv) {
  const [action, ...rest] = argv
  const library = editorLibrary({ session: option(rest, '--session') })
  if (action === 'search') {
    const key = option(rest, '--key')
    if (!key) throw new LedgerError('BAD_ARGS', 'lib search 需要 --key')
    return library.search(key, {
      size: Number(option(rest, '--size') ?? 20),
      page: Number(option(rest, '--page') ?? 1),
      community: rest.includes('--community'),
    })
  }
  if (action === 'get') {
    const ids = (option(rest, '--lcsc') ?? '').split(/[,\s]+/u).map(id => id.trim().toUpperCase()).filter(Boolean)
    if (ids.length === 0) throw new LedgerError('BAD_ARGS', 'lib get 需要 --lcsc C编号，多个用逗号隔开')
    const items = await library.getByLcscIds(ids)
    const found = new Set(items.map(item => item.lcsc))
    return { items, missing: ids.filter(id => !found.has(id)) }
  }
  throw new LedgerError('BAD_ARGS', 'lib 后面跟 search 或 get')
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

async function answer(argv) {
  return answerWish({ ...(await readArgs(argv)), project_dir: projectDir(argv) })
}

async function doctor() {
  const probe = await cli(['doctor'], { timeoutMs: 15000 })
  const editor = probe.ok ? probe.value : { connected: false, error: probe.error?.message ?? '没有输出' }
  return { node: process.version, editor }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  if (command === 'run') return run(rest)
  if (command === 'answer') return answer(rest)
  if (command === 'contract') return contract(rest)
  if (command === 'lib') return lib(rest)
  if (command === 'datasheet') return datasheet(rest)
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
