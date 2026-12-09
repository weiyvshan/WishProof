// 图幅：坐标单位是 10 mil，原点在图框左下角，Y 向上。
// 实测于 V4.1.126 的默认图框：A4 宽 1170、高 825，四周图框边 30，标题栏在右下角、宽 720、高到 220。
// 换 A3 时只改图框的 Width、Height 属性，标题栏跟着贴到右下角，尺寸不变。

const FRAME = 30
const TITLE_WIDTH = 720
const TITLE_HEIGHT = 220

export const PAGE_SIZES = {
  A4: { width: 1170, height: 825 },
  A3: { width: 1654, height: 1169 },
}

/** 某个图幅的可画区域（图框以内）和标题栏占的地方。 */
export function pageGeometry(size) {
  const { width, height } = PAGE_SIZES[size]
  return {
    size,
    width,
    height,
    area: { minX: FRAME, maxX: width - FRAME, minY: FRAME, maxY: height - FRAME },
    titleBlock: { minX: width - TITLE_WIDTH, maxX: width - FRAME, minY: FRAME, maxY: TITLE_HEIGHT },
  }
}

// 旧名字，A4 的可画区域和标题栏。
export const PAGE = pageGeometry('A4').area
export const TITLE_BLOCK = pageGeometry('A4').titleBlock
