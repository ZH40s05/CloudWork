import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter,once} from 'node:events'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {createServer} from 'node:https'
import {PassThrough} from 'node:stream'
import {WebSocketServer} from 'ws'
import {startDevice} from '../../packages/client-core/device.mjs'
import {createPreview} from '../../packages/client-core/preview.mjs'
import {makeFrame,maxPreviewFrame} from '../../packages/protocol/preview.mjs'

const start={op:'start',ticket:'a'.repeat(43),viewers:1}
const emit=(socket,msg)=>socket.emit('message',Buffer.from(JSON.stringify(msg)),false)
function frame(seq,key=false){
  const data=key?Uint8Array.of(0,0,1,103,66,0,31,0,0,1,104,206,0,0,1,101,136):Uint8Array.of(0,0,1,65,136)
  const packet=makeFrame({key,seq,width:960,height:540,timestamp:seq*100,data})
  const prefix=Buffer.alloc(4);prefix.writeUInt32LE(packet.length)
  return Buffer.concat([prefix,packet])
}
function fake(t,protocol='wss:'){
  const messages=[],status=[],frames=[],callbacks=[],commands=[]
  const socket=Object.assign(new EventEmitter(),{readyState:1,send:data=>messages.push(JSON.parse(data))})
  const state={socket,status,messages,frames,callbacks,commands,authorized:false,online:true,killed:0}
  state.policy={master:true,ssh:true,cua:true,foreground:true};state.cua=true
  const preview=createPreview({socket,endpoint:new URL(protocol+'//example.invalid:7576/device'),ca:'pinned',
    trusted:()=>state.online,cuaActive:()=>state.cua,
    ui:{policy:()=>state.policy,previewAllowed:()=>state.authorized,previewStatus:data=>status.push(data)},
    connect(url,opts){
      assert.equal(url.href,'wss://example.invalid:7576/preview-source')
      assert.equal(opts.ca,'pinned');assert.equal(opts.rejectUnauthorized,true);assert.equal(opts.followRedirects,false)
      return state.source=Object.assign(new EventEmitter(),{readyState:1,bufferedAmount:0,
        terminate(){this.readyState=3;this.emit('close')},
        send(data,options,done){
          if(typeof data==='string'){assert.deepEqual(JSON.parse(data),{ticket:start.ticket});return}
          assert.equal(options.binary,true);frames.push(data);callbacks.push(done)
        }})
    },
    launch(path,args,opts){
      assert.equal(path,join(dirname(process.execPath),'CloudWorkPreview.exe'));assert.deepEqual(args,[])
      assert.equal(opts.windowsHide,true);assert.equal(opts.shell,false)
      const stdin=new PassThrough(),stdout=new PassThrough()
      stdin.on('data',chunk=>commands.push(String(chunk).trim()))
      return state.child=Object.assign(new EventEmitter(),{stdin,stdout,kill(){state.killed++}})
    }})
  t.after(()=>{socket.readyState=3;socket.emit('close')})
  return Object.assign(state,{preview,enable(){preview.paired(true);state.authorized=true;preview.refresh()},
    begin(){state.enable();preview.receive(start);state.source.emit('open');emit(state.source,{ready:true})}})
}

test('单次截图人数为零，不接收输入或连续帧；实时加入后立即报告观看',t=>{
  const f=fake(t);f.enable();f.preview.receive({...start,snapshot:true,viewers:0})
  f.source.emit('open');emit(f.source,{ready:true,edge:640})
  const {stdout}=f.child;stdout.write(frame(1,true));f.callbacks.shift()()
  emit(f.source,{op:'input',line:'click 12 34'});stdout.write(frame(2,true))
  assert.equal(f.frames.length,1);assert.deepEqual(f.commands,['start 640'])
  assert.ok(f.status.every(m=>m.viewers===0))
  f.preview.receive({op:'viewers',viewers:1});assert.equal(f.status.at(-1).viewers,1)
  stdout.write(frame(3,true));f.callbacks.shift()();assert.equal(f.frames.length,2)
  f.preview.receive({op:'viewers',viewers:0,snapshot:true})
  assert.equal(f.status.at(-1).viewers,0);f.preview.receive({op:'stop'})
  assert.equal(f.commands.at(-1),'stop')
  const invalid=fake(t);invalid.enable();invalid.preview.receive({...start,viewers:0});assert.equal(invalid.source,undefined)
})

