import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,readFileSync,mkdtempSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {controller,updateChecker} from './clients/windows/tray.mjs'
import {current,latest,newer,updateMessage,windowsInstaller} from './packages/update.mjs'
import {checkBatch} from './clients/windows/desktop-check.mjs'
import {validate} from './packages/protocol/policy.mjs'

test('按数字比较稳定版本，拒绝非版本标签',()=>{
  assert.equal(newer('v0.10.1','0.9.9'),true)
  assert.equal(newer('v0.1.0','0.1.0'),false)
  assert.equal(newer('v0.9.9','1.0.0'),false)
  assert.throws(()=>newer('v1.0.0-beta'))
})
test('匿名访问正式发行版，拒绝异常或非稳定标签',async()=>{
  const tag=await latest(async(url,o)=>{
    assert.equal(url,'https://api.github.com/repos/ZH40s05/CloudWork/releases/latest')
    assert.equal(o.redirect,'error');assert.equal(o.headers.Authorization,undefined)
    return Response.json({tag_name:'v0.3.2'})
  })
  assert.match(updateMessage(tag,'0.3.1'),/发现新版本/)
  assert.match(updateMessage(tag,'0.3.2'),/已是最新/)
  assert.match(updateMessage(tag,'0.3.3'),/高于/)
  for(const response of [new Response(null,{status:403}),Response.json({tag_name:'bad'}),Response.json({tag_name:'v9.0.0',prerelease:true})])
    await assert.rejects(latest(async()=>response))
})
test('启动静默检查、跨重启去重、仅新版本通知、手动可重查',async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'cw-check-'))
  t.after(()=>{assert.equal(realpathSync(root),root);rmSync(root,{recursive:true})})
  let time=1,calls=0;const events=[]
  const make=()=>updateChecker(root,m=>events.push(m),async()=>++calls===1?'v0.1.0':'v9.0.0',()=>time)
  await make()(true);await make()(true);assert.equal(calls,1);assert.deepEqual(events,[])
  await make()();assert.equal(events.pop().type,'update')
  time+=86400000;await make()(true);assert.equal(events.pop().type,'updateAvailable')
  const failure=updateChecker(root,m=>events.push(m),async()=>{throw Error()},()=>time+86400000)
  await failure(true);assert.deepEqual(events,[]);await failure();assert.match(events.pop().text,/无法查询/)
})
test('静默安装包：限定正式来源、版本、平台、长度与 GitHub 摘要',async()=>{
  const name='CloudWork-Client-9.0.0-win-x64.exe',bytes=Buffer.from('installer')
  const asset={name,state:'uploaded',size:bytes.length,digest:'sha256:'+createHash('sha256').update(bytes).digest('hex'),
    browser_download_url:'https://github.com/ZH40s05/CloudWork/releases/download/v9.0.0/'+name}
  const release={tag_name:'v9.0.0',assets:[asset]}
  const get=async(url,opts)=>opts.redirect==='manual'?Response.redirect('https://release-assets.githubusercontent.com/download'):new Response(bytes)
  assert.deepEqual(await windowsInstaller(release,get),bytes)
  for(const bad of [{tag_name:'v0.0.0'},{draft:true},{prerelease:true},{assets:[]},
    ...[{size:2},{size:100},{digest:''},{digest:'sha256:'+'0'.repeat(64)},{browser_download_url:'https://example.com/'}].map(v=>({assets:[{...asset,...v}]}))])
    await assert.rejects(windowsInstaller({...release,...bad},get))
  await assert.rejects(windowsInstaller(release,async()=>Response.redirect('https://example.com/pkg')))
})
test('默认仅提示，开启后检查并静默安装，关闭可取消进行中的下载',async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'cw-silent-'))
  t.after(()=>{assert.equal(realpathSync(root),root);rmSync(root,{recursive:true})})
  const events=[],installed=[],tick=()=>new Promise(resolve=>setImmediate(resolve))
  let tag='v9.0.0'
  const make=(downloadInstaller=async()=>42, idle=()=>true)=>controller(root,m=>events.push(m),{
    platform:'win32',query:async()=>({tag_name:tag}),idle,downloadInstaller,install:async(_,b)=>installed.push(b)})
  const toggle=(ctl,value)=>ctl.command({action:'silentUpdate',value})
  const ctl=make();ctl.status();assert.equal(events.pop().silentUpdate,false)
  await ctl.checkUpdates(true);assert.equal(events.pop().type,'updateAvailable');assert.deepEqual(installed,[])
  await toggle(ctl,true);await tick();assert.deepEqual(installed,[42])
  make().status();assert.equal(events.pop().silentUpdate,true)
  // The same release is suppressed automatically across rollback/restart.
  await make().checkUpdates(true,true);assert.deepEqual(installed,[42]);tag='v9.0.1'
  let finish;const other=make(()=>new Promise(resolve=>{finish=resolve}))
  const attempt=other.checkUpdates(true,true);await tick();await toggle(other,false);finish(11);await attempt
  make().status();assert.equal(events.pop().silentUpdate,false);assert.deepEqual(installed,[42])
  await toggle(make(async()=>{throw Error('checksum')}),true);await tick()
  assert.equal(events.pop().type,'updateFailed');assert.deepEqual(installed,[42])
})
test('手动检查：关闭自动更新也在应用内校验安装，重复点击合并，禁止降级',async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'cw-manual-'))
  t.after(()=>{assert.equal(realpathSync(root),root);rmSync(root,{recursive:true})})
  const events=[],installed=[],fetching=Promise.withResolvers(),received=Promise.withResolvers()
  let downloads=0
  const check=ctl=>ctl.command({action:'update'})
  const make=(tag='v9.0.0',downloadInstaller=async()=>{downloads++;received.resolve();return fetching.promise})=>
    controller(root,m=>events.push(m),{platform:'win32',query:async()=>({tag_name:tag}),downloadInstaller,install:async(_,b)=>installed.push(b)})
  await check(make('v0.3.2'));assert.match(events.pop().text,/高于/)
  await check(make(current));assert.match(events.pop().text,/已是最新/);assert.equal(downloads,0)
  const c=make();const pending=check(c);await received.promise
  await check(c);assert.equal(events.pop().text,'更新正在进行中。');assert.equal(downloads,1)
  fetching.resolve(77);await pending;assert.deepEqual(installed,[77]);assert.match(events.pop().text,/下载/)
  await check(make('v9.0.0',async()=>{throw Error('digest')}));assert.equal(events.pop().type,'updateFailed')
  assert.deepEqual(installed,[77]);c.status();assert.equal(events.pop().silentUpdate,false)
})
test('安装期间不得跳过文件，检查结果不跳转到浏览器',()=>{
  const tray=readFileSync(new URL('./clients/windows/Tray.cs',import.meta.url),'utf8')
  const setup=readFileSync(new URL('./clients/windows/setup.nsi',import.meta.url),'utf8')
  assert.doesNotMatch(tray,/Open\(Releases\)|打开 GitHub|github\.com\/.+releases/)
  assert.match(setup,/AllowSkipFiles off/)
  assert.ok(setup.indexOf('CreateMutexW')>=0&&setup.indexOf('CreateMutexW')<setup.indexOf('--prepare-upgrade'))
  assert.ok(setup.indexOf('--prepare-upgrade')<setup.indexOf('File /r')&&setup.indexOf('File /r')<setup.indexOf('CloseHandle'))
})
test('托盘活动提示允许远程捕获，不截获输入或激活窗口',()=>{
  const tray=readFileSync(new URL('./clients/windows/Tray.cs',import.meta.url),'utf8')
  const glow=tray.slice(tray.indexOf('sealed class EdgeGlow'),tray.indexOf('sealed class ActivityDisplay'))
  assert.match(glow,/Layered\|Transparent\|NoActivate\|ToolWindow/)
  assert.match(glow,/SetWindowDisplayAffinity\(Handle,reading\?0x11u:0u\)/)
  assert.match(tray,/call\.excludeUntil=0;Refresh\(\)/)
  assert.match(tray,/excludeUntil>now/)
  assert.match(glow,/AI 正在操控此电脑/)
  assert.match(glow,/AI 后台运行/)
})
test('自检只向指定窗口写入合成值，不请求截图',()=>{
  const text='CW-'+'f'.repeat(20)
  const call=checkBatch(55,98,text)
  assert.ok(validate(call));assert.equal(call.arguments.pid,55);assert.equal(call.arguments.window_id,98)
  assert.equal(call.arguments.observe.include_screenshot,false)
  assert.deepEqual(call.arguments.steps,[{tool:'set_value',args:{name:'CloudWorkProbe',role:'textfield',value:text}}])
  assert.throws(()=>checkBatch(55,0,text))
})

