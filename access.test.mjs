import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {mkdtempSync,readFileSync,existsSync,rmSync} from 'node:fs'
import WebSocket from 'ws'
import {hub} from './server/hub.mjs'
import {introduce,identity,credential} from './pair-fixture.mjs'
import {controller} from './clients/windows/tray.mjs'

const policy={master:true,ssh:true,cua:true,foreground:false,usb:false,usbReceive:false}
const tools=[{name:'run_steps'},{name:'project_task'}]
const message=s=>once(s,'message',{signal:AbortSignal.timeout(3000)}).then(([raw])=>JSON.parse(raw))
async function flush(s){const received=once(s,'pong');s.ping();await received}
async function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'cw-bind-')),h=hub(dir)
  t.after(async()=>{
    for(const s of h.ws.clients)s.terminate()
    await Promise.all([h.edge,h.web,h.ws].map(s=>new Promise(resolve=>s.close(resolve))))
    rmSync(dir,{recursive:true})
  })
  for(const srv of [h.edge,h.web]){srv.listen(0,'127.0.0.1');await once(srv,'listening')}
  const url='ws://127.0.0.1:'+h.edge.address().port+'/device'
  async function open(){const s=new WebSocket(url);await once(s,'open');return s}
  const post=(path,body={},admin=h.admin)=>fetch('http://127.0.0.1:'+h.web.address().port+'/'+path,{method:'POST',headers:{'x-cloudwork':admin},body:JSON.stringify(body)})
  async function api(path,body){const res=await post(path,body);assert.equal(res.status,200);return res.json()}
  return {dir,url,open,post,api,record:()=>JSON.parse(readFileSync(join(dir,'devices.json')))}
}
test('新绑定须证明设备身份并使用有效接入密码，撤销接入密码不影响既有身份',async t=>{
  const {dir,open,post,api,record}=await setup(t)
  const {key,password}=await api('keys',{action:'create',name:'实验室',maxUses:1})
  assert.equal((await post('keys',{},'unauthorized')).status,403)
  const direct=await open();direct.send(JSON.stringify({enroll:true,password,tools}))
  assert.ok((await message(direct)).pairError)
  assert.ok((await introduce(await open(),{enroll:true,tools})).pairError)
  const pair=identity(),s=await open()
  const {paired:id,issued:token}=await introduce(s,{enroll:true,password,policy,tools},pair)
  assert.ok(id&&token)
  assert.ok((await introduce(await open(),{enroll:true,password,tools})).pairError)
  assert.equal(record().length,1);assert.equal(record()[0].enrollmentId,key.id)
  assert.equal((await api('keys'))[0].devices,1)
  assert.equal(readFileSync(join(dir,'devices.json'),'utf8').includes(password),false)
  await api('keys',{action:'rename',id:key.id,name:'组二'})
  assert.equal((await api('list'))[0].enrollmentName,'组二')
  await api('keys',{action:'revoke',id:key.id})
  s.close();await once(s,'close')
  assert.equal((await post('access',{id,key:'ssh',value:false})).status,409)
  assert.equal((await introduce(await open(),{token,tools,policy},pair)).paired,id)
})
test('协助 PIN 在批准前不暴露设备；批准一次，仅桌面，不落盘，结束即清除',async t=>{
  const {dir,open,post,api}=await setup(t),s=await open(),pin='012345'
  const pending=await introduce(s,{assistPin:pin,sshExec:true,tools,policy:{...policy,usb:true}})
  assert.ok(pending.waiting);assert.deepEqual(await api('list'),[])
  assert.equal((await post('assist',{pin},'bad')).status,403)
  const response=message(s),{id}=await api('assist',{pin}),paired=await response
  assert.equal(paired.paired,id);assert.ok(paired.temporary);assert.equal(paired.issued,undefined)
  assert.equal((await post('assist',{pin})).status,400)
  const [guest]=await api('list');assert.deepEqual(guest.capabilities,['cua'])
  assert.equal(guest.access.ssh,false);assert.equal(guest.access.usb,false)
  assert.equal((await post('access',{id,key:'ssh',value:true})).status,403)
  assert.equal((await post('grant',{id})).status,403)
  const end=once(s,'close');await api('revoke',{id});await end
  assert.deepEqual(await api('list'),[]);assert.equal(existsSync(join(dir,'devices.json')),false)
  const other=await open();await introduce(other,{assistPin:'012346',tools,policy})
  other.close();await once(other,'close')
  assert.equal((await post('assist',{pin:'012346'})).status,400)
})
test('权限迁移以旧拒绝为上限，设备确认后解除旧副本；无回执不乐观授权',async t=>{
  const {open,api,post,record}=await setup(t),pair=identity(),s=await open()
  const {issued:token,paired:id}=await introduce(s,{enroll:true,tools,password:await credential(api)},pair)
  await api('access',{id,key:'cua',value:false});s.close();await once(s,'close')
  const host=await open(),hello=await introduce(host,{token,tools,policy},pair)
  assert.deepEqual(hello.restrict,{cua:false,usb:false})
  assert.deepEqual((await api('list'))[0].capabilities,[])
  const report=async(state,ack,paused=false)=>{host.send(JSON.stringify({policy:state,ack,paused}));await flush(host)}
  await report({...policy,cua:false});assert.equal(record()[0].access,undefined)
  const next=message(host),change=api('access',{id,key:'cua',value:true})
  const {setPermission}=await next;assert.equal(setPermission.key,'cua')
  assert.equal((await api('list'))[0].access.cua,false)
  await report(policy,setPermission.id);assert.equal((await change).access.cua,true)
  await report(policy,undefined,true);assert.deepEqual((await api('list'))[0].capabilities,[])
  const pending=message(host),lost=post('access',{id,key:'cua',value:false})
  await pending;host.close();assert.equal((await lost).status,409)
})
test('三段控制只接受对应状态的回执；旧限制不可被远程开启',async t=>{
  const {api,post,open}=await setup(t),s=await open()
  const {paired:id}=await introduce(s,{tools,policy,policyV:2,enroll:true,password:await credential(api)})
  for(const [value,cua,foreground] of [['terminal',false,false],['background',true,false],['full',true,true],['terminal',true,false]]){
    const frame=message(s),response=post('access',{id,key:'mode',value})
    const {setPermission}=await frame;assert.equal(setPermission.value,value)
    s.send(JSON.stringify({ack:setPermission.id,paused:false,policy:{...policy,cua,foreground}}))
    assert.equal((await response).status,value==='terminal'&&cua?409:200)
  }
  s.send(JSON.stringify({policy:{...policy,ssh:false},paused:false}));await flush(s)
  assert.equal((await post('access',{id,key:'mode',value:'full'})).status,409)
})
test('真实托盘与 Hub 双向编辑，独立接收不启用共享，暂停不被远程解除',{timeout:10000},async t=>{
  const {dir,url,api,post}=await setup(t),root=join(dir,'client')
  const online=Promise.withResolvers()
  const ctl=controller(root,m=>{if(m.type==='status'&&m.state==='online')online.resolve()})
  try{
  await ctl.command({action:'permissions',key:'mode',value:'terminal'})
  await ctl.command({action:'connect',url,password:await credential(api)})
  await online.promise
  const [{id,managed}]=await api('list');assert.ok(managed)
  const edit=(key,value)=>api('access',{id,key,value})
  assert.equal((await post('access',{id,key:'ssh',value:false})).status,400)
  const receive=await edit('usbReceive',true)
  assert.equal(receive.policyV,2);assert.equal(receive.access.usb,false);assert.equal(receive.access.usbReceive,true)
  assert.equal(JSON.parse(readFileSync(join(root,'permissions.json'))).usbReceive,true)
  await ctl.command({action:'permissions',key:'usbReceive',value:false})
  await ctl.command({action:'pause'})
  const result=await edit('usb',true)
  assert.equal(result.access.usb,true);assert.equal(result.access.usbReceive,false);assert.equal(result.paused,true)
  }finally{await ctl.command({action:'quit'})}
})
