import {randomUUID} from 'node:crypto'
import {accessEnabled,accessLabels,validReason,validWait} from '../packages/protocol/policy.mjs'
import {requestPermission} from './permissions.mjs'

const capabilities=Object.keys(accessLabels)
export const accessTool={name:'request_access',
  description:'必要时向使用者申请未开放的后台桌面(cua)、完整桌面(foreground)、共享本机 USB(usb)或接收 USB(usbReceive)。必须说明用途，不含秘密。默认尝试前台弹窗，notify=api 仅向使用方和管理端申请。timeoutSeconds 是答复等待秒数（10–120，默认 30），超时自动拒绝，不是权限时长。把回执转告用户，等待人工决定。settings 查询开关；status 查询、cancel 撤回均只传 action 和 requestId。不能自行批准、反复催促或重放原操作。',
  inputSchema:{type:'object',properties:{
    action:{type:'string',enum:['settings','request','status','cancel'],default:'request'},
    capability:{type:'string',enum:capabilities},reason:{type:'string',minLength:1,maxLength:120},
    timeoutSeconds:{type:'integer',minimum:10,maximum:120,default:30},
    notify:{type:'string',enum:['api','client'],default:'client'},requestId:{type:'string',format:'uuid'}
  },additionalProperties:false}}

const supported=p=>!!(p?.accessRequests&&p.enabled&&p.policy?.master&&p.policy.ssh&&!p.temporary&&
  !p.restrict&&!p.paused&&(!p.dev||p.devVisible===true)&&p.socket.readyState===1&&!p.handoff?.())
const eligible=p=>supported(p)&&p.allowAccessRequests!==false
const available=p=>(p.dev?['cua','foreground']:capabilities).filter(k=>p.available?.[k]!==false)
const active=r=>r.state==='pending'||r.state==='applying'
const ready=(p,key)=>accessEnabled(p.policy,key)&&(key==='usb'||key==='usbReceive'
  ?!!(p.usbEnabled&&!p.usbPaused&&(key==='usb'?p.usb.canExport:p.usb.canImport))
  :p.tools.some(t=>t.name==='run_steps'))
const ticket=r=>({requestId:r.requestId,id:r.id,capability:r.capability,label:accessLabels[r.capability],
  reason:r.reason,plugin:r.owner?.slot,state:r.state,timeoutSeconds:r.timeoutSeconds,expiresAt:r.expiresAt,delivery:r.delivery,source:r.source})
const matches=(args,keys)=>Object.keys(args).every(k=>keys.includes(k))

