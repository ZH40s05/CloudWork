import {hub} from './server/hub.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {createPublicKey,createHash,randomBytes} from 'node:crypto'
import WebSocket from 'ws'
import {startDevice} from './packages/client-core/device.mjs'
import {readFileSync,mkdtempSync,realpathSync,rmSync,writeFileSync,mkdirSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {once,EventEmitter} from 'node:events'
import {recoverTray,controller,activityFor,activityTracker,serverAddress,USB_HELPER_PIPE} from './clients/windows/tray.mjs'
import {heartbeat} from './packages/protocol/policy.mjs'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js'

test('本机提示：显式前台、可回退和不确定目标优先，已知窗口交给托盘动态比较',()=>{
  const batch=(a={},args={})=>activityFor({name:'run_steps',arguments:{window_id:43,steps:[{tool:'click',args}],...a}})
  assert.deepEqual(batch({}, {text:'private'}),{mode:'target',windows:[43]})
  assert.deepEqual(batch({observe:{window_id:52}}),{mode:'target',windows:[43,52]})
  assert.equal(batch({delivery_mode:'foreground'}).mode,'foreground')
  assert.equal(batch({}, {delivery_mode:'foreground'}).mode,'foreground')
  assert.equal(batch({foreground_fallback:true}).mode,'foreground')
  assert.equal(batch({window_id:undefined}).mode,'foreground')
  assert.equal(activityFor({name:'list_apps',arguments:{}}).mode,'background')
  for(const name of ['bring_to_front','set_window_frame','launch_app','get_desktop_state'])
    assert.equal(activityFor({name,arguments:{window_id:43}}).mode,'foreground')
  assert.equal(activityFor({name:'get_guide',arguments:{}}).mode,'background')
})

test('本机提示：绘制后放行，断线释放等待并隔离旧调用，后台任务独立结束',async()=>{
  const events=[],tracker=activityTracker(m=>events.push(m))
  const read={name:'get_window_state',arguments:{window_id:45}}
  const pending=tracker.begin(read)
  tracker.painted(events[0].id)
  const end=await pending
  const task=await tracker.begin({name:'project_task',arguments:{task:'version'}})
  task();assert.equal(events.at(-1).id,2)
  const stale=tracker.begin(read);tracker.reset();(await stale)();end()
  assert.deepEqual(events.map(e=>e.type),['activity','activity','end','activity','idle'])
})

test('仅全桌面截图发送临时排除标记，结束和断线不会影响后续提示',async()=>{
  const events=[],tracker=activityTracker(msg=>events.push(msg))
  const desktop=()=>tracker.begin({name:'get_desktop_state',arguments:{session:'private'}})
  const shot=desktop()
  assert.deepEqual(events[0],{type:'activity',id:1,mode:'foreground',desktopRead:true})
  tracker.painted(1)
  const end=await shot
  const bg=await tracker.begin({name:'list_windows',arguments:{}})
  assert.equal(events[1].desktopRead,undefined)
  end();end();bg()
  assert.deepEqual(events.slice(2),[{type:'end',id:1},{type:'end',id:2}])
  const interrupted=desktop();tracker.reset();(await interrupted)()
  assert.equal(events.at(-1).type,'idle')
  for(const name of ['launch_app','get_window_state','verify_state','zoom','run_steps'])
    assert.equal(activityFor({name,arguments:{steps:[],delivery_mode:'foreground'}}).desktopRead,undefined)
})

test('心跳：正常应答保持在线，失去应答后清理定时器',t=>{
  t.mock.timers.enable({apis:['setInterval']})
  const socket=new EventEmitter()
  let pings=0,closed=0
  socket.ping=()=>{if(++pings<=2)socket.emit('pong')}
  socket.terminate=()=>{closed++;socket.emit('close')}
  heartbeat(socket,1000)
  for(let i=0;i<3;i++)t.mock.timers.tick(1000)
  assert.equal(closed,0)
  t.mock.timers.tick(1000);t.mock.timers.tick(1000)
  assert.equal(closed,1)
})

test('主面板：短地址补全、安全协议和显式端口',()=>{
  assert.equal(serverAddress(' 192.168.1.8 '),'wss://192.168.1.8:7576/device')
  assert.equal(serverAddress('work.lan:8181'),'wss://work.lan:8181/device')
  assert.equal(serverAddress('work.lan:443'),'wss://work.lan/device')
  assert.equal(serverAddress('wss://work.lan/device'),'wss://work.lan/device')
  assert.equal(serverAddress('ws://127.0.0.1:8181/device'),'ws://127.0.0.1:8181/device')
  assert.equal(serverAddress('[::1]:443'),'wss://[::1]/device')
  assert.equal(serverAddress('工作室.local'),'wss://'+new URL('wss://工作室.local').hostname+':7576/device')
  for(const text of ['','ws://work.lan','http://example.org','a@server','work.lan/admin','host?token=x','host:99999',
    'host:','host:0','work/../device','wss:///server','wss://server//device','-bad.local','a..b','%73erver',
    'ws://127.1','127.0.0.01','0x7f000001','2130706433','bad_host','name\u0001','w\u200bork','host?','host#','a'.repeat(64)+'.com'])
    assert.throws(()=>serverAddress(text),text)
})

test('配对拒绝只能在新授权时重试，旧令牌、身份错误、断开均不提示输入密码',async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'cw-denied-'))
  t.after(()=>{assert.equal(realpathSync(root),root);rmSync(root,{recursive:true})})
  const events=[],url='wss://new:7576/device'
  let code='PAIR_FAILED'
  const ctl=controller(root,m=>events.push(m),{start:async({ui})=>{
    if(code==='PAIR_FAILED')ui.failed('接入被拒绝')
    ui.closed(false,code);return {terminate(){}}
  }})
  t.after(()=>ctl.command({action:'quit'}))
  const bind=async args=>{await ctl.command({action:'connect',url,password:'wrong',...args})
    assert.equal(events.at(-2).state,'offline');assert.equal(events.at(-1).type,'error');return events.at(-1)}
  assert.equal((await bind()).retryUrl,url)
  assert.ok(!('retryUrl' in await bind({temporary:true})))
  for(code of ['ECONNRESET','CW_IDENTITY_CHANGED','CERT_HAS_EXPIRED','CW_INCOMPATIBLE'])
    assert.ok(!('retryUrl' in await bind()))
  code='PAIR_FAILED'
  mkdirSync(join(root,'device'));writeFileSync(join(root,'device/device.json'),JSON.stringify({url,token:'prior'}))
  assert.ok(!('retryUrl' in await bind()))
  code='UNABLE_TO_VERIFY_LEAF_SIGNATURE'
  await ctl.command({action:'reconnect'})
  assert.equal(events.at(-2).state,'offline');assert.match(events.at(-1).text,/证书/)
  assert.ok(!('retryUrl' in events.at(-1)))
  assert.ok(!JSON.stringify(events).includes('wrong'))
})

