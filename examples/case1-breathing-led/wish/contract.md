# 需求契约

> 做一块锂电池供电的 555 呼吸灯板，要能 Type-C 充电

当前版本：第 1 版。可以交付。

## 约束

| 编号 | 类别 | 内容 | 取值 | 来源 | 锁定 | 改于 |
|---|---|---|---|---|---|---|
| F1 | function | 555 驱动 LED 呼吸：亮度缓慢渐亮渐暗、循环 |  | user | 是 | 第 1 版 |
| F2 | function | 板载单节锂电池充电管理（由 I1 Type-C 充电推出） |  | derived |  | 第 1 版 |
| F3 | function | 充电状态指示：充电中、充满各一颗指示灯 | 2 颗 | user | 是 | 第 1 版 |
| F4 | function | 呼吸灯 LED 数量和颜色 | 1 颗 红色 | user | 是 | 第 1 版 |
| E1 | electrical | 单节锂电池供电（用户说锂电池，按单节 3.7V 标称） | 3.0~4.2V | user | 是 | 第 1 版 |
| E2 | electrical | 充电输入 5V，由 I1 Type-C 推出 | 5V | derived |  | 第 1 版 |
| E3 | electrical | 充电电流 | 500mA | user | 是 | 第 1 版 |
| E4 | electrical | 555 在 E1 的 3.0~4.2V 下工作：双极型 NE555 最低 4.5V，须用 CMOS 555 | 2~4.2V | derived |  | 第 1 版 |
| E5 | electrical | 呼吸周期（一亮一暗） | 约 3s | user | 是 | 第 1 版 |
| E6 | electrical | 电池过充过放保护由电池自带保护板完成，板上不另做 |  | user | 是 | 第 1 版 |
| E7 | electrical | 充电输入的供电能力：用 5V 1A 以上的充电器 | ≥1A | user | 是 | 第 1 版 |
| I1 | interface | Type-C 充电，只取电不通信 |  | user | 是 | 第 1 版 |
| I2 | interface | 电池接口：2P 线对板插座 | PH2.0 2P | user | 是 | 第 1 版 |
| I3 | interface | 电源开关：拨动开关切断 555 电路供电，充电不受影响 | 1 个 | user | 是 | 第 1 版 |
| M1 | mechanical | 板子尺寸（整块板） | 40x18mm | user | 是 | 第 1 版 |
| MF1 | manufacturing | 层数 | 2 | user | 是 | 第 1 版 |
| MF2 | manufacturing | 板厂与工艺：嘉立创 FR-4 1.6mm，嘉立创贴片 | JLCPCB | user | 是 | 第 1 版 |
| C1 | cost | 打样数量 | 5 片 | user | 是 | 第 1 版 |
| E8 | electrical | 呼吸灯电路（VSYS）走线的设计电流：系统预算里 VSYS 汇总 9.5mA（wish/budget.md），走线按它的十倍设计（只用于画板） | 100mA | derived |  | 第 1 版 |

## 用户确认过的假设

- F3：“（当时没有逐字记下用户的话：用户同意了这几条的建议值）”
- F4：“（当时没有逐字记下用户的话：用户同意了这几条的建议值）”
- E1：“（当时没有逐字记下用户的话：用户同意了这几条的建议值）”
- E3：“（当时没有逐字记下用户的话：用户同意了这几条的建议值）”
- E5：“（当时没有逐字记下用户的话：用户同意了这几条的建议值）”
- E6：“（当时没有逐字记下用户的话：用户同意了这几条的建议值）”
- E7：“（当时没有逐字记下用户的话：用户同意了这几条的建议值）”
- I2：“（当时没有逐字记下用户的话：用户同意了这几条的建议值）”
- I3：“（当时没有逐字记下用户的话：用户同意了这几条的建议值）”
- M1：“（当时没有逐字记下用户的话：用户同意了这几条的建议值）”
- MF1：“（当时没有逐字记下用户的话：用户同意了这几条的建议值）”
- MF2：“（当时没有逐字记下用户的话：用户同意了这几条的建议值）”
- C1：“（当时没有逐字记下用户的话：用户同意了这几条的建议值）”

## 闸门

| 闸门 | 状态 | 证据 |
|---|---|---|
| budget | pass | wish/budget.md |
| core | pass | wish/core.md |
| selection | pass | wish/selection.md |
| erc | pass | wish/erc-r1.json |
| netlist | pass | wish/netlist-check-r1.md |
| module | pass | wish/module.md |
| integration | pass | wish/integration.md |
| review | pass | wish/review.md |
| drc | pass | wish/drc-r1.json |
| geometry | pass | wish/geometry-r1.json |

## 版本记录

- 第 1 版（2026-12-29T07:14:32.620Z）：初始许愿
