import {traffic} from '../protocol/traffic-scheduler.mjs'
import {deviceAddress,verifiedTransport} from './server-trust.mjs'
import {sshEndpoint} from './ssh.mjs'
import {clientVersion,newer} from '../update.mjs'
import {validOffer} from '../protocol/update-transfer.mjs'
import {routeBinary,desktopServices} from '../protocol/device-channel.mjs'
import {fileEndpoint} from './files.mjs'
import metadata from '../../package.json' with {type:'json'}
import {createHash,generateKeyPairSync,createPrivateKey,createPublicKey,sign,randomInt} from 'node:crypto'
import {hostname} from 'node:os'
import {isIP} from 'node:net'
import {X509Certificate} from 'node:crypto'
import {join} from 'node:path'
import {mkdirSync, openSync, closeSync, linkSync, readFileSync, writeFileSync, existsSync, renameSync, rmSync} from 'node:fs'
import {createInterface} from 'node:readline/promises'
import WebSocket from 'ws'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {accessLabels,accessEnabled,validReason,validWait,validAccessId,decodeStep, allowed, validate, channel, heartbeat, maxFrameBytes} from '../protocol/policy.mjs'
import {displayName} from '../protocol/discovery.mjs'
import {discover} from './discovery.mjs'
import {projectTasks} from './tasks.mjs'
import {usbManager} from '../protocol/usb-endpoint.mjs'
import {unframe} from '../protocol/usb.mjs'
import {createPreview} from './preview.mjs'

export async function connectDriver(transport) {
  const client=new Client({name:'cloudwork-device',version:metadata.version})
  try {
    await client.connect(transport)
    const tools=[]
    let cursor
    do {
      const page=await client.listTools({cursor})
      tools.push(...page.tools.filter(t=>allowed.has(t.name)))
      cursor=page.nextCursor
    } while(cursor)
    if(!tools.some(t=>t.name==='run_steps')) throw Error('驱动未提供 run_steps，不降级为逐步调用')
    return {tools,client}
  } catch(e){await client.close(); throw e}
}

// This key belongs to the installation, not to a pairing or a network adapter.
function deviceKey(dir){
  const file=join(dir,'identity.pem')
  if(!existsSync(file)){
    const {privateKey}=generateKeyPairSync('ed25519')
    writeFileSync(file,privateKey.export({type:'pkcs8',format:'pem'}),{flag:'wx',mode:0o600})
  }
  const key=createPrivateKey(readFileSync(file))
  if(key.asymmetricKeyType!=='ed25519')throw Error('设备身份密钥无效')
  return key
}

