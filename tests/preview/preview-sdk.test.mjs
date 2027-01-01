import test from 'node:test'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import assert from 'node:assert/strict'
import {makeFrame} from '../../packages/protocol/preview.mjs'
import {openPreview} from '../../packages/preview-sdk/preview.mjs'

const ticket='mock-ticket-not-a-real-credential'
const url='wss://viewer.test/api/v1/preview'
function fixture(t){
  const sockets=[],decoders=[],states=[],errors=[],images=[]
  let now=0,pixels=false
  function global(name,value){
    const old=Object.getOwnPropertyDescriptor(globalThis,name)
    Object.defineProperty(globalThis,name,{configurable:true,value})
    t.after(()=>old?Object.defineProperty(globalThis,name,old):delete globalThis[name])
  }
  global('location',new URL('https://viewer.test/'))
  global('performance',{now:()=>now})
  global('isSecureContext',true)
  global('WebSocket',class {
    constructor(address){this.address=address;this.sent=[];sockets.push(this)}
    send(text){this.sent.push(JSON.parse(text))}
    close(){this.closed=true}
    message(data){this.onmessage?.({data})}
    frame(seq,{key=true,timestamp=seq,width=720,height=406,profile=66}={}){
      const data=key?Uint8Array.of(0,0,0,1,103,profile,0,31,0,0,1,104,206,0,0,1,101,136):Uint8Array.of(0,0,1,65,32)
      this.message(makeFrame({seq,timestamp,width,height,key,data}).buffer)
    }
  })
  global('EncodedVideoChunk',class {constructor(options){Object.assign(this,options)}})
  global('VideoDecoder',class {
    constructor(callbacks){this.cb=callbacks;this.chunks=[];this.decodeQueueSize=0;decoders.push(this)}
    configure(config){this.config=config}
    decode(chunk){this.chunks.push(chunk)}
    close(){this.closed=true}
    output(){const frame={close(){this.closed=true}};this.cb.output(frame);assert.ok(frame.closed)}
  })
  const canvas={set width(v){this.w=v;pixels=false},get width(){return this.w},
    getContext(){return {drawImage(...args){pixels=true;images.push(args)}}}}
  const handles=[]
  t.after(()=>handles.forEach(h=>h.close()))
  function start(opts={}){
    const handle=openPreview({canvas,url,ticket,onState:s=>states.push(s),onError:e=>errors.push(e),...opts})
    handles.push(handle);return handle
  }
  async function connect(options){
    const handle=start(options);assert.equal(typeof handle.close,'function');await Promise.resolve()
    const ws=sockets.at(-1);ws.onopen();ws.message(JSON.stringify({ready:true}))
    return {ws,handle}
  }
  return {global,start,connect,sockets,decoders,states,errors,images,pixels:()=>pixels,advance:n=>now+=n}
}

test('封面解码主动排空单个关键帧，不等待下一帧或第二次播放',async t=>{
  const f=fixture(t),{ws}=await f.connect({singleFrame:true})
  let flushed=0;VideoDecoder.prototype.flush=async function(){flushed++;this.output()}
  ws.frame(1);ws.frame(2);ws.frame(3,{key:false})
  assert.equal(flushed,1);assert.equal(f.images.length,1);assert.equal(f.states.at(-1),'playing')
})

