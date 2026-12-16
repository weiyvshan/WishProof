# 案例一：锂电池供电、Type-C 充电的 555 呼吸灯板

许愿：

> 做一块锂电池供电的 555 呼吸灯板，要能 Type-C 充电

## 当前进度

需求契约第 14 版，十个闸门都在这一版上通过，契约状态是“可以交付”。系统预算（`budget`）和核心器件由用户拍板（`core`）两个闸门是板子做完之后加的，2026-12-16 补做：没有重跑后面的闸门，只核对了已有的选型表和这两步的结果一致（功能块都是预算里的模块，两颗芯片就是用户选定的）。实测环境：宿主 Claude Code（会话模型 Claude Opus 5.5）；选型到 DRC 在嘉立创EDA专业版 V4.1.126 上跑，几何检查（第 14 版重读了一遍板子）和 `dfm`、`bom`、`export` 在 V4.1.128 上跑（2026-12-15）。

| 闸门 | 状态 | 证据 |
|---|---|---|
| budget | 通过：4 个模块、3 条电源轨。充电时从 Type-C 最多取约 580mA，按用户确认的 5V 1A 以上充电器（约束 E7，这一步新加）占用 58%；呼吸灯电路从电池取约 7.5mA | [wish/budget.md](wish/budget.md) |
| core | 通过：充电芯片和 555 各给了 3 个候选，用户都选了推荐项（TP4056-42-EMSOP8、TLC555CDR），原话记在证据里 | [wish/core.md](wish/core.md)，候选见 [wish/core-candidates.md](wish/core-candidates.md) |
| selection | 通过 | [wish/selection.md](wish/selection.md) |
| erc | 第 7 版通过：画法核对（连接和画图规范）无问题，编辑器原理图检查 0 项 | [wish/erc-r7.json](wish/erc-r7.json)，截图 [wish/schematic-r7.png](wish/schematic-r7.png) |
| netlist | 第 7 版通过，24 个器件、18 个网络逐引脚一致 | [wish/netlist-check-r7.md](wish/netlist-check-r7.md) |
| drc、geometry | 第 13 版通过，板子 40 × 18 mm。先定板型：低速两层板（Type-C 接口、带散热焊盘的芯片），固定在 `wish/pcb-profile.json`。第 8 版改掉覆铜细颈（D1、D2 上方的 VBUS 上移 20 mil）；第 9 版按布局布线规范把 U2 的 VSYS 从绕定时器件一圈改成底层短跳线（两个过孔）；第 10 版按功能区重排、把板子从 50 × 30 mm 缩到 40 × 18 mm（契约 M1 经用户同意改动），板型沿用；第 11 版给 24 个位号定了位置和朝向（闸门新加的位号丝印检查），定时电阻一排下移让出地方；第 12 版把位号按排对齐（同一排放同一侧）；第 13 版用新加的同排同侧对齐检查重过，计划不变；第 14 版板子没动，`drc` 沿用第 13 版的结果，`geometry` 重新读回一遍（99 段走线、16 个过孔、2 块覆铜，和第 13 版相同） | `wish/pcb-profile.json`（板型）、`wish/pcb.json`（布局布线计划）、`wish/drc-r13.json`、`wish/geometry-r14.json`、`wish/pcb-r13.png` |
| dfm | 第 14 版通过：读导出的 Gerber（8 层、3 个钻孔文件），板框闭合、40 × 18 mm，和几何检查查过的板一致；26 个孔（16 个过孔、6 个插件焊盘孔、4 个非金属化定位孔）都在板内，最小孔径 0.305 mm；铜层最细线 0.203 mm，丝印最细线 0.152 mm | [wish/dfm-r14.json](wish/dfm-r14.json) |
| bom | 第 14 版通过：导出的 BOM 19 行、24 个器件，每个位号的 C 编号和原理图一致，型号和数量与选型表一致 | [wish/bom-r14.json](wish/bom-r14.json)、[wish/bom-r14.csv](wish/bom-r14.csv) |
| export | 第 14 版通过：Gerber 就是 `dfm` 查过的那一份（两份证据里的校验和相同），BOM、贴片坐标从编辑器导出；三样互相对得上（24 个器件都在板框内），也和原理图、选型表一致，校验和记在证据文件里 | [wish/export-r14.json](wish/export-r14.json)，成品在 [wish/out-r14/](wish/out-r14/)：`gerber.zip`、`bom.csv`、`pick-and-place.csv` |

