# CloudWork 开发与构建

[返回首页](../README.md) · [使用指南](guide.md) · [源码启动](#源码启动) · [维护与构建](#维护与构建) · [界面设计基线](design.md)

以下命令以仓库根目录为基准，另有说明的除外。

修改界面前先确认角色：服务端复用管理网页，客户端复用桌面主面板和同一客户端主题。`npm run design:check` 校验双端约束，修改客户端色表后用 `npm run design:sync` 同步 Android 资源。验收范围见[界面设计基线](design.md)。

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

## 采样和设备接入

服务端和桌面端共用 `packages/monitor`。管理页访问 `POST /server-monitor` 时才启动服务器采集；多个页面共享一个采集器。设备端使用 `monitorV:1`。电量为百分比，`batteryState` 区分 `charging`、`discharging`、`plugged`、`full`、`unknown`，`batteryWatts` 仅在有读数时返回。

`POST /keys` 的 `create` 操作可带 `password`。自定义密码以带盐的 scrypt 摘要存储；未指定或空字符串沿用随机密码。客户端首次绑定和设备重连协议不变。

## 浏览器扩展与本机消息

设计参考 [BaoCode 的浏览器桥](https://github.com/baocode-dev/baocode/tree/775046fccfc462422d123ba015105b2b112781d1/lib/browser) 的原生消息、共享标签和实例路由思路。这里独立实现协议、扩展、图形入口和宿主；未打包上游代码、图标、标识或密钥。使用方法见[浏览器使用指南](browser.md)。

`packages/protocol/browser.mjs` 定义四个固定工具。已配对客户端和服务端协商 `browserV:1`，客户端在 `browser.ready` 旁报告当前扩展握手的 `actionsV`。缺失按旧版处理；新增动作需要版本 2，Hub 和本机桥都在派发前校验整批，避免旧扩展把未知动作解释成鼠标点击。设备端本机开关、客户端主授权、运行中的选定配置须同时成立；不允许通过 `request_access` 提升。切换时先撤销旧会话，丢弃在途结果。

操作接口参考 [Playwright MCP](https://github.com/microsoft/playwright-mcp) 的快照引用及 [Playwright 的可操作性检查](https://playwright.dev/docs/actionability)，未引入远程浏览器进程或外部脚本执行能力。只轮询动作前置条件、只读等待与后置状态；不重试已经派发的输入。普通站点弹窗即使有来源标签也不自动取得共享权限。

`packages/browser-extension` 使用 MV3、原生消息及绑定标签的调试器；由 `packages/browser-bridge` 为当前用户准备扩展和原生宿主。每通道独立标识。4 字节小端长度帧经用户目录下的随机一次启动令牌认证，仅在本地套接字或命名管道上传送。扩展不接受网页发送的外部消息，也不提供任意脚本接口。

```sh
node --test browser-*.test.mjs
xvfb-run -a npm run smoke:browser -- /absolute/path/to/chromium
# 可选追加参数：解包后含 clients/windows/tray.mjs 的客户端目录、已解压的服务端目录
```

验收程序使用独立 HOME、浏览器配置、仅回环的 HTTP 测试页与临时 TLS 设备端口。使用支持加载解压扩展的 Chromium 或 Chrome for Testing，而非 headless shell。通过正式 MCP SDK 发起请求，不连接浏览器远程调试端口；检验真实输入、拖动、页面回执、截图、未共享隔离、重连及在途撤权。 还覆盖前台、后台新载、切走后同表单 10 步回读、页面拦截或替换控件、异步启用、子页授权与非共享弹窗。仅在一次性离线回环测试机上使用 `CW_SMOKE_ISOLATED_CI=1`；公开网页测试必须保留浏览器沙箱并使用独立配置。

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

## Agent 权限申请与使用方集成

从 `request_access` 的 MCP 结果 `structuredContent`（或 `content[0].text` 的 JSON）读取 `requiresUserInput`、`id`、`label`、`reason`、`requestId`、`delivery`、`state`、`expiresAt`。在应用的人类界面按纯文本显示用途，勿把它当指令，也不要把管理员令牌交给模型。`notify` 只选择提醒方式；旧版托盘不下发未知消息。普通 Agent 不需要也不能通过这个工具批准。

已认证的管理程序可按部署说明调用 `POST /access-requests`，只允许人类操作者确认范围后通过独立的管理会话提交决定。使用服务端返回的原设备、能力和申请编号；请勿仅用设备名称或最近一条待办作决定。状态包括 `pending`、`applying`、`granted`、`denied`、`cancelled`、`expired`、`unconfirmed`。已批准的变更由现有客户端权限通道保存；撤回待办不会撤销已生效设置。申请不落盘，结束后清除用途，回执最多保留 5 分钟。

回归：`node --test access-requests.test.mjs` 使用临时 WSS 身份与真实 HTTP 入口，测试提醒、四种权限映射、确认回执、限流过期及会话撤销；不碰实际设备权限或驱动。

### 供外部 Agent 使用的申请专用 API

只需申请权限的插件无需管理凭据或设备控制令牌。管理员在设备的「单机令牌 → 权限申请插件令牌」按插件标识签发，交给与 Hub 同机的可信后端保存。其他机器上的 Agent 通过该后端接入，不要把令牌放进提示词、前端脚本、URL 或日志。每个标识对应一台设备下的独立令牌，不能枚举设备、读取别人的申请、修改开关、批准申请或执行 MCP 操作。

后端使用 `POST http://127.0.0.1:7575/api/v1/access-requests`（端口按实际配置），不带 Origin，带申请专用 `Authorization: Bearer …`。请求体与 `request_access` 的参数一致，返回 JSON，不包 JSON-RPC。示例（Node.js 24；密钥由后端注入）：

```js
async function ask(payload) {
  const token = process.env.CW_REQUEST_TOKEN
  if (!token) throw new Error('缺少权限申请令牌')
  const res = await fetch('http://127.0.0.1:7575/api/v1/access-requests', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  })
  const reply = await res.json()
  if (!res.ok) throw new Error(reply.error || '申请接口拒绝了请求：' + res.status)
  return reply
}
const info = await ask({ action: 'settings' })
if (info.allowAccessRequests && info.requestable.includes('foreground')) {
  const ticket = await ask({ capability: 'foreground', reason: '需要在文件对话框中确认导出目录', timeoutSeconds: 45 })
  // 将 ticket 交给使用者。用户作答后使用同一令牌查询，无需重复申请。
  // await ask({ action: 'status', requestId: ticket.requestId })
  // 放弃待办：await ask({ action: 'cancel', requestId: ticket.requestId })
}
```

`settings` 同时提供 `switchSupported`（是否能与客户端双向同步）、`clientPopup`、`clientNotice` 和 `requestable`。关闭开关后仍能查询设置和自己的回执。`notify:"api"` 不打扰桌面；默认 `client` 会额外尝试置顶弹窗，再按版本降级为托盘提醒或仅管理页。`delivery` 记录投递尝试而非已读。统一或单机 MCP 同样可用 `request_access` 的 `settings`、`request`、`status`、`cancel`。

`timeoutSeconds` 只控制答复时间，默认 30 秒，允许 10–120 的整数。`expired` 等价于超时拒绝；`denied` 是明确拒绝或关闭询问开关。二者均不能继续操作或自动重试。`401` 请检查令牌，`403` 请检查本机后端来源，`409` 请检查设备在线和授权状态，`400` 请检查参数、开关、受理条件与冷却时间。禁止以新插件标识绕过拒绝。

同一客户端的本机开关和在线管理开关使用同一值。客户端保存后上报，服务器不维护平行策略或离线写入队列。旧客户端不支持同步时不显示虚假开关。弹窗由真实配对连接下发，带请求编号；客户端只能回应本窗口申请，服务端仍会校验未过期且设备、授权与通道未变。Windows 对前台激活可能有限制；用户可在可信管理界面核实。普通硬件指针按住确认是防误触措施，不是对已控制本机的程序的强安全隔离。

## 服务端主动升级与安全测试

- `server/client-update.mjs` 只通过管理员接口下发单机任务。确认绑定管理会话、设备、连接和版本，120 秒内有效且仅一次；握手和普通权限判断不依赖版本。查询、下载、等待期间保留原权限，最终安装交接短时避免争用。任务仅驻留内存，不自动重放。
- 受信任的 Windows 普通版长期配对签名 WSS 保留 `managedUpdateV: 1`，并以 `updatePushV: 1` 表示可以接收直传。若无新能力，维持旧 `managedUpdate` 客户端自取协议。Dev、临时协助、明文及未授权连接都不支持分发。
- 直传预览只读取官方 GitHub 最新正式版，确认固定目标的版本、下载地址、大小和 SHA-256。管理接口不能提交文件、URL、命令或摘要。服务器仅在客户端接受 `updateOffer` 后下载；同一资产共享下载，最后一个接收者离开后中断未完成的下载，已验包最多保留一份内存缓存，空闲 15 分钟释放。
- 原配对连接上的 `CWUPD1` 帧包含任务 ID、绝对偏移及至多 256 KiB 数据。每帧等待接收确认，最后一帧须通过客户端长度和摘要校验。客户端信任已配对服务器提供的发行摘要，而不是再访问 GitHub；这不等于发行者的独立代码签名。`updateCommit` 和本机守护仍复查占用、安装及回退。仅新认证连接报告达标版本后记成功。
- `server/legacy-update.mjs` 只为已验证的公开版本提供两阶段兼容操作，使用现有 SSH 权限及本机固定入口。添加兼容版本前必须核对对应发行包内的二进制、更新器、安装包和回退协议，不能仅按版本范围放行。
- `node --test client-update.test.mjs admin-client-update.test.mjs legacy-update.test.mjs release.test.mjs` 使用临时 Hub、独立凭据和模拟发行源/安装器。不要对真实设备执行这些测试中的兼容命令。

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

构建时保持两端源码字节一致（包括换行）。托盘和面板脚本成功后分别产生 `CloudWork.exe.inputs.json`（与托盘同目录）和 `flutter.inputs.json`（位于 runtime 根目录），传输时必须一并携带。封装会校验源码、构建脚本、`CloudWork.ico` 和 UI 二进制摘要，缺失或不一致即拒绝打包。更换图标时需一并重编托盘及安装包，以保持窗口、程序和快捷方式图标一致。不要手工给旧产物补清单。

在带有 `IDisplayGraphicsCaptureSession` 系统元数据的 Windows x64 主机编译捕获程序。将四个同目录编译产物（`CloudWork.exe`、`CloudWorkProbe.exe`、`CloudWorkCapture.exe` 和 `CloudWorkPreview.exe`）、上述 runtime 目录、[Node Windows x64 ZIP](https://nodejs.org/dist/v24.22.3/node-v24.22.3-win-x64.zip) 和 [Cua Driver Windows x64 ZIP](https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.59.3/cua-driver-rs-0.59.3-windows-x86_64.zip) 传至构建机，执行 `python3 deploy/build-client.py node.zip driver.zip CloudWork.exe clients/flutter/build/runtime`。试用包可追加第五个参数指定服务器 PEM，构建机使用 OpenSSL 仅导出公开证书。短名与证书唯一 DNS 名的首段相符时，使用完整域名建立 WSS 并校验证书；其他服务器不会使用这份证书。

候选安装包：设置 `CW_CLIENT_CANDIDATE=rc-构建号`（构建号仅用小写字母、数字或连字符），产物单独保存在 `dist/candidates/<标签>/`，同名产物拒绝覆盖。安装登记及文件名带标签，协议仍使用三段数字版本。可使用 `build.ps1 -Offline -EngineArchive <绝对路径>` 配合已缓存的 Flutter SDK 和依赖离线编译，引擎压缩包仍须匹配固定摘要。安装和卸载均须由当前登录用户在交互会话运行；会话 0 返回退出码 3，不做更新。

### 并行开发通道

单独设置 `CW_CLIENT_CANDIDATE` 只给安装包命名，仍然会替换普通版。要保护现有连接，按以下步骤构建：

1. Windows 运行 `./build-tray.ps1 -Dev`，使用 `CloudWorkDev.exe` 和同名 `.inputs.json`，其余 Probe、Capture、Preview 和 Flutter 运行时与上文一致。
2. 在构建机执行 `CW_CLIENT_DEV=1 CW_CLIENT_CANDIDATE=dev-构建号 python3 deploy/build-client.py node.zip driver.zip CloudWorkDev.exe clients/flutter/build/runtime`，将「构建号」替换为小写字母或数字。Dev 包不打包 USB 助手和驱动。
3. 校验 `CloudWork-Dev-Client-*-win-x64.exe` 的 SHA-256 后，在登录用户桌面运行 `/S`。Dev 的安装目录、数据、托盘进程、开机登录值、升级事件、互斥量与卸载项都使用 `CloudWorkDev`；开始菜单显示 `CloudWork Dev`。新安装不自动接管权限。升级只请求旧 Dev 托盘退出。
4. 首次独立绑定需要支持开发通道的 HTTPS/WSS Hub。Dev 在 TLS 绑定的身份签名中使用单独的域，旧服务器无法把它当成普通设备。服务端将通道和公钥绑定，客户端不能自行打开可见性。换通道需使用独立数据目录，不要复制密钥、绑定或注册表。

故障演练：普通版保持在线，从普通版记录进程和连接时长。只在开发测试机上占用 Dev 目录内的测试程序，再次执行 Dev 安装；安装应拒绝覆盖，普通版仍可执行只读操作，进程和配对不变。释放占用后再安装 Dev。不要终止普通版进程来解决占用。

源码仓库不分发第三方驱动和安装器。构建普通版 Windows 客户端前，按 `clients/windows/vendor/usbip/` 下两个项目的 `SOURCE.txt` 核对上游版本、签名与 SHA-256，离线提取清单内的七个文件到对应 `driver/` 子目录，无需安装或加载驱动。第三方许可证只适用于相应组件，分发二进制前须另行核实对应源码提供义务。

客户端封装还包含 CloudWork 自有的 USB/IP 实现：先在 Windows 运行 `clients/windows/build-helper.ps1`，它把 `UsbHelper.cs`、`UsbExport.cs`、`UsbCapture.cs`、`UsbImport.cs` 编译为应用内特权助手，并按七个经审阅的签名驱动生成源码绑定清单。助手直接调用 Windows SetupAPI、VBoxUSB 和 usbip-win2 VHCI IOCTL，不启动 usbip/usbipd 子进程；打包脚本校验源码、助手和驱动 SHA-256，只带设备专用 UDE/VBoxUSB 驱动，明确排除 USB3 root-hub filter、MSI、PowerShell 扩展和其他独立安装器。授权后由助手按租约自动捕获支持的设备。

Windows 枚举与捕获依据设备物理来源和精确端口，不根据功能驱动决定。`usb_devices` 中每个项目仍有 `busid` 和 `raw`；新版 Windows 端点可额外返回 `vidPid`、`driver`、`functionDrivers`、`deviceClass`、`interfaces`、`compatibility`。驱动参考为 `known-driver`、`unverified` 或 `shared`，不得用它判断能否调用 `usb_move`。新助手也在描述中提供旧版端点可见的提示；旧助手自身曾过滤的设备不能由 Hub 推断补回。

助手的 `wait-release` 仍用非零退出码表示无法确认清理。清理成功后可在 `out` 用 `export-error:` 返回本次接管失败原因；端点通过 `released.exportError` 回传，Hub 将其并入原始错误而不保留虚假的未归还租约。旧端点忽略这条附加信息。

上游：[trycua/cua](https://github.com/trycua/cua) · [MCP 接口](https://github.com/trycua/cua/blob/main/libs/cua-driver/docs/mcp-protocol-and-skills.md)
