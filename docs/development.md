# CloudWork 开发与构建

[返回首页](../README.md) · [使用指南](guide.md) · [源码启动](#源码启动) · [维护与构建](#维护与构建)

以下命令以仓库根目录为基准，另有说明的除外。

## 源码启动

服务端与设备端均需 Node.js 24.2+。在两端分别运行 `npm ci --ignore-scripts`，将 `CW_HOME` 指向各自用户的私有数据目录（开发默认值 `.cloudwork`）。配对凭据、任务配置和 TLS 私钥应保存在仓库外。

1. **服务端**：在 `CW_DEVICE_BIND` 中指定局域网或尾网 IPv4，使用 `npm start`。默认自动生成设备证书；可用 `CW_CERT` 和 `CW_KEY` 显式指定证书链和密钥。终端显示的管理链接含本次启动的管理密钥。Windows 可在管理页核对公钥，以下命令行客户端仍需配置可信证书。
2. **设备端首次绑定**：由管理员创建接入密码，通过安全的进程环境注入 `CW_ENROLLMENT_PASSWORD`，运行 `npm run device` 选择服务器，或直接指定地址。不要将密码写入仓库、命令行参数、常驻服务配置或共享模板。已有绑定不需该变量。
3. **桌面操作**：先确认当前交互用户可以运行 `cua-driver mcp`，改用 `npm run device -- --cua`（仅后台），需要前台操作再加 `--foreground`。
4. **客户端**：点「签发统一令牌」，在 MCP 客户端配置 Streamable HTTP 地址 `http://127.0.0.1:7575/mcp`，请求头为 `Authorization: Bearer <令牌>`。统一令牌覆盖已配对设备，重启后有效，重签会注销原令牌和会话。

例如，在可信 Bash 终端中只为本次设备进程传入接入密码（地址为示例）：

```bash
(
  read -rs -p "设备接入密码：" password || exit 1
  printf "\n"
  CW_ENROLLMENT_PASSWORD="$password" npm run device -- wss://work.example.org:7576/device
)
```

## 维护与构建

- `server/`：HTTP 管理页、MCP 会话、设备接入和广播。
- `packages/protocol/`：工具策略与发现协议。`packages/client-core/`：配对、任务、驱动和设备发现。
- `clients/flutter/`：Flutter 主面板、服务器选择和权限控制。仅通过 `cloudwork/panel` JSON 消息与宿主通信，不接触设备私钥和远程动作。
- `clients/windows/`：Windows 宿主、按需创建的 Flutter 视图、原生托盘、进程通信、桌面自检与 NSIS 安装定义。
- `deploy/`：Linux 服务端与 Windows 客户端构建脚本、部署说明。

## 截图、观看与会话结束

- 设备声明 `previewSnapshotV:1` 后，管理端 640 档 `cover:auto|refresh` 的未缓存请求以 `snapshot:true,viewers:0` 启动；`viewers` 只计持续订阅者。只有首个完整关键帧可交付，Hub 立即摘除订阅，浏览器显式排空单帧解码。缓存命中不启动设备。分辨率本身不是截图标志；控制与 SDK 票始终计入观看。
- `assistEndV:1` 仅在临时会话双向协商。`assistEnd:true` 发出或收到时立即停权，原连接只为 USB 释放保留，设备不会接受新的操作。Hub 的释放 RPC、连接、客户端分别最多等待 35、36、40 秒。超时或断线不等于确认归还。
- 验收顺序：运行 `npm test`、`python3 -m unittest discover -v` 和 Windows 面板测试。用隔离管理端检查接入、核对、窄屏、离线和拒绝重试；在可信测试机检查单帧、实时、同时订阅、退出后的提示和租约。常规回归不接管真实 USB。硬件验收须经所有者明确授权，确认设备空闲，按[流转和归还步骤](guide.md#usbip)核对两端与清理回执。

## 面板接口

面板与托盘间的内部消息（非 MCP）：

- 先 `probe` 验证地址，由请求编号匹配结果；`saveServer` 或 `trustServer` 消耗同一地址的单次票据。检查、保存与授权是不同动作。仅当新绑定被明确拒绝时返回 `error.retryUrl`，面板必须重新索取密码。

- 长期绑定：`{"action":"connect","url":"wss://work.example.org:7576/device","password":"<接入密码>"}`。已有绑定重连无需 `password`。
- 临时协助：`{"action":"connect","url":"wss://work.example.org:7576/device","temporary":true,"mode":"full","usb":false,"usbReceive":false}`。本次选项不覆盖长期设置。
- 长期离线预设或在线修改：`{"action":"permissions","key":"mode","value":"background"}`；`usb`、`usbReceive` 使用布尔值。旧授权迁移需要时由本机明确发出 `{"action":"acceptTrust"}`。
- `status` 含 `policyV`、`mode`、`usbExportReady`、`usbReady`、`usbCleanupIssues`，并保留六个布尔字段，语义见[管理接口](../deploy/START.md#管理接口示例非-mcp)。`temporary` 表示临时会话；`expiresAt` 为毫秒时间戳。仅在 `state` 为 `waiting` 时显示六位字符串 `pin`。不要记录含接入密码或 PIN 的消息。
- 托盘用 `{"type":"visibility","visible":false}` 通知面板隐藏，用 `{"type":"pulse"}` 提示活动。动效不代表权限已生效；以客户端确认的状态为准。

在 Linux 上准备 Python 3、npm。下载 [Node.js 24.22.3 Linux x64](https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-x64.tar.xz)，保留原文件名，运行 `python3 deploy/build-server.py <下载目录>` 生成服务端和校验文件。Windows 客户端封装另需 NSIS 3。

在 Windows 使用 Flutter 3.50.3 x64，运行 `clients/flutter/build.ps1` 生成 `clients/flutter/build/runtime`（签名和 ABI 与该版本引擎匹配）。在 `clients/windows` 目录编译托盘：

```powershell
.\build-tray.ps1
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ /r:System.Windows.Forms.dll /r:System.Drawing.dll /out:CloudWorkProbe.exe DesktopProbe.cs
.\build-capture.ps1
.\build-preview.ps1
```

构建时保持两端源码字节一致（包括换行）。托盘和面板脚本成功后分别产生 `CloudWork.exe.inputs.json`（与托盘同目录）和 `flutter.inputs.json`（位于 runtime 根目录），传输时必须一并携带。封装会校验源码、构建脚本和 UI 二进制摘要，缺失或不一致即拒绝打包。不要手工给旧产物补清单。

在带有 `IDisplayGraphicsCaptureSession` 系统元数据的 Windows x64 主机编译捕获程序。将四个同目录编译产物（`CloudWork.exe`、`CloudWorkProbe.exe`、`CloudWorkCapture.exe` 和 `CloudWorkPreview.exe`）、上述 runtime 目录、[Node Windows x64 ZIP](https://nodejs.org/dist/v24.22.3/node-v24.22.3-win-x64.zip) 和 [Cua Driver Windows x64 ZIP](https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.59.3/cua-driver-rs-0.59.3-windows-x86_64.zip) 传至构建机，执行 `python3 deploy/build-client.py node.zip driver.zip CloudWork.exe clients/flutter/build/runtime`。试用包可追加第五个参数指定服务器 PEM，构建机使用 OpenSSL 仅导出公开证书。短名与证书唯一 DNS 名的首段相符时，使用完整域名建立 WSS 并校验证书；其他服务器不会使用这份证书。

候选安装包：设置 `CW_CLIENT_CANDIDATE=rc-构建号`（构建号仅用小写字母、数字或连字符），产物单独保存在 `dist/candidates/<标签>/`，同名产物拒绝覆盖。安装登记及文件名带标签，协议仍使用三段数字版本。可使用 `build.ps1 -Offline -EngineArchive <绝对路径>` 配合已缓存的 Flutter SDK 和依赖离线编译，引擎压缩包仍须匹配固定摘要。安装和卸载均须由当前登录用户在交互会话运行；会话 0 返回退出码 3，不做更新。

源码仓库不分发第三方驱动和安装器。构建 Windows 客户端前，按 `clients/windows/vendor/usbip/` 下两个项目的 `SOURCE.txt` 核对上游版本、签名与 SHA-256，离线提取清单内的七个文件到对应 `driver/` 子目录，无需安装或加载驱动。第三方许可证只适用于相应组件，分发二进制前须另行核实对应源码提供义务。

客户端封装还包含 CloudWork 自有的 USB/IP 实现：先在 Windows 运行 `clients/windows/build-helper.ps1`，它把 `UsbHelper.cs`、`UsbExport.cs`、`UsbCapture.cs`、`UsbImport.cs` 编译为应用内特权助手，并按七个经审阅的签名驱动生成源码绑定清单。助手直接调用 Windows SetupAPI、VBoxUSB 和 usbip-win2 VHCI IOCTL，不启动 usbip/usbipd 子进程；打包脚本校验源码、助手和驱动 SHA-256，只带设备专用 UDE/VBoxUSB 驱动，明确排除 USB3 root-hub filter、MSI、PowerShell 扩展和其他独立安装器。授权后由助手按租约自动捕获支持的设备。

上游：[trycua/cua](https://github.com/trycua/cua) · [MCP 接口](https://github.com/trycua/cua/blob/main/libs/cua-driver/docs/mcp-protocol-and-skills.md)