test('重连后旧通道的失败、改名和迟到事件不再改变当前会话',{timeout:3000},async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'cw-stale-'))
  t.after(()=>{assert.equal(realpathSync(root),root);rmSync(root,{recursive:true})})
  const events=[],attempts=[],url='wss://studio:7576/device'
  mkdirSync(join(root,'device'));writeFileSync(join(root,'device/device.json'),JSON.stringify({url,token:'prior'}))
  const first=Promise.withResolvers(),second=Promise.withResolvers()
  const ctl=controller(root,m=>events.push(m),{retryMs:1,start:async({ui})=>{
    attempts.push(ui)
    if(attempts.length===1){ui.closed(false,'ECONNRESET');return first.promise}
    ui.paired(url,'当前');second.resolve();return {terminate(){}}
  }})
  t.after(()=>ctl.command({action:'quit'}))
  const pending=ctl.command({action:'reconnect'})
  await second.promise
  attempts[0].failed('拒绝');attempts[0].renamed('过期');attempts[0].closed(false,'PAIR_FAILED')
  first.reject(Error('旧连接晚到的启动失败'));await pending
  ctl.status()
  assert.equal(events.at(-1).serverName,'当前');assert.equal(events.at(-1).state,'online')
  assert.equal(events.filter(m=>m.type==='error'||m.state==='retrying').length,1)
  assert.ok(!attempts[0].current()&&attempts[1].current())
})

