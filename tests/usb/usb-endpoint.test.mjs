import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer,connect} from 'node:net'
import {once} from 'node:events'
import {copyFileSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {delimiter,join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {usbDescriptor,usbManager} from '../../packages/protocol/usb-endpoint.mjs'
import {unframe} from '../../packages/protocol/usb.mjs'

const id='123e4567-e89b-12d3-a456-426614174000',other='123e4567-e89b-12d3-a456-426614174001',busid='1-2'
const request=(op,extra={})=>({op,leaseId:id,busid,key:op,...extra})
const deferred=()=>Promise.withResolvers()
// Help texts as printed by usbip-win2 (top level, then attach) and by usbipd-win unbind.
const TOP_HELP='OPTIONS:\n  -t, --tcp-port TEXT:INT in [1024 - 65535] [3240]\nSUBCOMMANDS:\n  attach  Attach remote/persistent USB device(s)\n'
const ATTACH_HELP='    -t, --terse  Show port number as a result\n    --once  Do not start automatic attach attempts if cannot connect\n'
const LEGACY_ATTACH_HELP='    -r, --remote TEXT REQUIRED\n    -b, --bus-id TEXT REQUIRED\n'
const UNBIND_HELP='  -b, --busid <BUSID>  Stop sharing device having <BUSID>\n  -g, --guid <GUID>  Stop sharing persisted device having <GUID>\n'
const LEGACY_UNBIND_HELP='  -b, --busid <BUSID>  Stop sharing device having <BUSID>\n'
const unsupported='本机未提供所需的 USB/IP 能力'
function endpoint({platform='linux',client='usbip',server='usbipd',run,linuxDevice,port,isActive,helper='',enabled=true}={}){
  const sent=[],calls=[]
  const manager=usbManager({enabled,receiveEnabled:true,isActive,port,helper,commands:{platform,client,server,linuxDevice,run:async(_command,args)=>{calls.push(args);return {out:await run?.(args)??''}}},send:m=>sent.push(m)})
  return {manager,sent,calls}
}
async function host(t){
  const sockets=new Set()
  const server=createServer(s=>{sockets.add(s);s.on('error',()=>{});s.once('close',()=>sockets.delete(s))})
  server.listen(0,'127.0.0.1');await once(server,'listening')
  t.after(()=>{for(const s of sockets)s.destroy();return new Promise(resolve=>server.close(resolve))})
  return server
}
// A fake helper speaks the same one-line protocol as the privileged helper.
async function helper(t,replyFor){
  const dir=mkdtempSync(join(tmpdir(),'cw-usb-helper-')),path=join(dir,'helper.sock'),seen=[]
  const server=createServer(socket=>{
    let buffer=''
    socket.on('error',()=>{})
    socket.on('data',chunk=>{
      buffer+=chunk;const end=buffer.indexOf('\n');if(end<0)return
      const {argv}=JSON.parse(buffer.slice(0,end));seen.push(argv)
      const reply=replyFor(argv)
      socket.end((typeof reply==='string'?reply:JSON.stringify(reply))+'\n')
    })
  })
  server.listen(path);await once(server,'listening')
  t.after(()=>{rmSync(dir,{recursive:true,force:true});return new Promise(resolve=>server.close(resolve))})
  return {path,seen}
}

test('端点进程重建后只复核原回执，丢失时保留异常，已完成的确认可重放',async t=>{
  const token='d'.repeat(32),dir=mkdtempSync(join(tmpdir(),'cw-local-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  let ok=false
  const {path,seen}=await helper(t,argv=>argv[0]==='export'?{code:0,out:'capture:'+token}:ok?{code:0}:{code:1,err:'missing receipt'})
  const open=()=>{
    const x=endpoint({platform:'win32',helper:path})
    x.manager.restoreJournal(join(dir,'journal.json'));return x
  }
  const a=open();await a.manager.receive(request('export'));await a.manager.receive(request('release'))
  const b=open();assert.equal(b.manager.descriptor.orphaned.length,1)
  await b.manager.receive(request('release'));assert.match(b.sent.at(-1).usb.error,/missing receipt/)
  ok=true;await b.manager.receive(request('release',{verify:true}));assert.equal(b.sent.at(-1).usb.confirmed,true)
  const c=open();await c.manager.receive(request('release',{verify:true}));assert.equal(c.sent.at(-1).usb.confirmed,true)
  assert.deepEqual(seen.slice(1),Array(3).fill(['wait-release',token]))
})
test('Windows 设备名称：复合器件按精确父节点合并，显示接口型号和设备产品名',async()=>{
  const {displayNames}=await import('../../packages/protocol/usb-windows-names.mjs')
  const left='USB\\VID_1234&PID_5678\\A',right=left.slice(0,-1)+'B'
  const nodes=[{id:left,name:'USB Composite Device',product:'Dev Kit'},
    {id:right,name:'USB 复合设备',product:'Camera'},
    {id:'USB\\VID_1234&PID_5678&MI_00\\A',parent:left.toLowerCase(),name:'Sample Probe (JTAG interface)'},
    {id:'USB\\VID_1234&PID_5678&MI_01\\A',parent:left,name:'Sample Probe (System Console)'},
    {id:'USB\\VID_1234&PID_5678&MI_00\\B',parent:right,name:'USB Video Device',friendly:'高清相机'},
    {id:'OTHER',name:'Generic USB Hub',friendly:'  Reader\u202e  2 '},
    {id:'BAD',name:'USB Composite Device',product:'USB\\VID_1234&PID_5678\\PRIVATE'}]
  const names=displayNames(nodes)
  assert.equal(names.get(left),'Sample Probe · Dev Kit');assert.equal(names.get(right),'高清相机')
  assert.equal(names.get('OTHER'),'Reader 2');assert.equal(names.has('BAD'),false)
})
test('Windows USB 名称只缓存展示数据，切换设备刷新；不暴露实例路径，查询失败保留原描述',async t=>{
  const {nameResolver}=await import('../../packages/protocol/usb-windows-names.mjs')
  let calls=0,now=0,failed=false
  const device={BusId:busid,InstanceId:'USB\\VID_1234&PID_0001\\SECRET',DeviceName:'1234:0001 USB Composite Device',Stub:false}
  const {path}=await helper(t,()=>({code:0,out:JSON.stringify({Devices:[device]})}))
  const windowsDeviceNames=nameResolver(async()=>{
    calls++;if(failed)throw Error('CIM unavailable')
    return [{id:device.InstanceId,friendly:'诊断适配器'}]
  },()=>now)
  const m=usbManager({helper:path,enabled:true,commands:{platform:'win32',windowsDeviceNames}})
  const [a,b]=await Promise.all([m.list(),m.list()]);assert.deepEqual(a,b)
  assert.equal(a[0].displayName,'诊断适配器');assert.equal(calls,1);assert.doesNotMatch(JSON.stringify(a),/SECRET/)
  device.ClientIPAddress='127.0.0.1';assert.equal((await m.list())[0].attached,true);assert.equal(calls,1)
  failed=true;device.InstanceId+='-new';const [fallback]=await m.list()
  assert.equal(calls,2);assert.equal(fallback.displayName,undefined);assert.equal(fallback.raw,device.DeviceName)
  now+=6000;failed=false;assert.equal((await m.list())[0].displayName,'诊断适配器')
  now+=31000;device.Stub=true;assert.equal((await m.list())[0].displayName,undefined)
  assert.equal(calls,3)
})
test('Windows 热拔后旧回执一直报错：只由同口唯一、非存根、空闲的原生枚举解锁',async t=>{
  const token='b'.repeat(32),dir=mkdtempSync(join(tmpdir(),'cw-replug-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const native={BusId:busid,InstanceId:'USB-private',Stub:false,ClientIPAddress:null,Compatibility:'known-driver',Driver:'usbser'}
  let devices=[],err='USB native device did not return: '+busid
  const {path,seen}=await helper(t,([cmd])=>{
    if(cmd==='export')return {code:0,out:'capture:'+token}
    if(cmd==='wait-release')return {code:1,err}
    if(cmd==='state')return {code:0,out:JSON.stringify({Devices:devices})}
    throw Error('unexpected '+cmd)
  })
  const open=()=>{
    const x=endpoint({platform:'win32',helper:path})
    x.manager.restoreJournal(join(dir,'journal.json'));return x
  }
  const release=request('release',{verify:true,retry:true})
  const a=open();await a.manager.receive(request('export'));await a.manager.receive(release)
  assert.equal(a.sent.at(-1).usb.error,err)
  assert.equal(a.manager.descriptor.orphaned[0].nativeRecovery,true)
  for(devices of [[],[{...native,BusId:'1-3'}],[native,native],[{...native,Stub:true}],
    [{...native,ClientIPAddress:'127.0.0.1'}],[{...native,ClientIPAddress:undefined}],
    [{...native,Physical:false}],[{...native,Physical:true,Compatibility:'shared'}],[{...native,Compatibility:undefined}],
    [{...native,InstanceId:''}],[{...native,Compatibility:'shared'}],[native,{BusId:busid,Stub:true}]]){
    await a.manager.receive(release);assert.equal(a.sent.at(-1).usb.error,err)
  }
  devices=[native];err='USB native device did not return: 1-9'
  await a.manager.receive(release);assert.equal(a.sent.at(-1).usb.error,err)
  assert.equal(a.manager.descriptor.orphaned[0].nativeRecovery,undefined)
  err='USB native device did not return: '+busid
  devices=[{...native,Physical:true,Compatibility:undefined}]
  const b=open();await b.manager.receive(release)
  assert.equal(b.sent.at(-1).usb.confirmed,true);assert.deepEqual(b.manager.descriptor.orphaned,[])
  assert.equal(JSON.stringify(b.sent).includes('USB-private'),false)
  const c=open();await c.manager.receive(release);assert.equal(c.sent.at(-1).usb.confirmed,true)
  assert.equal(seen.filter(([op])=>op==='export').length,1)
  await c.manager.receive(request('export',{leaseId:other}));assert.equal(c.sent.at(-1).usb.op,'ready')
  await c.manager.receive(request('release',{leaseId:other,verify:true}));assert.equal(c.sent.at(-1).usb.confirmed,true)
})
test('Windows 助手重启丢失回执：仅凭旧日志、空清单或助手状态异常都不能签收',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'cw-usb-reboot-')),file=join(dir,'journal.json')
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const entry={id,busid,op:'export',platform:'win32',receipt:'a'.repeat(32)}
  writeFileSync(file,JSON.stringify([entry]))
  let reply={code:0,out:'{"Devices":[]}'}
  const {path,seen}=await helper(t,([cmd])=>cmd==='wait-release'?{code:1,err:'Unknown USB export receipt'}:reply)
  const {sent,manager}=endpoint({platform:'win32',helper:path});manager.restoreJournal(file)
  assert.equal(manager.descriptor.orphaned[0].nativeRecovery,true)
  const release=request('release',{verify:true,retry:true})
  await manager.receive(release);assert.match(sent.at(-1).usb.error,/Unknown USB export receipt/)
  reply={code:1,err:'state unavailable'};await manager.receive(release);assert.equal(sent.at(-1).usb.op,'error')
  reply={code:0,out:JSON.stringify({Devices:[{BusId:busid,InstanceId:'native',ClientIPAddress:null,Stub:false,Compatibility:'unverified'}]})}
  await manager.receive(release);assert.equal(sent.at(-1).usb.confirmed,true)
  const length=seen.length
  writeFileSync(file,JSON.stringify([{...entry,receipt:undefined}]))
  const fresh=endpoint({platform:'win32',helper:path});fresh.manager.restoreJournal(file)
  assert.equal(fresh.manager.descriptor.orphaned[0].nativeRecovery,undefined)
  await fresh.manager.receive(release);assert.match(fresh.sent.at(-1).usb.error,/缺少原导出回执/)
  assert.equal(seen.length,length)
})
test('Windows 自动归还复核跨助手短暂离线和捕获等待超时，不把超时当成空闲',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'cw-usb-pipe-')),file=join(dir,'journal.json')
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const receipt='c'.repeat(32)
  writeFileSync(file,JSON.stringify([{id,busid,op:'export',platform:'win32',receipt}]))
  const pipe=join(dir,'helper.sock'),seen=[]
  const {sent,manager}=endpoint({platform:'win32',helper:pipe});manager.restoreJournal(file)
  const release=request('release',{verify:true,retry:true})
  const expectRetry=async()=>{
    await manager.receive(release);assert.equal(sent.at(-1).usb.op,'error')
    assert.equal(manager.descriptor.orphaned[0].nativeRecovery,true)
  }
  await expectRetry() // ENOENT: helper is restarting
  let result={code:1,err:'USB capture cleanup timeout'}
  const server=createServer(socket=>socket.once('data',chunk=>{
    seen.push(JSON.parse(chunk).argv);socket.end(JSON.stringify(result)+'\n')
  }))
  server.listen(pipe);await once(server,'listening');t.after(()=>new Promise(r=>server.close(r)))
  await expectRetry();assert.deepEqual(seen,[['wait-release',receipt]])
  result={code:0,out:''};await manager.receive(release)
  assert.equal(sent.at(-1).usb.confirmed,true);assert.deepEqual(manager.descriptor.orphaned,[])
  assert.deepEqual(seen,Array(2).fill(['wait-release',receipt]))
})
test('本机升级占用仅在旧连接永久关闭后提供失败租约标识，不发送文件路径',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'cw-usb-closed-')),journal=join(dir,'journal.json')
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const {path,seen}=await helper(t,()=>({code:1,err:'no native action expected'}))
  writeFileSync(journal,JSON.stringify([id,other].map(id=>({id,busid,op:'export',platform:'win32',receipt:'d'.repeat(32)}))))
  const events=[],m=usbManager({helper:path,commands:{platform:'win32'},onLeases:(...args)=>events.push(args)})
  m.restoreJournal(journal)
  await assert.rejects(m.releaseAll());assert.deepEqual(events,[[true]])
  await assert.rejects(m.releaseAll({disconnected:true}))
  assert.deepEqual(events,[[true],[true,{journal,ids:[id,other]}]])
  assert.ok(!JSON.stringify(m.descriptor).includes('journal.json'));assert.deepEqual(seen,[])
})
test('Windows 重连只读补签已保存的清理结果，不能触碰仍待核实的端口',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'cw-usb-issued-')),file=join(dir,'journal.json')
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const {path,seen}=await helper(t,()=>({code:1,err:'unexpected native command'}))
  writeFileSync(file,JSON.stringify([{id,done:true},{id:other,busid,op:'export',platform:'win32',receipt:'d'.repeat(32)}]))
  const {manager,sent}=endpoint({platform:'win32',helper:path})
  manager.restoreJournal(file);assert.equal(manager.descriptor.releaseProofV,1)
  await manager.receive(request('receipt'));assert.equal(sent.at(-1).usb.confirmed,true)
  assert.equal(sent.at(-1).usb.op,'receiptResult')
  await manager.receive(request('receipt',{leaseId:other}));assert.equal(sent.at(-1).usb.confirmed,false)
  assert.equal(manager.descriptor.orphaned.length,1);assert.deepEqual(seen,[])
})
test('Linux 旧助手在导出前被拒绝，其他租约回执不能清除异常',async t=>{
  let version=1,receipt=other
  const {path,seen}=await helper(t,argv=>({code:0,out:argv[0]==='cloudwork-status'?JSON.stringify({cleanupV:version}):
    argv[0]==='export'?'lease:'+id:JSON.stringify({leaseId:receipt,busid,state:'restored',cleaned:true})}))
  const {manager,sent}=endpoint({helper:path})
  await manager.receive(request('export'));assert.match(sent.at(-1).usb.error,/升级/)
  assert.deepEqual(seen,[['cloudwork-status']]);version=2
  await manager.receive(request('export'));await manager.receive(request('release'))
  assert.match(sent.at(-1).usb.error,/回执不匹配/);assert.equal(manager.descriptor.orphaned.length,1)
  receipt=id;await manager.receive(request('release'));assert.equal(manager.descriptor.orphaned.length,0)
})
test('Windows 以系统服务为准，无需兼容等级；不补造空服务或发出实例号',async t=>{
  const devices=[
    {BusId:busid,InstanceId:'USB-private',DeviceName:'Adapter',Physical:true,Driver:'OtherBus',
      FunctionDrivers:['SampleDrv','  ',null,'MixedCase'],VendorId:1,ProductId:2},
    {BusId:'1-3',InstanceId:'USB-other',DeviceName:'Camera',Driver:'',FunctionDrivers:[''],Compatibility:'unverified'}
  ]
  const {path}=await helper(t,([cmd])=>({code:0,out:cmd==='port'?'':JSON.stringify({Devices:devices})}))
  const {manager}=endpoint({platform:'win32',helper:path})
  assert.deepEqual(await manager.list(),[
    {busid,raw:'Adapter',driver:'OtherBus',functionDrivers:['SampleDrv','MixedCase'],vidPid:'0001:0002',shared:false,attached:false},
    {busid:'1-3',raw:'Camera',shared:false,attached:false}
  ])
})
test('Windows 驱动仅供参考，陌生驱动和混合接口可直接请求流转，不泄露原始实例号',async t=>{
  const token='8'.repeat(32),devices=[
    {BusId:busid,InstanceId:'USB-private',DeviceName:'Mixed',Description:'Mixed [compat]',VendorId:0x9fb,ProductId:0x6010,
      Driver:'usbccgp',FunctionDrivers:['WinUSB','HidUsb'],Compatibility:'unverified',DeviceClass:0,Interfaces:2},
    {BusId:'1-4',InstanceId:'USB-2',Description:'Future',Driver:'FutureDevice',Compatibility:'unverified'},
    {BusId:'1-5',InstanceId:'USB-3',Description:'Serial',Driver:'usbser',Compatibility:'known-driver'},
    {BusId:'1-6',InstanceId:'USB-4',Description:'Captured',Stub:true,Compatibility:'shared',ClientIPAddress:'127.0.0.1'},
    {BusId:'2-1',InstanceId:'USB-5',Description:'Legacy'}
  ]
  const {path,seen}=await helper(t,([cmd])=>({code:0,out:({state:JSON.stringify({Devices:devices}),port:'',
    export:'capture:'+token,'wait-release':'export-error:VBoxUSB claim failed'})[cmd]}))
  const {manager,sent}=endpoint({platform:'win32',helper:path})
  const list=await manager.list()
  assert.equal(list.length,devices.length)
  assert.deepEqual(list[0],{busid,raw:'Mixed',vidPid:'09fb:6010',driver:'usbccgp',functionDrivers:['WinUSB','HidUsb'],
    deviceClass:0,interfaces:2,shared:false,attached:false})
  assert.equal(list[1].driver,'FutureDevice');assert.equal(list[2].driver,'usbser')
  assert.ok(list.every(d=>!Object.hasOwn(d,'compatibility')))
  assert.equal(list[3].shared,true);assert.equal(list[3].attached,true)
  assert.deepEqual(list[4],{busid:'2-1',raw:'Legacy',shared:false,attached:false})
  assert.deepEqual(seen,[['port'],['state']])
  await manager.receive(request('export'));await manager.receive(request('release',{verify:true}))
  assert.deepEqual(seen.slice(2),[['export',busid,'bind'],['wait-release',token]])
  assert.equal(sent.at(-1).usb.confirmed,true);assert.equal(sent.at(-1).usb.exportError,'VBoxUSB claim failed')
  assert.deepEqual(manager.descriptor.orphaned,[])
  await manager.receive(request('release',{verify:true}));assert.equal(sent.at(-1).usb.exportError,'VBoxUSB claim failed')
  await manager.receive(request('export',{busid:'1-4',leaseId:other}))
  assert.equal(sent.at(-1).usb.op,'ready');assert.deepEqual(seen.at(-1),['export','1-4','bind'])
  await manager.receive(request('release',{leaseId:other}))
})
test('Windows 明确拒绝导出不遗留异常；不完整的成功响应不能证明归还',async t=>{
  let refuse=true
  const {path}=await helper(t,()=>refuse?{code:1,err:'not shared'}:{code:0,out:''})
  const {manager,sent}=endpoint({platform:'win32',helper:path})
  await manager.receive(request('export'));assert.match(sent.at(-1).usb.error,/not shared/)
  assert.equal(manager.descriptor.orphaned.length,0)
  refuse=false;await manager.receive(request('export',{leaseId:other}))
  assert.match(sent.at(-1).usb.error,/回执/);assert.equal(manager.descriptor.orphaned.length,1)
})
test('Windows export confirms cleanup on another pipe and surfaces native failures',async t=>{
  const token='a'.repeat(32)
  let recovered=false
  const {path,seen}=await helper(t,argv=>argv[0]==='export'?{code:0,out:'capture:'+token}:recovered?{code:0,out:'ok'}:{code:1,err:'device did not return'})
  const {manager,sent}=endpoint({platform:'win32',helper:path})
  await manager.receive(request('export'))
  assert.equal(sent.at(-1).usb.op,'ready')
  await manager.receive(request('release'))
  assert.deepEqual(seen,[['export',busid,'bind'],['wait-release',token]])
  assert.match(sent.at(-1).usb.error,/device did not return/)
  assert.deepEqual(manager.descriptor.orphaned,[{leaseId:id,busid,op:'export'}])
  await manager.receive(request('release'))
  assert.match(sent.at(-1).usb.error,/device did not return/)
  assert.equal(seen.filter(a=>a[0]==='wait-release').length,2)
  assert.equal(manager.descriptor.orphaned.length,1)
  recovered=true;await manager.receive(request('release'))
  assert.equal(sent.at(-1).usb.op,'released')
  assert.equal(manager.descriptor.orphaned.length,0)
  await manager.receive(request('release'))
  assert.equal(sent.at(-1).usb.op,'released');assert.equal(seen.length,4)
})

