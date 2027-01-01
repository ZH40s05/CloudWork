# CloudWork 多平台试用指南

以下为候选构建的能力说明，不是正式版下载清单。**请在受信网络、普通用户、独立目录下试用。** 解压后运行，不要把服务端和客户端指向同一数据目录。不要把身份、接入密码或带密钥的管理链接发到工单里。

| 系统 | 服务端 | 客户端 | 平台差异 |
|---|---|---|---|
| Windows x64 | 双击 `windows-server.cmd` | 原有托盘、Flutter 界面和安装包 | PowerShell；管理器使用 Windows PowerShell 5.1、.NET Framework 4.8 |
| Linux x64 / arm64 | 解压后 `./cloudwork-server` | 图形包运行 `./install-linux.sh` 或 `./cloudwork-client` | `/bin/sh`，桌面功能需要登录会话。arm64 尚待实机 |
| macOS Apple 芯片 / Intel | 解压后 `./cloudwork-server` | 原生构建 `CloudWork.app` 或命令行包 | `/bin/sh`；未真机验证，无本机 USB/IP 或连续预览 |
| Android 13+ | 无 | 安装设备 APK 后由用户发起连接 | 应用 UID 命令、按需截图、前台手势，见 [手机接入](mobile-platforms.md) |

桌面包自带固定版本的 Node.js。管理页、接入密码、MCP、任务、SSH、监测和 USB 中继共用服务端。Unix 图形包有本机授权弹窗、登录启动开关和暂停/退出入口，升级时手工安装对应平台的新包，不使用 Windows 静默安装器。

## 独立浏览器控制（可选）

在主面板打开「操作浏览器」，首次使用进入[扩展配置与安装](browser.md)。该开关默认关闭，仅适用于签名长期配对，不跟随桌面权限开关。

## Windows 用户级管理器

解压 ZIP 后双击 `windows-server.cmd`。指定设备监听的本机 IPv4、设备与管理端口，选择「安装并打开」。管理链接只在本机浏览器打开；给设备的是设备地址，不是管理链接。未绑定指定网卡时，`0.0.0.0` 会监听全部 IPv4 接口，请在防火墙限制可信网络。默认安装在 `%LOCALAPPDATA%\CloudWorkHub`，数据在 `data`，与下面的免安装控制台入口独立。不要同时占用相同端口。

关闭管理器窗口不等于停止 Hub。需要时启用「切换登录启动」；这是用户会话中的后台进程，不是 SYSTEM 服务。升级从新包打开管理器，点击「从此包升级」。停止后将备份保存到 `backup-*`；回退切换程序版本，不覆盖当前身份。请保管备份，勿上传。命令行也可在该目录执行 `windows-server.cmd Status`、`Stop`、`Start`、`Upgrade`、`Rollback`。

## Linux 桌面客户端

需要 GTK 3、JSON-GLib、可用的 OpenGL 和登录用户的图形会话；无图形环境请使用 CLI 参数。解压后进入 `cloudwork-client`，执行 `./install-linux.sh`，或直接运行 `./cloudwork-client` 试用。安装程序只写入当前用户的 XDG 数据目录。新版本从新目录重复安装，保留上一版；旧进程先从窗口设置或托盘退出，再启动新版。`./install-linux.sh --rollback` 切换回上一版，手动从应用菜单启动。

添加服务器，逐组核对六组身份码，选择长期绑定或临时协助，再授权。可从设置开启登录启动；主动断开不会在下次启动时重新接入。X11 实时预览需系统 `ffmpeg`（x11grab、libx264）和 `xdotool`，完整控制时支持键鼠。无托盘的桌面会保留窗口入口。Wayland 按驱动与桌面授权决定可用操作，未启用 X11 视频路径。

## macOS 双端：权限与唤醒

Apple 芯片选 `darwin-arm64`，Intel 选 `darwin-x64`。服务端运行 `./cloudwork-server`，使用和其他桌面平台相同的管理页。仅用于中继时，不需要为服务端开放辅助功能或屏幕录制。要让这台 Mac 的桌面接受操作，请另行启动客户端并授权。

客户端在启动桌面驱动前检查可执行文件和签名，并预检当前宿主的「辅助功能」「屏幕录制」。图形版由 AppKit 查询；CLI 通过系统自带的 `osascript` 查询终端权限。只读预检不会请求权限、采集画面，也不能代替系统对驱动每次操作的判定。未指定桌面选项的 CLI 不依赖这些检查。

- 签名失败、授权不足或无法确认时，本次连接不提供桌面工具；不会因此放宽其他权限。先从可信来源核对包，再到「系统设置 → 隐私与安全性」检查实际使用的 App、终端或驱动。不要关闭 Gatekeeper。
- 图形宿主约每 5 秒复查权限，已开放桌面的 CLI 约每 15 秒复查。检测到撤权后立即停止桌面操作，支持刷新工具的连接保留其他通道；旧端无法刷新或刷新失败时断开。重新授权后需手动重连或重启客户端，不在原连接自动提权。
- AppKit 唤醒通知或 Unix 客户端检测到长时间停顿时，仅探测现有连接。5 秒未收到本次匹配响应则结束失效连接，仍按原重连策略处理：已绑定面板保留暂停状态，CLI 仅 `--restore` 重连，不恢复临时协助，不重放任务。

