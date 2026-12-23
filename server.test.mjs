import test from 'node:test'
import assert from 'node:assert/strict'
import {Script,runInNewContext} from 'node:vm'
import {once} from 'node:events'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Readable} from 'node:stream'
import {autoNamed,tailDirectory} from './server/names.mjs'
import {execFileSync} from 'node:child_process'
import {adminSettings,adminAuth,page} from './server/admin.mjs'
import metadata from './package.json' with {type:'json'}
import {existsSync,mkdtempSync,realpathSync,rmSync,readFileSync} from 'node:fs'
import {hub,settings} from './server/hub.mjs'

test('观看画面忽略黑边，缩放后使用主屏绝对坐标，退出时取消延迟点击',()=>{
  const code=readFileSync(new URL('./server/preview-view.js',import.meta.url),'utf8')
  const {screenPoint,textLine,bindDesktop}=runInNewContext(code.slice(0,code.indexOf('function renderPreview'))+';({screenPoint,textLine,bindDesktop})',
    {performance:{now:(n=>()=>n+=80)(0)},TextEncoder,btoa,clearTimeout,setTimeout})
  const canvas={width:960,height:600,getBoundingClientRect:()=>({left:20,top:30,width:800,height:800}),
    focus(){},addEventListener(){},setPointerCapture(){}}
  const event=(x,y)=>({clientX:x,clientY:y,button:0,isPrimary:true,pointerId:1,preventDefault(){}})
  assert.equal(screenPoint(canvas,event(21,179)),null)
  assert.equal(screenPoint(canvas,event(420,430)),'32768 32768')
  assert.equal(screenPoint(canvas,event(20,180)),'0 0')
  assert.equal(screenPoint(canvas,event(820,680)),'65535 65535')
  assert.equal(textLine('中文'),'text 5Lit5paH');assert.equal(textLine('中'.repeat(31)),undefined)
  const lines=[],reset=bindDesktop(canvas,()=>true,line=>lines.push(line))
  canvas.onpointerdown(event(20,180));canvas.onpointerup(event(820,680))
  canvas.onpointerdown(event(420,430));canvas.onpointerup(event(420,430));reset()
  canvas.onpointerdown(event(411,425));canvas.onpointerup(event(411,425))
  canvas.onpointerdown(event(411,425));canvas.onpointerup(event(411,425))
  assert.equal(lines.length,2);assert.equal(lines[0],'drag 0 0 65535 65535');assert.match(lines[1],/^double /)
  const finger={...event(420,430),pointerType:'touch'}
  canvas.onpointerdown(finger);canvas.onpointermove({...finger,clientY:680});canvas.onpointerup({...finger,clientY:680})
  canvas.onpointerdown(finger);canvas.onpointercancel(finger);canvas.onlostpointercapture(finger)
  assert.deepEqual(lines.slice(2),['touch 0 32768 32768','touch 1 32768 65535','touch 2 32768 65535','touch 0 32768 32768','touch 3 0 0'])
})

test('总览拖拽按设备身份记忆，筛选时保留隐藏位置，删除后不复活旧设备',()=>{
  const code=readFileSync(new URL('./server/index.html',import.meta.url),'utf8')
  const prefs=code.slice(code.indexOf('function remember('),code.indexOf('const detailTabs='))
  const actions=code.slice(code.indexOf('let manual=[]'),code.indexOf('let drag,blockClick'))
  const store=new Map(),localStorage={getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)}
  let show=['a','b','c']
  const select=(...values)=>({value:values[0],options:values.map(value=>({value}))})
  function load(){
    const sort=select('status','manual'),filter=select('all','live')
    const move=runInNewContext(prefs+actions+';moveCard',{sort,filter,localStorage,devices:['a','b','c'].map(id=>({id})),
      fleetRows:{querySelectorAll:()=>show.map(device=>({dataset:{device}}))},renderFleet(){},renderRail(){},railKey:''})
    return {sort,filter,move}
  }
  store.set('cw-sort','invalid');store.set('cw-filter','"unknown"')
  const first=load();assert.equal(first.filter.value,'all');assert.equal(first.sort.value,'status')
  first.move('c','a');assert.deepEqual(JSON.parse(store.get('cw-order')),['c','a','b'])
  store.set('cw-order',JSON.stringify(['removed','c','a','b','c']));show=['c','b']
  const next=load();assert.equal(next.sort.value,'manual');next.move('c','b')
  assert.deepEqual(JSON.parse(store.get('cw-order')),['b','a','c'])
  localStorage.getItem=localStorage.setItem=()=>{throw Error('storage denied')}
  assert.doesNotThrow(()=>load().move('c','b'))
})

