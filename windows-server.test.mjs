import test from 'node:test'
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {runInNewContext} from 'node:vm'
const file='deploy/windows-server.ps1'
const source=readFileSync(file,'utf8')
test('Windows Hub manager: private root, checked process identity, cooperative stop and backup',()=>{
  assert.equal(source.charCodeAt(0),0xfeff)
  for(const part of ['SetAccessRuleProtection($true,$false)','ReparsePoint','(Get-HubImage $proc) -ne $node','$proc.StartTime.ToUniversalTime().Ticks',
    'CW_MANAGED_RUN','CW_ADMIN_FILE','CW_DEVICE_BIND','CW_WEB_PORT','CW_DEVICE_PORT','NODE_OPTIONS','backup-',"'.ready'","'.stop'","'Upgrade','Rollback'"])assert.ok(source.includes(part),part)
  assert.doesNotMatch(source,/Stop-Process|\.Kill\(|taskkill|ExecutionPolicy\s+Unrestricted/i)
  assert.match(readFileSync('deploy/windows-server.cmd','utf8'),/windows-server\.ps1/)
})
test('Windows PowerShell 5.1 parses the complete non-ASCII manager',{skip:process.platform!=='win32'},()=>{
  execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',"$err=$null;[void][Management.Automation.Language.Parser]::ParseFile((Resolve-Path 'deploy/windows-server.ps1'),[ref]$null,[ref]$err);if($err){throw $err[0]}"])
})

test('Windows Hub installer: per-user setup reuses the manager, verifies the archive and keeps user data',()=>{
  const setup=readFileSync('apps/windows-server/setup.ps1','utf8')
  const wizard=readFileSync('apps/windows-server/setup.nsi','utf8')
  assert.equal(setup.charCodeAt(0),0xfeff)
  assert.match(wizard,/^RequestExecutionLevel user$/m)
  assert.match(wizard,/WriteUninstaller/)
  assert.ok(setup.indexOf('Get-FileHash -LiteralPath $zip')>=0)
  assert.ok(setup.indexOf('Get-FileHash -LiteralPath $zip')<setup.indexOf('ExtractToDirectory'))
  assert.ok(setup.includes("Invoke-Manager 'Upgrade'"))
  assert.ok(setup.includes('Save-File $retained'))
  assert.doesNotMatch(setup,/Stop-Process|taskkill|Remove-Item .*[$](?:Root|data)\b|Directory]::Delete[(][$](?:Root|data),/i)
  assert.doesNotMatch(wizard,/RMDir\s+[/]r\b/i)
  assert.match(setup,/Close-InstalledApp \$conf/)
  assert.match(setup,/WaitForExit\(7000\)/)
  assert.ok(setup.includes('Assert-Private'))
})

test('Windows uses the web UI as-is: no native empty page, DOM rewrites or synthetic navigation',()=>{
  const read=path=>readFileSync('apps/windows-server/'+path,'utf8')
  const js=read('desktop.js'),host=read('ServerApp.cs')
  const html=readFileSync('server/index.html','utf8')
  for(const id of ['title','fleet','assist','list','guests','notice','access-inbox','update-toast','devices','usb','keys','settings','add','back','crumbName','refresh']){
    assert.ok(html.includes(`id="${id}"`),id)
  }
  assert.doesNotMatch(js,/\b(?:fetch|eval|innerHTML|sessionStorage|XMLHttpRequest)\b/)
  assert.doesNotMatch(js,/localStorage[.](?!setItem[(]'cw-theme', initialTheme[)])/)
  assert.ok(host.includes('src.Port!=link.Port')&&host.includes('src.Host!=link.Host')&&host.includes('src.AbsolutePath!="/"'))
  assert.ok(host.includes('AreHostObjectsAllowed=false'))
  const gate=host.slice(host.indexOf('void WebState('),host.indexOf('void FinishLoading('))
  assert.ok(gate.includes('view!=browser') && gate.includes('type!="workspace"'))
  assert.doesNotMatch(gate,/HandleAction|hub[.]Invoke|Process[.]Start|\bRun\(/)
  assert.doesNotMatch(js,/createElement|append\(|prepend\(|insertBefore|desktopStyle|[.]animate\(|stopImmediatePropagation|[.]dataset[.]theme\s*=[^=]/)
  assert.doesNotMatch(host,/nativeEmpty|desktop[.]css|pendingCommand|sidebar|WatchRoute/)
  assert.doesNotMatch(read('flutter/lib/shell.dart'),/_landing|_ConnectionArt|_rail\(/)
  assert.ok(host.includes('IsNonClientRegionSupportEnabled=true') && host.includes('clip.Exclude(dock)'))
  assert.ok(host.includes('IsZoomed(m.HWnd)') && host.includes('Math.Max(outer.top,workArea.Top)'))
  assert.ok(host.includes('new Rectangle(edge,edge,') && !host.includes('Math.Round(44*scale)'))
  assert.ok(js.includes('-webkit-app-region: drag') && js.includes('-webkit-app-region: no-drag'))
  const events={},sent=[],observers=[];let dialog=false,refreshes=0
  const root={dataset:{theme:'dark'}}
  const wire={postMessage:m=>sent.push({...m}),addEventListener:(t,f)=>{events[t]=f}}
  const document={documentElement:root,body:{},querySelector:id=>id==='dialog[open]'&&dialog,
    getElementById:id=>({click(){assert.equal(id,'refresh');refreshes++}}),addEventListener:(k,f)=>{events[k]=f}}
  const window={chrome:{webview:wire}}
  runInNewContext(js,{window,top:window,document,initialTheme:'dark',location:{protocol:'http:',hostname:'127.0.0.1',pathname:'/'},
    MutationObserver:class {constructor(f){observers.push(f)} observe(){}}})
  events.DOMContentLoaded();assert.deepEqual(sent,[{type:'workspace',modal:false,theme:'dark'}])
  events.keydown({ctrlKey:true,key:'k'}); events.message({data:{command:'device'}});assert.equal(sent.length,1)
  dialog=true; observers[1]([{type:'attributes'}]);assert.equal(sent.at(-1).modal,true)
  events.keydown({key:'F5'});assert.equal(refreshes,0)
  dialog=false; root.dataset.theme='light';observers[0]();assert.deepEqual(sent.at(-1),{type:'workspace',modal:false,theme:'light'})
  events.keydown({key:'F5',preventDefault(){}});assert.equal(refreshes,1)
})

test('Hub installer exclusively targets its own UI and never creates a console',()=>{
  const dir='apps/windows-server/'
  const ps=readFileSync(dir+'setup.ps1','utf8'),nsi=readFileSync(dir+'setup.nsi','utf8'),native=readFileSync(dir+'ServerApp.cs','utf8')
  assert.match(nsi,/RequestExecutionLevel user/)
  assert.doesNotMatch(nsi,/ExecWait|WindowStyle Hidden|runas|RequestExecutionLevel admin/i)
  assert.match(nsi,/CreateProcessW[(].+i 0, i 0x08000000, p 0, w "\$SYSDIR"/)
  assert.match(nsi,/WaitForSingleObject[(]p r6, i 200/)
  assert.ok(nsi.includes('GetExitCodeProcess')&&nsi.includes('CloseHandle(p r6)'))
  const stop=readFileSync(dir+'PrepareUpgrade.cs','utf8')
  assert.ok(ps.includes('$paths.ContainsKey($path)')&&ps.includes('$candidate.SessionId -ne $session'))
  assert.ok(ps.includes('WaitForExit(7000)')&&stop.includes('ExitLegacy'))
  assert.ok(ps.includes('0.5.17')&&ps.includes('0.5.16')&&stop.includes('found==1'))
  assert.ok(native.includes('Upgrade.')&&native.includes('host.ExitForSetup')&&native.includes('Installing.'))
  const upgrade=ps.indexOf("Invoke-Manager 'Upgrade'")
  assert.ok(ps.indexOf('Close-InstalledApp $conf')<upgrade&&upgrade<ps.indexOf('Register-App $conf',upgrade))
  assert.ok(ps.includes('Restore-Window')&&ps.includes('!$SilentSetup')&&ps.includes('Get-FileHash -LiteralPath $file'))
  assert.doesNotMatch(ps,/Stop-Process|taskkill|TerminateProcess|[.]Kill[(]/i)
})

test('Hub upgrade: handle inaccessible PowerShell paths without weakening process identity',()=>{
  const read=n=>readFileSync('apps/windows-server/'+n,'utf8')
  const ps=read('setup.ps1'),native=read('PrepareUpgrade.cs'),nsi=read('setup.nsi')
  assert.match(source,/OpenProcess\(0x1000,false,id\)/)
  assert.match(source,/QueryFullProcessImageName/)
  const identify=source.indexOf('$active = [bool](Get-Hub)'),copy=source.indexOf('$next = Add-Release')
  assert.ok(identify>0 && identify<copy)
  for(const guard of ['app.StartTime.ToUniversalTime().Ticks != started','app.SessionId != self.SessionId','app.MainModule.FileName','SameUser(app.Handle, sid)','sid) return Refused','Prefix + sid'])assert.ok(native.includes(guard),guard)
  assert.doesNotMatch(native,/Process[.]Start|TerminateProcess|[.]Kill[(]|PowerShell|WriteAll/i)
  assert.ok(nsi.includes('-HandoffHash ${HANDOFF_SHA256}'))
  assert.ok(ps.includes('Get-FileHash -InputStream $hold') && ps.includes('if ($admin)') && ps.includes("$info.Verb='runas'"))
  assert.ok(ps.includes('if ($SilentSetup) { Stop-Setup 17 }'))
  const log=ps.slice(ps.indexOf('trap {'),ps.indexOf('$productKey='))
  assert.ok(log.includes('Phase=')&&log.includes('HRESULT=')&&log.includes('ScriptLineNumber'))
  assert.doesNotMatch(log,/Exception[.]Message|CommandLine|StackTrace|Out-String|ConvertTo-Json/)
})
