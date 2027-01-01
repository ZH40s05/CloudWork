import {createHash,randomBytes} from 'node:crypto'
import {isUtf8} from 'node:buffer'
import {WebSocketServer} from 'ws'
import {tailIP} from '../packages/protocol/discovery.mjs'
import {heartbeat} from '../packages/protocol/policy.mjs'
import {maxPreviewFrame,parseFrame} from '../packages/protocol/preview.mjs'

export const ticketPath='/api/v1/preview/tickets'
const ticketTTL=15000,watchTTL=30*60*1000
const open=s=>s?.readyState===1
const send=(s,msg)=>{if(open(s))s.send(JSON.stringify(msg))}
const origin=req=>(req.socket.encrypted?'https://':'http://')+req.headers.host?.toLowerCase()
const token=()=>randomBytes(32).toString('base64url')
const hash=value=>createHash('sha256').update(value).digest('hex')
function singleField(bytes,key){
  if(bytes.length>256)throw Error()
  const msg=JSON.parse(bytes.toString())
  if(!msg||Object.keys(msg).length!==1||typeof msg[key]!=='string')throw Error()
  return msg[key]
}

// Touch phases: 0 down, 1 update, 2 up, 3 cancel. Only negotiated controllers may send them.
function validInput(line){
  if(typeof line!=='string'||line.length>125||/[^ -~]/.test(line))return false
  const [op,...parts]=line.split(' ')
  if(op==='text'){
    if(parts.length!==1||!parts[0])return false
    const bytes=Buffer.from(parts[0],'base64')
    return bytes.toString('base64')===parts[0]&&isUtf8(bytes)&&!/[\x00-\x1f\x7f-\x9f]/.test(bytes.toString())
  }
  if(!parts.every(x=>/^(?:0|-?[1-9][0-9]{0,4})$/.test(x)))return false
  const values=parts.map(Number),[a,b,c]=values
  if(op==='key')return values.length===2&&a>=8&&a<=222&&b>=0&&b<=7&&
    ![16,17,18,91,92,160,161,162,163,164,165].includes(a)&&!((b&3)===3&&(a===46||a===35))
  const coord=x=>x>=0&&x<=65535
  if(op==='touch')return values.length===3&&a>=0&&a<=3&&coord(b)&&coord(c)
  if(op==='scroll')return values.length===3&&coord(a)&&coord(b)&&c!==0&&Math.abs(c)<=5
  return (op==='drag'?values.length===4:['click','double','right'].includes(op)&&values.length===2)&&values.every(coord)
}