test('主面板：发现失败后仍能手动连接，并说明证书错误',async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'cw-ui-'))
  t.after(()=>{assert.equal(realpathSync(root),root);rmSync(root,{recursive:true})})
  const events=[]
  const ctl=controller(root,m=>events.push(m),{scan:async()=>{throw Error()},start:async({manual,ui})=>{
    assert.equal(manual,'wss://work.lan:7576/device')
    ui.closed(false,'ERR_TLS_CERT_ALTNAME_INVALID');return {terminate(){}}
  }})
  await ctl.command({action:'discover'});assert.equal(events.at(-1).failed,true)
  await ctl.command({action:'connect',url:'work.lan'})
  assert.match(events.at(-1).text,/证书/)
  assert.equal(events.at(-2).state,'offline')
})

test('面板：已绑定仍能发现，权限跨重启且不受启动参数覆盖，切换 CUA 保留暂停',async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'cw-permissions-'))
  t.after(()=>{assert.equal(realpathSync(root),root);rmSync(root,{recursive:true})})
  const url='wss://one:7576/device',other='wss://two:7576/device'
  mkdirSync(join(root,'device'));writeFileSync(join(root,'device','device.json'),JSON.stringify({url}))
  const calls=[],messages=[]
  const create=()=>controller(root,m=>messages.push(m),{scan:async()=>[other],start:async opts=>{
    calls.push(opts);opts.ui.paired(opts.manual);return {terminate:()=>opts.ui.closed()}
  }})
  let ctl=create()
  const change=(key,value)=>ctl.command({action:'permissions',key,value})
  await ctl.command({action:'discover'});assert.deepEqual(messages.at(-1).urls,[other])
  await ctl.command({action:'address',url:'http://two'})
  assert.equal(messages.at(-1).type,'invalidAddress')
  await ctl.command({action:'address',url:'two'})
  assert.deepEqual(messages.at(-1),{type:'address',url:other})
  ctl.status();assert.equal(messages.at(-1).host,url);assert.equal(calls.length,0)
  await assert.rejects(ctl.command({action:'connect',url:other}),/解除旧配对/)
  assert.equal(calls.length,0)
  await ctl.command({action:'reconnect'});assert.equal(calls[0].cua,true)
  await ctl.command({action:'pause'});await change('mode','terminal')
  assert.equal(calls[1].cua,false);assert.equal(messages.at(-1).state,'paused')
  await ctl.command({action:'resume'});assert.equal(calls[0].ui.isActive(),false)
  assert.equal(calls[1].ui.foregroundAllowed(),false)
  for(const old of ['foreground','master','ssh','cua'])await assert.rejects(change(old,true),/无效/)
  await assert.rejects(change('mode','interactive'),/无效/)
  assert.equal(calls[1].ui.isActive('ssh'),true)
  await assert.rejects(change('usb',true),/权限/)
  await ctl.command({action:'disconnect'});assert.equal(calls[1].ui.isActive(),false)
  ctl=create();await ctl.command({action:'reconnect',cua:true});assert.equal(calls[2].cua,false)
  await change('mode','background');assert.equal(calls[3].cua,true)
  await change('mode','full');assert.equal(calls[3].ui.foregroundAllowed(),true)
  assert.equal(calls.length,4)
  await ctl.command({action:'quit'});ctl=create();await ctl.command({action:'reconnect'})
  assert.equal(calls[4].ui.foregroundAllowed(),true)
  await ctl.command({action:'pause'});await change('mode','background')
  assert.equal(calls[4].ui.foregroundAllowed(),false);assert.equal(messages.at(-1).state,'paused')
  await ctl.command({action:'quit'})
  writeFileSync(join(root,'permissions.json'),JSON.stringify({master:false,cua:true}))
  ctl=create();await ctl.command({action:'reconnect'});assert.equal(calls.length,5)
  await ctl.command({action:'connect',url});assert.equal(calls[5].cua,true)
  assert.equal(calls[5].ui.foregroundAllowed(),false)
  assert.deepEqual(activityFor({name:'ssh_exec'}),{mode:'background'})
  await ctl.command({action:'forget'});assert.equal(existsSync(join(root,'ssh-server.json')),false)
  await ctl.command({action:'quit'})
})

