import {test} from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {execFileSync} from 'node:child_process'
import {accessUnits,dimensions,pointer,previewLaunch,screenTools} from './clients/portable/desktop.mjs'
import {parseFrame} from './packages/protocol/preview.mjs'

test('no display, Wayland and missing H.264 tools never advertise an X11 stream',()=>{
  const ok=(file,args)=>file==='xdotool'?'1920 1080':args.includes('-devices')?' x11grab ':' libx264 '
  const env={DISPLAY:':400'}
  assert.deepEqual(screenTools(env,'linux',ok),{capture:true,input:true,width:1920,height:1080})
  for(const e of [{},{...env,WAYLAND_DISPLAY:'wayland-0'},{...env,XDG_SESSION_TYPE:'wayland'}])assert.equal(screenTools(e,'linux',ok).capture,false)
  assert.equal(screenTools(env,'darwin',ok).capture,false)
  assert.equal(screenTools(env,'linux',()=>{throw Error()}).capture,false)
  assert.deepEqual(dimensions({width:1021,height:777},640),{width:640,height:488})
})

test('Annex B AUD and IDR boundaries survive every pipe split; excessive data rejected',()=>{
  const a=Buffer.from('0000000109f00000000167420000000168aa00000165ab','hex')
  const b=Buffer.from('0000000109f00000014112','hex')
  const stream=Buffer.concat([a,b,a])
  for(let i=0;i<stream.length;i++){
    const frames=[],push=accessUnits((data,key)=>frames.push({data,key}))
    push(stream.subarray(0,i));push(stream.subarray(i))
    assert.deepEqual(frames,[{data:a,key:true},{data:b,key:false}])
  }
  assert.throws(()=>accessUnits(()=>{})(Buffer.alloc(1024*1024+1)))
})

test('input has no shell interpolation or raw text in argv; touch, drag and disconnect release',()=>{
  const calls=[]
  const p=pointer({width:1920,height:1080},(file,args,stdin)=>calls.push({file,args,text:stdin?.toString()}))
  for(const line of ['click 70000 10','key 46 3','text YQo=','key 42; 7','touch 1 123 50','scroll 1 2 6','stop'])p.input(line)
  assert.equal(calls.length,0)
  p.input('touch 0 65535 65535');p.input('touch 1 20 210');p.release();p.release()
  assert.deepEqual(calls[0].args,['mousemove','1919','1079','mousedown','1'])
  assert.equal(calls.length,3);assert.deepEqual(calls[2].args,['mouseup','1'])
  p.input('text '+Buffer.from('你好 $()').toString('base64'))
  assert.equal(calls[3].text,'你好 $()');assert.ok(!calls[3].args.join(' ').includes('你好'))
  p.input('key 65 5');assert.deepEqual(calls.at(-1).args,['key','ctrl+shift+a'])
  p.input('drag 0 0 65535 65535');assert.deepEqual(calls.at(-1).args,['mouseup','1'])
})

test('isolated Xvfb: decode real CWV1, resize, normalized click, clean stop',{skip:process.env.CW_TEST_X11!=='1',timeout:20000},async()=>{
  const caps=screenTools();assert.ok(caps.capture)
  const child=previewLaunch(null,null,{stdio:['pipe','pipe','inherit']})
  const ended=once(child,'exit')
  let bytes=Buffer.alloc(0),count=0
  const timer=setTimeout(()=>child.kill(),15000)
  try{
    child.stdin.write('start 640\n')
    for await(const chunk of child.stdout){
      bytes=Buffer.concat([bytes,chunk])
      while(bytes.length>=4&&bytes.length>=4+bytes.readUInt32LE()){
        const end=4+bytes.readUInt32LE(),m=parseFrame(bytes.subarray(4,end));bytes=bytes.subarray(end)
        assert.equal(m.seq,++count)
        if(count===1){
          assert.equal(m.key,true);assert.equal(m.width,640)
          execFileSync('ffmpeg',['-loglevel','error','-threads','1','-f','h264','-i','pipe:0','-f','null','-'],{input:m.data})
          child.stdin.write('click 65535 65535\nsize 960\n')
        }
        if(m.width===960){
          const cursor=execFileSync('xdotool',['getmouselocation','--shell'],{encoding:'utf8'})
          assert.ok(cursor.includes(`X=${caps.width-1}\nY=${caps.height-1}\n`))
          child.stdin.end('stop\n');assert.equal((await ended)[0],0);return
        }
      }
    }
    assert.fail('stopped before resize')
  }finally{clearTimeout(timer);if(child.exitCode===null)child.kill()}
})
