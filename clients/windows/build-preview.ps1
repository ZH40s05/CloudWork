# System Media Foundation, DXGI and .NET only. No external codec binaries.
$ErrorActionPreference='Stop'
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /codepage:65001 /platform:x64 /optimize+ /unsafe /target:exe `
    /r:System.Drawing.dll /r:System.Windows.Forms.dll "/out:$PSScriptRoot\CloudWorkPreview.exe" "$PSScriptRoot\Preview.cs"
if($LASTEXITCODE){throw 'CloudWorkPreview build failed'}