test('Linux import uses the ephemeral native TCP port; relays only while active; release checks the exact slot',async t=>{
  let port,active=true,client
  const {manager,sent,calls}=endpoint({isActive:()=>active,run:async args=>{
    if(args[2]==='attach'){port=Number(args[1]);client=connect(port,'127.0.0.1');await once(client,'connect')}
    if(args[0]==='port')return 'Port 03: in use\n -> usbip://127.0.0.1:3240/1-2\nPort 07: in use\n -> usbip://127.0.0.1:'+port+'/1-2\n'
  }})
  t.after(()=>{client?.destroy();return manager.releaseAll()})
  await manager.receive(request('import'))
  assert.deepEqual(calls[0],['--tcp-port',String(port),'attach','-r','127.0.0.1','-b',busid])
  assert.equal(sent[0].usb.port,port)
  assert.equal(sent[1].usb.op,'attached')
  const incoming=once(client,'data');manager.receiveBinary({leaseId:id,payload:Buffer.from('to driver')})
  assert.equal((await incoming)[0].toString(),'to driver')
  const binary=deferred();const push=sent.push.bind(sent);sent.push=m=>{if(m.binary)binary.resolve(m);return push(m)}
  client.write('from driver');await binary.promise
  assert.equal(unframe(sent.find(m=>m.binary).binary).payload.toString(),'from driver')
  active=false;assert.equal(manager.receiveBinary({leaseId:id,payload:Buffer.from('blocked')}),false)
  await manager.receive(request('release'))
  assert.deepEqual(calls.at(-1),['detach','--port','7'])
  assert.deepEqual(sent.at(-1).usb,{op:'released',leaseId:id,key:'release'})
})

