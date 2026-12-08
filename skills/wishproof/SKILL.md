---
name: wishproof
description: 许愿式硬件开发。用户用一句话描述想要的电路板或硬件产品（“做一块……的板子”“帮我设计一个……”），并希望在嘉立创EDA专业版里得到原理图、PCB、BOM 和制造文件时使用；用户对已有的许愿工程追加或变更需求时也使用。
---

# 许愿式硬件开发

从一句产品构想做到可以下单的制造文件，并且在需求变更时只改受影响的部分。

三条贯穿全程的规矩：

1. **需求只认契约，不认对话。** 每一条功能、电气、接口、结构、成本、工艺约束都写进需求契约，有编号、有来源。后面每一步的依据都引用编号。
2. **完成要有证据。** 每个闸门通过时登记检查结果文件的路径。没登记就是没做。闸门没全过，不导出制造文件，也不说“完成”。
3. **不替用户做决定。** 用户没说的参数先记成 `assumed`，集中问一次；用户确认后改成 `user`。电流、阻抗、安规距离、板厂工艺不知道就问，不猜。

## 用 run 推进流程

流程由程序驱动：走到哪一步、能不能往下走，由 `run` 根据契约决定，你不要自己排顺序、跳步。`run` 不调用模型，需要模型产出的数据由你生成后交回，它负责校验。有 `wish_run` 工具时直接调用；没有时用命令行：

```bash
wishproof run    --dir <工程目录> --wish "<用户原话>"   # 新工程
wishproof run    --dir <工程目录> --args items.json     # 交回约束：{"wish":"<用户原话>","items":[...]}
wishproof run    --dir <工程目录>                       # 续跑
wishproof answer --dir <工程目录> --args answers.json   # {"answers":[{"id":"M1","value":"50x30mm"},{"id":"MF1"}]}
```

`run` 返回的 `state` 决定你下一步做什么：

| state | 含义 | 你要做的 |
|---|---|---|
| `needs_items` | 新工程还没有契约 | 按返回的 `instructions` 和 `schema` 把 `wish` 拆成约束，带上同样的 `wish` 交回 `items`。有 `rejected` 时是上次被退回的原因，改正后重交全部约束 |
| `needs_input` | 有假设等用户确认，`questions` 里逐条列出，`proposed` 是建议值 | 把 `questions` 整理成一张表一次问完。用户同意建议值的只回 `id`，给了新值的带 `value`，用 `answer` 提交；全部确认后再 `run`。不替用户回答 |
| `blocked` | `gate` 这个闸门还没有自动化 | 按下面“未自动化的闸门”里对应的一节手工完成，用 `wish_contract` 的 `gate` 登记结果和证据，再 `run` |
| `failed` | 闸门没过，`evidence`、`note` 里是原因 | 向用户说明原因，修正后再 `run` |
| `done` | 所有闸门在当前版本上都过了 | 按“汇报”一节交付 |

`run` 的每一步（约束提交和退回、确认、锁定、闸门结果）都追加到 `wish/run-log.jsonl`，汇报时引用它。

## 需求契约

契约保存在工程目录的 `wish/contract.json`，同目录的 `contract.md` 是给人看的版本。新工程由 `run` 建契约、由 `answer` 确认和锁定，平时不用直接改。登记手工闸门、需求改版时用 `wish_contract` 工具；没有工具时用命令行，参数相同：

```bash
wishproof contract <操作> --dir <工程目录> --args <参数 JSON 文件>
```

| 操作 | 用途 | 参数 |
|---|---|---|
| `init` | 新工程第一步 | `wish`（用户原话）、`items` |
| `upsert` | 同一版内补充、细化约束 | `items` |
| `lock` | 用户确认后锁定 | `ids` |
| `revise` | 用户变更需求，版本加一 | `reason`、`items`、`remove`、`affects` |
| `gate` | 登记闸门结果 | `gate`、`status`、`evidence`、`note` |
| `status` | 查看现状和下一个闸门 | 无 |

约束的格式：`{"id":"E1","kind":"electrical","source":"user","text":"单节锂电池供电","value":"3.0~4.2V"}`。
`kind` 取 `function`、`electrical`、`interface`、`mechanical`、`cost`、`manufacturing`；编号用类别首字母加序号。
`source` 取 `user`（用户说的）、`derived`（由别的约束或数据手册推出，`text` 里写明依据）、`assumed`（你的假设，等用户确认）。

