// 原理图连接和画法的格式：位号、引脚、网络名怎么写，字段有哪些。
// 闸门（gates/schematic.js）和模块库（library.js）都从这里取，写法才不会两边不一样。
import { PAGE_SIZES } from './layout.js'

export const REF = /^[A-Z]{1,6}\d{1,3}$/u
export const PIN_REF = /^([A-Z]{1,6}\d{1,3})\.([A-Za-z0-9_+-]+)$/u
export const NET_NAME = /^[A-Z0-9_+\-./]{1,30}$/u
export const NET_KINDS = ['signal', 'power', 'ground', 'analog_ground']
export const ROTATIONS = [0, 90, 180, 270]

/** 没写 kind 时按网络名推断画法。 */
export function inferNetKind(name) {
  if (/^AGND/u.test(name)) return 'analog_ground'
  if (/^(GND|DGND|PGND|SGND|VSS)/u.test(name)) return 'ground'
  if (/^(VCC|VDD|VBUS|VBAT|VIN|VSYS)/u.test(name) || /^\+?\d+(\.\d+)?V\d*$/u.test(name) || /^\d+V\d+$/u.test(name)) return 'power'
  return 'signal'
}

const POINT = { type: 'array', minItems: 2, maxItems: 2, items: { type: 'integer' } }
const TEXT_ITEM = { type: 'object', additionalProperties: false, required: ['text', 'at'], properties: { text: { type: 'string', minLength: 1, maxLength: 60 }, at: { ...POINT, description: '文字左下角' } } }

export const CIRCUIT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['page', 'components', 'blocks', 'nets', 'wires'],
  properties: {
    page: { type: 'string', enum: Object.keys(PAGE_SIZES), description: '图幅' },
    components: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['ref', 'lcsc', 'x', 'y', 'attrs'],
        properties: {
          ref: { type: 'string', pattern: REF.source },
          lcsc: { type: 'string', pattern: '^C\\d+$' },
          x: { type: 'integer', description: '锚点横坐标，5 的倍数' },
          y: { type: 'integer', description: '锚点纵坐标，5 的倍数，Y 向上' },
          rotation: { type: 'integer', enum: ROTATIONS, description: '顺时针旋转角度（与编辑器显示一致），缺省 0' },
          mirror: { type: 'boolean', description: '水平镜像（先旋转后镜像），缺省 false' },
          dnp: { type: 'boolean', description: '预留、不贴，画成灰色；缺省 false' },
          attrs: {
            type: 'object',
            additionalProperties: false,
            required: ['designator', 'name'],
            properties: { designator: POINT, name: POINT, vertical: { type: 'boolean', description: '第二行转 90° 竖着写，缺省 false' } },
            description: '位号文字和第二行文字（有取值的显示取值，其余显示型号）的左下角',
          },
        },
      },
    },
    blocks: {
      type: 'array',
      minItems: 1,
      description: '功能块，按信号从左到右的顺序',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'refs', 'frame'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 30, description: '框右下角的标题' },
          notes: { type: 'array', maxItems: 3, items: TEXT_ITEM, description: '说明：工作条件、关键行为，写在所说明的电路旁' },
          formulas: { type: 'array', maxItems: 3, items: TEXT_ITEM, description: '计算公式，代入实际取值，写在所说明的电路旁' },
          refs: { type: 'array', minItems: 1, items: { type: 'string', pattern: REF.source }, description: '这块的器件位号' },
          frame: { type: 'array', minItems: 4, maxItems: 4, items: { type: 'integer' }, description: '框的 [minX, minY, maxX, maxY]' },
        },
      },
    },
    nets: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'pins'],
        properties: {
          name: { type: 'string', pattern: NET_NAME.source },
          kind: { type: 'string', enum: NET_KINDS, description: '画法；省略时按网络名推断' },
          pins: { type: 'array', minItems: 2, items: { type: 'string', pattern: PIN_REF.source } },
        },
      },
    },
    no_connect: { type: 'array', items: { type: 'string', pattern: PIN_REF.source } },
    wires: { type: 'array', description: '导线，每根是一串拐点，只横竖走', items: { type: 'array', minItems: 2, items: POINT } },
    labels: { type: 'array', description: '网络标签，放在引出短线的外端', items: { type: 'object', additionalProperties: false, required: ['net', 'at'], properties: { net: { type: 'string', pattern: NET_NAME.source }, at: POINT } } },
    flags: { type: 'array', description: '电源、地符号，放在引线末端', items: { type: 'object', additionalProperties: false, required: ['net', 'at'], properties: { net: { type: 'string', pattern: NET_NAME.source }, at: POINT } } },
  },
}
