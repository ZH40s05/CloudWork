# Windows PowerShell 5.1. Per-user manager; never registers an elevated service.
[CmdletBinding()]
param(
  [ValidateSet('Menu','Install','Configure','Start','Open','Status','Stop','Upgrade','Rollback','LoginOn','LoginOff')]
  [string]$Action='Menu',
  [string]$Root=(Join-Path $env:LOCALAPPDATA 'CloudWorkHub'),
  [string]$Bind, [int]$WebPort, [int]$DevicePort, [string]$PublicName, [switch]$Tray
 )
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = [Text.UTF8Encoding]::new($false)
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$defaultRoot = Join-Path $env:LOCALAPPDATA 'CloudWorkHub'
$Root = [IO.Path]::GetFullPath($Root).TrimEnd('\')
if ($Root -notmatch '^[A-Za-z]:\\.+' -or $Root -match '["%;\r\n]' -or $Root.Contains('..')) { throw '请使用本地用户目录中的专用路径。' }
$meta = Join-Path $Root 'cloudwork-hub.json'
$state = Join-Path $Root 'running.json'
$data = Join-Path $Root 'data'
$registry = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$programs = [Environment]::GetFolderPath('Programs')
$entry = Join-Path $Root 'windows-server.ps1'
$argumentsForLogin = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "'+$entry+'" -Action Start'
$powershell = Join-Path $PSHOME 'powershell.exe'
$loginCommand = '"'+$powershell+'" '+$argumentsForLogin
$trayLogin = $loginCommand+' -Tray'
$boundOptions = $PSBoundParameters

function Assert-Plain([string]$Path) {
  $p = [IO.Path]::GetFullPath($Path)
  while ($p) {
    if (Test-Path -LiteralPath $p) {
      $e = Get-Item -LiteralPath $p -Force
      if ($e.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '不允许重解析点或目录连接。' }
    }
    $parent = [IO.Directory]::GetParent($p)
    if (!$parent) { break }; $p = $parent.FullName
  }
}
function Assert-Private {
  Assert-Plain $Root
  $acl = (Get-Item -LiteralPath $Root -Force).GetAccessControl()
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin @($sid.Value,'S-1-5-32-544')) { throw '安装目录不属于当前用户。' }
  foreach ($ace in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
    if ($ace.AccessControlType -eq 'Allow' -and $ace.IdentityReference.Value -notin @($sid.Value,'S-1-5-18','S-1-5-32-544')) { throw '安装目录不是私有目录。' }
  }
  foreach ($path in @($meta,$state,$data,$entry)) { Assert-Plain $path }
}
function New-Private {
  Assert-Plain $Root
  if (Test-Path -LiteralPath $Root) { throw '目录已存在，请选择升级或换用空路径。' }
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetAccessRuleProtection($true,$false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit, ObjectInherit','None','Allow'))
  [void][IO.Directory]::CreateDirectory($Root,$acl)
  Assert-Private
}
function Save-File($Path,$Value) {
  $tmp = Join-Path $Root ([guid]::NewGuid().ToString('N')+'.tmp')
  [IO.File]::WriteAllText($tmp,($Value | ConvertTo-Json -Depth 5 -Compress),$utf8)
  if ([IO.File]::Exists($Path)) { [IO.File]::Replace($tmp,$Path,($tmp+'.old')); [IO.File]::Delete($tmp+'.old') } else { [IO.File]::Move($tmp,$Path) }
}
function Load-File($Path) { return ([IO.File]::ReadAllText($Path,$utf8) | ConvertFrom-Json) }
function Get-App($Name) {
  if ($Name -notmatch '^release-[a-f0-9]{32}$') { throw '版本目录名无效。' }
  $path = Join-Path $Root $Name; Assert-Plain $path
  foreach ($file in @('node.exe','package.json','server\hub.mjs','server\identity-win.ps1','windows-server.ps1')) {
    $child = Join-Path $path $file; Assert-Plain $child
    if (![IO.File]::Exists($child)) { throw ('安装文件缺失：'+$file) }
  }
  $pkg = Load-File (Join-Path $path 'package.json')
  if ($pkg.name -ne 'cloudwork-server' -or $pkg.target -ne 'win-x64') { throw '非 CloudWork Windows 服务端版本。' }
  return $path
}
function Require-Install {
  Assert-Private
  $conf = Load-File $meta
  if ($conf.product -ne 'CloudWork.Hub/1') { throw '非 CloudWork 服务端目录。' }
  [void](Get-App $conf.current)
  return $conf
}
function Copy-Tree($Source,$Destination) {
  $dir = [IO.Directory]::CreateDirectory($Destination)
  # Avoid a provider lookup and Join-Path pipeline for every runtime file.
  foreach ($f in ([IO.DirectoryInfo]::new($Source)).EnumerateFileSystemInfos()) {
    if ($f.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '拒绝复制重解析点。' }
    $to = [IO.Path]::Combine($dir.FullName,$f.Name)
    if ($f.Attributes -band [IO.FileAttributes]::Directory) { Copy-Tree $f.FullName $to } else { [IO.File]::Copy($f.FullName,$to,$false) }
  }
}
function Add-Release {
  if ($Root.StartsWith($PSScriptRoot+'\',[StringComparison]::OrdinalIgnoreCase) -or $PSScriptRoot -eq $Root) { throw '请在解压后的独立服务端包中安装或升级。' }
  $pkg = Load-File (Join-Path $PSScriptRoot 'package.json')
  if ($pkg.name -ne 'cloudwork-server' -or $pkg.target -ne 'win-x64') { throw '不是 CloudWork Windows 服务端包。' }
  $name = 'release-'+[guid]::NewGuid().ToString('N')
  $dest = Join-Path $Root $name
  [void][IO.Directory]::CreateDirectory($dest)
  $desktop = @('CloudWorkServer.exe','data','flutter_windows.dll','LICENSE.windows_flutter.md','Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll','WebView2-LICENSE.txt','WebView2-NOTICE.txt')
  $payload = @('node.exe','package.json','Node-LICENSE.txt','PLATFORMS.md','mobile-platforms.md','cloudwork-server.cmd','windows-server.cmd','windows-server.ps1','server','node_modules','packages','windows-usb')
  if (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'CloudWorkServer.exe')) { $payload += $desktop }
  foreach ($file in $payload) {
    $source = Join-Path $PSScriptRoot $file
    if ($file -in @('windows-usb','mobile-platforms.md') -and !(Test-Path -LiteralPath $source)) { continue }
    Assert-Plain $source; $to = Join-Path $dest $file
    if ([IO.Directory]::Exists($source)) { Copy-Tree $source $to } else { [IO.File]::Copy($source,$to,$false) }
  }
  [void](Get-App $name); return $name
}
function Validate-Config($conf) {
  if ($conf.web -lt 1 -or $conf.web -gt 65535 -or $conf.device -lt 1 -or $conf.device -gt 65535 -or $conf.web -eq $conf.device) { throw '端口应为 1–65535，且管理和设备端口不能相同。' }
  $ip = [Net.IPAddress]::Parse($conf.bind)
  if ($ip.AddressFamily -ne 'InterNetwork' -or $ip.ToString() -ne $conf.bind -or $conf.bind -eq '127.0.0.1') { throw '请使用本机 IPv4 地址或 0.0.0.0，设备必须使用 WSS。' }
  if ($conf.publicName -and ($conf.device -ne 7576 -or $conf.publicName.Length -gt 253 -or $conf.publicName -notmatch '^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$')) { throw '自动发现需要有效主机名和 7576 设备端口。' }
}
function Set-Options($conf) {
  foreach ($opt in @(@('Bind','bind'),@('WebPort','web'),@('DevicePort','device'),@('PublicName','publicName'))) {
    if ($boundOptions.ContainsKey($opt[0])) { $conf.($opt[1]) = $boundOptions[$opt[0]] }
  }
  Validate-Config $conf
}
function Install-Manager($conf) {
  $src = Join-Path (Get-App $conf.current) 'windows-server.ps1'
  [IO.File]::Copy($src,$entry,$true)
  if ($Root -eq $defaultRoot) {
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $programs 'CloudWork Server.lnk'))
    $gui = Join-Path (Get-App $conf.current) 'CloudWorkServer.exe'
    if ([IO.File]::Exists($gui)) {
      $link.TargetPath = $gui; $link.WorkingDirectory = Split-Path $gui; $link.Arguments = ''
    } else {
      $link.TargetPath = $powershell; $link.WorkingDirectory = $Root
      $link.Arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "'+$entry+'" -Action Menu'
    }
    $login = (Get-ItemProperty -LiteralPath $registry -ErrorAction SilentlyContinue).CloudWorkHub
    if ($login -in @($loginCommand,$trayLogin)) {
      $new = if ([IO.File]::Exists($gui)) { $trayLogin } else { $loginCommand }
      if ($new -ne $login) { Set-ItemProperty -LiteralPath $registry -Name CloudWorkHub -Value $new }
    }
    $link.Save()
  }
}
# PowerShell 5.1 may leave .Path empty for a process started with UAC.
# A limited read-only handle can still identify it. Never infer ownership from a name or PID.
function Initialize-HubQuery {
  if ('CloudWorkProcessInfo' -as [type]) { return }
  Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class CloudWorkProcessInfo {
  [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr OpenProcess(uint access,bool inherit,int pid);
  [DllImport("kernel32.dll")] static extern void CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
  static extern bool QueryFullProcessImageName(IntPtr handle,uint flags,StringBuilder path,ref int count);
  [DllImport("advapi32.dll",SetLastError=true)] static extern bool OpenProcessToken(IntPtr handle,int access,out IntPtr token);
  [DllImport("advapi32.dll",SetLastError=true)] static extern bool GetTokenInformation(IntPtr token,int info,out int value,int length,out int returned);
  static IntPtr Open(int id) {
    var handle=OpenProcess(0x1000,false,id); // PROCESS_QUERY_LIMITED_INFORMATION
    if(handle==IntPtr.Zero)throw new Win32Exception();
    return handle;
  }
  public static string Image(int id) {
    var handle=Open(id);
    try {
      int size=32768;var path=new StringBuilder(size);
      if(!QueryFullProcessImageName(handle,0,path,ref size))throw new Win32Exception();
      return path.ToString();
    } finally {CloseHandle(handle);}
  }
  public static bool Elevated(int id) {
    var handle=Open(id);
    try {
      IntPtr token; int value, count;
      if(!OpenProcessToken(handle,8,out token))throw new Win32Exception(); // TOKEN_QUERY
      try {
        if(!GetTokenInformation(token,20,out value,4,out count))throw new Win32Exception(); // TokenElevation
        return value!=0;
      } finally {CloseHandle(token);}
    } finally {CloseHandle(handle);}
  }
}
'@
}
function Get-HubImage($proc) {
  try { $image=$proc.Path; if ($image) { return $image } } catch {}
  Initialize-HubQuery
  return [CloudWorkProcessInfo]::Image($proc.Id)
}
function Get-Hub {
  if (![IO.File]::Exists($state)) { return $null }
  $record = Load-File $state
  if ($record.run -notmatch '^[a-f0-9]{32}$') { throw '运行记录无效。' }
  $proc = Get-Process -Id $record.id -ErrorAction SilentlyContinue
  if (!$proc -or $proc.HasExited) { return $null }
  $node = Join-Path (Get-App $record.release) 'node.exe'
  if ((Get-HubImage $proc) -ne $node -or [string]$proc.StartTime.ToUniversalTime().Ticks -ne $record.started) { throw '进程身份不匹配，未操作该进程。' }
  return $proc
}
function Stop-Hub {
  $proc = Get-Hub
  if ($proc) {
    $run = (Load-File $state).run
    [IO.File]::WriteAllText((Join-Path $Root ($run+'.stop')),'stop')
    if (!$proc.WaitForExit(15000)) { throw '服务未确认退出，未强制终止。' }
  }
  if ([IO.File]::Exists($state)) {
    $run = (Load-File $state).run
    foreach ($suffix in @('.admin','.stop','.ready')) { [IO.File]::Delete((Join-Path $Root ($run+$suffix))) }
    [IO.File]::Delete($state)
  }
}
function Start-Hub($conf) {
  Validate-Config $conf
  if (Get-Hub) { return }
  Stop-Hub
  $app = Get-App $conf.current
  $run = [guid]::NewGuid().ToString('N')
  $prefix = Join-Path $Root $run
  $spec = [Diagnostics.ProcessStartInfo]::new((Join-Path $app 'node.exe'),'server/hub.mjs')
  $spec.WorkingDirectory = $app; $spec.UseShellExecute = $false; $spec.CreateNoWindow = $true
  # Do not inherit the management caller's console pipes after this command exits.
  $spec.RedirectStandardInput = $true; $spec.RedirectStandardOutput = $true; $spec.RedirectStandardError = $true
  foreach ($key in @($spec.EnvironmentVariables.Keys)) {
    if ($key -match '^(CW_|NODE_OPTIONS$|NODE_PATH$)') { $spec.EnvironmentVariables.Remove($key) }
  }
  $spec.EnvironmentVariables['CW_HOME'] = $data
  $spec.EnvironmentVariables['CW_ADMIN_FILE'] = $prefix+'.admin'
  $spec.EnvironmentVariables['CW_MANAGED_RUN'] = $prefix
  $spec.EnvironmentVariables['CW_DEVICE_BIND'] = $conf.bind
  $spec.EnvironmentVariables['CW_WEB_PORT'] = [string]$conf.web
  $spec.EnvironmentVariables['CW_DEVICE_PORT'] = [string]$conf.device
  if ($conf.publicName) { $spec.EnvironmentVariables['CW_PUBLIC_URL'] = 'wss://'+$conf.publicName+':7576/device' }
  $proc = [Diagnostics.Process]::Start($spec)
  try {
    Save-File $state @{id=$proc.Id; started=[string]$proc.StartTime.ToUniversalTime().Ticks; release=$conf.current; run=$run}
    $timeout = [DateTime]::UtcNow.AddSeconds(40)
    while (!$proc.HasExited -and [DateTime]::UtcNow -lt $timeout) {
      if ([IO.File]::Exists($prefix+'.ready') -and [IO.File]::Exists($prefix+'.admin')) { return }
      Start-Sleep -Milliseconds 150
    }
    throw '服务启动失败。请检查端口占用、本机地址、数据权限以及系统时间。'
  } catch {
    if (!$proc.HasExited) { [IO.File]::WriteAllText($prefix+'.stop','stop'); [void]$proc.WaitForExit(8000) }
    throw
  }
}
function Open-Hub($conf) {
  Start-Hub $conf
  $file = Join-Path $Root ((Load-File $state).run+'.admin')
  Assert-Plain $file
  $url = [IO.File]::ReadAllText($file).Trim()
  if ($url -cnotmatch ('^http://127\.0\.0\.1:'+$conf.web+'/#[-A-Za-z0-9_]{32}$')) { throw '本机管理链接无效。' }
  Start-Process -FilePath $url
}
function Hub-Status($conf) {
  $online = [bool](Get-Hub)
  $pkg = Load-File (Join-Path (Get-App $conf.current) 'package.json')
  $login = (Get-ItemProperty -LiteralPath $registry -ErrorAction SilentlyContinue).CloudWorkHub -in @($loginCommand,$trayLogin)
  return [ordered]@{running=$online;version=$pkg.version;build=$pkg.build;bind=$conf.bind;device=$conf.device;web=$conf.web;discovery=$conf.publicName;login=$login;rollback=[bool]$conf.previous}
}
function Invoke-Manager($op) {
  Assert-Plain $Root
  if ($op -eq 'Install') {
    $pkg = Load-File (Join-Path $PSScriptRoot 'package.json')
    if ($pkg.name -ne 'cloudwork-server' -or $pkg.target -ne 'win-x64') { throw '请选择解压后的 CloudWork Windows 服务端包。' }
    $conf = [pscustomobject]@{product='CloudWork.Hub/1';current='';previous='';web=7575;device=7576;bind='0.0.0.0';publicName=''}
    Set-Options $conf; New-Private; $conf.current = Add-Release
    Save-File $meta $conf; Install-Manager $conf
    return Hub-Status $conf
  }
  $conf = Require-Install
  switch ($op) {
    'Start' { Start-Hub $conf }
    'Stop' { Stop-Hub }
    'Open' { Open-Hub $conf }
    'Configure' {
      if (Get-Hub) { throw '请先停止服务再更改端口。' }
      Set-Options $conf; Save-File $meta $conf
    }
    {$_ -in @('Upgrade','Rollback')} {
      # Verify the existing process before allocating a release directory.
      $old = Load-File $meta
      $active = [bool](Get-Hub)
      if ($op -eq 'Upgrade') { $next = Add-Release } else { $next = $conf.previous; [void](Get-App $next) }
      Stop-Hub
      try {
        $backup = Join-Path $Root ('backup-'+[guid]::NewGuid().ToString('N'))
        [void][IO.Directory]::CreateDirectory($backup)
        [IO.File]::Copy($meta,(Join-Path $backup 'cloudwork-hub.json'))
        if (Test-Path -LiteralPath $data) { Copy-Tree $data (Join-Path $backup 'data') }
        $conf.previous = $conf.current; $conf.current = $next
        Install-Manager $conf; Save-File $meta $conf
        if ($active) { Start-Hub $conf }
      } catch {
        $why = $_; Stop-Hub; Install-Manager $old; Save-File $meta $old
        if ($active) { Start-Hub $old }; throw $why
      }
    }
    {$_ -in @('LoginOn','LoginOff')} {
      if ($Root -ne $defaultRoot) { throw '自启动仅用于默认用户目录。' }
      $value = (Get-ItemProperty -LiteralPath $registry -ErrorAction SilentlyContinue).CloudWorkHub
      if ($value -and $value -notin @($loginCommand,$trayLogin)) { throw '现有登录项不属于本安装。' }
      if ($op -eq 'LoginOn') {
        $gui = Join-Path (Get-App $conf.current) 'CloudWorkServer.exe'
        $command = if ([IO.File]::Exists($gui)) { $trayLogin } else { $loginCommand }
        [void](New-ItemProperty -LiteralPath $registry -Name CloudWorkHub -Value $command -PropertyType String -Force)
      } elseif ($value) { Remove-ItemProperty -LiteralPath $registry -Name CloudWorkHub }
    }
  }
  return Hub-Status $conf
}

function Run-Locked($op) {
  $lock = [Threading.Mutex]::new($false,'Local\CloudWork.Hub.'+$sid.Value)
  try {
    try { $ok = $lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $ok=$true }
    if (!$ok) { throw '请等待其他管理操作完成。' }
    try { Invoke-Manager $op } finally { $lock.ReleaseMutex() }
  } finally { $lock.Dispose() }
}
# The installer imports these functions under the same per-user manager mutex.
if ($MyInvocation.InvocationName -eq '.') { return }
if ($Action -ne 'Menu') {
  $status = Run-Locked $Action
  if ($Tray -and $Action -eq 'Start' -and $Root -eq $defaultRoot) {
    $gui = Join-Path (Get-App (Require-Install).current) 'CloudWorkServer.exe'
    if ([IO.File]::Exists($gui)) { Start-Process -FilePath $gui -ArgumentList '--tray' -WorkingDirectory (Split-Path $gui) }
  }
  $status | ConvertTo-Json -Compress; exit 0
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
$form = New-Object Windows.Forms.Form
$form.Text = 'CloudWork Server'; $form.StartPosition='CenterScreen'; $form.FormBorderStyle='FixedDialog'
$form.ClientSize = [Drawing.Size]::new(488,330); $form.MaximizeBox=$false
$form.Font = [Drawing.Font]::new('Microsoft YaHei UI',10)
function Label-At($text,$x,$y,$w,$h) {
  $l = New-Object Windows.Forms.Label; $l.Text=$text; $l.SetBounds($x,$y,$w,$h); $form.Controls.Add($l); return $l
}
$summary=Label-At 'CloudWork · Windows 服务端' 22 18 448 54
$fields=@{}
foreach ($row in @(@('设备绑定 IPv4','Bind','0.0.0.0',22,206),@('设备端口','DevicePort','7576',242,105),@('管理端口','WebPort','7575',361,105))) {
  [void](Label-At $row[0] $row[3] 80 $row[4] 23)
  $box=New-Object Windows.Forms.TextBox; $box.SetBounds($row[3],104,$row[4],29); $box.Text=$row[2]
  $fields[$row[1]]=$box; $form.Controls.Add($box)
}
function Refresh-Status {
  if (!(Test-Path -LiteralPath $meta)) { $summary.Text="CloudWork · 尚未安装"; return }
  $s=Run-Locked 'Status'
  $status=if($s.running){'正在运行'}else{'已停止'}; $auto=if($s.login){'已开'}else{'已关'}
  $summary.Text="CloudWork $($s.version) · $status · 登录启动$auto`n本机管理 127.0.0.1:$($s.web)   /   设备 WSS :$($s.device)"
  $fields.Bind.Text=$s.bind; $fields.WebPort.Text=$s.web; $fields.DevicePort.Text=$s.device
}
function Menu-Action($op) {
  try {
    if ($op -in @('Install','Configure')) {
      foreach ($name in $fields.Keys) { $boundOptions[$name]=$fields[$name].Text.Trim() }
      $boundOptions.DevicePort=[int]$boundOptions.DevicePort; $boundOptions.WebPort=[int]$boundOptions.WebPort
    }
    if ($op -in @('Stop','Rollback','Upgrade') -and [Windows.Forms.MessageBox]::Show('该操作会中断设备连接。是否继续？','CloudWork','YesNo') -ne 'Yes') { return }
    if ($op -eq 'Login') { $op=if ((Run-Locked 'Status').login) {'LoginOff'} else {'LoginOn'} }
    [void](Run-Locked $op)
    if ($op -eq 'Install') { [void](Run-Locked 'Open') }
    Refresh-Status
  } catch { [void][Windows.Forms.MessageBox]::Show($_.Exception.Message,'CloudWork') }
}
$i=0
foreach ($btn in @(@('安装并打开','Install'),@('打开管理页','Open'),@('停止服务','Stop'),@('保存配置','Configure'),@('切换登录启动','Login'),@('刷新状态','Status'),@('从此包升级','Upgrade'),@('回退上一版','Rollback'),@('启动服务','Start'))) {
  $b=New-Object Windows.Forms.Button; $b.Text=$btn[0];$b.Tag=$btn[1]
  $b.SetBounds((22+152*($i%3)),(177+46*[Math]::Floor($i/3)),140,37);$i++
  if ($btn[1] -eq 'Upgrade' -and $PSScriptRoot -eq $Root) { $b.Enabled=$false }
  $b.Add_Click({ Menu-Action $this.Tag }); $form.Controls.Add($b)
}
try { Refresh-Status } catch { $summary.Text=$_.Exception.Message }
[void]$form.ShowDialog()
