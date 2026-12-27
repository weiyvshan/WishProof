import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { COMMANDS, readOptions } from '../src/cli-args.js'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const cli = (args, input = '') => {
  const { stdout, stderr, status } = spawnSync(process.execPath, [join(ROOT, 'src/cli.js'), ...args], { encoding: 'utf8', input })
  return { stdout, stderr, status }
}
const answer = (args, input) => { const { stdout, stderr } = cli(args, input); assert.equal(stderr, '', args.join(' ')); return JSON.parse(stdout) }
const why = (command, ...argv) => { try { readOptions(command, argv) } catch (error) { assert.equal(error.code, 'BAD_ARGS'); return error.message } return undefined }

test('参数：带值的、不带值的、可以写几次的', () => {
  assert.deepEqual(readOptions('stats', ['--dir', 'a', '--md', '--dir', 'b', '--top', '3']), { '--dir': ['a', 'b'], '--md': true, '--top': '3' })
  assert.deepEqual(readOptions('run', ['--dir', '-x', '--wish', '做一块板，3.3V = 供电']), { '--dir': '-x', '--wish': '做一块板，3.3V = 供电' })
  assert.deepEqual(readOptions('doctor', []), {})
})

test('参数：写错的都报出来，猜得到想写哪个就说', () => {
  assert.match(why('stats', '--dir', 'a', '--topp', '3'), /^不认识的参数 --topp，是不是想写 --top？stats 能用的参数：--dir、--top、--md$/u)
  for (const [token, want] of [['-dir', '--dir'], ['—dir', '--dir'], ['--DIR', '--dir'], ['--dri', '--dir'], ['--hole_max', '--hole-max']]) assert.match(why('dxf', token, 'a'), new RegExp(`是不是想写 ${want}？`, 'u'), token)
  for (const [command, token, want] of [['stats', '-d', '--dir'], ['dxf', '--hole', '--hole-max'], ['run', '--arg', '--args']]) assert.match(why(command, token, 'a'), new RegExp(`是不是想写 ${want}？`, 'u'), token)
  // 猜不准就不猜
  for (const [command, token] of [['run', '--path'], ['lib search', '--name'], ['module edit', '--kind'], ['stats', '--type'], ['run', '--']]) assert.doesNotMatch(why(command, token, 'a'), /是不是/u, token)
  assert.match(why('answer', '--dir', 'a', '--session', 'b'), /^不认识的参数 --session。answer 能用的参数/u)
  assert.match(why('module list', '--dir', 'a'), /module list 不用带参数/u)
  assert.match(why('stats', '--dir', 'a', '--top=3'), /不用等号：--top 3$/u)
  assert.match(why('run', '--dir', 'a', '--wish', '做一块', '呼吸灯'), /多出来的“呼吸灯”.*引号/u)
  assert.match(why('run', '--dir', 'a', '--dir', 'b'), /--dir 写了两次/u)
  for (const argv of [['--dir'], ['--dir', '--md'], ['--dir', '']]) assert.match(why('stats', ...argv), /^--dir 后面没有写值$/u)
})

// 从一行命令里取出命令名和参数名；认不出命令的返回 undefined。
function mentioned(line) {
  const [first, second] = line.split(/\s+/u)
  const name = COMMANDS[`${first} ${second}`] ? `${first} ${second}` : COMMANDS[first] ? first : undefined
  return name && { name, options: [...line.matchAll(/(?<![\w-])--[a-z][a-z-]*/gu)].map(match => match[0]) }
}

