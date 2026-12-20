import {sshCall} from './ssh.mjs'
import {sshTool} from '../packages/protocol/ssh.mjs'
import metadata from '../package.json' with {type:'json'}
import {isIPv4} from 'node:net'
import http from 'node:http'
import https from 'node:https'
import {readFileSync, mkdirSync, writeFileSync, renameSync, existsSync} from 'node:fs'
import {randomBytes, createHash, createPublicKey, verify} from 'node:crypto'
import {join} from 'node:path'
import {WebSocketServer} from 'ws'
import {Server} from '@modelcontextprotocol/sdk/server/index.js'
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {ListToolsRequestSchema, CallToolRequestSchema} from '@modelcontextprotocol/sdk/types.js'
import {decodeStep, allowed, channel, validate, heartbeat, maxFrameBytes, legacyLimit} from '../packages/protocol/policy.mjs'
import {sessionRouter} from './sessions.mjs'
import {autoNamed,hostLabel,tailDirectory} from './names.mjs'
import {displayName} from '../packages/protocol/discovery.mjs'
import {adminSettings,adminAuth,page} from './admin.mjs'
import {advertise} from './advertise.mjs'
import {usbManager} from '../packages/protocol/usb-endpoint.mjs'
import {createUsbRouter} from './usb.mjs'

// Unknown descriptor fields are dropped. The Windows variant and component flags pass only with exact types.
const usbDescriptor=value=>value?.protocol==='usbip-1.1.1'&&typeof value.enabled==='boolean'&&typeof value.canImport==='boolean'&&typeof value.canExport==='boolean'?{platform:value.platform==='win32'?'win32':'linux',protocol:value.protocol,enabled:value.enabled,canImport:value.canImport,canExport:value.canExport,lifecycle:value.lifecycle===1?1:0,
  ...(value.variant==='modern'||value.variant==='legacy'?{variant:value.variant}:{}),
  ...(value.platform==='linux'&&typeof value.builtin==='boolean'?{builtin:value.builtin}:{}),
  ...(typeof value.components?.client==='boolean'&&typeof value.components?.server==='boolean'?{components:{client:value.components.client,server:value.components.server}}:{})}:null
function usbRpc(send,onClosed){
  const pending=new Map()
  function finish(key,error,value){
    const p=pending.get(key);if(!p)return
    pending.delete(key);clearTimeout(p.timer);error?p.reject(error):p.resolve(value)
  }
  return {usbCall(message,expect){
    const key=secret()
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>finish(key,Error('USB/IP 端点响应超时')),35000);timer.unref()
      pending.set(key,{message,expect,timer,resolve,reject})
      try{Promise.resolve(send({...message,key})).catch(e=>finish(key,e))}catch(e){finish(key,e)}
    })
  },usbReply(m){
    if(m.op==='closed'){onClosed(m.leaseId);return}
    const p=pending.get(m.key)
    if(p&&m.leaseId===p.message.leaseId&&(m.op===p.expect||m.op==='error')){
      finish(m.key,m.op==='error'?Error(typeof m.error==='string'?m.error.slice(0,512):'USB/IP 端点错误'):null,m);return
    }
  },cancelUsb(leaseId){for(const [key,p] of pending)if(leaseId===undefined||p.message.leaseId===leaseId)finish(key,Error('USB/IP 请求已取消'))}}
}

const secret = () => randomBytes(24).toString('base64url')
const hash = s => createHash('sha256').update(s).digest('hex')
const json = (res,data,status=200) => {
  res.writeHead(status, {'Content-Type':'application/json','Cache-Control':'no-store'})
  res.end(JSON.stringify(data))
}

