import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {mkdtempSync,writeFileSync,rmSync,existsSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import {maintainUsb,prepareReceiver} from './clients/windows/usb-maintenance.mjs'
import {probeWindowsUsb} from './packages/protocol/usb-endpoint.mjs'
import {controller} from './clients/windows/tray.mjs'
import {attach} from './packages/client-core/device.mjs'

function folder(t){
  const path=mkdtempSync(join(tmpdir(),'cw-maintenance-'))
  t.after(()=>rmSync(path,{recursive:true,force:true}))
  return path
}
test('旧版或不匹配的助手不可运行，组件维护仅允许固定命令，不经 shell',async t=>{
  const app=folder(t),calls=[]
  const exe=join(app,'CloudWorkUsbHelper.exe'),meta=join(app,'package.json')
  writeFileSync(exe,'fixture');writeFileSync(meta,'{}')
  const run=(...args)=>{calls.push(args);const child=new EventEmitter();queueMicrotask(()=>child.emit('exit',0));return child}
  await assert.rejects(maintainUsb(app,'install',run))
  writeFileSync(meta,JSON.stringify({usbMaintenanceSha256:createHash('sha256').update('fixture').digest('hex')}))
  await assert.rejects(maintainUsb(app,'--service',run))
  assert.equal(await maintainUsb(app,'install',run),'USB 系统服务已安装。')
  assert.equal(await maintainUsb(app,'remove',run),'USB 系统服务已移除。')
  assert.deepEqual(calls.map(([file,args,o])=>[file,args,o.shell]),[[exe,['--install','--app',app],false],[exe,['--uninstall'],false]])
  writeFileSync(exe,'changed');await assert.rejects(maintainUsb(app,'install',run));assert.equal(calls.length,2)
})
test('组件探测区分未安装、仅系统服务和主控就绪，不执行附加操作',async()=>{
  for(let i=0;i<3;i++){
    const calls=[]
    const info=await probeWindowsUsb('test',async (_,args)=>{
      calls.push(args)
      if(calls.length>i)throw Error()
      return {out:'{"helper":true}'}
    })
    if(i===0)assert.match(info,/系统服务未响应.*安装或修复共享组件/)
    if(i===1)assert.match(info,/接收主控未就绪.*接收远端 USB 设备/)
    if(i===2)assert.equal(info,'USB 系统服务和接收主控均正常。')
    assert.deepEqual(calls,[['cloudwork-status'],['port']].slice(0,i+1))
  }
})
test('本机主动开启接收只检查一次；远程、重连、关闭无安装副作用',async t=>{
  const calls=[];let ui
  const ctl=controller(folder(t),()=>{},{platform:'win32',prepare:async(_,pipe,current)=>{assert.ok(current());calls.push(pipe)},
    start:async o=>{ui=o.ui;ui.paired('wss://test/device');return {readyState:1,terminate(){},setUsbReceive(){}}}})
  const toggle=value=>ctl.command({action:'permissions',key:'usbReceive',value})
  await ctl.command({action:'connect',url:'wss://test/device'})
  await ui.setPermission('usbReceive',true);await toggle(false);assert.equal(calls.length,0)
  await toggle(true);await toggle(true);await toggle(false);assert.equal(calls.length,1)
  await ctl.command({action:'disconnect'})
})
test('接收主控失败后可显式重试，重试不修改接收权限也不安装共享服务',async t=>{
  const events=[],root=folder(t);let calls=0,finish
  const ctl=controller(root,m=>events.push(m),{platform:'win32',
    maintenance:()=>assert.fail('不应安装共享组件'),
    prepare:async(_,pipe,current,options)=>{
      if(++calls===1)throw Error('已取消管理员授权')
      assert.ok(current());assert.equal(options.installed(),true)
      await new Promise(resolve=>{finish=resolve})
    }})
  const last=()=>events.filter(m=>m.type==='status').at(-1)
  await assert.rejects(ctl.command({action:'permissions',key:'usbReceive',value:true}),/取消/)
  assert.equal(last().receiverFailed,true);assert.equal(last().usbReceive,false)
  const retry={action:'usbComponent',operation:'receiver'}
  const first=ctl.command(retry);await ctl.command(retry)
  assert.equal(calls,2);finish();await first
  assert.equal(last().receiverFailed,false);assert.equal(last().usbReceive,false)
  assert.equal(last().upgradeBusy,false)
})
test('主控已就绪不提权，缺少时单次启动，授权取消不重试',async()=>{
  let starts=0,state='ready',exit=3
  const opts={inspect:async()=>state,installed:()=>true,start:(file,args,options)=>{
    starts++;assert.deepEqual(args,['--receiver-enable']);assert.equal(options.shell,false)
    const child=new EventEmitter();queueMicrotask(()=>{if(exit===0)state='ready';child.emit('exit',exit)});return child
  }}
  const run=()=>prepareReceiver('app','pipe',()=>true,opts)
  await run();assert.equal(starts,0);state='controller'
  await assert.rejects(run(),/取消/);assert.equal(starts,1)
  exit=0;await run();assert.equal(starts,2);await run();assert.equal(starts,2)
  state='missing';await assert.rejects(run(),/未响应/);assert.equal(starts,2)
})
test('安装完成后助手仍未响应，开启接收不能把安装成功当作失败原因',async()=>{
  await assert.rejects(prepareReceiver('app','pipe',()=>true,{
    inspect:async()=>'missing',installed:()=>false,install:async()=>0
  }),/系统服务未响应/)
  await assert.rejects(prepareReceiver('app','pipe',()=>true,{
    inspect:async()=>'missing',installed:()=>false,install:async()=>3
  }),/已取消管理员授权/)
})
test('配对、共享开关、重连不安装组件；维护只在断开时显式执行，且不修改权限',async t=>{
  const root=folder(t),calls=[],events=[]
  const req={action:'usbComponent',operation:'install'}
  const connect={action:'connect',url:'wss://test/device'}
  const ctl=controller(root,m=>events.push(m),{platform:'win32',maintenance:async(_,op)=>calls.push(op),
    start:async({ui})=>{ui.paired(connect.url);return {terminate(){},setUsb(){}}}})
  await ctl.command(connect)
  await ctl.command({action:'permissions',key:'usb',value:true})
  const file=join(root,'permissions.json'),saved=readFileSync(file,'utf8')
  await ctl.command(req);assert.deepEqual(calls,[])
  assert.match(events.at(-1).text,/断开/)
  await ctl.command({action:'disconnect'});await ctl.command(req)
  assert.deepEqual(calls,['install']);assert.equal(readFileSync(file,'utf8'),saved)
  assert(!existsSync(join(root,'usbip-setup.json')))
})
test('本机撤权再恢复后不交付旧截图，也不补发操作',async()=>{
  for(const phase of ['paint','driver']){
    let revision=0,calls=0
    const s=new EventEmitter(),frames=[]
    s.readyState=1;s.send=m=>frames.push(JSON.parse(m));s.terminate=()=>assert.fail()
    const params={name:'get_desktop_state',arguments:{}}
    const driver={tools:[params],client:{async callTool(){calls++;revision+=2;return {content:[{type:'text',text:'old-frame'}]}}}}
    attach(s,driver,{},()=>true,()=>{},async()=>{if(phase==='paint')revision+=2},null,null,null,()=>revision)
    const recv=msg=>s.listeners('message')[0](JSON.stringify(msg),false)
    await recv({paired:'yes'});await recv({key:'k',params})
    assert.equal(frames[0].result.isError,true);assert.doesNotMatch(JSON.stringify(frames),/old-frame/)
    assert.equal(calls,phase==='paint'?0:1)
  }
})
