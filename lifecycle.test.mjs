import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

// Source checks only: npm test must never run an installer, even on Windows.
const path=fileURLToPath(new URL('./deploy/test-lifecycle.ps1',import.meta.url))
const script=readFileSync(path,'utf8').replaceAll('\r','')
const main=script.slice(script.indexOf('foreach ($path in $app,$state,$shortcut)'))

test('生命周期脚本：首次修改前必须确认快照、目标、非管理员虚拟机及干净用户目录',()=>{
  const before=script.split('Install-PackageUnderTest $first')[0]
  for(const marker of ['!$ConfirmSnapshot','$ExpectedComputer -ne [Environment]::MachineName',
    '$machine.Model -notmatch','!$machine.HypervisorPresent','CloudWorkLab','S-1-5-32-544',
    'ReparsePoint','$app,$entry,$shortcut','GetValueNames()','CloudWorkUsbHelper',
    'Existing user data root','$Installer $Sha256','$UpgradeInstaller $UpgradeSha256',
    "[version]'0.3.5'",'Downgrade not supported'])assert.ok(before.includes(marker),marker)
  assert.match(main,/^foreach .*Assert-LocalPath.*\nAssert-Uninstalled\nif \(Test-Path -LiteralPath \$state\) \{ throw/)
  assert.doesNotMatch(script,/Remove-Item|Stop-Process|Set-Service|Start-Service|--install|--uninstall|-Verb RunAs/i)
  assert.equal(script.match(/Start-Process/g)?.length,1)
  assert.match(script,/Get-FileHash -LiteralPath \$path -Algorithm SHA256.*-ne \$digest.*throw.*\n.*Start-Process .*'\/S' -Wait -PassThru\n.*ExitCode -ne 0/)
})

test('生命周期脚本：首次安装、覆盖升级、卸载和重装后检查合成数据',()=>{
  const stages=main.split('\n').filter(s=>/^(Install-PackageUnderTest|Assert-Uninstalled|Assert-Preserved|Invoke-Silent)/.test(s))
  assert.deepEqual(stages,['Assert-Uninstalled','Install-PackageUnderTest $first',
    'Install-PackageUnderTest $next','Assert-Preserved',
    'Invoke-Silent $uninstaller (Get-FileHash -LiteralPath $uninstaller).Hash',
    'Assert-Uninstalled','Assert-Preserved','Install-PackageUnderTest $next','Assert-Preserved'])
  for(const marker of ['device\\device.json','permissions.json','update-settings.json','[guid]::NewGuid()',
    'Hash -ne $markers[$path]','Hash -ne $previous','DisplayVersion','UninstallString','usbip-setup.json'])assert.ok(script.includes(marker),marker)
})

test('可用时只解析 PowerShell 语法，不执行脚本',t=>{
  const command='$errors=$null; [void][System.Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(),[ref]$null,[ref]$errors); if($errors){$errors;exit 1}'
  const shell=process.platform==='win32'?'powershell.exe':'pwsh'
  const result=spawnSync(shell,['-NoProfile','-NonInteractive','-Command',command],{input:script,encoding:'utf8',timeout:10000})
  if(result.error?.code==='ENOENT')return t.skip('无 PowerShell 运行时')
  assert.ifError(result.error)
  assert.equal(result.status,0,result.stdout+result.stderr)
})