export function hub(dir, tls, now=Date.now, management=null) {
  mkdirSync(dir,{recursive:true,mode:0o700})
  const nameFile=join(dir,'server-name.json')
  let label=existsSync(nameFile)?displayName(JSON.parse(readFileSync(nameFile,'utf8'))):''
  const file = join(dir,'devices.json')
  let devices = existsSync(file) ? JSON.parse(readFileSync(file,'utf8')) : []
  const usbSettingsFile=join(dir,'usb-settings.json')
  const storedUsb=existsSync(usbSettingsFile)?JSON.parse(readFileSync(usbSettingsFile,'utf8')):{}
  const usbSettings={enabled:storedUsb.enabled===true||(!Object.hasOwn(storedUsb,'enabled')&&process.env.CW_USB==='1'),receive:(Object.hasOwn(storedUsb,'receive')?storedUsb.receive:storedUsb.receiveEnabled)===true}
  function saveUsbSettings(){
    writeFileSync(usbSettingsFile+'.new',JSON.stringify(usbSettings),{mode:0o600})
    renameSync(usbSettingsFile+'.new',usbSettingsFile)
  }
  function save(next) {
    writeFileSync(file+'.new',JSON.stringify(next),{mode:0o600})
    renameSync(file+'.new',file)
    devices = next
  }
  const lookup=tailDirectory()
  let defaultName=hostLabel
  const admin=secret()
  const live = new Map(), grants = new Map()
  let usb
  let localUsb
  const usbHelper=process.env.CW_USB_HELPER||''
  const local={usb:null,usbEnabled:false,...usbRpc(m=>localUsb.receive(m),id=>usb.closed(local,id)),receiveBinary:data=>localUsb.receiveBinary(data)}
  localUsb=usbManager({enabled:usbSettings.enabled&&!!usbHelper,receiveEnabled:usbSettings.receive,helper:usbHelper,send:m=>m.binary?usb?.relay(local,m.binary):local.usbReply(m.usb)})
  const localUsbAvailable=!!usbHelper&&(localUsb.descriptor.components.client||localUsb.descriptor.components.server)
  function refreshLocalUsb(){
    const descriptor=localUsb.descriptor,active=localUsbAvailable&&descriptor.enabled
    local.usbEnabled=active
    local.usb={...descriptor,enabled:active,canImport:active&&descriptor.canImport,canExport:active&&descriptor.canExport}
  }
  refreshLocalUsb()
  const clientFile=join(dir,'client.sha256')
  let clientKey=existsSync(clientFile)?readFileSync(clientFile,'utf8'):null
  // Keep the advertised tools intact. Both MCP paths consume the filtered view.
  const defaults={master:true,cua:true,usb:false}
  function applyAccess(peer,access=defaults){
    const wasUsbEnabled=peer.usbEnabled
    peer.enabled=access.master===true
    peer.usbEnabled=peer.enabled && access.usb===true && peer.usb?.enabled===true && !!(peer.usb?.canImport||peer.usb?.canExport)
    if(wasUsbEnabled&&!peer.usbEnabled)usb.disconnected(peer)
    if(!peer.enabled)peer.ssh?.stop('SSH 权限已撤销，执行可能已部分完成')
    // Legacy configured commands follow the master switch. Retain explicit old denials.
    peer.tools=peer.enabled?peer.offered.filter(t=>{
      if(t.name==='project_task')return access.tasks!==false
      if(t.name==='ssh_exec')return true // Only offered on a signed WSS connection.
      return access.cua===true
    }):[]
    // Re-enabling the tool must not revive a response from before revocation.
    // Keep its lane occupied until the original reply or disconnect.
    for(const op of peer.pending.values())if(!peer.tools.some(t=>t.name===op.name))op.revoked=true
  }
  const list=(adminView=false)=>devices.filter(d=>adminView||(d.access??defaults).master===true).map(({id,name,note,access=defaults})=>{
    const peer=live.get(id)
    const capabilities=[...new Set([...(peer?.tools.map(t=>channel(t.name))||[]),...(peer?.usbEnabled&&!peer.usbPaused?['usb']:[])])]
    const summary={id,name,note,online:!!peer,capabilities}
    const {master,cua,usb}=access
    return adminView?{...summary,access:{master,cua,usb},health:peer?{version:peer.version,
      connectedSeconds:Math.floor((now()-peer.since)/1000),heartbeatSeconds:Math.floor((now()-peer.last)/1000)}:null}:summary
  })
  usb=createUsbRouter({live,list,local})
  const sessions=sessionRouter({live,list,authorized:key=>key===clientKey,usb,now,clientKey,
    checkpoint:join(dir,'mcp-restart.json')})
  const edge = tls ? https.createServer(tls) : http.createServer()
  function refreshNames(local,remote,peer,id,host){
    lookup(local,remote).then(({server,device})=>{
      if(server)defaultName=server
      if(!peer||live.get(id)!==peer)return
      peer.defaultName=server||hostLabel
      if(!label && peer.names && peer.defaultName!==peer.sent && peer.socket.readyState===1)
        peer.socket.send(JSON.stringify({serverName:peer.defaultName}))
      const original=devices.find(d=>d.id===id)
      if(!original)return
      const next=autoNamed(original,host,device)
      if(next!==original)save(devices.map(d=>d===original?next:d))
    }).catch(()=>console.warn('更新设备显示名称失败'))
  }
  edge.once('listening',()=>refreshNames(management?.bind||edge.address().address))
  edge.on('request',(_,res)=>json(res,{},404))
  function deviceTools(tools,allowTasks){
    const offered=tools.filter(t=>allowed.has(t.name)||(allowTasks&&t.name==='project_task'))
      .map(({name,description,inputSchema})=>({name,description,inputSchema}))
    if(offered.some(t=>allowed.has(t.name))&&!offered.some(t=>t.name==='run_steps'))throw Error()
    return offered
  }
  const ws = new WebSocketServer({server:edge,path:'/device',maxPayload:maxFrameBytes,perMessageDeflate:false})
  ws.on('connection',(socket,req)=>{
    if(req.headers.origin) return socket.terminate()
    heartbeat(socket)
    const deadline = setTimeout(()=>socket.terminate(),10000)
    let id,hello,challenge
    const pending=new Map()
    const peer = {socket,pending,usbEnabled:false,...usbRpc(m=>{
      if(live.get(id)!==peer||socket.readyState!==1||((!peer.usbEnabled||peer.usbPaused)&&m.op!=='release'))throw Error('USB/IP 端点不可用')
      socket.send(JSON.stringify({usb:m}))
    },leaseId=>usb.closed(peer,leaseId)),call(params) {
      if(!peer.tools.some(t=>t.name===params.name))throw Error('此通道未开放')
      // Older clients disconnect on standalone checks and silently drop flat fields.
      if(params.name==='run_steps' && !peer.batchChecks){
        const steps=params.arguments.steps.map(decodeStep)
        if(steps.some(step=>!step.tool || step.timeout_ms!==undefined))throw Error('目标客户端需升级才能使用独立检查或步骤超时，整批未执行')
        params={...params,arguments:{...params.arguments,steps}}
      }
      if(!peer.longInput && JSON.stringify(params.arguments).length>legacyLimit)
        throw Error('目标客户端仅支持 8192 个 UTF-16 码元，请升级或缩短参数，整批未执行')
      const lane=channel(params.name)
      if(pending.has(lane) || live.get(id)!==peer || socket.readyState!==1) throw Error('设备忙或离线')
      if(lane==='ssh'){
        if(peer.ssh)throw Error('SSH 正忙')
        const op=peer.ssh=sshCall(socket,params.arguments)
        return op.promise.finally(()=>{if(peer.ssh===op)peer.ssh=null})
      }
      return new Promise(resolve=>{
        const key = secret()
        const timer=setTimeout(()=>socket.terminate(),90000)
        pending.set(lane,{key,name:params.name,finish(result){
          clearTimeout(timer);pending.delete(lane)
          resolve(this.revoked?{isError:true,content:[{type:'text',text:'权限已撤销，操作可能已执行，结果已丢弃，勿重放。'}]}:result)
        }})
        socket.send(JSON.stringify({key,params}))
      })
    }}
    socket.on('error',()=>socket.terminate())
    socket.on('close',()=>{
      clearTimeout(deadline)
      peer.ssh?.stop()
      peer.cancelUsb();usb.disconnected(peer)
      if(live.get(id)===peer) live.delete(id)
      for(const op of pending.values()) op.finish({isError:true,content:[{type:'text',text:'连接中断，执行结果未知。重新观察，勿重放。'}]})
    })
    socket.on('message',(raw,isBinary)=>{
      try {
        if(isBinary){if(!id||live.get(id)!==peer||!usb.relay(peer,raw))socket.terminate();return}
        let msg=JSON.parse(raw.toString())
        if(id) {
          if(live.get(id)!==peer || socket.readyState!==1)return
          if(msg.ssh){peer.ssh?.receive(msg);return}
          if(msg.usb!==undefined){
            if(raw.length>512000)throw Error()
            const m=msg.usb,descriptor=usbDescriptor(m)
            if(descriptor&&m.op===undefined){
              const previous=peer.usb
              peer.usb=descriptor;peer.usbPaused=m.paused===true
              applyAccess(peer,devices.find(d=>d.id===id).access)
              if(peer.usbPaused)usb.disconnected(peer)
              else if(peer.usbEnabled){
                if(previous?.canImport && !descriptor.canImport)usb.disconnected(peer,'receive')
                if(previous?.canExport && !descriptor.canExport)usb.disconnected(peer,'send')
              }
            }else if(m&&typeof m.op==='string')peer.usbReply(m)
            return
          }
          if(msg.desktopTools!==undefined){
            if(raw.length>512000)throw Error()
            const desktop=deviceTools(msg.desktopTools,false)
            peer.offered=[...peer.offered.filter(t=>!allowed.has(t.name)),...desktop]
            applyAccess(peer,devices.find(d=>d.id===id).access)
            return
          }
          for(const op of pending.values()) if(msg.key===op.key && Array.isArray(msg.result?.content)) op.finish(msg.result)
          return
        }
        if(raw.length>512000) throw Error()
        // Prove possession before looking up or changing a persistent record.
        if(hello){
          if(typeof msg.proof!=='string'||!/^[\w-]{86}$/.test(msg.proof))throw Error()
          const key=createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',x:hello.publicKey}})
          const binding=req.socket.encrypted?req.socket.exportKeyingMaterial(32,'EXPORTER-CloudWork-device').toString('hex'):''
          const data=Buffer.from('CloudWork/device/v1:'+challenge+':'+binding)
          if(!verify(null,data,key,Buffer.from(msg.proof,'base64url')))throw Error()
          msg=hello;hello=undefined
        }else if(msg.publicKey!==undefined){
          if(typeof msg.publicKey!=='string'||!/^[\w-]{43}$/.test(msg.publicKey)||
            Buffer.from(msg.publicKey,'base64url').toString('base64url')!==msg.publicKey)throw Error()
          hello=msg;challenge=secret()
          socket.send(JSON.stringify({challenge}));return
        }
        const direct=msg.enroll===true
        if(direct && msg.token!==undefined)throw Error()
        const token=direct?secret():msg.token
        if(typeof token!=='string' || !/^[A-Za-z0-9_-]{32}$/.test(token)) throw Error()
        const tools=deviceTools(msg.tools,true)
        const host=String(msg.name||'Windows').slice(0,60)
        const digest=hash(token)
        const publicKey=msg.publicKey
        const known=publicKey && devices.find(d=>d.publicKey===publicKey)
        let device=devices.find(d=>d.digest===digest)
        if(device){
          // Existing credentials may bind a legacy record exactly once.
          if((device.publicKey && device.publicKey!==publicKey)||(known && known!==device)) throw Error()
          if(live.has(device.id))throw Error()
          if(publicKey && !device.publicKey)save(devices.map(d=>d===device?{...d,publicKey}:d))
        }else{
          // A stale token alone must never trigger re-enrollment after deletion.
          if(!direct)throw Error()
          if(known && live.has(known.id))throw Error()
          device=known?{...known,digest}:{id:secret(),name:host,manualName:false,note:'',digest,publicKey}
          save(known?devices.map(d=>d===known?device:d):[...devices,device])
        }
        clearTimeout(deadline)
        if(msg.sshExec===true && publicKey && req.socket.encrypted)tools.push(sshTool)
        peer.batchChecks=msg.batchChecks===true
        peer.longInput=msg.longInput===true
        id=device.id; peer.offered=tools; peer.names=msg.serverNames===true
        peer.usb=usbDescriptor(msg.usb);peer.usbPaused=msg.usb?.paused===true
        peer.since=peer.last=now()
        peer.version=typeof msg.version==='string'&&/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(msg.version)?msg.version:null
        socket.on('pong',()=>{peer.last=now()})
        applyAccess(peer,device.access);live.set(id,peer)
        peer.defaultName=hostLabel
        peer.sent=label||peer.defaultName
        socket.send(JSON.stringify({paired:id,refreshDesktop:true,issued:direct?token:undefined,serverName:peer.names?peer.sent:undefined}))
        refreshNames(req.socket.localAddress,req.socket.remoteAddress,peer,id,host)
      } catch {socket.terminate()}
    })
  })
  const web=http.createServer(async(req,res)=>{
    try {
      const host='127.0.0.1:'+web.address().port
      if(req.headers.host!==host || (req.headers.origin && req.headers.origin!=='http://'+host)) return json(res,{},403)
      if(req.url==='/mcp'){
        const auth=req.headers.authorization||''
        if(auth.startsWith('Bearer ') && hash(auth.slice(7))===clientKey) return await sessions.route(req,res,clientKey)
        const grant=auth.startsWith('Bearer ') && hash(auth.slice(7))
        const id=grants.get(grant)
        if(!id) return json(res,{},401)
        const peer=live.get(id)
        if(!peer) return json(res,{error:'设备离线'},503)
        if(req.method!=='POST') return json(res,{},405)
        const server=new Server({name:'cloudwork',version:metadata.version},{capabilities:{tools:{}}})
        const current=()=>grants.get(grant)===id && live.get(id)===peer
        server.setRequestHandler(ListToolsRequestSchema,()=>{
          if(!current())throw Error('未授权')
          return {tools:peer.tools}
        })
        server.setRequestHandler(CallToolRequestSchema,async({params})=>{
          if(!current() || !peer.tools.some(t=>t.name===params.name)) throw Error('未授权')
          const call={name:params.name,arguments:params.arguments||{}}
          if(!validate(call)) throw Error('批次或请求大小不符合要求')
          const result=await peer.call(call)
          if(grants.get(grant)!==id)throw Error('授权已失效，操作可能已执行，结果已丢弃，勿重放。')
          return result
        })
        const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true})
        res.once('close',()=>void server.close())
        await server.connect(transport)
        return await transport.handleRequest(req,res)
      }
      if(req.url==='/' && req.method==='GET')return page(res,'./index.html')
      if(req.method!=='POST' || req.headers['x-cloudwork']!==admin) return json(res,{},403)
      let body=''; req.setEncoding('utf8')
      for await(const part of req){body+=part;if(body.length>4096) return json(res,{},413)}
      return await manage(req,res,JSON.parse(body))
    } catch {if(!res.headersSent) json(res,{error:'请求失败'},400);else res.end()}
  })
  let remote
  if(management){
    const authorize=adminAuth(dir,management,now,json)
    remote=https.createServer(management.tls??tls,async(req,res)=>{
      try{await authorize(req,res,data=>manage(req,res,data))}
      catch{if(!res.headersSent)json(res,{error:'请求失败'},400);else res.end()}
    })
  }
  const localUsbView=()=>({enabled:usbSettings.enabled,receive:usbSettings.receive,available:localUsbAvailable,descriptor:local.usb})
  async function setLocalUsb(key,value){
    usbSettings[key]=value
    saveUsbSettings()
    const cleanup=key==='enabled'?localUsb.setEnabled(value&&localUsbAvailable):localUsb.setReceive(value)
    refreshLocalUsb()
    if(!value)usb.disconnected(local,key==='receive'?'receive':undefined)
    await cleanup
    return localUsbView()
  }
  function manage(req,res,{id,name,note,key,value}){
      if(req.url==='/usb'){
        if(key===undefined)return json(res,localUsbView())
        if((key!=='enabled'&&key!=='receive')||typeof value!=='boolean')return json(res,{},400)
        return setLocalUsb(key,value).then(data=>json(res,data)).catch(e=>json(res,{error:e.message},503))
      }
      if(req.url==='/server-name'){
        if(name===undefined)return json(res,{name:label,display:label||defaultName})
        const next=displayName(name)
        if(next===undefined || (name!==''&&!next))return json(res,{error:'名称请使用 1–40 个字符，不含换行或控制符'},400)
        if(label!==next){
          writeFileSync(nameFile+'.new',JSON.stringify(next),{mode:0o600})
          renameSync(nameFile+'.new',nameFile)
          label=next
          for(const peer of live.values())if(peer.names && peer.socket.readyState===1)
            peer.socket.send(JSON.stringify({serverName:label||peer.defaultName}))
          edge.emit('nameChanged',label)
        }
        return json(res,{name:label,display:label||defaultName})
      }
      if(req.url==='/list') return json(res,list(true))
      if(req.url==='/client'){
        const token=secret()
        writeFileSync(clientFile+'.new',hash(token),{mode:0o600})
        renameSync(clientFile+'.new',clientFile)
        clientKey=hash(token);sessions.clear()
        return json(res,{token})
      }
      const record=devices.find(d=>d.id===id)
      if(!record)return json(res,{},404)
      if(req.url==='/access'){
        if(typeof key!=='string'||!Object.hasOwn(defaults,key)||typeof value!=='boolean')return json(res,{},400)
        const access={...defaults,...record.access,[key]:value}
        delete access.ssh // Retire the old per-device terminal toggle on the next edit.
        save(devices.map(d=>d===record?{...d,access}:d))
        const peer=live.get(id)
        if(peer)applyAccess(peer,access)
        return json(res,list(true).find(d=>d.id===id))
      }
      if(req.url==='/edit' && typeof name==='string' && name.trim() && typeof note==='string') {
        save(devices.map(d=>d.id===id?{...d,manualName:name.trim()!==d.name?true:d.manualName,name:name.trim().slice(0,60),note:note.slice(0,500)}:d))
      } else if(req.url==='/grant' || req.url==='/revoke'){
        if(req.url==='/revoke') save(devices.filter(d=>d.id!==id))
        for(const [key,target] of grants) if(target===id) grants.delete(key)
        if(req.url==='/grant'){
          const token=secret(); grants.set(hash(token),id); return json(res,{token})
        }
        live.get(id)?.socket.terminate()
        live.delete(id)
      } else return json(res,{},400)
      json(res,{ok:true})
  }
  web.on('close',()=>{sessions.shutdown();usb.disconnected(local);void localUsb.releaseAll().catch(e=>console.error('USB/IP 本机清理失败：'+e.message))})
  return {web,edge,ws,admin,remote,getName:()=>label}
}

