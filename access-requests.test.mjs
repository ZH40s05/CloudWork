import test from 'node:test'
import assert from 'node:assert/strict'
import {once,EventEmitter} from 'node:events'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {mkdtempSync,mkdirSync,rmSync,realpathSync,readFileSync} from 'node:fs'
import {hub,settings} from './server/hub.mjs'
import {accessRequests} from './server/access-requests.mjs'
import {confirmPermission} from './server/permissions.mjs'
import {controller} from './clients/windows/tray.mjs'
import {startDevice} from './packages/client-core/device.mjs'

const reason='排查客户端设置，确认当前窗口'
const access=(capability,notify='api')=>({capability,reason,notify})
const approve=({id,requestId,capability})=>({action:'approve',persist:true,id,requestId,capability})
const status=({requestId})=>({action:'status',requestId})
function model(fields={}){
  let t=1000
  const wire=[],id='host',owner={},peer={enabled:true,accessRequests:true,clientNotice:true,tools:[{name:'run_steps'}],
    policy:{master:true,ssh:true,cua:false,foreground:false,usb:false,usbReceive:false},
    socket:{readyState:1,send:raw=>wire.push(JSON.parse(raw))},...fields}
  const live=new Map([[id,peer]]),box=accessRequests({live,now:()=>t})
  const call=(data,who=owner)=>box.call(id,peer,who,data).structuredContent
  const manage=(data,ok=true)=>box.manage(data,()=>ok,(data,code=200)=>({data,code}))
  return {peer,owner,live,box,call,manage,wire,advance(ms){t+=ms}}
}

test('只允许一次申请一个未开放的开关，只有管理员明确确认后才发送原有指令，等设备回执',async()=>{
  for(const capability of ['cua','foreground','usb','usbReceive']){
    const {call,box,peer,manage,wire}=model()
    const pending=call(access(capability)),yes=approve(pending)
    assert.equal(pending.state,'pending');assert.equal(pending.delivery,'api');assert.equal(wire.length,0)
    assert.deepEqual(box.inbox(),[(await manage({action:'list'})).data[0]])
    for(const bad of [yes,{...access(capability),value:true},{...access(capability),action:'approve'},
      {action:'cancel',requestId:yes.requestId,capability}])assert.throws(()=>call(bad))
    assert.equal((await manage(yes,false)).code,401)
    assert.equal((await manage({...yes,persist:false})).code,400)
    assert.equal((await manage({...yes,id:'other'})).code,409)
    assert.equal((await manage({...yes,capability:'ssh'})).code,409)
    assert.equal(wire.length,0)
    const decided=manage(yes)
    assert.equal((await manage(yes)).code,409);assert.equal(call(status(yes)).state,'applying')
    assert.throws(()=>call({...status(yes),action:'cancel'}))
    const {key,value,id}=wire[0].setPermission
    const desktop=capability==='cua'||capability==='foreground'
    assert.equal(key,desktop?'mode':capability)
    assert.equal(value,desktop?(capability==='cua'?'background':'full'):true)
    confirmPermission(peer,{ack:'wrong'});assert.equal(call(status(yes)).state,'applying')
    if(desktop)peer.policy.cua=true
    peer.policy[capability]=true;confirmPermission(peer,{ack:id})
    const answer=await decided;assert.equal(answer.code,200);assert.equal(answer.data.ready,desktop)
    assert.equal(call(status(yes)).state,'granted');assert.deepEqual(box.inbox(),[])
    assert.equal((await manage(yes)).code,409);assert.throws(()=>call(access(capability)),/已开放/)
    assert.equal(wire.length,1)
  }
})

test('控制字符、越权、暂停、未签名、临时协助、隐藏 Dev 与不支持的 USB 不投递',()=>{
  for(const fields of [{enabled:false},{paused:true},{temporary:true},{accessRequests:false},{policy:{master:true,ssh:false}},
    {restrict:{}},{dev:true},{dev:true,devVisible:true},{handoff:()=>true}]){
    const {call,wire}=model(fields)
    assert.throws(()=>call(access('usb','client')));assert.equal(wire.length,0)
  }
  const {call,wire}=model()
  for(const key of ['ssh','master','tasks','__proto__',{},['cua']])assert.throws(()=>call(access(key)))
  for(const bad of ['','  ','a\nb','x\u202ey','x'.repeat(121),42,{}])assert.throws(()=>call({...access('cua','client'),reason:bad}))
  assert.equal(wire.length,0)
})

