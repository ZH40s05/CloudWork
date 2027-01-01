param([switch]$Dev)
$ErrorActionPreference = 'Stop'
$exe = if ($Dev) { 'CloudWorkDev.exe' } else { 'CloudWork.exe' }
$channel = if ($Dev) { '/define:CLOUDWORK_DEV' } else { '/define:CLOUDWORK_STABLE' }
Push-Location $PSScriptRoot
try {
  & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /codepage:65001 /target:winexe /win32icon:CloudWork.ico /platform:x64 /optimize+ /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.ServiceProcess.dll /r:System.Web.Extensions.dll $channel "/out:$exe" Tray.cs (Resolve-Path -LiteralPath '../../packages/windows-usb/Receiver.cs').Path
  if ($LASTEXITCODE) { throw 'Tray compilation failed' }
  $hashes = [ordered]@{}
  foreach ($file in @('Tray.cs', '../../packages/windows-usb/Receiver.cs', 'build-tray.ps1', 'CloudWork.ico', $exe)) {
    $hashes[$file] = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant()
  }
  $hashes | ConvertTo-Json | Set-Content -Encoding Ascii "$exe.inputs.json"
} finally { Pop-Location }
