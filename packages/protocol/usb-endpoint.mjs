import {createServer,Socket} from 'node:net'
import {frame} from './usb.mjs'

const host='127.0.0.1'
const validBusid=x=>typeof x==='string'&&/^[0-9]+-[0-9]+(?:\.[0-9]+)*$/.test(x)&&x.length<=31
const validLease=x=>typeof x==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x)
const validGuid=x=>typeof x==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(x)
export function usbDescriptor({platform=process.platform,client,server,port,helper=process.env.CW_USB_HELPER||'',canImport:requestedImport}={}){
  const windows=platform==='win32',linux=platform==='linux'
  const builtin=(windows||linux)&&!!helper
  if(builtin)client=server='builtin'
  // Only explicitly injected adapters can use a native test listener.
  if(!builtin&&server){
    port??=3240
    if(!Number.isInteger(port)||port<1||port>65535)throw Error('USB/IP 本机服务端口无效')
  }
  // A configured Windows pipe is not proof of a working VHCI controller.
  const canImport=(linux||(windows&&!builtin))&&!!client&&requestedImport!==false
  return {platform,client,server,components:{client:!!client,server:!!server},protocol:'usbip-1.1.1',enabled:false,canImport,canExport:!!server&&(windows||(linux&&!!client)),port,lifecycle:1,...windows?{variant:builtin?'builtin':null}:{},...linux||builtin?{builtin}:{}}
}
function windowsDevices(out){
  const {Devices}=JSON.parse(out.replace(/^\uFEFF/,''))
  if(!Array.isArray(Devices))throw Error('无法读取本机 USB 设备状态')
  return Devices.filter(d=>d&&typeof d.InstanceId==='string')
}
// usbipd-win without `state` prints "BUSID  VID:PID  DEVICE  STATE" rows; headers, separators and persisted GUID rows are skipped.
// Such rows carry no instance id or GUID, so their sharing state is remembered beside the row.
const legacyShared=new WeakMap()
function legacyWindowsDevices(out){
  const devices=[];let unparsed=false
  for(const line of String(out??'').split(/\r?\n/)){
    if(!/^\s*[0-9]+-[0-9]+(?:\.[0-9]+)*\s/.test(line))continue
    const row=line.match(/^\s*([0-9]+-[0-9]+(?:\.[0-9]+)*)\s+(?:[0-9a-f]{4}:[0-9a-f]{4}\s+)?(.*?)\s*(Not\s+shared|Shared|Attached)(?:\s*\([^)\r\n]*\))?\s*$/i)
    if(!row){unparsed=true;continue}
    const device={InstanceId:row[1],BusId:row[1],Description:row[2].trim(),PersistedGuid:null,ClientIPAddress:/attached/i.test(row[3])}
    legacyShared.set(device,!/not\s+shared/i.test(row[3]))
    devices.push(device)
  }
  if(unparsed&&!devices.length)throw Error('无法解析 usbipd-win 设备列表')
  return devices
}
const isShared=d=>!!d.PersistedGuid||legacyShared.get(d)===true
function linuxDevices(out){
  return [...out.matchAll(/^\s*-?\s*busid(?:=|\s+)\s*([^\s#(]+)(?:[^\r\n]*?\(([0-9a-f]{4}:[0-9a-f]{4})\))?/gmi)]
    .filter(m=>validBusid(m[1])).map(m=>({busid:m[1],raw:m[0].trim(),...(m[2]?{vidPid:m[2]}:{})}))
}
function matchingPorts(out,port,busid){
  const matches=[];let slot
  for(const line of out.split(/\r?\n/)){
    const hdr=line.match(/^Port\s+(\d+)\s*:/i)
    if(hdr)slot=Number(hdr[1])
    else if(slot!==undefined&&line.trim().endsWith('-> usbip://'+host+':'+port+'/'+busid)){
      matches.push(slot);slot=undefined
    }
  }
  return matches
}
// A privileged helper runs the allowed native commands when the endpoint itself may not gain privileges.
// The path is a UNIX socket or a Windows named pipe; both speak the same one-line protocol.
function runHelper(path,args,{socket=new Socket(),stream=false,windowsPorts=false,probeOnly=false}={}){
  return new Promise((resolve,reject)=>{
    let buffer=Buffer.alloc(0)
    const close=()=>fail(Error('USB/IP 助手连接已关闭'))
    const timeout=()=>fail(Error('USB/IP 助手响应超时'))
    const cleanup=()=>{clearTimeout(deadline);socket.off('error',fail);socket.off('close',close);socket.off('timeout',timeout);socket.off('data',data);socket.setTimeout(0)}
    const fail=error=>{cleanup();socket.destroy();reject(error)}
    const deadline=probeOnly?setTimeout(timeout,2500):null
    socket.setTimeout(20000,timeout)
    socket.once('error',fail)
    socket.once('close',close)
    function data(chunk){
      buffer=Buffer.concat([buffer,chunk])
      const end=buffer.indexOf(10)
      if((end<0?buffer.length:end)>2*1024*1024)return fail(Error('USB/IP 助手响应过大'))
      if(end<0)return
      let reply
      try{
        reply=JSON.parse(buffer.subarray(0,end))
        if(!reply||typeof reply!=='object'||!Number.isInteger(reply.code))throw Error('USB/IP 助手响应无效')
      }catch{return fail(Error('USB/IP 助手响应无效'))}
      if(reply.code!==0)return fail(Error(String(reply.err||reply.out||('USB/IP 退出 '+reply.code)).trim()))
      // UsbImport.FormatPorts returns an explicit empty string or complete slot/URI pairs.
      if(windowsPorts&&(typeof reply.out!=='string'||reply.err||
        !/^(?:Port \d+:\r?\n +-> usbip:\/\/\S+:\d+\/\S+\r?\n)*$/.test(reply.out)))
        return fail(Error('USB/IP 主控端口响应无效'))
      cleanup()
      if(stream){
        // Preserve binary bytes coalesced with the JSON acknowledgement.
        socket.pause()
        if(end+1<buffer.length)socket.unshift(buffer.subarray(end+1))
      }else socket.destroy()
      resolve({out:String(reply.out??''),err:String(reply.err??'')})
    }
    socket.on('data',data)
    socket.once('connect',()=>socket.write(JSON.stringify({argv:args})+'\n'))
    socket.connect(path)
  })
}
// Local diagnostics never bind devices, enable permissions or install a driver.
export async function windowsUsbState(helper,request=runHelper){
  try{
    const info=await request(helper,['cloudwork-status'],{probeOnly:true})
    if(JSON.parse(info.out).helper!==true)throw Error()
  }catch{return 'missing'}
  try{
    await request(helper,['port'],{windowsPorts:true,probeOnly:true})
    return 'ready'
  }catch{return 'controller'}
}
export async function probeWindowsUsb(helper,request=runHelper){
  const state=await windowsUsbState(helper,request)
  if(state==='missing')return '助手未就绪，请先检查本机 USB 组件。'
  if(state==='controller')return '助手可用，接收主控未就绪。请在本机关闭再开启接收。'
  return '助手可用，接收主控可读取。实际使用仍需本机权限。'
}

const inactive=()=>Error('USB/IP 未启用，或端点已暂停、断开或取消')
export function usbManager({enabled=false,receiveEnabled=false,independent=false,send,isActive=()=>true,commands,port,helper=process.env.CW_USB_HELPER||''}={}){
  // A complete command adapter lets tests inject fake tools without discovery or hardware access.
  let allowReceive=receiveEnabled===true
  const options=commands?{...commands,client:commands.client??'',server:commands.server??'',port,helper,canImport:allowReceive}:{port,helper,canImport:allowReceive}
  const descriptor=usbDescriptor(options)
  const call=(file,args)=>helper?runHelper(helper,args):commands.run(file,args)
  const windows=descriptor.platform==='win32',leases=new Map(),probes=new Map()
  const available=descriptor.builtin||typeof commands?.run==='function'
  // In v2 the two grants are peers. A receive-only Windows endpoint must be
  // able to probe its controller before it can advertise an enabled channel.
  const exportSupported=descriptor.canExport
  let sharing=enabled===true,epoch=0,importEpoch=0
  function syncCapabilities(){
    if(!independent){descriptor.enabled=available&&sharing;return}
    descriptor.canExport=available&&sharing&&exportSupported
    descriptor.canImport=available&&allowReceive&&descriptor.canImport
    descriptor.enabled=descriptor.canExport||descriptor.canImport
  }
  syncCapabilities()
  const usable=()=>available&&(sharing||(independent&&allowReceive))&&isActive()===true
  const verifyController=windows&&descriptor.builtin
  const readPorts=(probeOnly=false)=>verifyController?runHelper(helper,['port'],{windowsPorts:true,probeOnly}):call(descriptor.client,['port'])
  let notifyReadiness,pendingPorts
  // Share only the in-flight read. A rescan, pause or permission change invalidates late replies.
  function refreshController(){
    if(!verifyController||!allowReceive||!usable())return false
    if(!pendingPorts){
      const pending=readPorts(true).then(()=>true,()=>false).then(ready=>{
        if(pendingPorts!==pending)return false
        pendingPorts=undefined
        if(!allowReceive||!usable())return false
        if(descriptor.canImport!==ready){
          descriptor.canImport=ready
          syncCapabilities()
          notifyReadiness?.()
        }
        return ready
      })
      pendingPorts=pending
    }
    return pendingPorts
  }
  const canUse=lease=>usable()&&!lease.cancelled&&leases.get(lease.id)===lease&&
    (lease.message.op==='import'?allowReceive:sharing)
  function check(lease){if(!canUse(lease))throw inactive()}
  const reply=(m,op,data={})=>send?.({usb:{op,leaseId:m.leaseId,key:m.key,...data}})
  // Capability probes run at most once per manager; rescan() drops them. A failed probe is not cached.
  function probe(name,file,args){
    let pending=probes.get(name)
    if(!pending){
      pending=call(file,args).catch(e=>{if(probes.get(name)===pending)probes.delete(name);throw e})
      probes.set(name,pending)
    }
    return pending
  }
  const output=result=>(result.out??'')+' '+(result.err??'')
  // usbip-win2 prints attach options under the subcommand, so the top-level help alone is not conclusive.
  const modernClient=help=>/--once\b/.test(help)&&/--terse\b/.test(help)
  async function clientVariant(){
    let help=output(await probe('client',descriptor.client,['--help']))
    if(!modernClient(help)){
      try{help=output(await probe('clientAttach',descriptor.client,['attach','--help']))}catch{help=''}
    }
    descriptor.variant=modernClient(help)?'modern':'legacy'
    if(descriptor.variant==='legacy'){descriptor.canImport=false;syncCapabilities()}
    return descriptor.variant
  }
  // Older usbipd-win has no --guid; it can only stop sharing by bus id.
  async function unbindArgs(device){
    let help=''
    try{help=output(await probe('unbind',descriptor.server,['unbind','--help']))}catch{}
    if(validGuid(device.PersistedGuid)&&/--guid\b/.test(help))return ['unbind','--guid',device.PersistedGuid]
    if(validBusid(device.BusId))return ['unbind','--busid',device.BusId]
    throw Error('无法定位本租约创建的 USB/IP 绑定，未执行 unbind')
  }
  const state=async()=>{
    if(descriptor.builtin)return windowsDevices((await call(descriptor.server,['state'])).out)
    try{return windowsDevices((await call(descriptor.server,['state'])).out)}
    catch{return legacyWindowsDevices((await call(descriptor.server,['list'])).out)}
  }
  async function list(){
    const current=epoch
    if(!usable())return []
    if((independent||windows)&&!descriptor.canExport)return []
    try{
      if(verifyController&&allowReceive)await refreshController()
      if(!usable()||epoch!==current)return []
      const devices=windows?(descriptor.canExport?(await state()).filter(d=>validBusid(d.BusId)).map(d=>({busid:d.BusId,raw:d.Description||d.BusId,shared:isShared(d),attached:!!d.ClientIPAddress})):[]):
         descriptor.platform==='linux'&&descriptor.client?linuxDevices((await call(descriptor.client,['list','--local'])).out):[]
      if(verifyController&&allowReceive&&!descriptor.canImport)devices.push({error:'USB/IP 接收主控未就绪'})
      return usable()&&epoch===current?devices:[]
    }catch(e){return usable()&&epoch===current?[{error:e.message}]:[]}
  }
  async function bind(lease){
    const {busid}=lease
    if(windows){
      const before=(await state()).find(d=>d.BusId===busid)
      check(lease)
      if(!before)throw Error('usbipd-win 未报告该设备')
      if(isShared(before))return // Pre-existing binding; never unbind it.
      const result=await call(descriptor.server,['bind','--busid',busid])
      // usbipd-win reports an externally shared device as success; do not claim it.
      if(/already shared/i.test((result.out??'')+' ' +(result.err??'')))return
      const after=(await state()).find(d=>d.InstanceId===before.InstanceId)
      // Without a GUID, ownership is the observed not-shared to shared change of the same device.
      const sameDevice=(a,b)=>a.BusId===b.BusId&&a.Description===b.Description
      if(!after||!(validGuid(after.PersistedGuid)||(sameDevice(after,before)&&isShared(after))))throw Error('无法确认新建的 USB/IP 绑定标识，请检查本机共享状态')
      lease.unbind=async()=>{
        const now=(await state()).find(d=>d.InstanceId===before.InstanceId)
        const mine=now&&(validGuid(after.PersistedGuid)?now.PersistedGuid===after.PersistedGuid:sameDevice(now,after)&&isShared(now))
        if(mine)await call(descriptor.server,await unbindArgs(now))
      }
    }else{
      // Explicit fake adapter only; real Linux leases own bindings in the helper.
      const readDevice=commands?.linuxDevice
      if(!readDevice)throw Error('未配置 USB/IP 助手')
      const before=await readDevice(busid)
      check(lease)
      if(before.driver==='usbip-host')return
      await call(descriptor.client,['bind','--busid='+busid])
      const after=await readDevice(busid)
      if(after.id!==before.id||after.driver!=='usbip-host')throw Error('无法确认 USB/IP 新绑定属于当前租约')
      lease.unbind=async()=>{
        const now=await readDevice(busid).catch(e=>{if(e.code!=='ENOENT')throw e})
        if(now?.id===before.id&&now.driver==='usbip-host'&&before.driver!=='usbip-host')await call(descriptor.client,['unbind','--busid='+busid])
      }
    }
  }
  function watch(lease,socket){
    lease.socket=socket
    socket.on('error',()=>socket.destroy())
    socket.on('data',data=>{if(canUse(lease))send?.({binary:frame(lease.id,data)});else void release(lease.id).catch(()=>{})})
    socket.once('close',()=>{
      if(lease.cancelled||!lease.ready)return
      const notify=canUse(lease)
      void release(lease.id).then(()=>{if(notify&&usable())reply(lease.message,'closed')},e=>{if(notify&&usable())reply(lease.message,'closed',{cleanupError:e.message.slice(0,512)})})
    })
  }
  async function openSource(lease){
    if(descriptor.builtin){
      const socket=new Socket({allowHalfOpen:true})
      lease.socket=socket
      const ack=await runHelper(helper,['export',lease.busid,lease.message.bind===false?'shared':'bind'],{socket,stream:true})
      if(windows&&/^capture:[a-f0-9]{32}$/.test(ack.out))lease.receipt=ack.out.slice(8)
      check(lease)
      if(socket.destroyed)throw Error('本机 USB/IP 助手连接已关闭')
      lease.helperStream=true
      socket.once('end',()=>socket.end())
      watch(lease,socket)
      lease.ready=true;reply(lease.message,'ready')
      socket.resume()
      return
    }
    // Connect only to the already configured local service. Never launch a service or alter host networking.
    const socket=new Socket();watch(lease,socket)
    await new Promise((resolve,reject)=>{
      socket.once('connect',resolve)
      socket.once('error',reject)
      socket.once('close',()=>reject(Error('本机 USB/IP 服务连接已关闭')))
      socket.connect(descriptor.port,host)
    })
    check(lease)
    if(lease.message.bind!==false)await bind(lease)
    check(lease)
    if(socket.destroyed)throw Error('本机 USB/IP 服务连接已关闭')
    lease.ready=true;reply(lease.message,'ready')
  }
  async function openTarget(lease){
    if(verifyController&&!(await refreshController()))throw Error('USB/IP 接收主控未就绪')
    check(lease)
    const server=createServer(socket=>{
      if(!canUse(lease)||!lease.attachStarted||lease.socket){socket.destroy();return}
      watch(lease,socket)
    })
    lease.server=server
    await new Promise((resolve,reject)=>{
      server.once('error',reject)
      server.listen(0,host,resolve)
    })
    check(lease)
    lease.port=server.address().port
    lease.ready=true;reply(lease.message,'ready',{port:lease.port})
    check(lease)
    const args=['--tcp-port',String(lease.port),'attach','-r',host,'-b',lease.busid]
    if(windows&&!descriptor.builtin)args.push('--once','--terse')
    lease.attachStarted=true
    const {out}=await call(descriptor.client,args)
    if((windows||descriptor.builtin)&&/^\s*[0-9]+\s*$/.test(out))lease.slot=Number(out.trim())
    if(descriptor.builtin&&(!Number.isSafeInteger(lease.slot)||!lease.socket||lease.socket.destroyed))throw Error('USB/IP 导入没有建立有效连接')
    check(lease)
    reply(lease.message,'attached',{port:lease.port})
  }
  async function detach(lease){
    const ports=matchingPorts((await readPorts()).out,lease.port,lease.busid)
    if(ports.length>1||(ports.length===1&&lease.slot!==undefined&&lease.slot!==ports[0]))throw Error('无法确认 USB/IP 导入端口归属于当前租约，未执行 detach')
    if(ports.length===1){
      if(windows&&lease.slot===undefined)throw Error('Windows USB/IP 未返回导入端口，未执行 detach')
      await call(descriptor.client,windows?['detach','-p',String(ports[0])]:['detach','--port',String(ports[0])])
    }
  }
  function release(id){
    const lease=leases.get(id)
    if(!lease)return Promise.resolve(true)
    if(lease.cleanup)return lease.cleanup
    lease.cancelled=true
    // Tear down data flow immediately, even while a native command is in progress. Reconcile native state after it settles.
    const socket=lease.socket
    const sourceCleanup=!windows&&lease.helperStream&&socket&&!socket.destroyed?new Promise((resolve,reject)=>{
      // EOF initiates helper-side unbind; the other FIN arrives after it finishes.
      const timer=setTimeout(()=>{socket.destroy();reject(Error('USB/IP 助手清理超时'))},8000)
      socket.once('close',()=>{clearTimeout(timer);resolve()})
      socket.end()
    }):null
    if(!sourceCleanup)socket?.destroy()
    if(lease.server?.listening)lease.server.close()
    lease.cleanup=(async()=>{
      try{
        await lease.setup.catch(()=>{})
        if(sourceCleanup)await sourceCleanup
        lease.socket?.destroy()
        // Windows pipes cannot half-close. Confirm the original stream's cleanup on a second pipe.
        if(lease.receipt)await runHelper(helper,['wait-release',lease.receipt])
        if(lease.server?.listening)await new Promise(resolve=>lease.server.close(()=>resolve()))
        if(lease.attachStarted)await detach(lease)
        if(lease.unbind)await lease.unbind()
        return true
      }finally{leases.delete(id)}
    })()
    return lease.cleanup
  }
  async function releaseDirection(op){
    const selected=[...leases.values()].filter(lease=>!op||lease.message.op===op)
    const results=await Promise.allSettled(selected.map(lease=>release(lease.id)))
    const errors=results.filter(result=>result.status==='rejected').map(result=>result.reason)
    if(errors.length)throw new AggregateError(errors,errors.map(error=>error.message).join('; '))
  }
  function releaseAll(){
    epoch++;importEpoch++
    pendingPorts=undefined
    if(verifyController){descriptor.canImport=false;syncCapabilities()}
    return releaseDirection()
  }
  function receiveBinary(data){
    const lease=leases.get(data?.leaseId)
    if(!lease)return false
    if(!canUse(lease)){void release(lease.id).catch(()=>{});return false}
    if(!lease.ready||!lease.socket||lease.socket.destroyed)return false
    if(!Buffer.isBuffer(data.payload)||lease.socket.writableLength+data.payload.length>16*1024*1024){lease.socket.destroy();return false}
    return lease.socket.write(data.payload)
  }
  async function receive(message){
    const m=message?.usb??message
    if(!m)return
    if(m.op==='release'){
      try{if(!validLease(m.leaseId))throw Error('USB/IP 租约标识无效');await release(m.leaseId);return reply(m,'released')}
      catch(e){return reply(m,'error',{error:e.message})}
    }
    if(m.op==='list'){
      const current=epoch,devices=await list()
      return send?.({usb:{op:'listResult',request:m.request,key:m.key,devices:current===epoch&&usable()?devices:[]}})
    }
    if(m.op==='status'){
      // Read-only inspection works even when sharing is disabled.
      try{
        if(!helper)throw Error('未配置 USB/IP 助手')
        const {out}=await runHelper(helper,['cloudwork-status'])
        return send?.({usb:{op:'statusResult',key:m.key,status:JSON.parse(out)}})
      }catch(e){return send?.({usb:{op:'error',key:m.key,error:String(e?.message??e)}})}
    }
    if(m.op==='setup')return send?.({usb:{op:'error',key:m.key,error:'不支持 USB/IP 一键准备'}})
    if(m.op!=='export'&&m.op!=='import')return
    try{
      if(!usable())throw inactive()
      if(!validLease(m.leaseId)||!validBusid(m.busid))throw Error('USB/IP 租约或总线标识无效')
      if(m.op==='export'&&!descriptor.canExport)throw Error('本机未提供所需的 USB/IP 能力')
      if(m.op==='import'){
        if(!descriptor.canImport)throw Error('本机未提供所需的 USB/IP 能力')
        // Only a modern Windows client can attach once to the ephemeral port; find out on first use.
        if(windows&&!descriptor.builtin){
          const current=importEpoch
          await clientVariant()
          if(!usable()||current!==importEpoch)throw inactive()
          if(!descriptor.canImport)throw Error('本机未提供所需的 USB/IP 能力')
        }
      }
      if(leases.has(m.leaseId)||(m.op==='export'&&[...leases.values()].some(l=>l.message.op==='export'&&l.busid===m.busid)))throw Error('本机已有此 USB/IP 租约或设备正在使用')
    }catch(e){return reply(m,'error',{error:e.message})}
    const lease={id:m.leaseId,busid:m.busid,message:m};leases.set(lease.id,lease)
    // Assign setup before dispatch so reentrant cancellation always waits for it.
    lease.setup=Promise.resolve().then(()=>{check(lease);return m.op==='export'?openSource(lease):openTarget(lease)})
    try{await lease.setup}catch(e){
      if(lease.cancelled)return
      try{await release(lease.id)}catch(cleanup){e=Error(e.message+'；清理失败：'+cleanup.message)}
      return reply(m,'error',{error:e.message})
    }
  }
  function refreshDescriptor(){
    // Recompute the descriptor in place; active leases and their native state are left alone.
    pendingPorts=undefined
    Object.assign(descriptor,usbDescriptor({...options,canImport:allowReceive}))
    syncCapabilities()
    if(notifyReadiness)void refreshController()
    return descriptor
  }
  return {descriptor,list,receive,receiveBinary,release,releaseAll,rescan(){
    probes.clear()
    return refreshDescriptor()
  },onReadinessChange(notify){
    // Only the paired client may publish descriptor changes.
    notifyReadiness=notify
    return refreshController()
  },setEnabled(value){
    sharing=value===true
    syncCapabilities()
    if(independent){
      if(sharing)return Promise.resolve()
      epoch++
      return releaseDirection('export')
    }
    if(!descriptor.enabled)return releaseAll()
    if(notifyReadiness)void refreshController()
    return Promise.resolve()
  },async setReceive(value){
    allowReceive=value===true
    refreshDescriptor()
    if(!allowReceive){importEpoch++;await releaseDirection('import')}
    return descriptor
  }}
}