test('Windows inventory uses usbipd state without an importer and unbinds only its own GUID',async t=>{
  const server=await host(t),guid='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  let shared=false
  const {manager,sent,calls}=endpoint({platform:'win32',client:'',port:server.address().port,run:async args=>{
    if(args[0]==='state')return JSON.stringify({Devices:[{BusId:busid,InstanceId:'USB device',Description:'Mock drive',PersistedGuid:shared?guid:null},{BusId:null,InstanceId:'Disconnected'}]})
    if(args[0]==='bind')shared=true
    if(args[0]==='unbind'&&args[1]==='--help')return UNBIND_HELP
    if(args[0]==='unbind')shared=false
  }})
  t.after(()=>manager.releaseAll())
  assert.equal(manager.descriptor.canImport,false)
  assert.equal(manager.descriptor.lifecycle,1)
  assert.deepEqual(manager.descriptor.components,{client:false,server:true})
  assert.deepEqual(await manager.list(),[{busid,raw:'Mock drive',shared:false,attached:false}])
  await manager.receive(request('export'));assert.equal(sent.at(-1).usb.op,'ready')
  assert.deepEqual(calls.filter(a=>a[0]==='bind'),[['bind','--busid',busid]])
  await manager.receive(request('release'));assert.deepEqual(calls.slice(-2),[['unbind','--help'],['unbind','--guid',guid]])
  shared=true;const count=calls.length
  await manager.receive(request('export'));await manager.receive(request('release'))
  assert.deepEqual(calls.slice(count),[['state']])
})

