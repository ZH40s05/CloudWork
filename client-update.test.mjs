import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash,generateKeyPairSync,randomBytes} from 'node:crypto'
import {blockSize,encodeBlock,receiveInstaller,validOffer} from './packages/protocol/update-transfer.mjs'
import {updateCache} from './server/update-cache.mjs'
import {once,EventEmitter} from 'node:events'
import WebSocket from 'ws'
import {hub,settings} from './server/hub.mjs'
import {clientUpdates} from './server/client-update.mjs'
import {current,clientVersion} from './packages/update.mjs'
import {controller} from './clients/windows/tray.mjs'
import {attach,startDevice} from './packages/client-core/device.mjs'

const secret=()=>randomBytes(24).toString('base64url')
const target='9.10.0'
const name=`CloudWork-Client-${target}-win-x64.exe`
const asset={name,state:'uploaded',digest:'sha256:'+'a'.repeat(64),size:100,
  browser_download_url:`https://github.com/ZH40s05/CloudWork/releases/download/v${target}/${name}`}
const latest={tag_name:'v'+target,draft:false,prerelease:false,assets:[asset]}
const tick=()=>new Promise(r=>setImmediate(r))
const apply=({id,confirmation})=>({action:'apply',id,confirmation})
const preview=id=>({action:'preview',id})

async function fixture(t,tls=false){
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'cw-update-')),id=secret(),token=secret(),home=join(dir,'hub');mkdirSync(home)
  writeFileSync(join(home,'devices.json'),JSON.stringify([{id,name:'legacy',note:'',digest:createHash('sha256').update(token).digest('hex')}]))
  // Even a leftover unsupported gate file must have no effect on device admission.
  writeFileSync(join(home,'client-update.json'),JSON.stringify({schema:1,minimum:target}))
  const h=hub(home,tls?settings({CW_HOME:home,CW_DEVICE_BIND:'0.0.0.0'}).tls:undefined)
  t.after(async()=>{
    for(const s of h.ws.clients)s.terminate()
    await Promise.all([h.ws,h.web,h.edge].map(s=>new Promise(resolve=>s.close(resolve))))
    assert.equal(realpathSync(dir),dir);rmSync(dir,{recursive:true})
  })
  for(const s of [h.web,h.edge]){s.listen(0,'127.0.0.1');await once(s,'listening')}
  const url=(tls?'wss':'ws')+'://127.0.0.1:'+h.edge.address().port+'/device'
  const post=async(path,data={},code=200,auth=h.admin)=>{
    const response=await fetch('http://127.0.0.1:'+h.web.address().port+'/'+path,{method:'POST',headers:{'X-CloudWork':auth},body:JSON.stringify(data)})
    const result=await response.json();assert.equal(response.status,code,JSON.stringify(result));return result
  }
  return {dir,id,token,h,post,url}
}

async function signedFixture(t,{dev=false,push=false,release=latest,upstream,silent=false,query=async()=>latest,downloadInstaller=async()=>Buffer.from('verified'),idle=()=>true,install=async()=>{}}={}){
  const f=await fixture(t,true),{dir,url,post}=f
  // Use the real TLS, signed challenge, binding, policy API and controller; no network or setup execution.
  const fetchReal=globalThis.fetch
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    if(url==='https://api.github.com/repos/ZH40s05/CloudWork/releases/latest')return Response.json(release)
    if(upstream&&url===asset.browser_download_url)return upstream(opts)
    assert.ok(String(url).startsWith('http://127.0.0.1:'));return fetchReal(url,opts)
  })
  const bus=new EventEmitter(),events=[]
  if(silent)writeFileSync(join(dir,'update-settings.json'),JSON.stringify({silentUpdate:true}))
  let ui
  const c=controller(dir,m=>{events.push(m);bus.emit(m.type==='status'?m.state:m.type==='error'?'denied':m.type,m)},
    {dev,devBuild:'dev-check',start:options=>{
      ui=options.ui
      // Simulate a v1-only tray for the original Internet download coverage.
      if(!push&&ui.updates)delete ui.updates.chunk
      return startDevice({...options,cua:false})
    },platform:'win32',retryMs:10,idle,install,query,downloadInstaller})
  t.after(()=>c.command({action:'quit'}))
  const send=(action,extra)=>c.command({action,...extra})
  const probe=once(bus,'probeResult');await send('probe',{url});const [{ticket}]=await probe
  const trusted=once(bus,'probeResult');await send('trustServer',{url,ticket});await trusted
  const {password,key}=await post('keys',{action:'create',name:'One use',maxUses:1})
  const online=once(bus,'online');await send('connect',{url,password});await online
  const record=()=>readFileSync(join(dir,'device','device.json'),'utf8')
  const device=async()=>(await post('list')).find(d=>d.id!==f.id)
  const id=(await device()).id
  const start=async()=>{const p=await post('client-update',preview(id));assert.ok(p.confirmation);await post('client-update',apply(p));return p}
  return {...f,id,device,start,send,bus,events,record,key,get ui(){return ui}}
}

