# Build on Windows x64 with updated system WinMetadata. No runtime SDK dependency.
$ErrorActionPreference='Stop'
$fx="$env:windir\Microsoft.NET\Framework64\v4.0.30319"
$meta="$env:windir\System32\WinMetadata"
$refs=@('Foundation','Graphics','UI','Storage','System')|ForEach-Object {"/r:$meta\Windows.$_.winmd"}
& "$fx\csc.exe" /nologo /codepage:65001 /platform:x64 /optimize+ `
    /r:System.Runtime.dll /r:System.Drawing.dll /r:System.Runtime.InteropServices.dll /r:System.Collections.dll `
    /r:System.Runtime.WindowsRuntime.dll /r:System.Runtime.InteropServices.WindowsRuntime.dll `
    $refs "/out:$PSScriptRoot\CloudWorkCapture.exe" "$PSScriptRoot\DesktopCapture.cs"
if($LASTEXITCODE){throw 'CloudWorkCapture build failed; use a build host with IDisplayGraphicsCaptureSession metadata.'}
