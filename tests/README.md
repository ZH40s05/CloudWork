# 测试分区

在仓库根目录运行，要求 Node.js 24 和锁定的依赖。

| 命令 | 覆盖内容 |
| --- | --- |
| `npm test` | 原有 `test.mjs`、根目录 `*.test.mjs` 和 `tests/**/*.test.mjs`，不扫描历史构建目录 |
| `npm run test:usb` | USB 路由、双向授权、端点恢复、原生组件就绪状态、服务端本机导入与导出；模拟与隔离测试，不代表真机插拔 |
| `npm run test:preview` | 帧解析、设备编码桥、Hub、托盘、浏览器 SDK 和端到端模拟 |
| `npm run test:core` | 服务协商、会话停用、能力投影、上游 CUA 契约、USB 请求关联与服务端分发清单 |
| `npm run design:check` | 网页和原生视觉基线 |
| `python3 -B tests/portable/test_macos_runtime.py` | 双架构服务端运行库、客户端驱动和模拟签名拒绝 |

新测试优先放在 `tests/<领域>/`，文件名以 `.test.mjs` 结尾。共享夹具不要以 `.test.mjs` 命名。不要把有副作用的真实设备验收放进默认测试。测试专用 HOME、端口、模拟设备数据应独立；不连接运行中的用户 Hub。

Windows 合成图像及真实浏览器测试见[观看链路验证与复现](../docs/architecture/preview-validation.md)，独立运行，不作为默认单测的副作用。

`CW_REQUIRE_USB_BUILD=1` 要求已有与源码匹配的离线 Windows 系统服务和驱动；纯源码未准备这些输入时会跳过对应项。`CW_TEST_X11=1` 仅在隔离 Xvfb 中做桌面验收，不要对真实桌面运行。跳过项单独记录。
