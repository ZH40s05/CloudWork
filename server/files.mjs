import {traffic} from '../packages/protocol/traffic-scheduler.mjs'
import {randomUUID} from 'node:crypto'
import {fileStore,transferRoot,hex,hash,block,maxFileBytes} from '../packages/protocol/file-store.mjs'
import {metadata,message,operation} from '../packages/protocol/file-transfer.mjs'
import {uploadTool,validUpload} from '../packages/protocol/browser.mjs'

const path={type:'string',minLength:1,maxLength:2048}
export const fileTools=['file_push','file_pull'].map(name=>({name,
  description:(name==='file_push'?'Hub → 所选设备':'所选设备 → Hub')+'，source / target 分别相对于两端文件交换目录（默认 Downloads/CloudWork，Dev 设备用 Downloads/CloudWorkDev）。不覆盖，最多 1 GiB。自动分块校验；同一会话用相同参数继续未完成的传输。sha256 可指定预期摘要。',
  inputSchema:{type:'object',properties:{source:path,target:path,sha256:{type:'string',pattern:'^[a-f0-9]{64}$'}},required:['source','target'],additionalProperties:false}
}))
export const transferTools=[...fileTools,uploadTool]
const goodPath=p=>typeof p==='string'&&p.length>0&&p.length<=2048
function valid(name,args){
  return operation(name)&&(name==='browser_upload'?validUpload(args):!!args&&goodPath(args.source)&&goodPath(args.target)&&
    (args.sha256===undefined||hex(args.sha256))&&Object.keys(args).every(k=>['source','target','sha256'].includes(k)))
}
const summary=({size,sha256,name})=>({name,size,sha256})
const result=r=>({content:[{type:'text',text:JSON.stringify(r)}]})
const fail=()=>{throw Error('分块确认或文件摘要无效，未确认交付')}

export function transfers(live,root=transferRoot(false)){
  const store=fileStore(root)
  let swept=0
  function clear(s){
    for(const [target,owner] of s.files||[]){
      const p=live.get(target)
      if(p?.transfer?.owner===owner)p.transfer.abort()
      if(p?.fileLane&&p.socket.readyState===1)p.socket.send(message({op:'discard',owner}))
      void store.discard(owner).catch(()=>{})
    }
    s.files?.clear()
  }
  async function call(s,p,{name,arguments:a,_meta},ctx,selected){
    if(!valid(name,a)||!p.fileLane)throw Error('文件操作参数无效')
    const upload=name==='browser_upload',pull=name==='file_pull'
    if(p.transfer||p.handoff?.()||upload&&p.pending.has('browser'))throw Error('设备正忙')
    if(Date.now()-swept>600000){swept=Date.now();void store.sweep().catch(()=>{})}
    s.files??=new Map()
    if(!s.files.has(s.target))s.files.set(s.target,hash(randomUUID()))
    const target=s.target,owner=s.files.get(target),controller=new AbortController(),abort=()=>controller.abort()
    const signal=AbortSignal.any([controller.signal,ctx.signal,AbortSignal.timeout(15*60*1000)])
    const still=()=>selected()===p&&p.tools.some(t=>t.name===name)&&s.files.get(target)===owner
    function check(){if(!still())abort();signal.throwIfAborted()}
    async function ask(payload){check();const r=await p.fileLane.ask(payload,signal);check();return r}
    let total=0,progress=0,last=0,done=false
    function report(bytes){
      progress+=bytes
      const progressToken=_meta?.progressToken
      if(progressToken===undefined||progress!==total&&Date.now()-last<500)return
      last=Date.now();void ctx.sendNotification({method:'notifications/progress',params:{progressToken,progress,total}}).catch(()=>{})
    }
    p.transfer={name,owner,abort}
    const handles=[]
    try{
      if(pull){
        const m=await ask({op:'start',name,path:a.source,owner})
        if(!metadata(m)||a.sha256&&a.sha256!==m.sha256)fail()
        total=m.size
        const out=await store.sink(a.target,m,owner,signal);handles.push(out)
        const resumed=out.offset;report(resumed)
        while(out.offset<total){
          const length=Math.min(block,traffic(p.socket).blockSize(),total-out.offset)
          const r=await ask({op:'read',offset:out.offset,length})
          if(!Buffer.isBuffer(r.data)||r.offset!==out.offset||r.data.length!==length)fail()
          await out.write(r.offset,r.data);report(length)
        }
        if(!(await ask({op:'finish'})).done)fail()
        done=true;check();await out.commit()
        return result({path:a.target,size:total,sha256:m.sha256,resumed,verified:true})
      }
      for(const file of upload?a.files:[a.source]){
        check();const src=await store.source(file,signal);handles.push(src);total+=src.size
        if(total>maxFileBytes||a.sha256&&a.sha256!==src.sha256)fail()
      }
      const files=handles.map(summary)
      const locator=upload?{tab:a.tab,ref:a.ref,selector:a.selector}:undefined
      let ack=await ask({op:'start',owner,name,path:a.target,locator,files})
      if(upload&&ack.done&&ack.result?.isError){done=true;return ack.result}
      const resumed=ack.offset
      for(const src of handles){
        let offset=ack.offset
        if(!Number.isSafeInteger(offset)||offset<0||offset>src.size)fail()
        report(offset)
        while(offset<src.size){
          const data=await src.read(offset,Math.min(block,traffic(p.socket).blockSize(),src.size-offset))
          ack=await ask({data,offset});offset+=data.length
          if(ack.offset!==offset)fail()
          report(data.length)
        }
        ack=await ask({op:'commit'})
      }
      if(ack.done!==true)fail()
      done=true
      if(!upload)return result({path:a.target,...files[0],resumed,verified:true})
      if(!Array.isArray(ack.result?.content)||ack.result.content.length!==1||ack.result.content[0].type!=='text')fail()
      return ack.result
    }catch(e){
      if(e.code==='ENOENT')throw Error('文件交换目录下没有该文件，请检查源路径')
      if(e.code==='EEXIST')throw Error('目标已存在，不覆盖')
      if(signal.aborted)throw Error('文件操作已中止，请核实目标状态，勿重放网页操作')
      if(e.code)throw Error('文件操作失败，请检查交换目录、磁盘与访问权限')
      throw e
    }finally{
      if(!done&&p.socket.readyState===1)p.socket.send(message({op:'stop'}))
      await Promise.allSettled(handles.map(h=>h.close()))
      if(!s.files.has(target))await store.discard(owner).catch(()=>{})
      delete p.transfer
    }
  }
  return {clear,call}
}
