import {existsSync,readFileSync,writeFileSync,renameSync} from 'node:fs'
import {createServer,Socket} from 'node:net'
import {frame} from './usb.mjs'

export const USB_HELPER_PIPE='\\\\.\\pipe\\CloudWorkUsbHelper'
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
const isShared=d=>d.Stub===true||!!d.PersistedGuid||legacyShared.get(d)===true
function windowsRow(d,displayName){
  const row={busid:d.BusId,raw:d.DeviceName||d.Description||d.BusId,shared:isShared(d),attached:!!d.ClientIPAddress}
  if(displayName)row.displayName=displayName
  // Driver names are observed PnP facts, not a USB/IP compatibility verdict.
  if(typeof d.Driver==='string'&&d.Driver.trim())row.driver=d.Driver.trim()
  if(Array.isArray(d.FunctionDrivers)){
    const names=d.FunctionDrivers.filter(x=>typeof x==='string'&&x.trim()).map(x=>x.trim())
    if(names.length)row.functionDrivers=names
  }
  if([d.VendorId,d.ProductId].every(x=>Number.isInteger(x)&&x>=0&&x<=65535))
    row.vidPid=[d.VendorId,d.ProductId].map(x=>x.toString(16).padStart(4,'0')).join(':')
  if(Number.isInteger(d.DeviceClass))row.deviceClass=d.DeviceClass
  if(Number.isInteger(d.Interfaces))row.interfaces=d.Interfaces
  return row
}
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
    const close=()=>fail(Object.assign(Error('USB/IP 助手连接已关闭'),{code:'ECONNRESET'}))
    const timeout=()=>fail(Object.assign(Error('USB/IP 助手响应超时'),{code:'ETIMEDOUT'}))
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
      if(reply.code!==0){
        const error=Error(String(reply.err||reply.out||('USB/IP 退出 '+reply.code)).trim())
        error.refused=true;return fail(error)
      }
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
export async function windowsUsbPresent(helper,request=runHelper){
  try{
    const info=await request(helper,['cloudwork-status'],{probeOnly:true})
    return JSON.parse(info.out).helper===true
  }catch{return false}
}
export async function windowsUsbState(helper,request=runHelper){
  if(!await windowsUsbPresent(helper,request))return 'missing'
  try{
    await request(helper,['port'],{windowsPorts:true,probeOnly:true})
    return 'ready'
  }catch{return 'controller'}
}
export async function probeWindowsUsb(helper,request=runHelper){
  const state=await windowsUsbState(helper,request)
  if(state==='missing')return 'USB 系统服务未响应。请在托盘的「USB 组件」中选择「安装或修复共享组件」。'
  if(state==='controller')return 'USB 系统服务正常，接收主控未就绪。请重新开启「接收远端 USB 设备」。'
  return 'USB 系统服务和接收主控均正常。'
}

