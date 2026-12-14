# 许愿有据 WishProof

#嘉立创EDA AI生态热身赛

对 AI 说一句想要的电路板，在嘉立创EDA专业版里做出原理图、PCB、BOM 和制造文件。需求变了，就在原工程上只改受影响的部分，再重新校验。

许愿可以随口说，交付必须有据。

## 它解决什么

- **需求只在对话里。** 改一次需求，前面确认过的约束就丢了。WishProof 把需求写成契约：每条约束都有编号和来源，确认后锁定。
- **“完成”没有证据。** 每个校验闸门通过时，都要登记一份结果文件。闸门没有全部通过，就不能交付。
- **改版只能重来。** 需求变更只让受影响的闸门失效。在原工程上增量修改，再重跑这些闸门。

## 一个例子

许愿：

> 做一块锂电池供电的 555 呼吸灯板，要能 Type-C 充电

宿主里的 Agent 把这句话拆成约束。用户没说的参数（尺寸、层数）先标成 `assumed`，集中问一次。用户确认后，生成 `wish/contract.md`：

| 编号 | 类别 | 内容 | 取值 | 来源 | 锁定 |
|---|---|---|---|---|---|
| F1 | function | 555 驱动 LED 呼吸 |  | user | 是 |
| E1 | electrical | 单节锂电池供电 | 3.0~4.2V | user | 是 |
| I1 | interface | Type-C 充电 |  | user | 是 |
| E2 | electrical | 充电输入 5V，由 Type-C 推出 | 5V | derived |  |
| M1 | mechanical | 板子尺寸 | 50x30mm | user | 是 |
| MF1 | manufacturing | 层数 | 2 | user | 是 |

之后要改需求：

- 直接改一条锁定的约束会被拒绝：

  ```
  {"ok":false,"code":"LOCKED","error":"E1 已锁定（单节锂电池供电）。只有用户明确同意才能改，同意后带上 unlock_approved_by（用户原话）"}
  ```

- 带上用户同意的原话改版后，版本号加一，只有依赖这条约束的闸门变成 `stale`，要重跑。没受影响的闸门结果保留：

  ```
  | selection | stale（第 2 版的结果） |                 |
  | erc       | pass                  | wish/erc.json   |
  ```

## 工作方式

```
许愿 ──→ 拆成约束 ──→ 确认假设并锁定 ──→ 闸门依次通过 ──→ 交付
          ↑ 不合格退回      ↑ 集中问一次        │
                                              需求变更：版本加一，受影响的闸门失效后重跑
```

闸门依次是选型、ERC、网表、DRC、几何检查、可制造性、BOM、导出（`selection`、`erc`、`netlist`、`drc`、`geometry`、`dfm`、`bom`、`export`）。

几个设计选择：

- **流程顺序写在程序里，不写在提示词里。** `wishproof run` 根据契约状态决定下一步，模型不能跳步。模型只产出数据，由程序按 JSON Schema 和契约规则校验，不合格就退回。
- **自己不调用模型。** 不需要 API key，也不绑定某个 Agent 宿主。模型就是宿主（Claude Code、DeepSeek Harness 等）里的会话模型。命令行、技能和 DSH 插件共用一套内核，可以用同一组案例比较不同宿主和模型。
- **假设和用户原话分开记。** 每条约束都能追溯到来源：`user`、`derived` 或 `assumed`。
- **每一步都留记录。** 提交、退回、确认、锁定、闸门结果都追加到 `wish/run-log.jsonl`。

## 快速开始

需要 Node.js 20 以上，没有其他依赖。

```bash
git clone https://github.com/weiyvshan/WishProof.git
cd WishProof
node --test                                   # 运行测试
node src/cli.js run --dir demo --wish "做一块锂电池供电的 555 呼吸灯板，要能 Type-C 充电"
```

`run` 每次从契约的当前状态往前推，停下时返回 `state`，告诉你下一步要做什么：

| state | 含义 |
|---|---|
| `needs_items` | 需要把许愿拆成约束，返回里带说明和 JSON Schema |
| `needs_input` | 有假设需要用户确认 |
| `needs_data` | 闸门要 Agent 产出数据（如选型），返回里带说明和 JSON Schema |
| `blocked` | 外部条件不满足，如编辑器没连上 |
| `checked` | `check` 的结果：只在本地核对一个闸门的数据，不画、不登记 |
| `failed` | 闸门没过 |
| `done` | 全部闸门在当前版本上通过，可以交付 |

