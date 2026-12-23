# KiCad 导入接口实测记录

实测版本：**JLCEDA Pro 4.1.140.8cc86230**，全在线模式，2026-12-24。
接口说明见 [SYS_FileManager](lceda-pro/api/SYS_FileManager.json) 的 `importProjectByProjectFile`（beta）。编辑器升级后要重测：用 `wishproof kicad --fresh` 重新导入一遍下面的工程，看 `ok`。

## 试过的工程

| 工程 | 格式 | 原理图 | 处理后核对结果 |
|---|---|---|---|
| [ESP Rust Board](https://github.com/esp-rs/esp-rust-board) `efe1e8a` | KiCad 6 | 单页，55 个器件 | PCB 209 个引脚、原理图 209 个引脚全部一致 |
| [Tokay Lite](https://github.com/maxlab-io/tokay-lite-pcb) `fd04d94`，rev3.2 | KiCad 8 | 单页，176 个器件 | PCB 471 个、原理图 469 个全部一致 |
| KiCad 自带的 complex_hierarchy | KiCad 9 | 一张子图放两次，68 个器件（另试过再套一层、子图放在子目录里） | PCB 165 个、原理图 164 个全部一致 |

位号、数值、封装名、自定义字段（`MPN`、`LCSC`、`SPN1` 等）、PCB 的网络名都保留。原理图里没起名的网络，导入后换成 `$1N12` 这样的名字，所以核对比的是哪些引脚连在一起，不比名字。

## 用法

- 传 `File`（ZIP，里面放 `.kicad_pro`、`.kicad_sch`、`.kicad_pcb`）、`'KiCad'`，`saveTo` 写 `New Project` 和团队 UUID。8～14 秒导完，新工程自动打开。
- 只有 PCB、只有原理图都能导。
- 新工程没有就绪时工程树可能是空的，先 `waitForReady` 再读。
- 窗口刚打开的几秒里账号还没加载，`dmt_Team` 抛 `Cannot read properties of null`，`openProject` 报“尚未登录”。等 `getAllTeamsInfo()` 有结果再调用。

## 接口的问题

- **PWR_FLAG 会把电源和地并成一个网络。** 它在 KiCad 里只供 ERC 用，导入时却被当成同名的全局网络。Tokay Lite 放了 8 个，GND、VBUS、+BATT 等 8 个网络在原理图里全变成 `+3V3`，不报错；PCB 不受影响。导入前去掉这些符号就对了。
- **子目录里的子图只导入第一份。** complex_hierarchy 的子图挪到 `sub/` 下再导，第二次放置的 29 个器件全部丢失，不报错；平铺在顶层就是对的。导入前把子图挪到顶层、改写引用。
- **认不出文件时不报错**，返回 `undefined`。

## 读回时要注意

- 层次原理图的子图变成 `CBB Schematic`。顶层原理图的网表已经按每次放置展开（R201、R301 都在），再读子图会重复。
- 导入后的 DRC 按编辑器的规则查，原工程的间距比它小时会报很多条；网络名变了，还会固定多一条 `Netlist Error`。这些不说明导入有错。
- 不同工程里，导入出来的图页和 PCB 的 uuid 会相同。读的过程中窗口被切到另一个工程时，`openDocument` 照样成功，读到的却是别人的，要核对当前工程的 uuid。
- `checkDetailed` 的 `groups[].count` 不是违规条数，按 `violations` 自己数。

## 没有采用的办法

官方开源的 [kicad-to-easyeda-eprj3](https://github.com/easyeda/kicad-to-easyeda-eprj3)（Apache-2.0，1.0.9）在本地把工程转成 eprj3 文件夹。没有采用：eprj3 要以半离线模式打开，进不了在线工程；打成 ZIP 交给在线导入接口，返回 `undefined`。转出来的连接对不对没有核对。

## 命令行的变化

`lceda-pro open` 不写 `--headless` 时，4.1.128 开可见窗口，4.1.140 开隐藏窗口。要写明 `--headless true` 或 `--headless false`，两版都认。

## 还没测

- KiCad 5 以前的格式（`.sch`），程序会提示先用新版 KiCad 另存。
- 用总线连接的原理图。
- KiCad 10 的多张顶层原理图：程序会把几张都交给接口，认不认要看核对结果。
- 半离线、离线模式。