test('disabling during a pending bind cancels ready and reconciles the successful bind',async t=>{
  const server=await host(t),started=deferred(),finish=deferred()
  let driver='usb'
  const {manager,sent,calls}=endpoint({port:server.address().port,linuxDevice:async()=>({id:'1:2',driver}),run:async args=>{
    if(args[0]==='bind'){started.resolve();await finish.promise;driver='usbip-host'}
    if(args[0]==='unbind')driver='usb'
  }})
  const opening=manager.receive(request('export'));await started.promise
  const disabling=manager.setEnabled(false);finish.resolve();await Promise.all([opening,disabling])
  assert.deepEqual(calls,[['bind','--busid='+busid],['unbind','--busid='+busid]])
  assert.equal(driver,'usb');assert.equal(manager.descriptor.enabled,false);assert.deepEqual(sent,[])
  await manager.receive(request('import'));assert.equal(sent.at(-1).usb.op,'error')
})

test('Linux export does not claim or unbind an already usbip-host bound device',async t=>{
  const server=await host(t);let unbinds=0
  const {manager,sent,calls}=endpoint({port:server.address().port,linuxDevice:async()=>({id:'1:2',driver:'usbip-host'}),run:async args=>{if(args[0]==='unbind')unbinds++}})
  t.after(()=>manager.releaseAll())
  await manager.receive(request('export'));assert.equal(sent.at(-1).usb.op,'ready')
  await manager.receive(request('release'));assert.equal(unbinds,0);assert.equal(calls.some(a=>a[0]==='bind'),false)
})

