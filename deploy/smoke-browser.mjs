// Run under Xvfb with an isolated *real* Chromium. No automation port, page driver, or existing profile.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdirSync,readFileSync,writeFileSync,existsSync} from 'node:fs'
import {createServer} from 'node:http'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {sandbox,testApi,until} from './smoke-fixture.mjs'

assert.equal(process.platform,'linux')
const chrome=process.argv[2];assert.ok(chrome&&existsSync(chrome),'Provide an absolute Chromium executable path')
const base=resolve(process.argv[3]||'.'),server=resolve(process.argv[4]||'.')
const {controller}=await import(pathToFileURL(join(base,'clients/windows/tray.mjs')))
const {hub}=await import(pathToFileURL(join(server,'server/hub.mjs')))
const {automaticTLS}=await import(pathToFileURL(join(server,'server/identity.mjs')))
const tmp=sandbox(),root=tmp.dir,ip='127.0.0.1'
process.env.HOME=root;process.env.XDG_CONFIG_HOME=join(root,'config');delete process.env.CHROME_CONFIG_HOME
process.env.CW_FILE_ROOT=join(root,'hub files');mkdirSync(process.env.CW_FILE_ROOT)
process.env.CW_DEVICE_FILE_ROOT=join(root,'device files')
const {tls}=automaticTLS(root,ip),srv=hub(root,tls),dir=join(root,'test client')
const form=Array.from({length:8},(_,i)=>'<div style="height:175px">'+Array.from({length:5},(_,j)=>
  `<label><input type=radio name=q${i} value=${j}>${i}-${j}</label>`).join('')+'</div>').join('')+
  '<textarea></textarea><select><option>1</option><option>2</option></select>'+
  '<input type=password value=mask-me><label><input id=toggle type=checkbox>toggle</label>'+
  '<button id=popup onclick="window.open(\'/other\')">new page</button>'+
  '<a href="/child" target="_blank">test link</a><a href="javascript:void(0)">bad</a>'+
  '<button id=later onclick="setTimeout(()=>enabled.disabled=false,120)">unlock</button>'+
  '<input id=enabled type=checkbox disabled><input id=deny type=checkbox>'+
  '<input id=swapped type=checkbox><output id=counter>clicks:0</output>'+
  '<script>let count=0;deny.onclick=e=>{e.preventDefault();counter.innerText="clicks:"+(++count)};'+
  'swapped.onchange=()=>swapped.replaceWith(swapped.cloneNode(true))</script>'
