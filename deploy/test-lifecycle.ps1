#requires -Version 5.1
# Disposable OFFLINE Windows x64 guest only. Use a fresh local standard user CloudWorkLab.
# Take a VM snapshot first and restore it after success OR failure. No automatic cleanup.
# ConfirmSnapshot is operator attestation, not a hypervisor API. Never use a normal workstation.
# Supply trusted absolute paths and independently verified hashes of reviewed USB-free NSIS flows
# (>=0.3.5). Same package twice tests overwrite only, not a cross-version upgrade.
# Example: .\test-lifecycle.ps1 -ExpectedComputer CW-LAB -ConfirmSnapshot `
#   -Installer $first -Sha256 $firstHash -UpgradeInstaller $second -UpgradeSha256 $secondHash
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$ExpectedComputer,
    [switch]$ConfirmSnapshot,
    [Parameter(Mandatory)][string]$Installer,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$Sha256,
    [Parameter(Mandatory)][string]$UpgradeInstaller,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$UpgradeSha256
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if (!$ConfirmSnapshot -or $env:OS -ne 'Windows_NT' -or ![Environment]::Is64BitProcess -or
    $ExpectedComputer -ne [Environment]::MachineName) { throw 'Wrong snapshot guest or host process' }
$machine = Get-CimInstance Win32_ComputerSystem
if ($machine.Model -notmatch '^(Virtual Machine|VMware Virtual Platform|VMware[0-9,]+|VirtualBox|KVM|Standard PC \(.*\))$' -or
    !$machine.HypervisorPresent -or $machine.PartOfDomain) { throw 'Unsupported VM or joined machine' }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($identity.Name -ne "$ExpectedComputer\CloudWorkLab" -or
    $identity.Groups.Value -contains 'S-1-5-32-544') { throw 'Require dedicated non-admin lab user' }

$local = [Environment]::GetFolderPath('LocalApplicationData')
$menu = [Environment]::GetFolderPath('Programs')
if ($local -ne "$env:USERPROFILE\AppData\Local" -or $local -ne $env:LOCALAPPDATA -or
    $menu -ne "$env:USERPROFILE\AppData\Roaming\Microsoft\Windows\Start Menu\Programs") { throw 'Missing or redirected profile' }
$app = Join-Path $local 'Programs\CloudWork'
$state = Join-Path $local 'CloudWork'
$shortcut = Join-Path $menu 'CloudWork.lnk'
$entry = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\CloudWork'
$run = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$helper = 'HKLM:\SYSTEM\CurrentControlSet\Services\CloudWorkUsbHelper'

