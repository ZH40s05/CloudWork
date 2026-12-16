# CloudWork

在 MCP 客户端里选一台已配对的电脑，运行它提供的项目任务，或通过 [Cua Driver](https://github.com/trycua/cua/tree/main/libs/cua-driver) 观察和操作窗口。服务端负责设备目录、会话选机和请求转发。

## 选择安装包

从[私有发行页](https://github.com/ZH40s05/CloudWork/releases)下载，解压或安装前核对 SHA-256。Windows 安装器尚未签名。

| 位置 | 安装包 | 操作 |
| --- | --- | --- |
| 任意支持 Linux 容器的 Docker 主机 | `CloudWork-Server-*-compose.zip` | 解压后执行 `docker compose up -d`，再执行 `docker compose exec server node server/admin.mjs` 取得本机管理链接 |
| Windows x64、Linux x64/arm64、macOS Intel/Apple Silicon | 对应平台的 `CloudWork-Server-*` 运行包 | 解压，运行 `Start-Server.cmd` 或 `./Start-Server.command`，打开终端显示的链接 |
| 被操作的 Windows x64 电脑 | `CloudWork-Client-*-win-x64.exe` | 安装后从开始菜单启动托盘，双击配对 |

Server 选择一种部署方式即可。所有原生包自带 Node.js 24.22.3。Compose 包内含运行依赖，首次构建需要拉取官方 Node 基础镜像。服务端集中管理设备并提供 MCP，客户端在登录用户的桌面运行 [Cua Driver 0.59.3](https://github.com/trycua/cua/tree/main/libs/cua-driver) 或本地固定任务。

### 第一次连接

1. 按[服务端部署说明](deploy/START.md)启动 Server。默认端口仅供同机使用。跨机先配置可信 TLS 证书，并将 Compose 的设备端口绑定到目标网络地址。
2. 打开服务器管理页，点击「添加电脑」。在 Windows 托盘双击图标，选择发现的服务或手填 `wss://服务器域名:7576/device`，输入配对码，按需勾选本次使用 CUA。两端在同机时可使用 `ws://127.0.0.1:7576/device`。
3. 刷新管理页，签发统一令牌。在服务端本机的 MCP 客户端配置 Streamable HTTP 地址 `http://127.0.0.1:7575/mcp` 和 `Authorization: Bearer <令牌>`。
4. 设备端点击桌面通知或「查看待授权请求」，确认完整参数。关闭窗口或 45 秒未响应会拒绝请求。已有请求待审时拒绝新的请求。

### Windows 托盘与升级

灰色表示未连接，蓝色连接中，绿色在线，橙色已暂停。双击离线图标打开配对，在线时查看状态或待批请求。右键可暂停、恢复、断开、清除本机配对、桌面自检和检查更新。登录时启动默认关闭，开启后只启动离线托盘。暂停阻止新请求并撤回待审批请求，已派发动作可能仍在执行。

从 0.2.0 升级前先退出旧托盘。安装目录为 `%LOCALAPPDATA%\Programs\CloudWork`，远程配对和 `tasks.json` 沿用 `%LOCALAPPDATA%\CloudWork\data\device`。如需切换服务器，先断开并清除本机配对，在原管理页撤销旧设备。卸载保留数据。

旧版的 `local-hub`、`hub` 和 `local-device` 数据留在原处。迁移时先停旧程序，备份所需的服务端目录，再用 `CW_HOME` 指向该服务目录启动独立 Server。旧本机试用身份与远程身份分开保存；如要继续使用本机试用，重新添加这台电脑即可。

## 维护与构建

- `server/`：HTTP 管理页、MCP 会话、设备接入和广播。
- `packages/protocol/`：工具策略与发现协议。`packages/client-core/`：配对、任务、驱动和设备发现。
- `clients/windows/`：WinForms 托盘、进程通信、桌面自检与 NSIS 安装定义。
- `deploy/`：运行包构建和部署说明。源码目录也可直接执行 `docker compose up -d --build`。

在 Linux 上准备 Python 3、npm、NSIS 3。`python3 deploy/build-server.py <下载目录>` 使用构建脚本列出的五个 [Node.js 24.22.3 官方归档](https://nodejs.org/dist/v24.22.3/)，输出 Compose 包、原生包和校验文件。

在 Windows 的 `clients/windows` 目录编译托盘：

```powershell
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll /out:CloudWork.exe Tray.cs
```

将编译产物、[Node Windows x64 ZIP](https://nodejs.org/dist/v24.22.3/node-v24.22.3-win-x64.zip) 和 [Cua Driver Windows x64 ZIP](https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.59.3/cua-driver-rs-0.59.3-windows-x86_64.zip) 传至构建机，执行 `python3 deploy/build-client.py node.zip driver.zip CloudWork.exe`。

## 源码启动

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

发现结果仅供选择。跨机设备入口使用 7576 端口，配置 TLS 后监听所有 IPv4 接口，部署时限制到可信网络。管理和 MCP 入口在宿主机仅发布到回环地址。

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

客户端调用 `project_task` 时只传 `{"task":"status"}`。程序和工作目录使用绝对路径，参数固定。任务以设备用户身份运行，限用于可信项目；环境变量精简为 Windows 的 `SystemRoot`、`APPDATA` 或其他系统的空集合。返回退出码、信号、耗时超限标记以及分开的标准输出和错误流，每路最多 32 KiB。默认超时 30 秒，上限 60 秒，超时终止直接子进程。

### 窗口操作

开启 `--cua` 后按驱动目录提供 `list_apps`、`list_windows`、`get_window_state` 和 `run_steps`。把已确定的动作放进同一批，按需获取截图或用 `observe: {}` 查看变化。每批只转发一次，结果由原驱动生成。

项目任务与 CUA 各有一个执行位。设备端逐项确认，已批准的两类请求可以并行。输入 `Ctrl+C` 断开；管理页「撤销」会移除设备和配对身份。重新配对可指定新的私有数据目录。

## 故障与验证

- 设备显示「仅配对」：检查本机任务配置或启动参数 `--cua`。
- 连接中断或 90 秒未收到回执：先在设备上确认执行结果。已发出的动作可能仍在执行，桥接层不会自动重放。
- 驱动报告 `running in Windows Session 0`：在已登录用户的桌面终端启动带 `--cua` 的设备端。SSH 连接可用于项目任务。
- `npm test` 需要 OpenSSL 3。自动测试覆盖模拟发现、回环 WSS、MCP 会话、任务回执和模拟驱动。

### Windows VM 验收（2026-12-17，`4beb9d0`）

Windows 上使用 Node.js 24.14.1，11 项测试通过。另用临时证书通过 Tailnet 的指定地址建立 WSS 连接，经统一 MCP 选机后执行固定任务 `node --version`，返回 `v24.14.1`、退出码 0。撤销后设备清单为空。

交互桌面内，CloudWork 通过 stdio 连接 Cua Driver 0.59.3，读取到 `list_apps`、`list_windows`、`get_window_state` 和 `run_steps`。0.1.0 试装时，已通过 `run_steps` 向自检窗口定向写入随机值并由窗口独立读回。跨机桌面批次、焦点干扰、自动发现及 Token 开销待实测。

上游：[trycua/cua](https://github.com/trycua/cua) · [MCP 接口](https://github.com/trycua/cua/blob/main/libs/cua-driver/docs/mcp-protocol-and-skills.md) · [历史独立驱动验证基线 0.59.3](https://github.com/trycua/cua/tree/6c4c7f9142908546eec47428e0b6878ab5a61667/libs/cua-driver)。
