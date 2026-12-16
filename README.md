# CloudWork · Cua Driver 远程外壳

CloudWork 为 [Cua Driver](https://github.com/trycua/cua/tree/main/libs/cua-driver) 提供远程配对、设备管理和 MCP 请求转发。电脑操作由设备上的上游驱动执行；本仓库不分发驱动源码或二进制。

上游：[trycua/cua](https://github.com/trycua/cua) · [MCP 接口文档](https://github.com/trycua/cua/blob/main/libs/cua-driver/docs/mcp-protocol-and-skills.md) · [历史驱动验证基线 0.59.3](https://github.com/trycua/cua/tree/6c4c7f9142908546eec47428e0b6878ab5a61667/libs/cua-driver)。该基线是此前单独测试的驱动版本，不代表本外壳已完成真机联调。

单用户开发原型。不是 DSH 插件，不内置远程桌面，不实现键鼠驱动。管理端和 MCP 客户端暂时同机，设备端可经 WSS 连接。尚无 Windows 安装包。

## 运行边界

- 服务端和设备端均需 Node.js 24.2+，各自执行 `npm ci --ignore-scripts`。使用各自独立、仅当前用户可读的工作目录，或设置 `CW_HOME`。不要把密钥、证书或真实配对数据放入项目。
- 在服务器私有目录设置 `CW_HOME` 后启动 `npm start`。管理页面与 MCP 只绑定 127.0.0.1:7575。打开终端打印的带临时管理密钥链接，不要分享链接或日志。
- 默认设备入口只允许本机回环联调。跨机时服务端需配置 `CW_CERT` 和 `CW_KEY` 指向与服务器域名匹配的受信任 TLS 证书链和私钥，设备端口 7576 将监听所有 IPv4 接口，仅在受控网络使用。不要关闭证书验证。
- Windows 交互用户应已能运行上游 `cua-driver mcp`。在设备端设好私有 `CW_HOME`，运行 `npm run device -- wss://服务器域名:7576/device`，按提示输入网页生成的 5 分钟单次配对码。首次配对后凭据存在本机，重连使用相同地址。按 Ctrl+C 断开。被撤销后重配需使用新的私有设备目录。
- 页面刷新后按设备 ID 后缀区分同名电脑。签发设备专属令牌，在同机 MCP 客户端配置 Streamable HTTP 地址 `http://127.0.0.1:7575/mcp` 及 `Authorization: Bearer <令牌>`。一台设备当前只保留一个有效令牌，重签或服务重启需更新客户端。设备、名称与备注持久化。

## 执行契约

只投影上游提供的 `list_apps`、`list_windows`、`get_window_state` 和 `run_steps`，不暴露独立点击或脚本入口。每次观察或整批请求都在设备终端显示，由本机用户确认；不要批准来源或目标不明的请求。与上游驱动保持同一条 stdio 连接，不对单个动作进行网络往返。优先明确窗口、按需请求截图，批次尽量使用 `observe: {}`。上游结果原样传递，不自动裁剪图片或 UI 树。

同一设备一次最多一个未决请求。令牌绑定设备，不提供同机多用户隔离；不同会话不要共享令牌。客户端关闭、撤销或断线不代表已发送动作被回滚或驱动已停止。90 秒未收到设备回执时断开设备，结果按未知处理，重新观察后再决定下一步，桥不自动重试。当前没有前台焦点变化检测或断线自动恢复。

## 验证

`npm test` 需要 OpenSSL 3。测试使用临时本地证书、两个同名模拟设备、真实 MCP HTTP 客户端与 stdio 合成驱动，验证配对过期/重用、授权、透传、重连和撤销。模拟驱动不会实际操作电脑。测试中通过设备端主动断线检验未确认请求不会重放。

仍需在授权的 Windows 测试机验证实际 Cua Driver 工具目录和参数、窗口截图、Zepp 批次、人工误触及每成功任务的 Token 与耗时。没有实测前，不把协议测试作为引擎性能结论。