test('三档热切换：不重连、不恢复暂停，加载失败回到纯终端',async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'cw-modes-'))
  t.after(()=>{assert.equal(realpathSync(root),root);rmSync(root,{recursive:true})})
  const url='wss://one:7576/device',states=[],changes=[]
  mkdirSync(join(root,'device'));writeFileSync(join(root,'device','device.json'),JSON.stringify({url}))
  let starts=0,fail=false,ui
  const ctl=controller(root,m=>states.push(m),{start:async opts=>{
    starts++;ui=opts.ui;ui.paired(url)
    return {terminate(){},async setCua(value){if(fail)throw Error();changes.push(value)}}
  }})
  const change=(key,value)=>ctl.command({action:'permissions',key,value})
  await ctl.command({action:'connect',url});assert.equal(ui.foregroundAllowed(),false)
  await change('mode','full');await ctl.command({action:'pause'})
  await change('mode','terminal');assert.equal(ui.foregroundAllowed(),false)
  await change('mode','full');assert.equal(ui.foregroundAllowed(),true)
  assert.equal(states.at(-1).state,'paused');assert.equal(ui.isActive(),false)
  await ctl.command({action:'resume'});await change('mode','terminal')
  fail=true;await assert.rejects(change('mode','full'),/无法切换/)
  assert.equal(states.at(-1).mode,'terminal');assert.equal(states.at(-1).foreground,false)
  assert.equal(ui.isActive(),true);assert.equal(states.at(-1).cua,false)
  assert.deepEqual(changes,[false,true,false]);assert.equal(starts,1)
  await ctl.command({action:'quit'})
})

test('设备长期身份：原位迁移、切服返回、拒绝冒用和同名隔离',{timeout:8000},async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'cw-identity-'))
  const device=join(root,'device');mkdirSync(device)
  const issued=randomBytes(24).toString('base64url'),paired=randomBytes(24).toString('base64url')
  mkdirSync(join(root,'a'))
  writeFileSync(join(root,'a','devices.json'),JSON.stringify([{id:paired,name:'旧设备',note:'',digest:createHash('sha256').update(issued).digest('hex')}]))
  const hubs=[hub(join(root,'a')),hub(join(root,'b'))]
  t.after(()=>{
    for(const h of hubs){for(const s of h.ws.clients)s.terminate();h.ws.close();h.edge.close();h.web.close()}
    assert.equal(realpathSync(root),root);rmSync(root,{recursive:true})
  })
  for(const h of hubs){h.edge.listen(0,'127.0.0.1');await once(h.edge,'listening')}
  const [a,b]=hubs.map(h=>'ws://127.0.0.1:'+h.edge.address().port+'/device')
  const passwords=new Map()
  for(const h of hubs){
    h.web.listen(0,'127.0.0.1');await once(h.web,'listening')
    const res=await fetch('http://127.0.0.1:'+h.web.address().port+'/keys',{method:'POST',headers:{'X-CloudWork':h.admin},
      body:JSON.stringify({action:'create',name:'测试',days:0,maxUses:0})})
    assert.equal(res.status,200)
    passwords.set(h===hubs[0]?a:b,(await res.json()).password)
  }
  writeFileSync(join(device,'device.json'),JSON.stringify({url:a,token:issued}))
  const joinServer=async(dir,manual)=>{
    const socket=await startDevice({dir,manual,password:passwords.get(manual),ui:{closed(){},paired(){},isActive:()=>true}})
    assert.equal(socket.rescanUsb,undefined)
    const [first]=await once(socket,'message');assert.ok(JSON.parse(first).challenge)
    const [reply]=await once(socket,'message');const {paired:id}=JSON.parse(reply)
    assert.equal(typeof socket.rescanUsb,'function')
    await socket.rescanUsb();assert.equal(socket.readyState,WebSocket.OPEN)
    socket.close();await once(socket,'close');assert.ok(id);return id
  }
  assert.equal(await joinServer(device,a),paired)
  const forget=()=>controller(root,()=>{}).command({action:'forget'})
  await forget();assert.notEqual(await joinServer(device,b),paired);await forget()
  assert.equal(await joinServer(device,a),paired)
  const key=createPublicKey(readFileSync(join(device,'identity.pem'))).export({format:'jwk'}).x
  const fake=new WebSocket(a);await once(fake,'open')
  fake.send(JSON.stringify({enroll:true,password:passwords.get(a),publicKey:key,tools:[]}))
  await once(fake,'message');fake.send(JSON.stringify({proof:'A'.repeat(86)}));await once(fake,'close')
  assert.equal(await joinServer(device,a),paired)
  assert.notEqual(await joinServer(join(root,'other'),a),paired)
})

