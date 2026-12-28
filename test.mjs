import {credential,introduce,identity,pub} from './pair-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {once,EventEmitter} from 'node:events'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,readFileSync,writeFileSync,rmSync,existsSync} from 'node:fs'
import {createServer} from 'node:http'
import {sessionRouter} from './server/sessions.mjs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import WebSocket from 'ws'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {hub} from './server/hub.mjs'
import {startDevice,deviceEndpoint,connectDriver,attach,combine,chooseAddress} from './packages/client-core/device.mjs'
import {projectTasks} from './packages/client-core/tasks.mjs'
import {allowed,validate} from './packages/protocol/policy.mjs'
import {exercise,auditedExercise} from './clients/windows/desktop-lab.mjs'

test('正常重启交接两个 MCP 会话：首轮连续调用、无选机继承、无重放、删除和过期',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'cloudwork-restart-'))
  const checkpoint=join(dir,'restart.json')
  let time=Date.now(),calls=0,router
  const key='fixture-only-secret',id='fixture-device'
  const peer={enabled:true,tools:[{name:'list_windows'}],call(){calls++;return {content:[]}}}
  function start(){
    router=sessionRouter({list:()=>[{id}],live:new Map([[id,peer]]),authorized:k=>k===key,checkpoint,clientKey:key,now:()=>time})
  }
  start()
  const web=createServer((req,res)=>router.route(req,res,key))
  const clients=[]
  t.after(async()=>{
    for(const c of clients)await c.close()
    router.clear();web.close();web.closeAllConnections()
    rmSync(dir,{recursive:true,force:true})
  })
  web.listen(0,'127.0.0.1');await once(web,'listening')
  const url=new URL('http://127.0.0.1:'+web.address().port+'/mcp')
  async function connect(){
    const c=new Client({name:'restart-test',version:'1'})
    clients.push(c);await c.connect(new StreamableHTTPClientTransport(url));return c
  }
  const a=await connect(),b=await connect()
  const select=c=>c.callTool({name:'select_device',arguments:{id}})
  const read=c=>c.callTool({name:'list_windows',arguments:{}})
  const devices=async c=>JSON.parse((await c.callTool({name:'devices',arguments:{}})).content[0].text)
  await select(a);await read(a)
  const sid=a.transport.sessionId
  router.shutdown()
  const saved=readFileSync(checkpoint,'utf8')
  for(const value of [key,sid,b.transport.sessionId,id,'list_windows'])assert.ok(!saved.includes(value))
  start()
  assert.equal(existsSync(checkpoint),false)
  assert.deepEqual(await devices(a),[{id,selected:false}])
  await assert.rejects(read(a),/select_device/)
  assert.equal(calls,1)
  await select(a);await read(a)
  assert.equal(calls,2);assert.equal(a.transport.sessionId,sid)
  assert.equal((await devices(b))[0].selected,false)
  assert.ok((await a.listTools()).tools.some(t=>t.name==='devices'))
  assert.equal(JSON.parse(saved).length,2)
  await b.transport.terminateSession()
  time+=29*60000;router.shutdown()
  assert.equal(JSON.parse(readFileSync(checkpoint,'utf8')).length,1)
  start();time+=2*60000
  await assert.rejects(devices(a),{code:404})
  assert.equal(calls,2)
})

test('退出审计区分既有终端和同进程新增空窗，不尝试关闭用户窗口',async()=>{
  let snapshots=0
  const result=await auditedExercise(async name=>{
    if(name==='ssh_exec')return {content:[{text:JSON.stringify({exitCode:0,stdout:'["WindowsTerminal.exe:15"]'})}]}
    if(name==='list_windows')return {structuredContent:{windows:Array.from({length:++snapshots},(_,i)=>({pid:15,window_id:i+1}))}}
    assert.equal(name,'get_guide')
    throw Error('offline')
  },{},true)
  assert.equal(result.ok,false)
  assert.deepEqual(result.residual,['Terminal:15:2'])
})

