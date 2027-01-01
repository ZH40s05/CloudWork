# Android 受控客户端 · 开发预览

这不是手机管理后台。Android 13（API 33）及以上手机通过用户发起的 WSS 连接加入新版 CloudWork 服务端，不在手机上监听端口。没有开机自启或后台自动接入。系统浏览器访问管理页是独立功能，APK 不使用管理密钥。

## 本机接入

1. 从可信来源取得开发 APK 和 SHA-256。安装后填入服务端的设备地址，例如 `192.168.10.20:7576`。初次绑定填写设备接入密码，不要填管理地址、管理员令牌或系统密码。
2. 按需开启「执行应用内命令」「共享手机屏幕」「允许点击和滑动」。手势需同时启用屏幕和系统无障碍服务；若系统或管理员不允许，保留命令或只读，不绕过限制。
3. 允许显示前台通知。逐组核对管理页的六组服务器身份码，再确认本次权限。共享时还需每次在手机上接受系统录屏对话框。使用者应事先关闭不宜共享的页面和通知。
4. 停止请使用主界面或通知上的「立即停止」。锁屏、关闭屏幕、系统收回投影、旋转、断线或 60 分钟到期会结束本次会话。短暂网络中断要等待心跳超时才会被发现。再次接入需要手机上重新确认。
5. 仅保存一台服务器。换服务器前先停止并清除本机配对，旧服务器可独立撤销对应记录。卸载后没有自动恢复身份的渠道。

## 设备工具

`devices` → `select_device` 返回实际开放的工具和平台。手机不声明桌面 SSH、固定任务、USB、常驻遥测或后台窗口控制，服务端不能远程打开手机的新权限。

- `android_exec`：`{"command":"pwd; id","timeoutMs":5000}`。使用 `/system/bin/sh -c`，以应用 UID 执行，没有 root、调试桥、交互终端或系统级软件安装权。超时 1–60 秒，默认 15 秒，分别截取最多 128 KiB 输出。仅对受信管理员开放：任意命令可能读取或改动本应用文件、启动子进程；停止会话不回滚已执行命令。
- `get_desktop_state`：返回本次投影的原始像素尺寸和 JPEG 图片，不等于桌面端的持续 H.264 直播。系统受保护内容不保证可见。
- `run_steps`：例如 `{"steps":[{"click":{"x":120,"y":300}},{"drag":{"from_x":240,"from_y":600,"to_x":240,"to_y":250,"duration_ms":450}}],"observe":{}}`。仅前台像素坐标，另支持 `double_click`，没有控件树或文字读取权限。坐标以最近截图为准；失败先观察，不自动重放。
- `get_guide`：返回平台说明。本次未启用的能力不会通过 `select_device` 宣告。

## 身份、构建与验证

