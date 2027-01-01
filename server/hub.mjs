import {enrollment} from './enrollment.mjs'
import {clientUpdates} from './client-update.mjs'
import {validChange,policyOf,requestPermission,confirmPermission,supportedChange} from './permissions.mjs'
import {needsBrowserFlow,needsBrowserV2} from '../packages/protocol/browser.mjs'
import {fileLane,operation} from '../packages/protocol/file-transfer.mjs'
import {routeBinary} from '../packages/protocol/device-channel.mjs'
import {deviceCalls} from './transport/device-calls.mjs'
import metadata from '../package.json' with {type:'json'}
import {isIPv4} from 'node:net'
import http from 'node:http'
import https from 'node:https'
import {readFileSync, writeFileSync, renameSync, existsSync} from 'node:fs'
import {randomBytes, createHash, createPublicKey, verify} from 'node:crypto'
import {join} from 'node:path'
import {WebSocketServer} from 'ws'
import {Server} from '@modelcontextprotocol/sdk/server/index.js'
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {ListToolsRequestSchema, CallToolRequestSchema} from '@modelcontextprotocol/sdk/types.js'
import {allowed,validate,heartbeat,maxFrameBytes} from '../packages/protocol/policy.mjs'
import {sessionRouter} from './sessions.mjs'
import {accessRequests,accessTool,requestPlugins} from './access-requests.mjs'
import {autoNamed,hostLabel,tailDirectory} from './names.mjs'
import {displayName} from '../packages/protocol/discovery.mjs'
import {adminSettings,adminAuth,page} from './admin.mjs'
import {advertise,advertisedHost} from './advertise.mjs'
import {automaticTLS,identityCode,prepareHome} from './identity.mjs'
import {localUsbEndpoint} from './local-usb.mjs'
import {createUsbRouter} from './usb.mjs'
import {validateUsb} from '../packages/protocol/usb.mjs'
import {emptyDetail,monitorSession,serverMonitor,readPower} from './monitor.mjs'
import {previewRouter,ticketPath} from './preview.mjs'

import {legacyAccess as defaults,deviceTools,capabilityNames,usbDescriptor} from './core/capabilities.mjs'
import {reconcileAccess,retireSession} from './core/lifecycle.mjs'
import {negotiateServices} from './core/negotiate.mjs'
import {usbRpc} from './transport/usb-rpc.mjs'

const secret = () => randomBytes(24).toString('base64url')
const hash = s => createHash('sha256').update(s).digest('hex')
const json = (res,data,status=200) => {
  res.writeHead(status, {'Content-Type':'application/json','Cache-Control':'no-store'})
  res.end(JSON.stringify(data))
}

