import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:https'
import {once,EventEmitter} from 'node:events'
import * as caStore from 'node:tls'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,existsSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {WebSocketServer} from 'ws'
import {controller} from './clients/windows/tray.mjs'
import {startDevice} from './packages/client-core/device.mjs'
import {inspectServer,verifiedTransport} from './packages/client-core/server-trust.mjs'

function fixture(t,prepare){
  const root=mkdtempSync(join(realpathSync(tmpdir()),'cw-pins-'))
  t.after(()=>{assert.equal(realpathSync(root),root);rmSync(root,{recursive:true})})
  prepare?.(root)
  const sent=[],bus=new EventEmitter();let now=1000
  const ctl=controller(root,m=>{sent.push(m);bus.emit(m.type==='status'?m.state:m.type==='error'?'failed':m.type,m)},
    {now:()=>now,start:opts=>startDevice({...opts,cua:false})})
  t.after(()=>ctl.command({action:'quit'}))
  const send=async(action,params={})=>{await ctl.command({action,...params,requestId:sent.length});return sent.at(-1)}
  return {ctl,send,bus,root,expire(){now+=130000}}
}
function certificate(dir,renew=false,san='DNS:server.invalid'){
  const path=join(dir,'test.key')
  const cert=execFileSync('openssl',['req','-x509',...(renew?['-key',path]:['-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-keyout',path]),
    '-nodes','-days','1','-subj','/CN=server.invalid','-addext','subjectAltName='+san,'-out','-'],{stdio:['ignore','pipe','pipe']})
  return {key:readFileSync(path),cert}
}
async function serve(t,dir,tls=certificate(dir)){
  const requests=[],frames=[]
  const server=createServer(tls,(req,res)=>{
    requests.push({method:req.method,path:req.url,headers:req.headers})
    res.end(JSON.stringify({cloudwork:1,name:'工作室'}))
  })
  const ws=new WebSocketServer({server})
  ws.on('connection',s=>s.once('message',raw=>{
    const hello=JSON.parse(raw);frames.push(hello)
    if(hello.enroll&&hello.password!=='new-secret')return s.send(JSON.stringify({pairError:'密码错误'}))
    s.once('message',()=>s.send(JSON.stringify({paired:'pair-id',issued:hello.enroll?'x'.repeat(32):undefined})))
    s.send(JSON.stringify({challenge:'a'.repeat(32)}))
  }))
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const url='wss://127.0.0.1:'+server.address().port+'/device'
  t.after(()=>{for(const s of ws.clients)s.terminate();ws.close();server.close()})
  return {server,requests,frames,url}
}
test('离线只保存地址，不创建配对；无效、伪造、过期请求不写入',async t=>{
  const {send,root,expire}=fixture(t)
  const s=createServer();s.listen(0,'127.0.0.1');await once(s,'listening')
  const url='wss://127.0.0.1:'+s.address().port+'/device';s.close();await once(s,'close')
  assert.equal((await send('probe',{url:'wss://user:password@host'})).state,'invalid')
  const item=await send('probe',{url});assert.equal(item.state,'offline')
  assert.equal((await send('trustServer',{url,ticket:item.ticket})).state,'invalid')
  const old=await send('probe',{url});expire()
  assert.equal((await send('saveServer',{url,ticket:old.ticket})).state,'invalid')
  assert.ok(!existsSync(join(root,'server-history.json')))
  const {ticket}=await send('probe',{url})
  assert.equal((await send('saveServer',{url,ticket})).type,'serverSaved')
  assert.deepEqual(JSON.parse(readFileSync(join(root,'server-history.json'))),[{name:'',url}])
  assert.ok(!existsSync(join(root,'device/device.json')))
})

