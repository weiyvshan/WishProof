# 案例二：ESP32 温湿度采集板（四层，改过两版）

许愿：

> 做一块 ESP32 的温湿度采集板，Type-C 供电，串口输出数据

## 当前进度

需求契约第 3 版，十三个闸门都通过，可以交付。实测环境：宿主 Claude Code（会话模型 Claude Fable 5.2），嘉立创EDA专业版，在新建的工程里画。

第 1 版走到评审通过、定了板型，准备画板时改了需求：两层板上 USB 数据线做不了阻抗控制，50 × 30 mm 的板子也给模组天线让不出位置，用户决定“那就换四层板并加长板子”“板长按 60×30mm”。于是用 `contract revise` 开了第 2 版：

- 锁定的约束 M1（板子尺寸）从 50x30mm 改成 60x30mm，MF1（层数）从 2 改成 4，用户同意的原话记在 [wish/contract.json](wish/contract.json) 里。
- 受影响的闸门只列了 `drc` 及之后的五个。原理图、选型和评审没有重做：这次改版不动电路，器件和网络都没变。
- 第 2 版是这个程序第一次画四层板：顶层、底层走线，内层 1 整层铺地，内层 2 整层铺 3.3V。

第 2 版画完后又开了第 3 版，这次契约里的约束一条没改，只重画板子：第 2 版时程序还不会在覆铜上挖禁铺区，模组的天线只好伸出右板边约 6.4 mm，整机约 66 mm，超过了用户说的 60 mm。用户看到后说“修复这个问题”。程序加了禁铺区（`keepouts`），第 3 版把模组整个收进板内，右边整条 6.9 mm 宽的天线净空区四层都不铺铜。`affects` 同样只列 `drc` 及之后的五个闸门。第 2 版（天线伸出板边的那一版）的证据文件没有放进仓库，这里只留第 3 版的成品。

过程中退回过的：

- 选型：四脚按键 TS-1187A-B-A-B 查不到哪两脚内部相通，换成两脚的 TS-1088-AR02016。
- 用户在选型之后加了一条需求“需要静电保护”（约束 I4），选型、原理图、网表对照重做。原先选的 USBLC6-2SC6 把 VBUS 也接进去，商品页上的截止电压是 5V，VBUS 上限 5.25V 过不了 80% 降额；用户选了“数据线和 VBUS 分开保护”：数据线用 TPD2EUSB30DRTR，VBUS 另加一颗 SMF7.0A。
- 原理图预检退回 4 处（引线穿过外形、说明文字压符号、型号文字出框），改了画法。
- 布线（第 2 版）：第一次交回后编辑器 DRC 报模组底部中间那个接地小焊盘没连上，覆铜检查报按键焊盘和板边之间的地铜只剩一条细颈。补了接地焊盘之间的连线，把按键往板内挪了 25 mil 后通过。
- 布线（第 3 版）：第一次交回后覆铜检查报 IO0 走线和传感器焊盘之间的地铜只剩一条细颈，把 IO0 的线压低 22 mil 把这条缝堵死后通过。

| 闸门 | 状态 | 证据 |
|---|---|---|
| budget | 通过：系统预算，输入按 5V 1A 以上的充电器（约束 E2） | [wish/budget.md](wish/budget.md) |
| core | 通过：核心器件由用户选定，原话记在证据里 | [wish/core.md](wish/core.md)，候选见 [wish/core-candidates.md](wish/core-candidates.md) |
| selection | 通过：28 个器件，4 颗芯片（AMS1117-3.3、CH340C、ESP32-WROOM-32E、SHT30）对照了手册 | [wish/selection.md](wish/selection.md) |
| erc | 通过：28 个器件、6 个功能块、18 个网络，画法核对无问题，编辑器原理图检查 0 项 | [wish/erc-r1.json](wish/erc-r1.json)，截图 [wish/schematic-r1.png](wish/schematic-r1.png) |
| netlist | 通过：28 个器件、18 个网络逐引脚一致，39 个不连接的引脚 | [wish/netlist-check-r1.md](wish/netlist-check-r1.md) |
| module | 通过：对着手册核对了 68 个引脚的电压、29 项额定值的余量（实际值不超过额定的 80%）、9 条计算 | [wish/module.md](wish/module.md) |
| integration | 通过：按实际器件重算，VBUS 410.2mA（41%）、3V3 400.2mA（40%），8 个跨模块网络对上 | [wish/integration.md](wish/integration.md) |
| review | 通过：用户看过评审材料后表态“通过评审” | [wish/review.md](wish/review.md) |
| drc | 通过：板型是含受控阻抗接口的四层板（Type-C、USB 数据线、射频和天线、ESD 器件、带散热焊盘的芯片），板子 60 × 30 mm，28 个器件、158 段走线、47 个过孔、4 块覆铜、1 块禁铺区；编辑器 DRC 0 项，飞线 0 条 | `wish/pcb-profile.json`、`wish/pcb.json`、[wish/drc-r3.json](wish/drc-r3.json)、[wish/pcb-r3.png](wish/pcb-r3.png) |
| geometry | 通过：从编辑器读回 162 段走线、47 个过孔，断头线、锐角、直角拐弯、间距和连通都无问题；四层的覆铜都没有铺进禁铺区，编辑器里有对应的禁止区域 | [wish/geometry-r3.json](wish/geometry-r3.json) |
| dfm | 通过：读导出的 Gerber（10 个图层文件，含两个内层，3 个钻孔文件），板框闭合、60 × 30 mm；53 个孔都在板内，最小孔径 0.305 mm；铜层最细线 0.152 mm | [wish/dfm-r3.json](wish/dfm-r3.json) |
| bom | 通过：导出的 BOM 17 行、28 个器件，每个位号的 C 编号和原理图一致 | [wish/bom-r3.json](wish/bom-r3.json)、[wish/bom-r3.csv](wish/bom-r3.csv) |
| export | 通过：Gerber 就是 `dfm` 查过的那一份，BOM、贴片坐标从编辑器导出，三样互相对得上 | [wish/export-r3.json](wish/export-r3.json)，成品在 [wish/out-r3/](wish/out-r3/)：`gerber.zip`、`bom.csv`、`pick-and-place.csv` |

