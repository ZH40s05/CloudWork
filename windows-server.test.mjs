import test from 'node:test'
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
const file='deploy/windows-server.ps1'
const source=readFileSync(file,'utf8')
test('Windows Hub manager: private root, checked process identity, cooperative stop and backup',()=>{
  assert.equal(source.charCodeAt(0),0xfeff)
  for(const part of ['SetAccessRuleProtection($true,$false)','ReparsePoint','$proc.Path -ne $node','$proc.StartTime.ToUniversalTime().Ticks',
    'CW_MANAGED_RUN','CW_ADMIN_FILE','CW_DEVICE_BIND','CW_WEB_PORT','CW_DEVICE_PORT','NODE_OPTIONS','backup-',"'.ready'","'.stop'","'Upgrade','Rollback'"])assert.ok(source.includes(part),part)
  assert.doesNotMatch(source,/Stop-Process|\.Kill\(|taskkill|ExecutionPolicy\s+Unrestricted/i)
  assert.match(readFileSync('deploy/windows-server.cmd','utf8'),/windows-server\.ps1/)
})
test('Windows PowerShell 5.1 parses the complete non-ASCII manager',{skip:process.platform!=='win32'},()=>{
  execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',"$err=$null;[void][Management.Automation.Language.Parser]::ParseFile((Resolve-Path 'deploy/windows-server.ps1'),[ref]$null,[ref]$err);if($err){throw $err[0]}"])
})