test('同一身份快速重配：等旧连接退出，不挤占在线设备或越过撤销',{timeout:10000},async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'cw-rejoin-'))
  const h=hub(join(root,'hub')),dir=join(root,'device')
  t.after(()=>{
    for(const peer of h.ws.clients)peer.terminate()
    h.ws.close();h.edge.close();h.web.close()
    assert.equal(realpathSync(root),root);rmSync(root,{recursive:true})
  })
  for(const s of [h.web,h.edge]){s.listen(0,'127.0.0.1');await once(s,'listening')}
  const manual='ws://127.0.0.1:'+h.edge.address().port+'/device'
  const api=async(path,data={})=>{
    const res=await fetch('http://127.0.0.1:'+h.web.address().port+'/'+path,{method:'POST',
      headers:{'X-CloudWork':h.admin},body:JSON.stringify(data)})
    assert.equal(res.status,200);return res.json()
  }
  const {password}=await api('keys',{action:'create',name:'重连',maxUses:3})
  const uses=async()=>(await api('keys'))[0].uses
  const forget=()=>controller(root,()=>{}).command({action:'forget'})
  async function enter(onProof){
    let server
    h.ws.once('connection',ws=>{
      server=ws
      ws.on('message',bytes=>{if(JSON.parse(bytes).proof)onProof?.()})
    })
    const client=await startDevice({dir,manual,password,ui:{closed(){},paired(){},isActive:()=>true}})
    const [hello]=await once(client,'message');assert.ok(JSON.parse(hello).challenge)
    const [raw]=await once(client,'message'),{paired,pairError}=JSON.parse(raw)
    return {server,paired,pairError}
  }
  const first=await enter();assert.ok(first.paired);await forget()
  assert.ok((await enter()).pairError);assert.equal(first.server.readyState,WebSocket.OPEN)
  assert.equal(await uses(),1)
  // The old TCP close can arrive just after the next signed proof.
  const second=await enter(()=>first.server.terminate())
  assert.equal(second.paired,first.paired);assert.equal(await uses(),2);await forget()
  let revoke
  const last=await enter(()=>{revoke=api('revoke',{id:first.paired})})
  await revoke;assert.ok(last.pairError);assert.deepEqual(await api('list'),[]);assert.equal(await uses(),2)
})

