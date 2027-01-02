import {traffic} from '../protocol/traffic-scheduler.mjs'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {fileStore,transferRoot,staging,hex,fileName,maxFileBytes} from '../protocol/file-store.mjs'
import {frame,message,metadata,ticket,operation} from '../protocol/file-transfer.mjs'
import {validUpload} from '../protocol/browser.mjs'

// The browser never receives a caller-supplied device path. Its input is pinned before transfer.
export function fileEndpoint({socket,dir,dev,isActive,begin,browser,root=transferRoot(true,dev)}){
  const store=fileStore(root),temp=staging(dir)
  let job,busy=false,closed=false
  const clean=owner=>Promise.allSettled([store.discard(owner),temp.discard(owner)])
  const sweep=()=>{if(!job)void Promise.allSettled([store.sweep(),temp.sweep()])}
  sweep();const gc=setInterval(sweep,15*60*1000).unref()
  function allowed(j){
    if(closed||j.ctrl.signal.aborted||socket.readyState!==1)return false
    if(!j.upload)return isActive('ssh')
    const s=browser?.status()
    return isActive('browser')&&s?.flowV===1&&s.selected===j.profile
  }
  async function finish(j){
    if(j.closing)return j.closing
    j.closing=(async()=>{
      clearTimeout(j.expiry);j.ctrl.abort()
      await j.io?.close().catch(()=>{});j.end?.()
      if(job===j)job=null
      if(j.forget)await clean(j.owner)
    })()
    return j.closing
  }
  function stop(){
    if(!job)return
    job.ctrl.abort();if(!busy)void finish(job)
  }
  function check(j){if(!allowed(j))throw Error('inactive')}
  function touch(j){clearTimeout(j.expiry);j.expiry=setTimeout(stop,90000).unref()}
  const openSink=(j,i)=>j.store.sink(j.upload?join(String(i),j.files[i].name):j.target,j.files[i],j.owner,j.ctrl.signal)
  async function start(j,m){
    const {name,files,owner,path,locator}=m
    if(!operation(name)||!hex(owner))throw Error('invalid')
    Object.assign(j,{name,owner,upload:name==='browser_upload',profile:browser?.status().selected,store,files,target:path,index:0})
    check(j);j.end=await begin?.({name,arguments:{}},()=>allowed(j));check(j)
    if(name==='file_pull'){
      j.io=await store.source(path,j.ctrl.signal)
      return {size:j.io.size,sha256:j.io.sha256}
    }
    if(!Array.isArray(files)||!files.length||files.length>8||files.some(f=>!metadata(f)||!fileName(f.name))||
      files.reduce((sum,f)=>sum+f.size,0)>maxFileBytes)throw Error('invalid')
    if(j.upload){
      const names=files.map(f=>f.name)
      if(!validUpload({...locator,files:names}))throw Error('invalid')
      j.ticket=randomUUID();j.tab=locator.tab
      // Capture the actual input, not just a selector that may point elsewhere after navigation.
      const ready=await browser.callTool({name:'upload_prepare',arguments:{...locator,files:names,ticket:j.ticket}},{signal:j.ctrl.signal})
      if(ready.isError)return {result:ready,done:true}
      check(j)
      const dir=join(await temp.prepare(owner),j.ticket)
      j.paths=names.map((n,i)=>join(dir,String(i),n));j.store=fileStore(dir)
    }else if(files.length!==1)throw Error('invalid')
    j.io=await openSink(j,0);return {offset:j.io.offset}
  }
  async function step(j,m){
    check(j)
    if(j.name==='file_pull'){
      if(m.op==='read')return {data:await j.io.read(m.offset,m.length),offset:m.offset}
      if(m.op==='finish')return {done:true}
      throw Error('invalid')
    }
    if(Buffer.isBuffer(m.data)){await j.io.write(m.offset,m.data);return {offset:j.io.offset}}
    if(m.op!=='commit')throw Error('invalid')
    await j.io.commit();check(j)
    if(++j.index<j.files.length){j.io=await openSink(j,j.index);return {offset:j.io.offset}}
    if(!j.upload)return {done:true}
    const result=await browser.callTool({name:'upload_commit',arguments:{tab:j.tab,ticket:j.ticket,files:j.paths,sizes:j.files.map(f=>f.size)}},{signal:j.ctrl.signal})
    return {done:true,result}
  }
  async function receive(m){
    if(closed||!m)return
    if(m.op==='discard'&&hex(m.owner)){
      if(job?.owner===m.owner){job.forget=true;stop()}else await clean(m.owner)
      return
    }
    if(m.op==='stop'){stop();return}
    if(!ticket(m.id))return
    if(busy||job?.closing||!job&&m.op!=='start'){
      if(socket.readyState===1)socket.send(message({id:m.id,error:'busy'}))
      return
    }
    if(m.op==='start'&&!job)job={ctrl:new AbortController()}
    const j=job
    if(!j)return
    busy=true;touch(j)
    let reply
    try{
      if(m.op==='start'&&j.name)throw Error('busy')
      reply=m.op==='start'?await start(j,m):await step(j,m)
      check(j)
    }catch(e){reply={error:e.code==='EEXIST'||e.message==='目标已存在，不覆盖'?'exists':'invalid',done:true}}
    finally{
      if(reply?.done||j.ctrl.signal.aborted)await finish(j)
      busy=false
    }
    if(!closed&&socket.readyState===1){
      if(!reply.data)socket.send(message({...reply,id:m.id}))
      else if(!traffic(socket).enqueue(null,frame(m.id,reply.offset,reply.data),()=>job===j&&allowed(j)))socket.terminate?.()
    }
  }
  return {receive,check(){if(job&&!allowed(job))stop()},close(){closed=true;clearInterval(gc);stop()}}
}
