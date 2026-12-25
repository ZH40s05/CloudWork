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
  ordered(tray,'online.Set()','accepted.Set()','ExitThread();','static bool ReconnectEnabled(','String.Equals(run,',
    'static int PrepareUpgrade(bool installer)', 'p.SessionId!=session','p.MainModule.FileName,target',
    'original=Fingerprint(target)','CloudWorkProbe.exe','FileShare.None','accepted.Reset();online.Reset();quit.Set()',
    'p.WaitForExit(6000)','bool wasOnline=online.WaitOne(0)','if(!wasOnline && !accepted.WaitOne(0))continue',
    'mode=wasOnline && ReconnectEnabled(target)?11:10;','if(mode!=0 && installer)','writer.WriteLine(original)',
    'if(RuntimeFree())return mode;','return mode==10 || mode==11?mode+10:1;')
  assert.doesNotMatch(tray,/\b(?:p|worker|child)\.Kill\(/)
  ordered(tray,'static bool RuntimeFree()', 'CloudWorkProbe.exe','CloudWorkCapture.exe','cua-driver-uia.exe','FileShare.None')
})

test('升级：先互斥与校验，只有安装器子进程继承安装标记',()=>{
  ordered(guard,'new Mutex(true,GuardName,out first)','Locked(ExtractName)','return InstallUpdate(digest)',
    'Guid.TryParseExact','staging.Parent.FullName,updates','!Plain(path)','Fingerprint(Application.ExecutablePath)',
    'Fingerprint(exe)!=original','File.OpenRead(setup)','hash.ComputeHash(input)','PrepareUpgrade(false)',
    'Directory.Move(root,backup)','install.EnvironmentVariables["CW_GUARDED_SETUP"]=','Process.Start(install)')
  assert.equal(tray.match(/CW_GUARDED_SETUP/g)?.length,1)
})

test('回滚：只恢复本次移走且摘要匹配的原程序，不清理用户文件和失败现场',()=>{
  ordered(guard,'backups=Path.Combine(data,"backups")','backup=Path.Combine(backups,staging.Name)',
    'bool moved=false', 'Directory.Move(root,backup);moved=true', 'if(moved)',
    'Fingerprint(saved)!=original','!RuntimeFree()','Directory.Move(root,backup+"-failed")',
    'Directory.Move(backup,root)', '!OriginalTray(exe,original)','Process.Start(restart)')
  assert.doesNotMatch(guard,/Directory\.Delete|File\.Delete\((?!setup\))|"verified"/)
})

test('预检已退出但运行时仍被占用：守卫不得移动目录，安装器只能只读复核原托盘',()=>{
  ordered(guard,'int mode=PrepareUpgrade(false)','bool blocked=mode==20 || mode==21','if(blocked)mode-=10',
    'if(mode!=10 && mode!=11)return 1','bool moved=false','if(blocked)throw new IOException()','Directory.Move(root,backup)',
    'if(Locked(ExtractName) || Locked(@"Local\\CloudWork.Tray"))return 1','if(moved)','!OriginalTray(exe,original)',
    'mode==11 && !ReconnectEnabled(exe)','Process.Start(restart)')
  const verify=tray.slice(tray.indexOf('static bool OriginalTray('),tray.indexOf('static int PrepareUpgrade('))
  ordered(verify,'Plain(Path.GetDirectoryName(InstallRoot))','Plain(InstallRoot)','Plain(target)','!Locked(@"Local\\CloudWork.Tray")',
    'Fingerprint(target)==original','static int VerifyPrevious(','!Locked(ExtractName) || Locked(GuardName)',
    'proof[0]!=mode','!OriginalTray(target,proof[1])','!ReconnectEnabled(target)')
  assert.doesNotMatch(verify,/Process\.Start|File\.Write|SetValue/)
})

test('回滚：未就绪仅通知本次候选子进程，确认信号不传给工作进程',()=>{
  ordered(guard,'Process.Start(start)','ready.WaitOne(45000)','child.WaitForExit(3000)','child.HasExited',
    'Upgrade."+child.Id','child.WaitForExit(6000)','if(moved)')
  assert.equal(guard.match(/PrepareUpgrade\(false\)/g)?.length,1)
  ordered(tray,'Environment.SetEnvironmentVariable("CW_UPDATE_READY",null)','StartWorker();',
    'case "status":','mode=(string)m["state"]','EventWaitHandle.OpenExisting(updateId)')
})

