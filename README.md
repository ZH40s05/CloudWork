# CloudWork

在 MCP 客户端里选一台已配对的电脑，运行它提供的项目任务，或通过 [Cua Driver](https://github.com/trycua/cua/tree/main/libs/cua-driver) 观察和操作窗口。服务端负责设备目录、会话选机和请求转发。

## Windows x64 试装

从[私有发行页](https://github.com/ZH40s05/CloudWork/releases)下载安装器，核对 SHA-256 后在普通用户桌面启动。安装到 `%LOCALAPPDATA%\Programs\CloudWork`，已包含 Node.js 24.22.3、Cua Driver 0.59.3 和运行依赖。安装器尚未签名。

在开始菜单打开 CloudWork 后，右键 Windows 通知区域的 C 图标。灰色为未连接，蓝色为连接中，绿色为在线，橙色为暂停。首次运行可在隐藏图标中找到它。

1. **本机试用**：选择“连接本机（CUA）”，变绿后双击图标打开本机管理面板。签发统一令牌，客户端配置 `http://127.0.0.1:7575/mcp`，请求头为 `Authorization: Bearer <令牌>`。
2. **跨机配对**：服务器通过“桌面自检 / 控制台”选 5，按下文配置 TLS。设备选择“配对 / 连接服务器”，核实地址、填写一次性配对码，按需勾选 CUA。重连时保留配对身份。远程服务器的管理页在服务端本机打开。
3. **操作授权**：点桌面通知或“查看待授权请求”，检查地址和参数。点“仅允许一次”放行，关闭窗口或 45 秒未响应均拒绝。每次只展示一条请求，已有待批请求时拒绝新请求。
4. **暂停 / 断开**：暂停拒绝新请求和待批请求，恢复后可继续使用。断开设备会保留配对。已派发的动作可能仍在执行。退出托盘时关闭本机服务。
5. **登录时启动托盘**：默认关闭，仅为当前用户启动离线托盘。登录后手动选择连接。
6. **检查更新**：读取 GitHub 最新正式发行。私有仓库需要已登录的 GitHub CLI 或只读 `CW_GITHUB_TOKEN`。也可登录浏览器查看发行页。升级前请从菜单退出旧版本。

“桌面自检 / 控制台”保留旧版入口。选 1 会通过 `run_steps` 向临时窗口写入随机值并独立读回。运行独立服务器前请关闭占用相同端口的本机服务。

数据位于 `%LOCALAPPDATA%\CloudWork\data`，本机试用使用 `local-hub` 和 `local-device`，独立运行使用 `hub` 和 `device`。任务定义放入对应设备目录。撤销后重新配对时先退出设备端，移走对应目录的 `device.json`。通过 Windows 设置卸载程序会保留上述数据。

### 维护者构建

在 Windows 的源码目录执行以下命令编译 .NET Framework 托盘：

```powershell
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll /out:CloudWork.exe Tray.cs
```

在 Linux 上准备 Python 3、npm 和 NSIS 3，将 [Node Windows x64 ZIP](https://nodejs.org/dist/v24.22.3/node-v24.22.3-win-x64.zip) 和 [Cua Driver Windows x64 ZIP](https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.59.3/cua-driver-rs-0.59.3-windows-x86_64.zip) 和编译的托盘程序依次传给 `python3 build.py node.zip driver.zip CloudWork.exe`。构建脚本核对摘要，在临时目录按锁文件安装依赖，输出安装器和校验文件到 `dist/`。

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
