import {usbTools,newLease,unframe,validateUsb} from '../packages/protocol/usb.mjs'
export function createUsbRouter({live,list,local}={}){
  const leases=new Map(), participants=new Map()
  const endpoint=id=>{const p=id==='server'?local:live.get(id);return p?.usbEnabled&&!p.usbPaused?p:undefined}
  async function inventory(){
    const rows=[{id:'server',name:'CloudWork 服务器本机',online:true,capabilities:endpoint('server')?['usb']:[]},...list()]
    return Promise.all(rows.map(async d=>{
      const p=endpoint(d.id);let devices=[]
      if(p?.usb.canExport)try{const response=await p.usbCall({op:'list'},'listResult');devices=Array.isArray(response?.devices)?response.devices:[]}catch(e){devices=[{error:e.message}]}
      return {...d,usb:p?{...p.usb,devices}:null,leases:[...leases.values()].filter(x=>x.source===d.id||x.target===d.id).map(x=>({...x}))}
    }))
  }
  async function move(args){
    if(!validateUsb('usb_move',args))throw Error('USB/IP 流转参数无效')
    const source=endpoint(args.source),target=endpoint(args.target)
    if(!source?.usb?.canExport||!target?.usb?.canImport)throw Error('USB/IP 源端不支持导出或目标端不支持导入，或端点未授权、已暂停或离线')
    if(source.usb.lifecycle!==1||target.usb.lifecycle!==1)throw Error('请先升级两端 CloudWork USB/IP 实现')
    if([...leases.values()].some(x=>x.source===args.source&&x.busid===args.busid))throw Error('设备已有 USB/IP 租约')
    const lease=newLease(args),id=lease.leaseId,ends={source,target,opened:new Set()}
    leases.set(id,lease);participants.set(id,ends)
    const check=()=>{if(ends.closing||endpoint(args.source)!==source||endpoint(args.target)!==target||!source.usb?.canExport||!target.usb?.canImport)throw Error('USB/IP 租约已取消或端点不可用')}
    try{
      ends.opened.add(source);await source.usbCall({op:'export',leaseId:id,busid:args.busid,bind:args.bind!==false},'ready')
      check();lease.state='exported'
      ends.opened.add(target);await target.usbCall({op:'import',leaseId:id,busid:args.busid},'attached')
      check();lease.state='attached';return {...lease}
    }catch(e){if(leases.has(id))await release(id).catch(()=>{});throw e}
  }
  async function release(leaseId){
    const ends=participants.get(leaseId),lease=leases.get(leaseId)
    if(!ends)throw Error('USB/IP 租约不存在')
    if(ends.closing)return ends.closing
    lease.state='releasing'
    ends.closing=Promise.resolve().then(async()=>{
      const results=await Promise.allSettled([...ends.opened].map(async p=>{
        p.cancelUsb?.(leaseId)
        if(p.socket&&p.socket.readyState!==1)throw Error('USB/IP 端点已离线，无法确认系统清理')
        await p.usbCall({op:'release',leaseId},'released')
      }))
      const errors=results.filter(x=>x.status==='rejected').map(x=>x.reason.message)
      if(errors.length)throw Error('USB/IP 已停止中继，但未确认端点清理：'+errors.join('；'))
      return {leaseId,released:true}
    }).finally(()=>{participants.delete(leaseId);leases.delete(leaseId)})
    return ends.closing
  }
  function relay(peer,data){
    const packet=unframe(data);if(!packet)return false
    const ends=participants.get(packet.leaseId),lease=leases.get(packet.leaseId)
    if(!ends)return true // A valid frame may arrive after its lease has been released.
    if(peer!==ends.source&&peer!==ends.target)return false
    if(ends.closing||!ends.opened.has(ends.target)||endpoint(lease.source)!==ends.source||endpoint(lease.target)!==ends.target||!ends.source.usb?.canExport||!ends.target.usb?.canImport)return true
    const other=peer===ends.source?ends.target:ends.source
    if(other.receiveBinary)other.receiveBinary(packet)
    else if(other.socket?.readyState===1){
      if(other.socket.bufferedAmount>16*1024*1024)void release(packet.leaseId).catch(()=>{})
      else other.socket.send(data)
    }
    return true
  }
  function closed(peer,leaseId){if(participants.get(leaseId)?.opened.has(peer))void release(leaseId).catch(()=>{})}
  function disconnected(peer,direction){
    for(const [id,ends] of participants){
      const match=direction==='receive'?ends.target===peer:direction==='send'?ends.source===peer:ends.source===peer||ends.target===peer
      if(match)void release(id).catch(()=>{})
    }
  }
  return {tools:usbTools,inventory,move,release,relay,closed,disconnected,leases}
}