test('Linux export retains ownership only while the bus and device identity remain unchanged',async t=>{
  const server=await host(t);let driver='usb',deviceId='1:2'
  const {manager,calls}=endpoint({port:server.address().port,linuxDevice:async()=>({id:deviceId,driver}),run:async args=>{if(args[0]==='bind')driver='usbip-host';if(args[0]==='unbind')driver='usb'}})
  await manager.receive(request('export'));deviceId='1:3';await manager.receive(request('release'))
  assert.equal(calls.some(a=>a[0]==='unbind'),false);assert.equal(driver,'usbip-host')
})

test('disconnect during an in-flight attach closes TCP and prevents late attached; mismatched ports are not detached',async t=>{
  let port,active=true
  const started=deferred(),finish=deferred()
  const {manager,sent,calls}=endpoint({isActive:()=>active,run:async args=>{
    if(args[2]==='attach'){port=Number(args[1]);started.resolve();await finish.promise}
    if(args[0]==='port')return 'Port 15: in use\n -> usbip://127.0.0.1:'+port+'/1-3\n'
  }})
  const opening=manager.receive(request('import'));await started.promise
  active=false;const release=manager.releaseAll()
  const c=connect(port,'127.0.0.1');t.after(()=>c.destroy())
  const [error]=await once(c,'error');assert.equal(error.code,'ECONNREFUSED')
  finish.resolve();await Promise.all([release,opening])
  assert.deepEqual(sent.map(x=>x.usb.op),['ready']);assert.equal(calls.some(a=>a[0]==='detach'),false)
})