let popupRequests=0
const site=createServer((req,res)=>{
  if(req.url==='/other')popupRequests++
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'})
  if(req.url==='/files')return res.end('<input type=file hidden multiple><button id=swap>swap</button><div id=old>old</div><output></output>'+
    '<div id=spot style="position:fixed;top:40px;left:40px;width:20px;height:20px"></div><script>'+
    'document.querySelector("input").onchange=async e=>document.querySelector("output").innerText=(await Promise.all([...e.target.files].map(f=>f.text()))).join("|");'+
    'let clicked=false;document.onclick=e=>{if(e.target.id==="swap"){if(clicked){location.hash="done";e.target.innerText="clicked twice";return}clicked=true;old.remove();swap.replaceWith(swap.cloneNode(true))}};'+
    'spot.onclick=e=>spot.innerText="point "+e.clientX+","+e.clientY</script>')
  if(req.url==='/form')return res.end('<title>Form</title>'+form)
  if(req.url!=='/')return res.end('<title>Second</title><h1>第二页</h1>')
  res.end('<title>First</title><label>姓名<input id=who></label><select id=city><option>上海</option><option>杭州</option></select>'+
    '<button onclick="document.querySelector(\'output\').textContent=who.value+city.value">提交</button><output></output>'+
    '<div id=pad style="height:50px" onmousemove="if(event.buttons===1)this.innerText=123">drag</div>'+
    '<button id=moving onmouseenter="this.style.marginLeft=\'180px\'" onclick="this.textContent=Number(this.textContent)+1">0</button>'+
    '<div style="height:1800px">Local test</div><p>完成</p>')
})
let browser,last,status,stopped
const ctl=controller(dir,m=>{
  if(m.type==='activity')queueMicrotask(()=>void ctl.command({action:'painted',id:m.id}))
  if(m.type==='browser')last=m
  if(m.type==='status')status=m
  if(m.type==='error'||m.error)console.error('tray',m.error||m.text)
})
const cmd=(action,opts={})=>ctl.command({action,...opts})
const local=(op,opts={})=>cmd('browser',{op,...opts})
const agent=new Client({name:'CloudWorkBrowserAcceptance',version:'1'})
try{
  for(const s of [srv.web,srv.edge,site]){s.listen(0,ip);await once(s,'listening')}
  const api=testApi('http://'+ip+':'+srv.web.address().port,srv.admin),url='http://'+ip+':'+site.address().port+'/'
  const {password}=await api.post('keys',{action:'create',days:1,maxUses:1,name:'isolated'})
  mkdirSync(join(dir,'device'),{recursive:true,mode:0o700})
  writeFileSync(join(dir,'device','server.pem'),tls.cert)
  await cmd('permissions',{key:'mode',value:'terminal'})
  await cmd('connect',{url:`wss://${ip}:${srv.edge.address().port}/device`,password})
  await until(()=>status?.state==='online','signed pair')
  const {token}=await api.post('client')
  await agent.connect(new StreamableHTTPClientTransport(new URL(api.base+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+token}}}))
  const tools=(await agent.listTools()).tools.map(t=>t.name).filter(n=>n.startsWith('browser_'));assert.equal(tools.length,5)
  const call=(name,args={})=>agent.callTool({name,arguments:args})
  const read=async(name,args)=>{const r=await call(name,args);assert.ok(!r.isError,r.content[0].text);return JSON.parse(r.content[0].text)}
  if(status.dev){
    assert.equal((await read('devices')).length,0,'Dev must start hidden')
    const [d]=await api.post('list');assert(d.dev&&!d.devVisible)
    await api.post('dev-access',{id:d.id,visible:true}) // disposable loopback fixture only
  }
  const [device]=await read('devices');const {id}=device
  const selected=async()=>(await read('select_device',{id})).tools
  assert.ok(!(await selected()).includes('run_steps'))
  const sample=Buffer.alloc(2*1024*1024+123,39)
  writeFileSync(join(process.env.CW_FILE_ROOT,'source.bin'),sample)
  const push={source:'source.bin',target:'报告/test.bin'}
  const sent=await read('file_push',push);assert(sent.verified);assert.equal(sent.size,sample.length)
  assert.deepEqual(readFileSync(join(process.env.CW_DEVICE_FILE_ROOT,push.target)),sample)
  await assert.rejects(()=>call('file_push',push))
  await assert.rejects(()=>call('file_push',{source:'../outside',target:'x'}))
  const pulled=await read('file_pull',{source:push.target,target:'from-device.bin',sha256:sent.sha256})
  assert.equal(pulled.sha256,sent.sha256);assert.deepEqual(readFileSync(join(process.env.CW_FILE_ROOT,pulled.path)),sample)
  console.log('Real signed WSS verified bidirectional delivery, digest and no-clobber: OK')
  const denied=()=>assert.rejects(()=>call('browser_tabs',{action:'list'}))
  await denied();await local('install',{target:'chromium'});assert.equal(last.error,'');assert.equal(last.enabled,false)
  const ext=last.path;assert.ok(ext.startsWith(root+'/'))
  const flags=['--user-data-dir='+join(process.env.XDG_CONFIG_HOME,'chromium'),'--load-extension='+ext,'--disable-extensions-except='+ext,
    '--log-level=3',
    '--disable-gpu','--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-sync',
    '--disable-dev-shm-usage','--disable-breakpad','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',url+'private']
  // Only for sandbox-less CI runners using this disposable loopback-only fixture.
  if(process.env.CW_SMOKE_ISOLATED_CI==='1')flags.unshift('--no-sandbox')
  browser=spawn(chrome,flags,{stdio:['ignore','ignore','inherit'],env:{HOME:root,XDG_CONFIG_HOME:process.env.XDG_CONFIG_HOME,
    PATH:process.env.PATH,DISPLAY:process.env.DISPLAY,XAUTHORITY:process.env.XAUTHORITY,LANG:'C.UTF-8'}})
  stopped=once(browser,'exit')
  await until(()=>{if(browser.exitCode!==null||browser.signalCode)throw Error('Chromium exited');return last.profiles.length},'native hello')
  await denied();await local('enable',{value:true});assert.equal(last.ready,true)
  const available=async()=>(await selected()).includes('browser_act')
  await until(available,'MCP readiness')
  console.log('MCP discovery, signed terminal-only desktop, native host, opt-in: OK')
  const tabs=(action,opts)=>read('browser_tabs',{action,...opts})
  assert.deepEqual((await tabs('list')).tabs,[])
  if(tools.includes('browser_upload')){
    const caps=await read('select_device',{id})
    assert.equal(caps.browserFlowV,1);assert(caps.tools.includes('browser_upload'))
    const empty=await tabs('list');assert.equal(empty.next.action,'open');assert.equal(empty.next.active,false)
    const page=await tabs('open',{url:url+'files'}),tab=page.tab
    const act=(steps,observe=true)=>read('browser_act',{tab,steps,observe})
    const snap=await read('browser_snapshot',{tab})
    const upload=snap.elements.find(e=>e.type==='file'),button=snap.elements.find(e=>e.name==='swap')
    assert(upload.hidden&&upload.multiple)
    const paths=['一号报告.txt','b.txt']
    for(const p of paths)writeFileSync(join(process.env.CW_FILE_ROOT,p),'data-'+p)
    const rejected=await call('browser_upload',{tab,selector:'button',files:paths})
    assert.equal(rejected.isError,true)
    const r=await read('browser_upload',{tab,ref:upload.ref,files:paths})
    assert.equal(r.status,'verified');assert.deepEqual(r.files.map(f=>f.name),paths)
    const check=await act([{action:'wait',text:'data-一号报告.txt|data-b.txt',stableMs:100}],false)
    assert.equal(check.completed,1)
    const current=await act([{action:'click',ref:button.ref},{action:'wait',selector:'#old',gone:true,stableMs:100},{action:'click',ref:button.ref},{action:'wait',fromUrl:url+'files',url:url+'files#done'}])
    assert.match(current.snapshot.text,/clicked twice/)
    const metrics=JSON.parse((await call('browser_screenshot',{tab})).content[0].text)
    const tapped=await act([{action:'click',x:100,y:100,imageWidth:metrics.width*2,imageHeight:metrics.height*2},{action:'wait',text:'point 50,50'}])
    assert.equal(tapped.completed,2)
    await tabs('close',{tab});console.log('Native file binding with bytes, stable route, replaced ref and scaled coordinates: OK')
  }
  const {tab}=await tabs('open',{url});assert.ok(tab>0)
  const snap=()=>read('browser_snapshot',{tab})
  const first=await snap();assert.equal(first.title,'First')
  const find=role=>first.elements.find(e=>e.role===role).ref
  const steps=[{action:'fill',ref:find('input'),text:'云'},{action:'type',selector:'#who',text:'端'},
    {action:'select',ref:find('select'),text:'杭州'},{action:'click',ref:find('button')},{action:'wait',text:'云端杭州'}]
  const result=await read('browser_act',{tab,steps,observe:true});assert.match(result.snapshot.text,/云端杭州/)
  const moved=await read('browser_act',{tab,steps:[{action:'click',selector:'#moving'}],observe:true})
  assert.deepEqual(moved.snapshot.elements.filter(e=>e.role==='button').map(e=>e.name),['提交','1'],'hover shift: one click')
  const stale=await call('browser_act',{tab,steps:[steps[0]]});assert.equal(stale.isError,true)
  await read('browser_act',{tab,steps:[{action:'press',selector:'#who',key:'Tab'},{action:'hover',selector:'#city'},
    {action:'drag',selector:'#pad',toX:80,toY:45},{action:'wait',text:'123'},{action:'scroll',deltaY:300}]})
  const shot=await call('browser_screenshot',{tab});assert.equal(shot.content[1]?.mimeType,'image/jpeg',shot.content[0].text)
  const pixels=Buffer.from(shot.content[1].data,'base64');assert.equal(pixels.readUInt16BE(),0xffd8);assert.ok(pixels.length>1500)
  console.log('Shared group, semantic snapshot, real keyboard/mouse, Unicode form submit, stale refs, JPEG bytes',pixels.length)
  const second=await tabs('open',{url:url+'second'});assert.equal((await tabs('list')).tabs.length,2)
  await tabs('activate',{tab});await tabs('navigate',{tab,url:url+'next'});assert.equal((await snap()).title,'Second')
  await tabs('back',{tab});assert.equal((await snap()).title,'First');await tabs('forward',{tab});await tabs('reload',{tab})
  await tabs('activate',{tab:second.tab})
  const version=JSON.parse((await call('select_device',{id})).content[0].text).browserActionsV
  assert.equal(version,2)
  const act=(steps,observe=false)=>read('browser_act',{tab,steps,observe})
  const fail=async steps=>{
    const result=await call('browser_act',{tab,steps});assert.equal(result.isError,true)
    return JSON.parse(result.content[0].text)
  }
  await tabs('navigate',{tab,url:url+'form'})
  async function runForm(mode,action){
    const before=await snap(),fields=before.elements,radios=fields.filter(e=>e.type==='radio')
    assert.equal(before.visibility,mode==='foreground'?'visible':'hidden');assert.equal(radios.length,40)
    assert(!radios.some(e=>e.checked));assert.equal(fields.find(e=>e.type==='password').hasValue,true)
    assert(!JSON.stringify(before).includes('mask-me'))
    const steps=[...radios.filter((_,i)=>i%5===0).map(e=>({action,ref:e.ref})),
      {action:'fill',ref:fields.find(e=>e.role==='textarea').ref,text:'云端测试'},
      {action:'select',ref:fields.find(e=>e.role==='select').ref,text:'2'}]
    const start=performance.now(),result=await act(steps,true),ms=Math.round(performance.now()-start)
    assert.equal(result.completed,10);assert.equal(result.results.length,10)
    assert.ok(result.results.every((s,i)=>s.status==='verified'&&s.step===i+1&&s.ms>=0))
    const after=result.snapshot.elements
    assert.deepEqual(after.filter(e=>e.type==='radio'&&e.checked).map(e=>e.name),Array.from({length:8},(_,i)=>i+'-0'))
    assert.equal(after.find(e=>e.role==='textarea').value,'云端测试');assert.equal(after.find(e=>e.role==='select').value,'2')
    assert(ms<5000,'regressed to hidden-tab pointer dispatch');console.log(mode,action,ms,'ms, 10/10 verified')
  }
  await runForm('background-load','click')
  await tabs('activate',{tab});await tabs('reload',{tab});await runForm('foreground','click')
  await tabs('reload',{tab});await snap();await tabs('activate',{tab:second.tab});await runForm('background-switch','check')
  const mark={action:'check',selector:'#toggle'}
  const dynamic=await act([mark,mark,{...mark,action:'uncheck'},{action:'click',selector:'#later'},{action:'check',selector:'#enabled',timeoutMs:3400}])
  assert.deepEqual(dynamic.results.map(r=>r.status),['verified','verified','verified','dispatched','verified'])
  const deniedCheck=await fail([mark,{action:'click',selector:'#deny'},{action:'fill',selector:'textarea',text:'not sent'}])
  assert.equal(deniedCheck.completed,1);assert.equal(deniedCheck.failedStep,2)
  assert.deepEqual(deniedCheck.results.map(r=>r.status),['verified','failed'])
  assert(!JSON.stringify(deniedCheck).includes('not sent'))
  const onceOnly=await snap();assert.match(onceOnly.text,/clicks:1/);assert(!onceOnly.text.includes('clicks:2'))
  assert.equal(onceOnly.elements.find(e=>e.role==='textarea').value,'云端测试')
  assert.equal((await fail([{action:'check',selector:'#swapped'}])).failedStep,1)
  await fail([{action:'open_link',selector:'a:last-of-type'}]);assert.equal((await tabs('list')).tabs.length,2)
  const link=(await snap()).elements.find(e=>e.newTab)
  const opened=await act([{action:'open_link',ref:link.ref}]);const child=opened.results[0].tab
  assert.equal(opened.results[0].status,'opened');assert(child!==tab&&child!==second.tab)
  const page=await read('browser_snapshot',{tab:child});assert.equal(page.url,url+'child');assert.equal(page.visibility,'hidden')
  await tabs('release',{tab:child});assert.equal((await call('browser_snapshot',{tab:child})).isError,true)
  await tabs('activate',{tab});await act([{action:'click',selector:'#popup'}])
  await until(()=>popupRequests===1,'one real popup navigation')
  await until(async()=>(await tabs('list')).tabs.some(e=>e.tab===tab&&e.unsharedChild),'popup hint')
  assert.equal((await tabs('list')).tabs.length,2);console.log('Blocked, replaced and late controls; explicit link and unshared popup: OK')
  await tabs('close',{tab:second.tab});await tabs('release',{tab});assert.deepEqual((await tabs('list')).tabs,[])
  assert.equal((await call('browser_snapshot',{tab})).isError,true)
  await cmd('pause');await until(async()=>!(await read('devices'))[0].capabilities.includes('browser'),'pause');await denied()
  await cmd('resume');await until(available,'resume')
  const next=await tabs('open',{url})
  const pending=call('browser_act',{tab:next.tab,steps:[{action:'wait',text:'not present',timeoutMs:8000}]})
  await delay(350);await local('enable',{value:false});assert.equal((await pending).isError,true)
  await denied();await local('enable',{value:true});await until(available,'re-grant')
  await tabs('close',{tab:next.tab})
  // The public catalog intentionally hides offline managed devices with unknown access.
  await cmd('disconnect');await until(async()=>!(await read('devices'))[0]?.online,'client disconnected')
  await cmd('reconnect');await until(async()=>status.state==='online'&&(await read('devices'))[0]?.online,'client reconnected')
  assert.equal((await read('devices'))[0].id,id);await until(available,'extension survived signed reconnect')
  assert.deepEqual((await tabs('list')).tabs,[]);await local('remove');await denied()
  console.log('Multi-tab navigation, unshared denial, pause, in-flight revoke, re-grant and removal: OK')
}finally{
  await cmd('quit');await agent.close()
  if(browser?.pid&&!browser.signalCode&&browser.exitCode===null){browser.kill('SIGTERM');await stopped}
  srv.ws.close();await Promise.all([srv.web,srv.edge,site].map(s=>new Promise(done=>s.close(done))))
  tmp.remove()
}
