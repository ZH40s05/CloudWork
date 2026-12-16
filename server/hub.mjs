import metadata from '../package.json' with {type:'json'}
import {isIPv4} from 'node:net'
import http from 'node:http'
import https from 'node:https'
import {readFileSync, mkdirSync, writeFileSync, renameSync, existsSync} from 'node:fs'
import {randomBytes, createHash} from 'node:crypto'
import {join} from 'node:path'
import {WebSocketServer} from 'ws'
import {Server} from '@modelcontextprotocol/sdk/server/index.js'
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {ListToolsRequestSchema, CallToolRequestSchema} from '@modelcontextprotocol/sdk/types.js'
import {allowed, channel, validate} from '../packages/protocol/policy.mjs'
import {sessionRouter} from './sessions.mjs'
import {advertise} from './advertise.mjs'

const secret = () => randomBytes(24).toString('base64url')
const hash = s => createHash('sha256').update(s).digest('hex')
const json = (res,data,status=200) => {
  res.writeHead(status, {'Content-Type':'application/json','Cache-Control':'no-store'})
  res.end(JSON.stringify(data))
}

export function hub(dir, tls, now=Date.now) {
  mkdirSync(dir,{recursive:true,mode:0o700})
  const file = join(dir,'devices.json')
  let devices = existsSync(file) ? JSON.parse(readFileSync(file,'utf8')) : []
  function save(next) {
    writeFileSync(file+'.new',JSON.stringify(next),{mode:0o600})
    renameSync(file+'.new',file)
    devices = next
  }
  const admin=secret()
  let invite
  const live = new Map(), grants = new Map()
  const clientFile=join(dir,'client.sha256')
  let clientKey=existsSync(clientFile)?readFileSync(clientFile,'utf8'):null
  const list=()=>devices.map(({id,name,note})=>{
    const peer=live.get(id)
    return {id,name,note,online:!!peer,capabilities:[...new Set(peer?.tools.map(t=>channel(t.name)))]}
  })
  const sessions=sessionRouter({live,list,authorized:key=>key===clientKey})
  const edge = tls ? https.createServer(tls) : http.createServer()
  edge.on('request',(_,res)=>json(res,{},404))
  const ws = new WebSocketServer({server:edge,path:'/device',maxPayload:12*1024*1024,perMessageDeflate:false})
  ws.on('connection',(socket,req)=>{
    if(req.headers.origin) return socket.terminate()
    const deadline = setTimeout(()=>socket.terminate(),10000)
    let id
    const pending=new Map()
    const peer = {socket, call(params) {
      const lane=channel(params.name)
      if(pending.has(lane) || live.get(id)!==peer) throw Error('设备忙或离线')
      return new Promise(resolve=>{
        const key = secret()
        const timer=setTimeout(()=>socket.terminate(),90000)
        pending.set(lane,{key, finish(result){ clearTimeout(timer); pending.delete(lane); resolve(result) }})
        socket.send(JSON.stringify({key,params}))
      })
    }}
    socket.on('error',()=>socket.terminate())
    socket.on('close',()=>{
      clearTimeout(deadline)
      if(live.get(id)===peer) live.delete(id)
      for(const op of pending.values()) op.finish({isError:true,content:[{type:'text',text:'连接中断，执行结果未知。重新观察，勿重放。'}]})
    })
    socket.on('message',raw=>{
      try {
        const msg=JSON.parse(raw.toString())
        if(id) {
          for(const op of pending.values()) if(msg.key===op.key && Array.isArray(msg.result?.content)) op.finish(msg.result)
          return
        }
        if(raw.length>512000 || typeof msg.token!=='string' || !/^[A-Za-z0-9_-]{32}$/.test(msg.token)) throw Error()
        const tools=msg.tools.filter(t=>allowed.has(t.name)||t.name==='project_task').map(({name,description,inputSchema})=>({name,description,inputSchema}))
        if(tools.some(t=>allowed.has(t.name)) && !tools.some(t=>t.name==='run_steps')) throw Error()
        const digest=hash(msg.token)
        let device=devices.find(d=>d.digest===digest)
        if(!device) {
          if(!invite || now()>=invite.until || msg.invite!==invite.code) throw Error()
          invite=null
          device={id:secret(),name:String(msg.name||'Windows').slice(0,60),note:'',digest}
          save([...devices,device])
        }
        if(live.has(device.id)) throw Error()
        clearTimeout(deadline)
        id=device.id; peer.tools=tools; live.set(id,peer)
        socket.send(JSON.stringify({paired:id}))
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
        const id=auth.startsWith('Bearer ') && grants.get(hash(auth.slice(7)))
        if(!id) return json(res,{},401)
        const peer=live.get(id)
        if(!peer) return json(res,{error:'设备离线'},503)
        if(req.method!=='POST') return json(res,{},405)
        const server=new Server({name:'cloudwork',version:metadata.version},{capabilities:{tools:{}}})
        server.setRequestHandler(ListToolsRequestSchema,()=>({tools:peer.tools}))
        server.setRequestHandler(CallToolRequestSchema,({params})=>{
          if(grants.get(hash(auth.slice(7)))!==id || !peer.tools.some(t=>t.name===params.name)) throw Error('未授权')
          const call={name:params.name,arguments:params.arguments||{}}
          if(!validate(call)) throw Error('批次或请求大小不符合要求')
          return peer.call(call)
        })
        const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true})
        res.once('close',()=>void server.close())
        await server.connect(transport)
        return await transport.handleRequest(req,res)
      }
      if(req.url==='/' && req.method==='GET'){
        res.writeHead(200,{'Content-Type':'text/html;charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'`})
        return res.end(readFileSync(new URL('./index.html',import.meta.url)))
      }
      if(req.method!=='POST' || req.headers['x-cloudwork']!==admin) return json(res,{},403)
      let body=''; req.setEncoding('utf8')
      for await(const part of req){body+=part;if(body.length>4096) return json(res,{},413)}
      const {id,name,note}=JSON.parse(body)
      if(req.url==='/list') return json(res,list())
      if(req.url==='/client'){
        const token=secret()
        writeFileSync(clientFile+'.new',hash(token),{mode:0o600})
        renameSync(clientFile+'.new',clientFile)
        clientKey=hash(token);sessions.clear()
        return json(res,{token})
      }
      if(req.url==='/invite'){
        invite={code:secret(),until:now()+300000}
        return json(res,invite)
      }
      if(!devices.some(d=>d.id===id)) return json(res,{},404)
      if(req.url==='/edit' && typeof name==='string' && name.trim() && typeof note==='string') {
        save(devices.map(d=>d.id===id?{...d,name:name.trim().slice(0,60),note:note.slice(0,500)}:d))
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
    } catch {if(!res.headersSent) json(res,{error:'请求失败'},400);else res.end()}
  })
  web.on('close',sessions.clear)
  return {web,edge,ws,admin}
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
    webHost:'127.0.0.1',edgeHost}
}

if(import.meta.main){
  const config=settings(process.env)
  const {web,edge,admin,ws}=hub(config.dir,config.tls)
  edge.listen(config.edgePort,config.edgeHost,()=>{
    if(config.url) edge.on('close',advertise(config.url))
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
    ws.close();edge.close();web.close();web.closeAllConnections()
  }
  process.once('SIGINT',stop);process.once('SIGTERM',stop)
}