test('高清源初始化与动态尺寸只接受支持的档位',t=>{
  const f=fake(t);f.enable();f.preview.receive(start);f.source.emit('open');emit(f.source,{ready:true,edge:1920})
  for(const edge of [1280,9999,'640',640])emit(f.source,{op:'size',edge})
  assert.deepEqual(f.commands,['start 1920','size 1280','size 640'])
})

test('连接不活跃时不能采集；等待 ready 才启动',t=>{
  const f=fake(t),p=f.preview
  p.paired(true);p.receive(start);assert.equal(f.source,undefined);assert.deepEqual(f.messages,[])
  f.enable();p.refresh();assert.deepEqual(f.messages,[{previewAllowed:true}])
  p.receive(start);f.source.emit('open');assert.equal(f.child,undefined)
  f.online=false;p.check();emit(f.source,{ready:true});assert.equal(f.child,undefined)
  f.online=true;p.receive(start);assert.equal(f.source.readyState,3)
  assert.deepEqual(f.messages.at(-1),{previewAllowed:false})
  f.socket.readyState=3;f.socket.emit('close');assert.equal(f.status.at(-1).supported,false)
  const local=fake(t,'ws:');local.enable();local.preview.receive(start);assert.equal(local.source,undefined)
  const old=fake(t);old.preview.paired(false);old.authorized=true;old.preview.refresh();assert.deepEqual(old.messages,[])
})

test('跨管道分片解析，单帧背压、关键帧恢复、慢速反馈和停止清理',t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const f=fake(t);f.begin();assert.deepEqual(f.commands,['start'])
  const {stdout}=f.child,a=frame(1,true)
  for(const b of a)stdout.write(Buffer.from([b]))
  assert.deepEqual(f.frames,[a.subarray(4)])
  stdout.write(Buffer.concat([frame(2),frame(3)]));f.callbacks.shift()()
  stdout.write(frame(4));assert.equal(f.frames.length,1)
  emit(f.source,{op:'slow'});f.preview.receive({op:'key'})
  assert.deepEqual(f.commands,['start','slow','key'])
  stdout.write(frame(5,true));f.callbacks.shift()();stdout.write(frame(6));f.callbacks.shift()()
  assert.equal(f.frames.length,3)
  f.source.bufferedAmount=100000;stdout.write(frame(7));f.source.bufferedAmount=0;stdout.write(frame(8))
  assert.equal(f.frames.length,3)
  f.preview.receive({op:'viewers',viewers:4});assert.equal(f.status.at(-1).viewers,4)
  f.preview.receive({op:'stop'});assert.equal(f.commands.at(-1),'stop');assert.equal(f.source.readyState,3)
  t.mock.timers.tick(600);assert.equal(f.killed,1);assert.deepEqual(f.messages,[{previewAllowed:true}])
})

test('源端统计区分编码量、实际发送量与背压丢弃；恢复和停流不会复用旧状态',t=>{
  const f=fake(t);f.begin()
  const write=(seq,key)=>f.child.stdout.write(frame(seq,key))
  write(1,true);write(2);write(3)
  assert.deepEqual(f.commands,['start','slow'])
  f.callbacks.shift()();write(4);write(6,true);f.callbacks.shift()()
  const snapshot=f.preview.diagnostics()
  assert.equal(snapshot.encodedFrames,5);assert.equal(snapshot.frames,2)
  assert.equal(snapshot.encodedBytes,2*(frame(1,true).length-4)+3*(frame(1).length-4))
  assert.equal(snapshot.bytes,f.frames.reduce((sum,v)=>sum+v.length,0))
  assert.equal(snapshot.keyRequests,1);assert.equal(snapshot.keyframes,2)
  assert.equal(snapshot.slowSignals,1);assert.equal(snapshot.sequenceGaps,1)
  assert.deepEqual(snapshot.dropped,{congestion:2,waitingKey:1})
  snapshot.dropped.congestion=0;assert.equal(f.preview.diagnostics().dropped.congestion,2)
  f.preview.receive({op:'stop'});assert.equal(f.preview.diagnostics(),null)
  f.begin();assert.equal(f.preview.diagnostics().frames,0)
})

