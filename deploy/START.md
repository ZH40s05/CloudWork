# CloudWork Server · Linux x64

解压后进入 `cloudwork-server` 目录，以普通用户启动。包内已附 Node.js 24.22.3 和依赖。

```sh
./cloudwork-server
```

默认在本机回环地址监听。管理页和 MCP 共用 7575，设备使用 7576。终端显示的管理链接含本次启动的密钥，请妥善保管。无桌面环境可从管理电脑执行 `ssh -N -L 7575:127.0.0.1:7575 用户@服务器`，再在浏览器打开该链接。

## 连接 Windows 电脑

要允许跨机连接，请使用受客户端信任、匹配服务器域名的证书。先用 Ctrl+C 停止本机测试实例，再运行：

```sh
CW_CERT=/path/to/fullchain.pem CW_KEY=/path/to/privkey.pem ./cloudwork-server
```

配置 TLS 后用 `CW_DEVICE_BIND` 指定本机的 Tailnet IPv4；未设置时设备端口监听所有 IPv4 接口。按需放行设备端口 TCP 7576。默认管理页和 MCP 仍只监听本机。可另设 `CW_PUBLIC_URL=wss://主机名:7576/device` 启用局域网发现。若端口冲突，用 `CW_WEB_PORT` 和 `CW_DEVICE_PORT` 指定不同的空闲端口；自动发现需要标准设备端口 7576。

使用自签名证书时，核对 SHA-256 后，将公开证书放在 Windows 的 `%LOCALAPPDATA%\CloudWork\data\device\server.pem`。该证书仅供此设备的 WSS 连接使用，仍校验主机名和有效期。切换到其他信任链前移走该文件。私钥只保存在服务器上。

### 用户服务

可选：将程序目录链接为 `~/.local/opt/cloudwork/current`，在 `~/.config/cloudwork` 中保存 `server.pem`、`server.key` 和 `server.env`（写入 `CW_DEVICE_BIND=本机的Tailnet地址`）。配置目录权限 700、私钥 600。将包内 `cloudwork.service` 放入 `~/.config/systemd/user/`，执行 `systemctl --user daemon-reload && systemctl --user enable --now cloudwork`。使用 `loginctl show-user "$USER" -p Linger` 确认是否支持注销后运行。管理地址保存在 `$XDG_RUNTIME_DIR/cloudwork/admin.url`，随服务重启更新。

1. 公网、局域网和 Tailscale 使用相同的主动连接流程。能访问设备端口的客户端均可登记自身，不会因此取得其他设备的控制权或管理权限。
2. 双击 Windows 托盘图标，选择服务器或输入 `wss://服务器域名:7576/device`，确认服务器可信并点击「连接」即允许执行终端命令。关闭「CUA 桌面控制」禁用截图和桌面交互；开启时默认只允许后台操作，另开「允许前台操作」后可激活窗口和操作键鼠。连接成功后登录自动连接，断线自动重试；从托盘选择「断开连接」可关闭。
3. 刷新管理页，签发统一令牌。服务端本机上的 MCP 客户端使用 Streamable HTTP 地址 `http://127.0.0.1:7575/mcp` 和请求头 `Authorization: Bearer <令牌>`。调用 `devices` 和 `select_device` 选机。

## 数据与更新

默认数据目录为 `~/.cloudwork-server`，可用 `CW_HOME` 指定。升级时停止旧实例、备份数据，将新包解压到新目录，使用相同的用户和数据目录启动。