全部命令和参数见 [技能说明](skills/wishproof/SKILL.md)。`npm link` 后可以直接用 `wishproof` 命令。

### 在 Agent 宿主里用

把 `skills/wishproof` 放进宿主的技能目录，例如 Claude Code 的 `.claude/skills/`，或通用的 `.agents/skills/`。Agent 会调用 `wishproof run` 推进流程、产出约束、把问题转给用户；流程顺序仍由程序决定。

### DSH 插件

在 DSH 里打开 **Plugins → Add plugin**，选择本仓库的根目录。安装后新建会话，技能目录里会出现 `wishproof`，工具里会出现 `wish_run`、`wish_contract`、`wish_lib`（查器件库）和 `wish_datasheet`（下载手册）。

## 当前进度

- **已完成：** 需求契约内核、`run` 主流程的许愿和确认阶段、命令行、技能、DSH 插件接线。选型闸门 `selection` 的执行器：在嘉立创系统器件库里核对 C 编号和型号，拦下停产器件和社区器件，检查芯片有没有附手册；另有器件库查询命令 `wishproof lib` 和手册下载命令 `wishproof datasheet`。原理图闸门 `erc`、`netlist` 的执行器：Agent 先交连接关系，核对固定后再像工程师手绘一样亲自编排整张图（器件坐标和朝向、功能块的框、每根导线、网络标签、电源和地符号）；程序不摆放、不布线，先在本地按坐标核对连通关系和画图规范（规范和核对参数写在可替换的风格文件 skills/wishproof/schematic-style.md 里），不符合的退回，通过后在专用的一个编辑器窗口里建工程（只开这一个，换工程在里面切换，卡住时自己关掉重开；默认可见，WISHPROOF_HEADLESS=1 时隐藏），按坐标画好、跑编辑器的原理图检查，再导出网表逐引脚对照。PCB 闸门 `drc`、`geometry` 的执行器（只做两层板）：Agent 先定板型，再交摆放（板框、器件位置和朝向、位号丝印），程序核对摆放后固定下来并给出每个焊盘的绝对坐标，Agent 照着交走线（拐点、过孔、覆铜、电源网络的电流）；也收一次交齐的整份计划。程序不摆放、不自动布线，先在本地预检器件干涉、走线几何（方向、直角、锐角、断头线、焊盘出线）、间距、过孔、电源线宽、去耦电容距离、位号丝印（位置、朝向、不压焊盘和器件、同排同侧对齐）和连通，不符合的退回；通过后分批写进编辑器（每批一个命令组，出错回滚）、保存、跑编辑器 DRC，按覆铜实际铺出来的铜查孤岛和细颈，再读回板上的图元复查一遍。布局之前先定板型：Agent 判断板上有没有 Type-C、USB 数据线、CAN、射频、ESD 器件、晶振、开关电源、带散热焊盘的芯片这八类电路并写出依据，程序核对后固定在 wish/pcb-profile.json，同一版里不能再改，没定板型不收布局计划；布局布线的参照要求写在可替换的规范文件 skills/wishproof/pcb-layout.md 里（整理自嘉立创博客），分通用部分和按电路类型追加的小节，`drc` 只把这块板适用的条目随说明下发给 Agent，免得把别的板型的要求套到简单的板上。做法移植自 nxtos-hardware 的 lceda-pcb-design 技能，接口实测记录见 docs/lceda-pro-pcb.md。案例一（40×18 mm 两层板，24 个器件）已用这两个闸门走通。坐标多的原理图和 PCB 计划可以用脚本生成、写成文件，先用 `wishproof check` 只在本地预检，没问题再交。制造闸门 `dfm`、`bom`、`export` 的执行器：从编辑器导出 Gerber、BOM、贴片坐标，程序按文件头里的单位读文件，核对板框、钻孔、最细线宽，逐个位号对照原理图和选型表，三样文件互相对得上才过，导出到 wish/out-r<版本>/ 并记下校验和。有 147 个测试。
- **未完成：** 四层板，另外两个端到端案例，多页原理图。制造文件里丝印压不压焊盘、阻焊桥、拼版程序还不查。
- **尚未验证：** 在 DSH 界面里安装，以及在真实宿主里跑完整流程。

目标和验收方法见 [ACCEPTANCE.md](ACCEPTANCE.md)。

## 许可

Apache-2.0