test('旧版 CA 不排除默认信任根：探测与真实 WSS 新授权使用相同根集',{timeout:8000},async t=>{
  const {root,bus,send}=fixture(t)
  const tls=certificate(root,false,'IP:127.0.0.1')
  const {url,frames}=await serve(t,root,tls)
  const previous=caStore.getCACertificates('default'),legacy=certificate(root).cert
  const transport=await verifiedTransport({endpoint:new URL(url),ca:legacy})
  assert.ok(previous.every(cert=>transport.ca.includes(cert))&&transport.ca.includes(legacy))
  mkdirSync(join(root,'device'))
  // Node 24.2–24.4 can read but not inject a process-local default CA.
  if(caStore.setDefaultCACertificates){
    caStore.setDefaultCACertificates([tls.cert.toString()])
    t.after(()=>caStore.setDefaultCACertificates(previous))
  }
  writeFileSync(join(root,'device/server.pem'),caStore.setDefaultCACertificates?legacy:tls.cert)
  const probe=await send('probe',{url});assert.equal(probe.state,'ready')
  assert.equal((await send('saveServer',{url,ticket:probe.ticket})).type,'serverSaved')
  const online=once(bus,'online');await send('connect',{url,password:'new-secret'});await online
  assert.equal(frames[0].password,'new-secret')
  const target={endpoint:new URL(url)}
  assert.equal((await verifiedTransport(target)).rejectUnauthorized,true)
  assert.equal((await inspectServer(target,null)).state,'changed')
  for(const bad of ['wss://user:pw@127.0.0.1/device','ws://127.0.0.2/device','wss://127.0.0.1/other'])
    assert.equal((await inspectServer({endpoint:new URL(bad)})).state,'invalid')
})

test('证书过期不能通过已有信任发送密码或重新签发信任票据',{timeout:8000},async t=>{
  const {root,bus,send}=fixture(t),{url,frames}=await serve(t,root)
  const {ticket}=await send('probe',{url});assert.equal((await send('trustServer',{url,ticket})).state,'ready')
  const future=Date.now()+2*86400000
  t.mock.method(Date,'now',()=>future)
  const probe=await send('probe',{url});assert.equal(probe.state,'expired');assert.ok(!probe.ticket)
  const failed=once(bus,'failed');await send('connect',{url,password:'new-secret'})
  const [error]=await failed
  assert.match(error.text,/过期/);assert.ok(!('retryUrl' in error));assert.equal(frames.length,0)
})

test('新装无 CA：无凭据发现、核对、真实 WSS 绑定、续签与异钥阻断',{timeout:12000},async t=>{
  const {send,bus,root}=fixture(t),{server,requests,frames,url}=await serve(t,root)
  const item=await send('probe',{url})
  assert.equal(item.state,'untrusted');assert.match(item.code,/^[0-9A-F]{4}( [0-9A-F]{4}){5}$/)
  assert.equal(item.name,'工作室');assert.ok(!item.hash&&!item.cert)
  assert.equal((await send('trustServer',{url,ticket:'fake'})).state,'invalid')
  assert.equal((await send('trustServer',{url,ticket:item.ticket})).state,'ready')
  assert.equal((await send('trustServer',{url,ticket:item.ticket})).state,'invalid')
  assert.equal(frames.length,0);assert.equal(requests.length,2)
  for(const {method,path,headers} of requests){
    assert.equal(method,'GET');assert.equal(path,'/.well-known/cloudwork')
    assert.deepEqual(Object.keys(headers).sort(),['connection','host'])
  }
  assert.ok(!existsSync(join(root,'device/device.json')))
  const ready=once(bus,'online');await send('connect',{url,password:'new-secret'});await ready
  assert.equal(frames[0].password,'new-secret');await send('disconnect')
  const saved=JSON.parse(readFileSync(join(root,'device/device.json')))
  assert.match(saved.serverPin,/^[0-9a-f]{64}$/)
  server.setSecureContext(certificate(root,true))
  const up=once(bus,'online');await send('reconnect');await up;await send('disconnect')
  assert.equal(frames[1].token,saved.token);assert.ok(!frames[1].password)
  const target={endpoint:new URL(url)}
  const transport=await verifiedTransport(target,saved.serverPin)
  const other=certificate(root);server.setSecureContext(other)
  assert.equal(transport.checkServerIdentity('127.0.0.1',{raw:other.cert}).code,'CW_IDENTITY_CHANGED')
  assert.equal((await send('probe',{url})).state,'changed')
  const fail=once(bus,'failed');await send('reconnect');const [error]=await fail
  assert.match(error.text,/身份/);assert.ok(!('retryUrl' in error))
  assert.equal(frames.length,2)
})

