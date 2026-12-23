// 编辑器导出的工程文件（epro2）落盘前的处理：清空里面的编辑器账号信息。
// epro2 是 ZIP，.epru 是一行一条的文本，每份文档以 DOCHEAD 开头，最后改它的账号写在 user 里：
//   {"type":"DOCHEAD","ticket":1}||{"docType":"PCB",…,"user":{"uuid":"…","nickname":"…","username":"…","avatar":"…"}}|
// 没有账号的文档本来就写 "user":{}，换成一样的，编辑器照常打开。
import { crc32, zip } from './kicad-source.js'
import { unzip } from './manufacture.js'

const DOCHEAD = /^\{"type":"DOCHEAD".*$/gmu
const USER = /"user":\{(?:[^{}"]|"(?:[^"\\]|\\.)*")+\}/gu
const LEFT = /"user"\s*:\s*\{\s*"|"(?:nickname|username)"\s*:\s*"[^"]/u

/**
 * 清空 epro2 里的账号信息，其余内容不变。返回 {bytes, warning?}，不抛错。
 * 本来就没有账号信息时原样返回；清不掉时 warning 说明原因，读不懂的文件也原样返回。
 */
export function removeAccount(bytes) {
  try {
    let changed = false
    let left = false
    const files = unzip(bytes, { directories: true }).map(({ name, data, crc }) => {
      // 重新打包会按现在的内容重算校验和，先核对，免得把坏文件变成看着没坏的。
      if (crc32(data) !== crc) throw new Error(`ZIP 里 ${name} 的校验和不对`)
      // 按 latin1 读写，每个字节都能原样还原。
      const text = data.toString('latin1')
      const cleaned = name.endsWith('.epru') ? text.replace(DOCHEAD, line => line.replace(USER, '"user":{}')) : text
      left ||= LEFT.test(cleaned)
      if (cleaned === text) return [name, data]
      changed = true
      return [name, Buffer.from(cleaned, 'latin1')]
    })
    return {
      bytes: changed ? zip(files) : bytes,
      ...(left ? { warning: '工程文件里还有编辑器的账号信息（昵称、用户名等），写法和程序认识的不一样，没有清掉；公开或发给别人之前要先处理' } : {}),
    }
  } catch (error) {
    return { bytes, warning: `工程文件里的编辑器账号信息（昵称、用户名等）没有清掉（${error.message}），文件是原样存的；公开或发给别人之前要先处理` }
  }
}
