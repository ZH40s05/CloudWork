# CloudWork 预览 SDK · v1

这是供人查看设备动态的只读订阅，不会给 AI 连续发图，也不提供鼠标键盘、音频或录像。0.5.3 起，Windows 客户端在受信任的连接上自动提供主屏预览。暂停或断开停止共享，恢复和重连无需再次确认。

## 浏览器

将 `packages/preview-sdk/preview.mjs` 和 `packages/protocol/preview.mjs` 以原目录关系作为 JavaScript 模块发布，或在插件里一起打包。支持 WebCodecs 且能解 H.264 的浏览器才能显示；存在 `VideoDecoder` 不表示支持该编码。网页要使用 HTTPS（本机开发可使用回环 HTTP）。普通局域网 IP 上的 HTTP 页面不行。需要同源 WSS，回环明文仅限 `127.0.0.1`、`[::1]` 或 `localhost`；CSP 也需放行该 WebSocket。

下面示例约定插件自己的后端提供同源的换票接口和 WebSocket 代理。`csrf` 来自插件自己的安全会话。不要向浏览器发送预览专用 Bearer 或 CloudWork 管理密钥。

```js
import {openPreview} from './packages/preview-sdk/preview.mjs'

async function watch(id, canvas, status, csrf) {
  const res = await fetch('/plugin/preview/tickets', {
    method: 'POST', redirect: 'error', cache: 'no-store',
    headers: {'Content-Type': 'application/json', 'X-CSRF': csrf},
    body: JSON.stringify({id})
  })
  if (!res.ok) throw new Error('无法获取预览票，请确认设备在线且支持预览。')
  const {ticket} = await res.json()
  const url = new URL('/plugin/preview', location.origin)
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  return openPreview({canvas, url: url.href, ticket,
    onState(state) { status.textContent = state },
    onError(error) { status.textContent = error.message }
  })
}

// 由用户打开插件预览时调用；关闭、切换设备、隐藏或卸载组件时调用 preview.close()。
const preview = await watch(id, canvas, status, csrf)
window.addEventListener('pagehide', () => preview.close(), {once: true})
```

`openPreview` 同步返回 `{close(), diagnostics()}`；`close()` 可重复调用。使用独占的 `<canvas>`，切换设备前先关闭旧句柄，异步换票期间若组件已销毁就不要再打开。状态为 `connecting → waiting → playing`，断序或积压可能重新进入 `waiting`。结束时先释放资源并清空画布，再通知 `closed`，异常结束另通知 `onError(Error)`。不会自动重连，重试须重新换票。不要在 `closed` 回调中先销毁错误提示区域。

同一订阅内收到新尺寸的关键帧时，保留上一帧直到新帧绘制完成，不重新进入 `waiting`。可通过 `onSize({width,height})` 调整布局。选择 `retainFrame:true` 时，丢失参考帧等待恢复会保留最后画面并进入 `recovering`，调用方应暂停输入直到恢复 `playing`；关闭或断连仍立即清屏。

## 诊断与自适应（开发版）

`preview.diagnostics()` 返回当前订阅的只读数据副本，调用不发网络请求，关闭后仍可读最终计数。不会保留帧历史、设备标识、票据或输入。计时基于观看端单调时钟，单位为毫秒；没有样本的单次耗时为 `null`。

- `receivedFrames`、`receivedBytes`、`keyframes`：已通过校验的 CWV1 帧数、字节（含 20 字节帧头，不含 WebSocket/TLS）与关键帧数。
- `decodeQueue`、`outstanding` 分别是 WebCodecs 待提交数和已提交尚未输出数（含硬件中）；峰值为 `peakDecodeQueue`、`peakOutstanding`。最多保留六条在途时间记录，不积攒待播视频。
- `displayedFrames`、`firstFrameMs`、`lastFrameIntervalMs`、`lastDecodeMs`、`lastRecoveryMs` 对应画布绘制次数、打开到首次绘制、两次绘制之间的间隔、提交到解码回调、失同步到恢复绘制。间隔、解码和恢复另有 `max…Ms`。静态桌面可以很久不出帧；上述值均不是输入到屏幕可见的总延迟。
- `resets` 按断序、尺寸、时钟、队列、到达滞后分组，`dropped` 区分等待 IDR、丢弃过时输出和关闭解码器时未返回的帧。`peakLagMs` 是到达间隔相对采集间隔的累计滞后峰值，不要求跨机时钟同步。

