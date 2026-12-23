# lceda-pro 文档快照

由 `node scripts/lceda-docs.mjs --session <会话号>` 从本机的 lceda-pro 导出，版本：**JLCEDA Pro 4.1.128.eafc08c8**，导出时间 2026-12-14。
编辑器升级后重跑一遍覆盖。查接口以这里（或现场跑 `lceda-pro doc api`）为准，不要凭记忆。

- `cli/`：命令行帮助，每个命令一个文件（`session.close.txt` 即 `lceda-pro session close --help`）。共 22 个命令。
- `api/`：`doc api`，编辑器静态 API（`eda.*`）。共 714 个类 / 接口 / 枚举 / 类型。`_index.md` 是总表；`<名称>.json` 是 `--class-name` 的结果，类的 `methodDetails` 里是每个方法 `--method-name` 的完整说明（参数、返回、备注、示例）。`_index.json` 的 `callConventions.classToProperty` 是类名到 `eda.xxx` 属性名的对照。
- `format/`：`doc format`，eprj3 本地文件格式。共 199 个类型。
- `external/`：没有导出（要有编辑器会话，加 `--session <会话号>` 重跑；这次失败：doc external --session 9c9c9605-4cb4-4b6e-ab06-55aee67520e1：{"code":"COMMAND_SPACE_NOT_READY","message":"_EXTAPI_CLI_COMMAND_SPACE_.help is not available in this render"}）。

查法举例：`grep -l "addIntoBom" docs/lceda-pro/api/*.json`，或打开 `api/SCH_PrimitiveComponent.json` 看 `methodDetails.modify`。

只差大小写的条目，文件名加了序号：eda → api/eda_2.json