test('Windows USB/IP 仅随包七个签名驱动与 helper，拒绝过期构建清单',()=>{
  const build=readFileSync(new URL('./deploy/windows_usb.py',import.meta.url),'utf8')
  for(const target of ['client','server','windows-server']){
    assert.match(readFileSync(new URL(`./deploy/build-${target}.py`,import.meta.url),'utf8'),/stage_usbip\(root, /)
  }
  const helperBuild=readFileSync(new URL('./packages/windows-usb/build-helper.ps1',import.meta.url),'utf8')
  const setup=readFileSync(new URL('./clients/windows/setup.nsi',import.meta.url),'utf8')
  assert.ok(build.includes("usbip/'Drivers'"))
  assert.ok(build.includes('Expected exactly seven pinned drivers'))
  assert.ok(build.includes('stale for source'))
  assert.ok(build.includes('does not match the current helper executable'))
  assert.ok(build.includes("'licenses'/'usbip'/'source'"))
  assert.ok(!build.includes("copy_dir('usbip-win2', 'bin'"))
  assert.ok(!build.includes("copy_dir('usbipd-win', 'bin'"))
  assert.ok(!build.includes('usbip/installer'))
  assert.ok(helperBuild.includes('Expected exactly 7 signed driver files'))
  assert.match(helperBuild,/usbip2_filter\\./i)
  assert.ok(helperBuild.includes('System.Web.Extensions.dll'))
  assert.ok(helperBuild.includes('UsbExport.cs'))
  assert.ok(helperBuild.includes('UsbImport.cs'))
  assert.ok(helperBuild.includes('PinnedHashes.g.cs'))
  assert.ok(helperBuild.includes('manifest was not written'))
  assert.ok(helperBuild.indexOf('csc.exe failed')<helperBuild.indexOf('WriteAllText($manifestPath'))
  assert.ok(helperBuild.includes("Sha256 = new Dictionary<string, string>"))
  assert.ok(helperBuild.includes("Driver = new Dictionary<string, string>"))
  assert.ok(!helperBuild.toLowerCase().includes('installer'))
  assert.match(setup,/File \/r .*\$\{STAGE\}/)
  assert.doesNotMatch(setup,/--install\b|--uninstall\b|usbip-setup\.json/)
  assert.doesNotMatch(setup,/usbipd|msiexec|\.msi/i)
})
test('USB 来源清单仅包含七个预期文件及摘要',()=>{
  const names=[]
  for(const product of ['usbip-win2','usbipd-win']){
    const text=readFileSync(new URL(`./clients/windows/vendor/usbip/${product}/SOURCE.txt`,import.meta.url),'utf8')
    for(const row of text.split('\n').filter(s=>s.startsWith(product+'/driver/'))){
      const [path,,hash]=row.split(' | ')
      assert.match(hash,/^[a-f0-9]{64}$/)
      names.push(path.split('/').at(-1))
    }
  }
  assert.deepEqual(names.sort(),['VBoxUSB.cat','VBoxUSB.inf','VBoxUSB.sys','VBoxUSBMon.sys','usbip2_ude.cat','usbip2_ude.inf','usbip2_ude.sys'])
})
test('真实 Windows USB 清单可暂存，且不含全局过滤器',t=>{
  const bin=new URL('./clients/windows/bin/',import.meta.url)
  if(!existsSync(bin) && process.env.CW_REQUIRE_USB_BUILD!=='1')return t.skip('纯源码环境未构建 Windows 助手')
  const stage=mkdtempSync(join(tmpdir(),'cw-usb-stage-'))
  t.after(()=>rmSync(stage,{recursive:true,force:true}))
  execFileSync('python3',['-B','-c',
    'from pathlib import Path; import sys; from windows_usb import stage_usbip; stage_usbip(Path.cwd().parent, Path(sys.argv[1]))',stage],
    {cwd:new URL('./deploy/',import.meta.url)})
  const manifest=JSON.parse(readFileSync(join(stage,'CloudWorkUsbHelper.manifest.json')))
  assert.equal(createHash('sha256').update(readFileSync(join(stage,manifest.helper.file))).digest('hex'),manifest.helper.sha256)
})

test('Windows helper source has no external host process or global filter path',()=>{
  const helper=readFileSync(new URL('./packages/windows-usb/UsbHelper.cs',import.meta.url),'utf8')
  const endpoint=readFileSync(new URL('./packages/protocol/usb-endpoint.mjs',import.meta.url),'utf8')
  assert.doesNotMatch(helper,/usbipd\.exe|usbip\.exe|launch-host|stop-host|RequiredBinNames|PinnedBinNames/)
  assert.doesNotMatch(endpoint,/launch-host|stop-host|usbipd\.exe|usbip\.exe/)
  assert.match(helper,/UsbExport\.Run/)
  assert.doesNotMatch(helper,/SetupDiCreateDeviceInfoW|UpdateDriverForPlugAndPlayDevicesW|SetupDiCallClassInstaller/)
  assert.match(helper,/SetupCopyOEMInfW\(Path.Combine\(driverDir, "VBoxUSB.inf"/)
  assert.doesNotMatch(helper,/Directory.GetFiles\(dir\)\)/)
  assert.match(helper,/if \(!TryAcquireInstallMutex\(out mutex, 0\)\) return 7/)
})

test('Windows 图标：程序和安装卸载器共用多尺寸图标，主窗口与托盘分别管理',()=>{
  const read=file=>readFileSync(new URL('./clients/windows/'+file,import.meta.url))
  const ico=read('CloudWork.ico'),sizes=new Set()
  assert.equal(ico.readUInt32LE(0),0x10000)
  for(let i=0;i<ico.readUInt16LE(4);i++){
    const p=6+16*i,n=ico[p]||256,bytes=ico.readUInt32LE(p+8),offset=ico.readUInt32LE(p+12)
    assert.equal(ico[p],ico[p+1]);assert.equal(ico.readUInt16LE(p+6),32)
    assert.ok(offset>=6+16*ico.readUInt16LE(4)&&bytes>40&&offset+bytes<=ico.length)
    if(ico.readUInt32LE(offset)===40){
      assert.equal(ico.readInt32LE(offset+4),n);assert.equal(ico.readInt32LE(offset+8),2*n)
      assert.ok(bytes>=40+n*n*4+Math.ceil(n/32)*4*n)
    }else{
      assert.equal(ico.readUInt32BE(offset),0x89504e47)
      assert.equal(ico.readUInt32BE(offset+16),n);assert.equal(ico.readUInt32BE(offset+20),n)
    }
    sizes.add(n)
  }
  for(const size of [16,20,24,32,40,48,64,96,128,256])assert.ok(sizes.has(size))
  assert.ok(read('build-tray.ps1').toString().includes('/win32icon:CloudWork.ico'))
  const setup=read('setup.nsi').toString(),tray=read('Tray.cs').toString()
  for(const kind of ['MUI_ICON','MUI_UNICON'])assert.ok(setup.includes('!define '+kind+' "CloudWork.ico"'))
  assert.ok(setup.includes('CreateShortcut "$SMPROGRAMS\\${Shortcut}.lnk" "$INSTDIR\\${App}.exe" "" "$INSTDIR\\${App}.exe" 0'))
  const panel=tray.slice(tray.indexOf('public FlutterWindow('),tray.indexOf('void ResizeView('))
  assert.match(panel,/ShowInTaskbar=true/);assert.match(panel,/ExtractAssociatedIcon[(]Application.ExecutablePath[)]/)
  assert.ok(panel.includes('Icon=panelIcon;')&&panel.indexOf('Icon=panelIcon;')<panel.indexOf('LoadPosition();'))
  assert.ok(tray.includes('icon.Icon = CloudIcon(c)')&&tray.includes('ShowInTaskbar=false'))
})
