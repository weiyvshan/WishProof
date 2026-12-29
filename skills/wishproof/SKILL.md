---
name: wishproof
description: 许愿式硬件开发。用户用一句话描述想要的电路板或硬件产品（“做一块……的板子”“帮我设计一个……”），并希望在嘉立创EDA专业版里得到原理图、PCB 和制造文件时使用；用户已经有嘉立创EDA 原理图、只要布局布线时，用户对已有的许愿工程追加或变更需求时也使用。
---

# 许愿式硬件开发

从一句产品构想做到查过的、可以导出下单的板子，并且在需求变更时只改受影响的部分。

三条贯穿全程的规矩：

1. **需求只认契约，不认对话。** 每一条功能、电气、接口、结构、成本、工艺约束都写进需求契约，有编号、有来源。后面每一步的依据都引用编号。
2. **完成要有证据。** 每个闸门通过时登记检查结果文件的路径。没登记就是没做。闸门没全过，不说“完成”，也不让用户拿去导出。
3. **不替用户做决定。** 用户没说的参数先记成 `assumed`，集中问一次；用户确认后改成 `user`。电流、阻抗、安规距离、板厂工艺不知道就问，不猜。

## 用 run 推进流程

走到哪一步、能不能往下走，由 `run` 根据契约决定，不要自己排顺序、跳步。`run` 不调用模型：要你产出的数据，你生成后交回，它负责校验。有 `wish_run` 工具时直接调用；没有时用命令行：

```bash
wishproof run    --dir <工程目录> --wish "<用户原话>"   # 新工程
wishproof run    --dir <工程目录> --args items.json     # 交回约束：{"wish":"<用户原话>","items":[...]}
wishproof run    --dir <工程目录>                       # 续跑
wishproof answer --dir <工程目录> --args answers.json   # {"answers":[{"id":"M1","value":"50x30mm"},{"id":"MF1"}],"approved_by":"用户回答的原话"}
wishproof run    --dir <工程目录> --args data.json      # 交回闸门数据：{"data":{"selection":{"parts":[...]}}}
wishproof check  --dir <工程目录> --data wish/scratch/draft.json   # 只预检：文件内容 {"<闸门>":{...}}
wishproof run    --dir <工程目录> --data wish/scratch/draft.json   # 预检没问题后，把同一个文件正式交回
```

`run` 返回的 `state` 决定下一步：

| state | 你要做的 |
|---|---|
| `needs_items` | 新工程还没有契约。按 `instructions` 把 `wish` 拆成约束，带上同样的 `wish` 交回 `items` |
| `needs_input` | 把 `questions` 整理成一张表一次问完，`proposed` 是建议值。用户同意建议值的只回 `id`，给了新值的带 `value`，用 `answer` 提交，`approved_by` 写用户的原话。不替用户回答。带 `warning` 时一起告诉用户 |
| `needs_data` | 按 `instructions` 和 `schema` 产出，用 `data.<gate>` 交回。有 `files` 时大块数据（可能包括 `schema`、`previous`）在 `files.path` 里，先读它。有 `rejected` 时先找出同一类问题的共同原因，改完重交全部数据 |
| `checked` | 只在预检时返回。`ok` 为假就按 `rejected` 改了再查 |
| `blocked` | 外部条件不满足，原因在 `reason`。先解决再 `run`；解决不了就向用户说明卡在哪，不要绕过去 |
| `failed` | 闸门没过，原因在 `note`，完整的在 `evidence`。返回里的 `reopened`、`next` 是要退回重做的闸门。向用户说明，改好再 `run` |
| `done` | 闸门都过了（包括豁免的），按“汇报”一节交付。制造文件默认由用户在编辑器里导出，`handover` 是要告诉他的 |

其他字段：

- **`guide`：** 这一步的说明文件，**动手前先读**。里面是 `instructions` 没说的写法、注意事项和常见的错。
- **`passed`：** 这次调用里通过的闸门。`note` 写着要你接着做的事，截图能看就打开看；**看不了图时把路径告诉用户、请用户看，汇报里写明是谁看的，不要说自己看过**。以后要查，在 `wish/contract.json` 的 `gates.<闸门>.note`。
- **`board`：** 程序把板子认成了多大。`says` 念给用户核对，`check` 逐条问清楚再往下做。
- **`module_warnings`：** 用到的模块停用、有新版、还没确认或找不到了。任何时候都可能出现，原样告诉用户，由用户决定。
- 返回的内容和这里、和 `guide` 对不上时，先怀疑跑的是旧代码，见 [guide/trouble.md](guide/trouble.md)。不要到流程外面去补检查。

## 每一步读哪份说明

