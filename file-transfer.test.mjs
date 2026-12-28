import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,mkdir,writeFile,rm,readdir} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {randomBytes,randomUUID} from 'node:crypto'
import {transfers} from './server/files.mjs'
import {fileEndpoint} from './packages/client-core/files.mjs'
import {fileLane,packet,frame} from './packages/protocol/file-transfer.mjs'
import {hash,block} from './packages/protocol/file-store.mjs'
import {validUpload,validBrowser,needsBrowserFlow} from './packages/protocol/browser.mjs'

async function pair(t){
  const dir=await mkdtemp(join(tmpdir(),'cw-flow-')),local=join(dir,'local'),remote=join(dir,'remote')
  await mkdir(local);await mkdir(remote)
  const live=new Map(),svc=transfers(live,local),s={target:'test'},events=[]
  let online=true,ready=true,abort,client,active=0
  const tools=['file_push','file_pull','browser_upload'].map(name=>({name}))
  const browser={status:()=>({flowV:1,selected:'user'}),async callTool({name,arguments:a}){
    if(name==='upload_commit'){
      for(const p of a.files)assert(p.startsWith(join(dir,'upload-cache')))
      events.push(await Promise.all(a.files.map(p=>readFile(p,'utf8'))))
    }
    return {content:[{type:'text',text:'{}'}]}
  }}
  const decode=b=>Buffer.isBuffer(b)?packet(b):JSON.parse(b).file
  const p={tools,pending:new Map(),socket:{readyState:1,send:b=>void client.receive(decode(b))}}
  p.fileLane=fileLane(p.socket);live.set(s.target,p)
  const socket={readyState:1,send:b=>p.fileLane.receive(decode(b))}
  client=fileEndpoint({socket,dir,browser,root:remote,isActive:()=>online&&ready,begin(){active++;return ()=>active--}})
  t.after(async()=>{client.close();await rm(dir,{recursive:true,force:true})})
  async function call(name,args,interrupt=false){
    const ctrl=new AbortController()
    const result=await svc.call(s,p,{name,arguments:args,_meta:{progressToken:1}},{signal:ctrl.signal,async sendNotification(m){
      events.push(m.params.progress)
      if(interrupt&&m.params.progress===0)ctrl.abort()
    }},()=>online?p:null)
    return JSON.parse(result.content[0].text)
  }
  return {s,dir,local,remote,call,events,p,svc,active:()=>active,revoke(){ready=false;client.check()},grant(){ready=true}}
}
test('both directions resume verified device or Hub prefixes and report progress',async t=>{
  const q=await pair(t),bytes=randomBytes(block*3+5);await writeFile(join(q.local,'x'),bytes)
  for(const [name,source,target] of [['file_push','x','to-pc'],['file_pull','to-pc','to-hub']]){
    const dest=name==='file_push'?q.remote:q.local
    const send=q.p.socket.send;let count=0
    q.p.socket.send=b=>{if(++count===3)q.p.transfer.abort();else send(b)}
    const args={source,target,sha256:hash(bytes)}
    await assert.rejects(q.call(name,args));q.p.socket.send=send
    await assert.rejects(readFile(join(dest,target)))
    const r=await q.call(name,args);assert.equal(r.resumed,block);assert(r.verified)
    assert.deepEqual(await readFile(join(dest,target)),bytes);assert.equal(q.active(),0)
    assert.equal(q.events.at(-1),bytes.length)
  }
})
test('wrong digest, local revoke, session cleanup and no implicit browser file access',async t=>{
  const q=await pair(t);await writeFile(join(q.local,'one'),'1');await writeFile(join(q.local,'two'),'2')
  await assert.rejects(q.call('file_push',{source:'one',target:'x',sha256:hash('bad')}))
  q.revoke();await assert.rejects(q.call('file_push',{source:'one',target:'x'}));q.grant()
  const a={tab:1,selector:'input',files:['one','two']}
  assert(validUpload(a));assert(!validBrowser('browser_upload',a));assert(!validUpload({...a,ref:'r'}))
  await q.call('browser_upload',a);assert.deepEqual(q.events.at(-1),['1','2'])
  await q.call('file_push',{source:'one',target:'deliver'})
  q.svc.clear(q.s);assert(!q.s.files.size)
  for(let i=0;i<100&&(await readdir(join(q.dir,'upload-cache'))).length;i++)await new Promise(r=>setTimeout(r,5))
  assert.deepEqual(await readdir(join(q.dir,'upload-cache')),[])
  assert.equal(await readFile(join(q.remote,'deliver'),'utf8'),'1')
})
test('ordinary frames and legacy browser steps cannot opt into file operations',()=>{
  const id=randomUUID(),chunk=Buffer.from('123'),encoded=frame(id,12,chunk)
  assert.deepEqual(packet(encoded),{id,offset:12,data:chunk})
  assert.throws(()=>packet(encoded.subarray(0,40)));assert.throws(()=>frame(id,1,Buffer.alloc(block+1)))
  const batch=step=>({tab:1,steps:[step]})
  for(const step of [{action:'wait',gone:true},{action:'wait',stableMs:0},{action:'click',x:5,y:6,imageWidth:10}])assert(!validBrowser('browser_act',batch(step)))
  for(const step of [{action:'wait',stableMs:100},{action:'wait',url:'https://example.org'},{action:'click',x:5,y:6,imageWidth:10,imageHeight:20}]){
    assert(validBrowser('browser_act',batch(step)));assert(needsBrowserFlow('browser_act',batch(step)))
  }
})