test('cleanup failure is returned as a correlated release error',async t=>{
  const server=await host(t);let bound=false
  const {manager,sent}=endpoint({port:server.address().port,linuxDevice:async()=>({id:'1:2',driver:bound?'usbip-host':'usb'}),run:async args=>{
    if(args[0]==='bind')bound=true;else if(args[0]==='unbind')throw Error('permission denied')
  }})
  await manager.receive(request('export'));await manager.receive(request('release'))
  assert.deepEqual(sent.at(-1).usb,{op:'error',leaseId:id,key:'release',error:'permission denied'})
})

test('descriptor reports found components and a Windows variant placeholder',()=>{
  const windows=usbDescriptor({platform:'win32',client:'usbip.exe',server:'usbipd.exe'})
  assert.deepEqual(windows.components,{client:true,server:true});assert.equal(windows.variant,null)
  const linux=usbDescriptor({platform:'linux',client:'usbip',server:''})
  assert.deepEqual(linux.components,{client:true,server:false});assert.equal('variant' in linux,false)
  assert.equal(linux.canExport,false)
})

test('the local receive preference gates import without disabling USB export',async()=>{
  const manager=usbManager({enabled:true,receiveEnabled:false,commands:{platform:'win32',client:'usbip.exe',server:'usbipd.exe',run:async()=>({out:''})}})
  assert.equal(manager.descriptor.enabled,true)
  assert.equal(manager.descriptor.canImport,false)
  assert.equal(manager.descriptor.canExport,true)
  await manager.setReceive(true)
  assert.equal(manager.descriptor.canImport,true)
  await manager.setReceive(false)
  assert.equal(manager.descriptor.canImport,false)
})

test('Windows import probes the client once; a modern client attaches once and detaches by slot',async t=>{
  let port,client
  const {manager,sent,calls}=endpoint({platform:'win32',client:'usbip.exe',server:'usbipd.exe',run:async args=>{
    if(args[0]==='--help')return TOP_HELP+'  --once  --terse\n'
    if(args[2]==='attach'){port=Number(args[1]);client=connect(port,'127.0.0.1');await once(client,'connect');return '7\n'}
    if(args[0]==='port')return 'Port 03: in use\n -> usbip://127.0.0.1:3240/'+busid+'\nPort 07: in use\n -> usbip://127.0.0.1:'+port+'/'+busid+'\n'
  }})
  t.after(()=>{client?.destroy();return manager.releaseAll()})
  assert.equal(manager.descriptor.variant,null)
  await manager.receive(request('import'))
  assert.deepEqual(calls[0],['--help'])
  assert.deepEqual(calls[1],['--tcp-port',String(port),'attach','-r','127.0.0.1','-b',busid,'--once','--terse'])
  assert.equal(calls.length,2)
  assert.equal(manager.descriptor.variant,'modern');assert.equal(manager.descriptor.canImport,true)
  assert.deepEqual(sent.map(m=>m.usb.op),['ready','attached'])
  await manager.receive(request('release'))
  assert.deepEqual(calls.slice(2),[['port'],['detach','-p','7']])
  assert.deepEqual(sent.at(-1).usb,{op:'released',leaseId:id,key:'release'})
})

test('a client whose top-level help omits the flags is judged by attach --help',async t=>{
  let port,client
  const {manager,sent,calls}=endpoint({platform:'win32',client:'usbip.exe',server:'usbipd.exe',run:async args=>{
    if(args[0]==='--help')return TOP_HELP
    if(args[0]==='attach')return ATTACH_HELP
    if(args[2]==='attach'){port=Number(args[1]);client=connect(port,'127.0.0.1');await once(client,'connect');return '3'}
    if(args[0]==='port')return 'Port 03: in use\n -> usbip://127.0.0.1:'+port+'/'+busid+'\n'
  }})
  t.after(()=>{client?.destroy();return manager.releaseAll()})
  await manager.receive(request('import'))
  assert.deepEqual(calls.slice(0,3),[['--help'],['attach','--help'],['--tcp-port',String(port),'attach','-r','127.0.0.1','-b',busid,'--once','--terse']])
  assert.equal(manager.descriptor.variant,'modern')
  await manager.receive(request('release'))
  assert.deepEqual(calls.at(-1),['detach','-p','3'])
})

test('a legacy Windows client refuses import, keeps list and export, and stays probed once',async t=>{
  const server=await host(t)
  const {manager,sent,calls}=endpoint({platform:'win32',client:'usbip.exe',server:'usbipd.exe',port:server.address().port,run:async args=>{
    if(args[0]==='--help')return TOP_HELP
    if(args[0]==='attach')return LEGACY_ATTACH_HELP
    if(args[0]==='state')return JSON.stringify({Devices:[{BusId:busid,InstanceId:'USB device',Description:'Mock drive',PersistedGuid:null}]})
  }})
  t.after(()=>manager.releaseAll())
  assert.deepEqual(await manager.list(),[{busid,raw:'Mock drive',shared:false,attached:false}])
  await manager.receive(request('export',{bind:false}));assert.equal(sent.at(-1).usb.op,'ready')
  await manager.receive(request('release'));assert.equal(sent.at(-1).usb.op,'released')
  assert.deepEqual(calls,[['state']])
  await manager.receive(request('import'))
  assert.deepEqual(sent.at(-1).usb,{op:'error',leaseId:id,key:'import',error:unsupported})
  assert.equal(manager.descriptor.variant,'legacy');assert.equal(manager.descriptor.canImport,false)
  await manager.receive(request('import'))
  assert.deepEqual(calls,[['state'],['--help'],['attach','--help']])
})

