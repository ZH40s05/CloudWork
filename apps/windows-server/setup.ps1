# Windows PowerShell 5.1, per-user only. The NSIS host supplies these files in its private plug-in directory.
param([ValidateSet('Install','Remove')][string]$Mode, [version]$PackageVersion, [string]$ArchiveHash, [string]$HandoffHash, [switch]$SilentSetup)
$ErrorActionPreference='Stop'
$wrapper=$PSScriptRoot
$script:setupPhase='verify'; $script:failureCode=0
function Stop-Setup([int]$Code) {
  $script:failureCode=$Code; throw 'CloudWork setup stopped'
}
function Mark-Phase([string]$name) {
  $script:setupPhase=$name
  # Reporting is best effort. A reader holding the file must not abort setup.
  try { [IO.File]::WriteAllText((Join-Path $wrapper 'phase'),$name,[Text.Encoding]::ASCII) } catch [IO.IOException] {}
}
# Diagnostics are an allowlist, not an exception dump. No paths, command lines, links, or user data.
trap {
  $failure=$_; $code=$script:failureCode
  if (!$code) {
    $code=switch ($script:setupPhase) {
      'extract' {21}; 'identify' {18}; 'authorize' {17}; 'close' {13}
      'install' {22}; 'switch' {23}; 'register' {24}; 'remove' {25}; default {20}
    }
  }
  try {
    $name='CloudWork-Server-Setup-'+[guid]::NewGuid().ToString('N')+'.log'
    $ex=$failure.Exception.GetBaseException()
    $info=@(('UTC='+[DateTime]::UtcNow.ToString('o')),('Version='+$PackageVersion),('Mode='+$Mode),('Phase='+$script:setupPhase),('Code='+$code),('Type='+$ex.GetType().Name),('HRESULT='+$ex.HResult),('Line='+$failure.InvocationInfo.ScriptLineNumber))
    $log=[IO.File]::Open((Join-Path $env:TEMP $name),'CreateNew','Write','None')
    try {
      $body=[Text.Encoding]::ASCII.GetBytes(($info -join [Environment]::NewLine)); $log.Write($body,0,$body.Length)
    } finally { $log.Dispose() }
    [IO.File]::WriteAllText((Join-Path $wrapper 'report'),$name,[Text.Encoding]::ASCII)
  } catch {}
  exit $code
}
$productKey='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\CloudWorkHub'
$homePath=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'CloudWorkHub'
$desktopPath=[Environment]::GetFolderPath('DesktopDirectory')
$appEvent='Local\CloudWork.Server.App.'
$stage=Join-Path $wrapper 'cloudwork-server'
# FIXTURE_PATHS
if (![Environment]::Is64BitProcess -or [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) { Stop-Setup 10 }
if ($Mode -eq 'Install') {
  $zip=Join-Path $wrapper 'payload.zip'
  if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $ArchiveHash) { Stop-Setup 11 }
  Mark-Phase 'extract'
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [IO.Compression.ZipFile]::ExtractToDirectory($zip,$wrapper)
} else { [void][IO.Directory]::CreateDirectory($stage) }
# The bundled manager library lives next to the exact, unchanged ZIP payload.
$library=Join-Path $stage 'setup-library.ps1'
[IO.File]::Copy((Join-Path $wrapper 'library.ps1'),$library,$false)
Mark-Phase 'verify'
. $library -Root $homePath -Action Status
# FIXTURE_SHELL
if ($Root -ne $defaultRoot) { Stop-Setup 12 }
$uninstaller=Join-Path $Root 'Uninstall.exe'
$retained=Join-Path $Root 'setup-saved.json'
$menuLink=Join-Path $programs 'CloudWork Server.lnk'
$desktopLink=Join-Path $desktopPath 'CloudWork Server.lnk'
$shell=New-Object -ComObject WScript.Shell
$recordKey='CloudWork.Hub.Setup/1'
$exeName='CloudWorkServer.exe'
function Check-Shortcut($link) {
  Assert-Plain $link
  if (![IO.File]::Exists($link)) { return $false }
  $item=$shell.CreateShortcut($link)
  if ($item.TargetPath -match ('^'+[regex]::Escape($Root)+'\\release-[0-9a-f]{32}\\CloudWorkServer[.]exe$')) { return $true }
  if ($item.TargetPath -eq $powershell -and $item.Arguments -like ('*"'+$entry+'" -Action Menu')) { return $true }
  return $false
}
function Request-Exit($p,$directory,$version) {
  Initialize-HubQuery
  $admin=[CloudWorkProcessInfo]::Elevated($p.Id) -and ![CloudWorkProcessInfo]::Elevated($PID)
  $protocol=if ($version -in @([version]'0.5.16',[version]'0.5.17')) { 'legacy' } else { 'event' }
  $release=[IO.Path]::GetFileName($directory)
  $argsForHelper=@($p.Id,$p.StartTime.ToUniversalTime().Ticks,$release,$sid.Value,$protocol) -join ' '
  $file=Join-Path $wrapper 'handoff\PrepareUpgrade.exe'
  Assert-Plain $file
  $hold=[IO.File]::Open($file,'Open','Read','Read')
  try {
    if ((Get-FileHash -InputStream $hold -Algorithm SHA256).Hash -ne $HandoffHash) { Stop-Setup 11 }
    $info=[Diagnostics.ProcessStartInfo]::new($file,$argsForHelper)
    $info.WorkingDirectory=[Environment]::SystemDirectory; $info.UseShellExecute=$false; $info.CreateNoWindow=$true
    if ($admin) {
      Mark-Phase 'authorize'
      if ($SilentSetup) { Stop-Setup 17 }
      # Only this fixed GUI helper may prompt. Never elevate the installer, scripts or new service.
      $info.UseShellExecute=$true; $info.Verb='runas'
    }
    $worker=[Diagnostics.Process]::Start($info)
    Mark-Phase 'close'
    try {
      if (!$worker.WaitForExit(10000)) { Stop-Setup 13 }
      if ($worker.ExitCode -ne 0 -and !$p.HasExited) {
        if ($worker.ExitCode -in @(17,18)) { Stop-Setup $worker.ExitCode }
        Stop-Setup 13
      }
    } finally { $worker.Dispose() }
  } finally { $hold.Dispose() }
}
function Close-InstalledApp($conf) {
  Mark-Phase 'identify'
  [void](Get-Hub)
  $paths=@{}
  foreach ($release in @($conf.current,$conf.previous)) {
    if (!$release) { continue }
    $dir=Join-Path $Root $release
    if ($release -notmatch '^release-[0-9a-f]{32}$' -or ![IO.Directory]::Exists($dir)) { continue }
    $dir=Get-App $release; $exe=Join-Path $dir $exeName; Assert-Plain $exe
    $paths[$exe]=$dir
  }
  $session=[Diagnostics.Process]::GetCurrentProcess().SessionId
  $matchesHere=@(foreach ($candidate in (Get-Process -Name CloudWorkServer -ErrorAction SilentlyContinue)) {
    if ($candidate.SessionId -ne $session -or $candidate.HasExited) { continue }
    try { $path=Get-HubImage $candidate } catch { if ($candidate.HasExited) { continue }; throw }
    if ($paths.ContainsKey($path)) { $candidate }
  })
  if (!$matchesHere.Count) { return }
  if ($matchesHere.Count -ne 1) { Stop-Setup 13 }
  $p=$matchesHere[0]
  try {
    if ($p.HasExited) { return }
    # Keep the process object pinned and repeat the image check before handoff.
    $handle=$p.Handle; $exe=Get-HubImage $p; $dir=$paths[$exe]
    if (!$dir) { Stop-Setup 18 }
    $version=[version](Load-File (Join-Path $dir 'package.json')).version
    $original=(Get-FileHash -LiteralPath $exe).Hash
    $wasTray=$p.MainWindowHandle -eq [IntPtr]::Zero
    Mark-Phase 'close'
    Request-Exit $p $dir $version
    if (!$p.WaitForExit(7000)) { Stop-Setup 13 }
    $script:resumeUI=@{path=$exe;hash=$original;tray=$wasTray}
  } finally { $p.Dispose() }
}
function Restore-Window {
  if (!$resumeUI -or $Mode -ne 'Install') { return }
  $file=$resumeUI.path
  if ($setupComplete) {
    if (!$SilentSetup) { return } # The interactive Finish page owns its launch checkbox.
    $file=$script:installedExe
  } else {
    Assert-Plain $file
    if ((Get-FileHash -LiteralPath $file).Hash -ne $resumeUI.hash) { return }
  }
  $spec=[Diagnostics.ProcessStartInfo]::new($file)
  $spec.WorkingDirectory=Split-Path $file; $spec.UseShellExecute=$false
  if ($resumeUI.tray) { $spec.Arguments='--tray' }
  [Diagnostics.Process]::Start($spec).Dispose()
}
function Read-Registration {
  $r=Get-ItemProperty -LiteralPath $productKey -ErrorAction SilentlyContinue
  if ($r -and ($r.OwnerTag -ne $recordKey -or $r.InstallLocation -ne $Root)) { Stop-Setup 14 }
  if ((Test-Path -LiteralPath $uninstaller) -and (!$r -or (Get-FileHash -LiteralPath $uninstaller).Hash -ne $r.UninstallHash)) { Stop-Setup 14 }
  return $r
}
function Register-App($conf) {
  $target=Join-Path (Get-App $conf.current) $exeName
  if (![IO.File]::Exists($target)) { throw 'Missing desktop host' }
  if (!(Test-Path -LiteralPath $desktopLink) -or (Check-Shortcut $desktopLink)) {
    try {
      $link=$shell.CreateShortcut($desktopLink);$link.TargetPath=$target;$link.Arguments='';$link.WorkingDirectory=Split-Path $target;$link.IconLocation=$target+',0';$link.Save()
    } catch { Write-Warning 'Desktop shortcut unavailable; use the Start menu.' }
  }
  $new=Join-Path $wrapper 'remove.exe'
  $tmp=Join-Path $Root ([guid]::NewGuid().ToString('N')+'.tmp')
  [IO.File]::Copy($new,$tmp,$false)
  if ([IO.File]::Exists($uninstaller)) { [IO.File]::Replace($tmp,$uninstaller,($tmp+'.old')); [IO.File]::Delete($tmp+'.old') }
  else { [IO.File]::Move($tmp,$uninstaller) }
  $props=[ordered]@{OwnerTag=$recordKey;InstallLocation=$Root;UninstallHash=(Get-FileHash -LiteralPath $uninstaller).Hash;DisplayName='CloudWork 服务端';DisplayVersion=$PackageVersion.ToString();Publisher='CloudWork';DisplayIcon='"'+$target+'",0';UninstallString='"'+$uninstaller+'"';QuietUninstallString='"'+$uninstaller+'" /S'}
  if (!(Test-Path -LiteralPath $productKey)) { [void](New-Item -Path $productKey -Force) }
  foreach ($key in $props.Keys) { [void](New-ItemProperty -LiteralPath $productKey -Name $key -PropertyType String -Value $props[$key] -Force) }
  foreach ($key in 'NoModify','NoRepair') { [void](New-ItemProperty -LiteralPath $productKey -Name $key -PropertyType DWord -Value 1 -Force) }
}
function Install-App {
  $pkg=Load-File (Join-Path $stage 'package.json')
  if ($pkg.name -ne 'cloudwork-server' -or $pkg.target -ne 'win-x64' -or [version]$pkg.version -ne $PackageVersion) { Stop-Setup 11 }
  if ((Test-Path -LiteralPath $menuLink) -and !(Check-Shortcut $menuLink)) { Stop-Setup 14 }
  if (!(Test-Path -LiteralPath $Root)) {
    # First setup only installs. Let the user confirm the bind address before starting.
    Mark-Phase 'install'
    [void](Invoke-Manager 'Install')
  } elseif ([IO.File]::Exists($meta)) {
    $conf=Require-Install
    $current=Get-App $conf.current
    $v=[version](Load-File (Join-Path $current 'package.json')).version
    if ($v -gt $PackageVersion) { Stop-Setup 15 }
    $same=$v -eq $PackageVersion
    foreach ($name in @($exeName,'windows-server.ps1','data\app.so','flutter_windows.dll','node.exe')) {
      $path=Join-Path $current $name; Assert-Plain $path
      if ($same -and (![IO.File]::Exists($path) -or (Get-FileHash -LiteralPath $path).Hash -ne (Get-FileHash -LiteralPath (Join-Path $stage $name)).Hash)) { $same=$false }
    }
    if ($same) { Install-Manager $conf }
    else {
      Close-InstalledApp $conf
      Mark-Phase 'switch'
      [void](Invoke-Manager 'Upgrade')
    }
  } elseif ([IO.File]::Exists($retained)) {
    $saved=Load-File $retained
    if ($saved.owner -ne $recordKey -or $saved.config.product -ne 'CloudWork.Hub/1') { Stop-Setup 14 }
    if ([version]$saved.version -gt $PackageVersion) { Stop-Setup 15 }
    Mark-Phase 'install'
    $conf=$saved.config; Validate-Config $conf
    $conf.current=Add-Release; $conf.previous=''
    Save-File $meta $conf; Install-Manager $conf
  } else { Stop-Setup 14 }
  Mark-Phase 'register'
  $conf=Require-Install; Register-App $conf
  $script:installedExe=Join-Path (Get-App $conf.current) $exeName
  if ([IO.File]::Exists($retained)) { [IO.File]::Delete($retained) }
}
function Remove-App($installed) {
  if (!$installed -or [version]$installed.DisplayVersion -ne $PackageVersion) { Stop-Setup 14 }
  $conf=Require-Install
  $current=Get-App $conf.current
  $version=(Load-File (Join-Path $current 'package.json')).version
  if ([version]$version -gt $PackageVersion) { Stop-Setup 15 }
  # Only a private, validated release tree is disposable. Never traverse the user data or backup trees.
  $releases=@(Get-ChildItem -LiteralPath $Root -Directory -Force | Where-Object { $_.Name -match '^release-[a-f0-9]{32}$' })
  foreach ($dir in $releases) {
    [void](Get-App $dir.Name)
    if (Get-ChildItem -LiteralPath $dir.FullName -Recurse -Force -Attributes ReparsePoint) { Stop-Setup 14 }
  }
  $login=(Get-ItemProperty -LiteralPath $registry -ErrorAction SilentlyContinue).CloudWorkHub
  Close-InstalledApp $conf
  Mark-Phase 'remove'
  Stop-Hub
  if ($login -in @($loginCommand,$trayLogin)) { [void](Invoke-Manager 'LoginOff') }
  Save-File $retained @{owner=$recordKey;version=$version;config=$conf}
  foreach ($link in @($menuLink,$desktopLink)) { if (Check-Shortcut $link) { [IO.File]::Delete($link) } }
  foreach ($dir in $releases) { [IO.Directory]::Delete($dir.FullName,$true) }
  [IO.File]::Delete($entry); [IO.File]::Delete($meta)
  [IO.File]::Delete($uninstaller)
  Remove-Item -LiteralPath $productKey -Force
}
$resumeUI=$null; $setupComplete=$false; $barrier=$null
$guard=[Threading.Mutex]::new($false,'Local\CloudWork.Hub.'+$sid.Value)
try {
  try { $acquired=$guard.WaitOne(5000) } catch [Threading.AbandonedMutexException] { $acquired=$true }
  if (!$acquired) { Stop-Setup 16 }
  try {
    Assert-Plain $Root; if (Test-Path -LiteralPath $Root) { Assert-Private }
    foreach ($file in @($retained,$uninstaller)) { Assert-Plain $file }
    $registration=Read-Registration
    $barrier=[Threading.EventWaitHandle]::new($false,[Threading.EventResetMode]::ManualReset,$appEvent+'Installing.'+$sid.Value)
    if ($Mode -eq 'Install') { Install-App } else { Remove-App $registration }
    $setupComplete=$true
  } finally { $guard.ReleaseMutex() }
} finally {
  $guard.Dispose()
  if ($barrier) { $barrier.Dispose() }
  try { Restore-Window } catch { Write-Warning 'Use the Start menu to reopen the management window.' }
}
exit 0
