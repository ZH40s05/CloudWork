import {existsSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {usbTools,newLease,unframe,validateUsb,frame} from '../packages/protocol/usb.mjs'
import {createCdcBridge} from '../packages/protocol/usb-cdc.mjs'
import {createUsbPerf} from '../packages/protocol/usb-perf.mjs'
import {traffic} from '../packages/protocol/traffic-scheduler.mjs'
export function createUsbRouter({live,list,local,journal,cdc=process.env.CW_USB_CDC??'auto'}={}){
  const perf=createUsbPerf()
  const leases=new Map(),participants=new Map(),pending=new Map(),closing=new Map()
  const endpoint=id=>{const p=id==='server'?local:live.get(id);return p?.usbEnabled&&!p.usbPaused?p:undefined}

  // Fixed buckets only: never retain identifiers, payloads, errors or per-lease samples.
  const stages={}
  for(const name of ['preflight','export','import','releaseSource','releaseTarget','receipt','persist'])
    stages[name]={count:0,failed:0,lastMs:0,maxMs:0,totalMs:0}
  const stats={stages,lastFailure:null,bytes:{toSource:0,toTarget:0},droppedFrames:0,cleanupRetries:0,
    interruptions:{source:0,target:0,backpressure:0}}
  function diagnostics(){
    let pendingCleanup=0
    for(const lease of leases.values())if(lease.state==='cleanup_failed')pendingCleanup++
    const snapshot=structuredClone(stats)
    // Round the snapshot only, so short operations still contribute to the total.
    for(const row of Object.values(snapshot.stages)){
      for(const field of ['lastMs','maxMs','totalMs'])row[field]=Math.round(row[field]*100)/100
    }
    return {...snapshot,pendingCleanup,requests:perf.snapshot()}
  }
  function begin(name){
    const start=performance.now(),row=stages[name]
    return ok=>{
      const elapsed=performance.now()-start
      row.count++;row.lastMs=elapsed;row.maxMs=Math.max(row.maxMs,elapsed)
      row.totalMs+=elapsed
      if(!ok){row.failed++;stats.lastFailure=name}
    }
  }
  function interrupt(ends,peer){
    if(ends.closing)return
    stats.interruptions[peer===ends.source?'source':'target']++
    stats.lastFailure='relay'
  }

  // Write the intended participants before dispatch. After restart never resume a relay.
  function persist(){
    if(!journal)return
    const done=begin('persist')
    try{
      const rows=Array.from(leases.values(),({leaseId,source,target,busid,createdAt})=>
        ({leaseId,source,target,busid,createdAt,waiting:[...pending.get(leaseId)]}))
      writeFileSync(journal+'.new',JSON.stringify(rows),{mode:0o600,flush:true})
      renameSync(journal+'.new',journal)
    }catch(e){done(false);throw e}
    done(true)
  }
  if(journal&&existsSync(journal)){
    for(const {waiting,...row} of JSON.parse(readFileSync(journal,'utf8'))){
      if(!validateUsb('usb_release',{leaseId:row.leaseId})||!Array.isArray(waiting)||!waiting.length||
         !waiting.every(id=>id&&(id===row.source||id===row.target)))throw Error('USB/IP 恢复记录无效')
      leases.set(row.leaseId,{...row,state:'cleanup_failed',cleanupError:'服务已重启，未确认原生资源归还，请核对两端。'})
      pending.set(row.leaseId,new Set(waiting))
    }
  }
  function finish(id){
    clearTimeout(rechecks.get(id)?.timer);rechecks.delete(id)
    leases.delete(id);pending.delete(id);participants.delete(id)
  }
  // The endpoint opts in only for a Windows export with a local capture receipt.
  // Recheck the outstanding source, never a live relay or a receiver's slot.
  const nativeReports=new WeakMap(),rechecks=new Map()
  function scheduleNativeCheck(lease,peer){
    if(!peer||peer.temporary||lease.state!=='cleanup_failed')return
    const {leaseId:id,source,busid}=lease,waiting=pending.get(id)
    if(source!==peer.id||waiting?.size!==1||!waiting.has(source)||nativeReports.get(peer)?.get(id)!==busid)return
    const previous=rechecks.get(id)
    if(previous?.peer===peer&&previous.timer)return
    clearTimeout(previous?.timer)
    const delay=previous?.peer===peer?Math.min(previous.delay*3,60000):1000
    const timer=setTimeout(()=>{
      rechecks.delete(id)
      if(endpoint(source)!==peer||peer.usb?.platform!=='win32'||!peer.usb.canExport||
        nativeReports.get(peer)?.get(id)!==busid||leases.get(id)!==lease||lease.state!=='cleanup_failed')return
      rechecks.set(id,{peer,delay})
      void release(id).catch(()=>{}) // release persists the failure and schedules the next check.
    },delay)
    timer.unref?.()
    rechecks.set(id,{peer,delay,timer})
  }
  async function inventory(){
    await local?.refreshUsb?.()
    const rows=[{id:'server',name:'CloudWork 服务器本机',online:true,capabilities:endpoint('server')?['usb']:[]},...list()]
    const visible=new Set(rows.map(row=>row.id))
    return Promise.all(rows.map(async d=>{
      const p=endpoint(d.id);let devices=[]
      if(p?.usb.canExport)try{const response=await p.usbCall({op:'list'},'listResult');devices=Array.isArray(response?.devices)?response.devices:[]}catch(e){devices=[{error:e.message}]}
      return {...d,usb:p?{...p.usb,devices}:null,leases:[...leases.values()].filter(x=>x.source===d.id||x.target===d.id||
        (d.id==='server'&&!visible.has(x.source)&&!visible.has(x.target))).map(x=>({...x}))}
    }))
  }
  async function move(args){
    const checked=begin('preflight')
    let source,target
    try{
      if(!validateUsb('usb_move',args))throw Error('USB/IP 流转参数无效')
      if(args.source==='server'||args.target==='server')await local?.refreshUsb?.()
      source=endpoint(args.source);target=endpoint(args.target)
      if(source?.handoff?.()||target?.handoff?.())throw Error('设备正在交接安装，请稍后重试')
      if(!source?.usb?.canExport||!target?.usb?.canImport)throw Error('USB/IP 源端不支持导出或目标端不支持导入，或端点未授权、已暂停或离线')
      if(source.usb.lifecycle!==1||target.usb.lifecycle!==1)throw Error('请先升级两端 CloudWork USB/IP 实现')
      if([...leases.values()].some(x=>x.source===args.source&&x.busid===args.busid))throw Error('设备已有 USB/IP 租约')
      if([...leases.values()].some(x=>x.state==='cleanup_failed'&&x.busid===args.busid&&
        [x.source,x.target].some(id=>id===args.source||id===args.target)))throw Error('该端点有待核实的 USB/IP 清理记录，请先完成恢复')
    }catch(e){checked(false);throw e}
    checked(true)
    const lease=newLease(args),id=lease.leaseId,ends={source,target,opened:new Set()}
    ends.inspect=['esp32s3','observe','auto'].includes(cdc)&&!source.temporary&&!target.temporary&&
      [source,target].every(p=>p.usb.platform==='win32'&&(p.usb.cdcV===1||(cdc!=='auto'&&p.version==='0.6.1')))
    leases.set(id,lease);participants.set(id,ends)
    pending.set(id,new Set([args.source]))
    try{persist()}catch(e){finish(id);throw e}
    const check=()=>{if(ends.closing||endpoint(args.source)!==source||endpoint(args.target)!==target||!source.usb?.canExport||!target.usb?.canImport)throw Error('USB/IP 租约已取消或端点不可用')}
    let done=begin('export')
    try{
      ends.opened.add(source);await source.usbCall({op:'export',leaseId:id,busid:args.busid,bind:args.bind!==false},'ready')
      check();lease.state='exported'
      done(true);done=null
      pending.get(id).add(args.target)
      try{persist()}catch(e){pending.get(id).delete(args.target);throw e}
      done=begin('import')
      ends.opened.add(target);await target.usbCall({op:'import',leaseId:id,busid:args.busid},'attached')
      check();lease.state='attached';done(true);return {...lease}
    }catch(e){
      done?.(false)
      let failure=e.message
      if(participants.has(id))try{await release(id)}catch(cleanup){failure+='；'+cleanup.message}
      if(ends.exportError)failure+='；源端：'+ends.exportError
      throw failure===e.message?e:Error(failure)
    }
  }
  async function release(leaseId){
    if(closing.has(leaseId))return closing.get(leaseId)
    const lease=leases.get(leaseId),ends=participants.get(leaseId)
    if(!lease)throw Error('USB/IP 租约不存在')
    const retry=lease.state==='cleanup_failed'
    if(retry)stats.cleanupRetries++
    if(ends?.bridge&&journal&&process.env.CW_USB_PERF_LOG==='1'){
      // Optional latest-only snapshot. Diagnostics must never interfere with device recovery.
      try{
        const path=journal+'.perf'
        writeFileSync(path+'.tmp',JSON.stringify({bridge:ends.bridge.snapshot(),requests:perf.snapshot()}),{mode:0o600,flag:'wx'})
        renameSync(path+'.tmp',path)
      }catch{}
    }
    ends?.bridge?.close()
    // A guest ID is single-use. Require explicit evidence on both ends even
    // for the first release; never infer native cleanup from a closed channel.
    const verify=retry||ends?.source.temporary||ends?.target.temporary
    lease.state='releasing'
    const waiting=pending.get(leaseId)
    const task=Promise.resolve().then(async()=>{
      const results=await Promise.allSettled([...waiting].map(async id=>{
        const side=id===lease.source?'source':'target'
        const done=begin(side==='source'?'releaseSource':'releaseTarget')
        try{
          // First cancellation must reach the original connection even during revocation.
          const p=retry?endpoint(id):ends[side]
          if(!p||(p.socket&&p.socket.readyState!==1))throw Error('端点离线或已撤权：'+id)
          p.cancelUsb?.(leaseId)
          if(ends?.failures?.has(p))throw Error(ends.failures.get(p))
          const reply=await p.usbCall({op:'release',leaseId,verify:true,retry},'released')
          if(p===ends?.source&&typeof reply?.exportError==='string')ends.exportError=reply.exportError.slice(0,512)
          if(ends?.failures?.has(p))throw Error(ends.failures.get(p))
          if(verify&&reply?.confirmed!==true)throw Error('端点未提供恢复凭据，请核实本机状态：'+id)
        }catch(e){done(false);throw e}
        done(true);return id
      }))
      for(const result of results)if(result.status==='fulfilled')waiting.delete(result.value)
      const errors=results.filter(r=>r.status==='rejected').map(r=>r.reason.message)
      participants.delete(leaseId)
      if(errors.length){
        lease.state='cleanup_failed'
        lease.cleanupError='USB/IP 已停止中继，但未确认端点清理：'+errors.join('；')
        lease.firstError??=lease.cleanupError
        const source=lease.source==='server'?local:live.get(lease.source)
        scheduleNativeCheck(lease,source)
        // A replacement can report its receipts before the other endpoint finishes draining.
        if(source&&source!==ends?.source&&proofEnabled.has(source))queueProof(source)
      }else finish(leaseId)
      persist()
      if(errors.length)throw Error(lease.cleanupError)
      return {leaseId,released:true}
    }).finally(()=>closing.delete(leaseId))
    if(ends)ends.closing=task
    closing.set(leaseId,task);return task
  }
  function relay(peer,data){
    const packet=unframe(data);if(!packet)return false
    const ends=participants.get(packet.leaseId),lease=leases.get(packet.leaseId)
    if(!ends){stats.droppedFrames++;return true} // A late frame is not a new relay failure.
    if(peer!==ends.source&&peer!==ends.target){stats.droppedFrames++;return false}
    if(ends.closing||!ends.opened.has(ends.target)||endpoint(lease.source)!==ends.source||endpoint(lease.target)!==ends.target||
       !ends.source.usb?.canExport||!ends.target.usb?.canImport){stats.droppedFrames++;return true}
    const {leaseId}=packet
    const authorized=()=>!ends.closing&&participants.get(leaseId)===ends&&
      endpoint(lease.source)===ends.source&&endpoint(lease.target)===ends.target&&ends.source.usb?.canExport&&ends.target.usb?.canImport
    const send=(other,payload)=>{
      if(!authorized()||other.socket&&other.socket.readyState!==1){stats.droppedFrames++;return}
      if(other.receiveBinary)other.receiveBinary({leaseId,payload})
      else if(!other.socket||!traffic(other.socket).enqueue(leaseId,frame(leaseId,payload),authorized)){
        stats.droppedFrames++;stats.interruptions.backpressure++;stats.lastFailure='relay'
        void release(leaseId).catch(()=>{});return
      }
      const direction=other===ends.target?'toTarget':'toSource'
      stats.bytes[direction]=Math.min(Number.MAX_SAFE_INTEGER,stats.bytes[direction]+payload.length)
    }
    if(ends.inspect&&ends.bridge===undefined){
      // Capture the lease, not the first data frame. Recheck grants again at dequeue.
      ends.bridge=createCdcBridge({forward:b=>send(ends.source,b),deliver:b=>send(ends.target,b),
        accelerate:cdc!=='observe',onSample:perf.record})
    }
    try{
      if(ends.bridge){
        if(peer===ends.target)ends.bridge.request(packet.payload)
        else ends.bridge.response(packet.payload)
      }else send(peer===ends.source?ends.target:ends.source,packet.payload)
    }catch(e){
      stats.droppedFrames++;stats.lastFailure='relay';void release(leaseId).catch(()=>{});throw e
    }
    return true
  }
  function closed(peer,leaseId,error){
    const ends=participants.get(leaseId)
    if(!ends?.opened.has(peer))return
    interrupt(ends,peer)
    if(typeof error==='string'&&error){
      ends.failures??=new Map()
      ends.failures.set(peer,error.slice(0,512))
    }
    void release(leaseId).catch(()=>{})
  }
  function disconnected(peer,direction){
    if(direction!=='receive'){
      nativeReports.delete(peer)
      for(const [id,r] of rechecks)if(r.peer===peer){clearTimeout(r.timer);rechecks.delete(id)}
    }
    const work=[]
    for(const [id,ends] of participants){
      const match=direction==='receive'?ends.target===peer:direction==='send'?ends.source===peer:ends.source===peer||ends.target===peer
      if(match){interrupt(ends,peer);work.push(release(id))}
    }
    // Mark every matching relay as closing synchronously, then drain in parallel.
    // Failed releases stay in the recovery journal; completion is not a receipt.
    return Promise.allSettled(work)
  }
  // If the last WSS reply was lost, the original endpoint can already have a
  // completed journal entry. Query only that entry once per connection. Never
  // issue a release as a substitute for a missing local proof.
  const proofEnabled=new WeakSet(),probed=new WeakMap()
  const checking=new WeakSet(),again=new WeakSet()
  function queueProof(peer){
    if(!proofEnabled.has(peer)||peer.temporary)return
    if(checking.has(peer)){again.add(peer);return}
    checking.add(peer)
    queueMicrotask(()=>{void replayReceipts(peer).catch(()=>{}).finally(()=>{
      checking.delete(peer)
      if(again.delete(peer))queueProof(peer)
    })})
  }
  async function replayReceipts(peer){
    const current=()=>proofEnabled.has(peer)&&endpoint(peer.id)===peer&&peer.usb?.platform==='win32'&&peer.usb.canExport
    if(!current()||peer.temporary)return
    if(!probed.has(peer))probed.set(peer,new WeakSet())
    const checked=probed.get(peer)
    for(const [id,lease] of leases){
      const pendingSource=()=>current()&&leases.get(id)===lease&&lease.state==='cleanup_failed'&&
        lease.source===peer.id&&pending.get(id)?.size===1&&pending.get(id).has(peer.id)&&!nativeReports.get(peer)?.has(id)
      if(!pendingSource()||checked.has(lease))continue
      checked.add(lease)
      const done=begin('receipt')
      let result
      try{result=await peer.usbCall({op:'receipt',leaseId:id},'receiptResult')}
      catch{done(false);continue} // One missing receipt cannot block unrelated leases.
      const confirmed=result?.confirmed===true&&pendingSource()
      done(confirmed)
      if(!confirmed)continue
      finish(id);persist()
    }
  }
  function note(peer,value,releaseProofV){
    if(!Array.isArray(value)||value.length>64||(peer.id==='server'?local:live.get(peer.id))!==peer)return
    const reports=new Map()
    nativeReports.set(peer,reports)
    let changed=false
    for(const x of value){
      if(!x||typeof x.leaseId!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x.leaseId)||
         typeof x.busid!=='string'||x.busid.length>31||!/^[0-9]+-[0-9]+(?:\.[0-9]+)*$/.test(x.busid))continue
      if(x.op==='export'&&x.nativeRecovery===true)reports.set(x.leaseId,x.busid)
      if(leases.has(x.leaseId))continue
      if([...pending.values()].filter(ids=>ids.has(peer.id)).length>=64)break
      const incoming=x.op==='import'
      leases.set(x.leaseId,{leaseId:x.leaseId,busid:x.busid,source:incoming?null:peer.id,target:incoming?peer.id:null,
        state:'cleanup_failed',createdAt:Date.now(),cleanupError:'端点报告未确认的资源，请检查本机设备状态。'})
      pending.set(x.leaseId,new Set([peer.id]))
      changed=true
    }
    if(changed)persist()
    for(const id of reports.keys())if(leases.has(id))scheduleNativeCheck(leases.get(id),peer)
    // The Hub applies the descriptor's current permissions immediately after note().
    if(releaseProofV===1){proofEnabled.add(peer);queueProof(peer)}
    else proofEnabled.delete(peer)
  }
  function resumed(peer){
    if(!peer.usbEnabled||peer.usbPaused||!peer.usb?.canExport)return
    queueProof(peer)
    for(const id of nativeReports.get(peer)?.keys()??[])if(leases.has(id))scheduleNativeCheck(leases.get(id),peer)
  }
  return {tools:usbTools,inventory,move,release,relay,closed,disconnected,note,resumed,leases,diagnostics}
}
