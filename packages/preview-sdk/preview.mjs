import {parseFrame} from "../protocol/preview.mjs"

// A dedicated canvas belongs to this subscription until close(). No shared credentials or frame cache.
export function openPreview({canvas,url,ticket,onError,onState,connectSocket=url=>new WebSocket(url)}={}){
  let ws,ctx,decoder,codec,width,height,seq,ts,state,timer,retry
  let ready=false,closed=false,pts=0,lag=0,outstanding=0,lastArrival=0,lastRequest=-Infinity
  function notify(callback,value){try{callback?.(value)}catch{ /* Consumer callbacks cannot interrupt cleanup. */ }}
  function setState(next){
    if(next!==state){state=next;notify(onState,next)}
  }
  function clear(){
    // Reset the bitmap even if a previous consumer left a transform or clipping region.
    if(ctx)try{canvas.width=canvas.width}catch{}
  }
  function releaseDecoder(){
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
    if(closed||state!=='waiting')return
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
    if(state==='waiting')return
    deadline('未收到可解码的画面，请检查设备状态。')
    clear();setState('waiting')
    if(closed)return
    if(deferRequest)retry=setTimeout(requestKey,2000)
    else requestKey()
  }
  function avcCodec(bytes){
    // Annex B has 00 00 01 or 00 00 00 01 before each NAL. Read profile, constraints and level from SPS.
    for(let i=2;i+4<bytes.length;i++){
      if(bytes[i]!==1||bytes[i-1]||bytes[i-2]||(bytes[i+1]&31)!==7)continue
      return 'avc1.'+[bytes[i+2],bytes[i+3],bytes[i+4]].map(v=>v.toString(16).padStart(2,'0')).join('')
    }
    throw Error('SPS')
  }
  function configure(frame,profile){
    releaseDecoder()
    codec=profile;width=frame.width;height=frame.height
    const current=decoder=new VideoDecoder({
      output(image){
        try{
          if(closed||decoder!==current)return
          outstanding--
          // decodeQueueSize does not include frames already submitted to the hardware decoder.
          if(pts-image.timestamp>500000)return
          if(canvas.width!==width||canvas.height!==height){canvas.width=width;canvas.height=height}
          ctx.drawImage(image,0,0,width,height)
          clearTimeout(timer);clearTimeout(retry);setState('playing')
        }catch{finish('无法显示预览画面。')}
        finally{image.close()}
      },
      error(){if(current===decoder)finish('浏览器无法解码此 H.264 画面。')}
    })
    // No description: WebCodecs expects Annex B with in-band SPS and PPS.
    current.configure({codec,codedWidth:width,codedHeight:height,optimizeForLatency:true})
  }
  function receive(frame){
    const now=performance.now()
    // Sequence and capture clock wrap independently at 2^32. Compare elapsed time, never wall clocks.
    const delta=ts===undefined?0:(frame.timestamp-ts)>>>0
    if(decoder){
      lag=Math.max(0,lag+now-lastArrival-delta)
      if(frame.seq!==((seq+1)>>>0)||frame.width!==width||frame.height!==height||
          decoder.decodeQueueSize>=3||outstanding>=6||lag>500||delta>0x7fffffff)waitForKey(frame.key)
    }
    if(closed)return
    if(frame.key){
      const profile=avcCodec(frame.data)
      if(!decoder||codec!==profile)configure(frame,profile)
    }
    if(!decoder)return // Never feed deltas across a broken prediction chain.
    pts+=ts===undefined?1:Math.max(1,delta)*1000
    seq=frame.seq;ts=frame.timestamp;lastArrival=now
    outstanding++
    decoder.decode(new EncodedVideoChunk({type:frame.key?'key':'delta',timestamp:pts,data:frame.data}))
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