需求约束和每条的来源见 [wish/contract.md](wish/contract.md)，每一步的记录见 [wish/run-log.jsonl](wish/run-log.jsonl)。原理图和板子的截图我（Agent）都打开看过。

## 电路

| 功能块 | 做法 | 依据 |
|---|---|---|
| Type-C 输入 | 取 VBUS、GND 和两组 D+、D-；CC1、CC2 各 5.1kΩ 下拉 | Type-C 受电端规范 |
| 静电保护 | 数据线用 TPD2EUSB30DRTR（D1），VBUS 用 SMF7.0A（D3） | 约束 I4；用户选的“分开保护” |
| 稳压 | AMS1117-3.3，输入 10µF、输出 22µF | 手册 p.3、p.4 |
| USB 转串口 | CH340C（内置时钟，不用晶振），3.3V 供电时 V3 脚接 VCC；DTR、RTS 经两个 MMBT3904 交叉控制 EN 和 IO0，实现自动下载 | CH340 手册 p.9；乐鑫的自动下载电路 |
| 主控 | ESP32-WROOM-32E 模组（带天线、晶振、Flash）；EN 上拉 10kΩ、对地 1µF；复位和 BOOT 两个按键 | 模组手册 p.10、p.14、p.15 |
| 传感器 | SHT30-DIS，I2C 接模组的 IO21（SDA）、IO22（SCL），各 10kΩ 上拉 | SHT30 手册 p.6、p.8 |
| 指示灯 | 3.3V 经 1kΩ 接红灯 | 约束 F6 |

## 板子

- 60 × 30 mm，四层。Type-C 座在左边板边，插口朝外；模组在右边，整个在板内，天线那一端贴着右板边。右边从 x = 2090 mil 到板边、整个板高的一条（约 6.9 × 30 mm）是禁铺区：四层的覆铜在这里都挖开，里面没有走线、过孔和焊盘。
- USB 差分对在顶层，从座子经 D1 到 CH340C，D+ 长约 10 mm、D- 长约 14 mm，不换层，正下方是内层 1 的地。座子上两组 D+、D- 是交错排的，D- 的另一个焊盘从座子底下绕过去接上。
- 串口的 TXD、RXD 和 I2C 的 SCL 各用两个过孔从底层走；DTR 到 R3 也从底层跳一段。
- EN 的上拉电阻 R5 放在三极管 Q1 正下方，EN 线贴着模组左边往上走到复位按键，再从模组上方绕到 EN 脚。
- 稳压芯片的散热片（接 3.3V）用宽线引出，旁边两个过孔接到内层 2 的 3.3V 平面。
- 传感器放在板子下边，离稳压芯片约 26 mm。

## 没有核对的

