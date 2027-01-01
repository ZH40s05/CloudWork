import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {request} from 'node:https'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import WebSocket from 'ws'
import {hub} from '../../server/hub.mjs'
import {credential,identity,introduce} from '../../pair-fixture.mjs'
import {makeFrame} from '../../packages/protocol/preview.mjs'
test('多观看者按最大长边编码，离开后回落，非法尺寸不能传入源',{timeout:8000},async t=>{
  const {api,device,open,watch,source,attach}=await setup(t),{id,s}=await device()
  await push(s,{previewAllowed:true});await api(tickets,{id,edge:2000},400)
  const auth={authorization:'Bearer '+(await api(grant,{id})).token}
  await api(tickets,{id,edge:1920},400,auth)
  const started=next(s),v=await attach(watch,(await api(tickets,{id,edge:640})).ticket)
  const up=await open(source),ready=next(up);up.send(JSON.stringify({ticket:(await started).preview.ticket}))
  assert.deepEqual(await ready,{ready:true,edge:640})
  const high=next(up),large=await attach(watch,(await api(tickets,{id,edge:1920})).ticket)
  assert.deepEqual(await high,{op:'size',edge:1920})
  const resized=next(up);large.send(JSON.stringify({op:'size',edge:1600}))
  assert.deepEqual(await resized,{op:'size',edge:1600})
  const small=next(up);large.close();assert.deepEqual(await small,{op:'size',edge:640})
  const closed=once(v,'close');v.send(JSON.stringify({op:'size',edge:1}));await closed
})
test('截图只收一帧，实时订阅在截图期间加入和退出时人数准确',{timeout:9000},async t=>{
  const {api,device,open,watch,source,attach}=await setup(t),{s,id}=await device({previewSnapshotV:1})
  await push(s,{previewAllowed:true})
  const cover=async()=>attach(watch,(await api(tickets,{id,cover:'refresh',edge:640})).ticket)
  const started=next(s),still=await cover(),{preview}=await started
  assert.equal(preview.snapshot,true);assert.equal(preview.viewers,0)
  const up=await open(source),ready=next(up);up.send(JSON.stringify({ticket:preview.ticket}));await ready
  assert.equal((await api('list'))[0].preview.viewers,0)
  const joined=next(s),watcher=await attach(watch,(await api(tickets,{id,edge:640})).ticket)
  assert.deepEqual((await joined).preview,{op:'viewers',viewers:1})
  assert.equal((await api('list'))[0].preview.viewers,1)
  const seen=[];still.on('message',(_,binary)=>{if(binary)seen.push(1)})
  const got=next(still),motion=next(watcher);up.send(frame(1,true))
  assert.deepEqual(await got,frame(1,true));await motion
  const more=next(watcher);up.send(frame(2,false));assert.deepEqual(await more,frame(2,false))
  const again=await cover()
  assert.equal((await api('list'))[0].preview.viewers,1)
  const events=[];s.on('message',raw=>events.push(JSON.parse(raw).preview))
  const changed=once(s,'message');watcher.close();await changed
  assert.deepEqual(events.at(-1),{op:'viewers',viewers:0,snapshot:true})
  const done=next(again),stopped=next(s);up.send(frame(3,true))
  assert.deepEqual(await done,frame(3,true));assert.equal((await stopped).preview.op,'stop')
  assert.deepEqual(seen,[1]);assert.equal((await api('list'))[0].preview.viewers,0)
  still.close();again.close()
})