const inactive=()=>Error('USB/IP 未启用，或端点已暂停、断开或取消')
export function usbManager({onLeases,enabled=false,receiveEnabled=false,independent=false,send,isActive=()=>true,commands,port,helper=process.env.CW_USB_HELPER||''}={}){
  // A complete command adapter lets tests inject fake tools without discovery or hardware access.
  let allowReceive=receiveEnabled===true
  const options=commands?{...commands,client:commands.client??'',server:commands.server??'',port,helper,canImport:allowReceive}:{port,helper,canImport:allowReceive}
  const descriptor=usbDescriptor(options)
  if(descriptor.platform==='win32'&&descriptor.builtin)descriptor.cdcV=1
  const call=(file,args)=>helper?runHelper(helper,args):commands.run(file,args)
  const windows=descriptor.platform==='win32',leases=new Map(),probes=new Map()
  const available=descriptor.builtin||typeof commands?.run==='function'
  // In v2 the two grants are peers. A receive-only Windows endpoint must be
  // able to probe its controller before it can advertise an enabled channel.
  const exportSupported=descriptor.canExport
  let sharing=enabled===true,epoch=0,importEpoch=0
  // Failed leases keep their native context. Only a confirmed release is idempotent.
  function confirmed(id,exportError){
    completed.set(id,exportError)
    if(completed.size>256)completed.delete(completed.keys().next().value)
  }
  const completed=new Map()
  let journal
  // Merge by UUID: cleanup on the previous connection can finish after reconnect.
  function history(){
    if(!journal||!existsSync(journal))return new Map()
    return new Map(JSON.parse(readFileSync(journal,'utf8')).map(row=>[row.id,row]))
  }
  function remember(lease,done=false){
    if(!journal||!descriptor.builtin)return
    const rows=history(),{id,busid,receipt,port}=lease
    rows.set(id,done?{id,done}:{id,busid,receipt,port,op:lease.message.op,platform:descriptor.platform})
    const finished=[...rows.values()].filter(r=>r.done)
    for(const row of finished.slice(0,-256))rows.delete(row.id)
    writeFileSync(journal+'.new',JSON.stringify([...rows.values()]),{mode:0o600,flush:true})
    renameSync(journal+'.new',journal)
  }
  function restoreJournal(file){
    journal=file
    for(const row of history().values()){
      const {id,op,busid}=row
      if(!validLease(id))throw Error('USB/IP 恢复记录无效')
      if(row.done===true){confirmed(id);continue}
      if(!validBusid(busid)||!['export','import'].includes(op))throw Error('USB/IP 恢复记录无效')
      leases.set(id,{id,busid,message:{op},cancelled:true,restored:true,setup:Promise.resolve(),
        nativeRecovery:windows&&descriptor.builtin&&row.platform==='win32'&&op==='export'&&/^[a-f0-9]{32}$/.test(row.receipt),
        failure:Error('上次连接未确认清理，请核对本机状态')})
    }
    // Offer a read-only proof scoped to this pairing, not the list of past IDs.
    if(windows&&descriptor.builtin&&completed.size)descriptor.releaseProofV=1
    if(leases.size){syncCleanup();onLeases?.(true)}
  }
  async function verifyRestored(lease){
    const row=history().get(lease.id)
    if(row?.done===true)return
    if(!descriptor.builtin||row?.platform!==descriptor.platform||row.busid!==lease.busid||row.op!==lease.message.op)
      throw Error('原助手或恢复凭据不可用')
    if(row.op==='export'){
      if(windows&&!/^[a-f0-9]{32}$/.test(row.receipt))throw Error('缺少原导出回执')
      lease.receipt=row.receipt
      return confirmExport(lease)
    }
    // A restarted helper may forget slot ownership. Never detach by saved slot or port.
    if(!windows)return releaseImport(row)
    if(!Number.isInteger(row.port)||matchingPorts((await readPorts()).out,row.port,row.busid).length)
      throw Error('无法确认原导入端点已消失，请在本机核实；未执行摘除')
  }
  function syncCleanup(){
    const previousIssues=descriptor.orphaned?.length
    descriptor.orphaned=[...leases.values()].filter(l=>l.failure).map(l=>({leaseId:l.id,busid:l.busid,op:l.message.op,
      ...(l.nativeRecovery?{nativeRecovery:true}:{})}))
    if(descriptor.orphaned.length||previousIssues)notifyReadiness?.()
  }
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
  async function windowsList(){
    const devices=(await state()).filter(d=>validBusid(d.BusId))
    let names=[]
    // Only the Windows client bundle includes the optional local PnP resolver.
    if(devices.length&&descriptor.builtin&&(commands?.windowsDeviceNames||process.platform==='win32'&&!commands)){
      try{
        const resolve=commands?.windowsDeviceNames??(await import('./usb-windows-names.mjs')).windowsDeviceNames
        names=await resolve(devices)
      }catch{} // Missing CIM/PowerShell must not block USB use.
    }
    return devices.map((d,i)=>windowsRow(d,names[i]))
  }
  async function list(){
    const current=epoch
    if(!usable())return []
    if((independent||windows)&&!descriptor.canExport)return []
    try{
      if(verifyController&&allowReceive)await refreshController()
      if(!usable()||epoch!==current)return []
      const devices=windows?(descriptor.canExport?await windowsList():[]):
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
    socket.on('data',data=>{
      if(canUse(lease))send?.({binary:frame(lease.id,data),leaseId:lease.id,valid:()=>canUse(lease)})
      else void release(lease.id).catch(()=>{})
    })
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
      const args=['export',lease.busid,lease.message.bind===false?'shared':'bind']
      if(!windows){
        const status=JSON.parse((await runHelper(helper,['cloudwork-status'])).out)
        if(status.cleanupV!==2)throw Error('Linux USB/IP 助手不支持租约回执，请先升级系统助手')
        check(lease);args.push(lease.id)
      }
      remember(lease)
      lease.exportStarted=true
      const ack=await runHelper(helper,args,{socket,stream:true}).catch(error=>{
        // A negative export acknowledgement precedes capture. Transport loss is ambiguous.
        if(error.refused)lease.exportStarted=false
        throw error
      })
      if(windows){
        if(!/^capture:[a-f0-9]{32}$/.test(ack.out))throw Error('Windows USB/IP 缺少导出回执')
        lease.receipt=ack.out.slice(8)
        remember(lease)
      }else if(ack.out!=='lease:'+lease.id)throw Error('Linux USB/IP 导出回执不匹配')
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
      socket.setNoDelay(true)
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
    if(descriptor.builtin&&!windows){
      const status=JSON.parse((await runHelper(helper,['cloudwork-status'])).out)
      if(status.cleanupV!==2)throw Error('Linux USB/IP 助手不支持租约回执，请先升级系统助手')
      check(lease);args.push(lease.id)
    }
    remember(lease)
    lease.attachStarted=true
    const {out}=await call(descriptor.client,args)
    if((windows||descriptor.builtin)&&/^\s*[0-9]+\s*$/.test(out))lease.slot=Number(out.trim())
    if(descriptor.builtin&&(!Number.isSafeInteger(lease.slot)||!lease.socket||lease.socket.destroyed))throw Error('USB/IP 导入没有建立有效连接')
    check(lease)
    reply(lease.message,'attached',{port:lease.port})
  }
  async function releaseImport({id,port,busid}){
    await runHelper(helper,['release-import',id,String(port),busid])
  }
  async function detach(lease){
    if(descriptor.builtin&&!windows)return releaseImport(lease)
    const ports=matchingPorts((await readPorts()).out,lease.port,lease.busid)
    if(ports.length>1||(ports.length===1&&lease.slot!==undefined&&lease.slot!==ports[0]))throw Error('无法确认 USB/IP 导入端口归属于当前租约，未执行 detach')
    if(ports.length===1){
      if(windows&&lease.slot===undefined)throw Error('Windows USB/IP 未返回导入端口，未执行 detach')
      await call(descriptor.client,windows?['detach','-p',String(ports[0])]:['detach','--port',String(ports[0])])
    }
  }
  async function confirmExport(lease){
    if(windows){
      if(!lease.receipt)throw Error('没有导出回执，需在本机检查 USB 状态')
      lease.nativeRecovery=false
      try{
        const {out}=await runHelper(helper,['wait-release',lease.receipt])
        if(out.startsWith('export-error:'))lease.exportError=out.slice('export-error:'.length).slice(0,512)
      }catch(error){
        // A restarting pipe or a capture still draining is not evidence of
        // native return. Keep polling the same receipt, never the port itself.
        if(error.refused?error.message==='USB capture cleanup timeout':
          ['ENOENT','EPIPE','EBUSY','ETIMEDOUT','ECONNRESET','ECONNREFUSED'].includes(error.code)){
          lease.nativeRecovery=true
          throw error
        }
        // The Windows helper caches the 3.5s return timeout forever, even after
        // replug. A service restart can also evict a previously issued receipt.
        if(!error.refused||!(error.message==='USB native device did not return: '+lease.busid||
          error.message==='Unknown USB export receipt'))throw error
        lease.nativeRecovery=true
        // State() includes only physical devices and VBox stubs. Prove that the
        // port is native AND unreserved now. Never bind, cycle or detach by busid.
        const {out,err}=await runHelper(helper,['state'])
        const rows=JSON.parse(out)?.Devices
        const matches=Array.isArray(rows)?rows.filter(d=>d?.BusId===lease.busid):[]
        const [d]=matches
        // Older helpers did not return Physical: their state schema only
        // distinguished native entries from capture stubs via Compatibility.
        const native=d?.Physical===undefined?['known-driver','unverified'].includes(d?.Compatibility):d.Physical===true
        if(err||matches.length!==1||!native||d.Stub!==false||d.ClientIPAddress!==null||
          typeof d.InstanceId!=='string'||!d.InstanceId.trim()||d.Compatibility==='shared')throw error
      }
      return
    }
    const {out}=await runHelper(helper,['cleanup-result',lease.busid,lease.id])
    const result=JSON.parse(out)
    if(result?.leaseId!==lease.id||result.busid!==lease.busid||result.cleaned!==true||
       !['restored','not_owned','untouched'].includes(result.state))throw Error('Linux USB/IP 清理回执不匹配')
  }
  async function release(id,retry=false){
    const lease=leases.get(id)
    if(!lease){
      if(completed.has(id))return true
      throw Error('未知租约，不能确认本机 USB/IP 已清理')
    }
    if(lease.cleanup)return lease.cleanup
    if(lease.failure&&!retry)throw lease.failure
    lease.cancelled=true
    // Stop forwarding now. On retry only recheck outstanding native work.
    const socket=lease.socket
    let drain
    if(!windows&&lease.helperStream&&socket&&!socket.destroyed&&!socket.writableEnded){
      drain=new Promise(resolve=>{
        const timer=setTimeout(()=>{socket.destroy();resolve()},8000)
        socket.once('close',()=>{clearTimeout(timer);resolve()});socket.end()
      })
    }else socket?.destroy()
    if(lease.server?.listening)lease.server.close()
    lease.cleanup=(async()=>{
      await lease.setup.catch(()=>{})
      await drain
      lease.socket?.destroy()
      if(lease.server?.listening)await new Promise(resolve=>lease.server.close(resolve))
      if(!lease.nativeDone){
        if(lease.restored)await verifyRestored(lease)
        if(lease.exportStarted)await confirmExport(lease)
        if(lease.attachStarted)await detach(lease)
        if(lease.unbind)await lease.unbind()
        lease.nativeDone=true
      }
      remember(lease,true)
      leases.delete(id);confirmed(id,lease.exportError)
      if(!leases.size)onLeases?.(false)
      return true
    })().catch(error=>{
      lease.failure??=error
      throw error
    }).finally(()=>{lease.cleanup=null;syncCleanup()})
    return lease.cleanup
  }
  async function releaseDirection(op){
    const selected=[...leases.values()].filter(lease=>!op||lease.message.op===op)
    const results=await Promise.allSettled(selected.map(lease=>release(lease.id)))
    const errors=results.filter(result=>result.status==='rejected').map(result=>result.reason)
    if(errors.length)throw new AggregateError(errors,errors.map(error=>error.message).join('; '))
  }
  async function releaseAll({disconnected=false}={}){
    epoch++;importEpoch++
    pendingPorts=undefined
    if(verifyController){descriptor.canImport=false;syncCapabilities()}
    try{await releaseDirection()}catch(error){
      // Report only settled failures from a permanently closed connection.
      // The local UI can later compare these IDs to its own completed journal.
      if(disconnected&&windows&&descriptor.builtin&&journal&&leases.size&&
         [...leases.values()].every(l=>l.failure&&!l.cleanup&&l.cancelled)){
        onLeases?.(true,{journal,ids:[...leases.keys()]})
      }
      throw error
    }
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
    if(m.op==='receipt'){
      const confirmed=descriptor.releaseProofV===1&&validLease(m.leaseId)&&completed.has(m.leaseId)&&!leases.has(m.leaseId)
      return reply(m,'receiptResult',{confirmed})
    }
    if(m.op==='release'){
      try{
        if(!validLease(m.leaseId))throw Error('USB/IP 租约标识无效')
        await release(m.leaseId,m.retry!==false)
        const exportError=completed.get(m.leaseId)
        return reply(m,'released',m.verify===true?{confirmed:true,...(exportError?{exportError}:{})}:{})
      }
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
    }catch(e){
      // The preflight rejection ran no native operation. Never certify an existing lease.
      if(validLease(m.leaseId)&&!leases.has(m.leaseId))confirmed(m.leaseId)
      return reply(m,'error',{error:e.message})
    }
    completed.delete(m.leaseId)
    const lease={id:m.leaseId,busid:m.busid,message:m};leases.set(lease.id,lease)
    // Assign setup before dispatch so reentrant cancellation always waits for it.
    lease.setup=Promise.resolve().then(()=>{check(lease);return m.op==='export'?openSource(lease):openTarget(lease)})
    if(leases.size===1)onLeases?.(true)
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
  return {restoreJournal,descriptor,list,receive,receiveBinary,release,releaseAll,rescan(){
    probes.clear()
    return refreshDescriptor()
  },onReadinessChange(notify){
    // A live client or the Hub local endpoint publishes readiness changes.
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