test('预览握手只在首条消息交票；由 SPS 配置 Annex B，处理序号与时间戳回绕',async t=>{
  const f=fixture(t),{ws,handle}=await f.connect()
  assert.equal(ws.address,url);assert.equal(ws.binaryType,'arraybuffer');assert.deepEqual(ws.sent,[{ticket}])
  ws.frame(22,{key:false});assert.equal(f.decoders.length,0)
  ws.frame(0xffffffff,{timestamp:0xfffffffe});ws.frame(0,{key:false,timestamp:1})
  const [decoder]=f.decoders
  assert.equal(decoder.config.codec,'avc1.42001f');assert.equal(decoder.config.description,undefined)
  assert.deepEqual(decoder.chunks.map(c=>c.type),['key','delta'])
  assert.equal(decoder.chunks[1].timestamp-decoder.chunks[0].timestamp,3000)
  decoder.output();assert.deepEqual(f.images[0].slice(1),[0,0,720,406])
  assert.deepEqual(f.states,['connecting','waiting','playing'])
  ws.frame(1,{profile:100,width:640,height:360});assert.ok(decoder.closed)
  assert.equal(f.decoders[1].config.codec,'avc1.64001f');f.decoders[1].output()
  handle.close();handle.close();f.decoders[1].output()
  assert.equal(f.images.length,2);assert.ok(ws.closed&&f.decoders[1].closed);assert.equal(f.pixels(),false)
  assert.equal(f.states.at(-1),'closed');assert.deepEqual(f.errors,[])
})

test('固定显示画布：自动升降档遇到纯黑首帧不清屏，后续正常帧立即呈现',async t=>{
  const f=fixture(t),sizes=[]
  f.global('OffscreenCanvas',class{
    getContext(){return this}
    drawImage(image){this.dark=image.dark}
    getImageData(){return {data:[0,0,this.dark?0:255,255]}}
  })
  const {ws,handle}=await f.connect({stableSurface:true,onSize:s=>sizes.push(s.width)})
  ws.frame(1,{width:1280,height:800});f.decoders[0].output()
  const held={close(){this.closed=true}}
  ws.frame(2,{width:960,height:600});const decoder=f.decoders[1]
  decoder.cb.output({dark:true,clone:()=>held,close(){}})
  assert.equal(f.images.length,1);assert.ok(f.pixels());assert.deepEqual(sizes,[1280])
  ws.frame(3,{key:false,width:960,height:600});decoder.output()
  assert.ok(held.closed);assert.deepEqual(sizes,[1280,960])
  assert.deepEqual(f.images.map(args=>args.slice(3)),[[1920,1200],[1920,1200]])
  handle.close();assert.ok(!f.pixels());assert.deepEqual(f.errors,[])
})

test('连续关键帧切档保留旧画面，同一连接首帧解码成功后才切换尺寸',async t=>{
  const f=fixture(t),sizes=[]
  const {ws,handle}=await f.connect({retainFrame:true,onSize:({width})=>sizes.push(width)})
  ws.frame(1);f.decoders[0].output()
  for(const [seq,width] of [[2,1920],[3,960],[5,1600],[6,1280]]){
    const prev=f.decoders.at(-1);ws.frame(seq,{width,height:width*5/8})
    assert.ok(prev.closed&&f.pixels());prev.output();prev.cb.error()
    assert.equal(f.states.at(-1),'playing');assert.equal(sizes.at(-1),f.images.at(-1)[3])
    f.decoders.at(-1).output();assert.equal(sizes.at(-1),width)
  }
  assert.deepEqual(f.states,['connecting','waiting','playing']);assert.deepEqual(ws.sent,[{ticket}])
  assert.equal(f.sockets.length,1);assert.deepEqual(f.errors,[]);handle.close();assert.ok(!f.pixels())
})
test('换档解码失败保留最后一帧，补关键帧后恢复；断开仍清屏',async t=>{
  const f=fixture(t),{ws}=await f.connect({retainFrame:true})
  ws.frame(1);f.decoders[0].output();ws.frame(2,{width:1280,height:800});f.decoders[1].cb.error()
  assert.ok(f.pixels());assert.equal(f.states.at(-1),'recovering');assert.deepEqual(ws.sent.at(-1),{op:'key'})
  ws.frame(3,{width:1280,height:800});f.decoders.at(-1).output()
  assert.equal(f.states.at(-1),'playing');ws.onclose();assert.ok(!f.pixels())
})

