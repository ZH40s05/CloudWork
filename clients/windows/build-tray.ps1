$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
try {
  & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll /out:CloudWork.exe Tray.cs
  if ($LASTEXITCODE) { throw 'Tray compilation failed' }
  $hashes = [ordered]@{}
  foreach ($file in @('Tray.cs', 'build-tray.ps1', 'CloudWork.exe')) {
    $hashes[$file] = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant()
  }
  $hashes | ConvertTo-Json | Set-Content -Encoding Ascii 'CloudWork.exe.inputs.json'
} finally { Pop-Location }