test('申请去重、撤回、限频、过期与旧连接失效；远程批准失败不能当成已开放',async()=>{
  const {call,manage,advance,wire,peer,live,box}=model()
  const first=call(access('cua','client'))
  assert.equal(first.requiresUserInput,true)
  assert.equal(first.requestId,call(access('cua','client')).requestId)
  assert.deepEqual(wire,[{accessNotice:{capability:'cua',reason}}])
  assert.throws(()=>call(status(first),{}));assert.throws(()=>call(access('usb'),{}))
  assert.equal(call({...status(first),action:'cancel'}).state,'cancelled')
  assert.equal((await manage(approve(first))).code,409);assert.throws(()=>call(access('usb'),{}))
  advance(60001);const next=call(access('foreground'))
  advance(120000);assert.equal((await manage(approve(next))).code,409);assert.equal(call(status(next)).state,'expired')
  const third=call(access('usbReceive'));const denied=manage(approve(third))
  confirmPermission(peer,{ack:wire.at(-1).setPermission.id,error:'not available'})
  assert.equal((await denied).code,409);assert.equal(call(status(third)).state,'unconfirmed')
  advance(60001);const removed=call(access('usb'));live.delete('host')
  assert.equal((await manage(approve(removed))).code,409);assert.deepEqual(box.inbox(),[])
  advance(300001);live.set('host',peer);assert.throws(()=>call(status(removed)))
})

test('旧客户端只收管理端申请，本机手动开启可结束待办；关闭原授权后不自动再开',async()=>{
  const {call,box,peer,manage,wire}=model({clientNotice:false})
  const r=call(access('cua','client'));assert.equal(r.delivery,'api');assert.deepEqual(wire,[])
  peer.policy.cua=true;box.sweep();assert.equal(call(status(r)).state,'granted')
  peer.policy.cua=false;assert.equal(call(status(r)).enabled,false)
  assert.equal((await manage(approve(r))).code,409);assert.deepEqual(wire,[])
})

test('等待前台授权时主动收紧本机开关，原申请不再可批',async()=>{
  const {call,manage,peer,wire}=model()
  peer.policy.cua=true
  const pending=call(access('foreground'))
  peer.policy.cua=false
  assert.equal((await manage(approve(pending))).code,409)
  assert.equal(call(status(pending)).state,'cancelled');assert.deepEqual(wire,[])
})

// Run a signed long-lived WSS client and the actual MCP and admin HTTP routes.
// The fixture never starts a desktop driver, installs USB components or uses the system tray.
async function signed(t,dev=false){
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'cw-ask-')),home=join(dir,'hub')
  mkdirSync(home);let clock=Date.now()
  const h=hub(home,settings({CW_HOME:home,CW_DEVICE_BIND:'0.0.0.0'}).tls,()=>clock)
  const events=new EventEmitter(),notices=[]
  const c=controller(dir,m=>{events.emit(m.type==='status'?m.state:m.type,m);if(m.type==='accessPrompt')notices.push(m.reason)},
    {dev,devBuild:'dev-ask',platform:'win32',now:()=>clock,start:options=>startDevice({...options,cua:false})})
  t.after(async()=>{
    await c.command({action:'quit'});for(const s of h.ws.clients)s.terminate()
    await Promise.all([h.ws,h.web,h.edge].map(s=>new Promise(resolve=>s.close(resolve))))
    assert.equal(dir,realpathSync(dir));rmSync(dir,{recursive:true})
  })
  for(const server of [h.web,h.edge]){server.listen(0,'127.0.0.1');await once(server,'listening')}
  const base='http://127.0.0.1:'+h.web.address().port,url='wss://127.0.0.1:'+h.edge.address().port+'/device'
  const post=async(path,data={},code=200,key=h.admin)=>{
    const res=await fetch(base+'/'+path,{method:'POST',headers:{'X-CloudWork':key},body:JSON.stringify(data)})
    assert.equal(res.status,code,path);return res.json()
  }
  const probe=once(events,'probeResult');await c.command({action:'probe',url});const [{ticket}]=await probe
  const accepted=once(events,'probeResult');await c.command({action:'trustServer',ticket,url});await accepted
  const {password}=await post('keys',{action:'create',name:'fixture',maxUses:1})
  const online=once(events,'online');await c.command({action:'connect',password,url});await online
  const [{id}]=await post('list'),{token}=await post('client')
  const mcp=async(single=false)=>{
    let sid
    const key=single?(await post('grant',{id})).token:token
    async function rpc(method,params){
      const headers={Authorization:'Bearer '+key,'Content-Type':'application/json',Accept:'application/json, text/event-stream'}
      if(sid)headers['Mcp-Session-Id']=sid
      const r=await fetch(base+'/mcp',{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})
      if(!sid&&!single)sid=r.headers.get('mcp-session-id')
      return r.json()
    }
    if(!single)await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'test',version:'1'}})
    const call=(name,args={})=>rpc('tools/call',{name,arguments:args})
    return {call,select:()=>call('select_device',{id}),ask:data=>call('request_access',data),list:()=>rpc('tools/list',{})}
  }
  return {events,notices,c,mcp,base,post,id,token,h,dir,advance:ms=>clock+=ms}
}

