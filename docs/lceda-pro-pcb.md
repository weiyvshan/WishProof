# PCB 接口实测记录

实测版本：**JLCEDA Pro 4.1.126.e878aa07**，全在线模式（`mode query` 返回 `ONLINE`），2026-12-11。
接口说明以 [lceda-pro/api](lceda-pro/api/) 的快照为准，这里只记实测到的行为和与文档不一致的地方。编辑器升级后要重测。

试验在程序自己的窗口、案例一工程的 PCB1 上做。摸底阶段没有调用 `pcb_Document.save()`；后来 `drc` 闸门在案例一上画了整板并保存，保存的实测结论见下。

## 结论

A6（两层板布局布线、DRC 为零）和 A8（Gerber、BOM、坐标文件）需要的接口都可用。
A7（断头线、锐角、未布通飞线）可以用 `getRatlines` 加走线几何在本地算。
B5（可制造性检查）没有现成接口：`pcb_Dfm` 只在私有化部署版可用。

## 基本约定

- 坐标单位是 **mil**，Y 轴向上（笛卡尔坐标）。
- 文档说 `TPCB_PolygonSourceArray` 用 SVG 坐标系（Y 向下）。实测板框和覆铜的多边形与器件坐标同向，**不用取反**：`[0, 0, 'L', 2000, 0, 2000, 1000, 0, 1000, 0, 0]` 画出的板框包围盒是 Y 0 到 1000，放在 `y: 500` 的器件落在板框里。
- 图层 ID：顶层 1、底层 2、顶层丝印 3、底层丝印 4、板框 11、多层 12（通孔焊盘在这一层）。新建的 PCB 是两层铜；`eda.pcb_Layer.setTheNumberOfCopperLayers(4)` 改成四层后多出内层 1（ID 15）、内层 2（ID 16），在这两层上铺覆铜、DRC、飞线检查都正常，导出的 Gerber 里多出 `Gerber_InnerLayer1.G1`、`Gerber_InnerLayer2.G2`（2026-12-19 案例二实测）。
- 默认叠层总厚 63 mil（1.6 mm），铜厚约 1.38 mil（1 oz）。
- 新建 PCB 的规则配置叫 `JLCPCB Capability(Multiple Layers Board)`。两层板要不要换配置还没查。

## 实测通过的接口