function policy(query=async()=>latest){
  const id='a',device={id,name:'Windows'},live=new Map(),leases=new Map(),messages=[]
  let time=1
  const p={version:'0.1.9',policy:{master:true,ssh:true},tools:[{name:'ssh_exec'}],pending:new Map(),enabled:true,
    updateTransport:'native',socket:{readyState:1,send:v=>messages.push(JSON.parse(v))}}
  live.set(id,p)
  const tasks=clientUpdates({live,leases,now:()=>time,record:k=>k===id?device:null,query})
  const ask=(data,code=200,owner='A',valid=()=>true)=>tasks.manage(data,valid,(result,status=200)=>{assert.equal(status,code,result.error);return result},owner)
  return {p,id,live,leases,messages,ask,tasks,advance(ms){time+=ms}}
}

test('从不按版本拒绝接入：旧版和未知版本均可配对并继续使用，只有升级操作受限',{timeout:9000},async t=>{
  const {url,id,post,token}=await fixture(t)
  for(const v of ['0.0.1',undefined,null]){
    const socket=new WebSocket(url);await once(socket,'open');socket.send(JSON.stringify({version:v,token,tools:[]}))
    assert.equal(JSON.parse((await once(socket,'message'))[0]).paired,id)
    const [d]=await post('list');assert.equal(d.online,true);assert.equal(d.updateMode,null)
    await post('client-update',preview(id),409)
    const closed=once(socket,'close');socket.close();await closed
  }
  await post('client-update',preview(id),403,'not-admin');const {token:client}=await post('client')
  await post('client-update',preview(id),403,client)
})

test('仅接受可信正式版三段号，管理员不能指定脚本、下载地址、哈希和其他设备',async()=>{
  for(const value of ['v1.0.0','1.02.3','1.0.0-beta',1,{},'900000000.0.0'])assert.equal(clientVersion(value),null)
  let release=latest
  const {ask,id,p,messages}=policy(async()=>release)
  for(const d of [null,[],{action:'preview',target:'hub'},{...preview(id),url:'https://example.test'},
    {...preview(id),args:'/S'},{...preview(id),digest:asset.digest},{...preview(id),target}])await ask(d,400)
  for(release of [null,{...latest,draft:true},{...latest,prerelease:true},{...latest,assets:[]},
    {...latest,assets:[{...asset,browser_download_url:'https://example.test/setup.exe'}]}])await ask(preview(id),503)
  release=latest
  for(const version of [target,'11.0.0']){p.version=version;assert.equal((await ask(preview(id))).confirmation,null)}
  p.version='9.9.9';const plan=await ask(preview(id));assert.ok(plan.confirmation)
  await ask({...apply(plan),id:'b'},409);await ask({...apply(plan),command:'run'},400);assert.deepEqual(messages,[])
})

test('仅同一管理登录、同一在线连接且在两分钟内可确认一次，期间出现占用不能安装',async()=>{
  const {id,p,ask,advance,leases,messages,live}=policy()
  await ask(apply(await ask(preview(id))),409,'B')
  const expired=await ask(preview(id));advance(120001);await ask(apply(expired),409)
  const replaced=await ask(preview(id));live.set(id,{...p});await ask(apply(replaced),409);live.set(id,p)
  const busy=await ask(preview(id));leases.set('l',{target:id});await ask(apply(busy),409)
  assert.match((await ask(preview(id))).reason,/USB/);leases.clear()
  for(const item of [{ssh:{}},{pending:new Map([['task',{}]])},{change:{}},{preview:{watchers:new Set([1])}}]){
    live.set(id,{...p,...item});assert.equal((await ask(preview(id))).confirmation,null)
  }
  for(const item of [{paused:true},{enabled:false},{temporary:true},{policy:{master:true,ssh:false}},{tools:[]}]){
    live.set(id,{...p,...item});await ask(preview(id),409)
  }
  live.set(id,p);const plan=await ask(preview(id));await ask(apply(plan));await ask(apply(plan),409);await ask(preview(id),409)
  assert.equal(messages.length,1);assert.deepEqual(Object.keys(messages[0].managedUpdate),['id','target'])
})

