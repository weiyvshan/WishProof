# 导入 KiCad 工程来分析

和许愿流程各走各的，不登记闸门。需要嘉立创EDA 已打开并登录；`--repo` 会访问外网。有 `wish_kicad` 工具时直接调用；没有时用命令行：

```bash
wishproof kicad --dir <结果目录> --src <KiCad 工程目录或文件> [--project <工程名>]
wishproof kicad --dir <结果目录> --repo <GitHub 仓库> [--commit <提交号>] [--path <子目录>] [--project <工程名>]
```

- 会在用户的账号里新建一个工程，每个 KiCad 工程用一个单独的结果目录。同一份文件再跑一次不会重复建，加 `--fresh` 才重新导入。
- 和 `run` 共用一个编辑器窗口：一个完了再跑下一个，不要同时跑。
- **先看 `verified` 和 `ok`。** `verified` 为假是没有可靠的 PCB 可对照（原因在 `unverified`），连接没有核对过。`verified` 为真而 `ok` 为假时，`problems` 逐条列出和原工程不一致的地方，照实告诉用户，不要说导入成功。`notes`、`warnings` 也要看。
- 先读 `report.md`。分析电路读 `netlist.json`，不要看着截图猜连接。它的连接取自 KiCad 的 PCB，有 PCB 时可以信。
- 立创编号是原作者填的。报告里说写的型号和库里不一样、或库里查不到的，不能直接拿来选型；阻容的编号程序不核对。
- 别人的设计有许可证：引用或改用之前看 `source/` 里的许可证文件，没有的先告诉用户。