export function hub(dir, tls, now=Date.now, management=null) {
  prepareHome(dir)
  const nameFile=join(dir,'server-name.json')
  let label=existsSync(nameFile)?displayName(JSON.parse(readFileSync(nameFile,'utf8'))):''
  const file = join(dir,'devices.json')
  let devices = existsSync(file) ? JSON.parse(readFileSync(file,'utf8')) : []
  const usbSettingsFile=join(dir,'usb-settings.json')
  const storedUsb=existsSync(usbSettingsFile)?JSON.parse(readFileSync(usbSettingsFile,'utf8')):{}
  const usbSettings={enabled:storedUsb.enabled===true||(!Object.hasOwn(storedUsb,'enabled')&&process.env.CW_USB==='1'),receive:(Object.hasOwn(storedUsb,'receive')?storedUsb.receive:storedUsb.receiveEnabled)===true}
  // A remembered receive preference was inactive behind the old master switch.
  if(storedUsb.policyV!==2&&!usbSettings.enabled)usbSettings.receive=false
  usbSettings.policyV=2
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
  const requests=accessRequests({live,now})
  const plugins=requestPlugins({live,requests,hash,secret,json})
  function revokeGrants(id){
    for(const [key,target] of grants)if(target===id){requests.forgetOwner(key);grants.delete(key)}
  }
  const preview=previewRouter({live,now,json,management})
  let usb
  const hostUsb=localUsbEndpoint({settings:usbSettings,save:saveUsbSettings,router:()=>usb,
    journal:join(dir,'usb-local-recovery.json')})
  const {local}=hostUsb
  const clientFile=join(dir,'client.sha256')
  let clientKey=existsSync(clientFile)?readFileSync(clientFile,'utf8'):null
  // Keep the advertised tools intact. Both MCP paths consume the filtered view.
  const registry=enrollment(dir,now),guests=new Map()
  function applyAccess(peer,saved){
    if(peer.retired)return
    reconcileAccess(peer,{usb,preview},saved)
    usb.resumed(peer)
  }
  // A Dev installation never shares the normal identity. Visibility is an admin
  // decision on the saved record, never a flag sent by the client.
  const published=d=>!d.dev||d.devVisible===true
  // Temporary sessions never enter devices.json, even when another device is edited.
  function list(adminView=false,includeCovers=false){
    const budget=includeCovers?{bytes:1024*1024,count:12}:null
    const inbox=adminView?new Map(requests.inbox().map(r=>[r.id,r])):null
    const labels=adminView?new Map(registry.keys({},devices).map(k=>[k.id,k.name])):null
    return [...devices,...guests.values()].flatMap(d=>{
      const {id,name,note}=d,peer=live.get(id)
      const managed=peer?.managed??d.managed===true
      const access=peer?.restrict?null:peer?.policy??(managed?null:d.access??defaults)
      if(!adminView&&(!published(d)||!access?.master))return []
      const capabilities=capabilityNames(peer)
      const summary={id,name,note,online:!!peer,capabilities,...peer?.traits,...d.dev?{dev:true}:{},...d.temporary?{temporary:true,expiresAt:d.expiresAt}:{}}
      if(!adminView)return [{...summary,...requests.describe(peer)}]
      return [{...summary,available:peer?.available,accessRequest:inbox.get(id),allowAccessRequests:peer?.clientPopup?peer.allowAccessRequests:undefined,
        access,managed,policyV:peer?.policyV??0,paused:!!peer?.paused,
        ...d.dev?{devVisible:published(d),devBuild:peer?.devBuild}:{},
        updateMode:updates.mode(peer),clientUpdate:updates.describe(id),
        monitor:peer?.monitor?.summary()??null,
        power:peer?.enabled&&peer.batteryV&&now()-peer.powerAt<90000?peer.power:undefined,
        preview:preview.describe(peer,budget),
        enrollmentName:labels.get(d.enrollmentId)??d.enrollmentName??'',
        usbReady:access?.usbReceive&&(peer?.policyV===2||access.usb)?!!(peer?.usb?.enabled&&peer.usb.canImport):null,
        usbExportReady:access?.usb?!!(peer?.usb?.enabled&&peer.usb.canExport):null,
        health:peer?{version:peer.version,connectedSeconds:Math.floor((now()-peer.since)/1000),
          heartbeatSeconds:Math.floor((now()-peer.last)/1000)}:null}]
    })
  }
  usb=createUsbRouter({live,list:()=>list().filter(d=>!d.dev),local,journal:join(dir,'usb-recovery.json')})
  hostUsb.start()
  const updates=clientUpdates({live,leases:usb.leases,record:id=>devices.find(d=>d.id===id),now})
  const sessions=sessionRouter({live,list,requests,authorized:key=>key===clientKey,usb,now,clientKey,
    checkpoint:join(dir,'mcp-restart.json')})
  const edge = tls ? https.createServer(tls) : http.createServer()
  const code=tls?identityCode(tls.cert):null
  const serverInfo=()=>({name:label,display:label||defaultName,identityCode:code})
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
  edge.on('request',(req,res)=>{
    if(req.method==='GET'&&req.url==='/.well-known/cloudwork')
      return json(res,{cloudwork:1,name:label||'CloudWork'})
    json(res,{},404)
  })
  const ws = new WebSocketServer({noServer:true,path:'/device',maxPayload:maxFrameBytes,perMessageDeflate:false})
  edge.on('upgrade',(req,socket,head)=>{
    if(req.url==='/preview-source')return preview.upgrade(req,socket,head,true)
    ws.handleUpgrade(req,socket,head,s=>ws.emit('connection',s,req))
  })
  ws.once('close',preview.close)
  ws.on('connection',(socket,req)=>{
    if(req.headers.origin) return socket.terminate()
    heartbeat(socket)
    const deadline = setTimeout(()=>socket.terminate(),10000)
    let id,hello,challenge,waiting
    const peer = {socket,usbEnabled:false,...usbRpc(m=>{
      const cleanup=peer.ending&&m.op==='release'
      if(socket.readyState!==1||(!cleanup&&live.get(id)!==peer)||((!peer.usbEnabled||peer.usbPaused)&&m.op!=='release'))throw Error('USB/IP 端点不可用')
      socket.send(JSON.stringify({usb:m}))
    },(leaseId,error)=>usb.closed(peer,leaseId,error))}
    Object.assign(peer,deviceCalls(peer,()=>live.get(id)===peer,secret))
    const lanes={
      file(data){if(!peer.fileLane)throw Error();return peer.fileLane.receive(data)},
      usb(raw){if(!usb.relay(peer,raw))socket.terminate()}
    }
    function bind(device,msg,tools,issued,restrict){
      if(socket.readyState!==1||live.has(device.id))throw Error()
      clearTimeout(deadline)
      const temporary=!!device.temporary
      const plan=negotiateServices(msg,{temporary,dev:device.dev===true,mobile:peer.mobile,tls:req.socket.encrypted,tools})
      Object.assign(peer,plan.state)
      peer.devVisible=published(device)
      if(plan.files)peer.fileLane=fileLane(socket)
      if(plan.monitor)peer.monitor=monitorSession(socket,now)
      if(plan.preview){
        const {input,touch,snapshots}=plan.preview
        preview.bind(peer,device.id,req,device.expiresAt,input,touch,snapshots)
      }
      peer.restrict=restrict
      peer.endSession=endSession
      peer.tasksBlocked=device.tasksBlocked||device.access?.tasks===false
      peer.since=peer.last=now()
      peer.version=typeof msg.version==='string'&&/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(msg.version)?msg.version:null
      socket.on('pong',()=>{peer.last=now()})
      id=device.id
      applyAccess(peer,device.access);live.set(id,peer)
      updates.connected(id,peer)
      peer.defaultName=hostLabel;peer.sent=label||peer.defaultName
      if(temporary){
        guests.set(id,device)
        peer.endAssistance=endAssistance
        peer.expiry=setTimeout(endAssistance,Math.max(1,device.expiresAt-now())).unref()
      }
      socket.send(JSON.stringify({paired:id,dev:peer.dev||undefined,refreshDesktop:true,issued,policyV:peer.policyV||1,restrict,
        assistEndV:peer.assistEndV,
        browserV:peer.browserV,
        fileV:peer.fileLane?1:undefined,
        monitorV:peer.monitor?1:undefined,
        batteryV:peer.batteryV,
        previewV:peer.preview?1:undefined,
        temporary,expiresAt:device.expiresAt,serverName:peer.names?peer.sent:undefined}))
      if(!temporary)refreshNames(req.socket.localAddress,req.socket.remoteAddress,peer,id,String(msg.name||'Windows').slice(0,60))
      return {id}
    }
    function endAssistance(){if(peer.temporary)endSession()}
    function endSession(){
      if(peer.ending||live.get(id)!==peer)return
      // Retire authorization now, not when the last native operation completes.
      // Retain the original socket solely for correlated USB cleanup receipts.
      peer.ending=true;clearTimeout(peer.expiry)
      live.delete(id);guests.delete(id)
      retireSession(peer,{requests,preview},true)
      preview.revoke(id)
      if(peer.assistEndV===1&&socket.readyState===1)socket.send(JSON.stringify({assistEnd:true}))
      const drained=usb.disconnected(peer)
      // The endpoint RPC timeout is 35 s; never keep this socket alive indefinitely.
      peer.expiry=setTimeout(()=>socket.terminate(),36000).unref()
      void drained.then(()=>socket.terminate())
    }
    function refuse(pairError){
      if(socket.readyState!==1)return
      socket.send(JSON.stringify({pairError}));socket.close(1008)
    }
    socket.on('error',()=>socket.terminate())
    socket.on('close',()=>{
      clearTimeout(deadline);clearTimeout(peer.expiry);waiting?.cancel()
      if(peer.temporary&&live.get(id)===peer)guests.delete(id)
      retireSession(peer,{requests,preview})
      peer.cancelUsb();usb.disconnected(peer)
      if(id)updates.disconnected(id,peer)
      if(live.get(id)===peer) live.delete(id)
    })
    socket.on('message',async(raw,isBinary)=>{
      try {
        if(socket.readyState!==1)return
        if(waiting)throw Error()
        if(peer.ending){
          if(isBinary||raw.length>512000)return
          const m=JSON.parse(raw.toString())?.usb
          if(m&&['released','error','closed'].includes(m.op))peer.usbReply(m)
          return
        }
        if(isBinary){
          if(!id||live.get(id)!==peer||peer.mobile)return socket.terminate()
          return routeBinary(raw,lanes)
        }
        let msg=JSON.parse(raw.toString())
        if(id) {
          if(live.get(id)!==peer || socket.readyState!==1)return
          if(peer.mobile){
            if(peer.batteryV&&msg.power!==undefined&&Object.keys(msg).length===1){
              if(peer.enabled&&raw.length<=256){
                peer.power=readPower(msg.power);peer.powerAt=now()
              }
              return
            }
            if(typeof msg.key!=='string'||!Array.isArray(msg.result?.content))throw Error()
            peer.reply(msg)
            return
          }
          if(msg.file!==undefined){
            if(!peer.fileLane||raw.length>32768||Object.keys(msg).length!==1)throw Error()
            peer.fileLane.receive(msg.file);return
          }
          if(msg.accessDecision!==undefined){
            if(raw.length<=256&&Object.keys(msg).length===1)requests.decision(peer,msg.accessDecision)
            return
          }
          if(msg.updateProgress!==undefined){
            if(raw.length<=256&&Object.keys(msg).length===1)updates.progress(id,peer,msg.updateProgress)
            return
          }
          if(peer.assistEndV===1&&msg.assistEnd===true)return endAssistance()
          if(msg.browser!==undefined){
            if(!peer.browserV||raw.length>128||Object.keys(msg).length!==1||typeof msg.browser?.ready!=='boolean')throw Error()
            peer.browserReady=msg.browser.ready&&peer.enabled
            peer.browserActionsV=msg.browser.actionsV===2?2:1
            peer.browserFlowV=peer.browserReady&&msg.browser.flowV===1?1:undefined
            applyAccess(peer);return
          }
          if(msg.policy!==undefined){
            if(!peer.managed||typeof msg.paused!=='boolean')throw Error()
            const policy=policyOf(msg.policy,peer.temporary&&peer.policyV!==2)
            if(peer.dev&&(policy.usb||policy.usbReceive))throw Error()
            if(peer.restrict){
              if(Object.keys(peer.restrict).some(k=>policy[k]))throw Error()
              save(devices.map(d=>{
                if(d.id!==id)return d
                const {access,...record}=d
                return {...record,managed:true,tasksBlocked:peer.tasksBlocked}
              }))
              peer.restrict=null
            }
            peer.policy=policy;peer.paused=msg.paused
            if(peer.clientPopup){
              peer.allowAccessRequests=msg.allowAccessRequests===true
              if(!peer.allowAccessRequests)requests.disable(peer)
            }
            applyAccess(peer);confirmPermission(peer,msg)
            updates.permissionsChanged(id,peer)
            if(!requests.supported(peer))requests.forgetPeer(peer)
            else requests.sweep()
            return
          }
          if(msg.monitor!==undefined){
            if(raw.length<=65536)peer.monitor?.receive(msg.monitor)
            return
          }
          if(msg.ssh){peer.ssh?.receive(msg);return}
          if(msg.previewAllowed!==undefined||msg.previewError!==undefined){
            if(raw.length>256||Object.keys(msg).length!==1||
              (typeof msg.previewAllowed!=='boolean'&&msg.previewError!==true))throw Error()
            preview.report(peer,msg);return
          }
          if(msg.usb!==undefined){
            if(peer.dev||peer.temporary&&peer.policyV!==2)return
            if(raw.length>512000)throw Error()
            const m=msg.usb,descriptor=usbDescriptor(m)
            if(descriptor&&m.op===undefined){
              peer.reportedUsb=descriptor;peer.usbPaused=m.paused===true
              peer.id=id;usb.note(peer,m.orphaned??[],m.releaseProofV)
              applyAccess(peer,devices.find(d=>d.id===id)?.access)
              if(peer.usbPaused)usb.disconnected(peer)
            }else if(m&&typeof m.op==='string')peer.usbReply(m)
            return
          }
          if(msg.desktopTools!==undefined){
            if(raw.length>512000)throw Error()
            const desktop=deviceTools(msg.desktopTools,false)
            peer.offered=[...peer.offered.filter(t=>!allowed.has(t.name)),...desktop]
            applyAccess(peer,devices.find(d=>d.id===id)?.access)
            return
          }
          peer.reply(msg)
          return
        }
        if(raw.length>512000) throw Error()
        // Prove possession before looking up or changing a persistent record.
        if(hello){
          if(typeof msg.proof!=='string'||!/^[\w-]{86}$/.test(msg.proof))throw Error()
          const key=createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',x:hello.publicKey}})
          const binding=req.socket.encrypted?req.socket.exportKeyingMaterial(32,'EXPORTER-CloudWork-device').toString('hex'):''
          const data=Buffer.from((hello.dev?'CloudWork/device/dev/v1:':'CloudWork/device/v1:')+challenge+':'+binding)
          if(!verify(null,data,key,Buffer.from(msg.proof,'base64url')))throw Error()
          msg=hello;hello=undefined
        }else if(msg.publicKey!==undefined){
          if(typeof msg.publicKey!=='string'||!/^[\w-]{43}$/.test(msg.publicKey)||
            Buffer.from(msg.publicKey,'base64url').toString('base64url')!==msg.publicKey)throw Error()
          hello=msg;challenge=secret()
          socket.send(JSON.stringify({challenge}));return
        }
        const direct=msg.enroll===true,temporary=msg.assistPin!==undefined
        const dev=msg.dev===true
        if(msg.dev!==undefined&&!dev)throw Error()
        if(dev&&(!req.socket.encrypted||!msg.publicKey||temporary||!msg.policy||msg.policyV!==2||
           msg.policy.usb||msg.policy.usbReceive||msg.usb!==undefined||typeof msg.devBuild!=='string'||
           !/^[a-z0-9][a-z0-9-]{0,39}$/.test(msg.devBuild)))throw Error()
        if((direct||temporary)&&(!msg.publicKey||msg.token!==undefined))return refuse('请使用新版客户端和接入密码')
        if(msg.policy!==undefined)policyOf(msg.policy)
        if(msg.platform==='android'||msg.mobileV!==undefined||msg.policyV===3)throw Error()
        const tools=deviceTools(msg.tools,!temporary)
        const host=String(msg.name||'Windows').slice(0,60)
        const publicKey=msg.publicKey
        let known=publicKey && devices.find(d=>d.publicKey===publicKey)
        if(known&&!!known.dev!==dev)return refuse('配对身份属于另一通道')
        const previous=known&&!temporary&&live.get(known.id)?.socket
        if(previous){
          // A new signed proof can overtake the prior socket's close event.
          // Never evict that session or consume an enrollment while it is live.
          await new Promise(resolve=>{
            const timer=setTimeout(finish,500)
            function finish(){
              clearTimeout(timer);previous.off('close',finish);waiting=null;resolve()
            }
            waiting={cancel:finish}
            previous.once('close',finish)
          })
          if(socket.readyState!==1)return
          const latest=devices.find(d=>d.id===known.id)
          if(!latest||latest.publicKey!==publicKey||latest.digest!==known.digest)
            return refuse('设备记录已改变，请重新检查配对')
          known=latest
        }
        const ip=req.socket.remoteAddress
        if(temporary){
          if(direct||known||!msg.policy||msg.password!==undefined)throw Error()
          const pin=msg.assistPin;delete msg.assistPin
          try{
            waiting=registry.wait(pin,ip,()=>{
              waiting=null
              try{
                return bind({id:secret(),name:host,note:'',temporary:true,expiresAt:now()+3600000},msg,tools)
              }catch{socket.terminate();throw Error('协助请求已断开')}
            },()=>refuse('协助码已过期，请重新生成'))
          }catch(e){return refuse(e.message)}
          clearTimeout(deadline)
          socket.send(JSON.stringify({waiting:true,policyV:msg.policyV===2?2:1,expiresAt:waiting.expiresAt}));return
        }
        const token=direct?secret():msg.token
        if(typeof token!=='string' || !/^[A-Za-z0-9_-]{32}$/.test(token)) throw Error()
        const digest=hash(token)
        let device=devices.find(d=>d.digest===digest)
        if(device){
          if(!!device.android!==!!peer.mobile)throw Error()
          if(!!device.dev!==dev)throw Error()
          if((device.publicKey && device.publicKey!==publicKey)||(known && known!==device)) throw Error()
          if(live.has(device.id))throw Error()
          if(publicKey && !device.publicKey){
            device={...device,publicKey};save(devices.map(d=>d.id===device.id?device:d))
          }
        }else{
          if(known?.managed&&!msg.policy)return refuse('请使用支持权限管理的客户端')
          if(!direct||known&&live.has(known.id))return refuse('身份失效或设备已连接，请检查配对')
          if(known&&!!known.android!==!!peer.mobile)return refuse('该设备身份不属于此平台')
          let key
          waiting={cancel(){}}
          try{
            key=await registry.consume(msg.password,ip,()=>socket.readyState===1&&
              devices.find(d=>d.publicKey===publicKey)===known&&(!known||!live.has(known.id)))
          }catch(e){return refuse(e.message)}
          finally{waiting=null;delete msg.password}
          device={...(known??{id:secret(),name:host,manualName:false,note:'',publicKey,managed:!!msg.policy,...dev?{dev:true}:{}}),
            digest,enrollmentId:key.id,enrollmentName:key.name,...peer.mobile?{android:true}:{}}
          save(known?devices.map(d=>d===known?device:d):[...devices,device])
        }
        if(device.managed&&!msg.policy)return refuse('此设备需使用支持权限管理的客户端')
        // Never enable a legacy denial before the host has persisted and echoed it.
        let restrict
        if(msg.policy&&!device.managed){
          restrict=Object.fromEntries(Object.keys(defaults).filter(k=>(device.access??defaults)[k]!==true).map(k=>[k,false]))
          if(msg.policyV===2&&restrict.usb===false)restrict.usbReceive=false
        }
        bind(device,msg,tools,direct?token:undefined,restrict)
      } catch {socket.terminate()}
    })
  })
  const web=http.createServer(async(req,res)=>{
    try {
      const host='127.0.0.1:'+web.address().port
      if(req.headers.host!==host || (req.headers.origin && req.headers.origin!=='http://'+host)) return json(res,{},403)
      if(req.url==='/api/v1/access-requests')return await plugins.route(req,res)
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
          // A stateless per-device grant owns no Hub files or session scratch space.
          const tools=peer.tools.filter(t=>!operation(t.name))
          return {tools:requests.supported(peer)?[accessTool,...tools]:tools}
        })
        server.setRequestHandler(CallToolRequestSchema,async({params})=>{
          if(!current())throw Error('未授权')
          if(params.name===accessTool.name)return requests.call(id,peer,grant,params.arguments)
          if(!peer.tools.some(t=>t.name===params.name))throw Error('未授权')
          const call={name:params.name,arguments:params.arguments||{}}
          if(!validate(call)) throw Error('批次或请求大小不符合要求')
          if(peer.browserFlowV!==1&&needsBrowserFlow(call.name,call.arguments)||peer.browserActionsV!==2&&needsBrowserV2(call.name,call.arguments))
            throw Error('请升级客户端并重新加载浏览器扩展，整批未执行')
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
      if(req.method!=='POST')return json(res,{},403)
      let grant
      if(req.headers['x-cloudwork']!==admin){
        if(req.url!==ticketPath||req.socket.remoteAddress!=='127.0.0.1'||req.headers.origin!==undefined)return json(res,{},403)
        grant=preview.authenticate(req.headers.authorization)
        if(!grant)return json(res,{},401)
      }
      let body=''; req.setEncoding('utf8')
      for await(const part of req){body+=part;if(body.length>4096) return json(res,{},413)}
      const data=JSON.parse(body)
      if(grant){
        if(data?.id!==grant.id)return json(res,{},403)
        return preview.mint(req,res,data,grant.valid)
      }
      return await manage(req,res,data)
    } catch {if(!res.headersSent) json(res,{error:'请求失败'},400);else res.end()}
  })
  web.on('upgrade',(req,socket,head)=>preview.upgrade(req,socket,head))
  let remote
  if(management){
    const authorize=adminAuth(dir,management,now,json)
    remote=https.createServer(management.tls??tls,async(req,res)=>{
      try{
        await authorize(req,res,(data,valid,sessionId)=>manage(req,res,data,valid,sessionId))
        if(['/login','/password','/logout'].includes(req.url))preview.prune()
      }
      catch{if(!res.headersSent)json(res,{error:'请求失败'},400);else res.end()}
    })
  }
  remote?.on('upgrade',(req,socket,head)=>preview.upgrade(req,socket,head))
  const hostMonitor=serverMonitor(now)
  web.once('close',hostMonitor.stop)
  async function manage(req,res,data,valid=()=>true,sessionId){
      if(req.url==='/access-requests')return requests.manage(data,valid,(value,status)=>json(res,value,status))
      if(req.url==='/client-update')return updates.manage(data,valid,(value,status)=>json(res,value,status),sessionId)
      if(req.url===ticketPath)return preview.mint(req,res,data,valid,true)
      if(!data||typeof data!=='object'||Array.isArray(data))return json(res,{error:'请求参数无效'},400)
      if(req.url==='/diagnostics'){
        if(Object.keys(data).length)return json(res,{error:'诊断不接受参数'},400)
        return json(res,{usb:usb.diagnostics(),preview:preview.diagnostics()})
      }
      const {id,name,note,key,value}=data
      if(req.url==='/keys'||req.url==='/assist'){
        try{return json(res,req.url==='/keys'?await registry.keys(data,devices,valid):registry.approve(data.pin))}
        catch(e){return json(res,{error:e.message},400)}
      }
      if(['/usb-devices','/usb-move','/usb-release'].includes(req.url)){
        const method=req.url.slice(1).replace('-','_')
        if(!validateUsb(method,data)||(method==='usb_move'&&typeof data.bind!=='boolean'))
          return json(res,{error:'USB/IP 参数无效'},400)
        try{
          if(method==='usb_devices')return json(res,{devices:await usb.inventory()})
          return json(res,method==='usb_move'?await usb.move(data):await usb.release(data.leaseId))
        }catch(e){return json(res,{error:e.message},409)}
      }
      if(req.url==='/server-monitor'){
        if(Object.keys(data).some(k=>k!=='processes')||
           (data.processes!==undefined&&typeof data.processes!=='boolean'))return json(res,{error:'监控参数无效'},400)
        return json(res,hostMonitor.detail(data.processes))
      }
      if(req.url==='/monitor'){
        if(typeof id!=='string'||!id||id.length>100||Object.keys(data).some(k=>k!=='id'&&k!=='processes')||
            (data.processes!==undefined&&typeof data.processes!=='boolean'))return json(res,{error:'监控参数无效'},400)
        if(!guests.has(id)&&!devices.some(d=>d.id===id))return json(res,{},404)
        return json(res,live.get(id)?.monitor?.detail(data.processes)??emptyDetail())
      }
      if(req.url==='/usb'){
        if(key===undefined)return json(res,await hostUsb.view())
        if((key!=='enabled'&&key!=='receive')||typeof value!=='boolean')return json(res,{},400)
        return hostUsb.set(key,value).then(data=>json(res,data)).catch(e=>json(res,{error:e.message},503))
      }
      if(req.url==='/server-name'){
        if(name===undefined)return json(res,serverInfo())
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
        return json(res,serverInfo())
      }
      if(req.url==='/list') return json(res,list(true,data.covers===true))
      if(req.url==='/client'){
        const token=secret()
        writeFileSync(clientFile+'.new',hash(token),{mode:0o600})
        renameSync(clientFile+'.new',clientFile)
        clientKey=hash(token);sessions.clear()
        return json(res,{token})
      }
      const record=devices.find(d=>d.id===id)??guests.get(id)
      if(!record)return json(res,{},404)
      if(record.temporary&&req.url!=='/revoke')return json(res,{error:'临时协助只能结束，不能修改授权'},403)
      if(req.url==='/dev-access'){
        if(!record.dev||typeof data.visible!=='boolean'||!valid())return json(res,{error:'开发设备或可见性设置无效'},400)
        save(devices.map(d=>d===record?{...d,devVisible:data.visible}:d))
        const peer=live.get(id)
        if(peer)peer.devVisible=data.visible
        if(!data.visible){
          plugins.revoke(id)
          sessions.deselect(id)
          peer?.transfer?.abort()
          if(peer)requests.forgetPeer(peer)
          revokeGrants(id)
        }
        return json(res,{ok:true})
      }
      if(req.url==='/grant'&&!published(record))return json(res,{error:'开发设备尚未开放给 MCP'},403)
      if(req.url==='/api/v1/access-requests/grant'){
        if(!published(record)||!valid())return json(res,{},403)
        return plugins.manage(res,data)
      }
      if(req.url==='/api/v1/preview/grant')return preview.grant(res,data)
      if(req.url==='/access'){
        const peer=live.get(id)
        if(!peer||peer.socket.readyState!==1)return json(res,{error:'设备离线，不能修改权限'},409)
        if(peer.mobile)return json(res,{error:'请在手机上结束本次会话并重新授权'},409)
        if(peer.handoff?.())return json(res,{error:'正在交接安装，请在重连后修改权限'},409)
        if(record.dev&&['usb','usbReceive'].includes(key))return json(res,{error:'开发版不接管 USB'},400)
        if(key==='allowAccessRequests'&&!peer.clientPopup)return json(res,{error:'此客户端不支持权限申请开关'},400)
        if(!validChange(peer.policyV,key,value)||!supportedChange(peer,key,value))return json(res,{error:'不支持该控制设置'},400)
        if(peer.policyV===2&&(!peer.policy.master||!peer.policy.ssh))return json(res,{error:'请先在设备上确认连接授权'},409)
        if(peer.managed){
          if(peer.restrict)return json(res,{error:'客户端正在迁移权限'},409)
          try{await requestPermission(peer,key,value)}catch(e){return json(res,{error:e.message},409)}
          if(live.get(id)!==peer)return json(res,{error:'设备已断开'},409)
        }else{
          if(!Object.hasOwn(defaults,key))return json(res,{},400)
          const access={...defaults,...record.access,[key]:value}
          delete access.ssh
          save(devices.map(d=>d===record?{...d,access}:d))
          applyAccess(peer,access)
        }
        return json(res,list(true).find(d=>d.id===id))
      }
      if(req.url==='/edit' && typeof name==='string' && name.trim() && typeof note==='string') {
        save(devices.map(d=>d.id===id?{...d,manualName:name.trim()!==d.name?true:d.manualName,name:name.trim().slice(0,60),note:note.slice(0,500)}:d))
      } else if(req.url==='/grant' || req.url==='/revoke'){
        if(record.temporary){
          live.get(id)?.endAssistance()
          return json(res,{ok:true})
        }
        if(req.url==='/revoke'){save(devices.filter(d=>d.id!==id));updates.clear(id)}
        revokeGrants(id)
        if(req.url==='/grant'){
          const token=secret(); grants.set(hash(token),id); return json(res,{token})
        }
        const current=live.get(id)
        plugins.revoke(id)
        if(current)current.endSession()
        else preview.revoke(id)
      } else return json(res,{},400)
      json(res,{ok:true})
  }
  web.on('close',()=>{registry.close();sessions.shutdown();void hostUsb.close().catch(e=>console.error('USB/IP 本机清理失败：'+e.message))})
  return {web,edge,ws,admin,remote,getName:()=>label}
}