test('阶段回执不能伪造成功；操作期间继续使用，空闲后重新授权，重连才判定成功',async()=>{
  const {id,p,ask,tasks,messages,leases,live}=policy()
  await ask(apply(await ask(preview(id))))
  const j=messages[0].managedUpdate,progress=stage=>tasks.progress(id,p,{id:j.id,stage})
  progress('ready');progress('succeeded');assert.equal(tasks.describe(id).state,'queued')
  progress('checking');progress('downloading');leases.set('l',{source:id});progress('ready')
  assert.equal(messages.at(-1).updateCommit.decision,'wait');assert.equal(p.handoff,undefined)
  leases.clear();progress('ready');assert.equal(messages.at(-1).updateCommit.decision,'install')
  progress('success');assert.equal(tasks.describe(id).state,'installing');assert.equal(p.handoff(),true)
  tasks.disconnected(id,p);assert.equal(tasks.describe(id).state,'reconnecting')
  const next={...p,version:target};live.set(id,next);tasks.connected(id,next)
  assert.equal(tasks.describe(id).state,'succeeded');assert.equal(next.handoff(),false)
})

test('重连还是旧版本、登录失效、交接超时都不能误报成功或自动重试',async()=>{
  for(const mode of ['same','expired','timeout']){
    const {id,p,tasks,messages,ask,advance}=policy();let valid=true
    await ask(apply(await ask(preview(id))),200,'A',()=>valid)
    valid=mode!=='expired'
    for(const stage of ['checking','downloading','ready'])tasks.progress(id,p,{id:messages[0].managedUpdate.id,stage})
    if(mode==='same'){tasks.disconnected(id,p);tasks.connected(id,{...p})}
    if(mode==='timeout')advance(181000)
    assert.equal(tasks.describe(id).state,mode==='timeout'?'unknown':'failed')
    assert.equal(messages.length,2);assert.equal(messages[1].updateCommit.decision,valid?'install':'cancel')
  }
})

test('真实签名 WSS：定时更新关闭时管理员仍可主动静默升级，下载过程中连接和远程操作可用',{timeout:9000},async t=>{
  const started=Promise.withResolvers(),download=Promise.withResolvers(),installed=Promise.withResolvers()
  let count=0
  const f=await signedFixture(t,{downloadInstaller:async r=>{assert.equal(r,latest);started.resolve();return download.promise},
    install:async (_,bytes)=>{count++;installed.resolve(bytes)}})
  const before=f.record();assert.equal((await f.device()).updateMode,'native')
  const journal=join(f.dir,'device','usb-recovery-'+'c'.repeat(64)+'.json')
  const receipt=JSON.stringify([{id:'01234567-0123-4abc-89ab-0123456789ab',done:true}])
  writeFileSync(journal,receipt)
  const plan=await f.start();await started.promise;assert.equal(plan.from,current);assert.equal(plan.target,target)
  const d=await f.device();assert.equal(d.online,true);assert.equal(d.clientUpdate.state,'downloading')
  assert.equal(f.ui.isActive('ssh'),true);assert.ok(d.capabilities.includes('ssh'))
  assert.ok(f.events.filter(e=>e.type==='status').every(e=>e.silentUpdate===false))
  await f.post('client-update',apply(plan),409);assert.equal(count,0)
  download.resolve(42);assert.equal(await installed.promise,42);assert.equal(count,1)
  assert.equal((await f.device()).clientUpdate.state,'installing');assert.equal(before,f.record())
  assert.equal(f.events.some(e=>e.type==='update'),false);assert.equal(readFileSync(journal,'utf8'),receipt)
})

