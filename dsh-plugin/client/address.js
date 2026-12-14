// 文件类型和地址解析。不依赖浏览器，Node 里可以直接测。

/** 这个预览实现在宿主文档预览注册表里的身份，也是正文插槽的键。 */
export const VIEWER_ID = '@local/dsh-wishproof/eda-viewer'

/** 能交给查看器的嘉立创EDA专业版文件后缀。`.eprj3` 是文件夹工程的索引，单个文件打不开，不认领。 */
export const EXTENSIONS = ['epro2', 'elibz2', 'esch2', 'epcb2', 'epan2', 'esym2']

/** 其中是 ZIP 容器的后缀，按文本读没有意义。 */
export const BINARY_EXTENSIONS = ['epro2', 'elibz2']

/** 从 `dsh-resource://file/...` 地址取出解码后的文件名；查看器靠后缀判断容器格式。 */
export function fileNameOf(address) {
  const raw = String(address).split(/[?#]/u)[0]
  let decoded = raw
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    // 地址里有非法转义时按原样取文件名
  }
  return decoded.split(/[\\/]/u).filter(part => part !== '').pop() ?? ''
}

/** 宿主给的是完整字节；万一给了读完的文本也能用。没读完的文本不交给查看器。 */
export function bytesOf(content) {
  if (content?.kind === 'bytes') return content.data
  if (content?.kind === 'text' && content.eof) return new TextEncoder().encode(content.text)
  return undefined
}