test('真实 WSS：通知不更改权限，批准须经独立管理认证，MCP 不能自批或读其他人的回执',{timeout:12000},async t=>{
  const {id,events,notices,post,token,mcp,dir,advance}=await signed(t)
  const a=await mcp(),b=await mcp(),single=await mcp(true)
  assert.ok((await a.ask(access('usb'))).error)
  const selected=JSON.parse((await a.select()).result.content[0].text);await b.select()
  assert.ok(selected.clientNotice&&selected.requestable.includes('foreground')&&selected.tools.includes('request_access'))
  assert.ok((await single.list()).result.tools.some(t=>t.name==='request_access'))
  const arrived=once(events,'accessPrompt')
  const req=(await a.ask(access('foreground','client'))).result.structuredContent
  assert.equal(req.state,'pending');assert.equal(req.delivery,'api+popup-sent');await arrived
  assert.equal(notices.length,1);assert.ok(notices[0].includes(reason))
  assert.ok((await a.ask(approve(req))).error);assert.ok((await b.ask(status(req))).error)
  assert.ok((await single.ask(status(req))).error)
  assert.equal(JSON.stringify(await b.call('devices')).includes(reason),false)
  await post('access-requests',approve(req),403,token)
  const [row]=await post('list');assert.equal(row.access.foreground,false);assert.equal(row.accessRequest.requestId,req.requestId)
  assert.equal((await post('access-requests',approve(req))).state,'granted')
  const saved=JSON.parse(readFileSync(join(dir,'permissions.json')))
  assert.equal(saved.foreground,true);assert.equal(saved.usb,false);assert.equal(saved.usbReceive,false)
  assert.equal((await a.ask(status(req))).result.structuredContent.state,'granted')
  assert.equal((await post('list'))[0].accessRequest,undefined)
  advance(60001)
  const next=(await single.ask(access('usb'))).result.structuredContent
  await post('access-requests',{action:'deny',requestId:next.requestId,id,capability:'usb'})
  assert.equal((await single.ask(status(next))).result.structuredContent.state,'denied')
  assert.ok((await a.ask(access('usbReceive'))).error)
  advance(60001);const revoked=(await single.ask(access('usbReceive'))).result.structuredContent
  await post('grant',{id});await post('access-requests',approve(revoked),409)
  assert.equal(notices.length,1)
})

test('真实 WSS：Dev 隐藏、换机、会话轮换和暂停使在途请求失效',{timeout:12000},async t=>{
  const {id,c,mcp,post,advance}=await signed(t,true)
  const a=await mcp();assert.ok((await a.select()).error)
  const show=visible=>post('dev-access',{id,visible})
  await show(true);await a.select();assert.ok((await a.ask(access('usb'))).error)
  const create=async()=>{advance(60001);return (await a.ask(access('foreground'))).result.structuredContent}
  const hidden=await create();await show(false);await show(true);await post('access-requests',approve(hidden),409)
  await a.select();const moved=await create();await a.call('select_device',{id:'missing'})
  await post('access-requests',approve(moved),409)
  await a.select();const rotated=await create();await post('client');await post('access-requests',approve(rotated),409)
  advance(60001);const single=await mcp(true),paused=(await single.ask(access('foreground'))).result.structuredContent
  await c.command({action:'pause'});assert.equal((await post('list'))[0].paused,true)
  await post('access-requests',approve(paused),409)
  assert.deepEqual(await post('access-requests',{action:'list'}),[])
})

