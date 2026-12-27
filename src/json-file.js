// 工程目录里 JSON 文件的读写，各处都用这一份。
// 只有文件不存在才算“没有”：读不了、内容坏了都报出来。当成没有的话，流程会以为这一步没做过，接着重做或漏查。
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { LedgerError } from './ledger.js'

/** 读一个 JSON 文件，不存在时返回 undefined。 */
export async function readJsonFile(path) {
  let raw
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw new LedgerError('BAD_FILE', `${path} 读不了：${error.message}`)
  }
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new LedgerError('BAD_FILE', `${path} 不是能读的 JSON：${error.message}。它是程序写的，多半是被改坏了：有备份就恢复。不要直接删，删了程序会当成这一步没做过`)
  }
}

/** 读工程目录里的一个 JSON 文件，file 是相对路径，如 wish/schematic.json。不存在时返回 undefined。 */
export const readJson = (projectDir, file) => readJsonFile(join(projectDir, file))

/** 写 wish/ 下的一个文件：文字照原样写，别的写成 JSON。 */
export async function writeWish(projectDir, name, content) {
  await mkdir(join(projectDir, 'wish'), { recursive: true })
  await writeFile(join(projectDir, 'wish', name), typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`, 'utf8')
}
