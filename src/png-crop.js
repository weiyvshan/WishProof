// 裁剪 PNG：编辑器导出的截图是整张图纸，单个模块只占一角。只认 8 位、不隔行的，别的原样返回。
import { deflateSync, inflateSync } from 'node:zlib'

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
const CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 }

const TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xEDB88320 : c >>> 1; return c >>> 0 })
const crc32 = data => { let c = 0xFFFFFFFF; for (const byte of data) c = TABLE[(c ^ byte) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0 }

function chunks(png) {
  const out = []
  for (let at = 8; at < png.length;) { const length = png.readUInt32BE(at); out.push([png.toString('latin1', at + 4, at + 8), png.subarray(at + 8, at + 8 + length)]); at += length + 12 }
  return out
}
function chunk(type, data) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length)
  head.write(type, 4, 'latin1')
  const sum = Buffer.alloc(4)
  sum.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])))
  return Buffer.concat([head, data, sum])
}

const paeth = (a, b, c) => { const p = a + b - c; const [x, y, z] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)]; return x <= y && x <= z ? a : y <= z ? b : c }

/** 图的宽和高；不是能裁的 PNG 时返回 undefined。 */
export function pngSize(png) {
  if (png.length < 33 || !png.subarray(0, 8).equals(SIGNATURE)) return undefined
  const [width, height, depth, color, interlace] = [png.readUInt32BE(16), png.readUInt32BE(20), png[24], png[25], png[28]]
  return depth === 8 && CHANNELS[color] !== undefined && interlace === 0 ? { width, height, channels: CHANNELS[color] } : undefined
}

/** 裁出 [x, y, 宽, 高]，超出图的部分去掉。 */
export function cropPng(png, [left, top, wide, tall]) {
  const size = pngSize(png)
  if (size === undefined) return png
  const { width, height, channels } = size
  const [x1, y1, x2, y2] = [Math.max(0, Math.floor(left)), Math.max(0, Math.floor(top)), Math.min(width, Math.ceil(left + wide)), Math.min(height, Math.ceil(top + tall))]
  if (x2 <= x1 || y2 <= y1) return png
  const parts = chunks(png)
  const raw = inflateSync(Buffer.concat(parts.filter(([type]) => type === 'IDAT').map(([, data]) => data)))
  const stride = width * channels
  const rows = []
  let above = Buffer.alloc(stride)
  for (let y = 0; y < y2; y++) {
    const filter = raw[y * (stride + 1)]
    const row = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)))
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? row[i - channels] : 0
      const c = i >= channels ? above[i - channels] : 0
      row[i] += filter === 1 ? a : filter === 2 ? above[i] : filter === 3 ? (a + above[i]) >> 1 : filter === 4 ? paeth(a, above[i], c) : 0
    }
    if (y >= y1) rows.push(Buffer.from([0]), row.subarray(x1 * channels, x2 * channels))
    above = row
  }
  const head = Buffer.from(parts.find(([type]) => type === 'IHDR')[1])
  head.writeUInt32BE(x2 - x1)
  head.writeUInt32BE(y2 - y1, 4)
  return Buffer.concat([SIGNATURE, chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(rows), { level: 9 })), chunk('IEND', Buffer.alloc(0))])
}