export function settings(env){
  const {CW_HOME,CW_CERT,CW_KEY,CW_PUBLIC_URL}=env
  if(Boolean(CW_CERT)!==Boolean(CW_KEY)) throw Error('CW_CERT 和 CW_KEY 必须同时设置')
  const edgeHost=env.CW_DEVICE_BIND??(CW_CERT||CW_PUBLIC_URL?'0.0.0.0':'127.0.0.1')
  if(!isIPv4(edgeHost)) throw Error('CW_DEVICE_BIND 必须是本机 IPv4 地址')
  const webPort=Number(env.CW_WEB_PORT??7575),edgePort=Number(env.CW_DEVICE_PORT??7576)
  if(![webPort,edgePort].every(n=>Number.isInteger(n)&&n>0&&n<65536)||webPort===edgePort)
    throw Error('管理端口和设备端口必须为不同的有效端口')
  if(CW_PUBLIC_URL&&edgePort!==7576) throw Error('自动发现使用标准设备端口 7576')
  const dns=CW_PUBLIC_URL&&advertisedHost(CW_PUBLIC_URL),dir=CW_HOME||'.cloudwork'
  const tls=CW_CERT?{cert:readFileSync(CW_CERT),key:readFileSync(CW_KEY)}:null
  const automatic=!tls&&Boolean(dns||edgeHost!=='127.0.0.1')
  const management=adminSettings(env,tls,[webPort,edgePort],automatic)
  return {webPort,edgePort,dir,url:CW_PUBLIC_URL,management,webHost:'127.0.0.1',edgeHost,
    ...(automatic?automaticTLS(dir,edgeHost,dns):{tls})}
}

if(import.meta.main){
  const config=settings(process.env)
  const {web,edge,admin,ws,getName,remote}=hub(config.dir,config.tls,Date.now,config.management)
  if(config.renew){
    const timer=setInterval(()=>{
      try{config.renew(edge)}catch(e){console.error('设备证书续签失败，保留当前证书：'+e.message)}
    },12*3600000).unref()
    edge.once('close',()=>clearInterval(timer))
  }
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
  // Private, per-launch handoff. The Windows manager never sends a signal to a PID.
  const run=process.platform==='win32'&&process.env.CW_MANAGED_RUN
  if(run){
    let announced=false
    function announce(){
      if(!announced&&edge.listening&&web.listening&&existsSync(process.env.CW_ADMIN_FILE)){
        announced=true;writeFileSync(run+'.ready',String(process.pid),{flag:'wx'})
      }
    }
    edge.once('listening',announce);web.once('listening',announce)
    const timer=setInterval(()=>{if(existsSync(run+'.stop')){clearInterval(timer);stop()}},250).unref()
  }
}
