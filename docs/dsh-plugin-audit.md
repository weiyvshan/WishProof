# DSH 插件规范审查

> 2026-12-08 项目由 wishboard 改名为 WishProof：插件 id、技能名改为 `wishproof`，包名改为 `@local/dsh-wishproof`，技能目录改为 `skills/wishproof/`。下文是改名前的审查记录，保留原名；打包问题已修复，改名后的复查见文末“改名后复查”。

审查对象是工作区 `dsh-plugin/`，运行安装版本是 `@deepseek-ai/dsh` `0.2.2-rc.5`。规范来源是当前安装中的 `@deepseek-ai/dsh-agent-preset` `dsh-doc` skill。`docs/dsh-plugin-spec/references-original/` 保存规范原文的逐字节副本（16 篇，SHA-256 校验与原文一致），`docs/dsh-plugin-spec/templates/` 保存插件模板原文（26 个文件，同样校验一致），中文整理稿见 `docs/dsh-plugin-spec/references/`。

## 结论

当前插件 **不完全符合可分发的 DSH bundle 规范**。Host bundle 的基本结构和注册方式大体正确，但打包清单没有包含入口实际依赖的 `src/` 和 `skills/` 运行时文件。按当前 `package.json` 的 `files`，发布或复制成独立包后 `index.js` 中的 `../src/ledger.js`、`../src/llm.js`、`../src/run.js` 和 `../skills/` 都不会随包提供。

本地目录链接安装可能因为这些路径仍在工作区父目录中而运行，但这不能证明独立 bundle 可安装或可迁移。

## 证据和逐项结果

| 检查项 | 结果 | 证据 |
| --- | --- | --- |
| bundle manifest 声明 | 通过 | `dsh-plugin/package.json` 含 `dsh.bundle.patch`、`type: module` 和 `exports['.']` |
| patch 结构 | 通过 | `dsh-plugin/cordis.patch.yml` 插入唯一 `wishboard` 行并提供 `config: {}` |
| locale 导出 | 通过 | `package.json` 导出 `./locale/*.json`，存在 `locale/en.json` 和 `locale/zh.json` |
| 标题和描述 | 通过 | 两个 locale 都有 `meta.title` 和 `meta.description`，描述了功能、依赖和停用影响 |
| detail 文档 | 可选且未声明 | locale 未声明 `meta.detail`，因此没有缺失 detail 文件问题 |
| icon 导出 | 通过 | `package.json` 导出 `./icon`，存在 `icon.svg` |
| icon 资源 | 基本通过 | SVG 是包内自包含几何图形，没有脚本、外部资源或 `<text>`。未能通过运行页面确认实际渲染 |
| runtime 文件打包 | **不通过** | `package.json` 的 `files` 只有 `index.js`、patch、locale、icon。`index.js` 导入 `../src/*.js` 并扫描 `../skills/`，这些不在 bundle 目录或 `files` 中 |
| Host 导出形式 | 通过 | `index.js` 导出 `apply(ctx, config)`，并声明 `inject = ['skills']` |
| inspected Service API | 通过 | 当前运行 DSH Inspect 确认了 `skills.registerProvider`、`systemPrompt.section`、`tools.register` 的签名 |
| 当前 profile 已安装 | 未安装 | `plugin_manager.list_plugins` 没有 `wishboard`，`Config.listConfigs` 对 `@local/dsh-wishboard` 返回空目录 |
| live capability | 未验证 | 未安装，因此无法验证 `wish_run`、`wish_contract` 工具在 live profile 中的注册 |
| rendered display | 未验证 | 当前环境没有通过浏览器页面完成 Plugin Manager 的渲染检查 |
| JavaScript、JSON、SVG 语法 | 通过 | `node --check dsh-plugin/index.js`、JSON 解析和 XML 解析均通过 |
| 现有测试 | 通过 | `npm test`：21 个测试全部通过 |
| npm pack 文件清单 | **不通过** | `npm pack dsh-plugin --dry-run --json` 只列出 6 个包文件，没有 `src/` 或 `skills/` |

## 其他观察

- `index.js` 在 `apply` 中注册 Skill provider、system prompt section 和两个工具，符合已检查的 Host API 形状。
- `ctx.skills.registerProvider(...)` 返回的 disposer 没有显式包在 `ctx.effect` 中，但该 Service 的注册本身返回 Cordis effect disposer，当前 API 文档说明其生命周期由上下文管理。这一项未判为缺陷。
- 插件没有声明 `Config`，所以本次没有配置 schema 或配置持久化问题。
- 这是 Host-only bundle，不适用 Client slot、theme token 和 Client locale 检查。

## 修复建议

把 `src/` 和 `skills/` 作为插件包内运行时资源复制到 `dsh-plugin/`，把入口改成包内相对路径，并把这些运行时文件加入 `package.json.files`。完成后应在独立临时目录进行打包文件清单检查，再按安装流程验证插件行、locale、图标和工具注册。

本次任务只做审查和规范文档整理，没有安装或修改 profile，也没有改动插件实现。

## 修复记录

没有采用“复制 `src/`、`skills/` 进插件目录”的建议，因为复制会产生两份源码，需要构建步骤来同步。改为让仓库根目录本身成为 bundle：

- 根 `package.json` 改名为 `@local/dsh-wishboard`（与补丁里的行名一致，补丁未改），并声明 `dsh.bundle.patch: ./dsh-plugin/cordis.patch.yml`；`exports` 指向 `dsh-plugin/` 下的入口、locale 和图标；`files` 为 `src`、`skills`、`dsh-plugin`。
- 删除 `dsh-plugin/package.json`。`dsh-plugin/` 只保留接线代码、补丁、locale 和图标。
- 两个 locale 的描述补上 `wish_run` 和模型配置的前提。
- README 的安装说明改成选择仓库根目录。

