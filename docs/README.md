# CloudWork 文档导航

先按任务找入口。这里的“开发树”含尚未正式分发的代码，不能据此判断用户安装包的能力。

| 我要做什么 | 从这里开始 |
| --- | --- |
| 安装或升级 | [正式版下载](https://github.com/ZH40s05/CloudWork/releases/latest) · [Windows 服务端](../deploy/WINDOWS.md) · [Linux 服务端](../deploy/START.md) |
| 配对、选机、授权和远程操作 | [使用指南](guide.md) · [浏览器扩展](browser.md) · [预览 SDK](../packages/preview-sdk/README.md) |
| 了解平台状态 | [跨平台构建与限制](platforms.md) · [Android 开发预览](mobile-platforms.md) |
| 修改界面 | [服务端与客户端设计基线](design.md) |
| 改协议、服务或客户端 | [架构与边界](architecture/README.md) → [现有协议与兼容约定](architecture/protocol.md) → [迁移与回退](architecture/migration.md) |
| 排查 USB 异常 | [USB 归还与故障定位](architecture/usb.md) |
| 开发、测试、打包 | [开发与构建](development.md) · [测试分区](../tests/README.md) |

## 目录约定

- `server/`：Hub、管理网页和 MCP 入口。只让服务端做的事情留在这里。
- `packages/protocol/`：线上的帧格式、校验器和兼容实现。`usb-endpoint` 目前还包括本机操作，不能假设目录内都是纯函数。
- `packages/client-core/`：设备侧会话与业务。`packages/preview-sdk/` 面向观看端，不是 Agent 工具包。
- `clients/`：不同系统的客户端、原生组件和共享面板。`apps/windows-server/` 是服务端桌面壳，不是第二套管理页。
- `deploy/`：构建脚本、部署模板、隔离验收入口。`demo/` 只使用模拟设备。`design/` 存放双角色设计数据。
- `tests/`：按领域归组的测试。根目录其余测试和共享夹具仍是有效入口，随对应模块迁移，不批量改名。
- `dist/`：忽略的构建输入、临时验收和产物，**不是源码**。运行身份、真实会话和私钥不进源码或文档，不上传整个目录。
