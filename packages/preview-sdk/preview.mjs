import {parseFrame} from "../protocol/preview.mjs"

function avcCodec(bytes){
  // Annex B has 00 00 01 or 00 00 00 01 before each NAL. Read profile, constraints and level from SPS.
  for(let i=2;i+4<bytes.length;i++){
    if(bytes[i]!==1||bytes[i-1]||bytes[i-2]||(bytes[i+1]&31)!==7)continue
    return 'avc1.'+[bytes[i+2],bytes[i+3],bytes[i+4]].map(v=>v.toString(16).padStart(2,'0')).join('')
  }
  throw Error('SPS')
}

// A dedicated canvas belongs to this subscription until close(). No shared credentials or frame cache.
export function openPreview({canvas,url,ticket,onError,onState,onSize,stableSurface=false,singleFrame=false,retainFrame=false,connectSocket=url=>new WebSocket(url)}={}){
  let ws,ctx,decoder,codec,width,height,seq,ts,state,timer,retry
  let switching=false,ready=false,closed=false,pts=0,lag=0,outstanding=0,lastArrival=0,lastRequest=-Infinity
  function notify(callback,value){try{callback?.(value)}catch{ /* Consumer callbacks cannot interrupt cleanup. */ }}
  function setState(next){
    if(next!==state){state=next;notify(onState,next)}
  }
  function clear(){
    // Reset the bitmap even if a previous consumer left a transform or clipping region.
    if(ctx)try{canvas.width=canvas.width}catch{}
  }
  // The presentation surface outlives decoder changes. Resizing its backing store
  // would discard the composited texture, even when drawImage follows immediately.
  let shownW,shownH,probe,held,holdTimer
  function discardHeld(){
    clearTimeout(holdTimer);held?.close();held=null
  }
  function black(image){
    probe??=new OffscreenCanvas(32,18).getContext('2d',{willReadFrequently:true})
    probe.drawImage(image,0,0,32,18)
    const pixels=probe.getImageData(0,0,32,18).data
    for(let i=0;i<pixels.length;i+=4)if(pixels[i]>8||pixels[i+1]>8||pixels[i+2]>8)return false
    return true
  }
  function present(image){
    const resized=shownW!==width||shownH!==height
    if(stableSurface){
      if(!shownW||Math.abs(canvas.width*height-canvas.height*width)>2*(canvas.width+canvas.height)){
        const scale=1920/Math.max(width,height)
        canvas.width=Math.round(width*scale);canvas.height=Math.round(height*scale)
      }
    }else if(canvas.width!==width||canvas.height!==height){canvas.width=width;canvas.height=height}
    ctx.drawImage(image,0,0,canvas.width,canvas.height)
    shownW=width;shownH=height
    switching=false;clearTimeout(timer);clearTimeout(retry)
    if(resized)notify(onSize,{width,height})
    if(!closed)setState('playing')
  }
  function releaseDecoder(){
    discardHeld()
    const old=decoder;decoder=null;outstanding=0
    try{old?.close()}catch{}
  }
  function finish(message){
    if(closed)return
    closed=true;ticket=null
    clearTimeout(timer);clearTimeout(retry)
    if(ws){
      ws.onopen=ws.onclose=ws.onerror=ws.onmessage=null
      try{ws.close()}catch{}
    }
    releaseDecoder();clear()
    setState('closed')
    if(message)notify(onError,new Error(message))
  }
  function deadline(message){
    clearTimeout(timer);timer=setTimeout(()=>finish(message),12000)
  }
  function requestKey(){
    clearTimeout(retry)
    if(closed||(state!=='waiting'&&state!=='recovering'))return
    const now=performance.now()
    if(now-lastRequest>=1100){
      try{ws.send(JSON.stringify({op:'key'}));lastRequest=now}
      catch{return finish('请求关键帧失败。')}
    }
    // A static desktop might otherwise never produce another frame.
    retry=setTimeout(requestKey,2000)
  }
  function waitForKey(deferRequest=false){
    releaseDecoder();seq=ts=undefined;lag=0
    if(state==='waiting'||state==='recovering')return
    deadline('未收到可解码的画面，请检查设备状态。')
    clearTimeout(retry);switching=false
    if(retainFrame&&state==='playing')setState('recovering')
    else{clear();setState('waiting')}
    if(closed)return
    if(deferRequest)retry=setTimeout(requestKey,2000)
    else requestKey()
  }
  function configure(frame,profile){
    // A complete IDR starts its own prediction chain. Retire only the decoder;
    // leave the last displayed bitmap and the live subscription alone until output.
    if(state==='playing'&&!switching){
      switching=true
      deadline('切换画面超时。')
      retry=setTimeout(()=>waitForKey(),2000)
    }
    releaseDecoder();lag=0;ts=seq=undefined
    codec=profile;width=frame.width;height=frame.height
    const current=decoder=new VideoDecoder({
      output(image){
        try{
          if(closed||decoder!==current)return
          outstanding--
          // decodeQueueSize does not include frames already submitted to the hardware decoder.
          if(pts-image.timestamp>500000)return
          // A capture reset may yield an opaque black IDR. Give its successor
          // one short interval, but still show a genuinely black static desktop.
          if(stableSurface&&shownW&&(width!==shownW||height!==shownH)&&typeof OffscreenCanvas==='function'&&image.clone&&black(image)){
            if(!held){
              held=image.clone()
              holdTimer=setTimeout(()=>{
                try{if(!closed&&decoder===current)present(held)}catch{finish('无法显示预览画面。')}
                finally{discardHeld()}
              },220)
            }
            return
          }
          discardHeld();present(image)
        }catch{finish('无法显示预览画面。')}
        finally{image.close()}
      },
      error(){
        if(current!==decoder)return
        if(switching)return waitForKey()
        finish('浏览器无法解码此 H.264 画面。')
      }
    })
    // No description: WebCodecs expects Annex B with in-band SPS and PPS.
    current.configure({codec,codedWidth:width,codedHeight:height,optimizeForLatency:true})
  }
  function receive(frame){
    if(singleFrame&&seq!==undefined)return
    const now=performance.now()
    // Sequence and capture clock wrap independently at 2^32. Compare elapsed time, never wall clocks.
    const delta=ts===undefined?0:(frame.timestamp-ts)>>>0
    let reset=false
    if(decoder){
      lag=Math.max(0,lag+now-lastArrival-delta)
      reset=frame.seq!==((seq+1)>>>0)||frame.width!==width||frame.height!==height||
          decoder.decodeQueueSize>=3||outstanding>=6||lag>500||delta>0x7fffffff
      if(reset&&!frame.key){waitForKey();return}
    }
    if(frame.key){
      const profile=avcCodec(frame.data)
      if(!decoder||reset||codec!==profile)configure(frame,profile)
    }
    if(!decoder)return // Never feed deltas across a broken prediction chain.
    pts+=ts===undefined?1:Math.max(1,delta)*1000
    seq=frame.seq;ts=frame.timestamp;lastArrival=now
    outstanding++
    const current=decoder
    current.decode(new EncodedVideoChunk({type:frame.key?'key':'delta',timestamp:pts,data:frame.data}))
    if(singleFrame&&!closed){
      clearTimeout(retry)
      current.flush?.().catch(()=>{if(decoder===current)finish('无法解码截图。')})
    }
  }
  function connect(){
    if(closed)return
    try{ctx=canvas.getContext('2d')}catch{}
    if(!ctx)return finish('预览需要独立的二维画布。')
    clear()
    if(!globalThis.isSecureContext)return finish('预览需要 HTTPS 页面或本机回环地址。')
    if(typeof VideoDecoder!=='function'||typeof EncodedVideoChunk!=='function')return finish('此浏览器不支持 WebCodecs，无法预览。')
    let target
    try{target=new URL(url)}catch{}
    const loopback=target&&['127.0.0.1','localhost','[::1]'].includes(target.hostname)
    if(!target||target.host!==location.host||target.protocol!==(location.protocol==='https:'?'wss:':'ws:')||
        (target.protocol==='ws:'&&!loopback)||target.username||target.password||/[?#]/.test(target.href))
      return finish('需要同源的安全预览地址，不能包含凭据或查询参数。')
    if(typeof ticket!=='string'||!ticket||ticket.length>512)return finish('需要有效的预览票。')
    setState('connecting')
    if(closed)return
    deadline('预览连接超时。')
    try{ws=connectSocket(target.href);ws.binaryType='arraybuffer'}
    catch{return finish('无法建立预览连接。')}
    ws.onopen=()=>{
      try{ws.send(JSON.stringify({ticket}))}catch{finish('无法提交预览票。')}
      ticket=null
    }
    ws.onerror=()=>finish('预览连接失败，请检查网络或授权。')
    ws.onclose=()=>finish('预览已断开，请确认设备授权并重新获取预览票。')
    ws.onmessage=({data})=>{
      if(closed)return
      try{
        if(!ready){
          if(typeof data!=='string'||data.length>256||JSON.parse(data)?.ready!==true)return finish('预览握手失败，请重新获取预览票。')
          ready=true;waitForKey(true);return
        }
        if(!(data instanceof ArrayBuffer))return finish('预览数据格式错误。')
        receive(parseFrame(new Uint8Array(data)))
      }catch{finish('画面数据无效或浏览器不支持此编码。')}
    }
  }
  queueMicrotask(connect)
  return {close:()=>finish()}
}
