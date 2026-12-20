import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'

// Source contracts for the Windows-only tray. These tests never launch a real installer.
const tray=readFileSync(new URL('./clients/windows/Tray.cs',import.meta.url),'utf8')
function ordered(source,...markers){
  let from=0
  for(const marker of markers){
    const at=source.indexOf(marker,from)
    assert.ok(at>=0,`missing or out of order: ${marker}`)
    from=at+marker.length
  }
}
const guard=tray.slice(tray.indexOf('static int GuardUpdate('),tray.indexOf('RegisteredWaitHandle activation'))

test('升级：暂停或待断开不接管；重连需在线回执和登录自启同时成立',()=>{
  ordered(tray,'void UpgradeExit()','paused || cancelRequested','if(mode=="online")','online.Set()','ExitThread();')
  ordered(tray,'static int PrepareUpgrade()', 'p.SessionId!=session','p.MainModule.FileName,target',
    'online.Reset();quit.Set()', 'p.WaitForExit(6000)', 'mode=10;', 'online.WaitOne(0) && String.Equals(run,', 'mode=11;', 'RuntimeFree()?mode:1')
  assert.doesNotMatch(tray,/\b(?:p|worker|child)\.Kill\(/)
  ordered(tray,'static bool RuntimeFree()', 'CloudWorkProbe.exe','CloudWorkCapture.exe','cua-driver-uia.exe','FileShare.None')
})

test('升级：先互斥与校验，只有安装器子进程继承安装标记',()=>{
  ordered(guard,'new Mutex(true,GuardName,out first)','Locked(ExtractName)','return InstallUpdate(digest)',
    'Guid.TryParseExact','staging.Parent.FullName,updates','!Plain(path)','Fingerprint(Application.ExecutablePath)',
    'Fingerprint(exe)!=original','File.OpenRead(setup)','hash.ComputeHash(input)','PrepareUpgrade()',
    'Directory.Move(root,backup)','install.EnvironmentVariables["CW_GUARDED_SETUP"]=','Process.Start(install)')
  assert.equal(tray.match(/CW_GUARDED_SETUP/g)?.length,1)
})

test('回滚：只恢复本次移走且摘要匹配的原程序，不清理用户文件和失败现场',()=>{
  ordered(guard,'backups=Path.Combine(data,"backups")','backup=Path.Combine(backups,staging.Name)',
    'bool moved=false', 'Directory.Move(root,backup);moved=true', 'if(moved)',
    'Fingerprint(saved)!=original','!RuntimeFree()','Directory.Move(root,backup+"-failed")',
    'Directory.Move(backup,root)', 'Fingerprint(exe)!=original','Process.Start(restart)')
  assert.doesNotMatch(guard,/Directory\.Delete|File\.Delete\((?!setup\))|"verified"/)
})

test('回滚：未就绪仅通知本次候选子进程，确认信号不传给工作进程',()=>{
  ordered(guard,'Process.Start(start)','ready.WaitOne(45000)','child.WaitForExit(3000)','child.HasExited',
    'Upgrade."+child.Id','child.WaitForExit(6000)','if(moved)')
  assert.equal(guard.match(/PrepareUpgrade\(\)/g)?.length,1)
  ordered(tray,'Environment.SetEnvironmentVariable("CW_UPDATE_READY",null)','StartWorker();',
    'case "status":','mode=(string)m["state"]','EventWaitHandle.OpenExisting(updateId)')
})