test('管理员封面复用一小时，手动刷新绕过，撤权清空且不向插件或实时流重放',{timeout:8000},async t=>{
  const {api,device,open,watch,source,attach,advance}=await setup(t),{s,id}=await device()
  await push(s,{previewAllowed:true})
  const request={id,cover:'auto',edge:640}
  await api(tickets,request,400,{authorization:'Bearer '+(await api(grant,{id})).token})
  async function capture(){
    const started=next(s),viewer=await attach(watch,(await api(tickets,request)).ticket)
    const up=await open(source),ready=next(up);up.send(JSON.stringify({ticket:(await started).preview.ticket}))
    assert.equal((await ready).edge,640)
    const got=next(viewer),stopped=next(s);up.send(frame(1,true));assert.deepEqual(await got,frame(1,true))
    assert.equal((await stopped).preview.op,'stop');viewer.close()
  }
  await capture();advance(12345)
  assert.equal((await api('list'))[0].preview.cover,undefined)
  assert.deepEqual((await api('list',{covers:true}))[0].preview.cover,{age:12345,data:frame(1,true).toString('base64')})
  const cached=await api(tickets,request);assert.equal(cached.age,12345)
  const replay=await open(watch),frames=[]
  replay.on('message',(b,binary)=>{if(binary){frames.push(b);replay.close()}})
  const closed=once(replay,'close');replay.send(JSON.stringify({ticket:cached.ticket}));await closed
  assert.deepEqual(frames,[frame(1,true)]);assert.equal((await api('list'))[0].preview.viewers,0)
  assert.equal((await api(tickets,{id})).age,undefined)
  assert.equal((await api(tickets,{...request,cover:'refresh'})).age,undefined)
  advance(3600000);assert.equal((await api(tickets,request)).age,undefined)
  await capture();await push(s,{previewAllowed:false});await push(s,{previewAllowed:true})
  assert.equal((await api(tickets,request)).age,undefined)
})



const pem=execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1',
  '-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout','-','-out','-'],{stdio:['ignore','pipe','pipe']})
const policy={master:true,ssh:true,cua:false,foreground:false,usb:false,usbReceive:false}
const tickets='api/v1/preview/tickets'
const grant='api/v1/preview/grant'
const frame=(seq,key)=>Buffer.from(makeFrame({seq,key,width:720,height:404,timestamp:seq*5,
  data:key?Uint8Array.of(0,0,1,103,66,0,31,0,0,1,104,206,0,0,1,101,136):Uint8Array.of(0,0,1,65,1)}))
const next=async s=>{const [bytes,binary]=await once(s,'message',{signal:AbortSignal.timeout(2500)});return binary?bytes:JSON.parse(bytes)}
async function push(s,msg){const synced=once(s,'pong');s.send(JSON.stringify(msg));s.ping();await synced}
async function setup(t,tls=true,management=null){
  let clock=1000000
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'cw-screen-')),sockets=new Set()
  const h=hub(dir,tls?{cert:pem,key:pem}:null,()=>clock,management)
  const servers=[h.edge,h.web,h.remote].filter(Boolean)
  t.after(async()=>{
    for(const s of sockets)s.terminate()
    for(const s of h.ws.clients)s.terminate()
    await Promise.all([...servers,h.ws].map(s=>new Promise(resolve=>s.close(resolve))))
    assert.equal(realpathSync(dir),dir);rmSync(dir,{recursive:true})
  })
  for(const s of servers){s.listen(0,'127.0.0.1');await once(s,'listening')}
  const base='http://127.0.0.1:'+h.web.address().port,watch=base.replace('http','ws')+'/api/v1/preview'
  const edge=(tls?'wss':'ws')+'://127.0.0.1:'+h.edge.address().port,source=edge+'/preview-source'
  async function api(path,args={},status=200,headers={'x-cloudwork':h.admin}){
    const res=await fetch(base+'/'+path,{method:'POST',headers,body:JSON.stringify(args)})
    assert.equal(res.status,status,path);return res.json()
  }
  async function open(url,opts={}){
    const s=new WebSocket(url,{ca:pem,...opts});sockets.add(s)
    s.on('error',()=>{});await once(s,'open');return s
  }
  const password=await credential(api)
  async function device(options={},pair=identity()) {
    const s=await open(edge+'/device')
    const msg=await introduce(s,{tools:[],policy,policyV:2,previewV:1,enroll:true,password,...options},pair)
    return {s,id:msg.paired,msg,pair}
  }
  async function attach(url,ticket,reject=false,opts={}){
    const s=await open(url,opts)
    if(reject){const closed=once(s,'close');s.send(JSON.stringify({ticket}));await closed;return}
    const ready=next(s);s.send(JSON.stringify({ticket}));assert.deepEqual(await ready,{ready:true});return s
  }
  async function start({s,id},auth,control=false){
    const {ticket,expiresAt}=await api(tickets,control?{id,control}:{id},200,auth);assert.equal(expiresAt,clock+15000)
    const started=next(s),v=await attach(watch,ticket,false,{origin:base})
    const {preview}=await started;assert.equal(preview.op,'start');assert.equal(preview.viewers,1)
    const upstream=await attach(source,preview.ticket)
    return {v,upstream,ticket,sourceTicket:preview.ticket}
  }
  return {h,api,open,device,base,watch,source,attach,start,dir,advance:n=>{clock+=n}}
}

