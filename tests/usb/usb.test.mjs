import {credential,identity,introduce} from '../../pair-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {runInNewContext} from 'node:vm'
import {frame,unframe,validateUsb} from '../../packages/protocol/usb.mjs'
import {createUsbRouter} from '../../server/usb.mjs'
import {hub} from '../../server/hub.mjs'
import {once} from 'node:events'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import WebSocket from 'ws'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js'

test('USB/IP 帧带租约标识并保持二进制载荷',()=>{
  const id='123e4567-e89b-12d3-a456-426614174000',payload=Buffer.from([0,1,2,255]),packet=frame(id,payload),decoded=unframe(packet)
  assert.equal(decoded.leaseId,id);assert.deepEqual(decoded.payload,payload);assert.equal(unframe(Buffer.from('bad')),null)
})
function usbPanel(api){
  const html=readFileSync(new URL('../../server/usb-view.js',import.meta.url),'utf8')
  const node=(tag,cls='',text='')=>({tag,cls,text,children:[],isConnected:true,
    get firstChild(){return this.children[0]},get firstElementChild(){return this.firstChild},
    append(...items){this.children.push(...items)},add(item){this.children.push(item)},prepend(item){this.children.unshift(item)},
    replaceChildren(...items){this.children=items},after(){},setAttribute(){},classList:{toggle(){}}})
  const flatten=el=>typeof el==='string'?[{text:el}]:[el,...(el.children??[]).flatMap(flatten)]
  const words=el=>flatten(el).map(x=>x.text).join(' ')
  let queued,area,now=100000,notice
  const document={hidden:false},dialog={open:false}
  const page=runInNewContext(html+';({renderUsb,syncUsb})',{node,icon:node,Option:class {},api,
    el:s=>s.startsWith('#usb')?area:null,document,dialog,view:'devices',busy:false,saving:false,
    Date:class extends Date{static now(){return now}},queueMicrotask:fn=>{queued=fn},
    btn:(text,click)=>Object.assign(node('button','',text),{click}),
    promptFor:(_,items,action,submit)=>Object.assign(dialog,{open:true,items,action,submit:async values=>{
      try{await submit(values)}finally{dialog.open=false}
    }}),message(text){notice=text}
  })
  return {document,dialog,flatten,words,sync:page.syncUsb,age:ms=>now+=ms,notice:()=>notice,
    mount(id=null){
      if(area)area.isConnected=false
      queued=null;area=node('div');page.renderUsb(area,id)
      return {box:area,load:queued?.()}
    }}
}
test('USB 管理页按需显示真实驱动服务，临时共享须了解影响并明确勾选',async()=>{
  const device={busid:'1-2',raw:'Device',shared:false,compatibility:'unverified',
    driver:'BusSvc',functionDrivers:['NewService','NEWSERVICE','OtherService','']}
  const rows=[{id:'src',online:true,usb:{lifecycle:1,enabled:true,canExport:true,devices:[device,
    {busid:'1-3',raw:'Legacy',compatibility:'known-driver'}]}},{id:'dst',online:true,usb:{lifecycle:1,enabled:true,canImport:true}}]
  const sent=[];let lost=false
  const {mount,flatten,words,dialog,notice}=usbPanel(async(path,args)=>{
    if(path==='usb-devices')return {devices:rows}
    sent.push([path,args])
    if(lost)throw Object.assign(Error('请刷新状态后再操作。'),{unconfirmed:true})
    return {state:'attached'}
  })
  const {box,load}=mount();await load
  assert.doesNotMatch(words(box),/兼容性|已识别驱动|需绑定/);assert.match(words(box),/未共享/)
  const info=flatten(box).filter(el=>el.tag==='details');assert.equal(info.length,1)
  assert.match(words(info[0]),/设备驱动服务：BusSvc.*接口驱动服务：NewService、OtherService/)
  flatten(box).find(el=>el.text==='共享到…').click()
  assert.ok(dialog.items.flatMap(flatten).some(el=>el.type==='checkbox'&&el.required))
  assert.match(dialog.items.map(words).join(' '),/原电脑暂时无法使用/)
  await dialog.submit({target:'dst'});assert.deepEqual(sent,[])
  assert.equal(notice(),'请先确认允许临时共享此设备。')
  await box.refreshUsb();flatten(box).find(el=>el.text==='共享到…').click()
  await dialog.submit({target:'dst',bind:'on'});assert.equal(sent.length,1)
  assert.equal(sent[0][0],'usb-move');assert.equal(sent[0][1].bind,true)
  assert.equal(notice(),'接收主机已连接此设备。')
  lost=true;await box.refreshUsb();flatten(box).find(el=>el.text==='共享到…').click()
  await dialog.submit({target:'dst',bind:'on'});assert.equal(sent.length,2)
  assert.equal(notice(),'未收到操作结果，请核对两台电脑上的设备状态。')
})
test('USB 预取、总览与单机视图合并读取，前后台刷新不清空原列表',async()=>{
  let count=0,gate=Promise.withResolvers(),ports=[{busid:'1-2',raw:'鼠标',driver:'HID'}]
  const ui=usbPanel(async path=>{
    assert.equal(path,'usb-devices');count++
    await gate.promise
    return {devices:[{id:'src',online:true,health:{age:count},usb:{lifecycle:1,enabled:true,canExport:true,devices:ports}}]}
  })
  const warm=ui.sync();ui.sync();assert.equal(count,1)
  const old=ui.mount(),host=ui.mount('src');assert.equal(count,1)
  gate.resolve();await Promise.all([warm,old.load,host.load])
  assert.doesNotMatch(ui.words(old.box),/鼠标/);assert.match(ui.words(host.box),/鼠标/)
  const {box,load}=ui.mount();assert.equal(load,undefined);assert.match(ui.words(box),/鼠标/)
  const details=()=>ui.flatten(box).find(el=>el.tag==='details')
  const first=details();first.open=true
  await ui.sync();assert.equal(count,1)
  ui.age(5000);ui.document.hidden=true;await ui.sync();ui.document.hidden=false
  ui.dialog.open=true;await ui.sync();ui.dialog.open=false;assert.equal(count,1)
  gate=Promise.withResolvers();const next=ui.sync();ui.sync();await box.refreshUsb()
  assert.equal(count,2);assert.equal(details(),first);assert.match(ui.words(box),/鼠标/)
  gate.resolve();await next;assert.equal(details(),first)
  ports=[...ports,{busid:'2-3',raw:'键盘'}];await box.refreshUsb()
  assert.match(ui.words(box),/键盘/);assert.ok(details().open)
  gate=Promise.withResolvers();const failed=box.refreshUsb();gate.reject(Error('读取失败'));await failed
  assert.match(ui.words(box),/键盘/);assert.ok(details().open)
  gate=Promise.withResolvers();gate.resolve();ports=[];await box.refreshUsb()
  assert.doesNotMatch(ui.words(box),/键盘|鼠标/);assert.match(ui.words(box),/未发现可共享/)
})
test('USB 共享提交必须重新读端口，确认前发起的迟到刷新不能覆盖结果',async()=>{
  const delay=Promise.withResolvers(),writes=[];let reads=0
  const ui=usbPanel(async (path,args)=>{
    if(path!=='usb-devices'){writes.push([path,args]);return {state:'attached'}}
    const n=++reads
    if(n===2)await delay.promise
    const raw=n===1?'原设备':n===2?'过期结果':'替换后的设备'
    return {devices:[{id:'src',online:true,usb:{enabled:true,canExport:true,lifecycle:1,devices:[{busid:'1-1',raw,shared:false}]}},
      {id:'dst',online:true,usb:{enabled:true,canImport:true,lifecycle:1}}]}
  })
  const {box,load}=ui.mount();await load
  ui.age(5000);const slow=ui.sync()
  ui.flatten(box).find(el=>el.text==='共享到…').click()
  await ui.dialog.submit({target:'dst',bind:'on'});await new Promise(setImmediate)
  assert.deepEqual(writes,[]);assert.match(ui.notice(),/状态发生变化/);assert.equal(reads,4)
  delay.resolve();await slow;assert.match(ui.words(box),/替换后的设备/)
  assert.match(ui.words(ui.mount('src').box),/替换后的设备/)
})
test('USB/IP 未验证驱动直接流转，接管失败返回源端原因，确认清理后仍可尝试',async()=>{
  const requests=[],usb={canExport:true,canImport:true,lifecycle:1},args={source:'a',target:'b',busid:'3-8'}
  let reject=true
  const a={usbEnabled:true,usb,async usbCall(m){
    requests.push(m)
    if(m.op==='list')return {devices:[{busid:'3-8',driver:'unknown',compatibility:'unverified'}]}
    if(m.op==='release')return {confirmed:true,...(reject?{exportError:'VBoxUSB capture timed out'}:{})}
  }}
  const b={usbEnabled:true,usb,async usbCall(m){if(m.op==='import'&&reject)throw Error('attach failed')}}
  const live=new Map([['a',a],['b',b]])
  const router=createUsbRouter({live,list:()=>[{id:'a'},{id:'b'}]})
  assert.equal((await router.inventory())[1].usb.devices[0].compatibility,'unverified')
  await assert.rejects(router.move(args),/attach failed.*VBoxUSB capture timed out/)
  assert.equal(router.leases.size,0);assert.equal(requests[1].bind,true)
  reject=false
  const result=await router.move(args);assert.equal(result.state,'attached');await router.release(result.leaseId)
  assert.deepEqual(requests.map(r=>r.op),['list','export','release','export','release'])
})
test('USB/IP 设备互斥、同目标多设备、双向中继与回收',async()=>{
  const sent=[], releases=[]
  const make=id=>({usbEnabled:true,usb:{lifecycle:1,canExport:true,canImport:true},socket:{readyState:1,send:data=>sent.push([id,data])},
    usbCall:async(m,expect)=>{if(m.op==='release')releases.push([id,m.leaseId]);return {op:expect}}})
  const source=make('source'),target=make('target'),other=make('other')
  const live=new Map(Object.entries({source,target,other}))
  const router=createUsbRouter({live,list:()=>[]})
  const args={source:'source',target:'target',busid:'2-5'}
  const a=await router.move(args),b=await router.move({...args,busid:'2-6'})
  assert.equal(a.state,'attached');assert.equal(b.state,'attached')
  assert.equal(validateUsb('usb_move',{...args,bind:'false'}),false)
  await assert.rejects(router.move(args),/租约/)
  const packet=frame(a.leaseId,Buffer.from('urb'))
  assert.equal(router.relay(other,packet),false);router.closed(other,a.leaseId)
  assert.equal(router.relay(source,packet),true);assert.equal(router.relay(target,packet),true)
  assert.deepEqual(sent.map(([id,data])=>[id,unframe(data).payload.toString()]),[['target','urb'],['source','urb']])
  assert.deepEqual(await router.release(a.leaseId),{leaseId:a.leaseId,released:true})
  assert.equal(router.relay(source,packet),true);assert.equal(sent.length,2)
  assert.equal(releases.filter(([,id])=>id===a.leaseId).length,2)
  target.usbPaused=true;router.disconnected(target)
  await router.release(b.leaseId);assert.equal(router.leases.size,0)
  await assert.rejects(router.move(args),/暂停/)
})
test('USB/IP 导出未完成时撤销，不发送导入请求',async()=>{
  const gate=Promise.withResolvers(),calls=[]
  const usb={lifecycle:1,canExport:true,canImport:true}
  const source={usbEnabled:true,usb,usbCall:m=>{calls.push(m.op);return m.op==='export'?gate.promise:Promise.resolve()}},target={...source}
  const router=createUsbRouter({live:new Map([['source',source],['target',target]]),list:()=>[]})
  const moving=router.move({source:'source',target:'target',busid:'2-5'})
  const rejected=assert.rejects(moving,/取消/)
  router.disconnected(source);const leaseId=[...router.leases.keys()][0]
  await router.release(leaseId);gate.resolve();await rejected
  assert.deepEqual(calls,['export','release'])
})
test('USB/IP 接收撤权只清理流入本端的租约',async()=>{
  const releases=[]
  const make=id=>({usbEnabled:true,usb:{lifecycle:1,canExport:true,canImport:true},socket:{readyState:1,send(){}},usbCall:async m=>{if(m.op==='release')releases.push([id,m.leaseId]);return {}}})
  const live=new Map([['a',make('a')],['b',make('b')],['c',make('c')]])
  const router=createUsbRouter({live,list:()=>[]})
  const incoming=await router.move({source:'a',target:'b',busid:'2-5'})
  const outgoing=await router.move({source:'b',target:'c',busid:'2-6'})
  router.disconnected(live.get('b'),'receive')
  await new Promise(resolve=>setTimeout(resolve,0))
  assert.equal(router.leases.has(incoming.leaseId),false)
  assert.equal(router.leases.has(outgoing.leaseId),true)
  assert.ok(releases.some(([,id])=>id===incoming.leaseId));assert.ok(!releases.some(([,id])=>id===outgoing.leaseId))
  await router.release(outgoing.leaseId)
})
test('自动关闭上报的原生错误不能被普通 released 回包覆盖',async()=>{
  const calls=[]
  const peer=id=>({id,usbEnabled:true,usb:{canImport:true,canExport:true,lifecycle:1},usbCall:async m=>{
    if(m.op==='release')calls.push(id)
    return {op:'released'}
  }})
  const a=peer('a'),b=peer('b'),r=createUsbRouter({live:new Map([['a',a],['b',b]]),list:()=>[]})
  const {leaseId}=await r.move({source:'a',target:'b',busid:'2-5'})
  r.closed(a,leaseId,'native timeout');await assert.rejects(r.release(leaseId),/native timeout/)
  assert.deepEqual(calls,['b']);await assert.rejects(r.release(leaseId),/恢复凭据/)
  assert.equal(r.leases.get(leaseId).state,'cleanup_failed')
})
test('USB/IP 清理失败保留恢复记录，显式重试成功后才允许重用',async()=>{
  let failing=true
  const peer=(id,source)=>({id,usbEnabled:true,usb:{enabled:true,canExport:source,canImport:!source,lifecycle:1},socket:{readyState:1},
    async usbCall(m){if(m.op==='release'&&failing)throw Error('native cleanup failed');return {confirmed:true}},cancelUsb(){}})
  const source=peer('source',true),target=peer('target',false),router=createUsbRouter({live:new Map([['source',source],['target',target]]),list:()=>[{id:'source',name:'Source',online:true},{id:'target',name:'Target',online:true}]})
  const lease=await router.move({source:'source',target:'target',busid:'2-5'})
  await assert.rejects(router.release(lease.leaseId),/native cleanup failed/)
  assert.equal(router.leases.get(lease.leaseId).state,'cleanup_failed')
  assert.match(router.leases.get(lease.leaseId).cleanupError,/已停止中继/)
  await assert.rejects(router.move({source:'source',target:'target',busid:'2-5'}),/租约/)
  const [issue]=(await router.inventory()).find(x=>x.id==='source').leases
  assert.equal(issue.state,'cleanup_failed')
  failing=false
  assert.deepEqual(await router.release(lease.leaseId),{leaseId:lease.leaseId,released:true})
  assert.equal(router.leases.size,0)
  await router.move({source:'source',target:'target',busid:'2-5'})
})
test('Windows 源端热拔：延迟复核原租约，不重放挂接或打扰已归还的接收端',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const calls=[],usb={platform:'win32',canImport:true,canExport:true,lifecycle:1}
  let returned=false,entry
  const a={id:'a',usbEnabled:true,usb,async usbCall(m){
    calls.push(['a',m])
    if(m.op!=='release')return
    if(!returned){router.note(a,[entry]);throw Error('USB native device did not return: 3-5')}
    return {confirmed:true}
  }}
  const b={id:'b',usbEnabled:true,usb,async usbCall(m){calls.push(['b',m]);return {confirmed:true}}}
  const live=new Map([['a',a],['b',b]]),router=createUsbRouter({live,list:()=>[]})
  const args={source:'a',target:'b',busid:'3-5'}
  const {leaseId}=await router.move(args)
  entry={leaseId,busid:args.busid,op:'export',nativeRecovery:true}
  const advance=async ms=>{t.mock.timers.tick(ms);await new Promise(resolve=>setImmediate(resolve))}
  router.note(a,[entry]);await advance(5000);assert.equal(calls.length,2,'从不触碰活跃租约')
  await assert.rejects(router.release(leaseId),/native device/)
  router.note(a,[entry]);router.note(a,[entry]);await advance(999);assert.equal(calls.length,4)
  await advance(1);assert.equal(calls.length,5);assert.equal(router.leases.size,1)
  assert.deepEqual(calls.at(-1),['a',{op:'release',leaseId,verify:true,retry:true}])
  returned=true;await advance(1000);assert.equal(calls.length,5,'失败后退避')
  a.usbPaused=true;await advance(60000);assert.equal(calls.length,5)
  a.usbPaused=false;router.note(b,[entry]);router.note(a,[{...entry,busid:'3-6'}]);await advance(60000)
  assert.equal(calls.length,5,'另一端或错误端口不能代为触发')
  router.note(a,[entry]);await advance(60000)
  assert.equal(router.leases.size,0);assert.equal(calls.length,6)
  assert.deepEqual(calls.map(([side,m])=>side+':'+m.op),['a:export','b:import','a:release','b:release','a:release','a:release'])
  const next=await router.move(args);await advance(60000);assert.equal(router.leases.get(next.leaseId).state,'attached')
  await router.release(next.leaseId)
})
test('USB/IP 端点离线和重连时保留异常，恢复可确认后才删除记录',async()=>{
  let fail=true
  const source={id:'source',usbEnabled:true,usb:{enabled:true,canExport:true,canImport:false,lifecycle:1},socket:{readyState:1},
    async usbCall(m){if(m.op==='release'&&fail)throw Error('native failure');return {confirmed:true}},cancelUsb(){}}
  const target={id:'target',usbEnabled:true,usb:{enabled:true,canExport:false,canImport:true,lifecycle:1},socket:{readyState:1},async usbCall(){},cancelUsb(){}}
  const live=new Map([['source',source],['target',target]]),router=createUsbRouter({live,list:()=>[]})
  const lease=await router.move({source:'source',target:'target',busid:'2-5'})
  source.usbEnabled=false
  await assert.rejects(router.release(lease.leaseId),/未确认/)
  assert.equal(router.leases.has(lease.leaseId),true)
  fail=false
  router.note(source,[{leaseId:lease.leaseId,busid:lease.busid}])
  await assert.rejects(router.release(lease.leaseId),/离线/)
  source.usbEnabled=true
  router.disconnected(source);await new Promise(resolve=>setImmediate(resolve))
  assert.equal(router.leases.has(lease.leaseId),true,'断线不是授权重试')
  await router.release(lease.leaseId)
  assert.equal(router.leases.has(lease.leaseId),false)
})
test('Windows 热拔清理回包丢失：重连后仅核对已有凭证，不凭清单消失或旧连接签收',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'cw-usb-receipt-'));t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const live=new Map(),journal=join(dir,'pending.json'),usb={platform:'win32',canExport:true,canImport:true,lifecycle:1}
  const args={source:'a',target:'b',busid:'3-5'},requests=[]
  const make=id=>({id,usbEnabled:true,usb,async usbCall(m){
    if(m.op==='release'&&id==='a')throw Error('lost ack')
    if(m.op==='receipt'){requests.push(m);return {confirmed:true}}
    return {confirmed:true}
  }})
  const a=make('a'),b=make('b');live.set('a',a);live.set('b',b)
  const open=()=>createUsbRouter({journal,live,list:()=>[]})
  const first=open(),{leaseId}=await first.move(args)
  await assert.rejects(first.release(leaseId),/lost ack/)
  const router=open(),flush=()=>new Promise(r=>setImmediate(r))
  const old=make('a'),current=make('a');live.set('a',old)
  router.note(old,[]);router.note(b,[],1);await flush();assert.equal(requests.length,0)
  old.usbPaused=true;router.note(old,[],1);await flush();assert.equal(requests.length,0)
  old.usbPaused=false;const lost=Promise.withResolvers()
  old.usbCall=m=>{requests.push(m);return lost.promise}
  router.note(old,[],1);router.note(old,[],1);await flush()
  assert.deepEqual(requests,[{op:'receipt',leaseId}])
  live.set('a',current);lost.resolve({confirmed:true});await flush();assert.equal(open().leases.size,1)
  const fake=make('a');fake.usbCall=async()=>({op:'released'});live.set('a',fake)
  router.note(fake,[],1);await flush();assert.equal(open().leases.size,1)
  live.set('a',current);router.note(current,[],1);await flush()
  assert.equal(open().leases.size,0);assert.equal(router.leases.size,0);assert.equal(requests.length,2)
  assert.equal((await router.move(args)).state,'attached')
})
test('Hub 重启后仅恢复异常记录；并发重试只请求未确认一端',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'cw-ledger-'));t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const calls=[];let broken=true
  const peer=id=>({id,usbEnabled:true,usb:{canImport:true,canExport:true,lifecycle:1},usbCall:async m=>{
    if(m.op!=='release')return
    calls.push(id);if(broken&&id==='a')throw Error('failed')
    return {confirmed:true}
  }})
  const open=()=>createUsbRouter({journal:join(dir,'recovery.json'),live:new Map([['a',peer('a')],['b',peer('b')]]),list:()=>[]})
  const r=open(),args={source:'a',target:'b',busid:'1-1'}
  const {leaseId}=await r.move(args)
  assert.equal(open().leases.get(leaseId).state,'cleanup_failed')
  await assert.rejects(r.release(leaseId),/failed/)
  const again=open();await assert.rejects(again.move(args),/租约/)
  broken=false;await Promise.all([again.release(leaseId),again.release(leaseId)])
  assert.deepEqual(calls,['a','b','a']);assert.equal(open().leases.size,0)
})
test('重连后的孤立记录可见，不能用无凭据的旧端回执消除',async()=>{
  const peer={id:'demo',usbEnabled:true,usb:{canExport:true,lifecycle:1},usbCall:async()=>({op:'released'})}
  const router=createUsbRouter({live:new Map([['demo',peer]]),list:()=>[{id:'demo'}]})
  const leaseId='123e4567-e89b-12d3-a456-426614174000'
  router.note(peer,[{leaseId,busid:'2-5',op:'export'}])
  assert.equal((await router.inventory())[1].leases[0].state,'cleanup_failed')
  await assert.rejects(router.release(leaseId),/确认/)
  assert.equal(router.leases.size,1)
})
test('临时端突然断开：不能让同名新会话代为签收；对端也必须明确确认',async()=>{
  const calls=[]
  const make=(id,temporary)=>({id,temporary,usbEnabled:true,socket:{readyState:1},
    usb:{canImport:true,canExport:true,lifecycle:1},name:'same-name',
    async usbCall(m){
      if(m.op!=='release')return
      calls.push(id)
      return {op:'released',confirmed:temporary}
    }})
  const guest=make('guest',true),owner=make('owner',false)
  const live=new Map([['guest',guest],['owner',owner]])
  const router=createUsbRouter({live,list:()=>[]})
  const {leaseId}=await router.move({source:'guest',target:'owner',busid:'2-5'})
  guest.socket.readyState=WebSocket.CLOSED
  live.delete('guest');live.set('replacement',make('replacement',true))
  await router.disconnected(guest)
  assert.deepEqual(calls,['owner'])
  const lease=router.leases.get(leaseId)
  assert.equal(lease.state,'cleanup_failed')
  assert.match(lease.cleanupError,/离线.*guest/);assert.match(lease.cleanupError,/恢复凭据.*owner/)
})
async function usbLoop(t,now){
  const dir=mkdtempSync(join(tmpdir(),'cw-usb-'))
  const pem=execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout','-','-out','-'],{encoding:'utf8',stdio:['ignore','pipe','pipe']})
  const cert=pem.slice(pem.indexOf('-----BEGIN CERTIFICATE'))
  const h=hub(dir,{key:pem,cert},now),client=new Client({name:'usb-test',version:'1'}),sockets=[]
  t.after(async()=>{for(const s of sockets)s.terminate();await client.close();h.ws.close();await Promise.all([h.web,h.edge].map(s=>new Promise(resolve=>s.close(resolve))));rmSync(dir,{recursive:true,force:true})})
  for(const s of [h.web,h.edge]){s.listen(0,'127.0.0.1');await once(s,'listening')}
  const base='http://127.0.0.1:'+h.web.address().port
  const api=async(path,obj={})=>(await fetch(base+'/'+path,{method:'POST',headers:{'x-cloudwork':h.admin},body:JSON.stringify(obj)})).json()
  async function open(){
    const s=new WebSocket('wss://127.0.0.1:'+h.edge.address().port+'/device',{ca:cert});sockets.push(s);await once(s,'open')
    return s
  }
  return {dir,api,open,client,base}
}
test('Windows 热拔后源端先报故障再断流：WSS 自动收据必须确认，随后同口可重新分享',{timeout:9000},async t=>{
  const {dir,api,open}=await usbLoop(t)
  const usb={protocol:'usbip-1.1.1',platform:'win32',enabled:true,canExport:true,canImport:true,lifecycle:1}
  const policy={master:true,ssh:true,cua:false,foreground:false,usb:true,usbReceive:true}
  const requests=[],done=Promise.withResolvers()
  async function pair(name){
    const s=await open(),send=msg=>s.send(JSON.stringify({usb:msg}))
    const {paired:id}=await introduce(s,{name,policy,policyV:2,enroll:true,password:await credential(api),tools:[],usb})
    s.on('message',raw=>{
      const m=JSON.parse(raw).usb;if(!m)return
      const {key,leaseId,op}=m;requests.push([name,op,m.retry])
      send({key,leaseId,op:({list:'listResult',export:'ready',import:'attached',release:'released'})[op],confirmed:true})
      if(m.retry)done.resolve(m)
    })
    send(usb);const pong=once(s,'pong');s.ping();await pong
    return {id,s,send}
  }
  const a=await pair('source'),b=await pair('target'),busid='3-5'
  const args={source:a.id,target:b.id,busid,bind:true}
  const {leaseId,state}=await api('usb-move',args);assert.equal(state,'attached')
  a.send({...usb,orphaned:[{leaseId,busid,op:'export',nativeRecovery:true}]})
  a.send({op:'closed',leaseId,cleanupError:'USB native device did not return: '+busid})
  const retry=await done.promise;assert.equal(retry.verify,true);assert.equal(retry.leaseId,leaseId)
  const pong=once(a.s,'pong');a.s.ping();await pong
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'usb-recovery.json'),'utf8')),[])
  assert.deepEqual(requests,[['source','export',undefined],['target','import',undefined],['target','release',false],['source','release',true]])
  const next=await api('usb-move',args);assert.equal(next.state,'attached');assert.notEqual(next.leaseId,leaseId)
  assert.equal((await api('usb-release',{leaseId:next.leaseId})).released,true)
})