test('源端切换 12、4 和旧版 8 FPS 档位不会误触发限流或破坏关键帧同步',t=>{
  let now=0,seq=0
  t.mock.method(performance,'now',()=>now)
  const f=fake(t);f.begin()
  for(const fps of [12,4,8,12]){
    const start=now
    for(let n=0;n<fps;n++){
      now=start+Math.round(n*1000/fps)
      f.child.stdout.write(frame(++seq,n===0));f.callbacks.shift()()
    }
    now=start+1000
  }
  const s=f.preview.diagnostics()
  assert.equal(s.frames,36);assert.equal(s.keyframes,4);assert.equal(s.slowSignals,0)
  assert.equal(s.keyRequests,0);assert.equal(s.sequenceGaps,0)
})

test('原生 12 FPS 有突发余量，越过帧数上限仍终止本次采集',t=>{
  const f=fake(t);f.begin()
  for(let n=1;n<=16;n++){f.child.stdout.write(frame(n,n===1));f.callbacks.shift()()}
  assert.equal(f.frames.length,16);assert.equal(f.source.readyState,1)
  f.child.stdout.write(frame(17));assert.equal(f.source.readyState,3)
  assert.equal(f.socket.readyState,1);assert.equal(f.frames.length,16)
})

test('快速触摸抬起紧跟未写完的按下时不转成取消；真正取消仍释放',t=>{
  const f=fake(t);f.begin();f.child.stdout.write(frame(1,true));f.callbacks.shift()()
  const send=phase=>emit(f.source,{op:'input',line:'touch '+phase+' 50 60'})
  for(const phase of [2,3]){
    f.child.stdin.cork();send(0);send(phase);f.child.stdin.uncork()
    assert.deepEqual(f.commands.slice(-2),['touch 0 50 60','touch '+phase+' 50 60'])
  }
})

test('预览输入仅在当前完整控制、驱动活跃且首帧可见时直通，慢端和旧连接不积压',t=>{
  const f=fake(t);f.begin()
  const click=()=>emit(f.source,{op:'input',line:'click 12 34'})
  click();f.child.stdout.write(frame(1,true));click();f.callbacks.shift()()
  for(const key of ['master','ssh','cua','foreground']){f.policy[key]=false;click();f.policy[key]=true}
  f.cua=false;click();f.cua=true
  f.source.bufferedAmount=1;click();f.source.bufferedAmount=0
  f.child.stdin.cork();f.child.stdin.write('key\n');click();f.child.stdin.uncork()
  assert.deepEqual(f.commands,['start','key']);click()
  assert.deepEqual(f.commands,['start','key','click 12 34'])
  const old=f.source;f.preview.receive({op:'stop'});click();f.begin()
  f.child.stdout.write(frame(1,true));f.callbacks.shift()()
  emit(old,{op:'input',line:'key 65 1'});f.authorized=false;click()
  assert.deepEqual(f.commands.slice(3),['stop','start','stop'])
})