test('托盘：默认离线、连接即执行、暂停和恢复、断开和重连',{timeout:12000},async t=>{
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'cw-tray-'))
  const device=join(dir,'device')
  mkdirSync(device)
  writeFileSync(join(device,'tasks.json'),JSON.stringify({version:{program:process.execPath,cwd:device,args:['--version']}}))
  const events=new EventEmitter(),states=[]
  const ctl=controller(dir,m=>{events.emit(m.type,m);if(m.type==='status'){states.push(m.state);events.emit(m.state)}},{retryMs:20})
  const cmd=(action,args={})=>ctl.command({action,...args})
  const c=new Client({name:'tray-test',version:'1'})
  const h=hub(join(dir,'test-server'))
  t.after(async()=>{
    await c.close();await cmd('quit')
    for(const s of h.ws.clients)s.terminate()
    await Promise.all([h.ws,h.web,h.edge].map(s=>new Promise(resolve=>s.close(resolve))))
    assert.equal(realpathSync(dir),dir);rmSync(dir,{recursive:true})
  })
  ctl.status();assert.deepEqual(states,['offline'])
  assert.equal(existsSync(join(dir,'local-hub')),false)
  for(const server of [h.edge,h.web]){server.listen(0,'127.0.0.1');await once(server,'listening')}
  const origin='http://127.0.0.1:'+h.web.address().port
  const api=async(path,data={})=>{
    const res=await fetch(origin+'/'+path,{method:'POST',headers:{'X-CloudWork':h.admin},body:JSON.stringify(data)})
    assert.equal(res.status,200,path);return res.json()
  }
  const url='ws://127.0.0.1:'+h.edge.address().port+'/device'
  const {password}=await api('keys',{action:'create',name:'测试',days:0,maxUses:0})
  const connect=async()=>{const ready=once(events,'online');await cmd('connect',{url,password});await ready}
  await cmd('permissions',{key:'mode',value:'terminal'})
  const defaultLabel=await api('server-name');assert.equal(defaultLabel.name,'');assert.ok(defaultLabel.display)
  await api('server-name',{name:'  开发机房  '})
  await connect()
  const named=once(events,'status');ctl.status();assert.equal((await named)[0].serverName,'开发机房')
  const renamed=once(events,'status');await api('server-name',{name:'书房'})
  const [current]=await renamed;assert.equal(current.serverName,'书房');assert.equal(current.state,'online')
  let cached;controller(dir,m=>cached=m).status();assert.equal(cached.serverName,'书房')
  const reset=once(events,'status');await api('server-name',{name:''});assert.equal((await reset)[0].serverName,defaultLabel.display)
  await assert.rejects(cmd('forget',{url:'wss://wrong.local:7576/device'}))
  const [d]=await api('list');assert.deepEqual(d.capabilities,['tasks'])
  const {token}=await api('client')
  await c.connect(new StreamableHTTPClientTransport(new URL(origin+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+token}}}))
  const select=()=>c.callTool({name:'select_device',arguments:{id:d.id}})
  await select()
  const run=()=>c.callTool({name:'project_task',arguments:{task:'version'}})
  const check=async()=>assert.equal(JSON.parse((await run()).content[0].text).stdout.trim(),process.version)
  const activity=once(events,'activity'),finished=once(events,'end')
  await check();assert.equal((await activity)[0].mode,'background');await finished;await check()
  const drop=async state=>{
    const ready=once(events,state)
    for(const socket of h.ws.clients)socket.terminate()
    await ready
  }
  await drop('online');await check()
  await cmd('pause');await assert.rejects(run(),/选择在线电脑|暂停/)
  await drop('paused');await assert.rejects(run(),/选择在线电脑|暂停/)
  await cmd('resume');await check()
  await drop('retrying')
  await cmd('disconnect')
  assert.equal(states.at(-1),'offline');await connect()
  assert.equal((await api('list'))[0].id,d.id);await check()
  await api('edit',{id:d.id,name:'工作机',note:'保留备注'})
  await cmd('switch',{url})
  let afterSwitch;controller(dir,m=>afterSwitch=m).status()
  assert.deepEqual(afterSwitch.history,[{url,name:defaultLabel.display}])
  assert.equal(afterSwitch.bound,false)
  await cmd('removeHistory',{url})
  controller(dir,m=>afterSwitch=m).status();assert.deepEqual(afterSwitch.history,[])
  await connect()
  await cmd('forget',{url});assert.equal(states.at(-1),'offline')
  assert.ok(existsSync(join(device,'identity.pem')))
  const records=await api('list');assert.equal(records.length,1);assert.equal(records[0].id,d.id)
  await connect()
  const [same,...others]=await api('list')
  assert.equal(others.length,0);assert.equal(same.id,d.id)
  assert.equal(same.name,'工作机');assert.equal(same.note,'保留备注');await check()
  await cmd('disconnect');await api('revoke',{id:d.id})
  const rejected=once(events,'error')
  await cmd('connect',{url});await rejected
  assert.deepEqual(await api('list'),[])
  await cmd('forget')
  await connect()
  assert.notEqual((await api('list'))[0].id,d.id)
  await cmd('disconnect');await cmd('forget')
  assert.ok(!existsSync(join(device,'device.json')))
  assert.ok(existsSync(join(device,'tasks.json')))
})
test('托盘仅恢复活跃会话，保留暂停并限制连续重启',t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'cw-recover-'))
  t.after(()=>{assert.equal(realpathSync(root),root);rmSync(root,{recursive:true})})
  const calls=[],run=(s,time=1)=>recoverTray(root,s,time,a=>calls.push(a))
  assert.equal(run('offline'),false);assert.equal(run(null),false)
  run('paused');run('online');run('retrying');assert.equal(run('online'),false)
  assert.deepEqual(calls,['--paused','--connect-cua','--connect-cua'])
  assert.equal(run('online',120002),true)
})

