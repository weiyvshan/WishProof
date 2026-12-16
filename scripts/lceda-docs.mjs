// 把 lceda-pro 命令行自带的帮助和 `doc api` / `doc format`（可选 `doc external`）的接口文档整套导出到 docs/lceda-pro，供离线查询。
// 用法：node scripts/lceda-docs.mjs [--session <会话号>]   给了会话才导出 external（扩展注入的接口，要有窗口）。
// 编辑器升级后重跑一遍即可覆盖。

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'lceda-pro')
const EXE = process.env.LCEDA_PRO
  ?? ['C:\\Program Files\\lceda-pro\\lceda-pro.exe', 'D:\\Program Files\\lceda-pro\\lceda-pro.exe'].find(p => existsSync(p))
  ?? 'lceda-pro'
const session = process.argv.includes('--session') ? process.argv[process.argv.indexOf('--session') + 1] : undefined

function run(args) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  return new Promise((resolve, reject) => {
    execFile(EXE, args, { env, encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => {
      if (error && !stdout) reject(error)
      else resolve(stdout.replace(/^\s+/, ''))
    })
  })
}

async function json(args) {
  const text = await run(args)
  const envelope = JSON.parse(text.slice(text.indexOf('{')))
  if (!envelope.ok) throw new Error(`${args.join(' ')}：${JSON.stringify(envelope.error)}`)
  return envelope.value
}

/** 并发跑一批任务，限制同时进行的个数。 */
async function pool(items, size, task) {
  const results = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await task(items[i], i)
    }
  }))
  return results
}

const safe = name => name.replace(/[^\w.-]/g, '_')
/**
 * 给每个条目定文件名。Windows 的文件名不分大小写，只差大小写的条目（doc api 里的类 EDA 和全局入口 eda）
 * 会写进同一个文件、后写的盖掉先写的，所以按总表顺序，撞名的第二个起加 _2、_3。
 */
function fileStems(names) {
  const seen = new Map()
  const stems = new Map()
  for (const name of names) {
    const key = safe(name).toLowerCase()
    const n = (seen.get(key) ?? 0) + 1
    seen.set(key, n)
    stems.set(name, n === 1 ? safe(name) : `${safe(name)}_${n}`)
  }
  return stems
}
const write = async (path, content) => {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n', 'utf8')
}

// ---- 命令行帮助 ----
async function dumpHelp() {
  const root = await run(['--help'])
  await write(join(OUT, 'cli', 'lceda-pro.txt'), root)
  const commands = []
  let group
  for (const line of root.split(/\r?\n/)) {
    if (/^Global flags/.test(line)) break
    const top = line.match(/^ {2}([a-z][\w-]*)(\/)?\s/)
    const sub = line.match(/^ {4}([a-z][\w-]*)\s/)
    if (top) { group = top[2] ? top[1] : undefined; commands.push([top[1]]) }
    else if (sub && group) commands.push([group, sub[1]])
  }
  commands.push(['--mcp'])
  await pool(commands, 6, async words => {
    await write(join(OUT, 'cli', `${words.join('.').replace(/^--/, '')}.txt`), await run([...words, '--help']))
  })
  return commands.map(words => words.join(' '))
}

// ---- doc api / format / external ----
async function dumpNamespace(ns, extra = []) {
  const surface = await json(['doc', ns, ...extra])
  const dir = join(OUT, ns)
  await write(join(dir, '_index.json'), surface)
  const names = (surface.types ?? surface.groups ?? []).map(t => t.name)
  const stems = fileStems(names)
  const renamed = names.filter(name => stems.get(name) !== safe(name)).map(name => `${name} → ${ns}/${stems.get(name)}.json`)
  const failed = []
  await pool(names, 8, async name => {
    try {
      const detail = await json(['doc', ns, ...extra, '--class-name', name])
      if (Array.isArray(detail.methods) && detail.methods.length > 0) {
        detail.methodDetails = {}
        for (const method of detail.methods) {
          try { detail.methodDetails[method.name] = await json(['doc', ns, ...extra, '--class-name', name, '--method-name', method.name]) }
          catch (error) { failed.push(`${name}.${method.name}`); detail.methodDetails[method.name] = { error: String(error.message ?? error) } }
        }
      }
      await write(join(dir, `${stems.get(name)}.json`), detail)
    } catch (error) {
      failed.push(name)
    }
  })
  // 一张按名字排序的总表，方便 grep。
  const rows = (surface.types ?? surface.groups ?? []).map(t => `| ${t.name} | ${(t.comment ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')} | ${t.visibility ?? ''} |`)
  await write(join(dir, '_index.md'), `# doc ${ns}\n\n${surface.description ?? ''}\n\n| 名称 | 说明 | 可见性 |\n| --- | --- | --- |\n${rows.join('\n')}\n`)
  return { count: names.length, failed, renamed }
}

await rm(OUT, { recursive: true, force: true })
const version = (await run(['--help'])).split(/\r?\n/)[0].trim()
const commands = await dumpHelp()
const api = await dumpNamespace('api')
const format = await dumpNamespace('format')
let externalError
const external = session ? await dumpNamespace('external', ['--session', session]).catch(error => { externalError = String(error.message ?? error); return undefined }) : undefined

await write(join(OUT, 'README.md'), `# lceda-pro 文档快照

由 \`node scripts/lceda-docs.mjs${session ? ' --session <会话号>' : ''}\` 从本机的 lceda-pro 导出，版本：**${version}**，导出时间 ${new Date().toISOString().slice(0, 10)}。
编辑器升级后重跑一遍覆盖。查接口以这里（或现场跑 \`lceda-pro doc api\`）为准，不要凭记忆。

- \`cli/\`：命令行帮助，每个命令一个文件（\`session.close.txt\` 即 \`lceda-pro session close --help\`）。共 ${commands.length} 个命令。
- \`api/\`：\`doc api\`，编辑器静态 API（\`eda.*\`）。共 ${api.count} 个类 / 接口 / 枚举 / 类型。\`_index.md\` 是总表；\`<名称>.json\` 是 \`--class-name\` 的结果，类的 \`methodDetails\` 里是每个方法 \`--method-name\` 的完整说明（参数、返回、备注、示例）。\`_index.json\` 的 \`callConventions.classToProperty\` 是类名到 \`eda.xxx\` 属性名的对照。
- \`format/\`：\`doc format\`，eprj3 本地文件格式。共 ${format.count} 个类型。
${external ? `- \`external/\`：\`doc external\`，扩展注入的接口。共 ${external.count} 组。\n` : `- \`external/\`：没有导出（要有编辑器会话，加 \`--session <会话号>\` 重跑${externalError ? `；这次失败：${externalError}` : ''}）。\n`}
查法举例：\`grep -l "addIntoBom" docs/lceda-pro/api/*.json\`，或打开 \`api/SCH_PrimitiveComponent.json\` 看 \`methodDetails.modify\`。
${[...api.renamed, ...format.renamed, ...(external?.renamed ?? [])].length ? `\n只差大小写的条目，文件名加了序号：${[...api.renamed, ...format.renamed, ...(external?.renamed ?? [])].join('、')}\n` : ''}${[...api.failed, ...format.failed, ...(external?.failed ?? [])].length ? `\n导出失败的条目：${[...api.failed, ...format.failed, ...(external?.failed ?? [])].join('、')}\n` : ''}`)

console.log(JSON.stringify({ version, commands: commands.length, api, format, external }, null, 2))
