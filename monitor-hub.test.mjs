import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter,once} from 'node:events'
import {mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import WebSocket from 'ws'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {hub} from './server/hub.mjs'
import {startDevice} from './packages/client-core/device.mjs'
import {monitorSession,serverMonitor,readPower,emptyDetail} from './server/monitor.mjs'
import {introduce,credential} from './pair-fixture.mjs'

test('遥测有限值白名单、按需限流、RTT 样本和十五分钟缓存',()=>{
  let time=0,ping
  const sent=[],socket=Object.assign(new EventEmitter(),{readyState:1,bufferedAmount:0,
    send:frame=>sent.push(JSON.parse(frame)),ping:tag=>{ping=tag}})
  const tracker=monitorSession(socket,()=>time)
  tracker.enable(true)
  const processes=[{pid:17,cpu:0,mem:345,name:'worker',commandLine:'secret'}]
  tracker.receive({info:{os:'Windows',threads:12,unknown:'secret',battery:-1,charging:false,
    interfaces:[{name:'Ethernet',addresses:['192.168.0.2','bad','::1'],up:true,password:'secret'}]},
    sample:{cpu:101,gpu:null,tx:0,at:99999,rttMs:-1,interfaces:[{name:'eth0',rx:Infinity,tx:-10}]},processes})
  assert.deepEqual(tracker.summary().sample,{at:0,tx:0,interfaces:[{name:'eth0'}]})
  assert.deepEqual(tracker.summary().info,{os:'Windows',threads:12,charging:false,
    interfaces:[{name:'Ethernet',addresses:['192.168.0.2','::1'],up:true}]})
  assert.deepEqual(tracker.detail(true).processes,[])
  tracker.detail(true);tracker.detail();assert.equal(sent.length,1)
  time=10;socket.emit('pong',Buffer.alloc(0));assert.equal(tracker.summary().rttMs,null)
  time=21;socket.emit('pong',ping);assert.equal(tracker.summary().rttMs,21)
  time=50;tracker.receive({sample:{cpu:43},processes})
  assert.equal(tracker.detail().history.length,1);assert.deepEqual(tracker.detail().processes,[])
  assert.deepEqual(tracker.detail(true).processes,[{pid:17,cpu:0,mem:345,name:'worker'}])
  time=2000;tracker.receive({sample:{cpu:0}});tracker.detail(true)
  assert.equal(tracker.summary().sample.rttMs,21)
  time=6100;tracker.detail(true)
  assert.deepEqual(sent.map(f=>f.monitorDetail.processes),[true,false,true])
  for(let i=0;i<1000;i++){time+=1000;tracker.receive({sample:{memTotal:32}})}
  const detail=tracker.detail(true)
  assert.equal(detail.history.length,901);assert.equal(detail.history[0].at,time-900000)
  assert.deepEqual(detail.processes,[]);assert.equal(detail.rttMs,null)
  time+=900001;assert.deepEqual(tracker.detail().history,[])
  tracker.enable(false);tracker.receive({sample:{cpu:66}})
  assert.equal(tracker.summary(),null);assert.deepEqual(tracker.detail(true),emptyDetail())
  tracker.enable(true);assert.deepEqual(tracker.detail(true),emptyDetail())
})

const policy={master:true,ssh:true,cua:false,foreground:false,usb:false,usbReceive:false}
async function setup(t){
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'cw-monitor-')),h=hub(dir)
  t.after(async()=>{
    for(const s of h.ws.clients)s.terminate()
    await Promise.all([h.edge,h.web,h.ws].map(s=>new Promise(resolve=>s.close(resolve))))
    assert.equal(realpathSync(dir),dir);rmSync(dir,{recursive:true})
  })
  for(const s of [h.edge,h.web]){s.listen(0,'127.0.0.1');await once(s,'listening')}
  const base='http://127.0.0.1:'+h.web.address().port
  async function api(path,args={},code=200,auth=h.admin){
    const res=await fetch(base+'/'+path,{method:'POST',headers:{'x-cloudwork':auth},body:JSON.stringify(args)})
    assert.equal(res.status,code);return res.json()
  }
  async function open(){const s=new WebSocket('ws://127.0.0.1:'+h.edge.address().port+'/device');await once(s,'open');return s}
  const hello={tools:[],policy,policyV:2,monitorV:1,enroll:true,password:await credential(api)}
  async function connect(options={}){
    const s=await open(),reply=await introduce(s,{...hello,...options})
    assert.ok(reply.paired);return {s,id:reply.paired,reply}
  }
  return {h,base,dir,api,connect,open}
}
async function publish(s,msg){const flushed=once(s,'pong');s.send(JSON.stringify(msg));s.ping();await flushed}