test('USB 权限：持久化、暂停时热切换、撤权清理失败不恢复授权且无补装',async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'cw-usb-permissions-'))
  const url='wss://one:7576/device',messages=[],calls=[]
  mkdirSync(join(root,'device'));writeFileSync(join(root,'device','device.json'),JSON.stringify({url}))
  t.after(()=>{assert.equal(realpathSync(root),root);rmSync(root,{recursive:true})})
  let failUsbOff=false
  const make=()=>controller(root,m=>messages.push(m),{platform:'win32',prepare:async()=>{},start:async opts=>{
    calls.push({usb:opts.usbEnabled,receive:opts.usbReceiveEnabled})
    opts.ui.paired(opts.manual)
    return {terminate(){},async setUsb(value){if(!value&&failUsbOff)throw Error('cleanup')},async setUsbReceive(){}}
  }})
  let ctl=make()
  const change=(key,value)=>ctl.command({action:'permissions',key,value})
  ctl.status()
  assert.equal(messages.at(-1).usb,false);assert.equal(messages.at(-1).usbReceive,false)
  await ctl.command({type:'usbSetup'});await ctl.command({action:'usbSetup'})
  assert.equal(messages.some(m=>m.type==='usbSetup'),false)
  await ctl.command({action:'connect',url})
  await change('usbReceive',true)
  assert.equal(messages.at(-1).usb,false);assert.equal(messages.at(-1).usbReceive,true)
  await change('usb',true)
  assert.equal(messages.at(-1).usb,true);assert.equal(messages.at(-1).usbReceive,true)
  await ctl.command({action:'pause'});await change('usb',false)
  assert.equal(messages.at(-1).state,'paused');assert.equal(messages.at(-1).usb,false)
  assert.equal(messages.at(-1).usbReceive,true)
  ctl=make();ctl.status()
  assert.equal(messages.at(-1).usb,false);assert.equal(messages.at(-1).usbReceive,true)
  await ctl.command({action:'connect',url})
  assert.deepEqual(calls.at(-1),{usb:false,receive:true})
  await change('usb',true);await change('usbReceive',false)
  await change('usbReceive',true)
  failUsbOff=true
  await assert.rejects(change('usb',false),/已断开连接以保留撤权/)
  assert.equal(messages.at(-1).usb,false);assert.equal(messages.at(-1).usbReceive,true)
  const saved=JSON.parse(readFileSync(join(root,'permissions.json'),'utf8'))
  assert.equal(saved.usb,false);assert.equal(saved.usbReceive,true)
  ctl=make();ctl.status()
  assert.equal(messages.at(-1).usb,false);assert.equal(messages.at(-1).usbReceive,true)
  assert.equal(messages.some(m=>m.type==='usbComponents'||m.type==='usbSetup'||'usbHelper'in m||'usbService'in m),false)
})

test('USB 助手环境变量：win32 启动设备前设置管道，已设置时不覆盖',async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'cw-usb-env-'))
  const saved=process.env.CW_USB_HELPER
  t.after(()=>{if(saved===undefined)delete process.env.CW_USB_HELPER;else process.env.CW_USB_HELPER=saved;assert.equal(realpathSync(root),root);rmSync(root,{recursive:true})})
  delete process.env.CW_USB_HELPER
  const seen=[]
  const ctl=controller(root,()=>{},{platform:'win32',start:async({ui})=>{seen.push(process.env.CW_USB_HELPER);ui.paired('wss://one:7576/device');return {terminate(){}}}})
  await ctl.command({action:'connect',url:'wss://one:7576/device'})
  assert.deepEqual(seen,[USB_HELPER_PIPE])
  process.env.CW_USB_HELPER='\\\\.\\pipe\\Other'
  await ctl.command({action:'disconnect'});await ctl.command({action:'connect',url:'wss://one:7576/device'})
  assert.deepEqual(seen,[USB_HELPER_PIPE,'\\\\.\\pipe\\Other'])
  const foreign=[]
  await controller(root,()=>{},{start:async({ui})=>{foreign.push(process.env.CW_USB_HELPER);ui.paired('wss://one:7576/device');return {terminate(){}}}}).command({action:'connect',url:'wss://one:7576/device'})
  assert.deepEqual(foreign,['\\\\.\\pipe\\Other'])
})
