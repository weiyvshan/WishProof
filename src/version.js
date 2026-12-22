// 正在运行的是哪一版代码。宿主（如 DSH）装了插件之后不重启就不会重新加载，磁盘上的代码改了，
// 跑着的还是旧的：这时闸门查的东西和文档对不上，光看结果看不出来。所以在加载的那一刻把内核源码
// 算一个指纹，记进每条运行日志；之后拿命令行（每次都重新加载）报的指纹一比，就知道是不是旧代码。
// 指纹只认 src/ 下的 .js 文件内容，和 git 无关：没提交的改动也算，换行符不算。
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

function fingerprint(dir) {
  const hash = createHash('sha256')
  const walk = (folder, prefix) => {
    for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.isDirectory()) walk(join(folder, entry.name), `${prefix}${entry.name}/`)
      else if (entry.name.endsWith('.js')) hash.update(`${prefix}${entry.name}\n`).update(readFileSync(join(folder, entry.name), 'utf8').replaceAll('\r\n', '\n')).update('\n')
    }
  }
  walk(dir, '')
  return hash.digest('hex').slice(0, 10)
}

function load() {
  try {
    const src = fileURLToPath(new URL('.', import.meta.url))
    const pkg = JSON.parse(readFileSync(join(src, '..', 'package.json'), 'utf8'))
    return `${pkg.version}+${fingerprint(src)}`
  } catch {
    // 被打包成单个文件、或源码目录读不了时算不出来：照实写，不猜。
    return 'unknown'
  }
}

/** 加载时算好的代码版本：包版本号加源码指纹，如 0.1.0+3fa9c1d2e7。算不出来时是 unknown。 */
export const CODE_VERSION = load()

/**
 * 正在跑的这版和磁盘上现在的源码是不是同一版。每次调用都重新读盘。
 * 不一样时带 stale: true 和 disk_code；有一头算不出来就不下结论，不带 stale。
 */
export function versionStatus({ loaded = CODE_VERSION, disk = load() } = {}) {
  if (loaded === 'unknown' || disk === 'unknown') return { code: loaded }
  if (loaded === disk) return { code: loaded, stale: false }
  return {
    code: loaded,
    disk_code: disk,
    stale: true,
    stale_note: `正在跑的是旧代码（${loaded}），磁盘上已经是 ${disk}：闸门查的东西可能和技能说明对不上。停下来告诉用户，请用户完全退出宿主再启动，然后接着跑`,
  }
}