test('服务器监控：只对管理员开放，真实主机单独采样，不注册为设备',{timeout:9000},async t=>{
  const {api}=await setup(t)
  const {token}=await api('client')
  await api('server-monitor',{},403,token)
  for(const invalid of [null,3,{id:'server'},{processes:'yes'},{script:'whoami'},[]])await api('server-monitor',invalid,400)
  const first=await api('server-monitor')
  assert.deepEqual(first.processes,[])
  if(process.platform==='linux'){
    let data
    for(let i=0;i<26;i++){
      await new Promise(resolve=>setTimeout(resolve,150))
      data=await api('server-monitor');if(data.history.length>=2)break
    }
    assert.ok(data.sample.memTotal>0&&Number.isFinite(data.sample.cpu));assert.ok(data.sample.diskTotal>0)
    assert.ok(Array.isArray(data.info.interfaces));assert.equal(data.rttMs,null)
    assert.equal(data.sample.cwRx,undefined);assert.deepEqual(data.processes,[])
  }
  assert.deepEqual(await api('list'),[])
})

test('服务器监控共用一个采集器，关闭或闲置后释放；电量字段白名单',t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1000})
  let opened=0,stopped=0,requests=[]
  const host=serverMonitor(Date.now,({report})=>({
    start(){opened++;report({sample:{cpu:18},info:{battery:48,batteryState:'plugged',batteryWatts:-9,note:'omit'}})},
    stop(){stopped++},detail(want){requests.push(want)}
  }))
  assert.deepEqual(host.detail().info,{battery:48,batteryState:'plugged'})
  host.detail(true);host.detail(true);assert.equal(opened,1);assert.deepEqual(requests,[false,true])
  t.mock.timers.tick(60001);assert.equal(stopped,1)
  host.detail();host.stop();assert.equal(opened,2);assert.equal(stopped,2)
  assert.equal(readPower({battery:-1,batteryState:'chargingX',batteryWatts:Infinity}),undefined)
})

test('管理鉴权、签名握手、暂停/旧限制、设备隔离与断开清空缓存',{timeout:8000},async t=>{
  const {base,dir,api,connect}=await setup(t)
  const {s,id,reply}=await connect(),legacy=await connect({monitorV:undefined})
  assert.equal(reply.monitorV,1);assert.equal(legacy.reply.monitorV,undefined)
  const monitor={info:{os:'test-only-system'},sample:{cpu:54,rx:7,cwRx:1}}
  await publish(s,{monitor});await publish(legacy.s,{monitor})
  const rows=await api('list');assert.equal(rows[0].monitor.sample.cpu,54);assert.equal(rows[1].monitor,null)
  assert.ok(!('history' in rows[0].monitor)&&!('processes' in rows[0].monitor))
  assert.ok(!readFileSync(join(dir,'devices.json'),'utf8').includes('test-only-system'))
  assert.equal(JSON.stringify(await api('usb-devices')).includes('test-only-system'),false)
  const {token}=await api('client');await api('monitor',{id},403,token)
  const client=new Client({name:'test-monitor',version:'1'})
  try{
    await client.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+token}}}))
    assert.ok(!(await client.listTools()).tools.some(t=>t.name==='monitor'))
    const devices=await client.callTool({name:'devices',arguments:{}})
    assert.ok(!devices.isError&&devices.content[0].text.includes(id))
    assert.ok(!devices.content[0].text.includes('monitor')&&!devices.content[0].text.includes('test-only-system'))
  }finally{await client.close()}
  await api('monitor',{id,processes:'yes'},400);await api('monitor',{id,script:true},400)
  await api('monitor',{id:'unbound'},404)
  assert.deepEqual(await api('monitor',{id:legacy.id}),emptyDetail())
  const request=once(s,'message');assert.equal((await api('monitor',{id,processes:true})).history.length,1)
  assert.deepEqual(JSON.parse((await request)[0]),{monitorDetail:{processes:true}})
  await publish(s,{monitor:{processes:[{name:'sample',pid:42}]}})
  assert.equal((await api('monitor',{id,processes:true})).processes[0].pid,42)
  await publish(s,{policy,paused:true});await publish(s,{monitor})
  assert.deepEqual(await api('monitor',{id,processes:true}),emptyDetail());assert.equal((await api('list'))[0].monitor,null)
  await publish(s,{policy:{...policy,ssh:false},paused:false});await publish(s,{monitor})
  assert.equal((await api('list'))[0].monitor,null)
  await publish(s,{policy,paused:false});assert.deepEqual(await api('monitor',{id}),emptyDetail())
  await publish(s,{monitor:{info:{os:'x'.repeat(67000)},sample:{cpu:1}}});assert.equal((await api('list'))[0].monitor.sample,null)
  await publish(s,{monitor});assert.equal((await api('list'))[0].monitor.sample.cpu,54)
  s.close();await once(s,'close');assert.deepEqual(await api('monitor',{id}),emptyDetail())
})