| 环节 | 接口 | 结果 |
|---|---|---|
| 找 PCB | `dmt_Project.getCurrentProjectInfo()` 的 `data[].pcb.uuid`，或 `dmt_Pcb.getAllPcbsInfo()` | `createProject` 自带的 Board1 下有 PCB1 |
| 打开 PCB | `dmt_EditorControl.openDocument(pcbUuid)` 后 `waitForDocumentReady(tab, 20000)` | 与原理图页同一套做法，标签页 ID 是 `<pcbUuid>@<projectUuid>` |
| 导入原理图 | `pcb_Document.importChanges(undefined, true)` | 3.7 秒，无弹窗。24 个器件、18 个网络、52 条飞线 |
| 读器件 | `pcb_PrimitiveComponent.getAll()` | 位号、层、坐标、旋转、封装名、C 编号、焊盘列表（编号和网络） |
| 读焊盘 | `pcb_PrimitiveComponent.getAllPinsByPrimitiveId(id)` | 编号、网络、层、坐标、旋转、形状、孔 |
| 包围盒 | `pcb_Primitive.getPrimitivesBBox([id])` | `{minX, minY, maxX, maxY}` |
| 布局 | `pcb_PrimitiveComponent.modify(id, {x, y, rotation, layer})` | 移动、旋转、换到底层都生效，焊盘坐标和层跟着变 |
| 板框 | `pcb_MathPolygon.createPolygon([...])` 后 `pcb_PrimitivePolyline.create('', 11, polygon, 10)` | 正常。板框必须用折线，不能用 `pcb_PrimitiveLine`。保存后工程文件里是第 11 层的一条 `POLY`，`path` 就是写进去的折线；封装的定位孔不在这一层，但导出 Gerber 时会画进板框层（`.GKO`） |
| 安装孔 | `pcb_PrimitivePad.create(12, 'WPH1', x, y, 0, ['ELLIPSE', d, d], '', ['ROUND', d], 0, 0, 0, false, 0)` | 正常（V4.1.140）。焊盘和孔一样大、不金属化、不挂网络，DRC 不报；导出后在 `Drill_NPTH_Through.DRL` 里，孔径和坐标与写入的一致，不进板框层。`pcb_PrimitivePad.getAll()` 读得回来，但它连器件自己的焊盘也一起返回，要自己去掉 |
| 镀铜的安装孔 | `pcb_PrimitivePad.create(12, 'WPH1', x, y, 0, ['ELLIPSE', D, D], 'GND', ['ROUND', d], 0, 0, 0, true, 0)` | 正常（V4.1.140）。原理图里没有这个焊盘，DRC 也不报网表不一致；同网络的覆铜重建时自己接上，飞线 0 条；再从原理图导入变更不会丢。导出后在 `Drill_PTH_Through.DRL` 里 |
| 走线 | `pcb_PrimitiveLine.create(net, layer, x1, y1, x2, y2, width)` | 正常 |
| 过孔 | `pcb_PrimitiveVia.create(net, x, y, holeDiameter, diameter)` | 正常，默认是通孔 |
| 网络长度 | `pcb_Net.getNetLength(net)` | 两段线共 423.6 mil，数值对 |
| 覆铜 | `pcb_PrimitivePour.create(net, layer, polygon, 'solid', false, name)` 后 `pcb_PrimitivePour.rebuildAllCopperRegions()` | 重建约 0.2 秒 |
| 位号丝印 | `pcb_PrimitiveAttribute.getAll()` 里 `Key` 为 `Designator` 的属性图元，`getState_ParentPrimitiveId()` 是器件 ID；`modify(id, {x, y, rotation, fontSize, lineWidth, alignMode})` | 都能改。`alignMode` 3 是左下角对齐（默认），5 是中心对齐；默认字高 45、笔画 6 mil；`pcb_Primitive.getPrimitivesBBox([id])` 给出含笔画的文字框（R1 字高 45 时 41 × 45，字高 32 时 31.4 × 32）。位号默认跟着器件转，器件转 180°、270° 时位号是倒的。器件的包围盒不含位号。`modify(id, {valueVisible: false})` 隐藏单个位号：导出的 Gerber 里它的丝印笔画没有了，别的不变；隐藏以后 `getPrimitivesBBox` 量不到它，改回 `true` 就恢复（V4.1.140 实测） |
| 丝印文字 | `pcb_PrimitiveString.create(3, x, y, text, 'default', 40, 6, 1, 0, false, 0, false, false)` | 字体传 `'default'` 可用。字号不是印出来的高度：V4.1.140 导出的 Gerber 里，字号 40、笔画 6 mil 的大写字母高 0.72 mm，约为字号的 0.56 倍加一个笔画宽；要 1 mm 高写 60。位号也是这样 |
| 飞线 | `pcb_Document.getRatlines({limit: 500})` | 每条带网络、两端焊盘 ID 和坐标、长度；`total` 是未连通数 |
| DRC | `pcb_Drc.checkDetailed({includeGroups: true})` | 约 2 秒。返回 `state`、`totalCount`、`failedItems`、分组计数、逐条违规 |
| DRC（布尔） | `pcb_Drc.check(true, false, false)` | 约 2 秒，只返回是否通过 |
| 自动布线 | `pcb_Document.startAutoRouting({layers: [1, 2]})` 后轮询 `getAutoJobStatus(jobId)` | 57 秒到 `completed`，227 段线、20 个过孔，飞线 52 剩 1 |
| 命令组 | `beginCommandGroup(name)`、`commitCommandGroup(id)`、`rollbackCommandGroup(id)`、`undoLastCommandGroup()` | 都生效。原理图侧没有回退，这里有 |
| 批量删除 | 各图元类的 `delete([id, ...])` | 251 个图元一次删完，不到 1 秒 |
| 截图 | `dmt_EditorControl.getCurrentRenderedAreaImage()` | 返回 PNG（`File`），截的是当前可见区域 |
| 缩放 | `pcb_Document.zoomToBoardOutline()`、`dmt_EditorControl.zoomToAllPrimitives()` | 正常 |
| Gerber | `pcb_ManufactureData.getGerberFile(name)` | zip，约 0.4 秒。含各层、三个钻孔文件、飞针测试文件 |
| BOM | `pcb_ManufactureData.getBomFile(name, 'csv')` | 按型号合并，带 C 编号 |
| 坐标文件 | `pcb_ManufactureData.getPickAndPlaceFile(name, 'csv', 'mm')` | 每个器件一行，带层和旋转 |
| 网表 | `pcb_ManufactureData.getNetlistFile(name)`、`pcb_Net.getNetlist()` | JSON，结构与原理图网表相同（`components[].props`） |
| PCB 信息 | `pcb_ManufactureData.getPcbInfoFile(name)` | 文本：板子尺寸、器件数、焊盘数、未布线网络数、过孔数、导线长度 |