test('等待答复默认 30 秒，限定 10–120 秒，过期关闭弹窗，迟到的人工批准也无效',async()=>{
  const {call,wire,peer,box,advance,manage}=model({clientPopup:true})
  for(const n of [0,9,-1,121,'30',11.5,null])assert.throws(()=>call({capability:'foreground',reason,timeoutSeconds:n}))
  const r=call({capability:'foreground',reason});assert.equal(r.timeoutSeconds,30)
  assert.equal(r.expiresAt,31000);assert.equal(r.delivery,'api+popup-sent')
  assert.equal(wire[0].accessPrompt.timeoutSeconds,30)
  advance(30000);box.decision(peer,{requestId:r.requestId,allow:true})
  assert.equal(call(status(r)).state,'expired');assert.equal(wire[1].dismissAccess,r.requestId)
  assert.equal((await manage(approve(r))).code,409)
  assert.equal(wire.some(m=>m.setPermission),false)
  advance(30001);const next=call({capability:'foreground',reason,timeoutSeconds:120,notify:'api'})
  box.decision(peer,{requestId:next.requestId,allow:true})
  assert.equal(call(status(next)).state,'pending');assert.equal(wire.length,2)
})

test('前台弹窗限当前请求应答，用户同意后不因倒计时结束撤权',{timeout:8000},async t=>{
  const {mcp,events,c,advance,post,dir}=await signed(t)
  const a=await mcp();await a.select()
  const shown=once(events,'accessPrompt')
  const r=(await a.ask({capability:'foreground',reason,timeoutSeconds:10})).result.structuredContent
  const [popup]=await shown;assert.equal(popup.waitMs,10000);assert.equal(popup.requestId,r.requestId)
  const answer=(requestId,allow=true)=>c.command({action:'accessDecision',requestId,allow})
  await answer('wrong');assert.equal((await post('list'))[0].access.foreground,false)
  const changed=once(events,'online');await answer(r.requestId);await changed
  await answer(r.requestId,false)
  const ack=async()=>(await a.ask(status(r))).result.structuredContent
  for(let i=0;i<5&&(await ack()).state!=='granted';i++)await new Promise(resolve=>setImmediate(resolve))
  assert.equal((await ack()).state,'granted');advance(180000)
  assert.equal((await post('list'))[0].access.foreground,true)
  assert.equal(JSON.parse(readFileSync(join(dir,'permissions.json'))).foreground,true)
})

test('真实 WSS：同一个开关双向更新并跨重启保存，关闭拒绝 API 和弹窗但保留已有权限',{timeout:8000},async t=>{
  const {mcp,c,advance,events,post,id,dir}=await signed(t)
  const a=await mcp();await a.select()
  const local=value=>c.command({action:'allowAccessRequests',value})
  const show=once(events,'accessPrompt'),r=(await a.ask({capability:'usb',reason})).result.structuredContent
  await show;const hide=once(events,'dismissAccess');await local(false);assert.equal((await hide)[0].requestId,r.requestId)
  await post('access-requests',approve(r),409)
  const [row]=await post('list');assert.equal(row.allowAccessRequests,false);assert.equal(row.access.cua,true);assert.equal(row.access.usb,false)
  assert.deepEqual(await post('access-requests',{action:'list'}),[])
  advance(65000)
  for(const notify of ['api','client'])assert.ok((await a.ask(access('usb',notify))).error)
  const restarted=[];const check=controller(dir,m=>restarted.push(m),{platform:'win32'});check.status()
  assert.equal(restarted.at(-1).allowAccessRequests,false)
  const read=async()=>(await a.ask({action:'settings'})).result.structuredContent
  const remote=value=>post('access',{id,key:'allowAccessRequests',value})
  assert.equal((await read()).allowAccessRequests,false);assert.deepEqual((await read()).requestable,[])
  assert.equal((await a.ask(status(r))).result.structuredContent.state,'denied')
  assert.ok((await a.ask({action:'settings',allowAccessRequests:true})).error)
  await post('access',{id,key:'allowAccessRequests',value:1},400)
  const changed=once(events,'online');assert.equal((await remote(true)).allowAccessRequests,true)
  assert.equal((await changed)[0].allowAccessRequests,true);assert.equal((await read()).allowAccessRequests,true)
  const api=(await a.ask(access('usb'))).result.structuredContent;assert.equal(api.state,'pending')
  assert.equal((await remote(false)).allowAccessRequests,false)
  assert.equal((await a.ask(status(api))).result.structuredContent.state,'denied')
  assert.equal(JSON.parse(readFileSync(join(dir,'access-requests.json'))).enabled,false)
  await local(true);assert.equal((await post('list'))[0].allowAccessRequests,true)
  advance(65000);const visible=once(events,'accessPrompt')
  const last=(await a.ask({capability:'usb',reason})).result.structuredContent;await visible
  const dismissed=once(events,'dismissAccess');await remote(false);assert.equal((await dismissed)[0].requestId,last.requestId)
  assert.equal((await a.ask(status(last))).result.structuredContent.state,'denied')
  await post('access-requests',approve(last),409)
  assert.equal((await post('list'))[0].access.cua,true)
})

