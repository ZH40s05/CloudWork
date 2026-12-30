# CloudWork 服务端 · Windows x64 · 0.5.15

使用 Windows x64、Windows PowerShell 5.1 和 .NET Framework 4.8。图形管理器需要 Windows 桌面环境。已包含 Node.js，无需安装 OpenSSL 或另配 SSH 服务。

## 安装与连接

1. 在 PowerShell 中用 `Get-FileHash .\CloudWork-Server-0.5.15-win-x64.zip -Algorithm SHA256` 核对同名 `.sha256`，完整解压到一个新目录。
2. 双击 `cloudwork-server\windows-server.cmd`。将「设备绑定 IPv4」改为本机可信局域网或组网地址，点击「安装并打开」。`0.0.0.0` 会监听所有 IPv4 网卡。只向可信来源放行设备端口 TCP 7576。
3. 在本机管理页创建接入密码。客户端连接 `wss://服务器地址:7576/device`，核对身份码后配对。管理端口默认仅本机 7575，管理链接包含凭据，不要转发。
4. 可从开始菜单再次打开 CloudWork Server。关闭窗口不等于停止服务。要停用请点击「停止服务」。登录启动为可选项，仅对当前用户生效。

## 数据和更新

管理器默认安装到 `%LOCALAPPDATA%\CloudWorkHub`，数据在 `data`。升级请打开新解压包中的 `windows-server.cmd`，点击「从此包升级」。切换前会停止服务并创建 `backup-*` 备份。回退会切换程序，不覆盖当前数据。妥善保管备份和证书。

如需免安装模式，在 PowerShell 设置 `$env:CW_DEVICE_BIND` 为本机 IPv4，再运行 `.\cloudwork-server.cmd`。控制台模式默认数据在 `%LOCALAPPDATA%\CloudWorkServer`，与管理器相互独立。不要让两个实例占用同一端口或共用数据。

设备之间的 USB 共享经服务端中继。服务端管理器不会在本机安装 USB 驱动。

## 从源码构建

使用 Node.js 24、npm 和 Python 3。将官方 `node-v24.22.3-win-x64.zip` 放入输入目录，运行 `python deploy/build-windows-server.py 输入目录`。生成的 ZIP 和 SHA-256 位于 `dist`。
