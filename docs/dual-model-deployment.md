# Data MCP 独立插件部署说明

本文适用于独立仓库 `botmux-ai/botmux-plugin-data-mcp`。插件包名为 `@botmux-ai/plugin-data-mcp`，宿主插件 ID 和所有 `pluginRuntime` / `protectedResultTools` 配置键仍为 `data-mcp`。

## 组件边界

| 组件 | 部署职责 |
| --- | --- |
| Data MCP Python 服务 | 权限、只读 SQL、数据源、查询计划、执行和签名快照；需要单独安装与配置 |
| Data MCP Botmux 插件 | 可信调用身份、受控结果、隔离加工、宿主交付与安全状态 |
| 结果执行器（双模型可选） | 按宿主私有配置选择 Codex CLI 或 Claude Code CLI，并连接获批的内网模型 |
| Botmux 宿主 | Gateway 可信身份、保护策略、容量、生命周期和真实消息投递 |

本仓库不包含 Python 数据服务实现。服务端源码与 Python 依赖由部署方从其独立来源安装；不要把服务 monorepo 路径写成插件的相对依赖。默认 `npm test` 不需要该服务、数据库或真实模型。

## 安装插件

Node.js 22 或更高版本。公网发布物：

```sh
npm pack @botmux-ai/plugin-data-mcp@0.1.0 --pack-destination <ABSOLUTE_PACKAGE_DIR>
botmux plugin install file:<ABSOLUTE_PACKAGE_DIR>/botmux-ai-plugin-data-mcp-0.1.0.tgz
botmux plugin enable data-mcp --bot <BOT_NAME_OR_INDEX>
botmux data-mcp:status
```

源码安装：

```sh
git clone https://github.com/botmux-ai/botmux-plugin-data-mcp.git
cd botmux-plugin-data-mcp
python3 -m pip install --index-url https://pypi.org/simple --requirement scripts/requirements-test.txt
npm ci --no-audit --no-fund
npm test
botmux plugin install .
botmux plugin enable data-mcp --bot <BOT_NAME_OR_INDEX>
```

生产使用 copied install，不使用依赖 checkout 持续存在的 `--link`。发布 tarball 只携带运行时 `dist/` 以及 npm 标准元数据；开发脚本、fixtures 和测试不会进入包内。

## 私有配置

- 默认私有 env 文件为 `~/.config/agent-data-mcp/env`，可用 `DATA_MCP_ENV_FILE` 指向部署实际的绝对路径。
- 文件应为当前用户所有的普通文件，权限 `0600`；真实 token、密码、JDBC URL、数据库和账号映射只保存在宿主私有配置，不写入 Git、README、模型参数或日志。
- 必须显式配置 `DATA_MCP_ENABLED_DATASOURCES`，与配套服务实际接受的数据源标识一致；插件不使用隐式默认标识。
- 服务和插件的 Unix socket 配置必须一致。默认 socket 为 `~/.cache/agent-data-mcp/run/api.sock`。
- 插件与服务 runner 拒绝继承名称以 `_PASSWORD` 结尾的环境变量；数据库密码仅放在宿主私有 env 文件。
- `DATA_MCP_INTERNAL_AUTH_TOKEN`、`DATA_MCP_RESULT_MODEL_API_KEY` 和 `DATA_MCP_RESULT_BINDING_HMAC_KEY` 等 secret 只能由支持的 host-only 配置路径加载，不能暴露给模型沙盒。
- 结果 Python 环境与查询服务环境分离；只把必要的公共运行库和字体目录加入结果执行器的只读授权。

完整环境变量契约见仓库根 README；`examples/dual-model.host.env.example` 只提供合成结构，不能直接当作生产配置。

## 按 Bot 启用双模型

将下列字段合并到目标 Bot 条目，保留已有 CLI、应用、owner 和其它配置：

```json
{
  "plugins": ["data-mcp"],
  "sandbox": "oncall",
  "protectedResults": true,
  "larkToolBinding": true,
  "pluginRuntime": {
    "data-mcp": {
      "env": {
        "DATA_MCP_MODEL_MODE": "dual",
        "DATA_MCP_RESULT_DELIVERY_READ_POLICY": "receipt-only"
      },
      "toolTimeoutMs": 1200000
    }
  }
}
```

模式默认为 `single`；双模型必须显式配置 `dual`，失败不会自动退回单模型。旧上下文已经看到的数据不能通过切换配置 retroactively 清除，应使用新的干净会话验收。

已启用数字核对的应用可选用一次补算。部署方根据同模型、同运行入口的实测耗时设置
`DATA_MCP_NUMERIC_REPAIR_BUDGET_MS`（毫秒）。未配置或本轮剩余时间不足时直接交付带标注的首稿。
补算只重新核对未确认的数字，保留已确认数字和原稿附件、图表、链接及正文措辞。
审计的 `numeric_verification.numericRepair.outcome` 区分跳过（`skipped`）、采用（`applied`）、
完成但未采用（`not_applied`）、超时（`timeout`）和报错（`failed`），并保留耗时和核对数。

## protectedResultTools 通用插槽

1. 构建后读取 `dist/mcp/protected-result-tools.example.json`。
2. 审核完整工具声明，将该文件的顶层 `data-mcp` 条目合并到目标 Bot 的 `protectedResultTools`；不要把键改为 npm 包名。
3. 仅在确认宿主支持通用投影并准备灰度切换时设置 `replaceHostDefaults: true`。未显式切换时保留宿主兼容投影。
4. 核对 Gateway 实际提供 `result_delivery_receipt_only_v1`；使用通用校验投影时还需宿主声明对应的 `protected_status_projection_v1` 能力。
5. 在新会话中验收成功计划、请求绑定的失败诊断、受控投递、状态查询、未知工具拒绝和历史回读遮蔽。配置文件存在不等于宿主能力已生效。

真实业务部署仍需按组织流程完成宿主权限、网络安全、资源身份、文件投递及回退验收。本文中的安装和测试命令不会自动发布包，也不要求插件测试操作宿主 daemon。

## 更新与回退

更新前保留宿主私有 env、目标 Bot 配置、已安装插件及任何私有组件的匹配副本，不将业务结果备份进 Git。记录发布版本、tarball SRI 和实际安装版本。更新后在批准窗口按宿主流程加载，再核对可信身份、`data-mcp` 模式、Gateway 能力与真实安全回执。

回退只恢复已确认需要且可恢复的匹配版本，不删除未知操作账本或盲目重发。诊断报告使用固定错误码和安全状态，不包含原始模型输出、URL/body、token 或业务数据。