function pluginApi(base){
  return async(token,data,code=200,path='api/v1/access-requests',headers={})=>{
    const r=await fetch(base+'/'+path,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',...headers},body:JSON.stringify(data)})
    assert.equal(r.status,code,path);return r.json()
  }
}

test('独立插件令牌：只读开关、申请和查询/撤回自己的待办，禁止跨插件、审批、操控与修改设置',{timeout:10000},async t=>{
  const {id,base,post,c,token,mcp,advance}=await signed(t)
  const api=pluginApi(base),settings={action:'settings'},grant='api/v1/access-requests/grant'
  const issue=async(slot)=>(await post(grant,{id,slot,action:'issue'})).token
  const a=await issue('alpha'),b=await issue('beta');assert.notEqual(a,b)
  assert.deepEqual((await post(grant,{id,action:'list'})).slots,['alpha','beta'])
  await post(grant,{id,action:'issue',slot:'bad slot'},400)
  for(const bad of ['wrong',token])await api(bad,settings,401)
  for(const path of ['access','access-requests',grant])await api(a,{id,key:'allowAccessRequests',value:true},403,path)
  await api(a,{action:'settings'},401,'mcp')
  await api(a,settings,403,'api/v1/access-requests',{Origin:base})
  const info=await api(a,settings);assert.equal(info.id,id);assert.equal(info.allowAccessRequests,true)
  assert.ok(info.switchSupported&&info.clientPopup&&info.requestable.includes('usb'))
  for(const data of [{...settings,value:true},{...access('usb'),id:'other'},{action:'approve'},{action:'deny'}])await api(a,data,400)
  const ticket=await api(a,access('usb'));assert.equal(ticket.source,'plugin');assert.equal(ticket.plugin,'alpha')
  assert.equal((await post('access-requests',{action:'list'}))[0].plugin,'alpha')
  const reader=await mcp();await reader.select();assert.ok((await reader.ask(status(ticket))).error)
  await api(b,status(ticket),400);await api(a,approve(ticket),400)
  assert.equal((await api(a,{...status(ticket),action:'cancel'})).state,'cancelled')
  await post('access-requests',approve(ticket),409);advance(60001)
  const old=await api(b,access('foreground'));const replace=await issue('beta')
  await api(b,settings,401);await api(replace,status(old),400);await post('access-requests',approve(old),409)
  advance(60001);const r=await api(a,access('usbReceive'))
  await c.command({action:'allowAccessRequests',value:false});await post('list')
  assert.equal((await api(a,settings)).allowAccessRequests,false)
  assert.equal((await api(a,status(r))).state,'denied');await api(a,access('usb'),400)
  await post(grant,{id,slot:'alpha',action:'revoke'});await api(a,settings,401)
  await post('revoke',{id});await api(replace,settings,401)
})

test('隐藏开发设备立即撤销申请插件令牌，并且恢复可见后不能复用旧令牌',async t=>{
  const {id,post,base}=await signed(t,true),api=pluginApi(base)
  const issue=code=>post('api/v1/access-requests/grant',{id,action:'issue'},code)
  await issue(403);await post('dev-access',{id,visible:true})
  const {token}=await issue(200);await api(token,access('usb'),400)
  const r=await api(token,access('foreground'));await post('dev-access',{id,visible:false})
  await api(token,status(r),401);await post('dev-access',{id,visible:true});await api(token,{action:'settings'},401)
  await post('access-requests',approve(r),409)
})

test('客户端写入失败不虚报同步，旧状态、其他权限和 MCP 读数不变',async t=>{
  const {id,post,dir,mcp}=await signed(t)
  const a=await mcp();await a.select()
  const [before]=await post('list');assert.equal(before.allowAccessRequests,true)
  mkdirSync(join(dir,'access-requests.json.tmp'))
  await post('access',{key:'allowAccessRequests',id,value:false},409)
  const [after]=await post('list');assert.equal(after.allowAccessRequests,true);assert.deepEqual(after.access,before.access)
  assert.equal((await a.ask({action:'settings'})).result.structuredContent.allowAccessRequests,true)
})
