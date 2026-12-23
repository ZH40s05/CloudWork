import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter,once} from 'node:events'
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,realpathSync,rmSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash,randomBytes} from 'node:crypto'
import {WebSocketServer} from 'ws'
import {execFileSync} from 'node:child_process'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {hub} from './server/hub.mjs'
import {attach,startDevice} from './packages/client-core/device.mjs'
import {controller} from './clients/windows/tray.mjs'

test('临时协助遇到旧版等待帧时拒绝显示 PIN，不重连或落盘',{timeout:4000},async t=>{
  const dir=sandbox(t),events=[],failed=Promise.withResolvers()
  const ws=new WebSocketServer({host:'127.0.0.1',port:0})
  await once(ws,'listening')
  const ctl=controller(dir,m=>{events.push(m);if(m.type==='error')failed.resolve(m.text)})
  try{
    ws.on('connection',s=>s.once('message',()=>{
      s.once('message',()=>s.send(JSON.stringify({waiting:true,expiresAt:Date.now()+180000})))
      s.send(JSON.stringify({challenge:randomBytes(24).toString('base64url')}))
    }))
    await ctl.command({action:'connect',url:'ws://127.0.0.1:'+ws.address().port,temporary:true,mode:'terminal'})
    assert.match(await failed.promise,/新版服务器/)
    assert.ok(!events.some(m=>m.pin||m.state==='retrying'))
    assert.deepEqual(readdirSync(join(dir,'device')),[])
  }finally{await ctl.command({action:'quit'});await new Promise(resolve=>ws.close(resolve))}
})

const defaults={master:true,ssh:true,cua:true,foreground:false,usb:false,usbReceive:false}
const state=(dir,file)=>JSON.parse(readFileSync(join(dir,file),'utf8'))
const save=(dir,file,v)=>writeFileSync(join(dir,file),JSON.stringify(v))
function sandbox(t){
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'cw-host-'))
  mkdirSync(join(dir,'device'))
  t.after(()=>{assert.equal(realpathSync(dir),dir);rmSync(dir,{recursive:true})})
  return dir
}
async function loopback(dir,legacy=[],tls){
  const server=join(dir,'hub')
  mkdirSync(server);save(server,'devices.json',legacy)
  const h=hub(server,tls)
  for(const s of [h.web,h.edge]){s.listen(0,'127.0.0.1');await once(s,'listening')}
  const url=(tls?'wss':'ws')+'://127.0.0.1:'+h.edge.address().port+'/device'
  const mcp=new URL('http://127.0.0.1:'+h.web.address().port+'/mcp')
  const events=new EventEmitter(),frames=[]
  h.ws.on('connection',s=>s.on('message',m=>frames.push(JSON.parse(m))))
  // No driver, helper or physical device is used by these protocol tests.
  const ctl=controller(dir,m=>events.emit(m.state??m.type,m),{start:opts=>startDevice({...opts,cua:false})})
  const api=async(path,data={})=>{
    const res=await fetch('http://127.0.0.1:'+h.web.address().port+'/'+path,{method:'POST',headers:{'X-CloudWork':h.admin},body:JSON.stringify(data)})
    assert.equal(res.status,200,path);return res.json()
  }
  async function close(){
    await ctl.command({action:'quit'})
    for(const socket of h.ws.clients)socket.terminate()
    await Promise.all([h.ws,h.edge,h.web].map(s=>new Promise(resolve=>s.close(resolve))))
  }
  return {ctl,url,api,close,events,frames,mcp}
}