export function attach(socket,driver,credentials,isActive,onPaired,begin,identity,onName,usb=null,revision=()=>0,control={}) {
  let challenged=false,binding='',managed=false
  socket.once('upgrade',res=>{
    if(res.socket.encrypted)binding=res.socket.exportKeyingMaterial(32,'EXPORTER-CloudWork-device').toString('hex')
  })
  let paired=false
  const busy=new Map()
  socket.cancelCalls=lane=>{for(const [key,ctrl] of busy)if(!lane||key===lane)ctrl.abort()}
  socket.once('close',()=>socket.cancelCalls())
  const dev=credentials.dev===true
  let files
  const canTransfer=credentials.fileV===1&&credentials.sshExec===true
  socket.once('close',()=>files?.close())
  const ssh=credentials.sshExec?sshEndpoint(socket,()=>isActive('ssh'),begin):null
  socket.cancelSSH=()=>ssh?.close(true)
  socket.once('open',()=>{
    if(control.current&&!control.current())return socket.terminate()
    socket.send(JSON.stringify({...credentials,batchChecks:true,longInput:true,version:metadata.version,tools:driver.tools}))
    credentials=null
  })
  socket.reportPolicy=(ack,error)=>{
    if(!managed||control.ending?.()||socket.readyState!==WebSocket.OPEN)return
    const policy=control.policy(),paused=control.paused()
    control.preview?.check()
    files?.check()
    socket.send(JSON.stringify({policy,paused,ack,error,allowAccessRequests:control.prompts?.enabled()}))
    // Advertise only after the Hub has applied resume or restored trust.
    control.preview?.refresh()
    socket.refreshBrowser?.()
    control.monitorActive?.(!paused&&policy.master&&policy.ssh)
  }
  const lanes={
    file(data){if(!files)throw Error();return files.receive(data)},
    update(raw){
      if(paired&&challenged&&binding&&managed&&isActive('ssh'))control.updates?.chunk?.(raw)
    },
    usb(raw){
      const packet=paired&&unframe(raw)
      if(!packet)throw Error()
      if(isActive('usb'))usb?.receiveBinary(packet)
    }
  }
  socket.on('message',async (raw,isBinary)=>{
    try {
      if(isBinary){
        if(!control.ending?.())await routeBinary(raw,lanes)
        return
      }
      const msg=JSON.parse(raw.toString())
      if(paired&&control.ending?.()){
        if(msg.usb?.op==='release')await usb?.receive(msg)
        return
      }
      if(msg.file!==undefined){
        if(!files||raw.length>32768||Object.keys(msg).length!==1)throw Error()
        return await files.receive(msg.file)
      }
      if(msg.accessPrompt!==undefined||msg.dismissAccess!==undefined){
        if(!paired||!challenged||!binding||!managed||!control.prompts||!control.current()||
          raw.length>1024||Object.keys(msg).length!==1)return
        const r=msg.accessPrompt,id=r?.requestId??msg.dismissAccess
        if(!validAccessId(id))return
        if(msg.dismissAccess)return control.prompts.dismiss(id)
        if(!r||!isActive('ssh')||!control.prompts.enabled()||Object.keys(r).length!==4)return
        const {capability,reason,timeoutSeconds}=r
        if(typeof capability!=='string'||!Object.hasOwn(accessLabels,capability)||!validReason(reason)||!validWait(timeoutSeconds)||
          dev&&['usb','usbReceive'].includes(capability)||accessEnabled(control.policy(),capability))return
        control.prompts.show(r)
        return
      }
      if(msg.accessNotice!==undefined){
        // A notice is informational. It must never fall through to setPermission.
        if(!paired||!challenged||!binding||!managed||!control.accessNotice||!isActive('ssh')||
          raw.length>1024||Object.keys(msg).length!==1||!msg.accessNotice)return
        const {capability,reason}=msg.accessNotice
        if(Object.keys(msg.accessNotice).length!==2||typeof capability!=='string'||!Object.hasOwn(accessLabels,capability)||!validReason(reason)||
          dev&&['usb','usbReceive'].includes(capability)||accessEnabled(control.policy(),capability))return
        control.accessNotice(accessLabels[capability],reason.trim())
        return
      }
      if(msg.managedUpdate!==undefined||msg.updateOffer!==undefined||msg.updateCommit!==undefined){
        // This is not an exec channel. Ignore unknown/extended requests, and never
        // honor an upgrade before normal WSS pairing and local authorization.
        if(!paired||!challenged||!binding||!managed||!control.updates||!isActive('ssh')||
           raw.length>256||Object.keys(msg).length!==1)return
        if(msg.updateOffer!==undefined){
          const offer=msg.updateOffer
          if(!control.updates.chunk||!validOffer(offer))return
          const {id,target}=offer
          control.updates.start(id,target,(stage,offset)=>{
            if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify({updateProgress:{id,stage,offset}}))
          },offer)
          return
        }
        const request=msg.managedUpdate??msg.updateCommit
        if(typeof request?.id!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(request.id)||
           Object.keys(request).length!==2)return
        const {id,target,decision}=request
        if(msg.managedUpdate!==undefined){
          if(!clientVersion(target)||!newer(target))return
          control.updates.start(id,target,stage=>{
            if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify({updateProgress:{id,stage}}))
          })
        }else if(['install','wait','cancel'].includes(decision))control.updates.commit(id,decision)
        return
      }
      if(paired&&msg.assistEnd===true&&control.endAssistance?.(false))return
      if(paired&&msg.preview!==undefined){control.preview?.receive(msg.preview);return}
      if(paired&&msg.monitorDetail!==undefined){
        if(typeof msg.monitorDetail?.processes==='boolean')control.monitorDetail?.(msg.monitorDetail.processes)
        return
      }
      if(paired&&msg.ssh&&ssh)return ssh.receive(msg)
      if(paired&&msg.usb){
        if(msg.usb.op!=='release'&&!isActive('usb')){
          const {key,leaseId}=msg.usb
          return socket.send(JSON.stringify({usb:{op:'error',key,leaseId,error:'USB/IP 未授权'}}))
        }
        await usb?.receive(msg);return
      }
      if(paired && managed && msg.setPermission){
        const {key,value,id}=msg.setPermission
        if(typeof id!=='string'||!id||id.length>128)throw Error()
        if(msg.setPermission.requestId!==undefined&&(!validAccessId(msg.setPermission.requestId)||!control.prompts?.enabled())){
          socket.reportPolicy(id,'本机不接受权限申请');return
        }
        try{await control.setPermission(key,value);socket.reportPolicy(id)}
        catch(e){socket.reportPolicy(id,e.message||'权限设置失败')}
        return
      }
      const {paired:id,key,params,issued,challenge,serverName}=msg
      if(!paired&&typeof msg.pairError==='string'){control.failed?.(msg.pairError);return socket.terminate()}
      if(!paired&&msg.waiting===true&&challenged&&control.waiting){control.waiting(msg.expiresAt,msg.policyV);return}
      if(!paired && challenge!==undefined){
        if(!identity||challenged||typeof challenge!=='string'||!/^[\w-]{32}$/.test(challenge))throw Error()
        challenged=true
        const data=Buffer.from((dev?'CloudWork/device/dev/v1:':'CloudWork/device/v1:')+challenge+':'+binding)
        socket.send(JSON.stringify({proof:sign(null,data,identity).toString('base64url')}))
        return
      }
      if(!paired && id){
        if(identity&&!challenged||dev!==(msg.dev===true))throw Error()
        managed=(msg.policyV===1||msg.policyV===2)&&!!control.policy
        const services=desktopServices(msg,{policyV:managed?msg.policyV:0,signed:challenged&&binding,
          identity:challenged,temporary:msg.temporary,transfer:canTransfer})
        onPaired(id,issued,displayName(serverName)??'',msg.refreshDesktop===true,msg,services)
        if(services.files){
          files=fileEndpoint({socket,dir:control.dir,dev,isActive,begin,browser:control.browser})
          socket.checkFiles=files.check
        }
        paired=true;socket.reportPolicy();return
      }
      if(paired && !key && serverName!==undefined){onName?.(displayName(serverName)??'');return}
      if(!paired || !key || !validate(params)) return socket.terminate()
      const lane=channel(params.name)
      if(busy.has(lane)) return socket.terminate()
      const ctrl=new AbortController()
      busy.set(lane,ctrl)
      if(socket.readyState!==WebSocket.OPEN) return
      // Decide before painting a foreground warning; check again at dispatch in case
      // the local user tightened permissions while the tray was painting.
      const browser=lane==='browser'
      const preview=!browser&&begin&&driver.preview?driver.preview(params):params
      const started=revision(lane)
      const unchanged=()=>!ctrl.signal.aborted && isActive(lane) && revision(lane)===started
      const offered=()=>browser?!!control.browser:driver.tools.some(t=>t.name===params.name) && (!driver.preview||!!driver.preview(params))
      const allowedNow=()=>socket.readyState===WebSocket.OPEN && unchanged() && offered()
      const end=preview && begin && isActive(lane) ? await begin(preview,allowedNow) : undefined
      try{
        if(socket.readyState!==WebSocket.OPEN)return
        let result
        const error=text=>({isError:true,content:[{type:'text',text}]})
        if(!unchanged())result=error('设备已暂停或断开')
        else if(!preview)result=backgroundDenied()
        else if(!offered())result=error('本机未开启此能力')
        else try{
          result=browser?await control.browser.callTool(params,{signal:ctrl.signal}):await driver.client.callTool(params,undefined,{signal:ctrl.signal})
          if(!allowedNow())result=error('权限已改变，操作可能已执行，结果已丢弃，请勿重放。')
          else if(params.name==='get_desktop_state' && end?.mapDesktop)result=end.mapDesktop(result)
        }
        catch{result=error('设备操作中断，执行结果未知，请勿直接重放。')}
        if(!control.ending?.()&&socket.readyState===WebSocket.OPEN){
          const frame=JSON.stringify({key,result})
          // Measure the actual UTF-8 frame, including base64 and structured content.
          socket.send(Buffer.byteLength(frame)<=maxFrameBytes?frame:JSON.stringify({key,
            result:error('响应超过 12 MiB，操作可能已执行，请勿重放。请降低截图尺寸、缩小查询或单独读取状态。')}))
        }
      }finally{end?.();busy.delete(lane)}
    } catch {socket.terminate()}
  })
}