文件类接口返回 `File`，取回本地的做法与原理图截图相同：`new Uint8Array(await f.arrayBuffer())` 转 base64 随返回值带出来。

## 要注意的地方

- **自动布线不进命令组。** 在命令组里粗排、画板框、启动自动布线再提交，`undoLastCommandGroup()` 只撤掉了器件位置和板框，布出的线和过孔还在。要撤布线得按 ID 删，或用 `clearRouting()`（实测可用，见下）。
- **自动布线只管连通。** 试跑时器件只是按包围盒一行行排开，布出的线从拨动开关和 Type-C 座的本体下面穿过，电源线和信号线同宽。布局和关键走线要自己定规则、自己检查，不能把自动布线的结果直接当成品。
- **泪滴没有图元接口，会残留。** 这份文档里新画的走线会自动带泪滴（源码里多出 `TEARDROP` 记录）。按 ID 删走线、过孔时，编辑器会把它们的泪滴一起删掉。但自动布线之后把器件整批删掉，泪滴会留下来（试验中留了 85 个）：`pcb_Primitive*` 的接口查不到、删不掉，`clearRouting()` 也不清，关窗口重开还在；它们占着铜，DRC 报 `Safe Spacing`（对象类型 `TearDrop`）和 `No Connection`。清法：`eda.sys_FileManager.getDocumentSource()` 取出源码（每行一条记录），去掉以 `{"type":"TEARDROP"` 开头的行，再 `setDocumentSource()` 写回，实测返回 true，器件和其余图元不变。V4.1.140 上照这样写回会返回 false，要多处理两处，见“重画前清旧泪滴”。
- **删线之前先清泪滴。** 按 ID 删走线后，它们的泪滴从当前会话的 `getDocumentSource()` 里消失，DRC 引擎里却还在，`save()` 也把它们存了下去：重开窗口再取源码，`TEARDROP` 记录从 96 条变成 190 条。器件位置不变时旧泪滴和新泪滴重合，DRC 不报；案例一第 10 版重排布局后，DRC 报 38 项 `Safe Spacing`（对象类型 `TearDrop`，ID 在当前会话的源码里查不到）。这种状态下对当前会话 `setDocumentSource()` 清不掉，要关窗口重开才看得到。做法：重画之前先取源码、去掉 `TEARDROP` 行写回，再删走线；这样改后案例一 DRC 0 项，重开窗口泪滴仍是 96 条、DRC 0 项。
- **`pcb_Document.save()` 确实落到云端。** 案例一整板（24 个器件、112 段走线、14 个过孔、2 块覆铜）保存返回 true、耗时 18 ms；之后关掉窗口重开工程，读回器件位置、走线、过孔、覆铜、板框都在，飞线 0 条。写进去 112 段走线，读回是 120 段：编辑器把在 T 形接头处被别的线接上的走线拆成了两段。
- **从板上反算的封装会差 0.1 mil。** 同一个封装摆在不同位置、朝向时，“焊盘坐标 − 器件坐标”反算出的相对位置会在 0.1 mil 上跳（比如 41.4 变 41.3）。`drc` 闸门把第一次读到的封装记在 `wish/pcb-parts.json`，之后差在 0.15 mil 以内就沿用。
- **覆铜进不去的同网络焊盘要自己连。** Type-C 座两端的 GND 信号脚夹在外壳焊盘和 VBUS 走线之间，整板 GND 覆铜没有连上它们，DRC 报 `No Connection`；从信号脚拉线到外壳的通孔焊盘后通过。
- **`clearRouting()` 可用。** 无参数调用返回 true，删掉全部走线和过孔，覆铜和板框保留。
- **`dmt_EditorControl.closeDocument(tabId)` 不丢弃未保存的修改。** 返回 true，重新打开后内存里的改动还在。
- **覆铜填充能读出来，坐标单位是 10 mil。** `pcb_PrimitivePoured.getAll()` 每块覆铜返回一个填充图元，`getState_PourPrimitiveId()` 等于覆铜边框的图元 ID，`getState_PourFills()` 是一组 `{path, lineWidth, fill, id}`，`path.getSource()` 给出轮廓。`fill` 为 true 的是铜皮：带洞时是“外轮廓 + 各个洞”的数组，不带洞时直接是一条轮廓；轮廓用 `L` 和 `ARC`，圆弧角为正是逆时针（和图元坐标同向，Y 向上）。`fill` 为 false、`lineWidth` 为 1 的是热焊盘辐条，一条线一个，从焊盘中心画到填充的边上。坐标和线宽乘 10 才是 mil（1968 mil 宽的板读出 195.25；辐条的起点乘 10 后和焊盘中心重合），原点和图元相同。案例一顶层读出 7 块铜皮、55 条辐条，底层 1 块、19 条，读一次约 0.3 秒。
- **覆铜默认不保留孤岛。** `create` 的 `preserveSilos` 传 false 时，接不到本网络的碎铜编辑器自己删掉；留下来的每一块都至少接着一个本网络的焊盘或过孔，但可能只靠一个贴片焊盘挂着，也可能和别的铜只靠几 mil 宽的铜条连着，DRC 不报这两种。
- **覆铜离板框比覆铜边框更靠里。** 覆铜边框内缩 12 mil 画，填充的边在 16 mil 处。
- **铺出来的铜离别的铜约 14 mil（V4.1.148，5 块板）。** 走线、过孔、焊盘都是 13.8～14.1；自己网络的焊盘四周也空这么多，用 10 mil 宽的辐条往上下左右接，过孔直接连。照这几个数在本地铺一遍，和实际差不到 1%，细颈的位置差不到 1 mil（`src/pcb-pour.js` 的 `predictMask`）。
- **被更宽的走线整段盖住的短线会被删掉（V4.1.148）。** 条件是同网络、同一层、在同一条直线上，而且整段铜（连圆头）都落在宽线里面：45 mil 宽的线端点外，31.8 mil 宽、伸出 6.5 mil 的删，6.8 mil 的留；垂直或斜着接上去的不删。`create` 照样返回成功，读回来才发现少了，接在外面那头的线就断了。
- **焊盘坐标只有 0.1 mil 的精度。** `getState_X()` 读出的焊盘坐标取到 0.1 mil，器件坐标是全精度的，两者相减会有零点几 mil 的尾数。
- **网络名不校验。** 用不存在的网络名调 `pcb_PrimitiveLine.create` 也成功，读回来就是那个名字。画之前要对照 `pcb_Net.getAllNetsName()`。
- **DRC 没有报器件在板框外。** 板框画好、22 个器件还在板框外时，`checkDetailed` 只报了连接错误。器件是否在板内要自己算。
- **DRC 的两个数不是一回事。** `totalCount` 是违规条数，`groups[].count` 在连接错误这一组里是网络数（实测 69 条对 18 个网络）。判定通过看 `state === 'passed'` 且 `failedItems === 0`。
- **截图要等重绘。** 缩放之后立刻截图是空画布，等 1.5 秒后正常。
- **导出的 csv 是 UTF-16LE、TAB 分隔。** BOM 和坐标文件都是，开头有 `FF FE`。坐标文件的文件名没有扩展名。落盘时要转码。
- **Gerber 压缩包里有一个中文文件名**（下单说明的 txt），用不认 UTF-8 文件名的工具解压会乱码。
- **`pcb_Primitive.findPrimitives` 的类型过滤字段是 `types`**，至少要给一个过滤条件，否则抛 `INVALID_PARAM`。
- **`pcb_Net.getAllPrimitivesByNet` 返回的对象没有 `getState_PrimitiveType`**，具体有哪些字段还没查。
- **导入变更后器件的初始位置**沿用原理图上的相对排布，落在 Y 为负的区域（原点下方）。
- **删光器件后网络表也清空**（`getAllNetsName()` 返回 0 个），重新 `importChanges` 才会回来。