test('管理员撤销永久配对也等待原连接的双端归还回执',{timeout:7000},async t=>{
  const {dir,api,open}=await usbLoop(t)
  const usb={protocol:'usbip-1.1.1',platform:'win32',enabled:true,canExport:true,canImport:true,lifecycle:1}
  const policy={master:true,ssh:true,cua:false,foreground:false,usb:true,usbReceive:true}
  const hello={name:'original',tools:[],policy,policyV:2,usb},keypair=identity()
  const enroll=async s=>introduce(s,{...hello,enroll:true,password:await credential(api)},s===sender?keypair:identity())
  const sender=await open(),receiver=await open(),source=await enroll(sender),target=await enroll(receiver)
  const receipt=Promise.withResolvers(),commands=[]
  for(const s of [sender,receiver]){
    s.on('message',raw=>{
      const m=JSON.parse(raw).usb;if(!m)return
      const {op,key,leaseId}=m
      if(op==='release'){
        commands.push(s)
        if(s===sender){receipt.resolve(m);return}
      }
      s.send(JSON.stringify({usb:{op:({export:'ready',import:'attached',release:'released'})[op],key,leaseId,confirmed:true}}))
    })
  }
  const {leaseId}=await api('usb-move',{source:source.paired,target:target.paired,busid:'1-4',bind:true})
  const closed=once(sender,'close')
  assert.equal((await api('revoke',{id:source.paired})).ok,true)
  const {key}=await receipt.promise
  sender.send(JSON.stringify({usb:{op:'released',key,leaseId,confirmed:true}}))
  await closed
  assert.equal(commands.length,2);assert.equal(new Set(commands).size,2)
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'usb-recovery.json'))),[])
})

