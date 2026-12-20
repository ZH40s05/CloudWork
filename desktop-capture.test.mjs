import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import WebSocket from 'ws'
import {attach,combine} from './packages/client-core/device.mjs'
import {activityTracker} from './clients/windows/tray.mjs'
import {desktopReader} from './clients/windows/desktop-capture.mjs'

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64')
const stdout=Buffer.concat([Buffer.from([2,0,0,0,2,0,0,0]),png])
const params={name:'get_desktop_state',arguments:{max_image_dimension:1,session:'private'}}
const meta={platform:'windows',display:'primary',capture_id:'driver-id',screen_width:2,screen_height:2,
  screenshot_width:1,screenshot_height:1,screenshot_mime_type:'image/png'}
const original={structuredContent:meta,content:[{type:'image',mimeType:'image/png',data:'driver'},{type:'text',text:'dimensions'}]}

function harness(execute,{allow=()=>true,reply=original}={}){
  const events=[],calls=[],frames=[]
  const reader=desktopReader(process.execPath,execute)
  const tracker=activityTracker(msg=>{
    events.push(msg)
    if(msg.type==='activity')queueMicrotask(()=>tracker.painted(msg.id,msg.nativeRead?123:0))
  },{reader})
  const socket=new EventEmitter()
  socket.readyState=WebSocket.OPEN
  socket.send=s=>frames.push(JSON.parse(s))
  socket.terminate=()=>assert.fail('unexpected close')
  const driver={tools:[{name:params.name}],client:{callTool:async p=>{calls.push(p);return reply}}}
  attach(socket,combine({tools:[]},driver,allow),{},()=>true,()=>{},tracker.begin)
  const receive=msg=>socket.listeners('message')[0](JSON.stringify(msg),false)
  const ready=receive({paired:'test'})
  return {events,calls,tracker,async run(p=params){
    await ready;await receive({key:'k',params:p});return frames.at(-1).result
  }}
}

test('WGC 替换匹配的 PNG，保留一次驱动调用和原始坐标元数据',async()=>{
  const invocations=[]
  const h=harness(async (exe,args,opts)=>{invocations.push({args,hidden:opts.windowsHide});return {stdout}})
  const result=await h.run()
  assert.deepEqual(h.calls,[params])
  assert.deepEqual(invocations,[{args:['123',String(process.ppid),'1'],hidden:true}])
  assert.deepEqual(result.structuredContent,meta)
  assert.equal(result.content[0].data,png.toString('base64'))
  assert.deepEqual(result.content[1],original.content[1])
  assert.deepEqual(h.events,[{type:'activity',id:1,mode:'foreground',nativeRead:true},{type:'end',id:1}])
})

test('E_NOINTERFACE 只探测一次，自动回到原有临时排除，不重放驱动调用',async()=>{
  let probes=0
  const h=harness(async()=>{probes++;throw Object.assign(Error('unavailable'),{code:2})})
  assert.deepEqual(await h.run(),original);assert.deepEqual(await h.run(),original)
  assert.equal(probes,1);assert.equal(h.calls.length,2)
  assert.deepEqual(h.events.filter(e=>e.type==='activity').map(e=>e.desktopRead),[undefined,true,true])
})

test('截图超时、内容截断、权限关闭和输出文件请求均安全处理',async()=>{
  for(const execute of [async()=>{throw Error()},async()=>({stdout:stdout.subarray(0,32)})]){
    const h=harness(execute)
    assert.deepEqual(await h.run(),original);assert.equal(h.events.at(-2).desktopRead,true)
  }
  let probes=0
  const never=async()=>{probes++;return {stdout}}
  const denied=harness(never,{allow:()=>false})
  assert.equal((await denied.run()).isError,true);assert.equal(denied.calls.length,0)
  const file=harness(never)
  await file.run({...params,arguments:{screenshot_out_file:'test.png'}})
  assert.equal(file.events[0].desktopRead,true);assert.equal(probes,0)
})

test('不替换驱动错误、非主屏或分辨率不匹配的帧',async()=>{
  for(const reply of [{...original,isError:true},
    ...[{display:'other'},{screen_width:3},{screenshot_height:2}].map(m=>({...original,structuredContent:{...meta,...m}}))]){
    const h=harness(async()=>({stdout}),{reply})
    assert.deepEqual(await h.run(),reply)
  }
})

test('断线取消读取，不得补发旧会话的全局排除事件',async()=>{
  const events=[]
  const reader={accepts:()=>true,read:async(hwnd,cap,signal)=>{
    tracker.reset();assert.equal(signal.aborted,true);return null
  }}
  const tracker=activityTracker(e=>events.push(e),{reader})
  const pending=tracker.begin(params);tracker.painted(1,123)
  assert.equal(await pending,undefined)
  assert.deepEqual(events.map(e=>e.type),['activity','idle'])
})