test('仅签名 WSS 协商；预览专用令牌与 MCP 隔离；过期、跨通道、重放均拒绝',{timeout:8000},async t=>{
  const {api,device,open,base,watch,source,attach,start,advance,dir}=await setup(t)
  const d=await device(),{id,s}=d,legacy=await device({policyV:1}),old=await device({previewV:undefined})
  assert.equal(d.msg.previewV,1);assert.equal(legacy.msg.previewV,undefined);assert.equal(old.msg.previewV,undefined)
  assert.deepEqual((await api('list'))[0].preview,{supported:true,allowed:false,viewers:0})
  await api(tickets,{id},409);await api(tickets,{id,token:'no'},400)
  await push(s,{previewAllowed:true});await push(legacy.s,{previewAllowed:true});await api(tickets,{id:legacy.id},409)
  const auth={authorization:'Bearer '+(await api(grant,{id})).token}
  assert.match(auth.authorization,/^Bearer cw_preview_[A-Za-z0-9_-]{43}$/)
  await api('mcp',{},401,auth);await api(grant,{id},403,auth)
  await api(grant,{id,revoke:false},400);await api(grant,{id,extra:true},400)
  await api(tickets,{id},401,{authorization:'Bearer '+(await api('grant',{id})).token})
  await api(tickets,{id},401,{authorization:'Bearer '+(await api('client')).token})
  await api(tickets,{id:legacy.id},403,auth);await api(tickets,{id},403,{...auth,origin:base})
  await api('list',{},403,auth)
  for(const uri of [watch,source])await assert.rejects(open(uri,{origin:'https://cross.example'}))
  await assert.rejects(open(watch,{headers:{host:'other.test'}}));await assert.rejects(open(watch+'?ticket=test'))
  await assert.rejects(open(source,{origin:base}))
  await assert.rejects(open(source,{headers:{host:'other.test'}}))
  const expired=await api(tickets,{id});advance(15000);await attach(watch,expired.ticket,true)
  const {v,upstream,ticket,sourceTicket}=await start(d,auth)
  for(const uri of [watch,source])for(const value of [ticket,sourceTicket])await attach(uri,value,true)
  const pending=await api(tickets,{id},200,auth);await attach(source,pending.ticket,true)
  const done=Promise.all([once(v,'close'),once(upstream,'close')]),stop=next(s)
  const fresh={authorization:'Bearer '+(await api(grant,{id})).token}
  await done;assert.equal((await stop).preview.op,'stop')
  await attach(watch,pending.ticket,true);await api(tickets,{id},401,auth)
  const newView=await start(d,fresh),revoked=once(newView.v,'close')
  assert.deepEqual(await api(grant,{id,revoke:true}),{ok:true});await revoked
  await api(tickets,{id},401,fresh)
  assert.doesNotMatch(readFileSync(join(dir,'devices.json'),'utf8'),/preview|viewers/)
  const plain=await setup(t,false),p=await plain.device();assert.equal(p.msg.previewV,undefined)
  await push(p.s,{previewAllowed:true});await plain.api(tickets,{id:p.id},409)
})