test('预览断序、解码积压和迟到时舍弃预测链，限频索取关键帧并忽略旧解码器回调',async t=>{
  const f=fixture(t),{ws}=await f.connect()
  ws.frame(1);f.decoders[0].output();ws.frame(3,{key:false});ws.frame(4,{key:false})
  assert.ok(f.decoders[0].closed);assert.equal(f.pixels(),false)
  assert.deepEqual(ws.sent,[{ticket},{op:'key'}]);assert.equal(f.states.at(-1),'waiting')
  ws.frame(5);f.decoders[0].output();f.decoders[0].cb.error();assert.equal(f.pixels(),false)
  const d=f.decoders[1];d.output();d.decodeQueueSize=3;ws.frame(6,{key:false})
  assert.equal(d.chunks.length,1);assert.ok(d.closed);assert.equal(ws.sent.length,2)
  ws.frame(7);f.decoders[2].output();f.advance(1400);ws.frame(8,{key:false})
  assert.equal(ws.sent.length,3);assert.ok(f.decoders[2].closed);assert.deepEqual(f.errors,[])
})

test('硬件队列未返回解码结果时也限制未完成帧；到达的关键帧无需再次索取',async t=>{
  const f=fixture(t),{ws}=await f.connect()
  ws.frame(1);f.decoders[0].output()
  for(let seq=2;seq<=7;seq++)ws.frame(seq,{key:false})
  ws.frame(8);assert.equal(f.decoders.length,2);assert.ok(f.decoders[0].closed)
  f.decoders[1].output();assert.deepEqual(ws.sent,[{ticket}]);assert.ok(f.pixels())
})

test('浏览器诊断只留数值：按真实显示记录间隔、关键帧恢复和解码时长',async t=>{
  const f=fixture(t),pressure=[]
  const {ws,handle}=await f.connect({onPressure:reason=>pressure.push(reason),retainFrame:true})
  f.advance(30);ws.frame(1,{timestamp:1});f.advance(12);f.decoders[0].output()
  f.advance(68);ws.frame(2,{key:false,timestamp:81});f.advance(8);f.decoders[0].output()
  f.advance(80);ws.frame(4,{key:false,timestamp:161})
  f.advance(150);ws.frame(5,{timestamp:311});f.advance(15);f.decoders[1].output()
  const s=handle.diagnostics()
  assert.equal(s.receivedFrames,4);assert.equal(s.receivedBytes,2*38+2*25)
  assert.equal(s.displayedFrames,3);assert.equal(s.firstFrameMs,42)
  assert.equal(s.lastFrameIntervalMs,245);assert.equal(s.maxFrameIntervalMs,245)
  assert.equal(s.lastDecodeMs,15);assert.equal(s.lastRecoveryMs,165)
  assert.equal(s.keyframes,2);assert.equal(s.keyRequests,1);assert.equal(s.resets.sequence,1)
  assert.equal(s.dropped.waitingKey,1);assert.deepEqual(pressure,[])
  assert.equal(JSON.stringify(s).includes(ticket),false)
  s.resets.sequence=999;assert.equal(handle.diagnostics().resets.sequence,1)
  f.decoders[1].decodeQueueSize=3;ws.frame(6,{key:false,timestamp:391})
  ws.frame(7,{timestamp:471});f.decoders[2].output()
  f.advance(451);ws.frame(8,{key:false,timestamp:551})
  assert.deepEqual(pressure,['queue','lag'])
  assert.equal(handle.diagnostics().peakDecodeQueue,3);assert.equal(handle.diagnostics().peakLagMs,371)
  handle.close();assert.equal(handle.diagnostics().outstanding,0)
})

