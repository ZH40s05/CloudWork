import {sshEndpoint} from './ssh.mjs'
import metadata from '../../package.json' with {type:'json'}
import {generateKeyPairSync,createPrivateKey,createPublicKey,sign} from 'node:crypto'
import {hostname} from 'node:os'
import {isIP} from 'node:net'
import {X509Certificate} from 'node:crypto'
import {join} from 'node:path'
import {mkdirSync, readFileSync, writeFileSync, existsSync} from 'node:fs'
import {createInterface} from 'node:readline/promises'
import WebSocket from 'ws'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {decodeStep, allowed, validate, channel, heartbeat, maxFrameBytes} from '../protocol/policy.mjs'
import {displayName} from '../protocol/discovery.mjs'
import {discover} from './discovery.mjs'
import {projectTasks} from './tasks.mjs'
import {usbManager} from '../protocol/usb-endpoint.mjs'
import {unframe} from '../protocol/usb.mjs'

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

 export function attach(socket,driver,credentials,isActive,onPaired,begin,identity,onName,usb=null,revision=()=>0) {
  let challenged=false,binding=''
  socket.once('upgrade',res=>{
    if(res.socket.encrypted)binding=res.socket.exportKeyingMaterial(32,'EXPORTER-CloudWork-device').toString('hex')
  })
  let paired=false
  const busy=new Set()
  const ssh=credentials.sshExec?sshEndpoint(socket,isActive,begin):null
  socket.cancelSSH=()=>ssh?.close(true)
  socket.on('open',()=>socket.send(JSON.stringify({...credentials,batchChecks:true,longInput:true,version:metadata.version,tools:driver.tools})))
   socket.on('message',async (raw,isBinary)=>{
     try {
       if(isBinary){const packet=paired&&unframe(raw);if(packet)usb?.receiveBinary(packet);else socket.terminate();return}
      const msg=JSON.parse(raw.toString())
       if(paired&&msg.ssh&&ssh)return ssh.receive(msg)
       if(paired&&msg.usb){await usb?.receive(msg);return}
      const {paired:id,key,params,issued,challenge,serverName}=msg
      if(!paired && challenge!==undefined){
        if(!identity||challenged||typeof challenge!=='string'||!/^[\w-]{32}$/.test(challenge))throw Error()
        challenged=true
        const data=Buffer.from('CloudWork/device/v1:'+challenge+':'+binding)
        socket.send(JSON.stringify({proof:sign(null,data,identity).toString('base64url')}))
        return
      }
      if(!paired && id){onPaired(id,issued,displayName(serverName)??'',msg.refreshDesktop===true);paired=true;return}
      if(paired && !key && serverName!==undefined){onName?.(displayName(serverName)??'');return}
      if(!paired || !key || !validate(params)) return socket.terminate()
      const lane=channel(params.name)
      if(busy.has(lane)) return socket.terminate()
      busy.add(lane)
      if(socket.readyState!==WebSocket.OPEN) return
      // Decide before painting a foreground warning; check again at dispatch in case
      // the local user tightened permissions while the tray was painting.
      const preview=begin && driver.preview?driver.preview(params):params
      const started=revision(lane)
      const unchanged=()=>isActive() && revision(lane)===started
      const allowedNow=()=>socket.readyState===WebSocket.OPEN && unchanged() &&
        driver.tools.some(t=>t.name===params.name) && (!driver.preview||!!driver.preview(params))
      const end=preview && begin && isActive() ? await begin(preview,allowedNow) : undefined
      try{
        if(socket.readyState!==WebSocket.OPEN)return
        let result
        const error=text=>({isError:true,content:[{type:'text',text}]})
        if(!unchanged())result=error('设备已暂停或断开')
        else if(!preview)result=backgroundDenied()
        else if(!driver.tools.some(t=>t.name===params.name))result=error('本机未开启此能力')
        else try{
          result=await driver.client.callTool(params)
          if(!allowedNow())result=error('权限已改变，操作可能已执行，结果已丢弃，请勿重放。')
          else if(params.name==='get_desktop_state' && end?.mapDesktop)result=end.mapDesktop(result)
        }
        catch{result=error('设备操作中断，执行结果未知，请勿直接重放。')}
        if(socket.readyState===WebSocket.OPEN){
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
  return {tools,preview,client:{callTool(params){
    if(!tools.some(t=>t.name===params.name) || !validate(params)) throw Error('未启用或参数错误')
    if(params.name==='project_task')return tasks.callTool(params)
    const call=prepare(params)
    return call?driver.client.callTool(call):backgroundDenied()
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
  const address=new URL(url)
  const local=address.protocol==='ws:' && address.hostname==='127.0.0.1'
  if((!local && address.protocol!=='wss:') || address.username || address.password || address.search || address.hash || address.pathname!=='/device') throw Error('请使用 wss://服务器:7576/device')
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

export async function startDevice({dir=process.env.CW_HOME||'.cloudwork',manual,cua=false,foreground=false,usbEnabled=false,usbReceiveEnabled=false,restore=false,ui}={}){
  if(!ui && !process.stdin.isTTY) throw Error('请从本机交互终端连接')
  mkdirSync(dir,{recursive:true,mode:0o700})
  const file=join(dir,'device.json')
  const saved=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):null
  const tasks=projectTasks(dir)
  if(restore&&!saved)throw Error('自动重连缺少设备身份')
  const rl=ui?null:createInterface({input:process.stdin,output:process.stdout})
  const address=await chooseAddress(saved,manual,q=>rl.question(q))
  if(!ui) console.log('服务器：',address.href)
  const credentials=saved?{token:saved.token}:{enroll:true}
  const identity=deviceKey(dir)
  const publicKey=createPublicKey(identity).export({format:'jwk'}).x
  const cert=join(dir,'server.pem')
  const {endpoint,ca}=deviceEndpoint(address,cert)
  const sshExec=endpoint.protocol==='wss:'
  const openDriver=()=>connectDriver(new StdioClientTransport({command:process.env.CW_DRIVER||'cua-driver',args:['mcp']}))
  let driver=cua?await openDriver():null
  const allowForeground=()=>ui?ui.foregroundAllowed?.()===true:foreground===true
   const device=combine(tasks,driver,allowForeground)
  if(!ui)console.log('本次提供：',[...(sshExec?['SSH 终端']:[]),...device.tools.map(t=>t.name)].join(', ')||'仅配对')
   const socket=new WebSocket(endpoint,{ca,maxPayload:maxFrameBytes,handshakeTimeout:10000})
  socket.once('open',()=>heartbeat(socket))
  let paired=false
  let networkError
  socket.on('error',e=>{networkError=e.code;if(!ui)console.error(e.message)})
  const stop=()=>socket.terminate()
  socket.on('close',()=>{
    process.off('SIGINT',stop);rl?.close()
    if(driver){driver.client.onclose=undefined;void driver.client.close().catch(()=>{})}
    if(ui) ui.closed(paired,networkError)
    else console.log(paired?'连接已关闭，未确认结果的批次请人工核查。':'连接失败，请检查地址、设备身份或服务器是否支持直连。')
  })
  if(rl){process.once('SIGINT',stop);rl.on('SIGINT',stop)}
  if(driver) driver.client.onclose=stop
  const isActive=()=>socket.readyState===WebSocket.OPEN&&(!ui||ui.isActive())
  const usb=usbManager({enabled:usbEnabled,receiveEnabled:usbReceiveEnabled,isActive,send:message=>{if(socket.readyState!==WebSocket.OPEN)return;if(message.binary)socket.send(message.binary);else socket.send(JSON.stringify(message))}})
  const cleanupUsb=()=>{void usb.releaseAll().catch(e=>console.error('USB/IP 清理失败：'+e.message))}
  socket.on('close',cleanupUsb)
  const advertiseUsb=()=>{if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify({usb:{...usb.descriptor,receive:usb.descriptor.canImport,paused:!isActive()}}))}
  socket.refreshUsb=()=>{
    if(!isActive())cleanupUsb()
    else if(paired)usb.onReadinessChange(advertiseUsb)
    advertiseUsb()
  }
   attach(socket,device,{sshExec,serverNames:true,publicKey,usb:usb.descriptor,...credentials,name:hostname()},()=>!ui || ui.isActive(),(id,issued,label,canRefresh)=>{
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
    socket.setUsb=async enabled=>{const cleanup=usb.setEnabled(enabled);advertiseUsb();await cleanup}
    socket.setUsbReceive=async enabled=>{const cleanup=usb.setReceive(enabled);advertiseUsb();await cleanup}
    // Only a paired socket may advertise: the server drops an unpaired device that sends a USB descriptor.
    socket.rescanUsb=async()=>{usb.rescan?.();advertiseUsb()}
     if(!saved && (typeof issued!=='string'||!/^[A-Za-z0-9_-]{32}$/.test(issued)))throw Error('服务器未签发有效身份')
    if(!saved) writeFileSync(file,JSON.stringify({token:issued,url:address.href}),{flag:'wx',mode:0o600})
    paired=true
    if(ui) ui.paired(address.href,label)
    else console.log('设备已连接，已启用的操作直接执行，Ctrl+C 断开。')
    advertiseUsb()
    usb.onReadinessChange(advertiseUsb)
   },ui?.begin,identity,ui?.renamed,usb,ui?.revision)
  return socket
}

if(import.meta.main) await startDevice({
  manual:process.argv.slice(2).find(s=>!s.startsWith('--')),cua:process.argv.includes('--cua'),foreground:process.argv.includes('--foreground'),usbEnabled:process.argv.includes('--usb'),usbReceiveEnabled:process.argv.includes('--usb-receive')
})
