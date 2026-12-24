# CloudWork

自托管的多电脑管理工具。通过网页查看 Windows 电脑的负载、观看桌面或远程协助；让 AI 客户端通过 MCP 选定电脑，执行 PowerShell 命令、运行项目任务或操作窗口。

**[在线体验管理面板 ↗](https://zh40s05.github.io/CloudWork/)** · [下载正式版](https://github.com/ZH40s05/CloudWork/releases/latest) · [服务端部署](deploy/START.md) · [使用指南](docs/guide.md) · [开发与构建](docs/development.md) · [预览 SDK](packages/preview-sdk/README.md)

无需安装或登录。试试拖动设备卡片、查看性能曲线，或打开 Studio-01 的「观看与控制」。演示只使用浏览器中的虚拟设备，可随时重置。

[![设备总览：查看在线状态、资源占用、网络速率和权限](docs/screenshots/fleet.png)](https://zh40s05.github.io/CloudWork/)

## 快速开始

1. **部署服务端**：在 Linux x64 上解压服务端，按[部署说明](deploy/START.md)配置 TLS，运行 `./cloudwork-server`，打开管理链接。
2. **连接电脑**：在管理页点击「接入设备」创建接入密码。在 Windows x64 上安装客户端，双击托盘图标，核对服务器地址后选择「长期绑定」并输入密码。一次性协助可改用六位协助码。
3. **管理设备**：在「设备总览」选择电脑，查看性能、调整权限，或打开「观看与控制」。

> [!WARNING]
> 只连接可信服务器。即使选择「仅终端」，管理员仍可观看主屏，获授权的远端仍能以当前用户身份执行命令。需要停止共享时，请在本机暂停或断开。

## 接入 MCP（可选）

在管理页签发统一 MCP 令牌。与服务端同机的 AI 客户端使用以下配置：

- 传输：Streamable HTTP
- 地址：`http://127.0.0.1:7575/mcp`
- 请求头：`Authorization: Bearer <令牌>`

例如，向 AI 客户端发送：

> 列出已配对的电脑，选择 Build-Runner，查询 Git 版本。

将 `Build-Runner` 换成自己的设备名。工具调用顺序为 `devices` → `select_device` → `ssh_exec`。详见[选机与工具调用](docs/guide.md#在会话中选电脑)。

## 界面预览

截图使用演示数据。点击图片查看原图。

| 紧凑列表 · 深色模式 | 性能趋势 · 最近 5 分钟 |
| :--- | :--- |
| [![紧凑列表：设备信息、能力标签、资源占用和网速](docs/screenshots/list.png)](docs/screenshots/list.png) | [![性能趋势：CPU、内存、磁盘读写、GPU 和磁盘空间](docs/screenshots/performance.png)](docs/screenshots/performance.png) |

<details>
<summary>查看桌面控制权限和 USB 重定向设置</summary>

![控制权限：桌面模式和独立的 USB 共享、接收开关](docs/screenshots/access.png)

</details>
