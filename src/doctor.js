// 环境自查：编辑器连没连上，正在跑的是哪一版代码、是不是旧的。命令行和宿主插件共用。
import { cli } from './eda.js'
import { versionStatus } from './version.js'

const probeEditor = () => cli(['doctor'], { timeoutMs: 15000 })

/** probe、version 在测试时换成假的。编辑器连不上不算出错，写在 editor 里。 */
export async function doctor({ probe = probeEditor, version = versionStatus } = {}) {
  const result = await probe()
  const editor = result.ok ? result.value : { connected: false, error: result.error?.message ?? '没有输出' }
  return { node: process.version, ...version(), editor }
}
