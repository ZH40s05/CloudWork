import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const script=fileURLToPath(new URL('./clients/windows/setup.nsi',import.meta.url))
const source=readFileSync(script,'utf8')
const uninstall=source.slice(source.indexOf('Section "Uninstall"'))

test('会话 0 必须在获取本地锁和接触现有安装前退出',()=>{
  const check=source.indexOf('ProcessIdToSessionId')
  assert.ok(check>0&&check<source.indexOf('CreateMutexW'))
  assert.match(source.slice(check,source.indexOf('CreateMutexW')),/StrCmp \$1 0 noninteractive session_ok[\s\S]+SetErrorLevel 3[\s\S]+Abort/)
})

test('证书和备份准备早于退出，目录切换失败只恢复原连接意愿',()=>{
  const install=source.split('!insertmacro LockProgram install')[1].split('SectionEnd')[0]
  const stop=install.indexOf('!insertmacro PrepareExisting')
  for(const step of ['!insertmacro CheckExisting','CopyFileW','GetTempFileName','Delete "$0"']){
    assert.ok(install.indexOf(step)>=0&&install.indexOf(step)<stop,step)
  }
  assert.ok(stop<install.indexOf('Rename "$INSTDIR"'))
  const restore=install.split('  resume_old:')[1].split('  incomplete:')[0]
  assert.match(restore,/StrCmp \$RestartTray 10 verify_old\s+StrCmp \$RestartTray 11 verify_old incomplete[\s\S]*!insertmacro CheckExisting[\s\S]*--verify-previous \$RestartTray[\s\S]*IfErrors incomplete[\s\S]*StrCmp \$0 0 0 incomplete[\s\S]*CloseHandle/)
  assert.ok(restore.indexOf('CloseHandle')>=0&&restore.indexOf('CloseHandle')<restore.indexOf('Exec '))
  assert.match(restore,/StrCmp \$RestartTray 11[\s\S]*--connect-cua[\s\S]*StrCmp \$RestartTray 10[\s\S]*--tray/)
  assert.doesNotMatch(install,/CopyFiles/)
})

test('文件占用时 20/21 仅允许安装器尝试恢复，不发布目录、不复活卸载中的托盘',()=>{
  const preflight=source.split('!macro PrepareExisting operation')[1].split('!macroend')[0]
  assert.match(preflight,/!if "\$\{operation\}" == "install"[\s\S]+StrCmp \$RestartTray 20 stopped_busy\s+StrCmp \$RestartTray 21 stopped_busy busy[\s\S]+IntOp \$RestartTray \$RestartTray - 10\s+Goto resume_old\s+!else\s+Goto busy/)
  assert.doesNotMatch(preflight,/Rename|--connect-cua|--tray/)
  assert.match(uninstall,/!insertmacro PrepareExisting uninstall/)
  assert.doesNotMatch(uninstall,/--verify-previous|resume_old|Exec /)
})

test('安装与卸载共用独占锁和随包预检，仅随包程序负责验证',()=>{
  assert.doesNotMatch(source,/nsExec|ExecShell|--(?:un)?install|usbip-setup|CloudWorkUsbHelper/i)
  assert.deepEqual(source.match(/^\s*ExecWait .+$/gm)?.map(s=>s.trim()),[
    `ExecWait '"$PLUGINSDIR\\PrepareUpgrade.exe" --prepare-upgrade' $RestartTray`,
    `ExecWait '"$PLUGINSDIR\\PrepareUpgrade.exe" --verify-previous $RestartTray' $0`])
  assert.ok(source.includes('File /r "${STAGE}/*"'))
  assert.ok(source.includes('Local\\${App}.Extract'))
  assert.ok(source.includes('Local\\${App}.Guard'))
  assert.ok(source.includes('ReadEnvStr $0 CW_GUARDED_SETUP'))
  for(const mode of [0,10,11])assert.ok(source.includes(`StrCmp $RestartTray ${mode} prepared`))
  for(const action of ['install','uninstall']){
    const section=source.slice(source.indexOf('!insertmacro LockProgram '+action)).split('SectionEnd')[0]
    assert.ok(section.startsWith('!insertmacro LockProgram '+action))
    assert.ok(section.indexOf('!insertmacro PrepareExisting')>0)
    assert.ok(section.indexOf('CloseHandle')>section.indexOf('!insertmacro PrepareExisting'))
  }
})

test('整包暂存后再切换，保留历史目录；卸载只按清单清理',()=>{
  const ordered=['File /r "${STAGE}/*"','WriteUninstaller','Rename "$INSTDIR" "$Previous"',
    'Rename "$PLUGINSDIR\\payload" "$INSTDIR"','Rename "$Previous" "$INSTDIR"','WriteRegStr HKCU']
  let pos=-1
  for(const step of ordered){
    const next=source.indexOf(step)
    assert.ok(next>pos,step);pos=next
  }
  assert.doesNotMatch(source,/RMDir\s+\/r|Delete .*launcher|Delete .*README|Delete .*index[.]html/i)
  assert.ok(uninstall.indexOf('Call un.CheckTree')>0)
  assert.ok(uninstall.indexOf('!include "${CLEANUP}"')>uninstall.indexOf('Call un.CheckTree'))
  assert.ok(uninstall.includes('ReadRegStr $0 HKCU "${RunKey}"'))
})

test('makensis 可用假程序编译安装和卸载逻辑，不执行产物',t=>{
  const dir=mkdtempSync(join(tmpdir(),'cw-nsis-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const stage=join(dir,'fake stage'),out=join(dir,'sample.exe'),cleanup=join(dir,'remove.nsh')
  mkdirSync(stage)
  for(const name of ['CloudWork.exe','CloudWorkDev.exe','CloudWorkUsbHelper.exe'])writeFileSync(join(stage,name),'not executable')
  writeFileSync(cleanup,'Delete "$INSTDIR\\CloudWork.exe"\nDelete "$INSTDIR\\CloudWorkUsbHelper.exe"\n')
  const prefix=process.platform==='win32'?'/':'-'
  const args=['WX','V2','DVERSION=0.0.0','DSTAGE='+stage,'DOUTPUT='+out,'DCLEANUP='+cleanup]
  const result=spawnSync('makensis',[...args.map(a=>prefix+a),script],{encoding:'utf8'})
  if(result.error?.code==='ENOENT')return t.skip('makensis 未安装')
  assert.ifError(result.error)
  assert.equal(result.status,0,result.stderr+result.stdout)
  assert.equal(readFileSync(out).subarray(0,2).toString(),'MZ')
  const dev=spawnSync('makensis',[prefix+'DCLOUDWORK_DEV',...args.map(a=>prefix+a),script],{encoding:'utf8'})
  assert.equal(dev.status,0,dev.stderr+dev.stdout)
  assert.ok(source.includes('!define App "CloudWorkDev"'))
  assert.ok(source.includes('!define App "CloudWork"'))
})