- **USB 差分阻抗没有算。** 线宽 7 mil，是按 D1 的焊盘间距定的，不是按嘉立创的叠层算出来的 90 Ω；板厂叠层和阻抗计算工具的数没有查。这是全速 USB（12Mbps），走线不到 15 mm，一般不要求阻抗控制，但这一点没有请用户确认。
- **两条数据线不等长。** D- 比 D+ 长约 190 mil（4.8 mm）：D+、D- 到 CH340C 的 5、6 脚要交换上下位置，D- 从 5 脚上方绕进芯片底下再接 6 脚。规范要求长度差在 50 mil 以内，这里没有做到；190 mil 对应的时间差约 30 ps，全速 USB 一位是 83 ns。
- **3.3V 的电流出处是借用的。** 契约里没有写 3.3V 的电流，`currents` 里 3V3 填的是 1A、出处写约束 E2（输入 1A 以上）：线性稳压的输出电流不会超过输入电流，按上限取。没有单独请用户确认。
- **四层板的支持是这次新加的**（`src/pcb-check.js`、`src/gates/pcb.js`、`src/eda-pcb.js`、`src/manufacture.js`）：内层只能整层铺平面、不走线，过孔都是通孔；程序不核对阻抗，内层平面上有没有被过孔切出的缝也不查（只靠编辑器 DRC 和飞线检查说明每个焊盘都接上了）。
- **禁铺区也是新加的**：只能写矩形，贯穿所有铜层。程序查了走线、过孔、焊盘不进禁铺区，读回覆铜的填充核对四层都没有铺进去；导出的 Gerber 里这一条有没有铜没有另外核对。净空区的大小是我按“天线下方加两侧整条板边”取的，模组手册 p.10 的推荐尺寸没有逐个数对过；天线性能没有仿真，也没有实测。
- 改版时评审闸门没有重过：第 2 版只改了板子尺寸和层数，第 3 版只重画了板子，电路都没变，`affects` 只列了 `drc` 及之后的闸门。
- 稳压芯片的温升只做了计算：Wi-Fi 持续发射时功耗约 0.57W，按手册的 120°C/W、环境 40°C 算结温约 109°C；发射峰值若持续，会超过 125°C。四层板上散热片接到内层平面后实际热阻会比手册的数小，没有仿真或实测。
- CH340C 输出高电平对模组输入门限的余量只有 0.2V。
- D1、D3 的截止电压来自器件库，没有读厂家手册；SMF7.0A 的钳位电压没有查。按键、红灯、Type-C 座的额定值来自商品页。三极管 BE 结的反向耐压没有查。
- TPD2EUSB30DRTR 的封装约 1 mm 见方，手工返修困难。
- 库存和价格：编辑器的接口读不到，下单前请在立创商城核对。
- 板面不匀：左下角和左上角各有一块空地，器件集中在中间。模组左边一排焊盘和 Q1、R3、R5 之间只隔一条 EN 线，位置比较挤。
- 制造文件：丝印压不压焊盘、阻焊桥、拼版和板厂的下单选项程序不查；没有把文件传到板厂下单页面试过，也没有打样。固件没有写，板子没有上电。

## 复现

需要 Node.js 20 以上、嘉立创EDA专业版客户端（已登录），在仓库根目录运行。[inputs/](inputs/) 里是本次 Agent 交回的数据。下面的步骤是按运行记录整理的，没有照着从头再跑一遍；`inputs/` 里的选型和原理图是加了静电保护之后的最终版，所以复现时不会经过上面“退回过的”那几步。

```bash
D=examples/case2-esp32-temp-humidity-repro
I=examples/case2-esp32-temp-humidity/inputs
node src/cli.js run    --dir $D --args $I/items.json
node src/cli.js contract upsert --dir $D --args $I/usb-data.json
node src/cli.js answer --dir $D --args $I/answers.json
node src/cli.js contract upsert --dir $D --args $I/e2-1a.json
node src/cli.js contract upsert --dir $D --args $I/esd.json
node src/cli.js run    --dir $D --args $I/budget.json
node src/cli.js run    --dir $D --args $I/core-candidates.json
node src/cli.js run    --dir $D --args $I/core-choices.json
node src/cli.js datasheet --dir $D --lcsc C2891839
node src/cli.js datasheet --dir $D --lcsc C84681
node src/cli.js datasheet --dir $D --lcsc C7274980
node src/cli.js datasheet --dir $D --lcsc C77361
node src/cli.js run    --dir $D --args $I/selection.json
node src/cli.js run    --dir $D --args $I/erc.json
node src/cli.js run    --dir $D --args $I/module.json
node src/cli.js run    --dir $D --args $I/integration.json
node src/cli.js run    --dir $D --args $I/review.json
node src/cli.js run    --dir $D --args $I/pcb-profile.json
node src/cli.js contract revise --dir $D --args $I/revise-4layer.json
node src/cli.js contract revise --dir $D --args $I/revise-keepout.json
node src/cli.js run    --dir $D --args $I/pcb-placement.json
node src/cli.js run    --dir $D --args $I/pcb-routing.json
```

最后一步画板、跑 DRC 和几何检查，接着 `run` 自己从编辑器导出制造文件，过 `dfm`、`bom`、`export`，到 `done`。布线计划里自动命名的网络（`$1N…`）和焊盘坐标以编辑器为准，新建的工程里可能和这份计划差一点，预检会指出来。数据手册是厂商的版权文件，不随仓库提供，由上面的 `datasheet` 命令下载。