function Assert-LocalPath([string]$path) {
    if ($path -notmatch '^[a-z]:\\' -or [IO.DriveInfo]::new($path.Substring(0,3)).DriveType -ne 'Fixed') {
        throw 'Only local fixed drives supported'
    }
    for ($part = $path; $part; $part = [IO.Path]::GetDirectoryName($part)) {
        if ((Test-Path -LiteralPath $part) -and ((Get-Item -LiteralPath $part -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Refusing redirected path'
        }
    }
}

function Assert-Isolated {
    if ((Test-Path -LiteralPath $helper) -or (Test-Path -LiteralPath "$state\data\usbip-setup.json") -or
        ((Test-Path $run) -and (Get-Item $run).GetValueNames() -contains 'CloudWork') -or
        [Diagnostics.Process]::GetProcessesByName('CloudWork').Length) { throw 'Unexpected USB setup, autostart or running client' }
}
function Assert-Uninstalled {
    Assert-Isolated
    foreach ($path in $app,$entry,$shortcut) {
        if (Test-Path -LiteralPath $path) { throw 'Program, uninstall registration or shortcut present' }
    }
}

function Get-LabPackage([string]$path, [string]$digest) {
    Assert-LocalPath $path
    $file = Get-Item -LiteralPath $path
    if ($file.PSIsContainer) { throw 'Not a package file' }
    if ($file.Name -notmatch '^CloudWork-Client-(\d+\.\d+\.\d+)(-[a-z0-9][a-z0-9-]{0,39})?-win-x64\.exe$') { throw 'Invalid installer name' }
    $version = [version]$Matches[1]
    $display = $Matches[1] + $Matches[2]
    if ($version -lt [version]'0.3.5' -or (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash -ne $digest) {
        throw 'Old or unexpected package'
    }
    return @{Path=$file.FullName; Version=$version; Display=$display; Hash=$digest}
}

function Invoke-Silent($path, $digest) {
    Assert-Isolated
    Assert-LocalPath $path
    if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $digest) { throw 'Executable changed' }
    $p = Start-Process -FilePath $path -ArgumentList '/S' -Wait -PassThru
    if ($p.ExitCode -ne 0) { throw "NSIS failed: $($p.ExitCode)" }
    Assert-Isolated
}

function Install-PackageUnderTest($package) {
    Invoke-Silent $package.Path $package.Hash
    foreach ($name in 'CloudWork.exe','node.exe','clients\windows\tray.mjs','driver\cua-driver.exe','Uninstall.exe') {
        if (!(Test-Path -LiteralPath "$app\$name" -PathType Leaf)) { throw "Missing $name" }
    }
    $manifest = Get-Content -LiteralPath "$app\package.json" -Raw | ConvertFrom-Json
    $registration = Get-ItemProperty $entry
    if ($registration.DisplayVersion -ne $package.Display -or $manifest.version -ne $package.Version.ToString() -or
        $registration.UninstallString -ne ('"' + $app + '\Uninstall.exe"') -or !(Test-Path -LiteralPath $shortcut -PathType Leaf)) {
        throw 'Invalid registration, installed version or shortcut'
    }
}

function Assert-Preserved {
    foreach ($path in $markers.Keys) {
        if ((Get-FileHash -LiteralPath $path).Hash -ne $markers[$path]) { throw 'Synthetic data changed' }
    }
}

foreach ($path in $app,$state,$shortcut) { Assert-LocalPath $path }
Assert-Uninstalled
if (Test-Path -LiteralPath $state) { throw 'Existing user data root' }
$first = Get-LabPackage $Installer $Sha256
$next = Get-LabPackage $UpgradeInstaller $UpgradeSha256
if ($next.Version -lt $first.Version) { throw 'Downgrade not supported' }
if ($next.Version -eq $first.Version) { Write-Warning 'Same version: overwrite test only' }

Install-PackageUnderTest $first
$data = Join-Path $state 'data'
Assert-LocalPath $data
if ((Test-Path -LiteralPath $data) -and (Get-ChildItem -LiteralPath $data -Force)) { throw 'Unexpected profile contents' }
[void]([IO.Directory]::CreateDirectory("$data\device"))
$markers = @{}
foreach ($name in 'device\device.json','permissions.json','update-settings.json') {
    $path = Join-Path $data $name
    $value = @{synthetic=[guid]::NewGuid().ToString()} | ConvertTo-Json
    [void](New-Item -ItemType File -Path $path -Value $value)
    $markers[$path] = (Get-FileHash -LiteralPath $path).Hash
}
$previous = (Get-FileHash -LiteralPath "$app\CloudWork.exe").Hash
Install-PackageUnderTest $next
Assert-Preserved
# Assert that even a same-version overwrite really took the manual backup path.
$copies = @(Get-ChildItem -LiteralPath "$state\backups" -File -Recurse -Filter CloudWork.exe)
if ($copies.Count -ne 1 -or (Get-FileHash -LiteralPath $copies[0].FullName).Hash -ne $previous) {
    throw 'Previous client backup missing or changed'
}
$uninstaller = Join-Path $app 'Uninstall.exe'
Invoke-Silent $uninstaller (Get-FileHash -LiteralPath $uninstaller).Hash
Assert-Uninstalled
Assert-Preserved
Install-PackageUnderTest $next
Assert-Preserved
Write-Output "PASS: $($first.Version) -> $($next.Version), uninstall, reinstall. Restore snapshot now."
