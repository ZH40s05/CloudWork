import {isUtf8} from 'node:buffer'
import {spawn} from 'node:child_process'
import {dirname,join} from 'node:path'
import WebSocket from 'ws'
import {maxPreviewFrame,parseFrame} from '../protocol/preview.mjs'
import {heartbeat} from '../protocol/policy.mjs'

// stdout is a byte stream, not a sequence of frames. Never retain more than
// one partial access unit, even if the child emits many tiny pipe writes.
function frameReader(accept){
  const length=Buffer.alloc(4)
  let target=length,offset=0
  return chunk=>{
    let pos=0
    while(pos<chunk.length){
      const n=chunk.copy(target,offset,pos)
      pos+=n;offset+=n
      if(offset!==target.length)return
      offset=0
      if(target===length){
        const size=length.readUInt32LE()
        if(size<=20||size>maxPreviewFrame)throw Error('Invalid preview length')
        target=Buffer.allocUnsafe(size)
      }else{
        const frame=target;target=length
        accept(frame,parseFrame(frame))
      }
    }
  }
}

// Only these atomic ASCII lines may enter the helper command pipe. Never accept
// its lifecycle commands or forward raw WebSocket payloads to stdin.
export function validInput(line){
  if(typeof line!=='string'||line.length>125||/[^ -~]/.test(line))return false
  const [op,...args]=line.split(' ')
  if(op==='text'){
    if(args.length!==1||!args[0])return false
    const bytes=Buffer.from(args[0],'base64')
    return bytes.toString('base64')===args[0]&&isUtf8(bytes)&&!/[\x00-\x1f\x7f-\x9f]/.test(bytes.toString())
  }
  const [a,b,c]=args.map(Number)
  if(args.some((s,i)=>!/^(0|[1-9][0-9]{0,4})$/.test(s)&&!(op==='scroll'&&i===2&&/^-[1-5]$/.test(s))))return false
  switch(op){
    case 'touch':return args.length===3&&a<=3&&b<=65535&&c<=65535
    case 'click':case 'right':case 'double':return args.length===2&&a<=65535&&b<=65535
    case 'drag':return args.length===4&&args.every(v=>Number(v)<=65535)
    case 'scroll':return args.length===3&&a<=65535&&b<=65535&&c!==0&&Math.abs(c)<=5
    case 'key':return args.length===2&&a>=8&&a<=222&&b<=7&&
      ![16,17,18,91,92,160,161,162,163,164,165].includes(a)&&!((b&3)===3&&(a===46||a===35))
    default:return false
  }
}

