# CloudWork

在 MCP 客户端里选一台已配对的电脑，运行它提供的项目任务，或通过 [Cua Driver](https://github.com/trycua/cua/tree/main/libs/cua-driver) 观察和操作窗口。服务端负责设备目录、会话选机和请求转发。

当前为单用户源码版。管理页和 MCP 客户端运行在服务端本机，设备通过 WSS 主动连接。Windows 安装包和 USB 重定向仍在规划中。

## 启动

服务端与设备端均需 Node.js 24.2+。在两端分别运行 `npm ci --ignore-scripts`，将 `CW_HOME` 指向各自用户的私有数据目录（开发默认值 `.cloudwork`）。配对凭据、任务配置和 TLS 私钥应保存在仓库外。

1. **服务端**：跨机使用时，设置 `CW_CERT` 和 `CW_KEY` 为受信任的证书链和私钥路径，然后运行 `npm start`。打开终端显示的管理链接，链接含本次启动的管理密钥。
2. **设备端**：运行 `npm run device`，按编号选择服务器，或手动填写 `wss://主机名:7576/device`。需要桌面操作时，先确认当前交互用户可以运行 `cua-driver mcp`，改用 `npm run device -- --cua`。
3. **配对**：核对设备终端显示的服务器地址，在管理页点「添加电脑」，将一次性配对码输入设备终端。配对码 5 分钟有效，重新生成会替换旧码。刷新管理页即可修改名称和备注。重连自动沿用已绑定地址。
4. **客户端**：点「签发统一令牌」，在 MCP 客户端配置 Streamable HTTP 地址 `http://127.0.0.1:7575/mcp`，请求头为 `Authorization: Bearer <令牌>`。统一令牌覆盖已配对设备，重启后有效，重签会注销原令牌和会话。

## 服务发现

| 场景 | 配置 |
| --- | --- |
| 局域网 | 服务端设置 `CW_PUBLIC_URL=wss://主机名:7576/device`，通过 mDNS 发布 `_cloudwork._tcp`。主机名需能在设备端解析并匹配证书。 |
| Tailnet | 为服务器配置 `tag:cloudwork`。设备从本地 `tailscale status --json` 读取带该标签的在线节点，使用 MagicDNS 全名。 |
| 手动连接 | 在设备启动参数中指定地址，例如 `npm run device -- wss://work.example.org:7576/device`。 |
| 回环开发 | 省略 TLS 变量和广播地址，设备使用 `ws://127.0.0.1:7576/device`。 |

发现结果仅供选择。跨机设备入口使用 7576 端口，配置 TLS 后监听所有 IPv4 接口，部署时限制到可信网络。管理和 MCP 入口始终监听本机回环地址。

## 在会话中选电脑

先调用 `devices`，再把设备 ID 传给 `select_device`。客户端收到工具目录变更通知后重新读取 `tools/list`。选机范围是一个 MCP 会话；需要聊天隔离时，客户端应为各聊天建立独立连接。会话空闲 30 分钟后过期。设备重连后需重新选择。

对只加载一次工具目录的客户端，可使用「单机令牌」直连指定电脑。单机令牌在重签、设备撤销或服务重启后失效。

### 项目任务

设备用户把常用命令写入 `CW_HOME/tasks.json`，重启设备端生效。以下 Windows 示例查询指定目录的 Git 状态：

```json
{
  "status": {
    "program": "C:/Program Files/Git/cmd/git.exe",
    "cwd": "C:/Projects/watch",
    "args": ["status", "--short"],
    "description": "检查表盘工程变更",
    "timeoutMs": 30000
  }
}
```

客户端调用 `project_task` 时只传 `{"task":"status"}`。程序和工作目录使用绝对路径，参数固定。任务以设备用户身份运行，限用于可信项目；环境变量精简为 Windows 的 `SystemRoot` 或空集合。返回退出码、信号、耗时超限标记以及分开的标准输出和错误流，每路最多 32 KiB。默认超时 30 秒，上限 60 秒，超时终止直接子进程。

### 窗口操作

开启 `--cua` 后按驱动目录提供 `list_apps`、`list_windows`、`get_window_state` 和 `run_steps`。把已确定的动作放进同一批，按需获取截图或用 `observe: {}` 查看变化。每批只转发一次，结果由原驱动生成。

项目任务与 CUA 各有一个执行位。设备端逐项确认，已批准的两类请求可以并行。输入 `Ctrl+C` 断开；管理页「撤销」会移除设备和配对身份。重新配对可指定新的私有数据目录。

## 故障与验证

- 设备显示「仅配对」：检查本机任务配置或启动参数 `--cua`。
- 连接中断或 90 秒未收到回执：先在设备上确认执行结果。已发出的动作可能仍在执行，桥接层不会自动重放。
- `npm test` 需要 OpenSSL 3。自动测试覆盖模拟发现、回环 WSS、MCP 会话、任务回执和模拟驱动。真实 Windows、跨机网络、意外焦点变化及 Token 开销待实测。

上游：[trycua/cua](https://github.com/trycua/cua) · [MCP 接口](https://github.com/trycua/cua/blob/main/libs/cua-driver/docs/mcp-protocol-and-skills.md) · [历史独立驱动验证基线 0.59.3](https://github.com/trycua/cua/tree/6c4c7f9142908546eec47428e0b6878ab5a61667/libs/cua-driver)。