export function settings(env){
  const {CW_HOME,CW_CERT,CW_KEY,CW_PUBLIC_URL}=env
  if(Boolean(CW_CERT)!==Boolean(CW_KEY)) throw Error('CW_CERT 和 CW_KEY 必须同时设置')
  const edgeHost=env.CW_DEVICE_BIND??(CW_CERT?'0.0.0.0':'127.0.0.1')
  if(!isIPv4(edgeHost)) throw Error('CW_DEVICE_BIND 必须是本机 IPv4 地址')
  if(!CW_CERT && (CW_PUBLIC_URL || edgeHost!=='127.0.0.1'))
    throw Error('对外发布设备服务需要 CW_CERT 和 CW_KEY')
  const webPort=Number(env.CW_WEB_PORT??7575),edgePort=Number(env.CW_DEVICE_PORT??7576)
  if(![webPort,edgePort].every(n=>Number.isInteger(n)&&n>0&&n<65536)||webPort===edgePort)
    throw Error('管理端口和设备端口必须为不同的有效端口')
  if(CW_PUBLIC_URL&&edgePort!==7576) throw Error('自动发现使用标准设备端口 7576')
  const tls=CW_CERT?{cert:readFileSync(CW_CERT),key:readFileSync(CW_KEY)}:null
  return {webPort,edgePort,dir:CW_HOME||'.cloudwork',tls,url:CW_PUBLIC_URL,
    management:adminSettings(env,tls,[webPort,edgePort]),webHost:'127.0.0.1',edgeHost}
}

