// 处理编辑器的截图：裁剪（整张图纸里单个模块只占一角）、左右镜像（底面截图）、数颜色（认截到的是哪一层）。
// 只认 8 位、不隔行的，别的原样返回。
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

// 解出前 rows 行像素，每行一个 Buffer。
function pixels(png, { width, channels }, rows) {
  const raw = inflateSync(Buffer.concat(chunks(png).filter(([type]) => type === 'IDAT').map(([, data]) => data)))
  const stride = width * channels
  const out = []
  let above = Buffer.alloc(stride)
  for (let y = 0; y < rows; y++) {
    const filter = raw[y * (stride + 1)]
    const row = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)))
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? row[i - channels] : 0
      const c = i >= channels ? above[i - channels] : 0
      row[i] += filter === 1 ? a : filter === 2 ? above[i] : filter === 3 ? (a + above[i]) >> 1 : filter === 4 ? paeth(a, above[i], c) : 0
    }
    out.push(row)
    above = row
  }
  return out
}

function assemble(png, width, rows) {
  const head = Buffer.from(chunks(png).find(([type]) => type === 'IHDR')[1])
  head.writeUInt32BE(width)
  head.writeUInt32BE(rows.length, 4)
  return Buffer.concat([SIGNATURE, chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(rows.flatMap(row => [Buffer.from([0]), row])), { level: 9 })), chunk('IEND', Buffer.alloc(0))])
}

/** 左右镜像：底面的截图是从顶面透过去看的，镜像之后就是翻过板子看到的样子。 */
export function mirrorPng(png) {
  const size = pngSize(png)
  if (size === undefined) return png
  const { width, height, channels } = size
  const rows = pixels(png, size, height).map((row) => {
    const turned = Buffer.alloc(row.length)
    for (let x = 0; x < width; x++) row.copy(turned, (width - 1 - x) * channels, x * channels, (x + 1) * channels)
    return turned
  })
  return assemble(png, width, rows)
}

/**
 * 纯黑背景的图里，画出来的东西离画面中心最远到哪：1 是碰到画面边缘，0 是什么都没画。
 * 四角不是纯黑（背景不对）或图读不懂时返回 undefined。
 */
export function extent(png) {
  const size = pngSize(png)
  if (size === undefined || size.channels < 3) return undefined
  const { width, height, channels } = size
  const rows = pixels(png, size, height)
  const lit = (row, x) => row[x * channels] + row[x * channels + 1] + row[x * channels + 2] > 0
  if ([rows[0], rows[height - 1]].some(row => lit(row, 0) || lit(row, width - 1))) return undefined
  let most = 0
  for (let y = 0; y < height; y++) {
    let left = 0
    while (left < width && !lit(rows[y], left)) left += 1
    if (left === width) continue
    let right = width - 1
    while (!lit(rows[y], right)) right -= 1
    most = Math.max(most, Math.abs(2 * y + 1 - height) / height, Math.abs(2 * left + 1 - width) / width, Math.abs(2 * right + 1 - width) / width)
  }
  return most
}

/** 图里和每个颜色（“#ff0000”）同色调的像素各有多少，深浅不论；灰的（标尺、网格、焊盘）不算。读不懂的图返回 undefined。 */
export function countColors(png, colors) {
  const size = pngSize(png)
  if (size === undefined || size.channels < 3) return undefined
  const wanted = colors.map(color => [1, 3, 5].map(at => Number.parseInt(color.slice(at, at + 2), 16))).map(rgb => ({ rgb, length: Math.hypot(...rgb) }))
  const counts = colors.map(() => 0)
  for (const row of pixels(png, size, size.height)) {
    for (let i = 0; i < row.length; i += size.channels) {
      const length = Math.hypot(row[i], row[i + 1], row[i + 2])
      if (length < 60 || Math.max(row[i], row[i + 1], row[i + 2]) - Math.min(row[i], row[i + 1], row[i + 2]) < 12) continue
      wanted.forEach(({ rgb, length: own }, index) => { if ((row[i] * rgb[0] + row[i + 1] * rgb[1] + row[i + 2] * rgb[2]) / (length * own) > 0.98) counts[index] += 1 })
    }
  }
  return counts
}

/** 图里和这个颜色（“#ff00ff”）同色调的像素占的范围 [x, y, 宽, 高]，深浅不论（编辑器画出来比图层颜色暗一半）；没有或图读不懂时返回 undefined。 */
export function colorBox(png, color) {
  const size = pngSize(png)
  if (size === undefined || size.channels < 3 || !/^#[0-9a-f]{6}/iu.test(color ?? '')) return undefined
  const rgb = [1, 3, 5].map(at => Number.parseInt(color.slice(at, at + 2), 16))
  const own = Math.hypot(...rgb)
  let [left, top, right, bottom] = [Infinity, Infinity, -1, -1]
  for (const [y, row] of pixels(png, size, size.height).entries()) {
    for (let x = 0; x < size.width; x++) {
      const [a, b, c] = [row[x * size.channels], row[x * size.channels + 1], row[x * size.channels + 2]]
      const length = Math.hypot(a, b, c)
      if (length < 100 || (a * rgb[0] + b * rgb[1] + c * rgb[2]) / (length * own) < 0.995) continue
      left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = y
    }
  }
  return right < 0 ? undefined : [left, top, right - left + 1, bottom - top + 1]
}

/** 裁出 [x, y, 宽, 高]，超出图的部分去掉。 */
export function cropPng(png, [left, top, wide, tall]) {
  const size = pngSize(png)
  if (size === undefined) return png
  const { width, height, channels } = size
  const [x1, y1, x2, y2] = [Math.max(0, Math.floor(left)), Math.max(0, Math.floor(top)), Math.min(width, Math.ceil(left + wide)), Math.min(height, Math.ceil(top + tall))]
  if (x2 <= x1 || y2 <= y1) return png
  return assemble(png, x2 - x1, pixels(png, size, y2).slice(y1).map(row => row.subarray(x1 * channels, x2 * channels)))
}