运行 `./node packages/update.mjs` 检查更新。无需登录 GitHub，网络不可用时可稍后重试或查看[发行页](https://github.com/ZH40s05/CloudWork/releases)。

### USB/IP 前置条件

本机端点默认关闭；仅在管理员已准备驱动和最小权限后配置 `CW_USB=1`。USB/IP 代码、helper、服务 unit 和 Windows 运行库均属于 CloudWork 发布包的一部分，运行期不从网络下载或另行安装 usbip。Linux 导入需要系统已有 `vhci-hcd`；导出需要 `usbip-host`。CloudWork 通过受限 helper 按需管理应用内置能力，不提升普通用户权限，也不应将 USB/IP 原生端口暴露到不可信网络。Windows 包内随附 CloudWork 编译的 USB/IP 助手源码绑定产物和七个经审阅的签名驱动，由助手直接调用 SetupAPI/DeviceIoControl；不启动或安装独立的 `usbip`/`usbipd` 产品服务。可执行文件存在不代表驱动或权限就绪。

Windows 0.3.5 随包提供助手，但普通安装、升级、卸载以及权限切换均不运行助手安装程序。客户端托盘的「USB 组件」提供只读检查；安装、修复与移除需断开后本机确认及管理员授权，不由 Linux 或 MCP 触发。接收依赖已有可用主控，不创建接收控制器。

服务器本机端点需要特权才能绑定、导入或断开设备，而 CloudWork 用户服务以 `NoNewPrivileges=yes` 运行，不能自行提权。服务端包内的 `usbip/` 提供最小权限方案，首次以 root 运行一次：

```sh
sudo sh <服务端目录>/usbip/install.sh <CloudWork 服务用户组> [服务用户]
```

它只注册发布包内的 helper/socket、写好用户服务的 `CW_USB_HELPER` drop-in，并检查系统已有的 `vhci-hcd` 与 `usbip-host`；不会调用包管理器、下载或安装外部 usbip 产品。助手只接受固定白名单内的 USB/IP 参数和只读状态 `cloudwork-status`；不提供一次性补装动作，其余请求一律拒绝。

之后由 CloudWork 应用按需调用已注册的内置 helper；不再提供「一键准备」或运行期补装入口。`sh <服务端目录>/usbip/verify.sh` 仅用于只读检查应用组件与内核能力。

CloudWork 不注册或启动监听所有 IPv4 接口的独立 `usbipd` unit；Linux 导出经应用 helper 的 Unix socketpair 直接桥接到内核，避免 3240 监听。启用 `CW_USB=1` 前请先确认要共享的具体设备。

### Tailnet 管理页（可选）

在 TLS 已配置的 Linux 服务器上设置 `CW_ADMIN_BIND=本机 Tailnet IPv4`，默认独立监听 HTTPS 7577。可用 `CW_ADMIN_PORT` 改端口，`CW_ADMIN_DNS` 指定证书涵盖的 Tailnet 域名。证书必须包含绑定 IP。管理端自动从完整域名派生第一个标签作为短名（如 `desk.example.test` → `desk`），仅在证书 SAN 明确包含该短名时启用。可同时指定 `CW_ADMIN_CERT` 和 `CW_ADMIN_KEY` 为管理端单独配置证书和私钥，不改变设备证书。自签名证书还需要浏览器信任，访问时请使用 `https://短名:7577/`。Tailnet ACL 仅放行需要管理的设备。MCP 仍位于本机 `http://127.0.0.1:7575/mcp`，管理密码不替代 MCP 令牌。

首次打开 `https://尾网地址:7577/`，直接设置至少 6 位的管理密码并登录，允许纯数字。未设置密码时，任何能访问该入口的 Tailnet 用户都能首次设置，请及时完成。自签名证书应先核验指纹并信任。

每个浏览器记住 30 天，最多 16 个会话，服务重启不失效。退出仅撤销本浏览器，修改密码撤销其他会话。本机管理密钥始终独立保留。忘记密码时，停止服务后在受保护目录内移走 `admin-auth.json`，再启动并重新初始化；原有登录失效。不要删除设备或 MCP 数据。
### OpenSSH 后台命令

Linux 服务器需安装 `/usr/bin/ssh`（Debian/Ubuntu 的 `openssh-client`）。**连接到可信服务器即授权该服务器以当前用户身份执行任意终端命令，无需单独打开 SSH 或逐条确认。** 此规则也适用于新版客户端升级后恢复的加密连接。只有通过设备签名验证的 WSS 连接才提供 SSH；本机明文调试连接不提供。CUA 权限只限制桌面驱动，不是终端沙箱。

重新选机后调用 `ssh_exec`，例如 `{"command":"Get-PnpDevice -PresentOnly -Class Ports | Select-Object FriendlyName,Status | ConvertTo-Json -Compress","timeoutMs":10000}`。命令以非交互 Windows PowerShell 运行，工作目录为用户主目录，不保留上次的变量或目录。每台设备同时执行一条 SSH 命令，与 CUA 独立。返回 `exitCode`、`stdout`、`stderr`、`timedOut`、`truncated`；标准输出和错误各保留前 32 KiB，默认 30 秒，可设 1–60 秒。暂停、断线或服务端停用远程访问将中断通道并尝试停止命令，不能撤销已产生的副作用，不要自动重放。

Linux 端调用系统 OpenSSH，通过一次性本机回环端口桥接到现有设备连接。Windows 端使用 ssh2 在内存中接受一次 exec，由配对通道交换临时 Ed25519 公钥，严格核验主机密钥。无需 Windows OpenSSH Server、系统账号配置或新防火墙规则。不提供交互终端、SFTP 或端口转发。