test('安装前复核：下载时有新操作则等待，主动暂停取消，正常恢复不重放',{timeout:9000},async t=>{
  const waiting=Promise.withResolvers();let count=0
  const f=await signedFixture(t,{idle:ms=>{assert.equal(ms,60000);waiting.resolve();return false},install:async()=>{count++}})
  await f.start();await waiting.promise;assert.equal((await f.device()).online,true)
  await f.send('pause');assert.equal(f.ui.isActive('ssh'),false);await tick()
  const d=await f.device();assert.equal(d.paused,true);assert.equal(d.clientUpdate.state,'failed')
  await f.post('client-update',preview(f.id),409);await f.send('resume');assert.equal(f.ui.isActive('ssh'),true);assert.equal(count,0)
})

test('下载中断线取消，过期下载即使成功返回也不安装',{timeout:9000},async t=>{
  const started=Promise.withResolvers(),done=Promise.withResolvers();let count=0
  const f=await signedFixture(t,{downloadInstaller:async(_r,_fetch,signal)=>{started.resolve(signal);return done.promise},install:async()=>{count++}})
  await f.start();const signal=await started.promise;await f.send('disconnect');assert.ok(signal.aborted)
  done.resolve(1);await tick();assert.equal(count,0);assert.equal(f.ui.isActive('ssh'),false)
})

test('本机异常 USB 恢复日志阻止安装，不影响在线和 SSH',{timeout:9000},async t=>{
  let count=0;const f=await signedFixture(t,{install:async()=>{count++}})
  writeFileSync(join(f.dir,'device','usb-recovery-'+'a'.repeat(64)+'.json'),'[{"id":"open"}]')
  const [s]=f.h.ws.clients;const decline=once(s,'message');await f.start();await decline
  assert.match((await f.device()).clientUpdate.reason,/USB/);assert.equal(count,0);assert.equal(f.ui.isActive('ssh'),true)
})

test('本机只接受精确所选的高版本正式包，下载校验失败不影响连接',{timeout:9000},async t=>{
  for(const bad of [{...latest,tag_name:'v9.10.1'},{...latest,prerelease:true},latest]){
    await t.test(bad===latest?'摘要错误':bad.tag_name,async t=>{
      let installs=0,downloads=0
      const f=await signedFixture(t,{query:async()=>bad,downloadInstaller:async()=>{downloads++;throw Error('bad checksum')},install:async()=>{installs++}})
      const [s]=f.h.ws.clients,failed=Promise.withResolvers()
      s.on('message',v=>{if(['source','download'].includes(JSON.parse(v).updateProgress?.stage))failed.resolve()})
      await f.start();await failed.promise;assert.equal((await f.device()).clientUpdate.state,'failed')
      assert.equal(f.ui.isActive('ssh'),true);assert.equal(installs,0);assert.equal(downloads,bad===latest?1:0)
    })
  }
})

test('未先完成正常配对、明文连接、额外命令、相同版本及伪造地址一律不能启动更新',()=>{
  const {privateKey}=generateKeyPairSync('ed25519'),id='00332211-1122-4455-8866-112233445566'
  for(const tls of [true,false]){
    const socket=new EventEmitter();let calls=0
    socket.send=()=>{};socket.terminate=()=>{};socket.readyState=1
    attach(socket,{tools:[]},{},()=>true,()=>{},null,privateKey,null,null,()=>0,
      {policy:()=>({master:true,ssh:true}),updates:{start(){calls++}}})
    socket.emit('upgrade',{socket:{encrypted:tls,exportKeyingMaterial:()=>randomBytes(32)}})
    const emit=value=>socket.emit('message',JSON.stringify(value)),request={managedUpdate:{id,target}}
    emit(request);emit({challenge:secret()});emit(request);assert.equal(calls,0)
    emit({paired:secret(),policyV:2})
    for(const m of [{id,target:current},{id,target:'0.0.0'},{id,target,url:'https://evil.test'},{id,target,args:'/S'}])emit({managedUpdate:m})
    assert.equal(calls,0);emit(request);assert.equal(calls,tls?1:0)
  }
})

