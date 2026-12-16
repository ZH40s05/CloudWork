# CloudWork Server 0.3.0

## 启动

- Windows x64：解压后双击 `Start-Server.cmd`。
- Linux / macOS：解压后在目录运行 `./Start-Server.command`。
- Docker Compose：解压 Docker 包，在其目录执行 `docker compose up -d`，再执行 `docker compose exec server node server/admin.mjs`。首次构建需要拉取官方 Node 基础镜像。

在服务器本机浏览器打开终端显示的管理地址。链接含管理密钥，重启后更换。无桌面的服务器可在管理电脑使用 `ssh -N -L 7575:127.0.0.1:7575 用户@服务器`。

原生包端口冲突时，可设置 `CW_WEB_PORT` 和 `CW_DEVICE_PORT` 为不同的空闲端口，按启动终端显示的实际端口连接。自动发现使用标准设备端口 7576。

## 配对

1. 默认在同一台电脑测试，Windows 客户端双击托盘图标，输入 `ws://127.0.0.1:7576/device`。
2. 管理页选择“添加电脑”，把 5 分钟有效的一次性配对码填入客户端，按需勾选 CUA。
3. 管理页刷新后签发统一令牌。MCP 客户端配置 Streamable HTTP 地址 `http://127.0.0.1:7575/mcp`，请求头 `Authorization: Bearer <令牌>`，调用 `devices` 和 `select_device`。

## 跨机使用

使用客户端信任、匹配服务器域名的 TLS 证书。运行包启动前设置 `CW_CERT` 和 `CW_KEY` 指向证书链、私钥的绝对路径。原生运行包可另设 `CW_PUBLIC_URL=wss://服务器域名:7576/device` 发布 mDNS。

Compose 包把证书链和私钥放到 `tls` 目录中，保证容器用户 UID 1000 可读，私钥仅授权必要用户。复制 `example.env` 到 `.env`，把 `CW_DEVICE_BIND` 换成宿主的局域网或 Tailnet IPv4，执行 `docker compose up -d`。容器桥接网络请优先手动输入 WSS 地址。

设备端使用 `wss://服务器域名:7576/device`。仅对信任的网络放行 7576。管理面板及 MCP 在宿主回环 7575。

## 数据和更新

原生运行包默认将设备及令牌摘要存放在当前用户的 `.cloudwork-server` 目录，设置 `CW_HOME` 可覆盖。Compose 使用命名卷 `state`，升级时沿用相同项目目录名，保留命名卷。单套数据目录同时只运行一个实例。

检查更新：Windows 使用 `.\node.exe packages/update.mjs`，Linux/macOS 使用 `./node packages/update.mjs`，Docker 使用 `docker compose exec server node packages/update.mjs`。私有仓库需已登录的 GitHub CLI 或仅当前更新进程可读的 `CW_GITHUB_TOKEN`，也可登录[发行页](https://github.com/ZH40s05/CloudWork/releases)查看。