test('管理首页页脚显示服务端版本',()=>{
  let html
  page({writeHead(){},end(body){html=body}},'./index.html')
  assert.ok(html.includes(`<footer>v${metadata.version}</footer>`))
  assert.ok(html.includes('function renderMetrics(')&&html.includes('function renderUsb('))
  assert.doesNotMatch(html,/%%VIEW_/)
  assert.match(html,/const startViewer=/);assert.match(html,/function renderPreview\(/)
  assert.doesNotThrow(()=>new Script(html.split('<script type="module">')[1].split('</script>')[0]))
  assert.ok(html.includes("actions.append(btn('观看与控制'"))
  assert.doesNotMatch(html,/\['watch','观看'\]|tab==='watch'/)
  assert.match(html,/id="coverView"/);assert.doesNotMatch(html,/refreshCovers/)
  assert.doesNotMatch(html,/leaveCovers\(\);fleetRows\.replaceChildren|function leaveCovers\(\)\{[^}]*clearCovers/)
  assert.ok(html.includes('parked.get(d.id)')&&!html.includes('clearCovers(true)'))
  assert.ok(html.includes("localStorage.setItem('cw-layout',mode)")&&html.includes("btn('',()=>openDevice(id),'host-card')"))
  assert.doesNotMatch(html,/watchRequested|toggle\('wide',.*watch/)
  assert.doesNotMatch(html,/import .+preview\.mjs/)
  let login
  page({writeHead(){},end(body){login=body}},'./login.html','login')
  assert.doesNotMatch(login,/renderMetrics|renderUsb|startViewer|renderPreview/)
})

test('原生服务默认回环；公开设备入口必须有完整 TLS 配置',()=>{
  const s=settings({})
  assert.throws(()=>settings({CW_DEVICE_BIND:'0.0.0.0'}),/需要/)
  assert.throws(()=>settings({CW_DEVICE_BIND:'localhost'}),/IPv4/)
  assert.equal(settings({CW_DEVICE_BIND:'100.64.0.1',CW_CERT:'package.json',CW_KEY:'package.json'}).edgeHost,'100.64.0.1')
  assert.equal(s.webHost,'127.0.0.1');assert.equal(s.edgeHost,'127.0.0.1')
  assert.throws(()=>settings({CW_CERT:'a'}),/CW_KEY/)
  assert.throws(()=>settings({CW_KEY:'a'}),/CW_CERT/)
  assert.throws(()=>settings({CW_PUBLIC_URL:'wss://example.org:7576/device'}),/需要/)
  assert.equal(settings({CW_WEB_PORT:'8000',CW_DEVICE_PORT:'8001'}).edgeHost,'127.0.0.1')
  assert.equal(settings({CW_WEB_PORT:'17575'}).webPort,17575)
  assert.throws(()=>settings({CW_DEVICE_PORT:'7575'}),/端口/)
  assert.throws(()=>settings({CW_WEB_PORT:'0'}),/端口/)
})

test('两侧运行时的本地依赖保持单向，客户不引用服务端，服务端不引用设备',()=>{
  function visit(url,exclude,seen=new Set()){
    if(seen.has(url.href))return
    seen.add(url.href)
    assert.doesNotMatch(url.pathname,exclude)
    const code=readFileSync(url,'utf8')
    for(const [,file] of code.matchAll(/from ['"](\.[^'"]+)['"]/g)) visit(new URL(file,url),exclude,seen)
  }
  for(const f of ['tray','desktop-check']) visit(new URL('./clients/windows/'+f+'.mjs',import.meta.url),/\/server\//)
  visit(new URL('./server/hub.mjs',import.meta.url),/\/(clients|client-core)\//)
})
test('服务器名称：仅管理员能修改、重启持久、无效名称不覆盖原值',async t=>{
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'cw-name-'))
  const app=hub(dir)
  t.after(()=>{app.ws.close();app.web.close();assert.equal(realpathSync(dir),dir);rmSync(dir,{recursive:true})})
  app.web.listen(0,'127.0.0.1');await once(app.web,'listening')
  const request=(name,key=app.admin)=>fetch('http://127.0.0.1:'+app.web.address().port+'/server-name',
    {method:'POST',headers:{'X-CloudWork':key},body:JSON.stringify({name})})
  assert.equal((await request('书房','invalid')).status,403)
  assert.equal((await request('书房')).status,200)
  for(const bad of [' ','a'.repeat(41),'a\nb','x\u202E',{}])assert.equal((await request(bad)).status,400)
  const reopened=hub(dir);assert.equal(reopened.getName(),'书房');reopened.ws.close()
  assert.equal((await request('')).status,200);assert.equal(app.getName(),'')
})
test('服务器本机 USB 开关持久化，旧 CW_USB 默认保留且无助手不宣称可用',async t=>{
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'cw-usb-settings-'))
  const previous=process.env.CW_USB,helper=process.env.CW_USB_HELPER
  process.env.CW_USB='1';delete process.env.CW_USB_HELPER
  const app=hub(dir)
  t.after(()=>{app.ws.close();app.web.close();if(previous===undefined)delete process.env.CW_USB;else process.env.CW_USB=previous;if(helper===undefined)delete process.env.CW_USB_HELPER;else process.env.CW_USB_HELPER=helper
    assert.equal(realpathSync(dir),dir);rmSync(dir,{recursive:true})})
  app.web.listen(0,'127.0.0.1');await once(app.web,'listening')
  const post=(url,data={},key=app.admin)=>fetch('http://127.0.0.1:'+app.web.address().port+url,{method:'POST',headers:{'X-CloudWork':key},body:JSON.stringify(data)})
  assert.equal((await post('/usbip-status')).status,404)
  const initial=await (await post('/usb')).json();assert.equal(initial.enabled,true);assert.equal(initial.receive,false);assert.equal(initial.available,false);assert.equal(initial.descriptor.enabled,false);assert.equal(initial.descriptor.canImport,false);assert.equal(initial.descriptor.canExport,false)
  assert.equal((await post('/usb',{key:'receive',value:true},'invalid')).status,403)
  const enabled=await (await post('/usb',{key:'enabled',value:false})).json();assert.equal(enabled.enabled,false);assert.equal(enabled.receive,false)
  const receive=await (await post('/usb',{key:'receive',value:true})).json();assert.equal(receive.receive,true)
  app.ws.close();app.web.close()
  const reopened=hub(dir);t.after(()=>{reopened.ws.close();reopened.web.close()})
  reopened.web.listen(0,'127.0.0.1');await once(reopened.web,'listening')
  const persisted=await (await fetch('http://127.0.0.1:'+reopened.web.address().port+'/usb',{method:'POST',headers:{'X-CloudWork':reopened.admin},body:'{}'})).json()
  assert.equal(persisted.enabled,false);assert.equal(persisted.receive,true);assert.equal(persisted.descriptor.enabled,false)
})
test('Tailnet 管理：初始化、鉴权、跨站防护、持久登录、改密撤销、退出与过期',async t=>{
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'cw-remote-'))
  t.after(()=>{assert.equal(realpathSync(dir),dir);rmSync(dir,{recursive:true})})
  let time=0
  const config={bind:'100.64.0.20',port:7577,dns:'desk.example.test',alias:'desk'},host='100.64.0.20:7577'
  const open=()=>adminAuth(dir,config,()=>time,(res,data,status=200)=>{res.status=status})
  let auth=open()
  async function post(url,data={},cookie='',extra={},ip='100.64.0.16'){
    const req=Object.assign(Readable.from([JSON.stringify(data)]),{url,method:'POST',socket:{remoteAddress:ip},
      headers:{host,origin:'https://'+host,'x-cloudwork':'panel',cookie,...extra}})
    const res={setHeader(k,v){if(k==='Set-Cookie')this.cookie=v}}
    await auth(req,res,()=>{res.status=200});return res
  }
  const password='123456',newPass='654321'
  assert.ok(!existsSync(join(dir,'admin-setup.code')))
  assert.equal((await post('/list')).status,401)
  assert.equal((await post('/setup',{password:'12345'})).status,400)
  assert.equal((await post('/setup',{password},'',{},'192.168.1.5')).status,403)
  const first=await post('/setup',{password});assert.equal(first.status,200)
  assert.match(first.cookie,/Secure; HttpOnly; SameSite=Strict; Max-Age=2592000/)
  const a=first.cookie.split(';')[0]
  assert.ok(!existsSync(join(dir,'admin-setup.code')))
  assert.equal((await post('/setup',{password})).status,403)
  auth=open();assert.equal((await post('/list',{},a)).status,200)
  assert.equal((await post('/mcp',{},a)).status,404)
  for(const host of ['desk:7577','desk.example.test:7577'])
    assert.equal((await post('/list',{},a,{host,origin:'https://'+host})).status,200)
  for(const host of ['desk:7577','desk.example.test:7577','desk.evil:7577','desk:7576'])
    assert.equal((await post('/list',{},a,{host})).status,403)
  for(const host of ['desk.evil:7577','desk:7576','desk-other:7577'])
    assert.equal((await post('/list',{},a,{host,origin:'https://'+host})).status,403)
  for(const header of [{host:'invalid'},{origin:'https://example.org'},{'x-cloudwork':''}])
    assert.equal((await post('/list',{},a,header)).status,403)
  assert.equal((await post('/login',{password:newPass})).status,401)
  const b=(await post('/login',{password})).cookie.split(';')[0]
  const c=(await post('/password',{current:password,password:newPass},b)).cookie.split(';')[0]
  for(const old of [a,b])assert.equal((await post('/list',{},old)).status,401)
  assert.equal((await post('/list',{},c)).status,200)
  await post('/logout',{},c);assert.equal((await post('/list',{},c)).status,401)
  const d=(await post('/login',{password:newPass})).cookie.split(';')[0]
  time+=30*86400000;assert.equal((await post('/list',{},d)).status,401)
  for(let i=0;i<6;i++)assert.equal((await post('/login',{password})).status,401)
  assert.equal((await post('/login',{password})).status,429)
  assert.throws(()=>settings({CW_ADMIN_BIND:'0.0.0.0'}),/Tailnet/)
  assert.throws(()=>settings({CW_ADMIN_BIND:'100.64.0.20'}),/TLS/)
})
test('尾网按连接地址识别两端，尊重别名，回退主机名且不查询普通局域网',async()=>{
  let count=0
  const lookup=tailDirectory(async()=>{count++;return {stdout:JSON.stringify({
    Self:{DNSName:'studio.example.net.',HostName:'linux',TailscaleIPs:['100.64.0.20']},
    Peer:{a:{DNSName:'desk.example.net.',HostName:'win',TailscaleIPs:['100.64.0.16']},b:{HostName:'fallback',TailscaleIPs:['100.64.0.17']}}
  })}})
  assert.deepEqual(await lookup('192.168.1.1','192.168.1.2'),{});assert.equal(count,0)
  assert.deepEqual(await lookup('100.64.0.20','100.64.0.16'),{server:'studio',device:'desk'})
  assert.equal((await lookup('100.64.0.20','100.64.0.17')).device,'fallback');assert.equal(count,1)
  const record=autoNamed({name:'win'},'win','desk');assert.equal(record.name,'desk')
  assert.equal(autoNamed(record,'win').name,'win')
  assert.equal(autoNamed({name:'办公室'},'win','desk').name,'办公室')
  assert.equal(autoNamed({name:'win',manualName:true},'win','desk').name,'win')
  const missing=tailDirectory(async()=>{throw Error()});assert.deepEqual(await missing('100.64.0.20','100.64.0.16'),{})
})
test('管理短名只从已配置完整域名及证书显式 SAN 派生',()=>{
  const env={CW_ADMIN_BIND:'100.64.0.20',CW_ADMIN_DNS:'Desk.Example.Test.'}
  const config=extra=>adminSettings(env,{cert:execFileSync('openssl',[
    'req','-x509','-newkey','ed25519','-nodes','-keyout','/dev/null','-subj','/CN=desk',
    '-addext','subjectAltName=DNS:desk.example.test,IP:100.64.0.20'+extra
  ],{stdio:['ignore','pipe','pipe']})},[])
  assert.equal(config(',DNS:desk').alias,'desk')
  assert.equal(config('').alias,undefined)
  assert.equal(config(',DNS:elsewhere').alias,undefined)
  assert.throws(()=>adminSettings({...env,CW_ADMIN_CERT:'only'}, {},[]),/必须同时设置/)
})
