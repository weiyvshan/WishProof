# 改约束、登记闸门、改版

有 `wish_contract` 工具时直接调用；没有时用命令行，参数相同：

```bash
wishproof contract <操作> --dir <工程目录> --args <参数 JSON 文件>
```

| 操作 | 用途 | 参数 |
|---|---|---|
| `upsert` | 同一版内补充、细化约束 | `items`；动到锁定的再加 `unlock_approved_by` |
| `revise` | 用户变更需求，版本加一 | `reason`、`items`、`remove`、`affects`、`unlock_approved_by`、`keep_approved_by` |
| `gate` | 登记没过或豁免 | `gate`、`status`、`evidence`（必填）、`note`（豁免时必填） |
| `status` | 查看现状和下一个闸门 | 无 |

`init`、`lock` 由 `run` 和 `answer` 自动做，平时不用。

约束的格式：`{"id":"E1","kind":"electrical","source":"user","text":"单节锂电池供电","value":"3.0~4.2V"}`。

- 编号：`function` 用 F，`electrical` 用 E，`interface` 用 I，`mechanical` 用 M，`cost` 用 C，`manufacturing` 用 MF，后面加序号。
- `source`：`user` 是用户说的；`derived` 是由别的约束、数据手册或常识推出的，`text` 里写明依据；`assumed` 是你的假设，等用户确认。
- `mechanical` 约束必写 `role`：`board`、`board_limit`、`board_detail`、`hole`、`place`、`sides`、`keepout` 或 `other`，各是什么见 [intake.md](intake.md)，别的类别不写。改内容或取值时要一起带上。
- 结构要求的写法见 [intake.md](intake.md)。

## 规矩

- **锁定的约束**要用户明确同意才能改或删，带上 `unlock_approved_by`，写用户的原话。
- **假设只能用 `answer` 确认**，带 `approved_by`。取值和假设的不一样、又有闸门照假设通过了的，那些闸门作废。
- **闸门通过以后改约束走 `revise`。** 不影响已通过闸门的新约束，`upsert` 照收，比如画板之前补安装孔、位号不印。
- 用户要改一条锁定的约束、但没给取值：用 `revise` 把它改成 `assumed`，写上建议值，再请用户确认。
- 用户说不要某一条：用 `revise` 的 `remove` 删。

## 改版

1. 先跟用户说清楚这次动了哪些约束、其中哪些是锁定的、至少要重做哪些闸门（见下表）。
2. `revise`，`reason` 写用户的原话。`affects` 省略时全部重做；只有能确定某个闸门不受影响时才写，并在汇报里说明理由。

   | 动了哪类约束 | 至少重做 |
   |---|---|
   | `electrical` | 全部 |
   | `function`、`interface` | 除 `core` 以外的全部；要换芯片时自己加上 `core` |
   | `mechanical`、`manufacturing`，和 `scope` 为 `drc` 的电流 | `drc` 和它后面的 |
   | `cost` | `selection`、`geometry`、`bom`、`export`；写的是贴片用哪一种、要不要拼板时，再加 `drc` 和它后面的 |

   写窄了会被拒绝，照它给的补全再交。用户明确说哪些不用重做时，才带 `keep_approved_by`（用户原话）。写了 `erc` 只自动带上 `netlist`：连接关系变了的，要自己把 `module` 到 `export` 都写上。
3. 再 `run`，失效的闸门依次重跑。都在原来的嘉立创工程上改，不重建。返回里的 `previous` 是上一版的结果，只改受影响的部分，但要重交全部。
4. 每个锁定的约束逐条复核一遍，写进汇报。

## 重做会让后面的闸门作废

一个闸门在这一版里已经有结果、又登记了一次（登记成 `fail`、被后面的闸门退回、重新通过），它后面已经通过的闸门全部作废，状态变成 `stale`，`run` 会一个个重跑。用户豁免的也会作废：`run` 走到时停下来，情况没变就照用户的原话重新登记，拿不准的先问用户。评审也在其中，要重新请用户看。改版时没有重做、带到新版本的闸门也一样。`answer` 改了取值、换了模块库的模块，也会让相关的闸门作废。