test('等待核对期间服务端换钥不能被接受；错误服务或重定向不可添加',async t=>{
  const {send,root}=fixture(t),{server,url}=await serve(t,root)
  const {ticket}=await send('probe',{url});server.setSecureContext(certificate(root))
  assert.equal((await send('trustServer',{url,ticket})).state,'changed')
  assert.ok(!existsSync(join(root,'server-history.json')))
  server.removeAllListeners('request');server.on('request',(_,res)=>res.writeHead(302,{Location:'/other'}).end())
  assert.equal((await inspectServer({endpoint:new URL(url)})).state,'incompatible')
})

test('在途删除会取消旧探测；确认时独立重连且落盘前仍须在有效期内',{timeout:8000},async t=>{
  const {root,send,expire}=fixture(t),{server,url}=await serve(t,root)
  const probe=()=>send('probe',{url}),trust=ticket=>send('trustServer',{url,ticket})
  const ticket=(await probe()).ticket
  server.once('request',expire)
  assert.equal((await trust(ticket)).state,'invalid')
  const [reply]=server.listeners('request')
  async function hold(){
    server.removeAllListeners('request')
    const incoming=once(server,'request'),pending=probe()
    const [req,res]=await incoming
    server.on('request',reply)
    return {pending,release:()=>reply(req,res)}
  }
  const old=await hold()
  await send('removeHistory',{url});old.release()
  assert.equal((await old.pending).state,'invalid')
  const code=await probe(),next=await hold()
  server.setSecureContext(certificate(root))
  const confirm=trust(code.ticket)
  next.release();await next.pending
  assert.equal((await confirm).state,'changed')
  assert.ok(!existsSync(join(root,'server-history.json')))
})

test('已保存地址仍要验证设备服务；拒绝错误端口、意外升级和超限响应',{timeout:10000},async t=>{
  const {root,send,bus}=fixture(t)
  const tls=certificate(root,false,'IP:127.0.0.1')
  const {server,url,frames}=await serve(t,root,tls)
  mkdirSync(join(root,'device'));writeFileSync(join(root,'device/server.pem'),tls.cert)
  const {ticket}=await send('probe',{url})
  assert.equal((await send('saveServer',{url,ticket})).type,'serverSaved')
  server.removeAllListeners('request')
  for(const body of ['no',' '.repeat(4096)+'{"cloudwork":1}']){
    server.once('request',(_,res)=>res.end(body))
    assert.equal((await send('probe',{url})).state,'incompatible')
  }
  server.once('request',(_,res)=>res.writeHead(101,{Connection:'Upgrade',Upgrade:'websocket'}).end())
  assert.equal((await send('probe',{url})).state,'incompatible')
  server.on('request',(_,res)=>res.writeHead(404).end())
  for(const temporary of [false,true]){
    const failed=once(bus,'failed');await send('connect',{url,temporary,password:'new-secret'})
    const [error]=await failed;assert.match(error.text,/未识别/);assert.ok(!('retryUrl' in error))
  }
  assert.equal(frames.length,0);assert.ok(!existsSync(join(root,'device/device.json')))
})