test('单端采集多端转发，未收到或跳过关键帧时不转发依赖帧，最后一端退出才停止',{timeout:8000},async t=>{
  const {api,device,watch,attach,start,advance}=await setup(t),d=await device(),{id,s}=d
  await push(s,{previewAllowed:true})
  const {v,upstream}=await start(d)
  const key=next(s),first=next(v);upstream.send(frame(1,false));assert.equal((await key).preview.op,'key')
  upstream.send(frame(2,true));assert.deepEqual(await first,frame(2,true))
  const delta=next(v);upstream.send(frame(3,false));assert.deepEqual(await delta,frame(3,false))
  advance(1100);const ticket=(await api(tickets,{id})).ticket,changes=[]
  s.on('message',raw=>changes.push(JSON.parse(raw).preview))
  const v2=await attach(watch,ticket);await push(s,{previewAllowed:true})
  assert.deepEqual(changes.slice(0,2).map(m=>m.op),['viewers','key'])
  assert.equal((await api('list'))[0].preview.viewers,2)
  const one=next(v),two=next(v2);upstream.send(frame(4,false));assert.deepEqual(await one,frame(4,false))
  const recovered=next(v);upstream.send(frame(6,false));upstream.send(frame(7,true))
  assert.deepEqual(await two,frame(7,true));assert.deepEqual(await recovered,frame(7,true))
  const update=next(s);v2.close();assert.equal((await update).preview.viewers,1)
  const done=once(upstream,'close'),stop=next(s);v.close();await done;assert.equal((await stop).preview.op,'stop')
  assert.deepEqual((await api('list'))[0].preview,{supported:true,allowed:true,viewers:0})
})

test('暂停、授权撤回与控制连接断开撤销正在观看和未用票，重连不恢复',{timeout:8000},async t=>{
  const {api,device,watch,attach,start}=await setup(t),d=await device(),{id,s}=d
  for(const action of [{policy,paused:true},{policy:{...policy,ssh:false},paused:false},{previewAllowed:false},{previewError:true},null]){
    await push(s,{previewAllowed:true})
    const {v,upstream}=await start(d),pending=await api(tickets,{id})
    const closed=Promise.all([once(v,'close'),once(upstream,'close')])
    if(action)await push(s,action);else s.close()
    await closed;await attach(watch,pending.ticket,true)
    if(action)await push(s,{policy,paused:false})
    await api(tickets,{id},409)
  }
  const again=await device({enroll:false,password:undefined,token:d.msg.issued},d.pair)
  assert.equal(again.id,id);await api(tickets,{id},409)
  await push(again.s,{previewAllowed:true});const {v,upstream}=await start(again)
  const bearer={authorization:'Bearer '+(await api(grant,{id})).token}
  const closed=Promise.all([once(v,'close'),once(upstream,'close')]);await api('revoke',{id});await closed
  await api(tickets,{id},401,bearer)
})

test('各观看端独立 30 分钟上限；签名临时会话到期前终止订阅',{timeout:8000},async t=>{
  const {api,device,watch,attach,start,advance}=await setup(t),pin='234567'
  const d=await device({policy:full,previewInputV:1,assistPin:pin,enroll:undefined,password:undefined});assert.equal(d.msg.waiting,true)
  const paired=next(d.s);d.id=(await api('assist',{pin})).id;assert.equal((await paired).previewV,1)
  await api(grant,{id:d.id},403)
  await push(d.s,{previewAllowed:true});const {v,upstream}=await start(d,undefined,true)
  await sendFrame(upstream,v,1);await forward(v,upstream,'scroll 0 1 -1')
  advance(1000);const v2=await attach(watch,(await api(tickets,{id:d.id})).ticket)
  advance(1799000);const done=once(v,'close'),ok=next(v2);upstream.send(frame(2,true));await done
  assert.deepEqual(await ok,frame(2,true))
  const closed=Promise.all([once(v2,'close'),once(upstream,'close')]);advance(1800000);upstream.send(frame(3,true));await closed
  await api(tickets,{id:d.id},409)
})