// Preflight the entire batch locally. CUA inherits the batch mode only for actions
// without their own mode; desktop scope can inject OS input even in background mode.
function backgroundBatch(batch){
  function unsafe(a){
    return !a || typeof a!=='object' || Array.isArray(a) ||
      (a.delivery_mode!==undefined && a.delivery_mode!=='background') ||
      (a.scope!==undefined && a.scope!=='window') || a.target?.kind==='desktop' || a.target==='desktop'
  }
  if(unsafe(batch) || (batch.observe && unsafe(batch.observe)))return null
  const steps=[]
  for(const raw of batch.steps){
    const step=decodeStep(raw)
    if(!step || unsafe(step.wait_for??{}) || step.expect?.some(unsafe))return null
    if(!step.tool){steps.push(step);continue}
    if(unsafe(step.args))return null
    const input={...step.args}
    delete input.foreground_fallback
    if(!['move_cursor','zoom','get_window_state'].includes(step.tool))input.delivery_mode='background'
    steps.push({...step,args:input})
  }
  return {...batch,steps,delivery_mode:'background',foreground_fallback:false}
}

const backgroundDenied=()=>({isError:true,content:[{type:'text',text:'本机仅允许后台 CUA，整批未执行。请使用窗口范围的后台操作，不要尝试前台回退。'}]})