test('原生托盘：模式切换仅发一次命令，勾选跟随设备回执，不自动接受旧授权',()=>{
  const menu=tray.slice(tray.indexOf('void AddMode('),tray.indexOf('void WorkerLost('))
  const choices=[...menu.matchAll(/AddMode\("(\w+)","([^"]+)"\)/g)].map(m=>m.slice(1))
  assert.deepEqual(choices,[['terminal','仅终端'],['background','后台控制'],['full','完整控制']])
  ordered(menu,'choice.Click+=delegate','desktopMenu.Enabled && !choice.Checked','action="permissions",key="mode",value=value',
    'string SyncMode(','desktopMenu.Enabled=trusted','!(bool)m["cua"]?"terminal":(bool)m["foreground"]?"full":"background"','item.Checked=(string)item.Tag==current')
  assert.doesNotMatch(menu,/CheckOnClick\s*=\s*true|action="acceptTrust"/)
  ordered(tray,'case "status":','bool trusted=(bool)m["master"] && (bool)m["ssh"]','SyncMode(m,trusted)',
    'case "checkUsb":UsbAction("check")','case "acceptTrust":if(!temporary)Send(new {action="acceptTrust"})')
})

test('原生托盘：隐藏和最小化停动画，活动先回执，截图期间不发脉冲',()=>{
  const activity=tray.slice(tray.indexOf('case "activity":'),tray.indexOf('case "end":'))
  ordered(activity,'activity.Begin(m)','action="painted"','window.PanelVisible','!m.ContainsKey("desktopRead")','!m.ContainsKey("nativeRead")','window.Emit(new {type="pulse"})')
  assert.doesNotMatch(activity,/\.Push\(|Panel\(|\.Activate\(/)
  ordered(tray,'window.Emit(new {type="hidden"});window.Hide()','case "ready":','window.Ready=true','window.ReportVisibility(true)',
    'Ready && Visible && WindowState!=FormWindowState.Minimized','reportedVisible==visible','type="visibility",visible=visible',
    'OnVisibleChanged(EventArgs e)','ReportVisibility();','OnResize(EventArgs e)','ReportVisibility();')
})

test('原生托盘：临时协助不写自启、不因崩溃重连、不接管升级',()=>{
  ordered(tray,'void UpgradeExit()','if(exiting || temporary || paused || cancelRequested || usbBusy)return;',
    'cancelRequested=!temporary','bool resume=!temporary','if(resume)Send(new {action="reconnect"',
    'case "status":','temporary=m.ContainsKey("temporary")','if(!temporary && !unattended && !cancelRequested) Unattended(true)')
})

const panel=tray.slice(tray.indexOf('sealed class FlutterWindow'),tray.indexOf('sealed class EdgeGlow'))

test('原生窗口：Flutter 子窗口只转交边角与最大化按钮，其他区域保留原交互',()=>{
  ordered(panel,'WS_OVERLAPPEDWINDOW','ChildFrame : NativeWindow','owner.FrameHit(m.LParam)!=0','new IntPtr(-1)','base.WndProc(ref m)',
    'WindowState==FormWindowState.Normal','13:right?14:12','16:right?17:15','left?10:11','HitMaxButton : 0')
  ordered(panel,'SetParent(child,parent)','new ChildFrame(this,child)','MoveWindow(child,0,0,ClientSize.Width,ClientSize.Height',
    'WM_NCCALCSIZE','case WmHitTest:','hit==0?1:hit','childFrame.ReleaseHandle()','FlutterDesktopViewControllerDestroy(old)')
  ordered(tray,'window.ShowPanel()','case "maximize":window.ToggleMaximize()', 'type="window",maximized=wasMaximized')
  ordered(panel,'SetBoundsCore(int','applyingPosition && WindowState==FormWindowState.Normal','new Size(width,height)==SizeFromClientSize(Size)','base.SetBoundsCore','m.Msg!=0x47','finally{applyingPosition=outer;}')
  assert.doesNotMatch(panel,/MaximizeBox=false|414\*scale|FormStartPosition.CenterScreen/)
})

test('原生窗口：按屏幕保存逻辑尺寸，最小化不覆盖位置，DPI 与任务栏限制使用工作区',()=>{
  ordered(panel,'380*scale','420*scale','work.Right-w','work.Bottom-h','saved.monitor','Screen.FromPoint(Cursor.Position)',
    'ScaleFor(Handle)','390:saved.width','520:saved.height','Bounds=Fit(','?Bounds:RestoreBounds','rect.Width/scale','File.WriteAllText(PositionFile',
    'WindowState==FormWindowState.Minimized)WindowState=wasMaximized?', 'WM_GETMINMAXINFO','info.maxPosition','info.minTrack',
    'WM_DPICHANGED','Screen.FromRectangle(next).WorkingArea','WM_DISPLAYCHANGE')
})