// A trusted online desktop is available on demand. Only a subscriber starts capture.
export function createPreview({socket,endpoint,ca,transport,ui,trusted,cuaActive=()=>false,launch=spawn,connect=(url,opts)=>new WebSocket(url,opts)}){
  const url=new URL('/preview-source',endpoint)
  const inputTimes=[]
  let supported=false,allowed=false,current,loss,startTimes=[]
  const active=()=>supported&&socket.readyState===WebSocket.OPEN&&trusted()&&ui.previewAllowed()===true
  function status(viewers=0,error=''){
    if(!ui.current||ui.current())ui.previewStatus({supported,viewers,error})
  }
  function report(value){
    if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify(value))
  }
  function stop(){
    clearTimeout(loss)
    const stream=current;current=undefined
    stream?.close()
  }
  function revoke(error=''){
    stop()
    if(!allowed)return
    allowed=false
    if(error)report({previewError:true})
    report({previewAllowed:false});status(0,error)
  }
  function fail(){
    revoke('画面暂时不可用')
    // Restore availability only. Never retry capture without a new subscriber.
    loss=setTimeout(refresh,1000).unref()
  }
  function begin(ticket,viewers){
    const now=Date.now()
    startTimes=startTimes.filter(t=>now-t<10000)
    if(startTimes.length>=6)return fail()
    startTimes.push(now)
    stop()
    const ws=connect(url,{ca,...transport,rejectUnauthorized:true,followRedirects:false,perMessageDeflate:false,handshakeTimeout:8000,maxPayload:1024})
    let child,ready=false,sending=false,needKey=true,previous,keyTimer,sendTimeout
    let lastKey=-Infinity,lastSlow=-Infinity,windowAt=-Infinity,frames=0,bytes=0
    // A one-shot source may only publish a single key frame. Never accept input
    // while the sole consumer is a screenshot, even before the stop arrives.
    let snapshotSent=false,snapshotLimit
    function audience(n){
      stream.viewers=n
      clearTimeout(snapshotLimit)
      if(n===0){
        snapshotSent=false;needKey=true
        snapshotLimit=setTimeout(failed,10000).unref()
      }else if(snapshotSent){
        snapshotSent=false;needKey=true;key()
      }
      if(ready)status(n)
    }
    const stats={encodedFrames:0,encodedBytes:0,frames:0,bytes:0,keyframes:0,sequenceGaps:0,
      keyRequests:0,slowSignals:0,maxSendMs:0,dropped:{congestion:0,waitingKey:0}}
    const stream=current={close,key,viewers,audience,stats}
    const live=()=>current===stream&&allowed&&active()
    let deadline=setTimeout(failed,10000).unref()
    function close(){
      clearTimeout(deadline);clearTimeout(keyTimer);clearTimeout(sendTimeout);clearTimeout(snapshotLimit)
      ws.terminate()
      if(!child)return
      child.stdout.destroy()
      if(!child.stdin.destroyed)child.stdin.end('stop\n')
      const kill=setTimeout(()=>child.kill(),350).unref()
      child.once('exit',()=>clearTimeout(kill))
    }
    function failed(){if(current===stream)fail()}
    function lost(){
      if(current!==stream)return
      // The two WebSockets can close in either order. Stop capture now, but
      // allow the last-viewer stop on the control connection to race this close.
      stop();loss=setTimeout(fail,500).unref()
    }
    function command(name){
      if(!live()||!child)return
      if(!child.stdin.writable||child.stdin.writableLength>128)return failed()
      child.stdin.write(name+'\n')
    }
    function input(message){
      if(ui.previewInput===false||!stream.viewers||Object.keys(message).length!==2||!validInput(message.line))return
      // UP often arrives in the same socket read as DOWN. A single pending pipe
      // write or an outgoing video frame is not evidence of a stale touch.
      const release=/^touch [23] /.test(message.line)
      if(!live()||!child||ws.readyState!==WebSocket.OPEN||!child.stdin.writable)return
      if(release){
        if(needKey||ws.bufferedAmount>65536||child.stdin.writableLength>32||child.stdin.writableNeedDrain)
          return command('touch 3 0 0')
      }else if(needKey||sending||ws.bufferedAmount||child.stdin.writableLength||child.stdin.writableNeedDrain)return
      const policy=ui.policy?.()
      if(policy?.master!==true||policy.ssh!==true||policy.cua!==true||policy.foreground!==true||cuaActive()!==true)return
      const now=performance.now()
      while(inputTimes.length&&now-inputTimes[0]>=1000)inputTimes.shift()
      if(inputTimes.length>=24)return
      inputTimes.push(now)
      child.stdin.write(message.line+'\n')
    }
    function key(){
      if(!live()||!child||keyTimer)return
      const wait=lastKey+1000-performance.now()
      if(wait>0){keyTimer=setTimeout(()=>{keyTimer=null;key()},Math.ceil(wait)).unref();return}
      lastKey=performance.now();stats.keyRequests++;command('key')
    }
    function slow(){
      if(performance.now()-lastSlow<1000)return
      lastSlow=performance.now();stats.slowSignals++;command('slow')
    }
    function publish(frame,meta){
      if(!live()||snapshotSent)return
      const time=performance.now()
      if(time-windowAt>=1000){frames=bytes=0;windowAt=time}
      // Allow short native scheduling bursts. Keep the rate and byte guard independent.
      bytes+=frame.length
      if(++frames>16||bytes>2*maxPreviewFrame)return failed()
      stats.encodedFrames++;stats.encodedBytes+=frame.length
      if(previous!==undefined&&((previous+1)>>>0)!==meta.seq){stats.sequenceGaps++;needKey=true}
      previous=meta.seq
      if(ws.readyState!==WebSocket.OPEN)return lost()
      if(sending||ws.bufferedAmount>65536){
        stats.dropped.congestion++;needKey=true;slow()
        // Never force an IDR while a write still owns the sole send slot.
        if(!sending)key()
        return
      }
      if(needKey&&!meta.key){stats.dropped.waitingKey++;key();return}
      if(meta.key){clearTimeout(deadline);clearTimeout(keyTimer);keyTimer=null;needKey=false}
      if(!stream.viewers)snapshotSent=true
      sending=true;sendTimeout=setTimeout(failed,5000).unref()
      const started=performance.now(),length=frame.length,isKey=meta.key
      ws.send(frame,{binary:true,compress:false},error=>{
        clearTimeout(sendTimeout);sending=false
        if(error)return lost()
        if(!live())return
        stats.frames++;stats.bytes+=length
        if(isKey)stats.keyframes++
        const elapsed=performance.now()-started
        stats.maxSendMs=Math.max(stats.maxSendMs,Math.round(elapsed))
        if(elapsed>500)slow()
        if(needKey)key()
      })
    }
    ws.on('error',lost);ws.once('close',lost)
    ws.once('open',()=>{
      if(!live())return lost()
      ws.send(JSON.stringify({ticket}));ticket=null
      heartbeat(ws)
    })
    ws.on('message',(raw,binary)=>{
      if(!live())return lost()
      try{
        if(binary)throw Error()
        const message=JSON.parse(raw.toString())
        if(ready){
          if(message.op==='slow')slow()
          if(message.op==='size'&&[640,960,1280,1600,1920].includes(message.edge))command('size '+message.edge)
          if(message.op==='input')input(message)
          return
        }
        if(message.ready!==true)throw Error()
        ready=true;clearTimeout(deadline);deadline=setTimeout(failed,10000).unref()
        audience(stream.viewers)
        if(!live())return
        child=launch(join(dirname(process.execPath),'CloudWorkPreview.exe'),[],
          {windowsHide:true,shell:false,stdio:['pipe','pipe','ignore']})
        child.on('error',failed);child.once('exit',failed)
        child.stdin.on('error',failed);child.stdout.on('error',failed);child.stdout.once('end',failed)
        const read=frameReader(publish)
        child.stdout.on('data',chunk=>{
          if(!live())return
          try{read(chunk)}catch{failed()}
        })
        command([640,960,1280,1600,1920].includes(message.edge)?'start '+message.edge:'start')
      }catch{failed()}
    })
  }
  function refresh(){
    if(!active())return revoke()
    if(allowed)return
    allowed=true;report({previewAllowed:true});status()
  }
  function receive(message){
    if(!allowed)return
    if(!active())return revoke()
    try{
      const {op,ticket,viewers}=message
      if(op==='stop'){stop();status();return}
      if(op==='key'){current?.key();return}
      const single=message.snapshot===true&&viewers===0
      if(!single&&(!Number.isInteger(viewers)||viewers<1||viewers>4||message.snapshot!==undefined))return fail()
      if(op==='viewers'){current?.audience(viewers);return}
      if(op!=='start'||typeof ticket!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(ticket))return fail()
      begin(ticket,viewers)
    }catch{fail()}
  }
  socket.once('close',()=>{supported=allowed=false;stop();status()})
  function diagnostics(){
    const s=current?.stats
    return s?{...s,dropped:{...s.dropped}}:null
  }
  return {refresh,receive,diagnostics,check(){if(allowed&&!active())revoke()},
    paired(enabled){supported=enabled&&url.protocol==='wss:';status();refresh()}}
}
