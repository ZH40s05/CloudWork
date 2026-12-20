# CloudWork

在 MCP 客户端里选一台已配对的电脑，通过 OpenSSH 执行后台命令、运行它提供的项目任务，或通过 [Cua Driver](https://github.com/trycua/cua/tree/main/libs/cua-driver) 观察和操作窗口。服务端负责设备目录、会话选机和请求转发。

## 运行保障

管理页显示在线设备的版本（旧客户端可能不提供）、本次连接时长与心跳，页面可见时每 20 秒刷新。托盘与设备进程异常退出后互相恢复，连续失败时停止重启；主动退出不恢复，暂停不会自动解除。

Windows 0.3.5 的普通安装、升级与卸载不启动 USB 助手，不安装、移除或重绑驱动；即使登录时已开启 USB 也不会自动补装。组件维护见下文。开发版变更和验收门槛见[安全与稳定性审计](deploy/SAFETY-0.3.5.md)。

静默升级保留完整原目录。安装失败、新进程 45 秒内未就绪、或就绪后 3 秒内退出时尝试回退。备份位于 `%LOCALAPPDATA%\CloudWork\backups`，不自动删除；旧版遗留的 `data\updates` 也可能含用户文件。核实新版、配对及文件后再人工清理。已启动的操作不能撤回，撤权后的桌面结果会丢弃，不自动重放。

## 选择安装包

从[发行页](https://github.com/ZH40s05/CloudWork/releases)下载，解压或安装前核对 SHA-256。Windows 安装器尚未签名。新版托盘启动后在后台匿名查询 GitHub 最新正式版，成功后 24 小时内不再自动查询。默认定时检查只提醒。手动点「检查更新」发现更高正式版就直接下载、校验并静默安装，不再打开浏览器；同版、开发版高于正式版或检查失败只提示结果，不降级。在主面板「更多」或托盘右键菜单勾选「自动静默更新」后会立即检查，此后按相同周期检查。仅从官方 GitHub 正式发行下载 Windows x64 安装包，核对 GitHub API 返回的大小与 SHA-256。定时升级等待至少一分钟空闲；手动升级不等这一分钟。两者均等待远程操作结束且不在暂停或重连中，安装时连接会短暂中断。取消勾选可阻止尚未启动的定时安装；校验失败不执行。

| 位置 | 安装包 | 操作 |
| --- | --- | --- |
| Linux x64 服务器 | `CloudWork-Server-*-linux-x64.tar.gz` | 解压后进入 `cloudwork-server` 目录，执行 `./cloudwork-server` |
| 被操作的 Windows x64 电脑 | `CloudWork-Client-*-win-x64.exe` | 安装后从开始菜单启动托盘，双击配对 |

服务端自带 Node.js 24.22.3，集中管理设备并提供 MCP。客户端在 Windows 登录用户的桌面运行 [Cua Driver 0.59.3](https://github.com/trycua/cua/tree/main/libs/cua-driver) 或本地固定任务。

### 第一次连接

1. 按[服务端部署说明](deploy/START.md)配置可信 TLS 证书并启动 Linux Server。管理和 MCP 入口只监听服务器本机。
2. 在 Windows 托盘双击图标，选择发现的服务或手填 `wss://服务器域名:7576/device`，确认服务器可信后点击「连接」，即允许终端命令。桌面操作按本机开关授权。
3. 刷新管理页，签发统一令牌。在服务端本机的 MCP 客户端配置 Streamable HTTP 地址 `http://127.0.0.1:7575/mcp` 和 `Authorization: Bearer <令牌>`。
4. 连接期间无需逐次确认。右键托盘可暂停接收新操作、恢复或断开。已经发出的操作可能仍会完成。

### 权限设置

管理页「权限设置」包括远程访问（总开关）、CUA 和 USB。原有的本机预配置命令受总开关控制，保留旧版显式禁用设置。USB/IP 默认关闭，打开后设备才可参与 USB/IP 流转；有效能力取服务端许可、本机开关和端点实际提供能力的交集。关闭总开关不会断开设备或取消自启，但会从统一令牌的设备列表隐藏，并阻止已有会话及单机令牌继续调用。开关按设备 ID 保存，重连后保留，重新开启不改变各通道选择。已经发送的操作不会被撤回。

### 服务器名称

在本机管理页点击「设置服务器名称」，可输入最多 40 个字符，保存后立即同步在线客户端。清空保存恢复自动命名：通过 Tailnet 连接时优先显示节点短名，取不到时显示主机名。管理页设备列表也按连接地址匹配节点名，手动名称优先。已配对客户端离线时使用上次同步的名称。开启局域网广播时，名称也会出现在附近列表，请勿填写敏感信息。通过 Tailscale 标签发现的服务器首次连接前显示节点短名，地址仍使用完整 DNS 名。名称只用于显示，不改变证书、连接地址或配对。

### Windows 托盘与升级

点击首页服务器卡片，查看「已配对」和「附近」列表，或手动添加。菜单中的「解除配对」仅在断开后出现。也可输入 IP、主机名或 `主机:端口`，短地址默认使用加密连接和 7576 端口。选服页按 Enter 添加、Esc 返回；拖动页头可移动窗口，右上角「−」最小化至任务栏，「×」或首页 Esc 收起到托盘，不会断开连接。在线时主按钮用于暂停或恢复接收；「断开连接」会取消登录自启。再次从开始菜单启动可唤回面板。

点击当前服务器进入列表，即使在线或重连中也可点「移除」断开连接、取消登录自启并删除本机配对，不删除长期身份或服务端记录。切换服务器时，原服务器的名称和地址会进入「配对历史」（最近 12 条，不保存令牌）。可逐条删除历史，或选择后重新连接。USB/IP 需要源端点有导出服务、目标端点有导入驱动；同一设备同一时刻只能属于一个租约，断开后由 CloudWork 回收。

桌面权限保存在本机，升级保留原 CUA 选择，「允许前台操作」默认关闭。新版双端在线切换桌面权限不重连终端，暂停时切换不会恢复接收。

| CUA 桌面控制 | 允许前台操作 | 效果 |
|---|---|---|
| 关闭 | 不可用 | 不加载桌面驱动，不提供窗口列表、截图或键鼠操作；终端和已配置任务仍可用。 |
| 开启 | 关闭 | 允许窗口截图、缩放、状态验证、后台菜单和指南，输入限窗口后台投递，不自动切换前台。显式前台或全局桌面输入会在执行首步前拒绝整批。应用仍可能弹窗或修改当前窗口。 |
| 开启 | 开启 | 还可按请求全屏截图、启动应用、调整和激活窗口、使用前台输入或在后台投递失败时按请求回退。 |

Windows 托盘按实际调用自动显示穿透鼠标的屏幕边框，不需要模型开关。青绿色表示后台运行，可用其他窗口，避免改动目标内容；蓝色表示目标正在前台、可能激活窗口或无法确认目标，请暂勿操作。操作期间切换目标窗口会重新判色。调用完成后短暂保留（青绿约 0.65 秒、蓝色约 1.8 秒），检测到断线立即清除。无边框表示当前没有检测到占用，不代表整个会话结束；思考期间下一批操作仍可能到来。项目任务按后台处理，不追踪其子进程。

全桌面读取 `get_desktop_state` 首选 Windows Graphics Capture 的 `IDisplayGraphicsCaptureSession.SetWindowExclusionList`。仅排除主屏上的本托盘提示窗，读取达到配置序号的帧；本机提示与其他捕获会话不受该列表影响。不申请关闭系统的录屏指示。截图进程只通过管道返回 PNG，不写截图文件。上游驱动仍执行一次，负责权限、捕获 ID 和坐标变换；仅在成功且主屏和图片尺寸匹配时替换图像，不拼接不同帧。两次取帧有时间差，动态内容可能不同；元数据不符时以原驱动结果为准。

是否支持以显示器捕获会话实际返回的接口为准，不看版本号或 WinMD 声明。不支持时本次工作进程不再探测；读取失败、超时、组件缺失或指定输出文件时静默沿用原路径。临时故障退避 60 秒。旧路径在 Windows 10 2004 起临时排除捕获，调用结束恢复，异常拖延约 2 秒后恢复；本地仍可见，远程监看可能闪动。

灰色表示未连接，蓝色连接中，绿色在线，橙色已暂停。双击图标随时打开主面板，关闭面板不影响托盘连接。右键可暂停、恢复、断开、清除本机配对、桌面自检和检查更新。首次主动连接成功后启用无人值守，当前 Windows 用户登录时启动托盘并自动连接。断线后按 1 至 30 秒退避重试；临时暂停在断线重连后保留，退出本次运行后不保留。选择「断开连接」停止重试并取消登录启动。暂停阻止新请求，已派发动作可能仍在执行。

已有配对时可显式运行 `CloudWork.exe --connect-cua`，用当前用户启动托盘并连接已绑定的服务器，沿用本机保存的桌面权限。成功后同样启用无人值守。私有证书与 Linux 用户服务见[部署说明](deploy/START.md)。

安装仅支持默认目录 `%LOCALAPPDATA%\Programs\CloudWork`，先在同卷临时目录完整解包，再检查已注册旧版、托盘与文件占用。手动升级会在 `backups` 留下 `.tmp.previous` 目录。升级前解除暂停、结束操作并预留整份安装空间。只有旧托盘确认在线且自启命令匹配时才自动重连；不支持确认的旧版请手动连接。旧客户端发起的首次静默升级仍使用旧守护。手动安装、目录占用或断电不能保证自动回退。配对与 `tasks.json` 在 `%LOCALAPPDATA%\CloudWork\data\device`，卸载保留数据。

旧版的 `local-hub`、`hub` 和 `local-device` 数据留在原处。迁移时先停旧程序，备份所需的服务端目录，再用 `CW_HOME` 指向该服务目录启动独立 Server。旧本机试用身份与远程身份分开保存；如要继续使用本机试用，重新添加这台电脑即可。

## 维护与构建

- `server/`：HTTP 管理页、MCP 会话、设备接入和广播。
- `packages/protocol/`：工具策略与发现协议。`packages/client-core/`：配对、任务、驱动和设备发现。
- `clients/flutter/`：Flutter 主面板、服务器选择和权限控制。仅通过 `cloudwork/panel` JSON 消息与宿主通信，不接触设备私钥和远程动作。
- `clients/windows/`：Windows 宿主、按需创建的 Flutter 视图、原生托盘、进程通信、桌面自检与 NSIS 安装定义。
- `deploy/`：Linux 服务端与 Windows 客户端构建脚本、部署说明。

在 Linux 上准备 Python 3、npm。下载 [Node.js 24.22.3 Linux x64](https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-x64.tar.xz)，保留原文件名，运行 `python3 deploy/build-server.py <下载目录>` 生成服务端和校验文件。Windows 客户端封装另需 NSIS 3。

在 Windows 使用 Flutter 3.50.3 x64，运行 `clients/flutter/build.ps1` 生成 `clients/flutter/build/runtime`（签名和 ABI 与该版本引擎匹配）。在 `clients/windows` 目录编译托盘：

```powershell
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll /out:CloudWork.exe Tray.cs
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ /r:System.Windows.Forms.dll /r:System.Drawing.dll /out:CloudWorkProbe.exe DesktopProbe.cs
.\build-capture.ps1
```

在带有 `IDisplayGraphicsCaptureSession` 系统元数据的 Windows x64 主机编译捕获程序。将三个同目录编译产物（`CloudWork.exe`、`CloudWorkProbe.exe` 和 `CloudWorkCapture.exe`）、上述 runtime 目录、[Node Windows x64 ZIP](https://nodejs.org/dist/v24.22.3/node-v24.22.3-win-x64.zip) 和 [Cua Driver Windows x64 ZIP](https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.59.3/cua-driver-rs-0.59.3-windows-x86_64.zip) 传至构建机，执行 `python3 deploy/build-client.py node.zip driver.zip CloudWork.exe clients/flutter/build/runtime`。试用包可追加第五个参数指定服务器 PEM，构建机使用 OpenSSL 仅导出公开证书。短名与证书唯一 DNS 名的首段相符时，使用完整域名建立 WSS 并校验证书；其他服务器不会使用这份证书。

源码仓库不分发第三方驱动和安装器。纯源码测试会跳过未构建的助手；发布前在构建机运行 `CW_REQUIRE_USB_BUILD=1 npm test` 强制检查真实载荷。构建 Windows 客户端前，按 `clients/windows/vendor/usbip/` 下两个项目的 `SOURCE.txt` 核对上游版本、签名与 SHA-256，离线提取清单内的七个文件到对应 `driver/` 子目录，无需安装或加载驱动。第三方许可证只适用于相应组件，分发二进制前须另行核实对应源码提供义务。

客户端封装还包含 CloudWork 自有的 USB/IP 实现：先在 Windows 运行 `clients/windows/build-helper.ps1`，它把 `UsbHelper.cs`、`UsbExport.cs`、`UsbCapture.cs`、`UsbImport.cs` 编译为应用内特权助手，并按七个经审阅的签名驱动生成源码绑定清单。助手直接调用 Windows SetupAPI、VBoxUSB 和 usbip-win2 VHCI IOCTL，不启动 usbip/usbipd 子进程；打包脚本校验源码、助手和驱动 SHA-256，只带设备专用 UDE/VBoxUSB 驱动，明确排除 USB3 root-hub filter、MSI、PowerShell 扩展和其他独立安装器。授权后由助手按租约自动捕获支持的设备。

## 源码启动

服务端与设备端均需 Node.js 24.2+。在两端分别运行 `npm ci --ignore-scripts`，将 `CW_HOME` 指向各自用户的私有数据目录（开发默认值 `.cloudwork`）。配对凭据、任务配置和 TLS 私钥应保存在仓库外。

1. **服务端**：跨机使用时，设置 `CW_CERT` 和 `CW_KEY` 为受信任的证书链和私钥路径，然后运行 `npm start`。打开终端显示的管理链接，链接含本次启动的管理密钥。
2. **设备端**：运行 `npm run device`，按编号选择服务器，或手动填写 `wss://主机名:7576/device`。需要桌面操作时，先确认当前交互用户可以运行 `cua-driver mcp`，改用 `npm run device -- --cua`（仅后台），需要前台操作再加 `--foreground`。
3. **主动连接**：选择服务器或输入地址后点击「连接」，服务器签发设备凭据。公网、局域网和 Tailscale 使用相同流程。之后仅用已保存的身份重连，撤销后不会自动重新注册。
4. **客户端**：点「签发统一令牌」，在 MCP 客户端配置 Streamable HTTP 地址 `http://127.0.0.1:7575/mcp`，请求头为 `Authorization: Bearer <令牌>`。统一令牌覆盖已配对设备，重启后有效，重签会注销原令牌和会话。

## 服务发现

| 场景 | 配置 |
| --- | --- |
| 局域网 | 服务端设置 `CW_PUBLIC_URL=wss://主机名:7576/device`，通过 mDNS 发布 `_cloudwork._tcp`。主机名需能在设备端解析并匹配证书。 |
| Tailnet | 为服务器配置 `tag:cloudwork`。设备从本地 `tailscale status --json` 读取带该标签的在线节点，使用 MagicDNS 全名。 |
| 手动连接 | 在设备启动参数中指定地址，例如 `npm run device -- wss://work.example.org:7576/device`。 |
| 回环开发 | 省略 TLS 变量和广播地址，设备使用 `ws://127.0.0.1:7576/device`。 |

发现结果仅供选择，不影响手动输入地址。跨机连接使用 WSS，默认设备端口为 7576；配置 TLS 后默认监听所有 IPv4 接口，可通过 `CW_DEVICE_BIND` 指定地址。任何能访问设备端口的客户端均可登记自己的设备，不会因此获得管理权限、MCP 令牌或其他设备的访问权。按需配置网络可达范围。默认管理和 MCP 仅监听回环。设置 `CW_ADMIN_BIND` 后可通过独立的 Tailnet HTTPS 管理页使用密码登录，Cookie 保存 30 天；MCP 不对外开放。详见[部署说明](deploy/START.md)。

## 在会话中选电脑

先调用 `devices`，再把设备 ID 传给 `select_device`。统一令牌的 `tools/list` 在选机前后保持一致，不需要刷新。请以选机结果中的 `tools` 和 `tasks` 判断实际可用能力和任务，列出不代表授权。服务端每次执行都重新校验。选机范围是一个 MCP 会话；需要聊天隔离时，客户端应为各聊天建立独立连接。会话空闲 30 分钟后过期。同一配对设备重连后，仍有效的 MCP 会话沿用选机；服务器重启或会话过期后需重新选机。

也可使用「单机令牌」直连指定电脑。单机令牌在重签、设备撤销或服务重启后失效。

### OpenSSH 后台命令

Linux 服务器需安装 `/usr/bin/ssh`（Debian/Ubuntu 的 `openssh-client`）。**连接到可信服务器即授权该服务器以当前用户身份执行任意终端命令，无需单独打开 SSH 或逐条确认。** 此规则也适用于新版客户端升级后恢复的加密连接。只有通过设备签名验证的 WSS 连接才提供 SSH；本机明文调试连接不提供。CUA 权限只限制桌面驱动，不是终端沙箱。

重新选机后调用 `ssh_exec`，例如 `{"command":"Get-PnpDevice -PresentOnly -Class Ports | Select-Object FriendlyName,Status | ConvertTo-Json -Compress","timeoutMs":10000}`。命令以非交互 Windows PowerShell 运行，工作目录为用户主目录，不保留上次的变量或目录。每台设备同时执行一条 SSH 命令，与 CUA 独立。返回 `exitCode`、`stdout`、`stderr`、`timedOut`、`truncated`；标准输出和错误各保留前 32 KiB，默认 30 秒，可设 1–60 秒。暂停、断线或服务端停用远程访问将中断通道并尝试停止命令，不能撤销已产生的副作用，不要自动重放。

Linux 端调用系统 OpenSSH，通过一次性本机回环端口桥接到现有设备连接。Windows 端使用 ssh2 在内存中接受一次 exec，由配对通道交换临时 Ed25519 公钥，严格核验主机密钥。无需 Windows OpenSSH Server、系统账号配置或新防火墙规则。不提供交互终端、SFTP 或端口转发。

### USB/IP（开发版）

统一 MCP 令牌可直接调用 `usb_devices`，无需先选机。`usb_move` 指定 `source`、`target` 和源设备 `busid`；Linux 服务端自身的 ID 为 `server`。对已由管理员共享的设备，传 `bind:false`，避免更改源端共享状态。使用返回的 `leaseId` 调用 `usb_release`，等两端确认清理再复用设备。

配对端须在管理页和本机均开启 USB；本机面板另有「允许接受远端设备」开关，关闭时仍可共享本机设备，但不会成为 USB/IP 导入目标。暂停、撤权和断开停止中继并尝试回收原生资源。命令行客户端可显式传 `--usb` 和 `--usb-receive`；服务器本机须设置 `CW_USB=1` 才启用。源与目标须分别支持导出和导入，并升级到支持租约清理的版本。出现清理错误应先检查系统状态，不要自动重试。

**Windows**：CloudWork 自有进程内助手 `CloudWorkUsbHelper.exe`（由 `UsbHelper.cs`、`UsbExport.cs`、`UsbCapture.cs`、`UsbImport.cs` 编译）与 7 个设备专用签名驱动（`usbip2_ude.{cat,inf,sys}`、`VBoxUSB.{cat,inf,sys}`、`VBoxUSBMon.sys`）随包分发，**不包含 `usbip2_filter.*` 全局 USB 3.0 根集线器过滤器**，运行期不从网络下载或另行安装 USB/IP。

**0.3.5 本机维护**：托盘右键 → USB 组件 → 检查助手和接收主控。首次使用若缺少助手，先确认无租约并断开客户端，再选择「安装或修复助手…」。本机二次确认后才请求管理员授权，暂存 VBoxUSB 导出包并部署独立服务。不改 USB 权限；安装后仍需按需打开本机和服务端开关。开关只代表许可，不能证明硬件就绪。

安装程序不再创建或绑定新的接收控制器。仅在已有可用 VHCI 时才能接收；配对、恢复、列设备和实际导入前复核。缺少主控不妨碍导出或桌面/SSH。助手通过受 ACL 控制的本机命名管道工作，不通过 MCP 提供维护动作。旧版本服务不会因客户端升级被替换。若不再使用该组件，先断开，在**卸载客户端前**单独选择「移除助手…」；只移除匹配服务、受保护的助手与清单匹配文件，保留日志、既有设备、第三方驱动及系统驱动仓库。客户端卸载保留独立服务及用户数据。

#### Windows USB/IP 实机验收（2026-12-20，开发版 0.3.3）

**Agent 可直接操作，无需单独的捕获程序或桌面交互。** 首次安装须有管理员部署的助手和配套驱动；流转不会替用户开启 USB 或接收权限。

1. 调用 `usb_devices`，确认目标 `canImport:true`、源端设备身份和 `busid`。先关闭源端正在使用该设备的应用；接管期间源端所有接口都会断开。
2. 调用 `usb_move({source, target, busid})`（默认 `bind:true`）。助手只在收到匹配的导入请求后才操作端口。`bind:false` 只接受现成 VBoxUSB 存根，普通设备直接拒绝。
3. 保存返回的 `leaseId`，在目标检查在线接口并执行任务。无论任务成败，都在 `finally` 中调用 `usb_release({leaseId})`，再用 `usb_devices` 核对租约清空、源设备已归还。`attached` 只表示挂接成功，不等于设备可读写。

**实测**：源端 的 ESP32（`2-5`、`303A:1001`）从普通 COM4 状态自动交给 VM。复合设备、MI_00（COM3）和 MI_02（WinUSB）均在线。验证了 `bind:false` 拒绝、释放后立即重新申请和目标客户端断线后的自动归还。三端升级后复测：VM 的 COM3 在 115200 下写入 2 字节、读取 45 字节，虚拟设备不再作为源端列出，释放后源端 恢复 COM4。

- 前期使用独立捕获工具时，虚拟 Hub 已读到 `bcdDevice=0101`、配置 1、5 条开放管道。串口在同一租约中重开曾超时，未验证逐字节回显或持续吞吐。
- 源端管道独立验证：`GET_DESCRIPTOR` 收到 48 字节头及 18 字节描述符，`SET_CONFIGURATION` 成功。`0x82` 是 CDC 中断 IN，不是 HID；挂起期间控制请求仍能完成，按序号取消返回 `-104`，再次控制传输成功。未观察到中断通知数据；MI_02 在线不代表完成 JTAG 调试。ESP32 没有 ISO 端点，ISO 仅审查分批（每批最多 8 包）、偏移、短包与错误计数，未做等时实测。

**故障与修复**

- 前一构建 `2eeaa24a6c33560fdcf352d87c9cfb0028efa55267628e1d85a7a0ea56b7aee7` 已补齐 SetupAPI 接口结构 `cbSize`、改用 Unicode 接口详情和属性并保留实际打开路径；VHCI 查询使用 present 标志 0。它仍将 48 字节的 USB/IP 回复头写成 40 字节，导致接收方等待或吞入载荷；导入描述也误用了 `80EE:CAFE` 存根和固定速率。现从父 Hub 查询真实描述、配置、接口数与速度，并用总线端口标识协议路径。多项修复一并验证，未将单个字段认定为唯一根因。
- 命名管道及 VBoxUSB 使用重叠 I/O，各端点分方向有序并行，限制在途请求和字节数。断流可触发 VHCI 先行拔出：只在 Win32 1167 且复查槽位为空时视为已释放，下次挂接前清除空槽旧记录，不按槽号盲重试，也不接管其他端点。

**捕获边界与现场**

- 自动捕获仅限系统 USB 主控制器下的串口和 WinUSB 白名单；复合设备的每个已枚举子接口都要通过检查。不接管常规键鼠、存储、网卡和虚拟总线导入设备。遇到相同 VID/PID、相同端口号造成的跨 Hub 歧义时拒绝接管。
- 助手按需启动经摘要校验的 VBoxUSBMon，以 VID/PID、修订号、端口定向捕获；循环前复核设备实例，循环后复核父 Hub 和真实描述。监视句柄跟随导出管道，不再使用实验工具的 1200 秒定时器。
- 释放时关闭句柄、等待原实例重现；最后一个捕获结束后撤销自身临时服务变更。新版客户端通过第二条命名管道查询本次导出的清理回执；旧客户端没有此确认，需同步升级。若助手被强杀、设备已拔走或等待超时，应检查 PnP 与驱动服务状态，不要盲重试。
- 验收环境已有旧版过滤器，不能据此推断无过滤器环境下的兼容性。测试结束后已恢复接收权限并清空租约。

**历史构建（仅 0.3.3，不代表当前部署）**

两端应用副本、受保护服务副本及 Linux 开发包 `windows-usb/` 内助手 SHA-256 均为 `6c2c2c248a704cc0d1db0ab13f5e2f2228a560cb66ad5b1800c85e0b7cd8b64d`。清单绑定 6 项构建输入、助手及 7 个驱动。`python3 deploy/build-server.py dist/build-inputs --windows-usb` 显式附带 Windows 载荷，Linux 不执行该助手；不传开关仍为纯 Linux 包。两种打包路径复用同一清单校验器。Windows PowerShell 5.1 在参数绑定后解析默认目录。

旧版直接执行助手安装的指令不再适用；请勿在现有设备使用历史产物尝试创建接收控制器。

**Linux 服务端本机**：特权命令经 `/run/cloudwork-usbip/helper.sock` 的 root 助手执行。CloudWork 发布包随带 helper、systemd unit 和验证脚本；部署阶段由管理员把这些应用组件注册到系统，运行期不下载或安装第三方 USB/IP。助手不可用时本机端点会报告命令失败，不会自行提权；导出服务仅在明确配置且有防火墙保护时启动，默认不监听外部网络。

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

开启 `--cua` 后按实际驱动能力提供 `list_apps`、`list_windows`、`get_window_state`、`run_steps`、`get_desktop_state`、`launch_app`、`bring_to_front`、`verify_state`、`get_guide`、`zoom`、`set_window_frame` 和 `invoke_menu`。默认优先用窗口级操作；全屏、启动、激活和调整窗口需允许前台。菜单未开启前台权限时仅后台投递。`zoom` 前对目标窗口读取带截图的状态；`verify_state` 的 `unknown` 不表示成功。`get_guide` 来自原版，提及的工具不一定已开放，以选机返回的目录为准。

兼容原版 `{tool,args}`、`{tool,...参数}`、`{click:{...}}`、独立 `wait_for` / `expect` 和步骤级 `timeout_ms`。每批最多 64 步，新端协商后 `run_steps` 和 `verify_state` 参数 JSON 最多 65536 个 UTF-16 码元，旧端仍为 8192。新端的设备响应帧超过 12 MiB 会返回小错误包；动作可能已执行，先观察，不重放。不混用多种动作写法；后台模式先检查整批再投递。旧端可接收转换后的动作，独立检查和步骤超时需同步升级客户端，不支持时整批拒绝。

统一 MCP 使用 POST 返回结果，不提供独立 GET 事件流。正常停机只交接未过期会话的带密钥指纹和绝对到期时间（空闲 30 分钟），启动后一次性读取消费。每次调用仍验证当前令牌；不会保存选中设备、输入或未完成的动作。重启后可直接 `devices` 和 `select_device`，设备离线时需等其重新上线。过期、异常退出、无法读取交接记录或首次升级自不支持交接的版本时，旧会话返回 404，需重新初始化并选机；若操作结果未知，先观察，不自动重放。

维护：统一目录的 CUA 定义取自固定的 Windows Cua Driver 0.59.3 `tools/list`。升级驱动时同步更新 `server/cua-0.59.3.json`、服务端导入和打包清单，只保留白名单工具的名称、说明与输入模式，按原版保留参数与返回格式。

项目任务与 CUA 各有一个执行位。连接后两类请求可以直接并行执行。输入 `Ctrl+C` 断开；只有管理页「删除设备」会移除服务端记录并断开连接。

### 设备身份与配对

- 解除配对或切换服务器只清除本机当前配对。设备目录里的 `identity.pem` 是独立的 Ed25519 长期私钥，不随解绑清除，不要复制给其他设备。更换网卡、IP、主机名不改变身份。
- 在同一服务器主动重新连接时，服务器验证签名，更新配对凭据并复用原设备 ID、名称、备注及关联授权。删除服务器记录后旧凭据不能自动重建记录；再次主动配对会产生新 ID。
- 先升级服务端，再升级客户端。旧设备需带原配对成功连接一次以绑定长期密钥，之后再解除配对。已丢失原凭据的历史记录不会按名称或 MAC 自动合并。清空设备数据目录会产生新身份。

## 故障与验证

- 设备显示「仅配对」：检查本机任务配置或启动参数 `--cua`。
- 连接中断或 90 秒未收到回执：先在设备上确认执行结果。已发出的动作可能仍在执行，桥接层不会自动重放。
- 驱动报告 `running in Windows Session 0`：在已登录用户的桌面终端启动带 `--cua` 的设备端。SSH 连接可用于项目任务。
- `npm test` 需要 OpenSSL 3。自动测试覆盖模拟发现、回环 WSS、MCP 会话、任务回执和模拟驱动。

### 桌面任务回归（仅开发测试机）

两端均将 `CW_LAB_PROBE` 设置为目标 Windows 机器上的 `CloudWorkProbe.exe` 完整路径。使用独立 GUI 探针，不通过控制台启动测试窗。托盘自检也使用该探针，原有命令行结果窗口保持可见。

在源码目录用 Node.js 24 运行。此测试会启动两个窗口，移动、激活和遮挡自检窗，输入中英文，读取 UIA 状态、局部截图和焦点标志，调用原生保存菜单，在模态框确认。测试程序将文本写入独立临时文件，改名后从磁盘计算 SHA-256；回读不符或验证为 unknown 均判失败。成功约 2.5 秒后关闭，未完成时 45 秒超时清理。不要在有人工作的桌面运行。

- Windows 原版：将 `CW_DRIVER` 指向固定版本 `cua-driver.exe`，运行 `node clients/windows/desktop-lab.mjs`。
- Linux 经 CloudWork：用现有安全环境注入 `CW_LAB_TOKEN`（统一令牌）和 `CW_LAB_DEVICE`（开发 VM 的配对 ID），同一命令走本机 7575 MCP；需在测试机开启桌面、前台和 SSH（只读审计进程）。不要把令牌写入脚本或提交。
- 两端可加 `--screen` 校验全屏截图（缩至 320，不落盘）；`--nested` 单独诊断 File → Save 多级菜单。0.59.3 在本测试窗可能报告找不到菜单项；不做像素回退或重放。
- `--long` 输入 9600 字附加文本。长值的 UIA 全文匹配可能失败，先验本轮标记，再以磁盘全文摘要判定。
- 调用前后对比本会话的探针、conhost、OpenConsole、Windows Terminal 进程和终端窗口。新增残留记为失败，不自动关窗；并发打开终端也可能触发。
- 每轮输出 JSON，含结果、工具调用次数、总耗时及各次耗时（毫秒，不含连接、选机和外围残留审计）。两条路径用同一台机器、同一组开关分别运行，按成功轮数对比，轮询次数可不同。

这是一组可重复的 WinForms 基线，不替代记事本、资源管理器、Electron、Flutter、多 DPI 及高权限窗口的专项测试。

### MCP 正常重启复验（2026-12-20，Linux 开发服务）

只关闭独立事件流时，首次 `devices` 恢复，但同轮 `select_device` 仍报 `unknown tool`。启用会话交接后，连续两次服务重启都在第一轮完成 `devices → select_device → list_windows`，三次调用合计分别为 82 和 91 ms。两次均未继承上次选机，第二次另验 SSH 和 VM 权限摘要。此结果不覆盖强制杀进程或调用时服务尚未监听。

### GUI 探针与实际应用验收（2026-12-20，开发 VM）

- 独立 GUI 的托盘自检读回通过。`--long --screen` 原版 22 次、4870 ms，经 CloudWork 21 次、5130 ms；另跑远程普通输入 20 次、7147 ms。三轮终端窗口与进程差集均为空。样本仅用于验证，不作为性能对比。
- Windows 11 记事本单独临时文档：经 `set_value` 和分步菜单保存，9616 字符独立读盘一致。LTspice 26：批处理仿真 6 V、1 kΩ/2 kΩ 分压电路测得 4 V；另用 GUI 打开临时网表，读取菜单及截图，关闭子窗和主窗。CloudWork Flutter 面板：识别实际按钮「收起到托盘」并验证窗口消失、连接保留。
- VM 原生截图 1440×900。12 MiB 超限由合成数据覆盖，不代表多显示器实测。工作进程退出和服务重启后均只剩一份驱动。服务重启后调用方第一次发现仍报 `unknown tool`，下一次恢复且须重选设备；没有改动调用方或重放输入。

### 旧版 PowerShell 探针对照（2026-12-20，Cua Driver 0.59.3）

同一台 VM 开启 `--screen` 运行三组。原版通过 3/3（5346、7713、8705 ms），经 CloudWork 通过 3/3（7348、8031、8672 ms），每轮 21–22 次调用。远程数据含调用方工具封装，样本不足以推断固定延迟。

单独开启 `--nested` 时，两条路径的 `invoke_menu` 都报 `menu path segment 1 was not found`。实际 Windows 11 记事本也出现两级路径失败，后台 `Ctrl+S` 被拒；改用 `run_steps` 按菜单项名称展开「文件」，观察到「保存」后再点，临时文档中英文内容经独立磁盘读回一致。`set_value` 后标签仍可能显示「未修改」，不能凭它判断已落盘。没有把这些动作做成自动回退。

### Windows VM 验收（2026-12-17，`4beb9d0`）

Windows 上使用 Node.js 24.14.1，11 项测试通过。另用临时证书通过 Tailnet 的指定地址建立 WSS 连接，经统一 MCP 选机后执行固定任务 `node --version`，返回 `v24.14.1`、退出码 0。撤销后设备清单为空。

交互桌面内，CloudWork 通过 stdio 连接 Cua Driver 0.59.3，读取到 `list_apps`、`list_windows`、`get_window_state` 和 `run_steps`。0.1.0 试装时，已通过 `run_steps` 向自检窗口定向写入随机值并由窗口独立读回。跨机桌面批次、焦点干扰、自动发现及 Token 开销待实测。

上游：[trycua/cua](https://github.com/trycua/cua) · [MCP 接口](https://github.com/trycua/cua/blob/main/libs/cua-driver/docs/mcp-protocol-and-skills.md) · [历史独立驱动验证基线 0.59.3](https://github.com/trycua/cua/tree/6c4c7f9142908546eec47428e0b6878ab5a61667/libs/cua-driver)。
