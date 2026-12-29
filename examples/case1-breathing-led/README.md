# 案例一：锂电池供电、Type-C 充电的 555 呼吸灯板

许愿：

> 做一块锂电池供电的 555 呼吸灯板，要能 Type-C 充电

## 当前进度

需求契约第 1 版，十三个闸门都在这一版上通过，可以交付。`wish/` 里的成品是 2026-12-24 照 [inputs/](inputs/) 从许愿开始重放出来的：嘉立创EDA专业版 V4.1.140，在新建的工程里画，宿主 Claude Code。工程文件 `wish/project-r1.epro2` 清空了编辑器写进去的账号信息，其余内容没有动，重新导入编辑器核对过。

设计是 2026-12-19 定下的（宿主 Claude Code，会话模型 Claude Fable 5.2，嘉立创EDA专业版 V4.1.128；那一次的成品在仓库历史的提交 `bce1914` 里，再之前的第 1～14 版在 `754561d` 里）。用户的确认、选型和评审意见都是当时的原话，重放时照用，没有重新问过。电路、选型没有变，这次改的只有摆放和走线（会话模型 Claude Opus 5.6）：

- V4.1.140 新建的工程要求器件外框（含丝印）之间至少隔 3.937 mil（0.1 mm），V4.1.128 没有这条要求。原来的摆放有 11 对器件不够，本地预检会退回，编辑器 DRC 也会报。
- 挪了 12 个器件，每个方向最多 18.2 mil，外框之间都留到 4 mil 以上，相关的走线、过孔和位号跟着改。板子尺寸和分区没有变。R5、D2 下移后不再和 U1 的引脚对齐，这条线加了一个 45° 的折弯，走线从 108 段变成 110 段。

退回过的几次：

- 核心器件（2026-12-19）：用户第一次给 555 选了国产的华冠 TLC555M/TR。下载手册读后发现它最低工作电压 4.5V（手册 V1.4 第 1、3 页），不满足约束 E4 的 3.0~4.2V，`core` 登记为不通过，用户改选 TLC555CDR。现在候选要带手册上的电压限值，程序在给候选时就会拦下这种器件，所以 `inputs/core-candidates.json` 和 `wish/` 里的候选清单都没有它。
- 选型（2026-12-24 重放）：`datasheet` 命令没有下载到两份手册（立创商城返回 HTTP 405，TI 官网超时），`selection` 因为找不到手册文件退回一次。放入之前下载好的手册后通过。
- 布局布线（2026-12-24 重放）：没有退回，摆放和走线都是一次通过。