// Requesters own receipts only. A separate authenticated admin or the matching
// paired device's native confirmation must approve the original request.
export function accessRequests({live,now=Date.now}){
  const records=new Map()
  function dismiss(r){
    clearTimeout(r.timer);delete r.timer
    if(r.popup&&r.peer?.socket.readyState===1){
      try{r.peer.socket.send(JSON.stringify({dismissAccess:r.requestId}))}catch{}
    }
    r.popup=false
  }
  function finish(r,state){
    dismiss(r)
    r.state=state;r.until=(state==='expired'?r.expiresAt:now())+300000
    if(state==='denied')r.retryAt=now()+60000
    delete r.reason
  }
  function sweep(){
    const time=now()
    for(const [key,r] of records){
      if(r.state==='pending'){
        if(time>=r.expiresAt)finish(r,'expired')
        else if(!eligible(r.peer)||live.get(r.id)!==r.peer)finish(r,'cancelled')
        else if(accessEnabled(r.peer.policy,r.capability))finish(r,'granted')
        else if(capabilities.some(k=>r.peer.policy[k]!==r.baseline[k]))finish(r,'cancelled')
      }
      if(time>=r.until)records.delete(key)
    }
  }
  function forget(field,value){
    for(const r of records.values())if(r[field]===value){
      // Keep only the rate limit even if the agent reconnects or rotates a token.
      dismiss(r);r.owner=null;r.peer=null;r.state='cancelled';r.until=r.retryAt;delete r.reason
    }
  }
  function describe(peer){
    return supported(peer)?{allowAccessRequests:peer.allowAccessRequests!==false,switchSupported:!!peer.clientPopup,
      requestable:eligible(peer)?available(peer).filter(k=>!accessEnabled(peer.policy,k)):[],
      clientNotice:peer.clientNotice,clientPopup:!!peer.clientPopup}:{}
  }
  function receipt(r){
    const value={...ticket(r),requiresUserInput:r.state==='pending',enabled:accessEnabled(r.peer.policy,r.capability),ready:ready(r.peer,r.capability)}
    if(r.state==='pending')value.message='等待人工确认。请将申请交给使用者，在 CloudWork 管理页或客户端核对。授权为设备级设置，关闭前持续有效。'
    if(r.state==='expired')value.message='等待答复超时，已自动拒绝。'
    if(r.state==='unconfirmed')value.message='客户端未确认，请检查实际权限，勿自动重试。'
    return {structuredContent:value,content:[{type:'text',text:JSON.stringify(value)}]}
  }
  function call(id,peer,owner,args){
    sweep()
    if(!owner||!supported(peer)||live.get(id)!==peer)throw Error('当前连接不支持权限申请')
    if(!args||typeof args!=='object'||Array.isArray(args))throw Error('申请参数无效')
    const {action='request',capability,reason,requestId,notify='client',timeoutSeconds=30}=args
    if(action==='settings'&&matches(args,['action'])){
      const value={id,...describe(peer)}
      return {structuredContent:value,content:[{type:'text',text:JSON.stringify(value)}]}
    }
    if(action==='status'||action==='cancel'){
      const r=records.get(requestId)
      if(!matches(args,['action','requestId'])||!r||r.peer!==peer||r.owner!==owner)throw Error('申请不存在或已失效')
      if(action==='cancel'){
        if(r.state!=='pending')throw Error('申请已处理或正在生效，不能撤回')
        finish(r,'cancelled')
      }
      return receipt(r)
    }
    if(!eligible(peer))throw Error('已关闭 AI 权限申请')
    if(action!=='request'||!matches(args,['action','capability','reason','notify','timeoutSeconds'])||!available(peer).includes(capability)||
      !validReason(reason)||!['api','client'].includes(notify))throw Error('请选择支持的单项能力并填写 1 至 120 字的单行用途')
    if(accessEnabled(peer.policy,capability))throw Error('权限已开放，请检查工具或组件是否就绪，无需申请')
    if(!validWait(timeoutSeconds))throw Error('等待答复时限应为 10 至 120 秒的整数')
    if(peer.change)throw Error('权限正在修改，请先核对设备状态')
    for(const r of records.values()){
      if(r.id===id&&r.owner===owner&&active(r)&&r.capability===capability&&r.reason===reason.trim()&&r.notify===notify&&r.timeoutSeconds===timeoutSeconds)return receipt(r)
      if((r.id===id&&(active(r)||r.retryAt>now()))||(r.owner===owner&&active(r)))throw Error('已有申请或仍在冷却中，请等待使用者处理，不要反复申请')
    }
    if(records.size>=128)throw Error('申请过多，请稍后再试')
    const r={owner,peer,id,capability,baseline:{...peer.policy},reason:reason.trim(),notify,delivery:'api',state:'pending',
      source:typeof owner==='string'?'device':owner.slot?'plugin':'session',requestId:randomUUID(),retryAt:now()+60000,timeoutSeconds,expiresAt:now()+timeoutSeconds*1000}
    records.set(r.requestId,r)
    r.timer=setTimeout(()=>{if(r.state==='pending')finish(r,'expired')},timeoutSeconds*1000).unref()
    if(notify==='client'&&peer.clientPopup){
      try{
        peer.socket.send(JSON.stringify({accessPrompt:{requestId:r.requestId,capability,reason:r.reason,timeoutSeconds}}))
        r.popup=true;r.delivery='api+popup-sent'
      }catch{}
    }else if(notify==='client'&&peer.clientNotice){
      try{
        peer.socket.send(JSON.stringify({accessNotice:{capability,reason:r.reason}}))
        r.delivery='api+client-sent'
      }catch{} // The authenticated inbox is still available.
    }
    return receipt(r)
  }
  function inbox(){
    sweep()
    return [...records.values()].filter(active).map(ticket)
  }
  async function manage(data,valid,send){
    if(!valid())return send({error:'管理登录已失效'},401)
    if(!data||typeof data!=='object'||Array.isArray(data))return send({error:'参数无效'},400)
    const {action,requestId,id,capability,persist}=data
    if(action==='list'&&matches(data,['action']))return send(inbox())
    if(!['approve','deny'].includes(action)||!matches(data,['action','id','requestId','capability','persist'])||
      (action==='approve'?persist!==true:persist!==undefined))return send({error:'请明确确认设备级权限设置'},400)
    sweep()
    const r=records.get(requestId)
    if(!r||r.id!==id||r.capability!==capability||r.state!=='pending'||r.peer.change)return send({error:'申请已处理、失效或权限正在变化，请刷新'},409)
    if(action==='deny'){finish(r,'denied');return send({state:r.state})}
    const {peer}=r
    const desktop=capability==='cua'||capability==='foreground'
    dismiss(r);r.state='applying'
    try{
      await requestPermission(peer,desktop?'mode':capability,desktop?(capability==='cua'?'background':'full'):true,peer.clientPopup?r.requestId:undefined)
      if(r.peer!==peer||!valid()||live.get(id)!==peer||!eligible(peer)||!accessEnabled(peer.policy,capability))throw Error()
      finish(r,'granted')
      return send({state:r.state,ready:ready(peer,capability)})
    }catch{
      if(r.peer===peer)finish(r,'unconfirmed')
      return send({error:'未能确认变更，请检查客户端实际权限，勿重复提交'},409)
    }
  }
  function decision(peer,data){
    if(!peer.clientPopup||!data||typeof data.allow!=='boolean'||!matches(data,['requestId','allow']))return
    const r=records.get(data.requestId)
    if(!r?.popup||r.peer!==peer||r.state!=='pending')return
    // Never accept a capability, device id or new deadline from the responding window.
    const reply={id:r.id,capability:r.capability,requestId:r.requestId,action:data.allow?'approve':'deny'}
    if(data.allow)reply.persist=true
    void manage(reply,()=>eligible(peer),()=>{})
  }
  function disable(peer){
    for(const r of records.values())if(r.peer===peer&&r.state==='pending')finish(r,'denied')
  }
  return {call,describe,inbox,manage,sweep,supported,eligible,decision,disable,forgetOwner:owner=>forget('owner',owner),forgetPeer:peer=>forget('peer',peer)}
}