test('原配对断线前已持久化归还：WSS 重连仅补读原租约回执',{timeout:7000},async t=>{
  const {dir,api,open}=await usbLoop(t)
  const usb={protocol:'usbip-1.1.1',platform:'win32',enabled:true,canExport:true,canImport:true,lifecycle:1}
  const policy={master:true,ssh:true,cua:false,foreground:false,usb:true,usbReceive:true}
  const hello={name:'original',tools:[],policy,policyV:2,usb},keypair=identity()
  const enroll=async s=>introduce(s,{...hello,enroll:true,password:await credential(api)},s===sender?keypair:identity())
  const sender=await open(),receiver=await open(),source=await enroll(sender),target=await enroll(receiver)
  const advertise=async(s,info)=>{const pong=once(s,'pong');s.send(JSON.stringify({usb:info}));s.ping();await pong}
  for(const s of [sender,receiver]){
    s.on('message',raw=>{
      const m=JSON.parse(raw).usb;if(!m)return
      const {op,leaseId,key}=m
      if(s===sender&&op==='release'){s.terminate();return}
      s.send(JSON.stringify({usb:{op:({export:'ready',import:'attached',release:'released'})[op],leaseId,key,confirmed:true}}))
    })
    await advertise(s,usb)
  }
  const args={source:source.paired,target:target.paired,busid:'3-5',bind:true}
  const {state,leaseId}=await api('usb-move',args);assert.equal(state,'attached')
  const failed=await api('usb-release',{leaseId});assert.match(failed.error,/未确认/)
  const pending=()=>JSON.parse(readFileSync(join(dir,'usb-recovery.json'),'utf8'))
  assert.deepEqual(pending()[0].waiting,[source.paired])
  const s=await open(),reply=await introduce(s,{...hello,token:source.issued},keypair)
  assert.equal(reply.paired,source.paired)
  const arrived=Promise.withResolvers()
  s.on('message',raw=>{const m=JSON.parse(raw).usb;if(m)arrived.resolve(m)})
  await advertise(s,{...usb,releaseProofV:1})
  const m=await arrived.promise;assert.equal(m.op,'receipt');assert.equal(m.leaseId,leaseId)
  await advertise(s,{op:'receiptResult',key:m.key,leaseId,confirmed:true})
  assert.deepEqual(pending(),[])
})