复查结果：

| 检查项 | 结果 | 证据 |
| --- | --- | --- |
| npm pack 文件清单 | 通过 | `npm pack --dry-run --json` 列出 12 个文件，含 `src/` 下 3 个、`skills/wishboard/SKILL.md`、`dsh-plugin/` 下 5 个 |
| 独立目录加载 | 通过 | 把打包产物解压到空目录，`apply` 注册的技能提供方列出 `wishboard`，`wish_contract` 的 `status` 正常返回 `NO_CONTRACT` |
| exports 解析 | 通过 | 按包名解析 `.`、`./locale/zh.json`、`./icon` 都指向 `dsh-plugin/` 下的文件 |
| 现有测试 | 通过 | `npm test`：18 个全部通过（删除模型适配层后） |
| 安装到 profile、live capability、rendered display | 未验证 | 仍未通过 Plugin Manager 安装 |

之后删除了模型适配层（`src/llm.js` 和可选依赖 `@anthropic-ai/sdk`）：`wish_run` 不再自己调用模型，需要模型产出的约束由 DSH 会话里的 Agent 生成后通过 `items` 参数交回。插件因此没有模型配置和密钥，不需要 `Config` 或 `ctx.credentials`，bundle 也没有任何依赖。

## 改名后复查

2026-12-09，名称为 `@local/dsh-wishproof`，`src/` 下已有选型、原理图闸门等 10 个文件。

| 检查项 | 结果 | 证据 |
| --- | --- | --- |
| npm pack 文件清单 | 通过 | `npm pack --dry-run --json` 列出 19 个文件：`src/` 下 10 个（含 `gates/`）、`skills/wishproof/SKILL.md`、`dsh-plugin/` 下 5 个，另有 `package.json`、`README.md`、`LICENSE` |
| 运行时依赖 | 通过 | `src/` 和 `dsh-plugin/` 只引用 `node:` 内置模块和包内相对路径；`@deepseek-ai/dsh-tools` 由宿主提供，解析不到时只跳过工具注册 |
| 独立目录加载 | 通过 | 打包产物解压到仓库外的空目录，`apply` 注册的技能提供方列出 `wishproof`，路径指向包内 `skills/`；`wish_run`、`wish_contract` 可导入 |
| 回归测试 | 新增 | `test/package.test.js`：从入口沿相对 import 收集运行时文件，加上技能、补丁、locale、图标、命令行入口，逐个核对 npm 包清单。把 `skills` 从 `files` 去掉时该测试失败 |
| 安装到 profile、live capability、rendered display | 未验证 | 仍未通过 Plugin Manager 安装 |

## 真机验证

2026-12-10，DSH 桌面版 `0.2.2-rc.5`（Electron 44.7.0 / Node 24.21.0），在插件管理器里以目录链接方式安装仓库根目录到 `desktop` profile。嘉立创EDA专业版处于全在线模式。

| 检查项 | 结果 | 证据 |
| --- | --- | --- |
| 安装到 profile | 通过 | `plugin-operations/operations.jsonl` 中 install、enable 均为 `application: applied`；profile 的 `package.json` 含 `"@local/dsh-wishproof": "link:D:/Code/wishboard"` |
| 技能可见 | 通过 | 新会话的技能目录里有 `wishproof` |
| 工具可见 | 通过 | 新会话列出 `wish_run`、`wish_contract`、`wish_lib`、`wish_datasheet` 四个工具 |
| `wish_contract` | 通过 | `status` 对空目录返回 `{"rejected":"NO_CONTRACT",…}` |
| `wish_run` | 通过 | 空目录不带 `wish` 返回 `{"rejected":"BAD_ARGS","reason":"新工程需要 wish（用户的原话）"}` |
| `wish_lib` | 通过 | `search` `AMS1117-3.3`、`size` 3 返回 2 条（另隐藏 1 条社区库），首条 `C2891839` |
| `wish_datasheet` | 通过 | 下载 `C2891839` 的手册到 `datasheets/AMS1117-3.3.pdf`，3708370 字节；本机复算 SHA-256 与返回值一致，文件头为 `%PDF-` |
| rendered display | 未验证 | 没有检查插件管理器里的标题、描述和图标渲染 |
| 完整流程 | 未验证 | 只验证了工具能调用，没有在 DSH 里从许愿跑到闸门 |

头两次安装后工具没有出现，原因和修复：

- `wish_run` 的 `data` 参数是 `type: 'object'` 但没写 `additionalProperties`，宿主的 `defineTool` 要求显式给出 true 或 false，抛 `JsonSchemaError`。四个工具当时在同一个 `try` 里注册，第一个失败后其余全部跳过。改为显式声明，并逐个注册。
- 桌面版宿主里按包名 `import('@deepseek-ai/dsh-tools')` 解析不到，`DSH_INSTALL_DIR` 只是给 shell 用的变量，宿主进程里没有。增加从 `process.resourcesPath` 下 `app.asar/dsh/node_modules/@deepseek-ai/dsh` 解析的路径后工具出现。
- 桌面版不把插件的 `ctx.logger.warn` 写进任何文件。现在工具没注册上时，插件会往系统提示里加一段 `wishproof:tools-missing`，写明工具名和原因。
- 替换已安装包的代码后必须完全退出 DSH 再启动，并在新会话里检查。
