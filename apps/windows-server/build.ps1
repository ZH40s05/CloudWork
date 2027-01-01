# Windows x64 · .NET Framework 4.8 + Flutter 3.50.3. Pass the official WebView2 SDK nupkg.
param([Parameter(Mandatory=$true)][string]$WebViewSdk)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
$WebViewSdk=(Resolve-Path -LiteralPath $WebViewSdk).Path
if ((Get-FileHash -LiteralPath $WebViewSdk).Hash -ne 'ef128016dd1e51c59178c827ed5b8aa3322c57afa8675d930f8109505542ad74') { throw 'Use Microsoft.Web.WebView2 1.0.2903.40' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
Push-Location $PSScriptRoot
try {
  if (Test-Path -LiteralPath 'build') { throw 'Build into a clean directory' }
  [void][IO.Directory]::CreateDirectory((Join-Path $PSScriptRoot 'build'))
  $zip=[IO.Compression.ZipFile]::OpenRead($WebViewSdk)
  try {
    $files=@{'lib/net462/Microsoft.Web.WebView2.Core.dll'='Microsoft.Web.WebView2.Core.dll';'lib/net462/Microsoft.Web.WebView2.WinForms.dll'='Microsoft.Web.WebView2.WinForms.dll';'runtimes/win-x64/native/WebView2Loader.dll'='WebView2Loader.dll';'LICENSE.txt'='WebView2-LICENSE.txt';'NOTICE.txt'='WebView2-NOTICE.txt'}
    foreach ($pair in $files.GetEnumerator()) {
      [IO.Compression.ZipFileExtensions]::ExtractToFile($zip.GetEntry($pair.Key),(Join-Path $PSScriptRoot ('build/'+$pair.Value)))
    }
  } finally { $zip.Dispose() }
  & "$env:WINDIR/Microsoft.NET/Framework64/v4.0.30319/csc.exe" /nologo /codepage:65001 /target:winexe /win32icon:../../clients/windows/CloudWork.ico /platform:x64 /optimize+ /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.ServiceProcess.dll /r:System.Web.Extensions.dll /r:build/Microsoft.Web.WebView2.Core.dll /r:build/Microsoft.Web.WebView2.WinForms.dll /resource:desktop.js,desktop.js /out:build/CloudWorkServer.exe /define:CLOUDWORK_HUB ServerApp.cs (Resolve-Path -LiteralPath '../../packages/windows-usb/Receiver.cs').Path
  if ($LASTEXITCODE) { throw 'Windows server UI compilation failed' }
  & "$env:WINDIR/Microsoft.NET/Framework64/v4.0.30319/csc.exe" /nologo /codepage:65001 /target:winexe /win32icon:../../clients/windows/CloudWork.ico /platform:x64 /optimize+ /out:build/PrepareUpgrade.exe PrepareUpgrade.cs
  if ($LASTEXITCODE) { throw 'Windows setup helper compilation failed' }
  $hashes = [ordered]@{}
  foreach ($file in @('ServerApp.cs','../../packages/windows-usb/Receiver.cs','PrepareUpgrade.cs','build/PrepareUpgrade.exe','desktop.js','build.ps1','../../clients/windows/CloudWork.ico','build/CloudWorkServer.exe')) {
    $hashes[$file]=(Get-FileHash -LiteralPath $file).Hash.ToLowerInvariant()
  }
  $hashes | ConvertTo-Json | Set-Content -Encoding Ascii 'build/desktop.inputs.json'
} finally { Pop-Location }