浏览器可选 `onPressure(reason)`，只报告 `queue` 或 `lag`，不授予调档或控制权限。管理页的自动档在 5 秒内连续两次出现此类压力时把**本订阅**请求的长边上限暂降至 960，连续 20 秒未再触发后恢复；手动档位优先。多个观看者共享单路编码，按最高请求选尺寸，不为每个观看者转码。个别观看端写入受阻时只对该端丢弃依赖帧，等在途帧写完后请求 IDR；所有实时观看端均阻塞时才向源端发送限频 `slow`，源端自身上行拥塞仍可独立降档。

管理员诊断中的 `preview` 按活动源列出接收量和各实时观看端的成功写入量；Hub 写完成并不等于浏览器已显示。只读封面不单列，不统计缓存重播；离开后不保留观看历史。预览令牌不能读取管理诊断。

## 可信插件后端示例（与 Hub 同机）

插件必须验证自己的登录会话和权限，不能把管理接口暴露给任意网页。**只使用预览专用的单设备令牌，不能用任何 MCP 令牌（包括单设备 MCP grant）、配对密码或临时 PIN。** 专用令牌只能在后端保存并换取短期预览票，不得发给浏览器。

管理员在管理入口认证后调用 `POST /api/v1/preview/grant`，发送 `{id}` 签发或重签，返回 `{token}`；发送 `{id, revoke: true}` 撤销，返回 `{ok: true}`。重签、撤销、解绑或服务重启都会使原令牌失效。临时设备仅管理员可预览，不能签发专用令牌。

```js
// POST /plugin/preview/tickets。框架必须先验证会话、同源、CSRF，限制请求大小与频率。
// grantFor 是应用自己的授权查询，只返回该用户有权查看的指定设备及服务器保管的令牌。
async function issueTicket(user, id, grantFor) {
  const grant = await grantFor(user, id)
  if (!grant || grant.id !== id) throw new Error('无权预览')
  const response = await fetch('http://127.0.0.1:7575/api/v1/preview/tickets', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000),
    headers: {'Content-Type':'application/json', Authorization: 'Bearer ' + grant.token},
    body: JSON.stringify({id: grant.id})
  })
  if (!response.ok) throw new Error('预览不可用')
  const {ticket, expiresAt} = await response.json()
  return {ticket, expiresAt} // 响应加 Cache-Control: no-store，禁止记录响应体。
}
```

WebSocket 代理不是开放的隧道。以下为转发约定，可由平台自己的反向代理实现：

1. 只允许 `GET /plugin/preview` 升级，拒绝查询串。**升级前**验证登录会话、设备访问范围和浏览器 `Origin` 与插件允许的固定 HTTPS 来源完全相同，拒绝缺失或 `null`。建议换票时将票摘要与插件会话及设备绑定，首条消息验证后一次性删除，超时清理。
2. 每个已授权浏览器连接对应一个新上游：固定 `ws://127.0.0.1:7575/api/v1/preview`。只在检查完浏览器身份与来源后，由服务端新建上游握手，使用上游 Host，不带 `Origin`、Cookie、Authorization、转发头或浏览器提供的目标 URL。回环地址和端口必须与换票一致。不要通过关闭 Hub 的来源检查来允许跨域。
3. 保持文本与二进制消息边界；客户端仅允许首条交票和后续请求关键帧。限制握手时长、控制消息长度、并发和转发队列；积压过多直接断开，不积攒录像。任一端关闭、授权撤销或插件用户退出，就关闭两端。不得记录票、帧、认证头或转发原始错误。

## 其他平台的协议

- `POST /api/v1/preview/tickets`，JSON `{"id":"设备 ID"}`。回环可信后端用单机预览专用 Bearer，不带 Origin；CloudWork 自己的管理页使用已有管理员认证。成功返回 `{ticket, expiresAt}`。票仅一次，约 15 秒有效，只在对应入口使用，不能放入 URL。
- WebSocket `/api/v1/preview` 首条发送文本 `{"ticket":"…"}`，收到 `{"ready":true}` 后读取二进制帧。需要重同步时发送文本 `{"op":"key"}`，不要高频重试。不要直接将这个地址交给 `<video src>`，它不是 MP4、HLS 或 WebRTC。
- 每条二进制消息是一个 CWV1 帧（含头最多 1 MiB），可用 `parseFrame` 读取。20 字节大端头：`CWV1`、关键帧标志 u8、保留零 u8、宽高各 u16、保留零 u16、序号 u32、毫秒时间戳 u32；其后是一个完整 H.264 Annex B 访问单元，关键帧带 SPS/PPS 和 IDR。时间和序号独立回绕。不要按接收间隔假设固定帧率，静止桌面可以长时间没有新帧。
