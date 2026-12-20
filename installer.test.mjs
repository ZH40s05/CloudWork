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

test('安装与卸载共用独占锁和随包预检，不调用 USB 助手或执行旧目录程序',()=>{
  assert.doesNotMatch(source,/nsExec|ExecShell|--(?:un)?install|usbip-setup|CloudWorkUsbHelper/i)
  assert.deepEqual(source.match(/^\s*ExecWait .+$/gm)?.map(s=>s.trim()),[
    `ExecWait '"$PLUGINSDIR\\PrepareUpgrade.exe" --prepare-upgrade' $RestartTray`])
  assert.ok(source.includes('File /r "${STAGE}/*"'))
  assert.ok(source.includes('Local\\CloudWork.Extract'))
  assert.ok(source.includes('Local\\CloudWork.Guard'))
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
  for(const name of ['CloudWork.exe','CloudWorkUsbHelper.exe'])writeFileSync(join(stage,name),'not executable')
  writeFileSync(cleanup,'Delete "$INSTDIR\\CloudWork.exe"\nDelete "$INSTDIR\\CloudWorkUsbHelper.exe"\n')
  const prefix=process.platform==='win32'?'/':'-'
  const args=['WX','V2','DVERSION=0.0.0','DSTAGE='+stage,'DOUTPUT='+out,'DCLEANUP='+cleanup]
  const result=spawnSync('makensis',[...args.map(a=>prefix+a),script],{encoding:'utf8'})
  if(result.error?.code==='ENOENT')return t.skip('makensis 未安装')
  assert.ifError(result.error)
  assert.equal(result.status,0,result.stderr+result.stdout)
  assert.equal(readFileSync(out).subarray(0,2).toString(),'MZ')
})
