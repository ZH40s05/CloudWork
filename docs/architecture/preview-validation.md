# 观看链路验证与复现

## 本轮对照

Windows x64 VM，系统 Media Foundation，Edge 159 无头模式。使用 1280 × 800 的合成文字和色块，每场景 3 秒。同一编码器分别使用 8、12 FPS，码率计算不变；不截取真实桌面，不发送真实键鼠事件。

| 场景 | 目标帧率 | 稳态样本数 | 标记到画布均值 | 最大值 | 收到字节 | 绘制 / 收到帧 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 滚动 | 8 | 9 | 68.7 ms | 113 ms | 606959 | 23 / 24 |
| 滚动 | 12 | 10 | 54.2 ms | 80 ms | 595657 | 36 / 36 |
| 拖窗 | 8 | 9 | 69.2 ms | 113 ms | 538855 | 24 / 24 |
| 拖窗 | 12 | 10 | 52.8 ms | 78 ms | 551571 | 36 / 36 |

- 每 207 毫秒切换合成标记。用同一台虚拟机的时钟，从预定切换时刻算到 SDK 调用画布绘制后，读取标记 ID 对齐样本。只计第 5 次及之后实际出现的标记，不给缺失标记补值。8 FPS 最后一帧早于第 14 次切换，因此少一个样本。字节含 CWV1 头，不含 WebSocket 和 TCP 头。
- 第一场浏览器冷启动首帧约 755 ms，跳过 1 个陈旧帧；随后三场首帧分别约 173、199、176 ms。不能用不同冷启动条件比较首帧，也不能用一次相位对比推导所有操作都更快。
- 独立编码试验中，静止场景两档都只输出一个关键帧；动态帧平均间隔约从 125 降至 83 ms。拖窗字节数略增，不能承诺提速必然省流。
- 浏览器试验经本机 WebSocket 直达实际 SDK，含采样等待、绘图、编码、进程管道、传输、解码与画布 API，不含真实输入上行、应用响应、Hub 中继、广域网或显示器扫描。没有验证具体硬件解码路径。另以 Hub TLS 回环测试快慢双观看者：快端 4/4 帧，受阻端 2 个关键帧，未触发全局降档。

## 如何复现

在已安装依赖的独立 Windows 工作区根目录运行以下 PowerShell。测试在新临时目录创建合成 H.264、测试二进制与独立浏览器配置，不接触现有配置。结束并确认浏览器退出后，再清理该临时目录。

```powershell
$root = (Get-Location).Path
$csc = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$edge = Join-Path ${env:ProgramFiles(x86)} 'Microsoft/Edge/Application/msedge.exe'
$source = (Resolve-Path 'clients/windows/Preview.cs').Path
$bench = (Resolve-Path 'tests/preview/PreviewBench.cs').Path
$tmp = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('cw-media-'+[guid]::NewGuid()))
Push-Location $tmp.FullName
try {
  $flags = @('/nologo','/codepage:65001','/unsafe','/platform:x64','/optimize+','/target:exe','/r:System.Drawing.dll','/r:System.Windows.Forms.dll')
  & $csc @flags /out:CloudWorkPreview.exe $source
  if ($LASTEXITCODE) { throw 'preview' }
  & $csc @flags /out:Bench.exe /main:PreviewBench $source $bench
  if ($LASTEXITCODE) { throw 'bench' }
  node (Join-Path $root 'tests/preview/benchmark.mjs')
  if ($LASTEXITCODE) { throw 'encode' }
  node (Join-Path $root 'tests/preview/benchmark-viewer.mjs') $edge
  if ($LASTEXITCODE) { throw 'viewer' }
} finally { Pop-Location }
```

慢端及断线实验运行 `npm run test:preview`。检查实时质量时同时看采集、Hub 与[观看 SDK](../../packages/preview-sdk/README.md) 的队列、丢帧和恢复统计；不要把网络往返时间当作画面响应。