跨平台打包检查固定归档摘要、Node 架构、驱动应用标识和通用二进制架构；原生打包还要求系统 `codesign` 严格校验运行库与驱动，图形版另验宿主架构和本地签名。Linux 侧的结构检查、模拟权限和唤醒测试不等于 Mac 实机验证。可运行 `node --test tests/portable/session.test.mjs` 和 `python3 -B tests/portable/test_macos_runtime.py` 复核拒绝路径。

## 免安装控制台服务端

默认管理页和 MCP 仅在 `127.0.0.1:7575`；设备通道默认本机回环。跨机接入请绑定本机**实际**局域网或组网 IPv4，示例地址须替换：

```sh
# Linux / macOS
CW_DEVICE_BIND=192.168.10.20 ./cloudwork-server
```

```powershell
# Windows PowerShell
$env:CW_DEVICE_BIND='192.168.10.20'
.\cloudwork-server.cmd
```

只向可信来源开放设备端口 TCP 7576，不把管理端口暴露到公网。可用 `CW_WEB_PORT`、`CW_DEVICE_PORT` 指定两个不同端口；广播要求标准设备端口。非回环设备入口自动签发 TLS 证书，Linux 需要 OpenSSL，macOS 使用系统 `/usr/bin/openssl`。也可同时设置 `CW_CERT` 和 `CW_KEY`。自动签发失败不会降为明文。打开控制台打印的一次性管理地址，在「接入设备」查看服务器身份码并创建接入密码。不要在客户端填写管理地址。

Windows 数据默认在 `%LOCALAPPDATA%\CloudWorkServer`，Unix 默认在 `~/.cloudwork-server`。`CW_HOME` 可覆盖默认值。Windows 首次启动会创建仅当前用户访问的目录；如果已有目录向其他普通用户开放，程序会拒绝使用，不会自动改动其 ACL。不要删除 `device-tls` 或公钥标记。备份和迁移应包含完整数据目录。

## 补充：Linux 或 macOS 命令行客户端

在设备使用者的会话里运行。**允许终端意味着允许以当前用户执行任意命令**，只连接自己的可信服务器，不用 root。

```sh
./cloudwork-client 192.168.10.20         # 首次接入，核对身份码后输入密码
./cloudwork-client --restore             # 后续重连，断线退避，不重放任务
./cloudwork-client --restore --cua       # 开放后台桌面
./cloudwork-client --restore --foreground  # 开放完整桌面和输入
./cloudwork-client 192.168.10.20 --temporary  # 不存绑定，只把六位码交给可信管理员
```

单次运行任选一种；Ctrl+C 结束。可指定 `主机:端口` 或完整 `wss://主机:端口/device`。首次自动化接入可从机密环境注入 `CW_ENROLLMENT_PASSWORD`（启动后删除环境项），使用 `--trust-code` 提供从可信管理端取得的六组核对码；不要把密码放入参数。公有 CA 或本地显式信任的证书无需人工核对。身份变化时停止，先核实服务器，不尝试自动换绑。

数据目录默认 `~/.cloudwork-client`，可用 `CW_HOME` 单独指定，目录权限 700，身份文件 600。可在此目录放置 `tasks.json` 声明本机固定任务，重连时载入，临时协助不提供此功能。例如：

```json
{"who":{"program":"/usr/bin/id","args":["-un"],"cwd":"/","description":"当前账号"}}
```

本机参数规定本次会话可开的桌面和 USB 权限上限。管理端可缩小或恢复至上限；进程退出后再次启动以新的本机参数为准。任务只接收已声明的任务名，SSH 为单次非交互执行。监测读取 CPU、内存、卷和网卡，进程详情仅在管理页请求时采集，不读完整命令行。

- **桌面**：`CW_DRIVER` 可指定现有可执行程序，否则使用随包 Cua Driver。Linux 需在目标登录会话中启动，并具备对应 X11 或 Wayland、D-Bus 与辅助功能条件。Wayland 可能需要桌面门户授权；不自动安装扩展。macOS 需核对系统安全提示，并按实际需求授予辅助功能、屏幕录制；不要绕过 Gatekeeper。候选外层归档未做 Apple 公证。
- **USB**：Linux 需先由管理员部署随包 `usbip` 服务并授予当前用户套接字访问权；显式设置 `CW_USB_HELPER=/run/cloudwork-usbip/helper.sock`，按需增加 `--usb` 或 `--usb-receive`。Windows 服务端与普通客户端共用原生 USB 组件和默认管道；需要本机授权并检查组件就绪状态，不自动安装内核驱动。macOS 服务端可中继，不声明本机 USB 收发。
- **macOS 首验**：在两种物理架构上分别检查归档 SHA-256、系统对运行库和驱动的签名判定、签发与续签、公钥固定、网络权限、重连与临时到期；再测锁屏、辅助功能和录屏拒绝/允许/撤回、D-Bus 以外的原生驱动路径、监测和休眠恢复。结构检查不能代替这些试验。
