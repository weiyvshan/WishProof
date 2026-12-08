#!/usr/bin/env node
// wishproof 命令行：任何 Agent 宿主都可以通过它使用内核。输出一律是一行 JSON。
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { ACTIONS, LedgerError, runLedger } from './ledger.js'
import { answerWish, runWish } from './run.js'

const USAGE = `用法：
  wishproof run      --dir <工程目录> [--wish "<一句话需求>"] [--args <JSON 文件>]   # 从当前状态往前推，停在需要外部输入或还没实现的地方
  wishproof answer   --dir <工程目录> [--args <JSON 文件>]      # 回答 run 提出的问题：{"answers":[{"id":"M1","value":"50x30mm"}]}
  wishproof contract <${ACTIONS.join('|')}> --dir <工程目录> [--args <JSON 文件>]
  wishproof doctor

--args 指向一个 JSON 文件，内容是该操作的参数（wish、items、ids、reason、gate、status、evidence…）。
省略 --args 且标准输入不是终端时，从标准输入读 JSON。
run 不调用模型。新工程第一次 run 返回 needs_items：按其中的 instructions 和 schema 拆出约束，
写成 {"wish":"...","items":[...]} 用 --args 交回（wish 也可以用 --wish 给）。run 只在给了 --args 时读文件，不读标准输入。`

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
  return runWish({ project_dir: projectDir(argv), wish: option(argv, '--wish') ?? args.wish, items: args.items })
}

async function answer(argv) {
  return answerWish({ ...(await readArgs(argv)), project_dir: projectDir(argv) })
}

function doctor() {
  // Windows 上 lceda-pro 的输出要走 shell 管道才拿得到。
  const probe = spawnSync('lceda-pro doctor', { shell: true, encoding: 'utf8', timeout: 15000 })
  let editor
  try {
    editor = JSON.parse(probe.stdout).value
  } catch {
    editor = { connected: false, error: (probe.stderr || probe.error?.message || '没有输出').trim() }
  }
  return { node: process.version, editor }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  if (command === 'run') return run(rest)
  if (command === 'answer') return answer(rest)
  if (command === 'contract') return contract(rest)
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
