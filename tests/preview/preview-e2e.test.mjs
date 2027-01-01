import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {EventEmitter,once} from 'node:events'
import {mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {PassThrough} from 'node:stream'
import WebSocket from 'ws'
import {credential,introduce} from '../../pair-fixture.mjs'
import {hub} from '../../server/hub.mjs'
import {createPreview} from '../../packages/client-core/preview.mjs'
import {makeFrame} from '../../packages/protocol/preview.mjs'
import {openPreview} from '../../packages/preview-sdk/preview.mjs'

// Only the native producer and browser codec are stand-ins. Exercise all three real sockets.
test('插件专用授权：签名控制 → 独立 WSS 上行 → Hub → SDK；重签回收生产者',{timeout:10000},async t=>{
  const pem=execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes',
    '-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout','-','-out','-'],{stdio:['ignore','pipe','pipe']})
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'cw-preview-e2e-')),h=hub(dir,{key:pem,cert:pem})
  let viewer,socket
  t.after(async()=>{
    viewer?.close();socket?.terminate()
    for(const s of h.ws.clients)s.terminate()
    await Promise.all([h.edge,h.web,h.ws].map(s=>new Promise(resolve=>s.close(resolve))))
    assert.equal(realpathSync(dir),dir);rmSync(dir,{recursive:true})
  })
  for(const s of [h.edge,h.web]){s.listen(0,'127.0.0.1');await once(s,'listening')}
  const endpoint=new URL('wss://127.0.0.1:'+h.edge.address().port+'/device')
  const origin='http://127.0.0.1:'+h.web.address().port
  const api=async(path,data={},headers={'x-cloudwork':h.admin})=>{
    const r=await fetch(origin+'/'+path,{method:'POST',headers,body:JSON.stringify(data)})
    assert.equal(r.status,200,path);return r.json()
  }
  socket=new WebSocket(endpoint,{ca:pem});await once(socket,'open')
  const policy={master:true,ssh:true,cua:false,foreground:false,usb:false,usbReceive:false}
  const {paired:id,previewV}=await introduce(socket,{enroll:true,password:await credential(api),tools:[],policyV:2,previewV:1,policy})
  assert.equal(previewV,1)
  const stopped=Promise.withResolvers(),shown=Promise.withResolvers(),closed=Promise.withResolvers()
  const data=Uint8Array.of(0,0,1,103,66,0,31,0,0,1,104,206,0,0,1,101,136)
  const frame=makeFrame({key:true,width:640,height:360,seq:1,timestamp:20,data})
  let launches=0
  function launch(){
    launches++
    const stdin=new PassThrough(),stdout=new PassThrough(),proc=Object.assign(new EventEmitter(),{stdin,stdout,kill(){}})
    stdin.on('data',cmd=>{
      if(cmd.toString()==='start\n'){
        const length=Buffer.alloc(4);length.writeUInt32LE(frame.length)
        stdout.write(length);stdout.write(frame)
      }else if(cmd.toString()==='stop\n'){stopped.resolve();queueMicrotask(()=>proc.emit('exit',0))}
    })
    return proc
  }
  const client=createPreview({socket,endpoint,ca:pem,launch,trusted:()=>true,ui:{previewAllowed:()=>true,previewStatus(){}}})
  socket.on('message',raw=>{const {preview}=JSON.parse(raw);if(preview)client.receive(preview)})
  client.paired(true);client.refresh();const flushed=once(socket,'pong');socket.ping();await flushed
  const {token}=await api('api/v1/preview/grant',{id})
  const {ticket}=await api('api/v1/preview/tickets',{id},{authorization:'Bearer '+token})
  assert.equal(launches,0)
  const env={WebSocket,location:new URL(origin),isSecureContext:true,EncodedVideoChunk:class {constructor(fields){Object.assign(this,fields)}},
    VideoDecoder:class {constructor({output}){this.output=output}configure(c){this.codec=c.codec}close(){}
      decode(chunk){this.output({codec:this.codec,data:chunk.data,close(){}})}}}
  for(const [key,value] of Object.entries(env)){
    const old=Object.getOwnPropertyDescriptor(globalThis,key)
    Object.defineProperty(globalThis,key,{value,configurable:true})
    t.after(()=>{if(old)Object.defineProperty(globalThis,key,old);else delete globalThis[key]})
  }
  const canvas={getContext:()=>({drawImage:image=>shown.resolve(image)})}
  viewer=openPreview({canvas,ticket,url:origin.replace('http','ws')+'/api/v1/preview',onError:shown.reject,
    onState:state=>{if(state==='closed')closed.resolve()}})
  const image=await shown.promise
  assert.equal(image.codec,'avc1.42001f');assert.deepEqual(image.data,data);assert.equal(launches,1)
  assert.equal((await api('list'))[0].preview.viewers,1)
  await api('api/v1/preview/grant',{id});await Promise.all([stopped.promise,closed.promise])
  assert.equal((await api('list'))[0].preview.viewers,0);assert.equal(socket.readyState,1)
})