test('输入仅接受规范数字、安全组合键及严格 UTF-8 文本，不允许注入多行或助手命令',t=>{
  const f=fake(t);f.begin();f.child.stdout.write(frame(1,true));f.callbacks.shift()()
  const b64=s=>'text '+Buffer.from(s).toString('base64')
  const push=line=>emit(f.source,{op:'input',line})
  const good=['click 0 65535','right 12 45','double 2 2','drag 12 23 0 65535','scroll 1 2 -5','scroll 2 1 5',
    'touch 0 0 65535','touch 1 5 6','touch 2 5 6','touch 3 0 0','key 8 0','key 222 7','key 65 1',b64('你好😀'),b64('a'.repeat(90))]
  const bad=['touch 4 0 1','touch 1 0 65536','touch 1 0','start','stop','slow','key','click 1 2\n','click 1 2\rstop','drag 0 1 2','drag 0 0 1 65536',
    'scroll 0 0 -0','scroll 0 1 0','scroll 0 0 6','scroll 1 0 -6','click -1 0','click 0 65536','click 00 0',
    'right 1  2','double 2 3 4','scroll 1e2 1 1','key 7 0','key 223 0','key 65 8','key 46 3','key 35 7',
    ...[16,17,18,91,92,160,161,162,163,164,165].map(v=>'key '+v+' 0'),
    'text ','text QQ','text QR==','text /w==',b64('a'.repeat(91)),b64('\n'),b64('\x7f'),b64('\x85'),null,[],{}]
  bad.forEach(push);emit(f.source,{op:'input',line:'click 1 2',extra:1});good.forEach(push)
  assert.deepEqual(f.commands,['start',...good])
  for(let i=0;i<48;i++)push('click 0 0')
  assert.equal(f.commands.length,25)
})

test('本机撤权、源断流与正常停止竞态只回收该视频会话',t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const f=fake(t);f.begin();f.source.terminate();assert.equal(f.commands.at(-1),'stop')
  f.preview.receive({op:'stop'});t.mock.timers.tick(600);assert.equal(f.messages.length,1)
  f.preview.receive(start);f.source.emit('open');emit(f.source,{ready:true});f.authorized=false;f.preview.refresh()
  assert.equal(f.commands.at(-1),'stop');assert.deepEqual(f.messages.at(-1),{previewAllowed:false})
  const g=fake(t);g.begin();g.source.terminate();t.mock.timers.tick(600)
  assert.deepEqual(g.messages.slice(-2),[{previewError:true},{previewAllowed:false}])
  const source=g.source;t.mock.timers.tick(1100)
  assert.deepEqual(g.messages.at(-1),{previewAllowed:true});assert.equal(g.source,source)
  assert.equal(g.socket.readyState,1)
})

test('无效票据、超限帧、格式损坏、无首帧或子进程异常均关闭预览而不影响控制',t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const bad=fake(t);bad.enable();bad.preview.receive({...start,ticket:'bad'});assert.equal(bad.source,undefined)
  for(const fault of [f=>{const len=Buffer.alloc(4);len.writeUInt32LE(maxPreviewFrame+1);f.child.stdout.write(len)},
    f=>{const broken=frame(1,true);broken[4]=0;f.child.stdout.write(broken)},
    f=>f.child.emit('error',Error('secret')),()=>t.mock.timers.tick(11000)]){
    const f=fake(t);f.begin();fault(f)
    assert.equal(f.socket.readyState,1);assert.equal(f.source.readyState,3)
    assert.equal(f.commands.at(-1),'stop');assert.equal(f.status.at(-1).viewers,0)
    assert.ok(f.status.at(-1).error);assert.doesNotMatch(f.status.at(-1).error,/secret/)
    assert.deepEqual(f.messages.slice(-2),[{previewError:true},{previewAllowed:false}])
  }
})

function tls(){
  const key=execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1',
    '-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout','-','-out','-'],{encoding:'utf8',stdio:['ignore','pipe','pipe']})
  return {key,cert:key.slice(key.indexOf('-----BEGIN CERTIFICATE'))}
}