test('等待远程空闲时保留正常操作，本机手动检查不会强行跳过授权或抢装',{timeout:9000},async t=>{
  const waiting=Promise.withResolvers(),guard=Promise.withResolvers()
  let idle=false,downloads=0,count=0
  const f=await signedFixture(t,{idle:ms=>{if(!idle)waiting.resolve();return idle&&ms===60000},
    downloadInstaller:async()=>++downloads,install:async()=>{count++;guard.resolve()}})
  await f.start();await waiting.promise;await f.send('update')
  assert.equal(f.ui.isActive('ssh'),true);assert.equal((await f.device()).clientUpdate.state,'waiting')
  assert.equal(count,0);assert.equal(downloads,1);idle=true;await guard.promise
  assert.equal(count,1);assert.equal(downloads,1);assert.equal((await f.device()).clientUpdate.state,'installing')
})

test('交接后守护报错必须恢复在线操作；自动检查不能立刻重复安装已失败的版本',{timeout:8000},async t=>{
  let runs=0
  const f=await signedFixture(t,{silent:true,install:async()=>{runs++;throw Error('guard refused')}})
  const [ws]=f.h.ws.clients,failed=Promise.withResolvers()
  ws.on('message',raw=>{if(JSON.parse(raw).updateProgress?.stage==='guard')failed.resolve()})
  await f.start();await failed.promise
  assert.equal((await f.device()).clientUpdate.state,'failed');assert.equal(f.ui.isActive('ssh'),true)
  await f.send('silentUpdate',{value:true});await tick();assert.equal(runs,1)
})

test('交接前的请求超时，随后设备自行升版也不能计为本次升级成功',async()=>{
  const {ask,p,id,tasks,advance}=policy();await ask(apply(await ask(preview(id))))
  advance(601000);assert.equal(tasks.describe(id).state,'unknown');tasks.connected(id,{...p,version:target})
  assert.equal(tasks.describe(id).state,'unknown');advance(86400000);assert.equal(tasks.describe(id),undefined)
})

const payload=randomBytes(2*blockSize+37)
const digest=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex')
const pushed={...latest,assets:[{...asset,size:payload.length,digest:digest(payload)}]}
const taskId='20abb5c2-761b-40b3-82c6-60c094dfeb32'
const offer={id:taskId,target,size:payload.length,digest:digest(payload)}

test('服务端直传：真实签名 WSS 多块传送，客户端无需 GitHub，交接仍等本机空闲',{timeout:12000},async t=>{
  const first=Promise.withResolvers(),response=Promise.withResolvers(),waiting=Promise.withResolvers(),guard=Promise.withResolvers()
  let free=false,localNetwork=0,upstream=0,runs=0
  const local=async()=>{localNetwork++;throw Error('client has no internet')}
  const f=await signedFixture(t,{push:true,release:pushed,query:local,downloadInstaller:local,
    upstream:opts=>{upstream++;first.resolve(opts);return response.promise},
    idle:ms=>{assert.equal(ms,60000);waiting.resolve();return free},
    install:async(_,bytes)=>{runs++;guard.resolve(bytes)}})
  const record=f.record();assert.equal((await f.device()).updateMode,'push')
  const frames=[],ws=[...f.h.ws.clients][0]
  ws.on('message',raw=>{const m=JSON.parse(raw).updateProgress;if(m?.stage==='ack')frames.push(m.offset)})
  const plan=await f.start();assert.equal(plan.size,payload.length);assert.equal(plan.mode,'push')
  assert.equal((await first.promise).redirect,'manual');assert.equal((await f.device()).clientUpdate.state,'fetching')
  assert.equal(f.ui.isActive('ssh'),true);assert.equal(localNetwork,0)
  await f.post('client-update',apply(plan),409);response.resolve(new Response(payload))
  await waiting.promise;const j=(await f.device()).clientUpdate;assert.equal(j.state,'waiting')
  assert.equal(j.received,payload.length);assert.equal(j.size,payload.length);assert.equal(runs,0)
  assert.deepEqual(frames,[0,blockSize,blockSize*2,payload.length]);free=true
  assert.deepEqual(await guard.promise,payload);assert.equal(runs,1);assert.equal(f.record(),record)
  assert.equal(localNetwork,0);assert.equal(upstream,1);assert.equal((await f.device()).clientUpdate.state,'installing')
  assert.ok(f.events.filter(e=>e.type==='status').every(e=>e.silentUpdate===false))
})

