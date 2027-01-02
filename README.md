# CloudWork

自托管的多电脑管理工具。通过网页查看 Windows 电脑的负载、观看桌面或远程协助；让 AI 客户端通过 MCP 选定电脑，执行 PowerShell 命令、运行项目任务或操作窗口。

**[在线体验管理面板 ↗](https://zh40s05.github.io/CloudWork/)** · [下载正式版](https://github.com/ZH40s05/CloudWork/releases/latest) · [服务端部署](deploy/START.md) · [使用指南](docs/guide.md) · [开发与构建](docs/development.md) · [预览 SDK](packages/preview-sdk/README.md) · [文档导航](docs/README.md)

无需安装或登录。试试拖动设备卡片、查看性能曲线，或打开 Studio-01 的「观看与控制」。演示只使用浏览器中的虚拟设备，可随时重置。

[![设备总览：查看在线状态、资源占用、网络速率和权限](docs/screenshots/fleet.png)](https://zh40s05.github.io/CloudWork/)

## 操作浏览器（可选）

Windows 客户端内置[独立浏览器扩展](docs/browser.md)。在长期连接面板打开「操作浏览器」，按引导准备并加载扩展。默认关闭，不需要开启桌面控制。点击扩展图标可共享当前标签页或停止共享。

扩展能以当前登录身份读取共享内容、填写和提交表单。只向可信服务授权，敏感场景建议使用独立浏览器配置。

## 跨平台开发版

正式版提供 Windows 客户端、Windows x64 及 Linux x64 服务端。开发构建另有 Linux 图形客户端、试验性 macOS 双端与 Android 13+ 受控客户端。使用 `select_device` 后按实际授权调用工具：电脑命令为 `ssh_exec`，手机为 `android_exec`（应用 UID）。详见[平台与功能差异](docs/platforms.md)、[候选构建](docs/development.md#跨平台候选构建)及[安卓手机接入与原生鸿蒙范围](docs/mobile-platforms.md)。

## 快速开始

Windows x64 服务端：[下载安装程序](https://github.com/ZH40s05/CloudWork/releases/download/v0.6.4/CloudWork-Server-0.6.4-win-x64-Setup.exe)，或完整解压 [ZIP 包](https://github.com/ZH40s05/CloudWork/releases/download/v0.6.4/CloudWork-Server-0.6.4-win-x64.zip) 后打开 `CloudWorkServer.exe`。在顶栏「本机服务」配置并启动。设备管理直接使用网页界面；详见 [Windows 部署说明](deploy/WINDOWS.md)。

1. **部署服务端**：在 Linux x64 上解压。用 `CW_DEVICE_BIND=本机局域网或尾网IPv4 ./cloudwork-server` 启动，设备证书自动生成（需 OpenSSL）。打开终端显示的本机管理链接，详见[部署说明](deploy/START.md)。
2. **连接电脑**：在 Windows 首页选择发现的服务器或手动添加。自签名首次使用时，与可信管理页「服务器设置」逐组比对核对码后再保存。选择已保存服务器，输入管理员在「接入设备」创建的自定义或随机密码进行长期绑定，或选「临时协助」。保存地址不等于授予控制权。
3. **管理设备**：在「设备总览」查看设备负载和电池状态，选择电脑调整权限或打开「观看与控制」。服务器的资源用量和网络收发在「服务器设置 → 运行状态」。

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