test('长输入仅扩展 CUA 批次与验证，边界包含完整参数 JSON',()=>{
  for(const name of ['verify_state','run_steps','launch_app']){
    const args={steps:[{type_text:{text:''}}]}
    const cap=name==='launch_app'?8192:65536
    args.steps[0].type_text.text='测'.repeat(cap-JSON.stringify(args).length)
    assert.equal(validate({name,arguments:args}),true)
    args.steps[0].type_text.text+='x'
    assert.equal(validate({name,arguments:args}),false)
  }
})

test('超限 UTF-8 响应只返回错误，后续请求仍可用',async()=>{
  const socket=new EventEmitter(),frames=[]
  socket.readyState=WebSocket.OPEN
  socket.send=s=>frames.push(JSON.parse(s))
  socket.terminate=()=>assert.fail('不应断开')
  let calls=0
  attach(socket,{tools:[{name:'get_window_state'}],client:{callTool:async()=>({content:[{type:'text',text:++calls===1?'测'.repeat(4194304):'ok'}]})}}, {},()=>true,()=>{})
  const receive=msg=>socket.listeners('message')[0](JSON.stringify(msg),false)
  await receive({paired:'test'})
  for(const key of ['a','b'])await receive({key,params:{name:'get_window_state',arguments:{}}})
  assert.equal(frames[0].result.isError,true)
  assert.match(frames[0].result.content[0].text,/勿重放/)
  assert.equal(frames[1].result.content[0].text,'ok')
  assert.equal(calls,2)
})

test('实机任务：传输异常也记录一次调用，不自动重放',async()=>{
  const result=await exercise(async()=>{throw Error('offline')})
  assert.equal(result.ok,false)
  assert.equal(result.calls,1)
  assert.equal(result.timings[0][0],'get_guide')
})

test('实机任务：未找到正确窗口、状态未知都不继续写入；请求符合固定协议',async()=>{
  for(const match of [false,true]){
    const calls=[]
    let title
    const result=await exercise(async(name,args)=>{
      assert.ok(validate({name,arguments:args}))
      calls.push(name)
      if(name==='launch_app'){
        assert.equal(args.path,'C:\\lab\\CloudWorkProbe.exe')
        title='CW-Lab-'+args.additional_arguments[0]
        return {structuredContent:{pid:25}}
      }
      if(name==='list_windows')return {structuredContent:{windows:[{pid:25,title,window_id:match?42:0},{pid:25,title:title+' guard',window_id:43}]}}
      if(args.window_id)assert.ok(args.window_id===42||(name==='bring_to_front'&&args.window_id===43))
      return {content:[{type:'image'}],structuredContent:{tree_markdown:'CloudWorkProbe',landed_on_target:true,status:'unknown'}}
    },{probe:'C:\\lab\\CloudWorkProbe.exe'})
    assert.equal(result.ok,false)
    assert.equal(calls.at(-1),match?'verify_state':'list_windows')
    assert.ok(!calls.includes('invoke_menu'))
  }
})


test('桌面工具：固定目录与协议一致，后台不放行全屏、启动、激活、布局或前台菜单',()=>{
  const catalog=JSON.parse(readFileSync(new URL('./server/cua-0.59.3.json',import.meta.url)))
  assert.deepEqual(catalog.map(t=>t.name),[...allowed])
  const calls=[];let front=false
  const driver={tools:catalog,client:{callTool:p=>{calls.push(p);return p}}}
  const device=combine({tools:[]},driver,()=>front)
  const run=(name,args={})=>device.client.callTool({name,arguments:args})
  for(const name of ['launch_app','bring_to_front','set_window_frame','get_desktop_state']){
    assert.equal(run(name).isError,true)
    assert.equal(device.preview({name,arguments:{}}),null)
    assert.throws(()=>run('run_steps',{steps:[{tool:name}]}))
  }
  assert.equal(run('invoke_menu',{delivery_mode:'foreground'}).isError,true)
  assert.equal(calls.length,0)
  assert.equal(run('invoke_menu',{path:['File']}).arguments.delivery_mode,'background')
  for(const name of ['zoom','verify_state','get_guide'])assert.equal(run(name).name,name)
  front=true
  for(const {name} of catalog){
    const args=name==='run_steps'?{steps:[{wait_for:{text:'test'}}]}:{session:'probe'}
    assert.equal(run(name,args).arguments,args)
  }
  const call={name:'bring_to_front',arguments:{pid:123}}
  assert.equal(device.preview(call),call);front=false
  assert.equal(device.client.callTool(call).isError,true)
})


