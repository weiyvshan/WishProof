# 需求契约

> 做一块 ESP32 的温湿度采集板，Type-C 供电，串口输出数据

当前版本：第 4 版。可以交付。

## 约束

| 编号 | 类别 | 内容 | 取值 | 来源 | 锁定 | 改于 |
|---|---|---|---|---|---|---|
| F1 | function | ESP32 采集温度和湿度 |  | user | 是 | 第 1 版 |
| F2 | function | 采集到的数据从串口输出 |  | user | 是 | 第 1 版 |
| F3 | function | ESP32 用带天线、晶振和 Flash 的模组，不用裸芯片自己搭射频和晶振 | 模组 | user | 是 | 第 1 版 |
| F4 | function | 温湿度用板载的数字式 I2C 传感器，一颗同时测温度和湿度 | I2C 数字传感器 1 颗 | user | 是 | 第 1 版 |
| F5 | function | 固件经 USB 自动下载；保留 BOOT 和复位两个按键作备用（用户确认方案 B 时同意） | 自动下载 + 2 个按键 | user | 是 | 第 1 版 |
| F6 | function | 电源指示灯 | 1 颗 | user | 是 | 第 1 版 |
| F7 | function | 无线：数据只走串口，但供电按 Wi-Fi 打开时的峰值电流设计，以后固件要联网不用改板 | 按 Wi-Fi 开启设计供电 | user | 是 | 第 1 版 |
| E1 | electrical | 输入 5V，由 I1 Type-C 供电推出 | 5V | derived |  | 第 1 版 |
| E2 | electrical | 输入的供电能力：用 5V 1A 以上的充电器，或能供 900mA 以上的 USB 口；普通电脑 USB 2.0 口（500mA）开 Wi-Fi 时不在保证范围内 | ≥1A | user | 是 | 第 1 版 |
| E3 | electrical | 板上稳压出 3.3V 给 ESP32 模组和传感器：ESP32 模组是 3.3V 供电，不能直接接 5V | 3.3V | derived |  | 第 1 版 |
| I1 | interface | Type-C 供电 |  | user | 是 | 第 1 版 |
| I2 | interface | Type-C 供电，并走 USB 2.0 数据，用于烧录固件和看串口日志（用户：“USB需要数据 用作烧录以及串口看日志等等”） | USB 2.0 全速 | user | 是 | 第 1 版 |
| I3 | interface | 采集数据经 USB 虚拟串口输出到电脑，不另放串口排针（用户确认方案 B 时同意） | USB 虚拟串口 | user | 是 | 第 1 版 |
| M1 | mechanical | 板子尺寸（第 2 版加长，给天线和传感器让出位置）（整块板） | 60x30mm | user | 是 | 第 2 版 |
| MF1 | manufacturing | 层数（第 2 版改四层：顶层、底层走线，内层 1 整层地，内层 2 整层 3.3V） | 4 | user | 是 | 第 2 版 |
| MF2 | manufacturing | 板厂与工艺：嘉立创 FR-4 1.6mm，嘉立创贴片 | JLCPCB | user | 是 | 第 1 版 |
| C1 | cost | 打样数量 | 5 片 | user | 是 | 第 1 版 |
| F8 | function | 板上加 USB 转串口芯片和自动下载电路，接到 ESP32 模组的串口（用户：“方案 B”） | USB 转串口芯片 | user | 是 | 第 1 版 |
| I4 | interface | USB 口加静电保护：D+、D- 和 VBUS（用户：“需要静电保护”） | ESD 保护器件 | user | 是 | 第 1 版 |
| F9 | function | 状态灯：模组的一个空闲 GPIO 经限流电阻控制一颗灯，采集或发送数据时由固件点亮或闪烁（用户：“加状态灯”） | 1 颗，GPIO 控制 | user | 是 | 第 4 版 |

## 用户确认过的假设

- F3：“（当时没有逐字记下用户的话：用户同意了这几条的建议值）”
- F4：“（当时没有逐字记下用户的话：用户同意了这几条的建议值）”
- F5：“USB需要数据 用作烧录以及串口看日志等等；方案 B”
- F6：“（当时没有逐字记下用户的话：用户同意了这几条的建议值）”
- F7：“（当时没有逐字记下用户的话：用户同意了这几条的建议值）”
- I2：“USB需要数据 用作烧录以及串口看日志等等；方案 B”
- I3：“USB需要数据 用作烧录以及串口看日志等等；方案 B”
- MF2：“（当时没有逐字记下用户的话：用户同意了这几条的建议值）”
- C1：“（当时没有逐字记下用户的话：用户同意了这几条的建议值）”

## 闸门

| 闸门 | 状态 | 证据 |
|---|---|---|
| budget | pass | wish/budget.md |
| core | pass | wish/core.md |
| selection | pass | wish/selection.md |
| erc | pass | wish/erc-r4.json |
| netlist | pass | wish/netlist-check-r4.md |
| module | pass | wish/module.md |
| integration | pass | wish/integration.md |
| review | pass | wish/review.md |
| drc | pass | wish/drc-r4.json |
| geometry | pass | wish/geometry-r4.json |
| dfm | pass | wish/dfm-r4.json |
| bom | pass | wish/bom-r4.json |
| export | pass | wish/export-r4.json |

## 版本记录

- 第 1 版（2026-12-28T14:33:04.675Z）：初始许愿
- 第 2 版（2026-12-28T14:36:49.062Z）：用户：“那就换四层板并加长板子”“板长按 60×30mm，继续”
- 第 3 版（2026-12-28T14:36:49.212Z）：用户看到“程序不会在覆铜上挖禁铺区，所以让天线伸出板边、整机约 66 mm”之后说：“修复这个问题”。程序加了禁铺区，模组整个收进 60 mm 板内，天线下方四层都挖开
- 第 4 版（2026-12-28T14:39:04.908Z）：用户要加一颗 GPIO 控制的状态灯，原话：“加状态灯”（从“加一颗 GPIO 控制的状态灯：模组一个空闲 IO 经电阻接一颗灯，采集或发送时闪”这个改法里选的）