test('临时终端：真实 WSS 设备签名、单独接收、SSH 执行和暂停，不保存身份',{skip:process.platform!=='linux',timeout:10000},async t=>{
  const dir=sandbox(t)
  const key=execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1',
    '-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout','-','-out','-'],{encoding:'utf8',stdio:['ignore','pipe','pipe']})
  const cert=key.slice(key.indexOf('-----BEGIN CERTIFICATE'))
  writeFileSync(join(dir,'device/server.pem'),cert)
  const {ctl,url,api,close,events,frames,mcp}=await loopback(dir,[],{key,cert})
  const client=new Client({name:'assist-test',version:'1'})
  try{
    const wait=once(events,'waiting')
    await ctl.command({action:'connect',temporary:true,url,mode:'terminal',usbReceive:true})
    const [{pin}]=await wait
    const live=once(events,'online')
    const {id}=await api('assist',{pin})
    const [row]=await live
    assert.equal(row.mode,'terminal');assert.equal(frames[0].sshExec,true)
    assert.deepEqual(frames[0].policy,{...defaults,cua:false,usbReceive:true})
    assert.deepEqual((await api('list'))[0].capabilities,['ssh'])
    const {token}=await api('client')
    await client.connect(new StreamableHTTPClientTransport(mcp,{requestInit:{headers:{Authorization:'Bearer '+token}}}))
    await client.callTool({name:'select_device',arguments:{id}})
    const command=()=>client.callTool({name:'ssh_exec',arguments:{command:'printf cloudwork'}})
    assert.equal(JSON.parse((await command()).content[0].text).stdout,'cloudwork')
    await ctl.command({action:'pause'})
    await assert.rejects(command(),/暂停|选择在线电脑/)
    await ctl.command({action:'disconnect'})
    assert.deepEqual(readdirSync(join(dir,'device')),['server.pem'])
    assert.deepEqual(state(dir,'hub/devices.json'),[])
  }finally{await client.close();await close()}
})

test('旧版禁用终端和从属 USB 接收不自动放行，本机确认与独立授权跨重启生效',async t=>{
  const dir=sandbox(t)
  save(dir,'permissions.json',{...defaults,ssh:false,usbReceive:true})
  let last
  const make=()=>controller(dir,m=>{last=m})
  const ctl=make();ctl.status()
  assert.equal(last.ssh,false);assert.equal(last.usbReceive,false)
  await ctl.command({action:'permissions',key:'mode',value:'terminal'})
  assert.equal(last.ssh,false)
  await ctl.command({action:'acceptTrust'})
  await ctl.command({action:'permissions',key:'usbReceive',value:true})
  await ctl.command({action:'quit'})
  const restored=make();restored.status()
  assert.equal(last.ssh,true);assert.equal(last.mode,'terminal')
  assert.equal(last.usb,false);assert.equal(last.usbReceive,true)
  await restored.command({action:'quit'})
})

test('临时配对仅发送一次性身份，保留原绑定、权限与历史，结束不重连',{timeout:6000},async t=>{
  const dir=sandbox(t),url0='wss://old:7576/device'
  save(dir,'device/device.json',{url:url0,token:'old'})
  save(dir,'device/tasks.json',{invalid:true})
  save(dir,'permissions.json',{...defaults,cua:false,usb:true,usbReceive:true})
  save(dir,'server-label.json',{url:url0,name:'原服务器'})
  const {ctl,url,api,close,events,frames}=await loopback(dir)
  events.on('error',()=>{})
  try{
    const wait=once(events,'waiting')
    await ctl.command({action:'connect',temporary:true,password:'unused',url})
    const [m]=await wait
    assert.match(m.pin,/^[0-9]{6}$/);assert.equal(m.temporary,true);assert.ok(m.expiresAt>Date.now())
    const hello=frames[0]
    assert.equal(hello.assistPin,m.pin);assert.equal(hello.enroll,undefined)
    assert.equal(hello.token,undefined);assert.equal(hello.password,undefined)
    assert.equal(hello.policyV,2);assert.equal(hello.sshExec,false);assert.deepEqual(hello.tools,[])
    assert.deepEqual(hello.policy,{...defaults,foreground:true})
    const ready=once(events,'online');await api('assist',{pin:m.pin})
    const [live]=await ready;assert.equal(live.pin,undefined);assert.ok(live.expiresAt>m.expiresAt)
    assert.equal(ctl.recoveryState(),null)
    await assert.rejects(ctl.command({action:'permissions',key:'ssh',value:true}),/无效/)
    await assert.rejects(ctl.command({action:'acceptTrust'}),/不能/)
    await assert.rejects(ctl.command({action:'forget'}),/临时/)
    await ctl.command({action:'permissions',key:'mode',value:'background'})
    await ctl.command({action:'permissions',key:'usbReceive',value:true})
    const offline=once(events,'offline');await ctl.command({action:'disconnect'})
    const [back]=await offline;assert.equal(back.host,url0);assert.equal(back.serverName,'原服务器')
    assert.equal(back.temporary,false);assert.equal(back.cua,false);assert.equal(back.usb,true)
    assert.deepEqual(readdirSync(join(dir,'device')).sort(),['device.json','tasks.json'])
    assert.deepEqual(state(dir,'device/device.json'),{url:url0,token:'old'})
    assert.deepEqual(state(dir,'permissions.json'),{...defaults,cua:false,usb:true,usbReceive:true})
    assert.deepEqual(state(dir,'hub/devices.json'),[])
  }finally{await close()}
})