test('USB/IP 经 WSS 和 MCP 热授权、暂停、释放和隔离迟到帧',{timeout:12000},async t=>{
  const {api,open,client,base}=await usbLoop(t)
  async function peer(name,policy){
    const s=await open()
    const events=[],received=[]
    const usb={protocol:'usbip-1.1.1',enabled:false,canExport:true,canImport:true,lifecycle:1}
    const send=m=>s.send(JSON.stringify(m))
    s.on('message',(buf,binary)=>{
      if(binary){received.push(unframe(buf));return}
      const msg=JSON.parse(buf)
      if(!msg.usb)return
      const {op,key,leaseId}=msg.usb;events.push(op)
      send({usb:{key,leaseId,op:({list:'listResult',export:'ready',import:'attached',release:'released'})[op],...(op==='list'?{devices:[{busid:'2-5'}]}:{})}})
    })
    const {paired:id}=await introduce(s,{enroll:true,password:await credential(api),name,policy,policyV:policy?2:undefined,tools:[],usb})
    assert.ok(id)
    return {id,s,events,received,async update(next){Object.assign(usb,next);send({usb});const pong=once(s,'pong');s.ping();await pong}}
  }
  const source=await peer('usb-source'),target=await peer('usb-target')
  const access=(id,key,value)=>api('access',{id,key,value})
  for(const p of [source,target])await access(p.id,'usb',true)
  const {token}=await api('client')
  await client.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+token}}}))
  const call=async(name,args={})=>JSON.parse((await client.callTool({name,arguments:args})).content[0].text)
  assert.ok((await client.listTools()).tools.some(t=>t.name==='usb_move'))
  const args={source:source.id,target:target.id,busid:'2-5',bind:false}
  await assert.rejects(call('usb_move',args),/未授权/)
  for(const p of [source,target])await p.update({enabled:true})
  const rows=await call('usb_devices');assert.deepEqual(rows.find(d=>d.id===source.id).usb.devices,[{busid:'2-5'}])
  const first=await call('usb_move',args);assert.equal(first.state,'attached')
  const packet=frame(first.leaseId,Buffer.from('payload'))
  const relay=once(target.s,'message');source.s.send(packet);assert.equal(unframe((await relay)[0]).payload.toString(),'payload')
  assert.equal((await call('usb_release',{leaseId:first.leaseId})).released,true)
  source.s.send(packet);await source.update({});assert.equal(target.received.length,1)
  await call('usb_move',args)
  const release=once(source.s,'message');await target.update({paused:true});assert.equal(JSON.parse((await release)[0]).usb.op,'release')
  await assert.rejects(call('usb_move',args),/暂停/)
  await target.update({paused:false})
  await call('usb_move',args)
  const releaseImport=once(source.s,'message')
  await target.update({canImport:false})
  assert.equal(JSON.parse((await releaseImport)[0]).usb.op,'release')
  await assert.rejects(call('usb_move',args),/导入/)
  await target.update({canImport:true})
  await call('usb_move',args)
  const revoke=once(target.s,'message');await access(source.id,'master',false);assert.equal(JSON.parse((await revoke)[0]).usb.op,'release')
  assert.equal(source.s.readyState,WebSocket.OPEN);assert.equal(target.s.readyState,WebSocket.OPEN)
  assert.ok(!(await call('usb_devices')).some(d=>d.id===source.id))
  const basePolicy={master:true,ssh:true,cua:false,foreground:false,usb:false,usbReceive:false}
  const sender=await peer('send',{...basePolicy,usb:true}),receiver=await peer('receive',{...basePolicy,usbReceive:true})
  for(const p of [sender,receiver])await p.update({enabled:true})
  const inventory=await call('usb_devices')
  assert.equal(inventory.find(r=>r.id===receiver.id).usb.canExport,false)
  assert.equal(inventory.find(r=>r.id===sender.id).usb.canImport,false)
  assert.ok(!receiver.events.includes('list'))
  await assert.rejects(call('usb_move',{...args,source:receiver.id,target:sender.id}),/导入/)
  const sent=await call('usb_move',{...args,source:sender.id,target:receiver.id})
  assert.equal((await call('usb_release',{leaseId:sent.leaseId})).released,true)
})

