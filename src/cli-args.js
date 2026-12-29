// 命令行参数的核对。写错的参数名要报出来：悄悄忽略的话，结果看着正常，其实没照用户说的做。
import { LedgerError } from './ledger.js'

// 每个命令认哪些参数：values 后面跟一个值，flags 不跟值，repeat 是可以写几次的。
// 加了参数，cli.js 里的用法说明也要写；test/cli.test.js 会对照这两处。
export const COMMANDS = {
  run: { values: ['--dir', '--wish', '--args', '--data', '--session'] },
  check: { values: ['--dir', '--data', '--session'] },
  answer: { values: ['--dir', '--args'] },
  contract: { values: ['--dir', '--args'] },
  'lib search': { values: ['--key', '--size', '--page', '--session'], flags: ['--community'] },
  'lib get': { values: ['--lcsc', '--session'] },
  datasheet: { values: ['--dir', '--lcsc', '--mpn', '--out', '--session'] },
  kicad: { values: ['--dir', '--src', '--repo', '--commit', '--path', '--project'], flags: ['--fresh'] },
  layout: { values: ['--dir', '--project', '--board', '--confirm', '--args'], flags: ['--fresh'] },
  recheck: { values: ['--dir', '--overwrite'] },
  export: { values: ['--dir', '--anyway'] },
  'module plan': { values: ['--from', '--plan'] },
  'module cut': { values: ['--from', '--plan', '--id', '--out'] },
  'module bind': { values: ['--dir', '--from', '--args', '--session'] },
  'module draw': { values: ['--dir', '--args'], flags: ['--check'] },
  'module approve': { values: ['--dir', '--words', '--from', '--delegate'], flags: ['--private'] },
  'module edit': { values: ['--id'] },
  'module retire': { values: ['--id', '--reason'] },
  'module list': {},
  'module review': { values: ['--from', '--plan', '--library', '--out'] },
  'module check': { values: ['--dir', '--from'] },
  dxf: { values: ['--dir', '--file', '--unit', '--layer', '--pick', '--features', '--scale', '--hole-max'] },
  film: { values: ['--dir', '--step', '--scale'] },
  stats: { values: ['--dir', '--top'], flags: ['--md'], repeat: ['--dir'] },
  doctor: {},
}

const bad = message => { throw new LedgerError('BAD_ARGS', message) }

/** 改几处能变成另一个词：增、删、换一个字母，或相邻两个写反，各算一处。 */
function editDistance(a, b) {
  const rows = [Array.from({ length: b.length + 1 }, (_, j) => j)]
  for (let i = 1; i <= a.length; i++) {
    rows[i] = [i]
    for (let j = 1; j <= b.length; j++) {
      const swapped = i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1] ? rows[i - 2][j - 2] + 1 : Infinity
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1), swapped)
    }
  }
  return rows[a.length][b.length]
}

/** 写错的参数多半想写哪个：横线写错的、大小写不对的、只写了开头的、差一两个字母的。猜不准时返回 undefined。 */
function meant(token, known) {
  const name = text => text.replace(/^[-–—−]+/u, '').toLowerCase()
  const word = name(token)
  if (word === '') return undefined
  const starts = known.filter(option => name(option).startsWith(word))
  if (starts.length === 1) return starts[0]
  if (word.length < 3) return undefined
  const [best, next] = known.map(option => ({ option, off: editDistance(word, name(option)) })).sort((a, b) => a.off - b.off)
  return best !== undefined && best.off <= (word.length > 5 ? 2 : 1) && best.off !== next?.off ? best.option : undefined
}

/**
 * 把一个命令后面的参数读成 {参数名: 值}：带值的是字符串，不带值的是 true，可以写几次的是数组。
 * 不认识的、漏了值的、重复的、多出来的都报 BAD_ARGS，什么都不做。
 * @param {string} command COMMANDS 里的名字
 * @param {string[]} argv 命令后面的部分
 */
export function readOptions(command, argv) {
  const { values = [], flags = [], repeat = [] } = COMMANDS[command]
  const known = [...values, ...flags]
  const accepts = known.length > 0 ? `${command} 能用的参数：${known.join('、')}` : `${command} 不用带参数`
  const given = {}
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (!known.includes(token)) {
      if (!/^[-–—−]/u.test(token)) bad(`多出来的“${token}”不知道是什么：值里有空格时要用引号括起来。${accepts}`)
      const [name, ...value] = token.split('=')
      if (value.length > 0 && values.includes(name)) bad(`${name} 和它的值之间用空格，不用等号：${name} ${value.join('=')}`)
      const guess = meant(name, known)
      bad(`不认识的参数 ${token}${guess ? `，是不是想写 ${guess}？` : '。'}${accepts}`)
    }
    if (given[token] !== undefined && !repeat.includes(token)) bad(`${token} 写了两次，只能写一次`)
    if (flags.includes(token)) { given[token] = true; continue }
    // 漏写了值就报，不能把下一个参数当成值，也不能当成没写。
    const value = argv[++i]
    if (value === undefined || value.trim() === '' || value.startsWith('--')) bad(`${token} 后面没有写值`)
    if (repeat.includes(token)) (given[token] ??= []).push(value)
    else given[token] = value
  }
  return given
}