test('源断流或异常帧后关闭预览而不影响主连接；握手和每机订阅数有界',{timeout:8000},async t=>{
  const {api,device,open,watch,attach,start}=await setup(t),d=await device(),{id,s}=d
  for(const data of ['not video',Buffer.from('bad')]){
    await push(s,{previewAllowed:true});const {v,upstream}=await start(d),closed=once(v,'close')
    upstream.send(data);await closed;await api(tickets,{id},409)
  }
  await push(s,{previewAllowed:true});await start(d)
  for(let i=0;i<3;i++)await attach(watch,(await api(tickets,{id})).ticket)
  await api(tickets,{id},429)
  for(let i=0;i<16;i++)await open(watch)
  await assert.rejects(open(watch))
})

test('慢端停止排队并仅从 IDR 恢复，不阻塞另一观看者',{timeout:8000},async t=>{
  const {h,api,device,watch,attach,start}=await setup(t),d=await device()
  await push(d.s,{previewAllowed:true})
  let stream
  h.web.once('upgrade',(_,socket)=>{stream=socket})
  const {v,upstream}=await start(d),fast=await attach(watch,(await api(tickets,{id:d.id})).ticket)
  const packet=next(v),signals=[]
  upstream.on('message',raw=>signals.push(JSON.parse(raw)))
  async function broadcast(seq,key){const result=next(fast);upstream.send(frame(seq,key));assert.deepEqual(await result,frame(seq,key))}
  stream.cork()
  try{await broadcast(1,true);await broadcast(2,false)}
  finally{stream.uncork()}
  assert.deepEqual(await packet,frame(1,true))
  const nextKey=next(v);await broadcast(3,false);await broadcast(4,true)
  assert.deepEqual(await nextKey,frame(4,true))
  const synced=once(upstream,'pong');upstream.ping();await synced
  assert.deepEqual(signals,[]) // an isolated slow viewer cannot lower the shared target
  const stats=(await api('diagnostics')).preview
  assert.equal(stats.activeSources,1);assert.equal(stats.activeViewers,2)
  const [source]=stats.sources,[slow,healthy]=source.viewers
  assert.equal(source.sourceFrames,4);assert.equal(source.keyframes,2);assert.equal(source.slowSignals,0)
  assert.equal(source.sourceBytes,2*(frame(1,true).length+frame(2,false).length))
  assert.equal(healthy.frames,4);assert.equal(healthy.bytes,source.sourceBytes)
  assert.equal(slow.frames,2);assert.equal(slow.bytes,2*frame(1,true).length)
  assert.deepEqual(slow.dropped,{congestion:1,waitingKey:1});assert.equal(slow.waitingKey,false)
  assert.equal(JSON.stringify(stats).includes(d.id),false)
  assert.doesNotMatch(JSON.stringify(stats),/ticket|token|cover|address|Bearer/i)
  const rejected={authorization:'Bearer '+(await api(grant,{id:d.id})).token}
  await api('diagnostics',{},403,rejected)
  await api('diagnostics',{id:d.id},400)
  const closed=once(upstream,'close');await push(d.s,{previewAllowed:false});await closed
  assert.deepEqual((await api('diagnostics')).preview,{activeSources:0,activeViewers:0,sources:[]})
})

test('所有观看端均阻塞才向源降档；在途帧清空后才请求 IDR，限频且不积压',{timeout:8000},async t=>{
  const {h,device,start,advance}=await setup(t),d=await device()
  await push(d.s,{previewAllowed:true})
  let stream
  h.web.once('upgrade',(_,socket)=>{stream=socket})
  const {v,upstream}=await start(d)
  const signals=[],events=[]
  upstream.on('message',raw=>signals.push(JSON.parse(raw)))
  d.s.on('message',raw=>events.push(JSON.parse(raw).preview.op))
  const packet=next(v),slow=next(upstream)
  stream.cork()
  try{
    upstream.send(frame(1,true));upstream.send(frame(2,false));upstream.send(frame(3,false))
    assert.deepEqual(await slow,{op:'slow'})
    await push(d.s,{previewAllowed:true})
    assert.deepEqual(events,[]);assert.deepEqual(signals,[{op:'slow'}])
  }finally{stream.uncork()}
  assert.deepEqual(await packet,frame(1,true))
  await push(d.s,{previewAllowed:true});assert.deepEqual(events,['key'])
  advance(100);const key=next(v)
  upstream.send(frame(4,false));upstream.send(frame(5,true))
  assert.deepEqual(await key,frame(5,true))
  await push(d.s,{previewAllowed:true});assert.deepEqual(events,['key'])
})