test('迁移保存交集，两个入口修改同一本地权限；远程不能解除暂停',{timeout:6000},async t=>{
  const dir=sandbox(t),id='legacy',token=randomBytes(24).toString('base64url')
  const digest=createHash('sha256').update(token).digest('hex')
  const {ctl,url,api,close,events,frames}=await loopback(dir,[{name:'旧设备',id,note:'',digest,access:{master:false,cua:false,usb:false}}])
  save(dir,'device/device.json',{url,token})
  try{
    const ready=once(events,'online');await ctl.command({action:'reconnect'})
    const [m]=await ready;assert.equal(m.master,false);assert.equal(m.cua,false)
    assert.deepEqual(state(dir,'permissions.json'),{...defaults,cua:false,master:false,policyV:2})
    await ctl.command({action:'pause'})
    await ctl.command({action:'acceptTrust'})
    const response=await api('access',{id,key:'usbReceive',value:true})
    assert.equal(response.paused,true);assert.equal(response.access.master,true)
    assert.equal(state(dir,'permissions.json').master,true)
    assert.equal(state(dir,'permissions.json').usbReceive,true)
    await ctl.command({action:'permissions',key:'usbReceive',value:false})
    const [row]=await api('list');assert.equal(row.access.usbReceive,false);assert.equal(row.paused,true)
    assert.equal(state(dir,'hub/devices.json')[0].access,undefined)
    assert.ok(frames.some(m=>m.ack&&m.policy.master&&m.paused))
    await ctl.command({action:'resume'})
    assert.equal((await api('list'))[0].paused,false)
  }finally{await close()}
})

test('SSH 是连接权限，暂停阻断全部执行通道并取消在途操作',{timeout:3000},async t=>{
  const dir=sandbox(t),calls=[];let ui
  const ctl=controller(dir,()=>{},{start:async opts=>{
    ui=opts.ui;ui.paired(opts.manual)
    return {readyState:1,terminate(){},cancelSSH(){calls.push('ssh')},cancelCalls(){calls.push('all')},refreshUsb(){calls.push('usb')}}
  }})
  await ctl.command({action:'connect',url:'example'})
  assert.equal(ui.isActive('ssh'),true)
  await assert.rejects(async()=>ui.setPermission(['master'],false),/无效/)
  await assert.rejects(async()=>ui.setPermission('ssh',false),/无效/)
  await assert.rejects(async()=>ui.setPermission('master',false),/无效/)
  await ctl.command({action:'pause'})
  for(const lane of ['cua','ssh','usb','tasks'])assert.equal(ui.isActive(lane),false)
  assert.deepEqual(calls,['ssh','all','usb'])
  await ctl.command({action:'resume'});assert.equal(ui.isActive('tasks'),true)
  assert.equal(ui.isActive('ssh'),true)
  await ctl.command({action:'quit'})
})

test('旧服务不发送新帧；新服务撤权令 SDK AbortSignal 中断在途操作',async()=>{
  for(const policyV of [undefined,1,2]){
    const s=new EventEmitter(),out=[]
    s.readyState=1;s.send=m=>out.push(JSON.parse(m));s.terminate=()=>assert.fail()
    const params={name:'get_desktop_state',arguments:{}}
    const driver={tools:[params],client:{callTool(p,schema,{signal}){
      assert.equal(schema,undefined)
      return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error())))
    }}}
    attach(s,driver,{},()=>true,()=>{},undefined,null,null,null,undefined,{policy:()=>defaults,paused:()=>false})
    const receive=m=>s.listeners('message')[0](JSON.stringify(m),false)
    await receive({paired:'ok',policyV});s.reportPolicy()
    assert.equal(out.length,policyV?2:0)
    const pending=receive({key:'k',params});s.cancelCalls();await pending
    assert.equal(out.at(-1).result.isError,true)
  }
})