## 不可用

- `pcb_Dfm.getDfmAvailability()` 返回 `{available: false, reason: 'NOT_PRIVATE', buildType: 'online'}`，DFM 检查只在私有化部署版可用。
- `pcb_ManufactureData.getManufactureData()` 抛错：`本接口仅私有化部署版本有效！`。生产文件要分别调 Gerber、BOM、坐标三个接口。

## 禁止区域（2026-12-19 实测，V4.1.126，四层板）

- `pcb_PrimitiveRegion.create(layer, polygon, ruleType, name, lineWidth, lock)`：layer 写 12（多层）时一块区域管所有铜层。规则类型 2 禁止元件、5 禁止布线、6 禁止填充、7 禁止覆铜、8 禁止内电层。
- 多层区域只带规则 7，`rebuildAllCopperRegions()` 之后顶层、底层和两个内层的覆铜都在这里挖开；带 [7, 8]、[5, 6, 7, 8]，或者四个铜层各画一块，结果一样。挖掉的面积比矩形大一圈（240 × 170 mil 的矩形挖掉约 44200 平方 mil）。
- 区域要赶在重建覆铜之前画。区域本身不引起 DRC 违规。`getAll()`、`delete(ids)` 正常；`getState_RuleType()`、`getState_ComplexPolygon().getSource()` 读回的就是写进去的。
- 程序用的是多层、规则 [5, 6, 7, 8]；只挖覆铜的（`pour_only`）用 [6, 7, 8]。