锁定的约束改不动。用户明确同意修改时，带上 `unlock_approved_by`，值是用户同意的原话。

## 未自动化的闸门

`run` 报 `blocked` 时，按对应的一节手工完成。每做完一个闸门就登记，然后回到 `run`，由它决定下一步。

### 1. 许愿 → 契约（由 run 驱动）

拆约束的规则在 `run` 返回的 `instructions` 里，照着做。用户全部确认后，`run` 把用户给出的约束全部锁定。

### 2. 选型（闸门 `selection`）

1. 运行 `wishproof doctor` 确认编辑器已连接。
2. 为每个功能块选主器件，从嘉立创系统器件库查到 C 编号再定：`lceda-pro invoke` 调用 `lib_Device.search` 或 `lib_Device.getByLcscIds`。
3. 关键器件（电源芯片、接口芯片、模组、MCU）读数据手册的典型应用，外围器件和取值按手册来，写进 `wish/selection.md`：功能块、型号、C 编号、依据的约束编号、手册页码。
4. API 读不到库存和价格。选型表里注明“库存和价格未核对”，成本约束由用户核对后才算满足。
5. 登记 `selection`，证据是 `wish/selection.md`。

### 3. 原理图（闸门 `erc`、`netlist`）

1. 用 `lceda-pro open` 新开窗口建工程，不在用户已打开的窗口里新建或打开工程。
2. 放器件、连线、放电源和地标识。接口用法先查：`lceda-pro doc api --class-name <类> --method-name <方法>`。直接写 `.eprj3` 源文件时，保存前用 `lceda-pro format validate --file <文件>` 校验。
3. 导出网表（`sch_Netlist.getNetlist()`，改完等约 2 秒再取），存成 `wish/netlist-r<版本>.json`。
4. 逐条对照：选型表里每个器件、手册典型应用里的每个外围器件，在网表里都能找到，引脚接的网络正确。对照结果写成表，对不上的单独列出。
5. 登记 `erc`（悬空引脚、未连接网络为零）和 `netlist`（对照表无差异）。

### 4. PCB（闸门 `drc`、`geometry`）

1. 从原理图导入 PCB，按契约里的结构约束画板框、放连接器和定位孔。
2. 布局、布线分小批写入，每批写完重新读回并检查，出错就回退那一批。不调用自动布线和自动布局，除非用户要求。
3. `drc`：编辑器 DRC 违规为零，结果存 `wish/drc-r<版本>.json`。剩余违规逐条说明，由用户决定是否豁免。
4. `geometry`：编辑器 DRC 不报断头线和锐角，这两项要单独检查。未布通的飞线为零。

### 5. 可制造性与交付（闸门 `dfm`、`bom`、`export`）

1. `dfm`：线宽、间距、过孔、丝印按契约里的板厂工艺核对；丝印不压焊盘、不互相重叠。
2. `bom`：`pcb_ManufactureData.getBomFile` 导出，与选型表逐行核对型号和 C 编号。
3. `export`：前面的闸门都过了才做。`getGerberFile`、`getPickAndPlaceFile` 导出到 `wish/out-r<版本>/`。
4. 再调用一次 `status`。`deliverable` 为真才向用户交付。

## 改版

用户追加或变更需求时：

1. 先说清楚这次变更动了哪些约束、其中哪些是锁定的。锁定的要用户明确同意。
2. `revise`，`reason` 写用户的原话。只有能确定某个闸门不受影响时才用 `affects` 缩小范围，并在汇报里说明理由；拿不准就让全部闸门失效。
3. 在原工程上修改，不重建工程。原理图改前改后各导出一份网表，逐引脚对比，差异里只应出现预期的引脚。
4. 导入 PCB 后核对差异：只应有预期的新增、删除元件和焊盘网络变化；受影响的已布铜清理后重布。
5. 重跑失效的闸门并登记。每个锁定的约束逐条复核一遍，写进汇报。

## 汇报

- 契约版本、各闸门状态和证据路径。
- 没验证的写没验证：库存和价格、未确认的电流、没有手册的器件。
- 剩余问题逐条写原因和处理建议，不用“基本完成”带过。
