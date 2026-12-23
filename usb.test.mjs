import {credential,introduce} from './pair-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {frame,unframe,validateUsb} from './packages/protocol/usb.mjs'
import {createUsbRouter} from './server/usb.mjs'
import {hub} from './server/hub.mjs'
import {once} from 'node:events'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import WebSocket from 'ws'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js'

test('USB/IP 帧带租约标识并保持二进制载荷',()=>{
  const id='123e4567-e89b-12d3-a456-426614174000',payload=Buffer.from([0,1,2,255]),packet=frame(id,payload),decoded=unframe(packet)
  assert.equal(decoded.leaseId,id);assert.deepEqual(decoded.payload,payload);assert.equal(unframe(Buffer.from('bad')),null)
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
test('USB/IP 经 WSS 和 MCP 热授权、暂停、释放和隔离迟到帧',{timeout:12000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'cw-usb-'))
  const pem=execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout','-','-out','-'],{encoding:'utf8',stdio:['ignore','pipe','pipe']})
  const cert=pem.slice(pem.indexOf('-----BEGIN CERTIFICATE'))
  const h=hub(dir,{key:pem,cert}),client=new Client({name:'usb-test',version:'1'}),sockets=[]
  t.after(async()=>{for(const s of sockets)s.terminate();await client.close();h.ws.close();await Promise.all([h.web,h.edge].map(s=>new Promise(resolve=>s.close(resolve))));rmSync(dir,{recursive:true,force:true})})
  for(const s of [h.web,h.edge]){s.listen(0,'127.0.0.1');await once(s,'listening')}
  const base='http://127.0.0.1:'+h.web.address().port
  const api=async(path,obj={})=>(await fetch(base+'/'+path,{method:'POST',headers:{'x-cloudwork':h.admin},body:JSON.stringify(obj)})).json()
  async function peer(name,policy){
    const s=new WebSocket('wss://127.0.0.1:'+h.edge.address().port+'/device',{ca:cert});sockets.push(s);await once(s,'open')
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