| 什么时候 | 读 |
|---|---|
| 拆约束；写板框、安装孔、连接器位置、元件放哪面；用户给了 DXF 结构图；返回带 `warning` 或 `unsupported` | [guide/intake.md](guide/intake.md) |
| 闸门 `budget` | [guide/budget.md](guide/budget.md) |
| 闸门 `core`，以及任何时候要查器件、下载手册 | [guide/core.md](guide/core.md) |
| 闸门 `selection` | [guide/selection.md](guide/selection.md) |
| 闸门 `erc`、`netlist` | [guide/schematic.md](guide/schematic.md) |
| 闸门 `module`、`integration`、`review` | [guide/checks.md](guide/checks.md) |
| 闸门 `drc`、`geometry` | [guide/pcb.md](guide/pcb.md) |
| `run` 返回 `done` 之后；用户手工改过板子；用户要程序导出制造文件 | [guide/manufacture.md](guide/manufacture.md) |
| 用户追加或变更需求；要用 `contract` 改约束、登记闸门 | [guide/contract.md](guide/contract.md) |
| 用户已经有嘉立创EDA 的原理图，只要布局布线（先用 `wish_layout`，不是 `run`）；这样的工程原理图改过 | [guide/layout.md](guide/layout.md) |
| 用户给一个 KiCad 工程，想看、分析或参考 | [guide/kicad.md](guide/kicad.md) |
| 用户问哪一步最费劲、老是被什么退回；怀疑是旧代码；编辑器窗口的问题；要做演示视频 | [guide/trouble.md](guide/trouble.md) |

## 坐标多的数据：脚本生成，先预检

原理图的画法和 PCB 的摆放、走线有成百上千个坐标，靠心算容易错，一错就整份退回。能写脚本就写：

1. 脚本读 `wish/needs-<闸门>.json`（引脚、焊盘、外形的坐标都在里面），算出坐标，把 `{"<闸门>":{...}}` 写成工程目录里的 JSON 文件。脚本、草稿和其他临时文件一律放 `wish/scratch/`：`wish/` 下面只留程序写的证据文件，别人要照着复查。脚本不要引用 wishproof 的源码文件。
2. 预检：`wish_run` 的 `action` 写 `check`、`data_file` 写这个文件的相对路径，或用命令行的 `check --data`。可以反复查，不往编辑器里写，不登记，不固定任何东西。
3. 没问题后用 `run` 正式交同一个文件。

支持预检的闸门：`budget`、`erc`、`module`、`integration`、`drc`（定板型那一步除外）。`erc` 预检要从编辑器读器件符号，编辑器得开着。

## 需求契约

契约在 `wish/contract.json`，给人看的版本是 `wish/contract.md`。新工程由 `run` 建，用户的回答由 `answer` 写进去并锁定，平时不用直接改。

- **改、删锁定的约束，豁免闸门**，都要有用户的原话。需求变了用 `revise` 开新版本，先读 [guide/contract.md](guide/contract.md)。
- **发现前面某一步要改**（漏了模块、要换芯片、看截图不满意）：用 `wish_contract` 工具把那一步登记为 `fail`，再 `run` 就退回那一步，它后面的闸门自动作废重跑，评审要重新请用户看。命令行是 `wishproof contract gate --dir <工程目录> --args fail.json`：

  ```json
  {"gate":"erc","status":"fail","evidence":"wish/schematic-r1.png","note":"充电芯片画反了"}
  ```

- **闸门不能手工登记通过。** 要豁免的由用户决定，登记 `waived`，`note` 写用户的原话。
- **一个工程同一时间只让一个会话做**，派子代理时也一样。

## 现在做不了的

谈需求、选器件时就要告诉用户：

- PCB 只做两层板和四层板，不核对阻抗。
- 原理图只画一页；不支持多子部件的符号（如一个封装分成几个符号的四运放），选单个符号上带全部引脚的型号。
- 库存和价格读不到，请用户到立创商城看。

## 汇报

- 契约版本、各闸门状态和证据路径。豁免的（`waived`）、用户提供的（`provided`）单独列出，不要说成通过。改约束的记录在 `contract.md`，每一步的记录在 `wish/run-log.jsonl`。
- `done` 时 `handover` 里的几项逐条转告，写明制造文件没有导出、没有核对。
- 各闸门 `note` 里写了程序没有查的项，照着列出来，不要写成都查过了。
- 没验证的写没验证：库存和价格、未确认的电流、没有手册的器件（清单在 `wish/selection.md` 的“未按手册核对”里）。
- 剩余问题逐条写原因和处理建议，不用“基本完成”带过。中途停下时也这样汇报。