test('过期输出不再展示，静止桌面仅有的最后一帧不会按墙钟超时丢弃',async t=>{
  const f=fixture(t),{ws,handle}=await f.connect()
  ws.frame(1,{timestamp:1});f.advance(150);ws.frame(2,{timestamp:151,key:false})
  f.advance(150);ws.frame(3,{timestamp:301,key:false})
  f.decoders[0].output();assert.equal(f.images.length,0);assert.equal(handle.diagnostics().dropped.stale,1)
  f.decoders[0].output();f.advance(2000);f.decoders[0].output()
  assert.equal(f.images.length,2);assert.equal(handle.diagnostics().peakOutstanding,3)
  assert.equal(handle.diagnostics().lastDecodeMs,2000)
})

test('4 FPS 降档时保持一帧解码余量，轻微抖动不导致持续丢帧',async t=>{
  const f=fixture(t),{ws,handle}=await f.connect()
  ws.frame(0,{timestamp:0})
  for(let n=1;n<=8;n++){
    f.advance(251);ws.frame(n,{key:false,timestamp:n*251});f.decoders[0].output()
  }
  assert.equal(f.images.length,8);assert.equal(handle.diagnostics().dropped.stale,0)
  assert.equal(handle.diagnostics().lastFrameIntervalMs,251)
})

test('自动档只在重复解码压力下降档，恢复计时可延长、手动切换立即取消',t=>{
  const code=readFileSync(new URL('../../server/preview-view.js',import.meta.url),'utf8')
  t.mock.timers.enable({apis:['setTimeout','Date'],now:10000})
  const create=runInNewContext(code.slice(0,code.indexOf('function renderPreview'))+';adaptivePreviewEdge',
    {performance:{now:Date.now},setTimeout,clearTimeout})
  const changes=[],auto=create(()=>changes.push(auto.limit(1920)))
  auto.pressure();t.mock.timers.tick(6000);auto.pressure();assert.equal(auto.limit(1280),1280)
  t.mock.timers.tick(200);auto.pressure();assert.deepEqual(changes,[960]);assert.equal(auto.limit(640),640)
  t.mock.timers.tick(15000);auto.pressure();t.mock.timers.tick(19999);assert.equal(auto.limit(1600),960)
  t.mock.timers.tick(1);assert.deepEqual(changes,[960,1920])
  auto.pressure();auto.pressure();auto.reset();t.mock.timers.tick(30000)
  assert.deepEqual(changes,[960,1920,960]);assert.equal(auto.limit(1600),1600)
})

test('预览拒绝跨域、明文、URL 携票和非安全上下文；同步取消不会连接',async t=>{
  const f=fixture(t)
  for(const bad of ['wss://other.test/view','ws://viewer.test/view',url+'?ticket='+ticket,url+'#'+ticket,'wss://user:'+ticket+'@viewer.test/view'])f.start({url:bad})
  f.start().close();await Promise.resolve()
  assert.equal(f.sockets.length,0);assert.equal(f.errors.length,5)
  assert.ok(f.errors.every(e=>e instanceof Error&&!e.message.includes(ticket)))
  Object.defineProperty(globalThis,'isSecureContext',{value:false});f.start();await Promise.resolve()
  assert.match(f.errors.at(-1).message,/HTTPS/);assert.equal(f.sockets.length,0)
})

test('预览拒绝未握手数据、畸形帧、错误回显；掉线和异步解码错误后清空画布',async t=>{
  const f=fixture(t)
  f.start();await Promise.resolve();f.sockets[0].onopen();f.sockets[0].frame(1)
  assert.equal(f.decoders.length,0);assert.ok(f.sockets[0].closed)
  for(const fail of [ws=>ws.message(ticket),ws=>ws.message(new ArrayBuffer(1)),
    ws=>ws.onclose({reason:ticket}),()=>f.decoders.at(-1).cb.error(new Error(ticket))]){
    const {ws}=await f.connect();ws.frame(1);f.decoders.at(-1).output();assert.ok(f.pixels())
    fail(ws);assert.equal(f.pixels(),false);assert.ok(ws.closed&&f.decoders.at(-1).closed)
  }
  assert.equal(f.errors.length,5);assert.ok(f.errors.every(e=>!e.message.includes(ticket)))
})
