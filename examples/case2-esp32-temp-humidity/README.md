# 案例二：ESP32 温湿度采集板（四层，改过三版）

许愿：

> 做一块 ESP32 的温湿度采集板，Type-C 供电，串口输出数据

## 当前进度

需求契约第 4 版，闸门都通过，可以交付（那时制造文件的 `dfm`、`bom`、`export` 也是闸门，一共十三个；现在是十个，见 [README](../../README.md#每一步程序查什么)）。`wish/` 里的成品是 2026-12-28 照 [inputs/](inputs/) 从许愿开始重放出来的：嘉立创EDA专业版 V4.1.140，在新建的工程里画，中间没有手改数据，宿主 Claude Code（会话模型 Claude Opus 5.6）。走通以后为了拍过程，第 4 版的原理图和板子又照同样的数据重画过几次，设计没有动，记录在 `wish/run-log.jsonl` 里。

设计是 2026-12-19 定下的（宿主 Claude Code，会话模型 Claude Fable 5.2；那一次的成品和运行记录在仓库历史的提交 `72be015` 里）。用户的确认、选型、改版和评审意见都是当时的原话，重放时照用，没有重新问过；契约里的改版时间是重放的时间。电路、选型和约束没有变，所以没有开新版本。

2026-12-28 改的是原理图的画法：两处横放的地符号（U2 的 1 脚、U4 的 2 脚）离旁边的导线太近，现在的预检会退回，挪开了，连接没有变。2026-12-24 改的是摆放和走线（会话模型 Claude Opus 5.6）：

- V4.1.140 新建的工程要求器件外框（含丝印）之间至少隔 3.937 mil（0.1 mm）。原来的摆放有 6 对器件不够（U1 和 U2、Q1 和 R3、Q2 和 R4、U3 和 C4、U3 和 C5、SW2 和 C7），本地预检会退回。
- 挪了 7 个器件：U1、C1、R3 上移 3 mil，C4 上移 5 mil，C5 上移 9 mil，Q2 下移 7 mil，C7 右移 4.5 mil。外框之间都留到 4 mil 以上，相关的走线、过孔和位号跟着改。板子尺寸、分区、走线段数和过孔数没有变。
- 第 3 版的板子用同样的摆放一起重画了，`wish/` 里第 3 版的成品也是重放时画的。

## 改版经过（2026-12-19）

第 1 版走到评审通过、定了板型，准备画板时改了需求：两层板上 USB 数据线做不了阻抗控制，50 × 30 mm 的板子也给模组天线让不出位置，用户决定“那就换四层板并加长板子”“板长按 60×30mm”。于是用 `contract revise` 开了第 2 版：

- 锁定的约束 M1（板子尺寸）从 50x30mm 改成 60x30mm，MF1（层数）从 2 改成 4，用户同意的原话记在 [wish/contract.json](wish/contract.json) 里。
- 受影响的闸门只列了 `drc` 及之后的五个。原理图、选型和评审没有重做：这次改版不动电路，器件和网络都没变。
- 第 2 版是这个程序第一次画四层板：顶层、底层走线，内层 1 整层铺地，内层 2 整层铺 3.3V。

第 2 版画完后又开了第 3 版，这次契约里的约束一条没改，只重画板子：第 2 版时程序还不会在覆铜上挖禁铺区，模组的天线只好伸出右板边约 6.4 mm，整机约 66 mm，超过了用户说的 60 mm。用户看到后说“修复这个问题”。程序加了禁铺区（`keepouts`），第 3 版把模组整个收进板内，右边整条 6.9 mm 宽的天线净空区四层都不铺铜。`affects` 同样只列 `drc` 及之后的五个闸门。第 2 版（天线伸出板边的那一版）的证据文件没有放进仓库，重放时也没有画，这里只留第 3 版的成品。

第 4 版改了电路：用户说“加状态灯”，契约新增约束 F9，模组的 IO23（37 脚，空闲、不是自举脚）经 R10（330Ω）接一颗绿灯 D4 到地，高电平点亮。这是在原来的嘉立创工程上改的，从系统预算一路重走到导出。

- `affects` 列了除 `core` 以外的十二个闸门；核心器件没变，带了过来。
- `netlist` 闸门把第 1 版和第 4 版编辑器导出的网表逐引脚对比，结果在 [wish/netlist-diff-r4.md](wish/netlist-diff-r4.md)：新增 D4、R10 两个器件；GND 多了 D4.2；多了 STATUS（U3.37、R10.1）和 D4.1、R10.2 两个网络；137 个引脚里 5 个的连接变了，132 个没变。第 2、3 版没动电路，没有重新导出网表，所以比的是第 1 版。
- 评审重过了一次。第一次用户看过后说“换成绿灯”，退回选型：灯从红的 NCD0805R1 换成绿的 NCD0805G1，限流电阻从 1kΩ 换成 330Ω；器件库里绿灯的符号是 1 脚阳极、2 脚阴极，和红灯相反，连接关系跟着改了。重走到评审后用户表态“通过评审”。
- 板子上 D4、R10 放在模组右下角 IO23 焊盘的正下方，别的器件和走线没有动。

2026-12-19 退回过的：

- 选型：四脚按键 TS-1187A-B-A-B 查不到哪两脚内部相通，换成两脚的 TS-1088-AR02016。
- 用户在选型之后加了一条需求“需要静电保护”（约束 I4），选型、原理图、网表对照重做。原先选的 USBLC6-2SC6 把 VBUS 也接进去，商品页上的截止电压是 5V，VBUS 上限 5.25V 过不了 80% 降额；用户选了“数据线和 VBUS 分开保护”：数据线用 TPD2EUSB30DRTR，VBUS 另加一颗 SMF7.0A。
- 原理图预检退回 4 处（引线穿过外形、说明文字压符号、型号文字出框），改了画法。
- 布线（第 2 版）：第一次交回后编辑器 DRC 报模组底部中间那个接地小焊盘没连上，覆铜检查报按键焊盘和板边之间的地铜只剩一条细颈。补了接地焊盘之间的连线，把按键往板内挪了 25 mil 后通过。
- 网表对比（第 4 版）：第一次出的对比文件写“35 个引脚的连接变了”，是把 GND 上原有的引脚也算了进去；程序改成只算自己换了网络的引脚后重出。
- 模块检查（第 4 版）：稳压结温那条计算第一次没把状态灯的电流算进去，补上后重交。
- 布线（第 3 版）：第一次交回后覆铜检查报 IO0 走线和传感器焊盘之间的地铜只剩一条细颈，把 IO0 的线压低 22 mil 把这条缝堵死后通过。

2026-12-24 重放时退回过一次：第 4 版布线，新工程里读回的 D4 焊盘坐标和原计划差 0.1 mil，D4 到地过孔的线不再竖直，预检退回；过孔跟着挪 0.1 mil 后通过。读数本来就只精确到 0.1 mil，后来程序放宽了这个容差，2026-12-28 重放时没有退回。

## 闸门和证据

| 闸门 | 状态 | 证据 |
|---|---|---|
| budget | 通过：系统预算，输入按 5V 1A 以上的充电器（约束 E2） | [wish/budget.md](wish/budget.md) |
| core | 通过：核心器件由用户选定，原话记在证据里 | [wish/core.md](wish/core.md)，候选见 [wish/core-candidates.md](wish/core-candidates.md) |
| selection | 通过：30 个器件，4 颗芯片（AMS1117-3.3、CH340C、ESP32-WROOM-32E、SHT30）对照了手册 | [wish/selection.md](wish/selection.md) |
| erc | 通过：30 个器件、6 个功能块、20 个网络，画法核对无问题，编辑器原理图检查 0 项 | [wish/erc-r4.json](wish/erc-r4.json)，截图 [wish/schematic-r4.png](wish/schematic-r4.png) |
| netlist | 通过：30 个器件、20 个网络逐引脚一致，38 个不连接的引脚；和第 1 版的网表逐引脚对比 | [wish/netlist-check-r4.md](wish/netlist-check-r4.md)、[wish/netlist-diff-r4.md](wish/netlist-diff-r4.md) |
| module | 通过：对着手册核对了 68 个引脚的电压、31 项额定值的余量（实际值不超过额定的 80%）、11 条计算 | [wish/module.md](wish/module.md) |
| integration | 通过：按实际器件重算，VBUS 412.2mA（41%）、3V3 402.2mA（40%），8 个跨模块网络对上 | [wish/integration.md](wish/integration.md) |
| review | 通过：第 4 版重新评审，用户先提了“换成绿灯”，改完后表态“通过评审”，重放时电路没有变，沿用这句原话；评审材料里带网表对比 | [wish/review.md](wish/review.md) |
| drc | 通过：板型是含受控阻抗接口的四层板（Type-C、USB 数据线、射频和天线、ESD 器件、带散热焊盘的芯片），板子 60 × 30 mm，30 个器件、161 段走线、48 个过孔、4 块覆铜、1 块禁铺区；编辑器 DRC 0 项，飞线 0 条 | `wish/pcb-profile.json`、`wish/pcb.json`、[wish/drc-r4.json](wish/drc-r4.json)、[wish/pcb-r4.png](wish/pcb-r4.png) |
| geometry | 通过：从编辑器读回 165 段走线、48 个过孔，断头线、锐角、直角拐弯、间距和连通都无问题；四层的覆铜都没有铺进禁铺区，编辑器里有对应的禁止区域 | [wish/geometry-r4.json](wish/geometry-r4.json) |
| dfm | 通过：读导出的 Gerber（10 个图层文件，含两个内层，3 个钻孔文件），板框闭合、60 × 30 mm；54 个孔都在板内，最小孔径 0.305 mm；铜层最细线 0.152 mm | [wish/dfm-r4.json](wish/dfm-r4.json) |
| bom | 通过：导出的 BOM 19 行、30 个器件，每个位号的 C 编号和原理图一致 | [wish/bom-r4.json](wish/bom-r4.json)、[wish/bom-r4.csv](wish/bom-r4.csv) |
| export | 通过：Gerber 就是 `dfm` 查过的那一份，BOM、贴片坐标从编辑器导出，三样互相对得上 | [wish/export-r4.json](wish/export-r4.json)，成品在 [wish/out-r4/](wish/out-r4/)：`gerber.zip`、`bom.csv`、`pick-and-place.csv` |

需求约束和每条的来源见 [wish/contract.md](wish/contract.md)，重放时每一步的记录见 [wish/run-log.jsonl](wish/run-log.jsonl)。原理图和板子的截图我（Agent）都打开看过。

## 电路

| 功能块 | 做法 | 依据 |
|---|---|---|
| Type-C 输入 | 取 VBUS、GND 和两组 D+、D-；CC1、CC2 各 5.1kΩ 下拉 | Type-C 受电端规范 |
| 静电保护 | 数据线用 TPD2EUSB30DRTR（D1），VBUS 用 SMF7.0A（D3） | 约束 I4；用户选的“分开保护” |
| 稳压 | AMS1117-3.3，输入 10µF、输出 22µF | 手册 p.3、p.4 |
| USB 转串口 | CH340C（内置时钟，不用晶振），3.3V 供电时 V3 脚接 VCC；DTR、RTS 经两个 MMBT3904 交叉控制 EN 和 IO0，实现自动下载 | CH340 手册 p.9；乐鑫的自动下载电路 |
| 主控 | ESP32-WROOM-32E 模组（带天线、晶振、Flash）；EN 上拉 10kΩ、对地 1µF；复位和 BOOT 两个按键 | 模组手册 p.10、p.14、p.15 |
| 传感器 | SHT30-DIS，I2C 接模组的 IO21（SDA）、IO22（SCL），各 10kΩ 上拉 | SHT30 手册 p.6、p.8 |
| 电源指示灯 | 3.3V 经 1kΩ 接红灯（D2） | 约束 F6 |
| 状态灯 | 模组 IO23 经 330Ω 接绿灯（D4）到地，高电平点亮，最多约 2.6mA | 约束 F9；模组手册 p.13（自举脚）、p.15（GPIO 拉电流 40mA） |

## 板子

- 60 × 30 mm，四层。Type-C 座在左边板边，插口朝外；模组在右边，整个在板内，天线那一端贴着右板边。右边从 x = 2090 mil 到板边、整个板高的一条（约 6.9 × 30 mm）是禁铺区：四层的覆铜在这里都挖开，里面没有走线、过孔和焊盘。
- USB 差分对在顶层，从座子经 D1 到 CH340C，D+ 长约 10 mm、D- 长约 14 mm，不换层，正下方是内层 1 的地。座子上两组 D+、D- 是交错排的，D- 的另一个焊盘从座子底下绕过去接上。
- 串口的 TXD、RXD 和 I2C 的 SCL 各用两个过孔从底层走；DTR 到 R3 也从底层跳一段。
- EN 的上拉电阻 R5 放在三极管 Q1 正下方，EN 线贴着模组左边往上走到复位按键，再从模组上方绕到 EN 脚。
- 稳压芯片的散热片（接 3.3V）用宽线引出，旁边两个过孔接到内层 2 的 3.3V 平面。
- 传感器放在板子下边，离稳压芯片约 26 mm。
- 状态灯 D4 和限流电阻 R10 在右下角：R10 竖放在 IO23 焊盘正下方，D4 在它左边，阴极就近打一个过孔到地平面。R10 的位号丝印有一部分落在天线净空区里（丝印不是铜）。

## 没有核对的

- **USB 差分阻抗没有算。** 线宽 7 mil，是按 D1 的焊盘间距定的，不是按嘉立创的叠层算出来的 90 Ω；板厂叠层和阻抗计算工具的数没有查。这是全速 USB（12Mbps），走线不到 15 mm，一般不要求阻抗控制，但这一点没有请用户确认。
- **两条数据线不等长。** D- 比 D+ 长约 190 mil（4.8 mm）：D+、D- 到 CH340C 的 5、6 脚要交换上下位置，D- 从 5 脚上方绕进芯片底下再接 6 脚。规范要求长度差在 50 mil 以内，这里没有做到；190 mil 对应的时间差约 30 ps，全速 USB 一位是 83 ns。
- **3.3V 的电流出处是借用的。** 契约里没有写 3.3V 的电流，`currents` 里 3V3 填的是 1A、出处写约束 E2（输入 1A 以上）：线性稳压的输出电流不会超过输入电流，按上限取。没有单独请用户确认。
- **四层板的支持是做这个案例时新加的**（`src/pcb-check.js`、`src/gates/pcb.js`、`src/eda-pcb.js`、`src/manufacture.js`）：内层只能整层铺平面、不走线，过孔都是通孔；程序不核对阻抗，内层平面上有没有被过孔切出的缝也不查（只靠编辑器 DRC 和飞线检查说明每个焊盘都接上了）。
- **禁铺区也是那时新加的**：只能写矩形，贯穿所有铜层。程序查了走线、过孔、焊盘不进禁铺区，读回覆铜的填充核对四层都没有铺进去；导出的 Gerber 里这一条有没有铜没有另外核对。净空区的大小是我按“天线下方加两侧整条板边”取的，模组手册 p.10 的推荐尺寸没有逐个数对过；天线性能没有仿真，也没有实测。
- **绿灯在 3.3V 下可能偏暗。** 商品页给的正向压降是 2.5~3.6V（20mA 下），上限比 3.3V 还高；压降 2.5V 时电流约 2.6mA，3.0V 时约 0.9mA。小电流下压降会低一些，低多少要看厂家手册的曲线，手册没有读到。商品页也没有给最大正向电流，按测试电流 20mA 当上限。要打样看亮度。
- **绿灯的极性没有对照手册。** 1 脚阳极、2 脚阴极是器件库符号上写的，符号引脚和封装焊盘的对应、封装上的极性标记没有对照厂家手册核对。
- 系统预算里状态灯的电流写的是“约 2mA”，那是选型前按红灯估的；换绿灯后最多 2.6mA，预算没有重做，模块检查和集成检查用的是新数。
- 第 2、3 版改版时评审闸门没有重过：第 2 版只改了板子尺寸和层数，第 3 版只重画了板子，电路都没变，`affects` 只列了 `drc` 及之后的闸门。第 4 版改了电路，评审重过了。
- 稳压芯片的温升只做了计算：Wi-Fi 持续发射时功耗约 0.57W，按手册的 120°C/W、环境 40°C 算结温约 109°C；发射峰值若持续，会超过 125°C。四层板上散热片接到内层平面后实际热阻会比手册的数小，没有仿真或实测。
- CH340C 输出高电平对模组输入门限的余量只有 0.2V。
- D1、D3 的截止电压来自器件库，没有读厂家手册；SMF7.0A 的钳位电压没有查。按键、红灯、绿灯、Type-C 座的额定值来自商品页。三极管 BE 结的反向耐压没有查。
- TPD2EUSB30DRTR 的封装约 1 mm 见方，手工返修困难。
- 库存和价格：编辑器的接口读不到，下单前请在立创商城核对。
- 板面不匀：左下角和左上角各有一块空地，器件集中在中间。模组左边一排焊盘和 Q1、R3、R5 之间只隔一条 EN 线，位置比较挤。
- 制造文件：丝印压不压焊盘、阻焊桥、拼版和板厂的下单选项程序不查；没有把文件传到板厂下单页面试过，也没有打样。固件没有写，板子没有上电。

## 复现

需要 Node.js 20 以上、嘉立创EDA专业版客户端（已登录），在仓库根目录运行。[inputs/](inputs/) 里是本次 Agent 交回的数据。下面的步骤 2026-12-28 在 V4.1.140 上照着从头跑通过，中间没有手改数据；`core-needs.json`、`core-modules.json` 是那时补的：有了模块库以后，选核心器件前要先看库里有没有现成的模块，这个设计定下时还没有模块库，所以都不用；`inputs/` 里第 1 版的选型和原理图是加了静电保护之后的那一份，第 4 版的是换成绿灯之后的那一份，所以复现时不会经过上面“退回过的”那几步，也不会经过“换成绿灯”那次退回（那次的评审意见留在 `inputs/review-r4-changes.json`）。

```bash
D=examples/case2-esp32-temp-humidity-repro
I=examples/case2-esp32-temp-humidity/inputs
node src/cli.js run    --dir $D --args $I/items.json
node src/cli.js answer --dir $D --args $I/usb-answers.json
node src/cli.js contract upsert --dir $D --args $I/usb-data.json
node src/cli.js answer --dir $D --args $I/answers.json
node src/cli.js contract upsert --dir $D --args $I/e2-1a.json
node src/cli.js contract upsert --dir $D --args $I/esd.json
node src/cli.js run    --dir $D --args $I/budget.json
node src/cli.js run    --dir $D --args $I/core-needs.json
node src/cli.js run    --dir $D --args $I/core-modules.json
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
node src/cli.js run    --dir $D --args $I/pcb-profile.json
node src/cli.js run    --dir $D --args $I/pcb-placement-r3.json
node src/cli.js run    --dir $D --args $I/pcb-routing-r3.json
node src/cli.js contract revise --dir $D --args $I/revise-status-led.json
node src/cli.js run    --dir $D --args $I/budget-r4.json
node src/cli.js run    --dir $D --args $I/selection-r4.json
node src/cli.js run    --dir $D --args $I/erc-connections-r4.json
node src/cli.js run    --dir $D --args $I/erc-drawing-r4.json
node src/cli.js run    --dir $D --args $I/module-r4.json
node src/cli.js run    --dir $D --args $I/integration.json
node src/cli.js run    --dir $D --args $I/review-r4.json
node src/cli.js run    --dir $D --args $I/pcb-profile.json
node src/cli.js run    --dir $D --args $I/pcb-placement.json
node src/cli.js run    --dir $D --args $I/pcb-routing.json
```

两次布线（`pcb-routing-r3.json`、`pcb-routing.json`）那一步画板、跑 DRC 和几何检查，到 `done`。`wish/` 里的成品是制造文件还算闸门时做的，所以有 `dfm`、`bom`、`export` 三项，上面写的闸门个数也是那时的；现在它们不是闸门，要制造文件再运行 `node src/cli.js export --dir $D`。布线计划里自动编号的网络（`$1N…`）每个新工程都会换名字，程序按走线接的焊盘换成现在的，不用手改；报“不在原理图里”时才照 `wish/needs-drc.json` 里 `pads` 的网络名改。数据手册是厂商的版权文件，不随仓库提供，由上面的 `datasheet` 命令下载。重放当时有三份下载不到，用的是 2026-12-19 下载的；之后命令修好了，四份都能下载，其中 CH340C 下到的和当时用的不是同一份文件，页码可能对不上。