| 闸门 | 状态 | 证据 |
|---|---|---|
| budget | 通过：4 个模块、3 条电源轨。充电时从 Type-C 最多取约 585mA，按 5V 1A 以上的充电器（约束 E7）占用 59%；呼吸灯电路从电池取约 9.5mA | [wish/budget.md](wish/budget.md) |
| core | 通过：充电芯片给了 3 个候选、555 给了 2 个，用户选定 TP4056-42-EMSOP8、TLC555CDR，原话记在证据里 | [wish/core.md](wish/core.md)，候选见 [wish/core-candidates.md](wish/core-candidates.md) |
| selection | 通过：21 项器件，2 颗芯片对照了手册 | [wish/selection.md](wish/selection.md) |
| erc | 通过：画法核对（连接和画图规范）无问题，编辑器原理图检查 0 项 | [wish/erc-r1.json](wish/erc-r1.json)，截图 [wish/schematic-r1.png](wish/schematic-r1.png) |
| netlist | 通过：24 个器件、18 个网络逐引脚一致 | [wish/netlist-check-r1.md](wish/netlist-check-r1.md) |
| module | 通过：4 个模块，对着 TP4056、TLC555 的手册核对了 17 个芯片引脚的电压、29 项额定值的余量（实际值不超过额定的 80%）、9 条外围计算。充电电流 0.5A，振荡周期 3.12s，LED 电流上限 7.6mA | [wish/module.md](wish/module.md) |
| integration | 通过：按实际器件重算，VBUS 579.2mA（58%）、VBAT 8.88mA（9%）、VSYS 8.87mA（18%）；跨模块信号 OUT 对到预算的 555_OUT | [wish/integration.md](wish/integration.md) |
| review | 通过：用户 2026-12-19 看过评审材料后表态“通过评审”，重放时电路没有变，沿用这句原话 | [wish/review.md](wish/review.md) |
| drc | 通过：板型是低速两层板（Type-C 接口、带散热焊盘的芯片），板子 40 × 18 mm，24 个器件、110 段走线、16 个过孔、2 块覆铜；编辑器 DRC 0 项，飞线 0 条 | `wish/pcb-profile.json`（板型）、`wish/pcb.json`（布局布线计划）、[wish/drc-r1.json](wish/drc-r1.json)、[wish/pcb-r1.png](wish/pcb-r1.png) |
| geometry | 通过：从编辑器读回 110 段走线、16 个过孔，断头线、锐角、直角拐弯、间距和连通都无问题 | [wish/geometry-r1.json](wish/geometry-r1.json) |
| dfm | 通过：读导出的 Gerber（8 层、3 个钻孔文件），板框闭合、40 × 18 mm，和几何检查查过的板一致；26 个孔都在板内，最小孔径 0.305 mm；铜层最细线 0.203 mm，丝印最细线 0.152 mm | [wish/dfm-r1.json](wish/dfm-r1.json) |
| bom | 通过：导出的 BOM 19 行、24 个器件，每个位号的 C 编号和原理图一致，型号和数量与选型表一致 | [wish/bom-r1.json](wish/bom-r1.json)、[wish/bom-r1.csv](wish/bom-r1.csv) |
| export | 通过：Gerber 就是 `dfm` 查过的那一份（两份证据里的校验和相同），BOM、贴片坐标从编辑器导出；三样互相对得上（24 个器件都在板框内），也和原理图、选型表一致 | [wish/export-r1.json](wish/export-r1.json)，成品在 [wish/out-r1/](wish/out-r1/)：`gerber.zip`、`bom.csv`、`pick-and-place.csv` |

需求约束和每条的来源见 [wish/contract.md](wish/contract.md)，每一步的记录见 [wish/run-log.jsonl](wish/run-log.jsonl)。原理图和板子的截图我（Agent）都打开看过。

## 电路

| 功能块 | 做法 | 依据 |
|---|---|---|
| Type-C 输入 | 只取 VBUS、GND，CC1、CC2 各 5.1kΩ 下拉 | Type-C 受电端规范 |
| 充电 | TP4056，PROG 2.2kΩ 对应 500mA；红灯接 CHRG 表示充电中，绿灯接 STDBY 表示充满；TEMP 接地 | TP4056 手册 p.3 图 5、p.5、p.9 |
| 电池与开关 | PH2.0 2P 电池座；拨动开关只切断 555 电路的供电（VSYS），不影响充电 | 约束 I2、I3 |
| 555 振荡 | TLC555（CMOS，2V 起可用），无稳态接法，RA 10kΩ、RB 220kΩ、C 10µF，周期 T = 0.693 × (RA + 2RB) × C ≈ 3.1s；CONT 接 10nF | TLC555 手册 p.17 图 6-5、式 1~4 |
| 呼吸驱动 | 555 输出经 12kΩ、100µF（τ = 1.2s）缓升缓降，驱动 MMBT3904，发射极接 330Ω，LED 接在集电极；电池 3.7V 时 LED 最大约 5mA | 计算见选型表的依据一列 |

与手册典型应用的差别：

- TP4056 的 PROG 电阻用 2.2kΩ。手册典型应用里没有给出具体阻值，2.2kΩ 是按约束 E3 的 500mA 和手册第 5 页的电气特性表选的。
- TLC555 的手册典型电路标注的电源是 5~15V，本板用电池直接供电，为 3.0~4.2V。手册第 1 页的特性一节写明它支持 2V 至 15V 单电源工作。

## 没有核对的