## 走线的合并和拆分（2026-12-23，V4.1.128 的工程文件）

- 首尾相接的两段走线，同向、同宽、同层时会合成一根，接头处有过孔也照合：过孔落在线中间，铜是通的，DRC 和飞线都不报。
- 反过来，T 形接点处会把一根线拆成两段。所以读回的段数和写进去的不一样（那块板写 151 段，读回 155 段），不能拿段数对账。

## 封装里的槽孔（2026-12-23 实测，V4.1.128）

- 定位孔这类不带铜的挖空不是焊盘，器件接口读不到；在封装源码里是多层（12）上的 `FILL`，`path` 有一条轮廓和几条轮廓的数组两种写法。用 `lib_Footprint.getDocumentSource` 读，坐标和板上旋转 0 时的焊盘坐标同一个原点。
- 板上的器件 `getState_Footprint()` 带着 `uuid` 和 `libraryUuid`（就是工程的 UUID），照它读到的是工程库里、板上正在用的那一份，没有 C 编号的器件也有，每个几毫秒（V4.1.148）。以前按 C 编号到系统库里找，没有编号的读不到。
- DRC 里叫 Slot Region。走线到它要 11.811 mil（和铜到板边同一档），同一个封装里的焊盘到它要 6 mil。
- `checkDetailed` 返回的 `minDistance`、`clearance` 以 10 mil 为单位（0.6 就是 6 mil），`position` 是 mil。

## 重画前清旧泪滴（2026-12-24 实测，V4.1.140）

- `setDocumentSource()` 只要有一处不认就整份拒收，返回 false，不抛错，板子不变。把 `getDocumentSource()` 的原文一字不改写回去也返回 false。逐类、逐条去掉记录再写回，查到两个原因：
  - **空网络名的规则选择器。** 编辑器自己会写出一条 `RULE_SELECTOR`，`id` 是 `["RULE_SELECTOR",["NET",""]]`，写回时它又不认。改这条的内容没用，把网络名换成 `GND` 就收。去掉整条再写回，编辑器会原样补上，规则不丢。
  - **末行多出的竖线。** 每行以 `|` 结尾，只有最后一行没有。去掉的记录里包含原来的最后一行（通常是 `POURED`）时，新的末行带着 `|`，也会被拒收，要去掉它。
- 只去掉 `TEARDROP`、留着走线，写回后编辑器会按走线重新生成一批（95 条变 100 条，ID 全是新的）。所以把 `LINE`、`ARC`、`VIA`、`POLY`、`POUR`、`POURED`、`REGION` 一起去掉，写回后源码里泪滴是 0 条，可以当场核对。
- 不清泪滴直接按 ID 删线重画，残留仍然存在：当前会话里看是 95 条，关窗口重开是 190 条。泪滴记录的 `refs` 写着它连的两个图元，多出来的 95 条都指向已经删掉的走线或过孔，可以用这个认残留。
- 按上面的办法，用案例一的电路（器件间距按下一节拉开）连画两次都成功，DRC 0 项；关窗口重开后泪滴 93 条、没有残留、DRC 0 项。带两个安装孔的板同样连画两次，孔还是两个，器件的 81 个焊盘都在。已经有残留的板（190 条）也能清干净。四层板（案例二）连着画过两版，关窗口重开后 178 条，都指向还在的走线、过孔或焊盘，没有残留。查的时候要把器件焊盘的 ID（`getAllPinsByPrimitiveId`）也算进去，它们不在文档源码的顶层记录里。