if(import.meta.main){
  const config=settings(process.env)
  const {web,edge,admin,ws,getName,remote}=hub(config.dir,config.tls,Date.now,config.management)
  if(remote)remote.listen(config.management.port,config.management.bind)
  edge.listen(config.edgePort,config.edgeHost,()=>{
    if(config.url){
      let stop=advertise(config.url,{label:getName()})
      edge.on('nameChanged',label=>{
        stop()
        try{stop=advertise(config.url,{label})}catch{console.warn('无法更新局域网广播')}
      })
      edge.once('close',()=>stop())
    }
    console.log('CloudWork Server · 设备通道 '+(config.tls?'WSS':'WS（本机）')+' :'+config.edgePort)
  })
  web.listen(config.webPort,config.webHost,()=>{
    const link='http://127.0.0.1:'+config.webPort+'/#'+admin
    const file=process.env.CW_ADMIN_FILE
    if(file){
      const tmp=file+'.'+secret()
      writeFileSync(tmp,link+'\n',{mode:0o600,flag:'wx'})
      renameSync(tmp,file)
      console.log('管理地址已保存至 '+file)
    }else console.log('管理地址（请保密）：'+link)
  })
  function stop(){
    for(const s of ws.clients)s.terminate()
    ws.close();edge.close();web.close();web.closeAllConnections();remote?.close();remote?.closeAllConnections()
  }
  process.once('SIGINT',stop);process.once('SIGTERM',stop)
}