test('Tailnet 同源管理票不可用于本地端口，注销立即终止观看',{timeout:8000},async t=>{
  const host='100.64.0.18',origin='https://'+host
  const {h,open,device,watch,attach,source}=await setup(t,true,{bind:host,port:443})
  // Model the Tailnet address only inside the isolated loopback server.
  h.remote.prependListener('secureConnection',s=>Object.defineProperty(s,'remoteAddress',{value:'100.64.0.46'}))
  const port=h.remote.address().port,remote='wss://127.0.0.1:'+port+'/api/v1/preview'
  let cookie=''
  function post(path,data){
    return new Promise((resolve,reject)=>{
      const req=request({hostname:'127.0.0.1',port,ca:pem,path:'/'+path,method:'POST',headers:{host,origin,cookie,'x-cloudwork':'panel'}},res=>{
        const value=res.headers['set-cookie']?.[0]
        if(value)cookie=value.split(';')[0]
        let body='';res.on('data',buf=>{body+=buf})
        res.on('end',()=>res.statusCode===200?resolve(JSON.parse(body)):reject(Error(String(res.statusCode))))
      });req.on('error',reject);req.end(JSON.stringify(data))
    })
  }
  const {id,s}=await device({policy:full,previewInputV:1});await push(s,{previewAllowed:true})
  await assert.rejects(post(tickets,{id}),/401/)
  await post('setup',{password:'password-test-only'})
  const {ticket}=await post(tickets,{id,control:true}),spare=await post(tickets,{id})
  await attach(watch,ticket,true)
  await assert.rejects(open(remote,{origin:'https://example.org',headers:{host}}))
  await assert.rejects(open(remote,{origin:'https://example.org',headers:{host:'example.org'}}))
  const start=next(s),opts={origin,headers:{host,cookie}},viewer=await attach(remote,ticket,false,opts)
  const upstream=await attach(source,(await start).preview.ticket)
  await sendFrame(upstream,viewer,1);await forward(viewer,upstream,'key 65 1')
  const done=Promise.all([once(viewer,'close'),once(upstream,'close')])
  await post('logout',{});await done;await attach(remote,spare.ticket,true,opts)
})

const full={...policy,cua:true,foreground:true}
const input=line=>({op:'input',line})
async function forward(viewer,source,line){
  const reply=next(source);viewer.send(JSON.stringify(input(line)));assert.deepEqual(await reply,input(line))
}
async function sendFrame(source,viewer,seq){
  const result=next(viewer);source.send(frame(seq,true));assert.deepEqual(await result,frame(seq,true))
}
test('管理员显式控制票：完整模式与预览均需开放，单机独占，降权撤销控制及旧票并保留观看',{timeout:8000},async t=>{
  const {api,device,start,attach,watch}=await setup(t)
  const d=await device({previewInputV:1}),{s,id}=d,old=await device({policy:full})
  await push(old.s,{previewAllowed:true});await api(tickets,{id:old.id,control:true},403)
  const ticket=async(status=200,auth)=>(await api(tickets,{id,control:true},status,auth)).ticket
  const mode=policy=>push(s,{policy,paused:false})
  const info=async()=>(await api('list')).find(row=>row.id===id).preview
  await ticket(409);await push(s,{previewAllowed:true});await ticket(403)
  await mode({...full,foreground:false});await ticket(403);assert.equal((await info()).control,false)
  await mode(full);assert.equal((await info()).control,true)
  const auth={authorization:'Bearer '+(await api(grant,{id})).token}
  await ticket(403,auth);await api(tickets,{id,control:1},400)
  const {v,upstream}=await start(d,auth)
  const a=await ticket(),b=await ticket(),spare=await ticket()
  const controller=await attach(watch,a);await attach(watch,b,true);await ticket(409)
  await sendFrame(upstream,controller,1);await forward(controller,upstream,'click 0 65535')
  const closed=once(controller,'close');await mode({...full,foreground:false});await closed
  assert.equal((await info()).viewers,1);await sendFrame(upstream,v,2)
  await mode(full);await attach(watch,spare,true)
  const done=once(v,'close');v.send(JSON.stringify(input('click 0 0')));await done
  assert.equal(s.readyState,1)
})

