import {randomUUID} from 'node:crypto'
import {clientVersion,newer,stableRelease,windowsAsset} from '../packages/update.mjs'
import {legacySupported,legacyUpdate,needsBridge,bridgeRelease} from './legacy-update.mjs'
import {blockSize,encodeBlock} from '../packages/protocol/update-transfer.mjs'
import {updateCache} from './update-cache.mjs'

const finished=new Set(['succeeded','failed','unknown'])
const errors={busy:'设备正在使用或有其他更新任务，未安装',cancelled:'已暂停、断开或撤销授权，未安装',
  source:'客户端无法核实所选正式版，未安装',download:'客户端下载或校验失败，未安装',
  transfer:'设备接收或校验升级包失败，未安装',
  cleanup:'本机 USB 清理未确认，未安装',guard:'安装守护未能接管，请核对客户端状态',
  timeout:'等待空闲或安装授权超时，未安装',retry:'此版本已尝试安装，请先检查客户端回退记录'}

// A one-shot task, never an admission policy. Jobs are intentionally not replayed
// after a Hub restart, a new connection or a lost delivery acknowledgement.
export function clientUpdates({live,leases,record,now=Date.now,query=stableRelease,runLegacy=legacyUpdate}){
  const plans=new Map(),jobs=new Map(),cache=updateCache()
  let lookup
  function mode(p){
    if(!p||!p.updateTransport||p.dev||p.temporary||!clientVersion(p.version)||p.socket.readyState!==1||
       !p.enabled||p.paused||p.restrict||!p.policy?.master||!p.policy.ssh||!p.tools.some(t=>t.name==='ssh_exec'))return null
    if(p.updateTransport==='native'||p.updateTransport==='push')return p.updateTransport
    return p.updateTransport==='legacy'&&legacySupported(p.version)?'legacy':null
  }
  function busy(id,p){
    for(const l of leases.values())if(l.source===id||l.target===id)return '请先归还 USB 并核实清理'
    if(p.transfer||p.ssh||p.pending.size)return '请等待远程操作结束'
    if(p.change)return '请等待权限保存完成'
    if(p.preview?.watchers.size)return '请先结束观看或等待截图完成'
    return null
  }
  function state(j,value,reason){
    j.state=value;j.reason=reason
    if(finished.has(value)){
      if(j.mode==='push'){
        releaseTransfer(j)
        if(value!=='succeeded'&&!j.committed&&j.peer?.socket.readyState===1){
          try{j.peer.socket.send(JSON.stringify({updateCommit:{id:j.key,decision:'cancel'}}))}catch{}
        }
      }
      j.peer=null;j.valid=null;j.until=now()+86400000
    }
    else if(value==='installing'||value==='reconnecting'){j.committed=true;j.until=now()+180000}
  }
  function get(id){
    const j=jobs.get(id)
    if(j&&now()>=j.until){
      if(finished.has(j.state)){jobs.delete(id);return}
      state(j,'unknown','未能确认安装结果，请检查在线版本后再操作')
    }
    return j
  }
  function describe(id){
    const j=get(id)
    if(j)return {from:j.from,target:j.target,mode:j.mode,state:j.state,reason:j.reason,
      ...j.mode==='push'?{size:j.size,received:j.received}:{}}
  }
  function connected(id,p){
    const j=get(id)
    if(!j||!j.committed||!p.updateTransport||!clientVersion(p.version)||
       !['installing','reconnecting','unknown'].includes(j.state))return
    if(!newer(j.target,p.version))state(j,'succeeded')
    else state(j,'failed','已重新连接，但未达到目标版本，请检查是否回退')
  }
  function disconnected(id,p){
    for(const [token,plan] of plans)if(plan.peer===p)plans.delete(token)
    const j=get(id)
    if(!j||j.peer!==p)return
    if(j.state==='installing'){j.peer=null;j.valid=null;state(j,'reconnecting')}
    else state(j,'failed','升级交接前连接已断开，未重新下发')
  }
  // Only reserve the brief final guard hand-off, never the version check or download.
  function handoff(j){
    if(!j.peer||j.state!=='installing')return
    const until=now()+(j.mode==='legacy'&&needsBridge(j.from)?60000:15000)
    j.peer.handoff=()=>j.state==='installing'&&now()<until
  }
  function canCommit(id,j){
    return jobs.get(id)===j&&j.peer&&live.get(id)===j.peer&&now()<j.until&&j.valid()&&mode(j.peer)===j.mode
  }
  function releaseTransfer(j){
    clearTimeout(j.timer)
    j.lease?.release();j.lease=null;j.bytes=null
  }
  function watch(j){
    clearTimeout(j.timer)
    j.timer=setTimeout(()=>state(j,'failed','设备接收升级包超时，未安装'),35000).unref()
  }
  // One outstanding block per socket. An acknowledgement cannot skip ahead, switch
  // jobs, request a different file, or complete an install on behalf of the client.
  function sendNext(id,j){
    if(!canCommit(id,j))return state(j,'failed',errors.cancelled)
    const offset=j.received
    const frame=encodeBlock(j.key,j.bytes,offset)
    j.next=Math.min(offset+blockSize,j.size)
    j.state='sending';watch(j)
    try{j.peer.socket.send(frame)}catch{state(j,'failed','分发中断，未安装')}
  }
  async function beginTransfer(id,j){
    clearTimeout(j.timer)
    if(!canCommit(id,j))return state(j,'failed',errors.cancelled)
    j.state='fetching'
    try{
      j.lease=cache.acquire(j.release,j.from)
      const bytes=await j.lease.bytes
      if(j.state!=='fetching'||jobs.get(id)!==j)return
      j.bytes=bytes;sendNext(id,j)
    }catch{
      if(j.state==='fetching'&&jobs.get(id)===j)state(j,'failed','服务器下载或校验正式包失败，未安装')
    }
  }
  function acknowledge(id,j,offset){
    if(j.state==='queued'&&offset===0)return void beginTransfer(id,j)
    if(j.state!=='sending')return
    if(offset!==j.next)return state(j,'failed','分发进度异常，未安装')
    j.received=offset
    if(offset!==j.size)return sendNext(id,j)
    releaseTransfer(j)
    j.state='verifying'
  }
  // Only a correlated message from this exact socket can request a final check.
  function progress(id,p,m){
    const j=get(id)
    if(!j||j.peer!==p||j.mode==='legacy'||j.key!==m?.id)return
    if(j.mode==='push'&&m.stage==='ack'&&Object.keys(m).length===3&&Number.isSafeInteger(m.offset))
      return acknowledge(id,j,m.offset)
    if(Object.keys(m).length!==2)return
    const stage=m.stage
    if(typeof stage==='string'&&Object.hasOwn(errors,stage)){state(j,'failed',errors[stage]);return}
    if(j.state==='installing')return
    if(j.mode==='push'){
      if(!['verifying','waiting'].includes(j.state))return
    }else{
      if(stage==='checking'&&j.state==='queued'){j.state='checking';return}
      if(stage==='downloading'&&j.state==='checking'){j.state='downloading';return}
      if(!['downloading','waiting'].includes(j.state))return
    }
    if(stage==='waiting'){j.state='waiting';return}
    if(stage!=='ready')return
    const decision=!canCommit(id,j)?'cancel':busy(id,p)?'wait':'install'
    if(decision==='cancel')state(j,'failed',errors.cancelled)
    else if(decision==='install'){state(j,'installing');handoff(j)}
    else j.state='waiting'
    p.socket.send(JSON.stringify({updateCommit:{id:j.key,decision}}))
  }
  async function compatibility(id,j){
    const beforeInstall=()=>{
      if(!canCommit(id,j)||busy(id,j.peer))return false
      state(j,'installing')
      // The existing SSH lane is acquired synchronously, before any other event.
      queueMicrotask(()=>handoff(j));return true
    }
    try{
      j.state='downloading'
      if(!await runLegacy(j.peer,{from:j.from,target:j.target,beforeInstall}))throw Error()
    }catch(e){
      if(jobs.get(id)!==j||!j.peer||finished.has(j.state))return
      if(e.unknown)state(j,'unknown','未能确认兼容升级结果，请核对设备版本，勿重复下发')
      else state(j,'failed','兼容更新未完成，请核对正式安装、网络与设备占用')
    }
  }
  async function manage(data,valid,send,sessionId){
    const fail=(error,status=400)=>send({error},status)
    if(!valid())return fail('管理登录已失效',401)
    if(!data||typeof data!=='object'||Array.isArray(data))return fail('升级参数无效')
    const {id,action,confirmation}=data,keys=Object.keys(data)
    if(typeof id!=='string'||!id||id.length>100)return fail('请指定一台设备')
    const p=live.get(id),d=record(id),channel=mode(p)
    if(!d||!channel)return fail('仅支持在线、未暂停、已配对且已授权的 Windows 客户端',409)
    const active=()=>{const j=get(id);return j&&!finished.has(j.state)}
    if(action==='preview'&&keys.length===2){
      if(active())return fail('已有升级任务，请等待结果',409)
      let target,release
      try{
        const bridge=channel==='legacy'&&needsBridge(p.version)
        if(!bridge)lookup??=query().finally(()=>{lookup=null})
        release=await (bridge?bridgeRelease():lookup)
        if(release.draft!==false||release.prerelease!==false)throw Error()
        const asset=windowsAsset(release);target=release.tag_name.slice(1)
        // Pin only the selected official metadata, never an administrator-provided URL.
        release={tag_name:release.tag_name,draft:false,prerelease:false,assets:[{...asset}]}
      }catch{return fail('无法核实 GitHub 正式版及 Windows 安装包，未下发升级',503)}
      if(!valid())return fail('管理登录已失效',401)
      if(live.get(id)!==p||mode(p)!==channel||record(id)?.name!==d.name||active())return fail('设备状态已改变，请重新检查',409)
      const from=p.version,reason=!newer(target,from)?'已是最新正式版或更高版本，无需升级':busy(id,p)
      let token=null
      if(!reason){
        for(const [key,plan] of plans)if(plan.until<=now()||plan.id===id&&plan.sessionId===sessionId)plans.delete(key)
        if(plans.size>=64)plans.delete(plans.keys().next().value)
        token=randomUUID()
        plans.set(token,{id,name:d.name,from,target,release,channel,peer:p,sessionId,until:now()+120000})
      }
      return send({id,name:d.name,from,target,mode:channel,confirmation:token,reason,...channel==='push'?{size:release.assets[0].size}:{}})
    }
    if(action!=='apply'||keys.length!==3||typeof confirmation!=='string')return fail('升级请求只接受本次确认，不能指定安装内容')
    const plan=plans.get(confirmation);plans.delete(confirmation)
    if(!plan||plan.channel!==channel||plan.sessionId!==sessionId||plan.id!==id||plan.peer!==p||plan.until<=now()||plan.name!==d.name||plan.from!==p.version)
      return fail('确认已失效，请重新检查设备和版本',409)
    if(active())return fail('已有升级任务，请等待结果',409)
    const reason=busy(id,p);if(reason)return fail(reason,409)
    for(const [key,row] of plans)if(row.id===id)plans.delete(key)
    const j={from:plan.from,target:plan.target,mode:channel,state:'queued',key:randomUUID(),peer:p,valid,until:now()+600000}
    jobs.set(id,j)
    if(channel==='legacy')void compatibility(id,j)
    else if(channel==='push'){
      const {size,digest}=windowsAsset(plan.release)
      Object.assign(j,{size,received:0,release:plan.release})
      watch(j)
      try{p.socket.send(JSON.stringify({updateOffer:{id:j.key,target:j.target,size,digest}}))}
      catch{state(j,'unknown','发送结果未知，请核对版本');return fail(j.reason,503)}
    }else {
      try{p.socket.send(JSON.stringify({managedUpdate:{id:j.key,target:j.target}}))}
      catch{state(j,'unknown','发送结果未知，请核对版本');return fail(j.reason,503)}
    }
    return send({ok:true})
  }
  function permissionsChanged(id,p){
    const j=jobs.get(id)
    if(j?.mode==='push'&&j.peer===p&&!j.committed&&!mode(p))state(j,'failed',errors.cancelled)
  }
  function clear(id){
    const j=jobs.get(id);if(j?.mode==='push')releaseTransfer(j)
    jobs.delete(id);for(const [k,p] of plans)if(p.id===id)plans.delete(k)
  }
  return {manage,mode,describe,connected,disconnected,progress,permissionsChanged,clear}
}