## 器件间距（2026-12-24 实测，V4.1.140）

- 新建工程的默认规则变了：`RULE` 记录 `otherClearance` 里的 `deviceClearance`，V4.1.128 画的案例一是 0，V4.1.140 新建的是 3.937（mil，即 0.1 mm）。违规报 `Other Spacing`，规则名 `otherClearance`，两个对象都是 `Device`。返回的 `clearance` 是 0.3937，单位是 10 mil，不是 0.3937 mil。
- 量的是器件外框，含丝印、不含位号，和 `pcb_Primitive.getPrimitivesBBox([器件 ID])` 读回的一致：案例一原来的摆放报 11 项，每一项的 `minDistance` 乘 10 都等于两个 bbox 的间隔，重叠和贴着的报 0。
- 斜对着的两个器件按直线距离算：横竖各隔 2.7 mil 报 3.818，各隔 3 mil（直线 4.243）不报。
- 隔 3.9 mil 没有报，编辑器留了一点容差。本地预检按 4 mil 查，比编辑器略严。

## 异形板框（2026-12-24 实测，V4.1.140）

- 板框折线可以带圆弧：`[..., 'ARC', 90, x, y, ...]`，角度为正是逆时针。存下后读回，起点和方向会变（统一成顺时针，角度变成 -90），形状不变，比较时不能逐项比数组。圆形板框用两段 180° 的圆弧拼。
- 板内开槽用多层（12）的 `pcb_PrimitiveFill.create(12, polygon, '', 0, 0, false)`，和封装自带的定位槽是同一种。`pcb_PrimitiveFill.getAll()` 只返回板上单独画的，不含封装里的。画成板框层的第二条折线也能导出，没有采用。
- 覆铜边框画成外接矩形就行：重建时自己沿圆角、缺口、开槽让开，离边约 14 mil，和按轮廓往里收着画的结果几乎一样。
- 导出后，板框和开槽都在 `Gerber_BoardOutlineLayer.GKO`：圆弧写成 `G02`，带 I、J，文件头有 `G75`；圆的开槽不在里面，在 `Drill_NPTH_Through.DRL`，是一个钻孔（直径 1.5 mm 和 3 mm 的是这样）。
- 安装孔的禁铺区要画成圆的（`['CIRCLE', x, y, r]`）：正方形的角会顶到板子的圆角，中间剩一条很细的铜。

## 还没测

- 无头窗口下 `save()` 的表现（可见窗口已实测，见“要注意的地方”）。
- `autoLayout`、`startAutoLayout`（自动布局）。
- `fanout`。
- 规则配置的读写（`getCurrentRuleConfiguration`、`overwriteCurrentRuleConfiguration`、`getNetRules`），以及按网络设线宽。
- 约束区（`pcb_PrimitiveRegion` 的规则类型 9）。
- 圆弧走线（`pcb_PrimitiveArc`）。
- 隐藏窗口（`WISHPROOF_HEADLESS=1`）下截图和自动布线是否正常。

## 把 PCB 清成空板（2026-12-28 实测，V4.1.140）

用户给现成的工程、只做布局布线时，副本里原来的板要先清空（`src/eda-layout.js` 的 `CLEAR_CODE`）。

- 走线、圆弧、过孔、折线、覆铜、禁止区域、填充、文字、图片都能用各自接口的 `getAllPrimitiveId()` 加 `delete()` 删掉，锁定的走线、文字和禁止区域也能删。
- `pcb_PrimitivePad.getAll()` 会把器件自己的焊盘一起返回，要按编号和位置去掉，只删剩下的。
- 泪滴要先清，做法见上面“重画前清旧泪滴”。
- 一块 31 个器件、165 段走线、48 个过孔的四层板，连核对带保存约 8 秒，清完再数各类都是 0。
- 没测成：尺寸标注和内嵌对象用接口建不出来，只写了删除，没有实际删过。