test('独立 WSS 复用证书且只发票据，ready 后发送真实二进制帧，不携带控制凭据',{timeout:7000,skip:process.platform!=='linux'},async t=>{
  const {key,cert}=tls()
  const server=createServer({key,cert}),ws=new WebSocketServer({server})
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const endpoint=new URL('wss://127.0.0.1:'+server.address().port+'/device')
  const socket=Object.assign(new EventEmitter(),{readyState:1,send(){}})
  const stdin=new PassThrough(),stdout=new PassThrough(),commands=[]
  const proc=Object.assign(new EventEmitter(),{stdin,stdout,kill(){}})
  stdin.on('data',b=>{commands.push(b.toString().trim());if(commands.at(-1)==='start')stdout.write(frame(1,true))})
  const p=createPreview({socket,endpoint,ca:cert,trusted:()=>true,cuaActive:()=>true,launch:()=>proc,
    ui:{policy:()=>({master:true,ssh:true,cua:true,foreground:true}),previewAllowed:()=>true,previewStatus(){}}})
  t.after(async()=>{socket.emit('close');for(const c of ws.clients)c.terminate();ws.close();await new Promise(resolve=>server.close(resolve))})
  const connected=once(ws,'connection');p.paired(true);p.refresh();p.receive(start)
  const [source,req]=await connected
  assert.equal(req.url,'/preview-source');assert.equal(req.headers.origin,undefined)
  const [payload,binary]=await once(source,'message')
  assert.equal(binary,false);assert.deepEqual(JSON.parse(payload),{ticket:start.ticket});assert.deepEqual(commands,[])
  source.send(JSON.stringify({ready:true}));const [data,isBinary]=await once(source,'message')
  assert.equal(isBinary,true);assert.deepEqual(data,frame(1,true).subarray(4))
  const input=once(stdin,'data')
  source.send(JSON.stringify({op:'input',line:'click 1 2'}))
  assert.equal((await input)[0].toString(),'click 1 2\n')
  socket.emit('close');assert.deepEqual(commands,['start','click 1 2','stop'])
})

test('真实回环 WSS：签名后自动可看，暂停后恢复无需二次确认',{timeout:7000,skip:process.platform!=='linux'},async t=>{
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'cw-preview-client-'))
  t.after(()=>{assert.equal(realpathSync(dir),dir);rmSync(dir,{recursive:true})})
  const {key,cert}=tls();writeFileSync(join(dir,'server.pem'),cert)
  const server=createServer({key,cert}),ws=new WebSocketServer({server}),events=new EventEmitter(),out=[]
  server.listen(0,'127.0.0.1');await once(server,'listening')
  t.after(async()=>{for(const s of ws.clients)s.terminate();ws.close();await new Promise(resolve=>server.close(resolve))})
  let paused=false
  const policy={master:true,ssh:true,cua:false,foreground:false,usb:false,usbReceive:false}
  const ui={previewAllowed:()=>!paused,previewStatus:row=>events.emit('status',row),policy:()=>policy,paused:()=>paused,
    paired(){},closed(){},isActive:lane=>lane==='ssh'&&!paused}
  const negotiate=once(events,'status'),on=once(events,'allowed')
  ws.on('connection',s=>s.on('message',data=>{
    const msg=JSON.parse(data);out.push(msg)
    if(msg.enroll)s.send(JSON.stringify({challenge:'a'.repeat(32)}))
    if(msg.proof)s.send(JSON.stringify({paired:'host',issued:'b'.repeat(32),policyV:2,previewV:1}))
    if(msg.previewAllowed!==undefined)events.emit('allowed',msg.previewAllowed)
  }))
  const socket=await startDevice({dir,manual:'wss://127.0.0.1:'+server.address().port+'/device',ui,password:'test'})
  assert.equal((await negotiate)[0].supported,true);assert.equal(out[0].previewV,1)
  assert.equal(out[0].previewInputV,1)
  assert.ok(out[1].proof);assert.deepEqual(await on,[true])
  const off=once(events,'allowed');paused=true;socket.reportPolicy();assert.deepEqual(await off,[false])
  const resume=once(events,'allowed');paused=false;socket.reportPolicy();assert.deepEqual(await resume,[true])
  assert.equal(out.at(-2).paused,false)
  const closed=once(socket,'close');socket.terminate();await closed
})