// Capture, watchers and tickets are scoped to a verified control socket.
// Paths and device IDs are never capabilities. Only standalone preview grants
// may survive a reconnect, and they cannot turn capture back on.
export function previewRouter({live,now,json,management}){
  const tickets=new Map(),pending=new Set(),viewers=new Map()
  const grants=new Map()
  // Retain only an explicitly requested cover IDR, never a frame from ordinary viewing.
  const covers=new Map(),coverTTL=3600000
  function forgetCover(p){
    clearTimeout(covers.get(p)?.timer);covers.delete(p)
  }
  function saveCover(p,raw){
    forgetCover(p)
    if(covers.size>=64)forgetCover(covers.keys().next().value)
    covers.set(p,{frame:Buffer.from(raw),at:now(),timer:setTimeout(()=>forgetCover(p),coverTTL).unref()})
  }
  const up=new WebSocketServer({noServer:true,maxPayload:maxPreviewFrame,perMessageDeflate:false})
  const down=new WebSocketServer({noServer:true,maxPayload:256,perMessageDeflate:false})
  const remoteHosts=new Set(management?[management.bind,management.dns,management.alias].filter(Boolean)
    .map(host=>host+(management.port===443?'':':'+management.port)):[])
  function trusted(p){
    return live.get(p.id)===p.peer&&open(p.peer.socket)&&p.peer.enabled&&p.peer.policy.ssh&&!p.peer.handoff?.()&&now()<p.until
  }
  // Live counters only: no peer identifiers, tickets, frames or disconnected history.
  // One source per group, at most 32 open viewers, four per group.
  function diagnostics(){
    const sources=[],seen=new Set()
    let activeViewers=0
    for(const {p} of viewers.values()){
      if(seen.has(p)||!open(p.source)||!trusted(p))continue
      seen.add(p)
      const audience=[]
      for(const s of p.watchers){
        const v=viewers.get(s)
        if(v.cover||!open(s)||v.until<=now()||!v.valid())continue
        const {dropped,...counts}=v.stats
        audience.push({...counts,dropped:{...dropped},waitingKey:v.needKey,sending:v.sending})
      }
      if(!audience.length)continue
      activeViewers+=audience.length
      sources.push({...p.stats,edge:p.edge,viewers:audience})
    }
    return {activeSources:sources.length,activeViewers,sources}
  }
  function describe(peer,budget){
    const p=peer?.preview
    const allowed=!!p?.allowed&&trusted(p)
    const info={supported:!!p,allowed,viewers:p?audience(p):0,control:p?.input?allowed&&full(p):undefined}
    if(p?.touch&&info.control)info.touch=true
    const cached=allowed&&budget&&covers.get(p)
    if(cached&&budget.count>0&&cached.frame.length<=budget.bytes&&now()-cached.at<coverTTL){
      info.cover={age:Math.max(0,now()-cached.at),data:cached.frame.toString('base64')}
      budget.count--;budget.bytes-=cached.frame.length
    }
    return info
  }
  function full(p){return p.input&&p.peer.policy.cua&&p.peer.policy.foreground}
  function bind(peer,id,req,expiresAt,input,touch,snapshots){
    peer.preview={id,peer,until:expiresAt??Infinity,endpoint:origin(req),allowed:false,watchers:new Set(),
      source:null,nextKey:0,nextSlow:0,touch,input,snapshots,controller:null,inputs:[]}
  }
  // A cover is a bounded one-frame request, not a live subscriber. Only count
  // persistent viewers, including controllers and low-resolution SDK sessions.
  function audience(p){
    let n=0
    for(const s of p.watchers)if(!viewers.get(s).cover)n++
    return n
  }
  function notify(p,op,ticket){
    // Old senders reject a zero count on start. Never suppress their existing alerts.
    const count=p.snapshots?audience(p):p.watchers.size
    const snapshot=count===0&&p.watchers.size>0&&(op==='start'||op==='viewers')
    send(p.peer.socket,{preview:{op,viewers:count,ticket,...(snapshot?{snapshot:true}:{})}})
  }
  function discard(key){
    const entry=tickets.get(key)
    if(entry){clearTimeout(entry.timer);tickets.delete(key)}
  }
  // Share one encoder. Coalesce resize bursts and lower the target when a large viewer leaves.
  const sizes=new Set([640,960,1280,1600,1920])
  const target=p=>Math.max(...Array.from(p.watchers,s=>viewers.get(s).edge))
  function resize(p){
    if(!open(p.source)||p.resizeTimer)return
    p.resizeTimer=setTimeout(()=>{
      p.resizeTimer=null
      if(!p.watchers.size||!open(p.source))return
      const edge=target(p)
      if(p.edge!==edge){p.edge=edge;send(p.source,{op:'size',edge})}
    },500).unref()
  }
  function issue(p,endpoint,isSource,valid,control=false,edge=960,admin=false,cover=false){
    const ticket=token(),expiresAt=Math.min(p.until,now()+ticketTTL)
    const timer=setTimeout(()=>{
      discard(ticket)
      if(isSource)stop(p)
    },Math.max(1,expiresAt-now())).unref()
    tickets.set(ticket,{p,endpoint,isSource,valid,expiresAt,timer,control,edge,admin,cover})
    return {ticket,expiresAt}
  }
  // Separate from both kinds of MCP credential. Only a digest survives issuance.
  function revoke(id){
    for(const [key,target] of grants)if(target===id)grants.delete(key)
    prune()
  }
  function grant(res,data){
    if(Object.keys(data).some(k=>k!=='id'&&k!=='revoke')||
       (data.revoke!==undefined&&data.revoke!==true))return json(res,{},400)
    revoke(data.id)
    if(data.revoke)return json(res,{ok:true})
    const value='cw_preview_'+token()
    grants.set(hash(value),data.id)
    return json(res,{token:value})
  }
  function authenticate(header){
    const match=/^Bearer (cw_preview_[A-Za-z0-9_-]{43})$/.exec(header||'')
    if(!match)return null
    const key=hash(match[1]),id=grants.get(key)
    return id?{id,valid:()=>grants.get(key)===id}:null
  }
  function mint(req,res,data,valid,admin=false){
    const control=data?.control===true
    const edge=data?.edge===undefined?960:data.edge
    const cover=admin&&!control&&edge===640&&['auto','refresh'].includes(data?.cover)
    if(typeof data?.id!=='string'||!data.id||data.id.length>100||!sizes.has(edge)||
       Object.keys(data).some(k=>k!=='id'&&!(k==='control'&&control)&&!(k==='edge'&&admin)&&!(k==='cover'&&cover)))return json(res,{},400)
    if(control&&!admin)return json(res,{},403)
    if(!valid())return json(res,{},403)
    const p=live.get(data.id)?.preview
    if(!p?.allowed||!trusted(p))return json(res,{error:'设备未开放画面预览'},409)
    prune()
    if(control&&!full(p))return json(res,{error:'设备未开放完整控制'},403)
    if(control&&p.controller)return json(res,{error:'已有观看者正在操作此设备'},409)
    if(tickets.size>=64||viewers.size>=32||p.watchers.size>=4||
       [...tickets.values()].filter(t=>!t.isSource&&t.p===p).length>=4)return json(res,{error:'预览订阅过多'},429)
    const entry=issue(p,origin(req),false,control?()=>valid()&&full(p):valid,control,edge,admin,cover)
    const cached=cover&&data.cover==='auto'&&covers.get(p)
    if(cached&&now()-cached.at<coverTTL){
      tickets.get(entry.ticket).cached=cached
      entry.age=Math.max(0,now()-cached.at)
    }
    return json(res,entry)
  }
  // Clear state before closing sockets: late close events must never affect a new capture.
  function stop(p,sourceFailed=false){
    let running=!!p.source||p.watchers.size>0
    for(const [key,t] of tickets)if(t.p===p&&t.isSource){running=true;discard(key)}
    for(const s of p.watchers){clearTimeout(viewers.get(s).timer);viewers.delete(s);s.terminate()}
    p.watchers.clear();p.controller=null
    clearTimeout(p.resizeTimer);p.resizeTimer=null
    clearTimeout(p.keyTimer);p.keyTimer=null;clearTimeout(p.startTimer);p.nextKey=p.nextSlow=0
    if(running&&!sourceFailed)notify(p,'stop')
    const source=p.source;p.source=null;p.stats=null;source?.terminate()
  }
  function disable(p,sourceFailed=false){
    if(!p)return
    p.allowed=false
    forgetCover(p)
    for(const [key,t] of tickets)if(t.p===p)discard(key)
    stop(p,sourceFailed)
  }
  function remove(s,delivered=false){
    const v=viewers.get(s);if(!v)return
    const {p}=v;clearTimeout(v.timer);viewers.delete(s);p.watchers.delete(s)
    if(!delivered)s.terminate()
    if(p.controller===s&&p.touch&&open(p.source))send(p.source,{op:'input',line:'touch 3 0 0'})
    if(p.controller===s)p.controller=null
    if(p.watchers.size){if(!v.cover||!p.snapshots)notify(p,'viewers');resize(p)}
    else stop(p)
  }
  function prune(){
    for(const [k,t] of tickets){
      if(!trusted(t.p))disable(t.p)
      else if(t.expiresAt<=now()||!t.valid()){discard(k);if(t.isSource)stop(t.p)}
    }
    for(const [s,v] of viewers){
      if(!trusted(v.p))disable(v.p)
      else if(!open(s)||v.until<=now()||!v.valid())remove(s)
    }
  }
  function requestKey(p){
    if(!open(p.source)||!p.watchers.size)return
    const wait=p.nextKey-now()
    if(wait>0){
      p.keyTimer??=setTimeout(()=>{p.keyTimer=null;requestKey(p)},wait).unref()
      return
    }
    clearTimeout(p.keyTimer);p.keyTimer=null
    // A congested socket cannot use a keyframe until its in-flight write drains.
    if(![...p.watchers].some(s=>{const v=viewers.get(s);return v.needKey&&!v.sending}))return
    p.nextKey=now()+1000;p.stats.keyRequests++;notify(p,'key')
  }
  // Detach before the next source frame. Keep only the downstream socket long
  // enough for WebCodecs to drain one IDR; it cannot resume capture or control.
  function deliver(s,frame){
    const timeout=setTimeout(()=>s.terminate(),10000).unref()
    s.once('close',()=>clearTimeout(timeout))
    s.send(frame,{binary:true},error=>{if(error)s.terminate()})
  }
  function watch(s,{p,valid,control,edge,admin,cover,cached}){
    if(cached&&now()-cached.at<coverTTL){
      // A one-frame replay never contacts the desktop or counts as a live viewer.
      send(s,{ready:true});deliver(s,cached.frame)
      return ()=>{}
    }
    // Verify exclusivity on redemption as well as when issuing tickets.
    if(viewers.size>=32||p.watchers.size>=4||(control&&p.controller))throw Error()
    if(control)p.controller=s
    const v={p,valid,edge,cover,until:now()+(cover?10000:watchTTL),needKey:true,sending:false,
      stats:{bytes:0,frames:0,keyframes:0,maxSendMs:0,dropped:{congestion:0,waitingKey:0}}}
    // Static desktops can go minutes without a frame. Expired logins must still stop capture.
    function checkSession(){
      if(!viewers.has(s))return
      if(!valid()||!trusted(p)||v.until<=now())return remove(s)
      v.timer=setTimeout(checkSession,Math.min(1000,v.until-now())).unref()
    }
    v.timer=setTimeout(checkSession,1000).unref()
    viewers.set(s,v);p.watchers.add(s)
    s.once('close',()=>remove(s))
    send(s,{ready:true})
    if(p.watchers.size===1)notify(p,'start',issue(p,p.endpoint,true,()=>true).ticket)
    else{if(!cover||!p.snapshots)notify(p,'viewers');resize(p);requestKey(p)}
    return (raw,binary)=>{
      if(!viewers.has(s))return
      if(binary)throw Error()
      if(!valid()||v.until<=now()||!trusted(p))return remove(s)
      const msg=JSON.parse(raw.toString())
      if(msg?.op==='key'&&Object.keys(msg).length===1){v.needKey=true;requestKey(p);return}
      if(!cover&&admin&&msg?.op==='size'&&Object.keys(msg).length===2&&sizes.has(msg.edge)){v.edge=msg.edge;resize(p);return}
      if(!control||p.controller!==s||msg?.op!=='input'||Object.keys(msg).length!==2||!validInput(msg.line))throw Error()
      if(msg.line.startsWith('touch ')&&!p.touch)throw Error()
      // Before the first IDR reject input. Later congestion or a resync must not
      // tear down an established controller; drop stale gestures without replay.
      if(!p.allowed||!v.started||!open(p.source))throw Error()
      const time=now()
      p.inputs=p.inputs.filter(at=>time-at<1000)
      if(p.inputs.length>=24)throw Error()
      p.inputs.push(time)
      if(v.needKey||p.source.bufferedAmount>0){
        if(/^touch [23] /.test(msg.line))send(p.source,{op:'input',line:'touch 3 0 0'})
        return
      }
      send(p.source,{op:'input',line:msg.line})
    }
  }
  function publish(s,{p}){
    if(p.source||!p.watchers.size)throw Error()
    p.source=s
    p.stats={sourceBytes:0,sourceFrames:0,keyframes:0,sequenceGaps:0,slowSignals:0,keyRequests:0}
    s.once('close',()=>{if(p.source===s)disable(p,true)})
    p.startTimer=setTimeout(()=>stop(p),ticketTTL).unref()
    p.edge=target(p)
    send(s,p.edge===960?{ready:true}:{ready:true,edge:p.edge})
    let last,window=now(),count=0,size=0
    return (raw,binary)=>{
      if(!binary||s!==p.source)throw Error()
      if(!trusted(p))return disable(p)
      const time=now()
      if(time-window>=1000){window=time;size=count=0}
      if(++count>120||(size+=raw.length)>8*maxPreviewFrame)throw Error()
      const {key,seq}=parseFrame(raw)
      p.stats.sourceBytes+=raw.length;p.stats.sourceFrames++
      if(key){
        p.stats.keyframes++
        clearTimeout(p.startTimer);clearTimeout(p.keyTimer);p.keyTimer=null
      }
      const gap=last===undefined||seq!==((last+1)>>>0);last=seq
      if(gap&&p.stats.sourceFrames>1)p.stats.sequenceGaps++
      let missing=false,blocked=0,saved=false
      for(const viewer of p.watchers){
        const v=viewers.get(viewer)
        if(!open(viewer)||v.until<=time||!v.valid()){remove(viewer);continue}
        // A slow viewer cannot hold back any other viewer. Retain no pending frame;
        // after missing a reference the next decodable frame must be an IDR.
        if(v.sending||(!v.cover&&viewer.bufferedAmount>0)){
          v.needKey=true;v.stats.dropped.congestion++;blocked++
          if(!v.sending)missing=true
          continue
        }
        if(!key&&(v.needKey||gap)){v.stats.dropped.waitingKey++;v.needKey=missing=true;continue}
        if(v.cover){
          if(!saved){saveCover(p,raw);saved=true}
          remove(viewer,true);deliver(viewer,raw)
          continue
        }
        v.started=true;v.needKey=false;v.sending=true
        const length=raw.length
        viewer.send(raw,{binary:true},error=>{
          v.sending=false
          if(error)remove(viewer)
          else if(viewers.has(viewer)){
            v.stats.frames++;v.stats.bytes+=length
            if(key)v.stats.keyframes++
            v.stats.maxSendMs=Math.max(v.stats.maxSendMs,now()-time)
            if(v.needKey)requestKey(p)
          }
        })
      }
      // A source-wide downgrade is expensive. Only signal when ALL live viewers
      // were blocked on this frame. A cover neither triggers nor vetoes adaptation.
      if(blocked&&blocked===audience(p)&&time>=p.nextSlow){
        p.nextSlow=time+1000;p.stats.slowSignals++;send(s,{op:'slow'})
      }
      if(missing)requestKey(p)
    }
  }
  function handshake(s,req,isSource){
    pending.add(s)
    const timeout=setTimeout(()=>s.terminate(),5000).unref()
    const finish=()=>{pending.delete(s);clearTimeout(timeout)}
    s.once('close',finish);s.on('error',()=>s.terminate())
    let receive
    s.on('message',(bytes,binary)=>{
      try{
        if(!open(s))return
        if(receive)return receive(bytes,binary)
        if(binary)throw Error()
        const ticket=singleField(bytes,'ticket'),entry=tickets.get(ticket)
        if(!entry||entry.isSource!==isSource||entry.endpoint!==origin(req))throw Error()
        prune()
        if(!tickets.has(ticket)||!entry.p.allowed)throw Error()
        discard(ticket);finish();heartbeat(s)
        receive=isSource?publish(s,entry):watch(s,entry)
      }catch{s.terminate()}
    })
  }
  function upgrade(req,socket,head,isSource=false){
    const host=req.headers.host?.toLowerCase(),from=req.headers.origin,ip=req.socket.remoteAddress
    const valid=isSource?req.url==='/preview-source'&&req.socket.encrypted&&from===undefined&&!!host&&
        [...live.values()].some(peer=>peer.preview?.endpoint===origin(req)):
      req.url==='/api/v1/preview'&&(from===undefined||from===origin(req))&&req.headers['sec-fetch-site']!=='cross-site'&&
        (req.socket.encrypted?tailIP(ip)&&remoteHosts.has(host):ip==='127.0.0.1'&&host==='127.0.0.1:'+req.socket.localPort)
    if(!valid||pending.size>=16||up.clients.size+down.clients.size>=80)return socket.destroy()
    const server=isSource?up:down
    server.handleUpgrade(req,socket,head,s=>handshake(s,req,isSource))
  }
  function close(){
    grants.clear()
    for(const peer of live.values())disable(peer.preview)
    for(const socket of pending)socket.terminate()
    up.close();down.close()
  }
  return {bind,describe,diagnostics,disable,prune,grant,revoke,authenticate,mint,upgrade,close,report(peer,msg){
    const p=peer.preview
    if(!p)return
    if(msg.previewAllowed===true&&trusted(p))p.allowed=true
    else disable(p)
  }}
}
