# CloudWork 管理面板演示

[在线体验](https://zh40s05.github.io/CloudWork/) · [项目首页](../README.md)

演示复用管理页的 HTML、样式和交互。设备、性能采样及 USB 租约由本地模型生成；桌面是可交互的 Canvas，输入不会发送到主机。协助码固定为 `123456`。刷新会重建模拟设备，点击「重置演示」还会清除本标签页的演示偏好。

从仓库根目录运行 `node demo/build.mjs`，直接打开 `dist/pages/index.html`。构建不需要服务器、令牌或设备。只将生成的 `index.html` 与 `.nojekyll` 发布到 `gh-pages` 分支根目录。不要发布整个 `dist` 目录。

管理页修改后需重新构建。若构建报告模板边界不匹配，应检查管理页变化，保留 `connect-src 'none'` 和真实接口排除检查。
