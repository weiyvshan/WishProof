// 技能说明按闸门拆成了几份（skills/wishproof/guide/），用到哪步读哪份。run 第一次向 Agent 要数据、或停下来时，
// 在返回里带上那一步的文件路径：只靠技能主文件里的一张表，很容易忘了去读。
import { fileURLToPath } from 'node:url'

const FILES = {
  intake: 'intake.md',
  layout: 'layout.md',
  budget: 'budget.md',
  core: 'core.md',
  selection: 'selection.md',
  erc: 'schematic.md',
  netlist: 'schematic.md',
  module: 'checks.md',
  integration: 'checks.md',
  review: 'checks.md',
  drc: 'pcb.md',
  geometry: 'pcb.md',
  dfm: 'manufacture.md',
  bom: 'manufacture.md',
  export: 'manufacture.md',
}

/** 这一步的说明文件的绝对路径（正斜杠）；intake 是许愿拆约束和板框、固定位置认不出来的时候，layout 是用户给现成原理图的时候。 */
export const skillGuide = step => (FILES[step] === undefined ? undefined : fileURLToPath(new URL(`../skills/wishproof/guide/${FILES[step]}`, import.meta.url)).replaceAll('\\', '/'))
