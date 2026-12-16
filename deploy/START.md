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

配置 TLS 后用 `CW_DEVICE_BIND` 指定本机的 Tailnet IPv4；未设置时设备端口监听所有 IPv4 接口。仅向可信网络放行 TCP 7576。管理页和 MCP 仍只监听本机。可另设 `CW_PUBLIC_URL=wss://主机名:7576/device` 启用局域网发现。若端口冲突，用 `CW_WEB_PORT` 和 `CW_DEVICE_PORT` 指定不同的空闲端口；自动发现需要标准设备端口 7576。

使用自签名证书时，核对 SHA-256 后，将公开证书放在 Windows 的 `%LOCALAPPDATA%\CloudWork\data\device\server.pem`。该证书仅供此设备的 WSS 连接使用，仍校验主机名和有效期。切换到其他信任链前移走该文件。私钥只保存在服务器上。

### 用户服务

可选：将程序目录链接为 `~/.local/opt/cloudwork/current`，在 `~/.config/cloudwork` 中保存 `server.pem`、`server.key` 和 `server.env`（写入 `CW_DEVICE_BIND=本机的Tailnet地址`）。配置目录权限 700、私钥 600。将包内 `cloudwork.service` 放入 `~/.config/systemd/user/`，执行 `systemctl --user daemon-reload && systemctl --user enable --now cloudwork`。使用 `loginctl show-user "$USER" -p Linger` 确认是否支持注销后运行。管理地址保存在 `$XDG_RUNTIME_DIR/cloudwork/admin.url`，随服务重启更新。

1. 在管理页点击「添加电脑」，取得 5 分钟有效的一次性配对码。
2. 双击 Windows 客户端托盘图标，选择服务器或输入 `wss://服务器域名:7576/device`，填写配对码，按需开启桌面操作。
3. 刷新管理页，签发统一令牌。服务端本机上的 MCP 客户端使用 Streamable HTTP 地址 `http://127.0.0.1:7575/mcp` 和请求头 `Authorization: Bearer <令牌>`。调用 `devices` 和 `select_device` 选机。

## 数据与更新

默认数据目录为 `~/.cloudwork-server`，可用 `CW_HOME` 指定。升级时停止旧实例、备份数据，将新包解压到新目录，使用相同的用户和数据目录启动。

运行 `./node packages/update.mjs` 检查更新。私有仓库需要已登录的 GitHub CLI 或仅当前进程可读的 `CW_GITHUB_TOKEN`，也可查看[发行页](https://github.com/ZH40s05/CloudWork/releases)。