- 库存和价格：编辑器的接口读不到，下单前请在立创商城核对。
- 电流都是按手册参数算的，没有实测。电池的放电能力契约里没有规定，按本板的需求写成“能供 100mA 即可”。
- 低电量时充不到 500mA：电池 3.0V 时 TP4056 要耗散约 1.29W，按手册第 2 页图上的 130°C/W 会到 145°C 的限温点，芯片自己降电流。评审时已告知用户。
- TP4056 手册有两处读不出来：第 2 页 BAT 脚的绝对最大值印成 0.7V，和芯片把这个脚稳在 4.2V 矛盾，模块检查里改用第 5 页 VFLOAT 的上限 4.242V；CHRG、STDBY 的额定值条目名称显示不出来，按典型电路里它们上拉到 VCC（最高 8V）取。
- 无源器件、连接器、开关、三极管的额定值取自立创商城商品页，不是厂家手册。绿灯 D2 商品页只写“正向电流 5mA”，没说是不是上限，当上限用。CC 脚的电压上限 2.04V 出自 Type-C 规范。
- 模块检查里手册的数是 Agent 填的，程序只核对它们和原理图是否自洽、算式重算是否一致。信号的逻辑电平门限、时序、上电顺序没有查。
- 核心器件的候选里，TP4057、TP4054、LMC555 只查了手册上的电压限值，其余理由来自器件库的商品名。Type-C 座、电池座、开关没有列为核心器件给用户选。充电芯片的三个候选都是国产的，用户说“选国产的”时按推荐项登记了 TP4056。
- 约束 E8（VSYS 走线按 100mA 设计）是画板时为了给电源线宽一个出处加的推导约束，依据是系统预算的 9.5mA，没有单独请用户确认。
- 呼吸效果（周期、亮度变化）只做了计算，没有仿真或实测。
- 制造文件：丝印压不压焊盘、阻焊桥、拼版和板厂的下单选项程序不查；没有把文件传到板厂下单页面试过，也没有打样。

## 复现

需要 Node.js 20 以上、嘉立创EDA专业版客户端（已登录），在仓库根目录运行。[inputs/](inputs/) 里是本次 Agent 交回的数据，按顺序交给 `run` 即可复现，不需要模型。

```bash
D=examples/case1-breathing-led-repro
I=examples/case1-breathing-led/inputs
node src/cli.js run    --dir $D --args $I/items.json
node src/cli.js answer --dir $D --args $I/answers.json
node src/cli.js run    --dir $D --args $I/budget.json
node src/cli.js run    --dir $D --args $I/core-candidates.json
node src/cli.js run    --dir $D --args $I/core-choices.json
node src/cli.js datasheet --dir $D --lcsc C21417
node src/cli.js datasheet --dir $D --lcsc C6986
node src/cli.js run    --dir $D --args $I/selection.json
node src/cli.js run    --dir $D --args $I/erc.json
node src/cli.js run    --dir $D --args $I/module.json
node src/cli.js run    --dir $D --args $I/integration.json
node src/cli.js run    --dir $D --args $I/review.json
node src/cli.js run    --dir $D --args $I/pcb-profile.json
node src/cli.js contract upsert --dir $D --args $I/vsys-current.json
cp $I/pcb-placement.json $I/pcb-routing.json $D/wish/
node src/cli.js run    --dir $D --data wish/pcb-placement.json
node src/cli.js run    --dir $D --data wish/pcb-routing.json
```

`erc.json` 那一步会在程序自己开的编辑器窗口里新建工程、画原理图，跑 ERC 和网表对照。`review.json` 里是用户评审时的原话，评审材料由前一步 `integration.json` 那次调用生成。最后一步画板、跑 DRC 和几何检查，到 `done`。`wish/` 里的成品是制造文件还算闸门时做的，所以有 `dfm`、`bom`、`export` 三项；现在它们不是闸门，要制造文件再运行 `node src/cli.js export --dir $D`，成品在 `wish/out-r<版本>/`。布线计划里自动命名的网络（`$1N…`）和焊盘坐标以编辑器为准，新建的工程里可能和这份计划差一点，预检会指出来。数据手册是厂商的版权文件，不随仓库提供，由上面的 `datasheet` 命令下载，TI 官网传得慢，TLC555 那份要一分钟左右。下载不到时报错会写明打开哪个网址、存到哪里：两份分别是工程目录里的 `datasheets/TP4056-42-EMSOP8.pdf`、`datasheets/TLC555CDR.pdf`，自己下载放好后直接交 `selection.json`。立创商城上 TP4056 的手册有两版，选型和模块检查引用的页码对应 REV_2.4（15 页），命令下载的就是这一版；商城页面默认显示的是 REV_2.0（17 页），页码对不上。这份计划在 V4.1.140 上重放通过。