test('CUA：保留原版独立检查、简写、扁平参数和步骤超时，拒绝歧义与跨范围输入',()=>{
  const calls=[]
  const device=combine({tools:[]},{tools:[{name:'run_steps'}],client:{callTool:p=>calls.push(p)}})
  const run=steps=>device.client.callTool({name:'run_steps',arguments:{steps}})
  const wait_for={text:'准备'},expect=[{text:'完成'}]
  const click={role:'button',name:'保存'}
  run([{wait_for},{click,timeout_ms:750,expect},{tool:'type_text',text:'内容',wait_for},{expect:expect[0]}])
  assert.deepEqual(calls[0].arguments.steps,[{wait_for},
    {tool:'click',args:{...click,delivery_mode:'background'},timeout_ms:750,expect},
    {tool:'type_text',args:{text:'内容',delivery_mode:'background'},wait_for},{expect}])
  for(const bad of [{click:{delivery_mode:'foreground'}},{tool:'hotkey',scope:'desktop'},
    {wait_for:{scope:'desktop'}},{expect:[{target:'desktop'}]}])assert.equal(run([{click},bad]).isError,true)
  for(const bad of [{},{expect:[]},{expect:[null]},{click,scroll:{}},{tool:'click',args:{},x:1},
    {click,tool:'click'},{tool:'run_script'},{run_script:{}},{wait_for,run_script:{}},{click,timeout_ms:10001}])
    assert.throws(()=>run([{click},bad]))
  assert.equal(calls.length,1)
})

test('CUA：后台逐层收紧、危险批次不部分执行，完整模式保留原请求',async()=>{
  const calls=[];let foreground=false
  const driver={tools:[{name:'run_steps'},{name:'get_window_state'}],client:{callTool:p=>calls.push(p)}}
  const device=combine({tools:[]},driver,()=>foreground)
  const run=args=>device.client.callTool({name:'run_steps',arguments:args})
  const click={tool:'click',args:{x:10,y:12}}
  const batch={window_id:54,foreground_fallback:true,steps:[click,{tool:'type_text',args:{text:'abc',foreground_fallback:true}},{tool:'get_window_state'}],observe:{}}
  run(batch)
  const sent=calls[0].arguments
  assert.equal(sent.delivery_mode,'background');assert.equal(sent.foreground_fallback,false)
  assert.deepEqual(sent.steps[0].args,{x:10,y:12,delivery_mode:'background'})
  assert.deepEqual(sent.steps[1].args,{text:'abc',delivery_mode:'background'})
  assert.deepEqual(sent.steps[2].args,{})
  assert.equal(click.args.delivery_mode,undefined)
  for(const unsafe of [{delivery_mode:'FOREGROUND'},{scope:'desktop'},{target:{kind:'desktop'}},{scope:'DESKTOP'}]){
    assert.equal(run({...batch,...unsafe}).isError,true)
    assert.equal(run({steps:[click,{tool:'hotkey',args:unsafe}]}).isError,true)
  }
  assert.equal(run({steps:[{tool:'move_cursor',args:{scope:'desktop'}}]}).isError,true)
  assert.equal(calls.length,1)
  foreground=true
  const full={...batch,delivery_mode:'foreground'};run(full);assert.equal(calls[1].arguments,full)
  const step={click:{window_id:42,delivery_mode:'foreground'}}
  const preview=device.preview({name:'run_steps',arguments:{steps:[step]}})
  assert.deepEqual(preview.arguments.steps[0],{tool:'click',args:step.click})
  foreground=false;assert.equal(run(full).isError,true)
  device.client.callTool({name:'get_window_state',arguments:{window_id:54}});assert.equal(calls.length,3)
  assert.throws(()=>combine({tools:[]},null).client.callTool({name:'get_window_state',arguments:{}}))
})