export function combine(tasks,driver,allowForeground=()=>false) {
  const tools=[...tasks.tools,...(driver?.tools||[])]
  function prepare(params){
    if(allowForeground()===true)return params
    const {name,arguments:args}=params
    // Launch may activate packaged apps or run arbitrary arguments. Full-screen
    // capture and window management also exceed the background-window boundary.
    if(['launch_app','bring_to_front','set_window_frame','get_desktop_state'].includes(name))return null
    if(name==='invoke_menu'){
      if(args.delivery_mode!==undefined && args.delivery_mode!=='background')return null
      return {name,arguments:{...args,delivery_mode:'background'}}
    }
    if(name!=='run_steps')return params
    const batch=backgroundBatch(args)
    return batch?{name,arguments:batch}:null
  }
  function preview(params){
    const call=prepare(params)
    // The tray needs canonical target IDs even when the driver takes raw shorthand.
    if(call!==params || params.name!=='run_steps')return call
    const args=params.arguments
    return {...params,arguments:{...args,steps:args.steps.map(decodeStep)}}
  }
  return {tools,preview,client:{callTool(params,_schema,options){
    if(!tools.some(t=>t.name===params.name) || !validate(params)) throw Error('未启用或参数错误')
    if(params.name==='project_task')return tasks.callTool(params,options)
    const call=prepare(params)
    return call?driver.client.callTool(call,undefined,options):backgroundDenied()
  }}}
}

export async function chooseAddress(saved,manual,ask,search=discover){
  let url=manual||saved?.url
  if(!url){
    const choices=await search()
    const menu=choices.map((s,i)=>`${i+1}. ${s}`).join('\n')
    const answer=(await ask(menu+'\n选择服务器编号或填写 WSS 地址：')).trim()
    url=choices[Number(answer)-1]||answer
  }
  let address
  try{address=deviceAddress(url)}catch{throw Error('请使用 wss://服务器:7576/device')}
  if(saved && saved.url!==address.href) throw Error('设备已绑定其他地址')
  return address
}

// A bundled certificate is a per-server trust anchor, never a global CA.
export function deviceEndpoint(address,localCert,bundle=new URL('../../development-public.pem',import.meta.url)){
  const endpoint=new URL(address.href)
  if(endpoint.protocol!=='wss:')return {endpoint}
  const explicit=existsSync(localCert)?readFileSync(localCert):undefined
  if(!existsSync(bundle))return {endpoint,ca:explicit}
  const pem=readFileSync(bundle),cert=new X509Certificate(pem)
  const host=endpoint.hostname
  if(!host.includes('.')){
    const matches=cert.subjectAltName?.split(', ').filter(s=>s.startsWith('DNS:'+host+'.'))||[]
    if(matches.length===1){
      const full=matches[0].slice(4)
      if(/^[a-z0-9.-]+$/.test(full)&&cert.checkHost(full,{subject:'never',wildcards:false}))endpoint.hostname=full
    }
  }
  const verified=(isIP(endpoint.hostname)&&cert.checkIP(endpoint.hostname))||cert.checkHost(endpoint.hostname,{subject:'never',wildcards:false})
  return {endpoint,ca:explicit??(verified?pem:undefined)}
}