test('a failed client help reports the error and is probed again',async t=>{
  let attempts=0
  const {manager,sent,calls}=endpoint({platform:'win32',client:'usbip.exe',server:'usbipd.exe',run:async args=>{
    if(args[0]==='--help'&&++attempts===1)throw Error('拒绝访问')
    if(args[0]==='--help')return TOP_HELP
    if(args[0]==='attach')return LEGACY_ATTACH_HELP
  }})
  await manager.receive(request('import'))
  assert.deepEqual(sent.at(-1).usb,{op:'error',leaseId:id,key:'import',error:'拒绝访问'})
  assert.equal(manager.descriptor.variant,null);assert.equal(manager.descriptor.canImport,true)
  await manager.receive(request('import'))
  assert.deepEqual(sent.at(-1).usb,{op:'error',leaseId:id,key:'import',error:unsupported})
  assert.equal(manager.descriptor.variant,'legacy')
  assert.deepEqual(calls,[['--help'],['--help'],['attach','--help']])
})

test('usbipd-win without state falls back to its list table and unbinds by bus id',async t=>{
  const server=await host(t),guid='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const state={'1-2':'Not shared','1-3':'Shared','1-4':'Attached'}
  const table=()=>'Connected:\nBUSID  VID:PID    DEVICE                                                        STATE\n'+
    '1-2    1234:5678  Mock drive                                                    '+state['1-2']+'\n'+
    '1-3    1234:5679  Mock keyboard                                                 '+state['1-3']+'\n'+
    '1-4    1234:567a  Mock hub with a long name                                     '+state['1-4']+'\n'+
    '\nPersisted:\nGUID                                  DEVICE\n'+guid+'  Mock hub with a long name\n'
  const {manager,sent,calls}=endpoint({platform:'win32',client:'',port:server.address().port,run:async args=>{
    if(args[0]==='state')throw Error("Unrecognized command or argument 'state'.")
    if(args[0]==='list')return table()
    if(args[0]==='bind')state[args[2]]='Shared'
    if(args[0]==='unbind'&&args[1]==='--help')return UNBIND_HELP
    if(args[0]==='unbind')state[args[2]]='Not shared'
  }})
  t.after(()=>manager.releaseAll())
  assert.deepEqual(await manager.list(),[
    {busid:'1-2',raw:'Mock drive',shared:false,attached:false},
    {busid:'1-3',raw:'Mock keyboard',shared:true,attached:false},
    {busid:'1-4',raw:'Mock hub with a long name',shared:true,attached:true}])
  await manager.receive(request('export'));assert.equal(sent.at(-1).usb.op,'ready')
  assert.deepEqual(calls.filter(a=>a[0]==='bind'),[['bind','--busid','1-2']])
  await manager.receive(request('release'));assert.equal(sent.at(-1).usb.op,'released')
  assert.deepEqual(calls.slice(-2),[['unbind','--help'],['unbind','--busid','1-2']])
  const count=calls.length
  await manager.receive(request('export',{busid:'1-3',leaseId:other,key:'export2'}));assert.equal(sent.at(-1).usb.op,'ready')
  await manager.receive({op:'release',leaseId:other,busid:'1-3',key:'release2'});assert.equal(sent.at(-1).usb.op,'released')
  assert.deepEqual(calls.slice(count),[['state'],['list']])
})

test('unbind falls back to --busid when usbipd help has no --guid',async t=>{
  const server=await host(t),guid='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  let shared=false,connected=true
  const {manager,sent,calls}=endpoint({platform:'win32',client:'',port:server.address().port,run:async args=>{
    if(args[0]==='state')return JSON.stringify({Devices:[{BusId:connected?busid:null,InstanceId:'USB device',Description:'Mock drive',PersistedGuid:shared?guid:null}]})
    if(args[0]==='bind')shared=true
    if(args[0]==='unbind'&&args[1]==='--help')return LEGACY_UNBIND_HELP
    if(args[0]==='unbind')shared=false
  }})
  t.after(()=>manager.releaseAll())
  await manager.receive(request('export'));assert.equal(sent.at(-1).usb.op,'ready')
  await manager.receive(request('release'));assert.equal(sent.at(-1).usb.op,'released')
  assert.deepEqual(calls.slice(-2),[['unbind','--help'],['unbind','--busid',busid]])
  // A disconnected device has no bus id; the leftover binding is reported, never guessed.
  await manager.receive(request('export',{leaseId:other,key:'export2'}));assert.equal(sent.at(-1).usb.op,'ready')
  connected=false
  await manager.receive({op:'release',leaseId:other,key:'release2'})
  assert.deepEqual(sent.at(-1).usb,{op:'error',leaseId:other,key:'release2',error:'无法定位本租约创建的 USB/IP 绑定，未执行 unbind'})
  assert.equal(calls.filter(a=>a[0]==='unbind'&&a[1]!=='--help').length,1)
  connected=true;await manager.receive({op:'release',leaseId:other,key:'retry'})
  assert.equal(sent.at(-1).usb.op,'released');assert.equal(shared,false)
})