使用原生 Java 和 SDK 36，不需要在手机安装 Node 或开启 USB 调试。采用与桌面端相同的公钥核对、TLS 会话绑定和 Ed25519 挑战签名；设备令牌与私钥使用 [Android Keystore](https://developer.android.com/privacy-and-security/keystore) 的 AES-GCM 密钥加密存放。手机使用独立协议 `mobileV:1 / policyV:3`，老服务端没有预检入口时拒绝接入。

构建还需 [Bouncy Castle 1.83](https://repo.maven.apache.org/maven2/org/bouncycastle/bcprov-jdk18on/1.83/bcprov-jdk18on-1.83.jar)（`org.bouncycastle:bcprov-jdk18on:1.83`）。将原始 JAR 放入 `dist/build-inputs/` 或用 `--provider` 指定，SHA-256 为 `82cf3a2af766c3bc874f6d36b9f20a8b99a8f09762dc776e8a227a45d8daaafb`。构建脚本先校验摘要，再用 SDK 自带 R8 裁剪并附带上游许可。此依赖用于缺少系统 Ed25519 提供方的 Android 13 设备，不更改服务端签名协议。

在装有 JDK 17、Android SDK Platform 36 和 Build Tools 36.0.0 的构建机设置 `ANDROID_SDK_ROOT`。在仓库根目录执行：

```sh
python3 deploy/build-android.py dist/CloudWork-Android-dev.apk --key "$HOME/.local/share/cloudwork-test/dev.p12"
node --test android.test.mjs
```

只使用开发签名，默认使用本地测试密码，可通过 `CW_ANDROID_DEV_PASS` 设置。请将签名文件置于受保护的个人目录，勿提交，不得当作生产发布密钥。安装时系统可能要求卸载使用不同测试签名的旧包。

### 在一次性模拟器上验证应用命令

仅限已启动、已解锁的专用 Android 13+ AVD。将示例序列号换成 `adb devices` 中对应的 `emulator-数字`。安装的是单独的 `io.cloudwork.smoke` 测试包，只有网络权限，不能操作屏幕。不要把这个包交给用户。

```sh
python3 deploy/build-android.py dist/android-smoke.apk --test-only --key "$HOME/.local/share/cloudwork-test/dev.p12"
adb -s emulator-5554 install -r -t dist/android-smoke.apk
node deploy/smoke-android.mjs emulator-5554
```

脚本启动临时回环服务端并创建一次性口令，使用生产源码里的 `DeviceSocket`、`Identity`、`Command` 完成签名注册、密钥封存和重连，再由 MCP 发一条固定命令，校验标准输出、标准错误、退出码和设备本地超时。测试不使用现有管理服务或配对，也不授予通知、录屏或无障碍权限。协议通过不等同于手机手势验收。

### 屏幕与撤权验收

在测试手机上安装普通开发 APK。先只开启共享，检查 `get_desktop_state` 的图像和分辨率，确认此时不能调用 `run_steps`。停止后重新勾选共享和手势，在测试页面点击、滑动并用 `observe` 对照画面；分别从通知、系统投影指示和无障碍设置停止，确认设备离线、旧连接不能继续操作。

应在 API 33、34、35、36 和厂商系统上分别验收签名、错误证书、撤销、命令超时、录屏拒绝与停止、旋转、黑屏保护、断网和手势开关。[MediaProjection](https://developer.android.com/media/grow/media-projection) 及[前台服务](https://developer.android.com/develop/background-work/services/fgs/changes)按系统限制使用。开发包未获商店审核；[Google Play 无障碍政策](https://support.google.com/googleplay/android-developer/answer/10964491?hl=en)限制自主操作用途，不以残障辅助工具名义分发。

## 原生 HarmonyOS（规划，未构建 HAP）

- 用 [Network Kit WebSocket 参考](https://raw.githubusercontent.com/openharmony/docs/master/zh-cn/application-dev/reference/apis-network-kit/js-apis-webSocket.md)核对 `ohos.permission.INTERNET` 和连接生命周期；以 [HUKS](https://developer.huawei.com/consumer/cn/doc/HarmonyOS-Guides/huks-key-use-overview)及[密钥用途说明](https://raw.githubusercontent.com/openharmony/docs/master/zh-cn/application-dev/security/UniversalKeystoreKit/huks-key-use-overview.md)验证算法与用户隔离。优先手填或扫码；服务发现、TLS 绑定和公钥检查均为真机验收项。
- [长时任务](https://raw.githubusercontent.com/openharmony/docs/master/zh-cn/application-dev/task-management/continuous-task.md)要求实际业务类型与用户可感知状态；通知停止、系统冻结和重启时均需撤销在线状态。不假设常驻，不把系统应用能力视为普通第三方权限。
- [AVScreenCapture 指南](https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/avscreencapture-c-basic-process/)和[基础流程](https://raw.githubusercontent.com/openharmony/docs/master/zh-cn/application-dev/media/media/avscreencapture-c-basic-process.md)作为屏幕共享原型入口，只用系统授权路径；设备型号、签名和 API 版本影响可用性。按拒绝授权、锁屏、停录、进程死亡验收。
- [辅助扩展](https://developer.huawei.com/consumer/cn/doc/harmonyos-references/js-apis-application-accessibilityextensionability/)及[上下文接口](https://raw.githubusercontent.com/openharmony/docs/master/zh-cn/application-dev/reference/apis-accessibility-kit/js-apis-inner-application-accessibilityExtensionContext.md)有节点/手势能力的接口描述，但不证明普通商业应用可以获得相应授权或通过上架审核。先验证自身应用控制，不承诺全局输入、第三方进程列表、系统终端或 USB/IP。

华为开发者站部分页面为动态文档，本次仅取得入口；接口细节用 OpenHarmony 公开文档交叉核对，不能替代目标 HarmonyOS SDK、AppGallery 审核与零售真机确认。