// Publish only complete credentials. First use must not overwrite another
// pairing; a switch may replace only the exact binding the user confirmed.
function writeBinding(file,data,original){
  const tmp=file+'.'+randomInt(2**40)+'.new'
  const fd=openSync(tmp,'wx',0o600)
  try{
    try{writeFileSync(fd,data,{flush:true})}finally{closeSync(fd)}
    if(!original)return linkSync(tmp,file)
    const prior=JSON.parse(readFileSync(file,'utf8'))
    if(prior.url!==original.url||prior.token!==original.token||prior.serverPin!==original.serverPin)
      throw Error('配对状态已改变')
    renameSync(tmp,file)
  }finally{rmSync(tmp,{force:true})}
}

export async function startDevice({dir=process.env.CW_HOME||'.cloudwork',manual,cua=false,foreground=false,usbEnabled=false,usbReceiveEnabled=false,restore=false,ui,password,temporary=false,replaceUrl,serverPin,checkService=false,dev=metadata.dev===true,devBuild=metadata.build??'dev'}={}){
  if(!ui && !process.stdin.isTTY) throw Error('请从本机交互终端连接')
  // A Dev installation has a distinct signature domain. Old Hubs must fail
  // closed rather than silently publish it as a regular device.
  if(dev&&(temporary||usbEnabled||usbReceiveEnabled||!ui?.policy||!/^[a-z0-9][a-z0-9-]{0,39}$/.test(devBuild)))
    throw Error('开发版仅支持独立长期配对，不接管 USB')
  if(temporary&&!ui)throw Error('临时协助需要本机面板')
  if(!temporary)mkdirSync(dir,{recursive:true,mode:0o700})
  const file=join(dir,'device.json')
  const original=!temporary&&existsSync(file)?JSON.parse(readFileSync(file,'utf8')):null
  if(replaceUrl!==undefined&&(!original||replaceUrl!==original.url||restore||!manual||manual===replaceUrl))throw Error('配对状态已改变')
  const saved=replaceUrl===undefined?original:null
  const tasks=temporary?{tools:[]}:projectTasks(dir)
  if((restore&&!saved)||(saved&&(typeof saved.token!=='string'||!/^[A-Za-z0-9_-]{32}$/.test(saved.token))))
    throw Object.assign(Error('自动重连缺少有效设备身份'),{code:'CW_BINDING'})
  const rl=ui?null:createInterface({input:process.stdin,output:process.stdout})
  const address=await chooseAddress(saved,manual,q=>rl.question(q))
  if(dev&&address.protocol!=='wss:')throw Error('开发版需要安全连接')
  if(!ui) console.log('服务器：',address.href)
  let pin=temporary?String(randomInt(1000000)).padStart(6,'0'):undefined
  const credentials=temporary?{assistPin:pin}:saved?{token:saved.token}:{enroll:true,password}
  const identity=temporary?generateKeyPairSync('ed25519').privateKey:deviceKey(dir)
  const publicKey=createPublicKey(identity).export({format:'jwk'}).x
  const cert=join(dir,'server.pem')
  const target=deviceEndpoint(address,cert)
  const {endpoint}=target
  const pinned=saved&&Object.hasOwn(saved,'serverPin')?saved.serverPin:serverPin
  const transport=await verifiedTransport(target,pinned,checkService&&!saved)
  if(ui?.current&&!ui.current())throw Error('连接已取消')
  const sshExec=endpoint.protocol==='wss:'
  // The SDK's default environment omits display/session sockets on Unix.
  const openDriver=()=>{
    const keys=['DISPLAY','WAYLAND_DISPLAY','XAUTHORITY','DBUS_SESSION_BUS_ADDRESS','AT_SPI_BUS_ADDRESS',
      'XDG_RUNTIME_DIR','XDG_SESSION_TYPE','XDG_CURRENT_DESKTOP','LANG','LC_ALL','TMPDIR']
    const env=Object.fromEntries(keys.filter(k=>process.env[k]).map(k=>[k,process.env[k]]))
    return connectDriver(new StdioClientTransport({command:process.env.CW_DRIVER||'cua-driver',args:['mcp'],env}))
  }
  let driver=cua?await openDriver():null
  if(ui?.current&&!ui.current()){
    await driver?.client.close().catch(()=>{})
    throw Error('连接已取消')
  }
  const allowForeground=()=>ui?ui.foregroundAllowed?.()===true:foreground===true
   const device=combine(tasks,driver,allowForeground)
  if(!ui)console.log('本次提供：',[...(sshExec?['SSH 终端']:[]),...device.tools.map(t=>t.name)].join(', ')||'仅配对')
   const socket=new WebSocket(endpoint,{...transport,maxPayload:maxFrameBytes,handshakeTimeout:10000})
  socket.once('open',()=>heartbeat(socket))
  let paired=false,waiting=false,expiry,expiresAt=0,ending=false,drainable=false
  function expireAt(time,limit){
    if(!Number.isSafeInteger(time)||time<=Date.now())throw Error()
    clearTimeout(expiry)
    expiresAt=Math.min(time,Date.now()+limit)
    expiry=setTimeout(()=>{if(!endAssistance())socket.terminate()},expiresAt-Date.now()).unref()
  }
  let networkError
  socket.on('error',e=>{networkError=e.code;if(!ui)console.error(e.message)})
  const stop=()=>socket.terminate()
  socket.on('close',()=>{
    clearTimeout(expiry)
    process.off('SIGINT',stop);rl?.close()
    if(driver){driver.client.onclose=undefined;void driver.client.close().catch(()=>{})}
    if(ui) ui.closed(paired,networkError)
    else console.log(paired?'连接已关闭，未确认结果的批次请人工核查。':'连接失败，请检查地址、设备身份或服务器是否支持直连。')
  })
  if(rl){process.once('SIGINT',stop);rl.on('SIGINT',stop)}
  if(driver) driver.client.onclose=stop
  const policy=ui?.policy?.()
  let independent=false
  const isActive=lane=>paired&&!ending&&socket.readyState===WebSocket.OPEN&&(!ui||ui.isActive(lane))&&
    (!temporary||(Date.now()<expiresAt&&lane!=='tasks'))&&
    (lane!=='usb'||!dev&&(independent||!policy||ui.policy().usb))
  // A receive-only client cannot grant that direction to a pre-v2 Hub.
  const usb=usbManager({independent:!!policy,enabled:usbEnabled,receiveEnabled:usbReceiveEnabled,
    onLeases:ui?.usbBusy,isActive:()=>isActive('usb'),send:message=>{
      if(socket.readyState!==WebSocket.OPEN)return
      if(ending&&!['released','error'].includes(message.usb?.op))return
      if(!message.binary)return socket.send(JSON.stringify(message))
      if(!traffic(socket).enqueue(message.leaseId,message.binary,message.valid))socket.terminate()
    }})
  const cleanupUsb=(disconnected=false)=>{void usb.releaseAll({disconnected}).catch(e=>console.error('USB/IP 清理失败：'+e.message))}
  socket.on('close',()=>cleanupUsb(true))
  const advertiseUsb=()=>{
    if(dev||process.platform==='darwin'||ending||!paired||socket.readyState!==WebSocket.OPEN)return
    const descriptor=!independent&&policy&&!ui.policy().usb?{...usb.descriptor,enabled:false,canImport:false,canExport:false}:usb.descriptor
    socket.send(JSON.stringify({usb:{...descriptor,receive:descriptor.canImport,paused:!isActive('usb')}}))
    ui?.usbStatus?.({...descriptor,cleanupIssues:descriptor.orphaned?.length??0})
  }
  socket.refreshUsb=()=>{
    if(!isActive('usb'))cleanupUsb()
    else if(paired)usb.onReadinessChange(advertiseUsb)
    advertiseUsb()
  }
  // Load telemetry only for peers that opted in on both sides. A failed
  // sampler must never terminate SSH, USB or desktop control.
  let monitor,monitorV=0,sampling=false,detailAt=-Infinity,processAt=-Infinity
  const canReport=()=>sampling&&isActive('ssh')
  function report(data){
    if(!canReport()||socket.bufferedAmount>65536)return
    const frame=JSON.stringify({monitor:data})
    if(Buffer.byteLength(frame)<=65536)socket.send(frame)
  }
  function monitorActive(enabled){
    if(!monitorV||enabled===sampling)return
    sampling=enabled
    if(!enabled){monitor?.stop();return}
    import('../monitor/monitor.mjs').then(({createMonitor})=>{
      if(!canReport())return
      monitor??=createMonitor({socket,report})
      monitor.start()
    }).catch(()=>{sampling=false})
  }
  socket.once('close',()=>monitorActive(false))
  const preview=sshExec&&policy&&ui.previewAllowed&&ui.previewStatus?createPreview({
    launch:ui.previewLaunch,
    cuaActive:()=>!!driver&&isActive('cua')&&allowForeground(),
    socket,endpoint,transport,ui,trusted:()=>independent&&isActive('ssh')&&!ui.paused()&&ui.policy().master&&ui.policy().ssh
  }):null
  // After consent ends the control socket is useful only for release receipts.
  // Drop every other lane immediately, even if the peer is slow or never answers.
  function endAssistance(local=true){
    if(ending)return true
    if(!temporary||!paired||!drainable||socket.readyState!==WebSocket.OPEN)return false
    ending=true;clearTimeout(expiry)
    expiry=setTimeout(()=>socket.terminate(),40000).unref()
    if(local)socket.send(JSON.stringify({assistEnd:true}))
    monitorActive(false);preview?.check();socket.cancelCalls();socket.cancelSSH()
    cleanupUsb()
    if(!local)ui?.ended?.()
    return true
  }
  if(temporary)socket.endAssistance=endAssistance
  const updates=!dev&&!temporary&&sshExec&&policy&&ui?.updates?ui.updates:null
  const accessNotice=sshExec&&!temporary&&policy&&ui?.accessNotice
  const prompts=sshExec&&!temporary&&policy?ui?.prompts:undefined
  const browser=sshExec&&!temporary&&policy?ui?.browser:null
  let negotiatedBrowser=false
  if(prompts)socket.accessDecision=(requestId,allow)=>{
    if(independent&&isActive('ssh')&&validAccessId(requestId))socket.send(JSON.stringify({accessDecision:{requestId,allow}}))
  }
  const hello={platform:ui?.platform??process.platform,arch:process.arch,available:ui?.available,
    fileV:!temporary&&sshExec&&policy?1:undefined,
    updatePushV:updates?.chunk?1:undefined,
    ...dev?{dev:true,devBuild}:{},managedUpdateV:updates?1:undefined,assistEndV:temporary?1:undefined,monitorV:policy?1:undefined,sshExec,serverNames:true,publicKey,...credentials,name:hostname(),policy,paused:ui?.paused?.(),
    accessPromptV:prompts?1:undefined,allowAccessRequests:prompts?.enabled(),
    accessNoticeV:accessNotice?1:undefined,previewV:preview?1:undefined,
    browserV:browser?1:undefined,
    previewSnapshotV:preview?1:undefined,
    previewInputV:preview&&ui.previewInput!==false?1:undefined,
    previewTouchV:preview&&ui.previewInput!==false?1:undefined,
    policyV:policy?2:undefined,usb:dev||policy&&!policy.usb?undefined:usb.descriptor}
  attach(socket,device,hello,isActive,(id,issued,label,canRefresh,msg,services)=>{
    if(socket.readyState!==WebSocket.OPEN||ui?.current&&!ui.current())throw Error()
    independent=msg.policyV===2&&!!policy
    monitorV=services.monitor?1:0
    if(temporary){
      if(!independent||!waiting||Date.now()>=expiresAt||msg.temporary!==true||issued!==undefined)throw Error()
      drainable=msg.assistEndV===1
      expireAt(msg.expiresAt,3600000)
    }else if(msg.temporary)throw Error()
    if(!temporary&&!saved&&(typeof issued!=='string'||!/^[A-Za-z0-9_-]{32}$/.test(issued)))throw Error('服务器未签发有效身份')
    if((msg.policyV===1||independent)&&msg.restrict&&ui?.restrict){
      ui.restrict(msg.restrict)
      if(!ui.policy().usb)void usb.setEnabled(false).catch(stop)
      if(!ui.policy().usbReceive)void usb.setReceive(false).catch(stop)
    }
    if(canRefresh && ui)socket.setCua=async enabled=>{
      if(!!driver===enabled)return
      const next=enabled?await openDriver():null
      if(socket.readyState!==WebSocket.OPEN){await next?.client.close();return}
      const old=driver;driver=next
      if(driver)driver.client.onclose=stop
      Object.assign(device,combine(tasks,driver,allowForeground))
      socket.send(JSON.stringify({desktopTools:driver?.tools??[]}))
      if(old){old.client.onclose=undefined;await old.client.close().catch(()=>{})}
    }
    if(msg.restrict?.cua===false && driver && ui?.restrict && socket.setCua)void socket.setCua(false).catch(stop)
    socket.setUsb=async enabled=>{
      const cleanup=usb.setEnabled(enabled)
      if(independent)advertiseUsb()
      else socket.refreshUsb() // Legacy servers couple both directions to the export grant.
      await cleanup
    }
    socket.setUsbReceive=async enabled=>{const cleanup=usb.setReceive(enabled);advertiseUsb();await cleanup}
    // Only a paired socket may advertise: the server drops an unpaired device that sends a USB descriptor.
    socket.rescanUsb=async()=>{usb.rescan?.();advertiseUsb()}
    if(!temporary&&!saved){
      const data=JSON.stringify({token:issued,url:address.href,serverPin:pinned})
      writeBinding(file,data,original)
    }
    if(!dev&&!temporary){
      const scope=createHash('sha256').update(JSON.stringify([publicKey,id])).digest('hex')
      usb.restoreJournal(join(dir,'usb-recovery-'+scope+'.json'))
    }
    paired=true
    if(browser&&services.browser){
      negotiatedBrowser=true
      let reported
      socket.refreshBrowser=()=>{
        if(socket.readyState!==WebSocket.OPEN||!ui.current())return
        const status=browser.status(),ready=isActive('browser')&&status.ready
        const actionsV=ready?status.actionsV||1:0
        const flowV=ready&&status.flowV===1?1:undefined
        const report=actionsV+':'+(flowV||0)
        socket.checkFiles?.()
        if(report===reported)return
        if(!ready)socket.cancelCalls('browser')
        browser.activate(ready);reported=report
        socket.send(JSON.stringify({browser:{ready,actionsV,flowV}}))
      }
    }
    if(ui)ui.paired(address.href,label,expiresAt)
    else console.log('设备已连接，已启用的操作直接执行，Ctrl+C 断开。')
    preview?.paired(services.preview)
    if(!dev){advertiseUsb();usb.onReadinessChange(advertiseUsb)}
  },ui?.begin,identity,ui?.renamed,usb,ui?.revision,{
    dir,preview,ending:()=>ending,endAssistance,
    get browser(){return negotiatedBrowser?browser:null},
    get updates(){return independent?updates:null},
    monitorActive,monitorDetail(processes){
      if(!monitor||!canReport())return
      const time=Date.now(),request=processes&&time-processAt>=5000
      if(!request&&time-detailAt<1000)return
      detailAt=time;if(request)processAt=time
      monitor.detail(request)
    },
    prompts,
    accessNotice:accessNotice?((label,reason)=>{if(independent)accessNotice(label,reason)}):undefined,
    policy:ui?.policy,paused:ui?.paused,setPermission(key,value){
      if(temporary||!independent||!ui?.setPermission||dev&&['usb','usbReceive'].includes(key))throw Error('此连接不允许服务器修改权限')
      return ui.setPermission(key,value)
    },
    current:ui?.current,
    failed:text=>{networkError='PAIR_FAILED';if(ui)ui.failed?.(text);else console.error(text)},
    waiting:temporary?(time,version)=>{
      if(version!==2){ui.failed?.('临时协助需要新版服务器，请先升级。');throw Error()}
      if(waiting)throw Error()
      expireAt(time,180000);waiting=true;ui.waiting(pin,expiresAt);pin=undefined
    }:undefined
  })
  return socket
}

if(import.meta.main){
  const password=process.env.CW_ENROLLMENT_PASSWORD
  delete process.env.CW_ENROLLMENT_PASSWORD
  await startDevice({password,manual:process.argv.slice(2).find(s=>!s.startsWith('--')),
    cua:process.argv.includes('--cua'),foreground:process.argv.includes('--foreground'),
    usbEnabled:process.argv.includes('--usb'),usbReceiveEnabled:process.argv.includes('--usb-receive')
  })
}