test('原生触控只发往支持触控的接管端，取消和抬起单独传递',async t=>{
  const {api,device,start}=await setup(t)
  const d=await device({previewInputV:1,previewTouchV:1,policy:full});await push(d.s,{previewAllowed:true})
  assert.equal((await api('list')).find(r=>r.id===d.id).preview.touch,true)
  const {v,upstream}=await start(d,undefined,true);await sendFrame(upstream,v,1)
  for(const phase of [0,1,2,0,3])await forward(v,upstream,'touch '+phase+' 42 65535')
  const closed=once(v,'close');v.send(JSON.stringify(input('touch 4 0 1')));await closed
})

test('接管中补帧时丢弃在途输入，控制连接不断开且恢复后不补发',async t=>{
  const {device,start}=await setup(t)
  const d=await device({previewInputV:1,policy:full});await push(d.s,{previewAllowed:true})
  const {v,upstream}=await start(d,undefined,true)
  await sendFrame(upstream,v,1)
  const lines=[];upstream.on('message',b=>lines.push(JSON.parse(b)))
  const key=next(d.s);v.send(JSON.stringify({op:'key'}));v.send(JSON.stringify(input('click 1 2')))
  assert.equal((await key).preview.op,'key')
  await sendFrame(upstream,v,2);await forward(v,upstream,'right 3 4')
  assert.deepEqual(lines,[input('right 3 4')]);assert.equal(v.readyState,1)
})

test('仅完整关键帧后的控制连接可输入；检查格式、限流且不回显，不累积至重连',{timeout:10000},async t=>{
  const {api,device,start,attach,watch,advance}=await setup(t)
  const d=await device({previewInputV:1,policy:full}),{s,id}=d
  await push(s,{previewAllowed:true});const {v,upstream}=await start(d)
  let seq=0,count=0;upstream.on('message',()=>count++)
  async function control(first=true){
    const viewer=await attach(watch,(await api(tickets,{id,control:true})).ticket)
    if(first)await sendFrame(upstream,viewer,++seq)
    return viewer
  }
  async function reject(c,msg){const closed=once(c,'close');c.send(JSON.stringify(msg));await closed}
  await reject(await control(false),input('click 0 0'))
  const c=await control(),text='text '+Buffer.from('中文'.repeat(15)).toString('base64')
  const lines=['click 0 0','double 65535 65535','right 0 1','drag 65535 0 0 42','scroll 1 2 -5','scroll 3 2 5','key 8 0','key 222 7',text]
  for(let i=0;i<24;i++)await forward(c,upstream,lines[i%lines.length])
  await reject(c,input('key 65 1'));await reject(await control(),input('key 65 1'));advance(1000)
  const c2=await control();await forward(c2,upstream,'key 65 1');await reject(c2,{...input('key 65 1'),extra:0})
  for(const bad of ['click 00 1','click 0 65536','click -1 2','drag 1 2 3','double 0 1\n','scroll 0 0 -0','scroll 1 1 6',
    'key 91 0','key 16 1','key 165 2','key 46 3','key 35 7','key 65 8','key 223 0','key 7 0','text ','text YQ','text YR==',
    'text /w==','text Cg==','text woA=',text+'AAAA','stop'])await reject(await control(),input(bad))
  await sendFrame(upstream,v,++seq);assert.equal(count,25);assert.equal(s.readyState,1)
})