test('服务端直传：客户端暂停会取消唯一一次服务端下载，恢复不重放',{timeout:9000},async t=>{
  const seen=Promise.withResolvers(),cancelled=Promise.withResolvers();let runs=0
  const f=await signedFixture(t,{push:true,release:pushed,install:async()=>runs++,upstream:({signal})=>{
    seen.resolve();return new Promise((res,reject)=>signal.addEventListener('abort',()=>{cancelled.resolve();reject(Error('stopped'))}))
  }})
  await f.start();await seen.promise;await f.send('pause');await cancelled.promise
  assert.equal((await f.device()).clientUpdate.state,'failed');await f.send('resume');await tick();assert.equal(runs,0)
})

test('服务端直传：上游包摘要错误时不会发送数据或回退到客户端拉取',{timeout:9000},async t=>{
  const stopped=Promise.withResolvers();let installs=0,localNetwork=0
  const f=await signedFixture(t,{push:true,release:pushed,upstream:async()=>new Response(Buffer.alloc(payload.length)),
    query:async()=>{localNetwork++;return pushed},install:async()=>installs++})
  const [ws]=f.h.ws.clients;ws.on('message',raw=>{if(JSON.parse(raw).updateProgress?.stage==='cancelled')stopped.resolve()})
  await f.start();await stopped.promise;const j=(await f.device()).clientUpdate
  assert.equal(j.state,'failed');assert.match(j.reason,/服务器/);assert.equal(j.received,0)
  assert.equal(localNetwork,0);assert.equal(installs,0)
})

test('直传包严格限制版本、来源字段、体积、顺序和摘要，帧不可跨任务复用',async()=>{
  assert.ok(validOffer(offer))
  for(const bad of [{target:current},{target:'00.8.0'},{digest:'f'.repeat(64)},{size:0},{size:200*1024*1024+1},{size:0.5},
    {url:asset.browser_download_url},{file:'path'},{command:'setup'},{id:'other'}])assert.ok(!validOffer({...offer,...bad}))
  const blocks=[0,blockSize,blockSize*2].map(n=>encodeBlock(taskId,payload,n))
  for(const bad of ['skip','repeat','truncated','corrupt','abort']){
    const a=new AbortController(),acks=[],r=receiveInstaller(offer,n=>acks.push(n),a.signal)
    r.receive(encodeBlock('11abb5c2-761b-40b3-82c6-60c094dfeb32',payload,0));assert.deepEqual(acks,[])
    if(bad==='skip')r.receive(blocks[1])
    if(bad==='repeat'){r.receive(blocks[0]);r.receive(blocks[0])}
    if(bad==='truncated')r.receive(blocks[0].subarray(0,-1))
    if(bad==='corrupt'){const last=Buffer.from(blocks[2]);last[last.length-1]^=1;r.receive(blocks[0]);r.receive(blocks[1]);r.receive(last)}
    if(bad==='abort')a.abort()
    await assert.rejects(r.result);assert.ok(!acks.includes(payload.length))
  }
})

test('相同正式包并发请求合并、下载取消互不影响，Hub 同版本也能给旧客户端供包',async t=>{
  const cache=updateCache(),b=Promise.withResolvers();let count=0,signal
  const file='CloudWork-Client-'+current+'-win-x64.exe'
  const release={...latest,tag_name:'v'+current,assets:[{...pushed.assets[0],name:file,
    browser_download_url:`https://github.com/ZH40s05/CloudWork/releases/download/v${current}/${file}`}]}
  t.mock.method(globalThis,'fetch',(url,opt)=>{count++;signal=opt.signal;return b.promise})
  const a=cache.acquire(release,'0.0.1'),c=cache.acquire(release,'0.0.2');a.release();a.release()
  assert.equal(count,1);assert.equal(signal.aborted,false);b.resolve(new Response(payload))
  assert.deepEqual(await c.bytes,payload);c.release()
  const d=cache.acquire(release,'0.0.1');assert.equal(await d.bytes,await c.bytes);d.release();assert.equal(count,1)
})