test('首次选择与重连都限定服务器地址',async()=>{
  const url='wss://example.org:7576/device'
  assert.equal((await chooseAddress(null,null,async()=>'1',async()=>[url])).href,url)
  assert.equal((await chooseAddress({url})).href,url)
  await assert.rejects(chooseAddress({url},'wss://example.net:7576/device'))
  await assert.rejects(chooseAddress(null,'ws://example.net:7576/device'))
})

test('隔离配对、同名设备、持久连接、整批透传、拒绝和撤销',{timeout:15000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'cloudwork-test-'))
  const pem=execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout','-','-out','-'],{encoding:'utf8',stdio:['ignore','pipe','pipe']})
  const cert=pem.slice(pem.indexOf('-----BEGIN CERTIFICATE'))
  const bundle=join(dir,'public.pem'),local=join(dir,'local.pem')
  execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1','-subj','/CN=studio.example.net','-addext','subjectAltName=IP:100.64.0.20,DNS:studio.example.net','-keyout',process.platform==='win32'?'NUL':'/dev/null','-out',bundle],{stdio:'ignore'})
  const endpoint=host=>deviceEndpoint(new URL('wss://'+host+':7576/device'),local,bundle)
  assert.equal(endpoint('studio').endpoint.href,'wss://studio.example.net:7576/device')
  for(const host of ['studio','studio.example.net','100.64.0.20'])assert.deepEqual(endpoint(host).ca,readFileSync(bundle))
  assert.equal(endpoint('other').ca,undefined);assert.equal(endpoint('studio.fake.net').ca,undefined)
  writeFileSync(local,cert);assert.equal(endpoint('studio').ca.toString(),cert)
  const h=hub(dir,{key:pem,cert})
  const clients=[],drivers=[],sockets=[]
  t.after(async()=>{
    for(const s of sockets)s.terminate()
    for(const c of [...clients,...drivers])await c.close()
    h.ws.close();h.web.close();h.edge.close()
  })
  for(const s of [h.web,h.edge]){s.listen(0,'127.0.0.1');await once(s,'listening')}
  const base='http://127.0.0.1:'+h.web.address().port
  const edge='wss://127.0.0.1:'+h.edge.address().port+'/device'
  const post=(path,obj={},admin=h.admin)=>fetch(base+'/'+path,{method:'POST',headers:{'x-cloudwork':admin},body:JSON.stringify(obj)})
  const api=async(path,obj)=>(await post(path,obj)).json()
  assert.equal((await post('list',{},'bad')).status,403)
  assert.equal((await post('invite')).status,404)
  const page=await (await fetch(base)).text()
  assert.match(page,/远程访问/);assert.match(page,/USB/)
  assert.doesNotMatch(page,/\/invite/)
  let active=true
  const tokens=new Map(),identities=new Map(),password=await credential(api)
  // Simulate a public peer on the TLS socket itself, not with a trusted forwarding header.
  h.ws.on('connection',(_,req)=>Object.defineProperty(req.socket,'remoteAddress',{value:'203.0.113.7'}))
  async function pair(label,local){
    const d=local||await connectDriver(new StdioClientTransport({command:process.execPath,args:['fixture.mjs',label]}))
    if(!local)drivers.push(d.client)
    const socket=new WebSocket(edge,{ca:cert});sockets.push(socket)
    return new Promise(resolve=>{
      socket.once('close',()=>resolve(null))
      if(!identities.has(label))identities.set(label,identity())
      const pair=identities.get(label)
      const credentials={publicKey:pub(pair),...tokens.has(label)?{token:tokens.get(label)}:{enroll:true,password}}
      attach(socket,d,{name:'同名',...credentials},()=>{
        if(active==='disconnect') socket.terminate()
        return active===true
      },(id,issued)=>{if(issued)tokens.set(label,issued);resolve(id)},undefined,pair.privateKey)
    })
  }
  const a=await pair('A');assert.ok(a)
  const b=await pair('B');assert.ok(b);assert.notEqual(a,b)
  assert.match(tokens.get('A'),/^[\w-]{32}$/);assert.notEqual(tokens.get('A'),tokens.get('B'))
  for(const hello of [{token:'X'.repeat(32),invite:'obsolete'},{enroll:true,token:tokens.get('A')}]){
    const rejected=new WebSocket(edge,{ca:cert});await once(rejected,'open')
    rejected.send(JSON.stringify({...hello,tools:[]}));await once(rejected,'close')
  }
  await api('edit',{id:a,name:'同名',note:'Zepp'})
  const health=(await api('list'))[0].health
  assert.match(health.version,/^\d+\.\d+\.\d+$/)
  assert.ok(health.connectedSeconds>=0&&health.heartbeatSeconds>=0)
  assert.deepEqual((await api('list')).map(x=>x.note),['Zepp',''])
  assert.ok(!readFileSync(join(dir,'devices.json'),'utf8').includes(tokens.get('A')))
  async function connect(id,shared){
    const token=shared||(await api('grant',{id})).token
    const client=new Client({name:'test',version:'1'});clients.push(client)
    await client.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+token}}}))
    return client
  }
  const A=await connect(a), B=await connect(b)
  assert.deepEqual((await A.listTools()).tools.map(t=>t.name),['run_steps','get_window_state'])
  const args={steps:[{tool:'click',args:{}},{tool:'scroll',args:{}}],observe:{}}
  const run=c=>c.callTool({name:'run_steps',arguments:args})
  const receipt=async c=>JSON.parse((await run(c)).content[0].text)
  await assert.rejects(A.callTool({name:'click',arguments:{}}))
  await assert.rejects(A.callTool({name:'run_steps',arguments:{steps:[{tool:'run_script'}]}}))
  assert.deepEqual(await receipt(A),{device:'A',count:1,args})
  active=false;assert.ok((await run(B)).isError);active=true
  assert.equal((await receipt(A)).count,2)
  const shared=(await api('client')).token
  const one=await connect(null,shared), two=await connect(null,shared)
  // A live session has no server-initiated messages. There must be no stream to break on restart.
  const headers={authorization:'Bearer '+shared,accept:'text/event-stream'}
  assert.ok(one.transport.sessionId)
  for(const sid of [one.transport.sessionId,undefined]){
    const response=await fetch(base+'/mcp',{headers:sid?{...headers,'mcp-session-id':sid}:headers,signal:AbortSignal.timeout(2000)})
    await response.body?.cancel()
    assert.equal(response.status,405)
    assert.equal(response.headers.get('allow'),'POST, DELETE')
  }
  assert.equal((await fetch(base+'/mcp',{headers:{...headers,'mcp-session-id':'expired'}})).status,404)
  assert.equal((await fetch(base+'/mcp',{headers:{accept:'text/event-stream'}})).status,401)
  const expired=await fetch(base+'/mcp',{method:'POST',headers:{authorization:'Bearer '+shared,'mcp-session-id':'expired'},body:'{}'})
  assert.equal(expired.status,404)
  assert.match((await expired.json()).error.message,/initialize.*select_device/)
  const select=(client,id)=>client.callTool({name:'select_device',arguments:{id}})
  const names=async client=>(await client.listTools()).tools.map(t=>t.name)
  const common=['devices','select_device','request_access','usb_devices','usb_move','usb_release',
    ...allowed,'ssh_exec','project_task','browser_tabs','browser_snapshot','browser_act','browser_screenshot','file_push','file_pull','browser_upload']
  assert.deepEqual(await names(one),common)
  await assert.rejects(run(one))
  const inventory=JSON.parse((await one.callTool({name:'devices',arguments:{}})).content[0].text)
  assert.ok(inventory.every(d=>!('health' in d)))
  assert.deepEqual(inventory.map(d=>d.id),[a,b])
  assert.equal(inventory[0].note,'Zepp')
  const before=(await one.listTools()).tools
  assert.equal(one.getServerCapabilities().tools.listChanged,undefined)
  await select(one,a);await select(two,b)
  assert.deepEqual((await one.listTools()).tools,before)
  assert.equal((await receipt(one)).device,'A')
  assert.equal((await receipt(two)).device,'B')
  await assert.rejects(select(one,'missing'));await assert.rejects(run(one))
  await select(one,a)
  const checks={steps:[{wait_for:{text:'ready'}},{expect:[{text:'done'}]}]}
  for(const c of [one,A])assert.deepEqual(JSON.parse((await c.callTool({name:'run_steps',arguments:checks})).content[0].text).args,checks)
  const large={steps:[{type_text:{text:'中文'.repeat(5000)}}]}
  assert.deepEqual(JSON.parse((await one.callTool({name:'run_steps',arguments:large})).content[0].text).args,large)
  await api('revoke',{id:a});await assert.rejects(A.listTools())
  await assert.rejects(run(one))
  assert.equal(await pair('A'),null)
  assert.deepEqual(await receipt(B),{device:'B',count:2,args})
  active='disconnect'
  const lost=await run(B)
  assert.ok(lost.isError);assert.match(lost.content[0].text,/未知/)
  active=true;assert.equal(await pair('B'),b)
  assert.deepEqual(await receipt(B),{device:'B',count:1,args})
  const rotated=await connect(b)
  await assert.rejects(B.listTools())
  assert.equal((await receipt(rotated)).count,2)
  // The same paired identity recovered on a new connection.
  assert.equal((await receipt(two)).device,'B')
  assert.deepEqual((await two.listTools()).tools,before)
  // A pre-checks endpoint must never see a batch that would terminate its socket.
  const legacy=new WebSocket(edge,{ca:cert});sockets.push(legacy);await once(legacy,'open')
  const old=await introduce(legacy,{name:'legacy',password,enroll:true,tools:[{name:'run_steps',inputSchema:{type:'object'}}]})
  await select(one,old.paired)
  await assert.rejects(one.callTool({name:'run_steps',arguments:checks}),/需升级/)
  await assert.rejects(one.callTool({name:'run_steps',arguments:large}),/8192/)
  const next=once(legacy,'message')
  const reply=one.callTool({name:'run_steps',arguments:{steps:[{click:{x:12}}]}})
  const wire=JSON.parse((await next)[0])
  assert.deepEqual(wire.params.arguments.steps,[{tool:'click',args:{x:12}}])
  legacy.send(JSON.stringify({key:wire.key,result:{content:[]}}));await reply
  const tasks=projectTasks(dir)
  assert.equal(combine(tasks,null).tools.length,0)
  writeFileSync(join(dir,'tasks.json'),JSON.stringify({version:{program:process.execPath,args:['--version'],cwd:dir}}))
  const onlyTasks=combine(projectTasks(dir),null)
  const taskId=await pair('D',onlyTasks)
  const chosen=JSON.parse((await select(one,taskId)).content[0].text)
  assert.deepEqual(chosen.tasks.names,['version'])
  assert.ok(!chosen.tools.includes('run_steps'))
  assert.deepEqual((await one.listTools()).tools,before)
  await assert.rejects(run(one))
  const task={name:'project_task',arguments:{task:'version'}}
  const result=JSON.parse((await one.callTool(task)).content[0].text)
  assert.equal(result.stdout.trim(),process.version)
  assert.equal(result.exitCode,0)
  await assert.rejects(one.callTool({...task,arguments:{task:'version',args:['not-allowed']}}))
  // Hold a synthetic task while an independent batch completes on the same device.
  const started=Promise.withResolvers(), release=Promise.withResolvers()
  const mixed=combine({tools:onlyTasks.tools,callTool:async p=>{
    started.resolve();await release.promise;return onlyTasks.client.callTool(p)
  }},{tools:[{name:'run_steps',inputSchema:{type:'object'}}],client:{
    callTool:async()=>({content:[{type:'text',text:'batch'}]})
  }})
  const m=await pair('M',mixed)
  await select(one,m)
  const bound=await connect(m)
  const access=(key,value)=>api('access',{id:m,key,value})
  assert.equal((await post('access',{id:m,key:'master',value:false},'bad')).status,403)
  for(const [key,value] of [['cua',0],['__proto__',true],['unknown',true],['tasks',true],['ssh',false],['foreground',true]])
    assert.equal((await post('access',{id:m,key,value})).status,400)
  assert.deepEqual((await access('cua',false)).capabilities,['tasks'])
  assert.deepEqual(await names(bound),['project_task'])
  await assert.rejects(run(bound));await assert.rejects(run(one))
  assert.ok((await names(two)).includes('run_steps'))
  assert.deepEqual((await access('usb',true)).access,{master:true,cua:false,usb:true})
  await access('master',false)
  assert.deepEqual(await names(bound),[])
  await assert.rejects(bound.callTool(task));await assert.rejects(one.callTool(task))
  await access('cua',true)
  assert.deepEqual(await names(one),common)
  assert.deepEqual(await names(bound),[]);await assert.rejects(run(bound));await assert.rejects(run(one))
  const visible=JSON.parse((await two.callTool({name:'devices',arguments:{}})).content[0].text)
  assert.ok(!visible.some(d=>d.id===m));await assert.rejects(select(one,m))
  const saved=JSON.parse(readFileSync(join(dir,'devices.json'),'utf8')).find(d=>d.id===m)
  assert.deepEqual(saved.access,{master:false,cua:true,usb:true})
  assert.deepEqual((await access('master',true)).capabilities.sort(),['cua','tasks'])
  assert.deepEqual((await names(bound)).sort(),['project_task','run_steps'])
  await select(one,m)
  const waiting=one.callTool(task)
  await started.promise
  try {
    await assert.rejects(select(one,b))
    await assert.rejects(one.callTool(task))
    assert.equal((await run(one)).content[0].text,'batch')
  } finally {release.resolve()}
  assert.equal(JSON.parse((await waiting).content[0].text).exitCode,0)
  await t.test('OpenSSH：真实 TLS 配对、双令牌、限时、撤权和暂停', {skip:process.platform!=='linux'},async()=>{
    const sshDir=mkdtempSync(join(dir,'ssh-'))
    writeFileSync(join(sshDir,'server.pem'),cert)
    const ready=Promise.withResolvers();let online=true,front=false
    const device=await startDevice({dir:sshDir,password,manual:edge,ui:{
      closed(){ready.reject(Error('配对中断'))},paired:ready.resolve,isActive:()=>online,foregroundAllowed:()=>front
    }})
    sockets.push(device)
    await ready.promise
    const id=(await api('list')).find(d=>d.capabilities.includes('ssh'))?.id
    assert.ok(id)
    const grant=await connect(id)
    const set=(key,value)=>api('access',{id,key,value})
    const run=(command,timeoutMs,client=one)=>client.callTool({name:'ssh_exec',arguments:{command,timeoutMs}})
    await select(one,id)
    assert.ok((await names(one)).includes('ssh_exec'))
    assert.deepEqual(await names(grant),['ssh_exec'])
    // Exercise a real driver transport and both MCP routes over the same signed socket.
    const fixture=join(sshDir,'driver')
    writeFileSync(fixture,`#!/usr/bin/env node\nimport '${new URL('./fixture.mjs',import.meta.url).href}'\n`,{mode:0o700})
    const previous=process.env.CW_DRIVER
    process.env.CW_DRIVER=fixture
    t.after(()=>{if(previous===undefined)delete process.env.CW_DRIVER;else process.env.CW_DRIVER=previous})
    const changeCua=async value=>{
      await device.setCua(value)
      const applied=once(device,'pong');device.ping();await applied
    }
    await changeCua(true)
    assert.deepEqual((await names(grant)).sort(),['get_window_state','run_steps','ssh_exec'])
    const batch=(options={})=>one.callTool({name:'run_steps',arguments:{...args,...options}})
    assert.equal((await batch({delivery_mode:'foreground'})).isError,true)
    const sent=JSON.parse((await batch({foreground_fallback:true})).content[0].text)
    assert.equal(sent.count,1);assert.equal(sent.args.foreground_fallback,false)
    assert.ok(sent.args.steps.every(s=>s.args.delivery_mode==='background'))
    front=true;assert.deepEqual(JSON.parse((await batch({delivery_mode:'foreground'})).content[0].text).args,{...args,delivery_mode:'foreground'})
    await set('cua',false)
    await changeCua(false);await changeCua(true)
    assert.deepEqual(await names(grant),['ssh_exec'])
    await set('cua',true);assert.deepEqual((await one.listTools()).tools,before)
    front=false
    const reply=JSON.parse((await batch({steps:[{wait_for:{text:'ready'}},{click:{name:'保存'}}]})).content[0].text)
    assert.equal(reply.args.steps[1].tool,'click')
    await changeCua(false);await assert.rejects(batch())
    assert.deepEqual(await names(grant),['ssh_exec'])
    assert.equal(JSON.parse((await run('true')).content[0].text).exitCode,0)
    await assert.rejects(run('true',0));await assert.rejects(run('   '))
    const probe=await run("printf '你好'; printf problem >&2; exit 7",5000,grant)
    assert.equal(probe.isError,true)
    assert.deepEqual(JSON.parse(probe.content[0].text),{exitCode:7,stdout:'你好',stderr:'problem',timedOut:false,truncated:false})
    const large=JSON.parse((await run("printf '%40000s' x")).content[0].text)
    assert.equal(large.stdout.length,32768);assert.equal(large.truncated,true)
    const timed=JSON.parse((await run('exec sleep 4',1000)).content[0].text)
    assert.equal(timed.timedOut,true)
    online=false;assert.match((await run('true')).content[0].text,/暂停/);online=true
    const started=once(device,'message')
    const pending=run('exec sleep 5');await started
    await assert.rejects(run('true'))
    await set('master',false);assert.match((await pending).content[0].text,/撤销/)
    await assert.rejects(run('true',5000,grant));await set('master',true)
    assert.deepEqual(await names(grant),['ssh_exec'])
  })
  await t.test('临时协助仅批准后可用真实 SSH，结束即失效且不写身份',{skip:process.platform!=='linux'},async()=>{
    const guest=mkdtempSync(join(dir,'guest-'))
    writeFileSync(join(guest,'server.pem'),cert)
    const code=Promise.withResolvers(),ready=Promise.withResolvers()
    const socket=await startDevice({dir:guest,temporary:true,manual:edge,ui:{
      policy:()=>({master:true,ssh:true,cua:false,foreground:false,usb:false,usbReceive:false}),
      paused:()=>false,waiting:code.resolve,paired:ready.resolve,isActive:()=>true,closed(){}
    }})
    sockets.push(socket)
    const {id}=await api('assist',{pin:await code.promise})
    await ready.promise;await select(one,id)
    const run=()=>one.callTool({name:'ssh_exec',arguments:{command:'printf support'}})
    assert.equal(JSON.parse((await run()).content[0].text).stdout,'support')
    const closed=once(socket,'close');await api('revoke',{id});await closed
    await assert.rejects(run())
    for(const name of ['identity.pem','device.json'])assert.ok(!existsSync(join(guest,name)))
  })
  await api('client')
  await assert.rejects(one.listTools())
  await assert.rejects(two.listTools())
})