test('rescan recomputes the descriptor in place, clears probes and leaves leases alone',async t=>{
  const server=await host(t),guid='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  let shared=false
  const {manager,sent,calls}=endpoint({platform:'win32',client:'usbip.exe',server:'usbipd.exe',port:server.address().port,run:async args=>{
    if(args[0]==='--help')return TOP_HELP
    if(args[0]==='attach')return LEGACY_ATTACH_HELP
    if(args[0]==='state')return JSON.stringify({Devices:[{BusId:busid,InstanceId:'USB device',Description:'Mock drive',PersistedGuid:shared?guid:null}]})
    if(args[0]==='bind')shared=true
    if(args[0]==='unbind'&&args[1]==='--help')return UNBIND_HELP
    if(args[0]==='unbind')shared=false
  }})
  t.after(()=>manager.releaseAll())
  await manager.receive(request('import'))
  assert.equal(manager.descriptor.variant,'legacy');assert.equal(manager.descriptor.canImport,false)
  await manager.receive(request('export'));assert.equal(sent.at(-1).usb.op,'ready')
  const count=calls.length,messages=sent.length,descriptor=manager.descriptor
  assert.equal(manager.rescan(),descriptor)
  assert.deepEqual(descriptor,{platform:'win32',client:'usbip.exe',server:'usbipd.exe',components:{client:true,server:true},protocol:'usbip-1.1.1',enabled:true,canImport:true,canExport:true,port:server.address().port,lifecycle:1,variant:null})
  assert.equal(calls.length,count);assert.equal(sent.length,messages)
  await manager.receive(request('import'))
  await manager.receive(request('release'))
  assert.deepEqual(calls.slice(count),[['--help'],['attach','--help'],['state'],['unbind','--help'],['unbind','--guid',guid]])
  assert.equal(descriptor.variant,'legacy');assert.equal(descriptor.canImport,false)
})

test('Windows production endpoints use only the app pipe, never installed or bundled tools',{skip:process.platform!=='linux'},async t=>{
  const root=mkdtempSync(join(tmpdir(),'cw-usb-app-')),bin=join(root,'bin'),app=join(root,'app'),path=process.env.PATH
  t.after(()=>{process.env.PATH=path;rmSync(root,{recursive:true,force:true})})
  mkdirSync(join(app,'packages/protocol'),{recursive:true});mkdirSync(bin)
  for(const name of ['usb-endpoint.mjs','usb.mjs'])copyFileSync(join(import.meta.dirname,'../../packages/protocol',name),join(app,'packages/protocol',name))
  writeFileSync(join(bin,'where.exe'),['#!/bin/sh','echo "C:\\\\Program Files\\\\$1"','echo "C:\\\\Windows\\\\System32\\\\$1"',''].join('\n'),{mode:0o755})
  process.env.PATH=bin+delimiter+path
  const {usbDescriptor:describe}=await import(pathToFileURL(join(app,'packages/protocol/usb-endpoint.mjs')).href)
  const installed=describe({platform:'win32'})
  assert.equal(installed.client,undefined);assert.equal(installed.server,undefined)
  assert.deepEqual(installed.components,{client:false,server:false});assert.equal(installed.variant,null)
  mkdirSync(join(app,'usbip'));writeFileSync(join(app,'usbip','usbip.exe'),'')
  const half=describe({platform:'win32'})
  assert.equal(half.client,undefined);assert.equal(half.server,undefined)
  writeFileSync(join(app,'usbip','usbipd.exe'),'')
  assert.equal(describe({platform:'win32',helper:''}).canExport,false)
  const builtin=describe({platform:'win32',helper:'test-pipe',canImport:false})
  assert.equal(builtin.server,'builtin');assert.equal(builtin.canExport,true);assert.equal(builtin.canImport,false)
  process.env.PATH=path;rmSync(join(app,'usbip'),{recursive:true,force:true})
  const none=describe({platform:'win32'})
  assert.equal(none.client,undefined);assert.equal(none.server,undefined)
  assert.deepEqual(none.components,{client:false,server:false});assert.equal(none.canImport,false);assert.equal(none.canExport,false)
})

test('status uses the integrated helper and setup is no longer an installation API',async t=>{
  const status={helper:true,builtin:true,modules:{vhci:true,usbipHost:false}}
  const {path,seen}=await helper(t,argv=>argv[0]==='cloudwork-status'?{code:0,out:JSON.stringify(status),err:''}:{code:64,out:'',err:'USB/IP 助手拒绝该命令'})
  const {manager,sent,calls}=endpoint({enabled:false,helper:path,run:async()=>{throw Error('不应直接执行原生命令')}})
  await manager.receive({op:'status',key:'k1'});assert.deepEqual(sent.at(-1),{usb:{op:'statusResult',key:'k1',status}})
  await manager.receive({usb:{op:'setup',key:'k2'}});assert.deepEqual(sent.at(-1),{usb:{op:'error',key:'k2',error:'不支持 USB/IP 一键准备'}})
  assert.deepEqual(seen,[['cloudwork-status']]);assert.equal(calls.length,0);assert.equal(manager.descriptor.enabled,false)
  await manager.receive(request('release'));assert.equal(sent.at(-1).usb.op,'error')
  assert.match(sent.at(-1).usb.error,/未知租约/)
})

test('status reports helper failures and no helper is usable',async t=>{
  const {path}=await helper(t,argv=>argv[0]==='cloudwork-status'?{code:1,out:'',err:'permission denied'}:{code:64,out:'',err:'USB/IP 助手拒绝该命令'})
  const {manager,sent}=endpoint({enabled:false,helper:path})
  await manager.receive({op:'status',key:'c'});assert.deepEqual(sent.at(-1),{usb:{op:'error',key:'c',error:'permission denied'}})
  const bare=endpoint({enabled:false});await bare.manager.receive({op:'status',key:'e'});assert.deepEqual(bare.sent.at(-1),{usb:{op:'error',key:'e',error:'未配置 USB/IP 助手'}})
})

test('the helper transport takes a Windows named pipe path as given',async t=>{
  const {manager,sent}=endpoint({enabled:false,helper:String.raw`\\.\pipe\CloudWorkUsbHelper`})
  await manager.receive({op:'status',key:'pipe'})
  assert.equal(sent.at(-1).usb.op,'error');assert.equal(sent.at(-1).usb.key,'pipe')
  assert.match(sent.at(-1).usb.error,/ENOENT/)
})