for(const reason of ['本机结束','管理员撤销','到期','无确认','传输中断','回执超时']){
  test('临时协助 WSS 释放：'+reason,{timeout:8000},async t=>{
    const time=Date.now()
    const {api,open,dir,client,base}=await usbLoop(t,()=>time)
    if(reason==='到期'||reason==='回执超时')t.mock.timers.enable({apis:['setTimeout']})
    const policy={master:true,ssh:true,cua:true,foreground:true,usb:true,usbReceive:true}
    const usb={protocol:'usbip-1.1.1',enabled:true,canExport:true,canImport:true,lifecycle:1}
    const tools=[{name:'list_apps'},{name:'run_steps'}]
    const hello={name:'same-name',policy,policyV:2,tools,usb,assistEndV:1}
    const guest=await open(),paired=await open(),pin='539741'
    const send=(s,m)=>s.send(JSON.stringify(m))
    const owner=await introduce(paired,{...hello,enroll:true,password:await credential(api)})
    assert.equal(owner.assistEndV,undefined)
    assert.equal((await introduce(guest,{...hello,assistPin:pin})).waiting,true)
    const connected=once(guest,'message')
    const {id}=await api('assist',{pin})
    const welcome=JSON.parse((await connected)[0])
    assert.equal(welcome.paired,id);assert.equal(welcome.assistEndV,1)
    const releases=[],events=[],received=[]
    const release=Promise.withResolvers()
    for(const socket of [guest,paired])socket.on('message',(raw,binary)=>{
      if(binary){received.push(raw);return}
      const m=JSON.parse(raw)
      if(m.assistEnd)events.push('assistEnd')
      if(!m.usb)return
      const {op,leaseId,key}=m.usb
      if(op==='release'){
        releases.push(socket)
        if(socket===guest){events.push(op);release.resolve(m.usb);return}
      }
      send(socket,{usb:{key,leaseId,op:({export:'ready',import:'attached',list:'listResult',release:'released'})[op],confirmed:true}})
    })
    const args={...(reason==='管理员撤销'?{source:owner.paired,target:id}:{source:id,target:owner.paired}),busid:'2-5',bind:false}
    const {state,leaseId}=await api('usb-move',args)
    assert.equal(state,'attached')
    let pending
    const call=()=>client.callTool({name:'list_apps',arguments:{}})
    if(reason==='本机结束'){
      const {token}=await api('client')
      await client.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+token}}}))
      await client.callTool({name:'select_device',arguments:{id}})
      const dispatched=once(guest,'message')
      pending=call()
      assert.equal(JSON.parse((await dispatched)[0]).params.name,'list_apps')
    }
    const closed=once(guest,'close')
    if(reason==='管理员撤销')assert.equal((await api('revoke',{id})).ok,true)
    else if(reason==='到期')t.mock.timers.tick(3600000)
    else send(guest,{assistEnd:true})
    const command=await release.promise
    assert.deepEqual(events,['assistEnd','release'])
    if(pending){
      assert.match((await pending).content[0].text,/撤销/)
      await assert.rejects(call(),/选择在线电脑/)
    }
    assert.equal(command.leaseId,leaseId);assert.equal(command.verify,true)
    const receipt={op:'released',leaseId,key:command.key,confirmed:true}
    send(guest,{usb:{...receipt,key:'unrelated'}})
    send(guest,{policy,paused:false});send(guest,{assistEnd:true})
    for(const socket of [guest,paired]){
      socket.send(frame(leaseId,'late'))
      const pong=once(socket,'pong');socket.ping();await pong
    }
    assert.equal((await api('list')).some(row=>row.id===id),false)
    assert.match((await api('usb-move',{...args,busid:'2-6'})).error,/离线/)
    const lookup=async()=>(await api('usb-devices')).devices.flatMap(row=>row.leases).find(x=>x.leaseId===leaseId)
    assert.equal((await lookup()).state,'releasing')
    assert.deepEqual(received,[])
    assert.equal(releases.length,2)
    if(reason==='传输中断')guest.terminate()
    else if(reason==='回执超时')t.mock.timers.tick(35000)
    else send(guest,{usb:{...receipt,confirmed:reason==='无确认'?undefined:true}})
    await closed
    const result=await lookup(),journal=JSON.parse(readFileSync(join(dir,'usb-recovery.json'),'utf8'))
    if(['无确认','传输中断','回执超时'].includes(reason)){
      assert.equal(result.state,'cleanup_failed')
      assert.deepEqual(journal[0].waiting,[id])
      if(reason==='传输中断'){
        // A new guest reporting the same orphan cannot speak for the old identity.
        const next=await open(),other='653422'
        assert.equal((await introduce(next,{...hello,assistPin:other})).waiting,true)
        const ack=once(next,'message')
        assert.notEqual((await api('assist',{pin:other})).id,id)
        await ack
        send(next,{usb:{...usb,orphaned:[{leaseId,busid:args.busid,op:'export'}]}})
        const pong=once(next,'pong');next.ping();await pong
      }
      assert.match((await api('usb-release',{leaseId})).error,/未确认/)
      assert.equal(releases.length,2)
    }else{
      assert.equal(result,undefined);assert.deepEqual(journal,[])
    }
  })
}