test('切换目标密码错误保留旧凭据，成功后才替换，绝不转发旧令牌', {timeout:10000},async t=>{
  const {send,root,bus}=fixture(t),a=await serve(t,root),b=await serve(t,root)
  for(const {url} of [a,b]){
    const {ticket}=await send('probe',{url});assert.equal((await send('trustServer',{url,ticket})).state,'ready')
  }
  const bind=async(params,event)=>{const wait=once(bus,event);await send('connect',params);return (await wait)[0]}
  assert.equal((await bind({url:a.url,password:'wrong'},'failed')).retryUrl,a.url)
  assert.ok(!existsSync(join(root,'device/device.json')))
  await bind({url:a.url,password:'new-secret'},'online');await send('disconnect')
  const current=()=>JSON.parse(readFileSync(join(root,'device/device.json')))
  const before=current()
  assert.equal((await bind({url:b.url,replaceUrl:a.url,password:'wrong'},'failed')).retryUrl,b.url)
  assert.deepEqual(current(),before)
  await bind({url:b.url,replaceUrl:a.url,password:'new-secret'},'online')
  assert.equal(current().url,b.url);assert.notEqual(current().serverPin,before.serverPin)
  assert.ok(b.frames.every(m=>m.enroll&&!m.token));await send('disconnect')
  await send('removeHistory',{url:a.url});assert.equal((await send('probe',{url:a.url})).state,'untrusted')
})

test('首次绑定不覆盖并发建立的身份，切换前再次核对旧指纹',{timeout:8000},async t=>{
  const {root,bus,send}=fixture(t),{server,url}=await serve(t,root)
  const {ticket}=await send('probe',{url});assert.equal((await send('trustServer',{url,ticket})).state,'ready')
  const path=join(root,'device/device.json')
  const prior={url:'wss://other:7576/device',token:'prior',serverPin:'a'.repeat(64)}
  for(const replace of [false,true]){
    const changed=replace?{...prior,serverPin:'b'.repeat(64)}:prior
    server.once('upgrade',()=>writeFileSync(path,JSON.stringify(changed)))
    const denied=once(bus,'failed')
    await send('connect',{url,password:'new-secret',replaceUrl:replace?prior.url:undefined})
    assert.ok(!('retryUrl' in (await denied)[0]))
    assert.deepEqual(JSON.parse(readFileSync(path)),changed)
    assert.ok(!readdirSync(join(root,'device')).some(s=>s.endsWith('.new')))
  }
})

test('损坏的地址历史不能被当作空列表覆盖，损坏配对不泄漏内容或阻断托盘启动',async t=>{
  const {root,send,ctl,bus}=fixture(t,dir=>writeFileSync(join(dir,'server-history.json'),'{'))
  const url='wss://127.0.0.1:1/device'
  const item=await send('probe',{url});assert.equal(item.state,'invalid');assert.match(item.text,/读取服务器列表/)
  assert.equal(readFileSync(join(root,'server-history.json'),'utf8'),'{')
  mkdirSync(join(root,'device'));writeFileSync(join(root,'device/device.json'),'{"token":"sensitive"!')
  const events=[];bus.on('failed',m=>events.push(m))
  ctl.status()
  assert.match(events.at(-1).text,/配对记录/)
  await assert.rejects(send('reconnect'),/无法读取.*配对记录/)
  assert.ok(!JSON.stringify(events).includes('sensitive'))
  writeFileSync(join(root,'device/device.json'),JSON.stringify({url,token:'truncated'}))
  const rejected=once(bus,'failed');await send('reconnect')
  const [error]=await rejected;assert.match(error.text,/配对记录/);assert.ok(!('retryUrl' in error))
})