test('用法说明和程序认的参数一致', async () => {
  const usage = cli(['--help'])
  assert.deepEqual([usage.status, usage.stderr], [0, ''])
  const seen = {}
  let current
  for (const line of usage.stdout.split('\n\n')[0].split('\n').slice(1)) {
    const text = line.trim()
    if (text.startsWith('wishproof ')) {
      // contract 后面写的是 <init|upsert|…>
      const found = mentioned(text.slice(10).split(/\s#/u)[0])
      assert.ok(found, line)
      current = found.name
      seen[current] = [...(seen[current] ?? []), ...found.options]
    } else seen[current].push(...[...text.matchAll(/--[a-z][a-z-]*/gu)].map(match => match[0]))
  }
  const session = Object.keys(COMMANDS).filter(name => COMMANDS[name].values?.includes('--session'))
  assert.deepEqual(session, ['run', 'check', 'lib search', 'lib get', 'datasheet', 'module bind'])
  assert.match(usage.stdout, /run、check、lib、datasheet、module bind 可以加 --session/u)
  assert.deepEqual(Object.keys(seen).sort(), Object.keys(COMMANDS).sort())
  for (const [name, { values = [], flags = [] }] of Object.entries(COMMANDS)) {
    assert.deepEqual([...new Set(seen[name])].sort(), [...values, ...flags].filter(option => option !== '--session').sort(), name)
  }
})

test('文档和提示里写的命令，参数程序都认', async () => {
  const files = ['README.md']
  for (const dir of ['skills/wishproof', 'skills/wishproof/guide', 'docs', 'src', 'src/gates', 'examples/case1-breathing-led', 'examples/case2-esp32-temp-humidity']) {
    for (const file of await readdir(join(ROOT, dir))) if (/\.(?:md|js)$/u.test(file) && file !== 'cli.js') files.push(`${dir}/${file}`)
  }
  let count = 0
  for (const file of files) {
    for (const [, line] of (await readFile(join(ROOT, file), 'utf8')).matchAll(/(?:wishproof|node src\/cli\.js) ([a-z][^\r\n`#]*)/gu)) {
      const found = mentioned(line)
      if (found === undefined) continue
      const { values = [], flags = [] } = COMMANDS[found.name]
      for (const option of found.options) { count += 1; assert.ok([...values, ...flags, '--help'].includes(option), `${file}：${line}`) }
    }
  }
  assert.ok(count > 40, `只找到 ${count} 处`)
})

test('命令行：参数写错时什么都不做；结果是一行 JSON', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wishproof-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const items = join(dir, 'items.json')
  await writeFile(items, JSON.stringify({ wish: '小灯板', items: [{ id: 'F1', kind: 'function', source: 'user', text: '亮灯' }, { id: 'M1', kind: 'mechanical', role: 'board', source: 'assumed', text: '板子尺寸', value: '30x20mm' }] }))
  const wrong = cli(['run', '--dir', dir, '--arg', items])
  assert.equal(wrong.status, 1)
  assert.match(JSON.parse(wrong.stdout).error, /不认识的参数 --arg，是不是想写 --args？/u)
  assert.deepEqual(await readdir(dir), ['items.json'], '没有建工程')

  assert.equal(answer(['run', '--dir', dir, '--wish', '小灯板']).value.state, 'needs_items')
  assert.equal(answer(['run', '--dir', dir, '--args', items]).value.state, 'needs_input')
  // --args 写相对路径时，当前目录没有就到工程目录里找
  const near = join(dir, 'near')
  await mkdir(near)
  await writeFile(join(near, 'only-here.json'), await readFile(items, 'utf8'))
  assert.equal(answer(['run', '--dir', near, '--args', 'only-here.json']).value.state, 'needs_input')
  assert.equal(answer(['run', '--dir', near, '--args', 'nowhere.json']).code, 'NO_FILE')
  // answer、contract 没给 --args 时从标准输入读
  assert.equal(answer(['answer', '--dir', dir], JSON.stringify({ answers: [{ id: 'M1' }], approved_by: '可以' })).ok, true)
  assert.equal(JSON.parse(await readFile(join(dir, 'wish/contract.json'), 'utf8')).items.M1.source, 'user')
  assert.equal(answer(['contract', 'status', '--dir', dir]).value.summary.revision, 1)
  assert.equal(answer(['contract', 'stauts', '--dir', dir]).code, 'BAD_ACTION')
  assert.equal(answer(['stats', '--dir', dir, '--top', '3']).value.projects.length, 1)
  assert.match(cli(['stats', '--dir', dir, '--md']).stdout, /^[^{]/u)
  assert.equal(answer(['check', '--dir', dir, '--data', 'none.json']).ok, false)
})

test('命令行：每个命令都接得上，缺的参数由命令自己报', () => {
  const says = (args, pattern) => { const result = answer(args); assert.equal(result.ok, false, args.join(' ')); assert.match(result.error, pattern, args.join(' ')) }
  for (const args of [['run'], ['check'], ['answer'], ['contract', 'status'], ['datasheet'], ['kicad'], ['layout'], ['module', 'bind'], ['module', 'draw'], ['module', 'approve'], ['module', 'check'], ['dxf'], ['stats']]) says(args, /^缺少 --dir$/u)
  says(['dxf', '--dir', 'x'], /缺少 --file/u)
  says(['dxf', '--dir', 'x', '--file', 'y', '--scale', '1:2'], /--scale 要写数/u)
  says(['stats', '--dir', 'x', '--top', '1.5'], /--top 要写正整数/u)
  says(['lib', 'search'], /search 需要 key/u)
  says(['lib', 'search', '--key', 'a', '--size', '2o'], /--size 要写数/u)
  says(['lib', 'search', '--key', 'a', '--page', '0'], /page 要是正整数/u)
  says(['lib', 'get'], /get 需要 lcsc/u)
  says(['lib', 'find'], /lib 后面跟 search、get/u)
  says(['module'], /module 后面跟 plan、cut/u)
  for (const action of ['plan', 'cut', 'edit', 'retire', 'review']) says(['module', action], /./u)
  assert.equal(answer(['module', 'list']).value.modules.length > 0, true)
  const unknown = cli(['runn'])
  assert.deepEqual([unknown.status, unknown.stdout], [2, ''])
  assert.match(unknown.stderr, /^没有 runn 这个命令/u)
})