// Scope each plugin bearer to requests for one published device, never MCP,
// preview or management. Only the digest is held, and only for this Hub run.
export function requestPlugins({live,requests,hash,secret,json}){
  const grants=new Map()
  function revoke(id,slot){
    for(const [key,owner] of grants)if(owner.id===id&&(!slot||slot===owner.slot)){
      requests.forgetOwner(owner);grants.delete(key)
    }
  }
  const slots=id=>[...grants.values()].filter(x=>x.id===id).map(x=>x.slot)
  function manage(res,{id,slot='default',action}){
    if(action==='list')return json(res,{slots:slots(id)})
    if(typeof slot!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(slot)||!['issue','revoke'].includes(action))
      return json(res,{error:'请使用 1–32 位字母、数字、下划线或短横线的插件标识'},400)
    if(action==='issue'&&!slots(id).includes(slot)&&slots(id).length>=8)return json(res,{error:'每台设备最多 8 个插件'},409)
    revoke(id,slot)
    if(action==='revoke')return json(res,{ok:true})
    const token=secret();grants.set(hash(token),{id,slot})
    return json(res,{token,slot})
  }
  async function route(req,res){
    if(req.method!=='POST'||req.headers.origin!==undefined||req.socket.remoteAddress!=='127.0.0.1')return json(res,{},403)
    const auth=req.headers.authorization||''
    const key=auth.startsWith('Bearer ')?hash(auth.slice(7)):null,owner=grants.get(key)
    if(!owner)return json(res,{},401)
    const peer=live.get(owner.id)
    let raw='';req.setEncoding('utf8')
    for await(const chunk of req){raw+=chunk;if(raw.length>2048)return json(res,{},413)}
    if(grants.get(key)!==owner)return json(res,{},401)
    if(!peer||live.get(owner.id)!==peer||!requests.supported(peer))return json(res,{error:'设备未连接、不可用或不支持申请'},409)
    let data
    try{data=JSON.parse(raw)}catch{return json(res,{},400)}
    try{return json(res,requests.call(owner.id,peer,owner,data).structuredContent)}
    catch(e){return json(res,{error:e.message},400)}
  }
  return {manage,route,revoke}
}