test('签名托盘以自定义密码接入真实采样器，首次上报、按需流量速率与暂停恢复',{timeout:12000,skip:process.platform!=='linux'},async t=>{
  const {h,dir,api}=await setup(t)
  const online=Promise.withResolvers(),first=Promise.withResolvers(),second=Promise.withResolvers(),resumed=Promise.withResolvers()
  let paused=false,restarted=false
  h.ws.once('connection',peer=>peer.on('message',raw=>{
    const {monitor}=JSON.parse(raw)
    if(!monitor?.sample)return
    if(restarted)resumed.resolve()
    else if(monitor.sample.cwRx!==undefined)second.resolve()
    else first.resolve()
  }))
  const {password,key}=await api('keys',{action:'create',name:'桌面',password:'移动车间 0789',maxUses:1})
  const socket=await startDevice({dir:join(dir,'device'),manual:'ws://127.0.0.1:'+h.edge.address().port+'/device',
    password,ui:{policy:()=>policy,paused:()=>paused,paired:online.resolve,closed(){},isActive:()=>!paused}})
  try{
    await online.promise;await first.promise
    assert.equal((await api('keys')).find(k=>k.id===key.id).uses,1)
    const [{id,monitor}]=await api('list')
    assert.equal(monitor.info.localAddress,'127.0.0.1');assert.ok(monitor.sample.memTotal>0)
    await api('monitor',{id});await second.promise
    const {sample}=await api('monitor',{id})
    assert.ok(sample.cwRx>=0&&sample.cwTx>=0&&sample.rttMs>=0)
    paused=true;socket.reportPolicy();await publish(socket,{policy,paused})
    assert.deepEqual(await api('monitor',{id}),emptyDetail())
    restarted=true;paused=false;socket.reportPolicy();await resumed.promise
    assert.equal((await api('monitor',{id})).history.length,1)
  }finally{socket.terminate()}
})

test('批准的临时会话可监控，结束后清理',{timeout:5000},async t=>{
  const {api,open}=await setup(t),s=await open(),pin='123890'
  assert.ok((await introduce(s,{tools:[],assistPin:pin,policy,policyV:2,monitorV:1})).waiting)
  assert.deepEqual(await api('list'),[])
  const paired=once(s,'message'),{id}=await api('assist',{pin})
  assert.equal(JSON.parse((await paired)[0]).monitorV,1)
  await publish(s,{monitor:{sample:{uptime:71}}});assert.equal((await api('monitor',{id})).sample.uptime,71)
  await api('revoke',{id});await api('monitor',{id},404);assert.deepEqual(await api('list'),[])
})

test('USB 管理接口复用实际授权和租约，拒绝隐式绑定',{timeout:5000},async t=>{
  const {api,connect}=await setup(t)
  const usb={protocol:'usbip-1.1.1',enabled:true,canExport:true,canImport:true,lifecycle:1}
  const source=await connect({policy:{...policy,usb:true},usb}),target=await connect({policy:{...policy,usbReceive:true},usb})
  const args={source:source.id,target:target.id,busid:'2-1'}
  for(const path of ['usb-devices','usb-move','usb-release'])await api(path,{},403,'invalid')
  await api('usb-devices',{extra:1},400);await api('usb-move',args,400);await api('usb-release',{leaseId:'bad'},400)
  await api('usb-move',{...args,bind:false,source:target.id,target:source.id},409)
  const ops=[];for(const {s} of [source,target])s.on('message',raw=>{
    const {op,key,leaseId,bind}=JSON.parse(raw).usb;ops.push(op)
    if(op==='export')assert.equal(bind,false)
    s.send(JSON.stringify({usb:{key,leaseId,devices:[{busid:'2-1'}],op:({list:'listResult',export:'ready',import:'attached',release:'released'})[op]}}))
  })
  const {devices}=await api('usb-devices');assert.deepEqual(ops,['list'])
  assert.equal(devices.find(d=>d.id===source.id).usb.devices[0].busid,args.busid)
  const {leaseId,state}=await api('usb-move',{...args,bind:false});assert.equal(state,'attached')
  assert.deepEqual(await api('usb-release',{leaseId}),{leaseId,released:true})
  assert.deepEqual(ops,['list','export','import','release','release'])
  await publish(source.s,{policy:{...policy,usb:true},paused:true});await api('usb-move',{...args,bind:false},409)
})