需求约束和每条的来源见 [wish/contract.md](wish/contract.md)，每一步的记录见 [wish/run-log.jsonl](wish/run-log.jsonl)。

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
- 系统预算里的电流是估算。电池的放电能力契约里没有规定，按本板的需求写成“能供 100mA 即可”；拨动开关的额定电流按 50mA 估，没有按手册核对（实际只走约 7.5mA）。
- 核心器件的候选里，没被选中的 4 个（TP4057、TP4054、LMC555、华冠 TLC555）没有读手册，理由只来自器件库的商品名。Type-C 座、电池座、开关没有列为核心器件给用户选。
- Type-C 座、电池座、拨动开关、三极管 4 个关键器件没有附数据手册，只核对了器件库里的型号和参数（选型表的“未按手册核对”一节）。
- 呼吸效果（周期、亮度变化）只做了计算，没有仿真或实测。
- 制造文件：丝印压不压焊盘、阻焊桥、拼版和板厂的下单选项程序不查；没有把文件传到板厂下单页面试过，也没有打样。
- 编辑器升到 V4.1.128 之后没有重跑选型、原理图检查、网表和 DRC；几何检查在新版本上重读过板子，结果和第 13 版相同。
- 版面：第 1 版由程序自动排版，块内有的连接改用了标签、符号横放，不符合画图规范。第 2 版改由 Agent 逐张编排（[inputs/erc.json](inputs/erc.json) 里有每个器件的坐标、每根导线、每个符号和文字的位置），程序核对规范后画出。第 3 版把 Type-C 块重排：J1 转 90° 让信号脚朝上，两个 GND 脚、两个 VBUS 脚各接一个符号，不再并线绕成套环（同网络的引脚并不并线由 Agent 权衡）。第 4 版按调整后的画图规范重排，改用一张 A4：TLC555 的 TRIG 和 THRES 分在芯片两侧，改用 TH 标签相连，全图没有交叉线；TP4056 的 TEMP、GND 脚和 J2 的地脚顺着引脚横放地符号；说明和公式写在所说明的电路旁；位号和取值分两行。第 5 版把五个框排成 3 列 × 2 排的网格：同排上下边对齐、同列左右边对齐、间距统一，标题栏上方留一整块空地。第 6 版照用户在编辑器里的微调写回：引脚不当拐角和接点，先直着引出 5 再拐或分叉（C1、C2、R1、R2、R4、R5、R6、C4、C5 各挪 5～10，R7、C3 之间的接点移到两引脚中间）；电源、地符号从引脚直着引出，J2 挪到和 SW1 同一高度；555 右侧 RESET 脚的 VSYS 朝下、GND 脚的地朝上，不再绕线；TH、OUT 标签的短线外端对齐、文字贴外端；SW1 的位号、型号分到器件上下。SW1 的位号上移到引脚端点之上（按估算的字高，原位置会压到引脚区域）。第 6 版曾把 R7、C3 之间的十字接点拆成两个 T 形接点，用户改回一个接点，第 7 版照用十字接点（编辑器接口一次画不了十字，程序先画其余各段，再单独补画一段，网表核对连通）。位号、取值文字的大小按导出图量出的字宽估算。

## 复现

需要 Node.js 20 以上、嘉立创EDA专业版客户端（已登录），在仓库根目录运行。[inputs/](inputs/) 里是本次 Agent 交回的数据，按顺序交给 `run` 即可复现，不需要模型。

```bash
D=examples/case1-breathing-led-repro
node src/cli.js run    --dir $D --args examples/case1-breathing-led/inputs/items.json
node src/cli.js answer --dir $D --args examples/case1-breathing-led/inputs/answers.json
node src/cli.js contract upsert --dir $D --args examples/case1-breathing-led/inputs/budget-constraint.json
node src/cli.js run    --dir $D --args examples/case1-breathing-led/inputs/budget.json
node src/cli.js run    --dir $D --args examples/case1-breathing-led/inputs/core-candidates.json
node src/cli.js run    --dir $D --args examples/case1-breathing-led/inputs/core-choices.json
node src/cli.js datasheet --dir $D --lcsc C21417
node src/cli.js datasheet --dir $D --lcsc C6986
node src/cli.js run    --dir $D --args examples/case1-breathing-led/inputs/selection.json
node src/cli.js run    --dir $D --args examples/case1-breathing-led/inputs/erc.json
```

最后一步会在程序自己开的编辑器窗口里新建工程、画原理图，然后依次跑 ERC 和网表对照，停在 `drc`（`needs_data`）：先交板型（板上有哪几类电路），再按返回的封装、网络和规范做布局布线，把计划交回后程序画板、跑 DRC 和几何检查（本次交的计划在 `wish/pcb.json`），接着不用再交数据，`run` 自己从编辑器导出制造文件，过 `dfm`、`bom`、`export`，到 `done`，成品在 `wish/out-r<版本>/`。数据手册是厂商的版权文件，不随仓库提供，由上面的 `datasheet` 命令下载。