test('直传阶段不能跳过收包、混用确认和连接，权限变化阻止下一块',async t=>{
  const {ask,p,id,tasks}=policy(async()=>pushed),messages=[];p.updateTransport='push'
  p.socket.send=v=>messages.push(Buffer.isBuffer(v)?v:JSON.parse(v))
  t.mock.method(globalThis,'fetch',async()=>new Response(payload))
  const plan=await ask(preview(id));await ask({...apply(plan),url:asset.browser_download_url},400)
  await ask(apply(plan));const {id:key}=messages[0].updateOffer
  const progress=(stage,extra={})=>tasks.progress(id,p,{id:key,stage,...extra})
  for(const stage of ['ready','downloading','checking','ack'])progress(stage)
  tasks.progress(id,{...p},{id:key,stage:'ack',offset:0});progress('ack',{offset:0,id:'other'})
  assert.equal(tasks.describe(id).state,'queued');progress('ack',{offset:0});await tick()
  assert.equal(tasks.describe(id).state,'sending');assert.ok(Buffer.isBuffer(messages[1]))
  progress('ready');assert.equal(messages.length,2)
  p.paused=true;progress('ack',{offset:blockSize});assert.equal(tasks.describe(id).state,'failed')
  assert.equal(messages.at(-1).updateCommit.decision,'cancel');assert.equal(messages.length,3)
})

test('Dev 使用独立签名身份，普通令牌和 USB 默认不可发现，撤回后旧授权不复活',{timeout:12000},async t=>{
  const {id,h,post,device,dir,send,events,bus}=await signedFixture(t,{dev:true,silent:true})
  const row=await device()
  assert.equal(row.dev,true);assert.equal(row.devBuild,'dev-check')
  assert.equal(row.devVisible,false);assert.equal(row.updateMode,null)
  const status=events.find(m=>m.state==='online')
  assert.equal(status.dev,true);assert.equal(status.silentUpdate,false)
  for(const action of ['usbComponent','update','silentUpdate'])await assert.rejects(send(action),/开发版/)
  await assert.rejects(send('permissions',{key:'usb',value:true}),/开发版/)
  await post('access',{id,key:'usbReceive',value:true},400)
  await post('client-update',preview(id),409)
  await post('grant',{id},403)
  await post('dev-access',{id,visible:'true'},400)
  await post('dev-access',{id,visible:true},403,'not-admin')
  const regular=(await post('list')).find(d=>!d.dev)
  await post('dev-access',{id:regular.id,visible:true},400)
  const token=(await post('client')).token
  const endpoint='http://127.0.0.1:'+h.web.address().port+'/mcp'
  let sid
  const rpc=async(method,params,key)=>{
    const headers={'Content-Type':'application/json',Accept:'application/json, text/event-stream',Authorization:'Bearer '+(key||token)}
    if(!key&&sid)headers['Mcp-Session-Id']=sid
    const r=await fetch(endpoint,{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})
    if(!key&&!sid)sid=r.headers.get('mcp-session-id')
    return {status:r.status,...await r.json()}
  }
  const call=(name,args={})=>rpc('tools/call',{name,arguments:args})
  const rows=async name=>JSON.parse((await call(name)).result.content[0].text)
  await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'test',version:'1'}})
  assert.ok(sid)
  const visibility=visible=>post('dev-access',{id,visible})
  const hidden=async()=>{
    assert.equal(JSON.stringify(await rows('devices')).includes(id),false)
    assert.equal(JSON.stringify(await rows('usb_devices')).includes(id),false)
    assert.deepEqual((await call('select_device',{id})).error,(await call('select_device',{id:'unknown'})).error)
    assert.ok((await call('select_device',{id})).error)
  }
  await hidden();await visibility(true)
  assert.equal((await device()).devVisible,true)
  assert.ok((await call('select_device',{id})).result)
  assert.ok((await rows('devices')).some(r=>r.id===id&&r.selected&&r.dev))
  const grant=(await post('grant',{id})).token
  assert.ok((await rpc('tools/list',{},grant)).result)
  await visibility(false)
  assert.equal((await rpc('tools/list',{},grant)).status,401)
  await visibility(true)
  assert.equal((await rows('devices')).find(d=>d.id===id).selected,false)
  assert.equal((await rpc('tools/list',{},grant)).status,401)
  const saved=JSON.parse(readFileSync(join(dir,'hub','devices.json'))).find(d=>d.id===id)
  assert.ok(saved.dev&&saved.devVisible)
  await visibility(false);await hidden()
  const again=once(bus,'online');for(const ws of h.ws.clients)ws.terminate();await again
  assert.equal((await device()).devVisible,false);await hidden()
})