test('历史满额时不挤掉其他地址，切换失败保留旧身份与手动启动意愿',{timeout:10000},async t=>{
  const old={url:'wss://old:7576/device',token:'old',serverPin:'f'.repeat(64)}
  const rows=Array.from({length:63},(_,i)=>({url:`wss://host-${i}:7576/device`,name:`主机${i}`}))
  const {root,send,bus}=fixture(t,dir=>{
    mkdirSync(join(dir,'device'));writeFileSync(join(dir,'device/device.json'),JSON.stringify(old))
    writeFileSync(join(dir,'permissions.json'),JSON.stringify({manualOnly:true,ssh:true}))
    writeFileSync(join(dir,'server-history.json'),JSON.stringify(rows))
  })
  const read=name=>JSON.parse(readFileSync(join(root,name+'.json')))
  async function add(url){
    const {ticket}=await send('probe',{url});return send('trustServer',{url,ticket})
  }
  const a=await serve(t,root),b=await serve(t,root)
  assert.equal((await add(a.url)).state,'ready')
  assert.match((await add(b.url)).text,/列表已满/)
  const history=read('server-history')
  assert.equal(history.length,64)
  const bind=password=>send('connect',{url:a.url,replaceUrl:old.url,password})
  const denied=once(bus,'failed');await bind('wrong');assert.equal((await denied)[0].retryUrl,a.url)
  assert.deepEqual(read('device/device'),old);assert.deepEqual(read('server-history'),history)
  assert.equal(read('permissions').manualOnly,true)
  const online=once(bus,'online');await bind('new-secret');await online
  assert.equal(read('device/device').url,a.url);assert.equal(read('permissions').manualOnly,undefined)
  const [previous,...rest]=read('server-history')
  assert.deepEqual(rest,rows)
  assert.deepEqual(previous,{url:old.url,name:'',serverPin:old.serverPin})
})

test('实际 Hub 自动证书、可信管理页、空白 Windows 数据目录、重启恢复和临时协助互通',{timeout:15000},async t=>{
  const {hub,settings}=await import('./server/hub.mjs')
  const {root,send,bus}=fixture(t),home=join(root,'hub')
  const {tls}=settings({CW_HOME:home,CW_DEVICE_BIND:'0.0.0.0'})
  const h=hub(home,tls)
  for(const s of [h.web,h.edge]){s.listen(0,'127.0.0.1');await once(s,'listening')}
  t.after(()=>{for(const s of h.ws.clients)s.terminate();h.ws.close();h.edge.close();h.web.close()})
  const url='wss://127.0.0.1:'+h.edge.address().port+'/device'
  const api=async(path,data={})=>{
    const r=await fetch('http://127.0.0.1:'+h.web.address().port+'/'+path,{method:'POST',headers:{'X-CloudWork':h.admin},body:JSON.stringify(data)})
    assert.equal(r.status,200);return r.json()
  }
  const {identityCode}=await api('server-name',{name:'独立机房'})
  const probe=await send('probe',{url})
  assert.equal(probe.state,'untrusted');assert.equal(probe.code,identityCode);assert.equal(probe.name,'独立机房')
  assert.equal((await send('trustServer',{ticket:probe.ticket,url})).state,'ready')
  assert.deepEqual(await api('list'),[])
  assert.equal((await inspectServer({endpoint:new URL(url),ca:tls.cert})).state,'ready')
  const {password}=await api('keys',{action:'create',name:'测试',days:0,maxUses:1})
  const denied=once(bus,'failed');await send('connect',{url,password:'wrong'})
  const [error]=await denied;assert.equal(error.retryUrl,url);assert.match(error.text,/接入密码/)
  assert.ok(!existsSync(join(root,'device/device.json')))
  let online=once(bus,'online');await send('connect',{url,password});await online
  const paired=readFileSync(join(root,'device/device.json'),'utf8')
  const closed=once([...h.ws.clients][0],'close');await send('quit');await closed
  const ctl=controller(root,m=>bus.emit(m.state??m.type,m),{start:opts=>startDevice({...opts,cua:false})})
  t.after(()=>ctl.command({action:'quit'}))
  online=once(bus,'online');await ctl.command({action:'reconnect'});await online
  await ctl.command({action:'disconnect'})
  const waiting=once(bus,'waiting');await ctl.command({action:'connect',url,temporary:true,mode:'terminal'})
  assert.match((await waiting)[0].pin,/^[0-9]{6}$/)
  await ctl.command({action:'quit'})
  assert.equal(readFileSync(join(root,'device/device.json'),'utf8'),paired)
})
