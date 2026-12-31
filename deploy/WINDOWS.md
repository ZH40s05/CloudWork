# CloudWork 服务端 · Windows x64 · 0.5.16

适用于有交互式桌面的 Windows x64。需要 Windows PowerShell 5.1、.NET Framework 4.8。内嵌管理工作台使用 [Microsoft Edge WebView2 运行时](https://developer.microsoft.com/microsoft-edge/webview2/)，缺少时可按提示使用浏览器。安装包自带 Flutter 和 Node.js，不要求安装 OpenSSL 或另配 SSH 服务。

## 第一次使用

1. 用 `Get-FileHash .\CloudWork-Server-0.5.16-win-x64.zip -Algorithm SHA256` 核对同名 `.sha256`。完整解压到一个新文件夹，不要从压缩包内直接运行，也不要只复制 EXE。
2. 双击 `cloudwork-server\CloudWorkServer.exe`，跟随教学进入「本机服务」。选择可信局域网或组网 IPv4，确认端口后点击「安装并启动」。`0.0.0.0` 会监听所有 IPv4 网卡；只向可信来源开放设备端口 TCP 7576。
3. 在应用内「管理工作台」或网页中创建接入密码。Windows 客户端输入 `wss://服务器地址:7576/device`，对照「服务器设置」中的身份码后配对。默认本机管理端口 7575 不对外开放；管理链接含凭据，不要分享。
4. 应用顶部「教程」和客户端「设置 → 新手引导」可再次打开教学。已有配对的客户端不会强制重看。普通客户端与 Dev 互不影响。

## 日常运行

安装后从开始菜单打开 CloudWork Server。重复双击会唤起已有窗口；关闭或最小化窗口会收进托盘，双击托盘图标恢复。退出管理应用不会结束已运行的服务；如要停机，请明确选择「停止服务」。在「本机服务」或托盘菜单可选择登录 Windows 时启动，默认关闭。该选项对当前用户登录后生效，并非无人登录时运行的系统服务。

## 升级和兼容性

默认安装目录 `%LOCALAPPDATA%\CloudWorkHub`，配对和证书在 `data`。建议升级前备份整个目录。先退出旧版管理应用，再从新解压目录运行 `CloudWorkServer.exe`，选择「本机服务 → 升级至 0.5.16」。沿用原管理器的配置、凭据和登录选择。升级会短暂断开连接，切换前创建 `backup-*`。回退只切换程序，不覆盖现有数据。

如需免安装模式，在 PowerShell 设置 `$env:CW_DEVICE_BIND` 为本机 IPv4，再运行 `.\cloudwork-server.cmd`。控制台模式默认数据在 `%LOCALAPPDATA%\CloudWorkServer`，与管理器相互独立。不要让两个实例占用同一端口或共用数据。

保留 `windows-server.cmd -Action Menu` 和旧版命令行参数作为维护入口。设备之间的 USB 共享经服务端中继，本机不会安装 USB 驱动。

## 从源码构建

在 Windows x64 使用 Flutter 3.50.3，在干净工作区运行 `apps\windows-server\flutter\build.ps1`。从 NuGet 下载 Microsoft.Web.WebView2 1.0.2903.40 原始 nupkg，再执行 `apps\windows-server\build.ps1 -WebViewSdk 包路径`。构建脚本校验固定 SDK 的 SHA-256。

将官方 `node-v24.22.3-win-x64.zip` 放入输入目录，使用 Node.js 24、npm 和 Python 3 运行 `python deploy/build-windows-server.py 输入目录`，生成 `dist` 下的 ZIP 和 SHA-256。打包要求桌面宿主和 Flutter 源码校验一致。
