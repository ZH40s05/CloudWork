function previewIssue(d){
  if(!d.online)return '设备离线'
  if(d.paused||!d.access?.master)return '设备已暂停'
  if(!d.preview?.supported)return '此连接不支持预览'
  if(!d.preview.allowed)return '画面暂不可用，请检查连接或客户端版本'
  if(!window.isSecureContext||!window.VideoDecoder)return '请使用支持 WebCodecs 的安全浏览器'
  return ''
}
// A cancelled ticket request must never open a late socket.
function subscribeScreen(id,canvas,state,end,control=false,edge=640,cover){
  let cancelled=false,viewer,socket
  const close=()=>{cancelled=true;viewer?.close()}
  close.input=line=>{
    if(cancelled||!control||socket?.readyState!==1||socket.bufferedAmount>512)return false
    socket.send(JSON.stringify({op:'input',line}));return true
  }
  close.resize=next=>{
    if(cancelled||edge===next||socket?.readyState!==1)return
    socket.send(JSON.stringify({op:'size',edge:next}));edge=next
  }
  api('api/v1/preview/tickets',control?{id,control:true,edge}:{id,edge,cover}).then(({ticket,age=0})=>{
    if(cancelled)return
    const url=(location.protocol==='https:'?'wss://':'ws://')+location.host+'/api/v1/preview'
    viewer=startViewer({canvas,url,ticket,singleFrame:!!cover,retainFrame:!cover,stableSurface:!cover,
      onPressure(){if(!cancelled&&!cover)state('pressure')},
      onSize(size){if(!cancelled&&!cover)state('size',size)},connectSocket:href=>socket=new WebSocket(href),onState(s){
      if(cancelled)return
      if(s==='closed')queueMicrotask(()=>{if(!cancelled)end('连接已结束')})
      else state(s,age)
    },onError:e=>{if(!cancelled)end(e.message)}})
  }).catch(e=>{if(!cancelled)end(e.message)})
  return close
}
// The canvas uses object-fit:contain. Never map letterboxing onto desktop edges.
function screenPoint(canvas,e){
  const r=canvas.getBoundingClientRect(),scale=Math.min(r.width/canvas.width,r.height/canvas.height)
  const w=canvas.width*scale,h=canvas.height*scale
  const x=(e.clientX-r.left-(r.width-w)/2)/w,y=(e.clientY-r.top-(r.height-h)/2)/h
  if(!(x>=0&&x<=1&&y>=0&&y<=1))return null
  return Math.round(x*65535)+' '+Math.round(y*65535)
}
function textLine(value){
  if(!value||/[\u0000-\u001f\u007f-\u009f]/u.test(value))return
  const bytes=new TextEncoder().encode(value)
  if(bytes.length<=90)return 'text '+btoa(String.fromCharCode(...bytes))
}
function bindDesktop(canvas,enabled,send,touchAllowed=()=>true){
  let down,first,timer,lastWheel=0
  let finger,pulse
  function endFinger(point){
    if(!finger)return
    clearTimeout(pulse);finger=null
    send(point?'touch 2 '+point:'touch 3 0 0')
  }
  function updateFinger(){
    if(!finger)return
    if(!enabled())return endFinger()
    send('touch 1 '+finger.point);finger.time=performance.now()
    clearTimeout(pulse);pulse=setTimeout(updateFinger,250)
  }
  function reset(){endFinger();clearTimeout(timer);down=first=null}
  function flush(){if(first)send('click '+first.point);reset()}
  canvas.oncontextmenu=e=>e.preventDefault()
  canvas.onpointerdown=e=>{
    if(!enabled()||!e.isPrimary||![0,2].includes(e.button))return
    const point=screenPoint(canvas,e);if(!point)return
    e.preventDefault();canvas.focus({preventScroll:true});canvas.setPointerCapture(e.pointerId)
    if(e.pointerType==='touch'){
      flush()
      if(!touchAllowed())return
      if(send('touch 0 '+point)){
        finger={id:e.pointerId,point,time:performance.now()}
        pulse=setTimeout(updateFinger,250)
      }
      return
    }
    down={point,x:e.clientX,y:e.clientY,button:e.button,id:e.pointerId}
  }
  canvas.onpointermove=e=>{
    if(!finger||finger.id!==e.pointerId)return
    e.preventDefault()
    const point=screenPoint(canvas,e);if(!point||!enabled())return endFinger()
    finger.point=point
    if(performance.now()-finger.time>=65)updateFinger()
  }
  canvas.onlostpointercapture=e=>{if(finger?.id===e.pointerId)endFinger()}
  canvas.onpointercancel=e=>{if(finger?.id===e.pointerId||down?.id===e.pointerId)reset()}
  canvas.onpointerup=e=>{
    if(finger?.id===e.pointerId)return endFinger(enabled()?screenPoint(canvas,e):null)
    if(!enabled()||!down||down.id!==e.pointerId)return
    const a=down,b=screenPoint(canvas,e);down=null;if(!b)return
    const distance=p=>Math.hypot(e.clientX-p.x,e.clientY-p.y)
    if(a.button===2){flush();send('right '+b)}
    else if(distance(a)>4){flush();send('drag '+a.point+' '+b)}
    else if(first&&distance(first)<6){reset();send('double '+b)}
    else{flush();first=a;timer=setTimeout(flush,235)}
  }
  canvas.addEventListener('wheel',e=>{
    const p=screenPoint(canvas,e);if(!enabled()||!p||!e.deltaY||e.ctrlKey)return
    e.preventDefault();if(performance.now()-lastWheel<80)return
    lastWheel=performance.now();send('scroll '+p+' '+(e.deltaY>0?-1:1))
  },{passive:false})
  canvas.onkeydown=e=>{
    if(!enabled()||e.key==='Escape'||e.metaKey||e.isComposing)return
    e.preventDefault();e.stopPropagation()
    if(e.repeat)return
    const mods=Number(e.ctrlKey)+2*Number(e.altKey)+4*Number(e.shiftKey),vk=e.keyCode
    if(!e.ctrlKey&&!e.altKey&&[...e.key].length===1){flush();send(textLine(e.key));return}
    if(vk<8||vk>222||[16,17,18,91,92,160,161,162,163,164,165].includes(vk)||(mods&3)===3&&[35,46].includes(vk))return
    flush();send('key '+vk+' '+mods)
  }
  return reset
}
// Apply pressure only to the automatic tier of this subscription. The Hub still
// honors larger requests from other viewers sharing the same native encoder.
function adaptivePreviewEdge(resize){
  let ceiling=1920,last=-Infinity,timer
  function reset(){clearTimeout(timer);ceiling=1920;last=-Infinity}
  function pressure(){
    const now=performance.now()
    if(ceiling>960&&now-last<=5000){
      ceiling=960
      resize()
    }
    last=now
    if(ceiling<1920){
      clearTimeout(timer)
      timer=setTimeout(()=>{reset();resize()},20000)
    }
  }
  return {pressure,reset,limit:edge=>Math.min(edge,ceiling)}
}
function renderPreview(d){
  if(el('.pv-dialog[open]'))return
  const group=node('div','pv'),bar=node('div','pv-tools'),stage=node('div','pv-stage'),label=node('span','pv-status')
  const hint=node('div','pv-hint'),text=node('span'),canvas=node('canvas')
  let issue=previewIssue(d)
  const modal=node('dialog','pv-dialog'),help=node('small','pv-help'),entry=node('div','pv-entry')
  modal.setAttribute('aria-label',d.name+' · 桌面');canvas.setAttribute('aria-label',d.name+' 的桌面')
  label.setAttribute('role','status');hint.append(icon('device'),text);stage.append(canvas,hint)
  group.append(bar,stage,entry,help);modal.append(group);document.body.append(modal)
  let close,control=false,playing=false,recovering=false,times=[]
  const enabled=()=>control&&playing&&!recovering&&group.isConnected&&document.hasFocus()&&!document.hidden
  const input=node('input');input.placeholder='输入文字后按回车提交（最多 90 个 UTF-8 字节）';input.autocomplete='off'
  input.setAttribute('aria-label','发送文本到远端')
  const reset=bindDesktop(canvas,enabled,send,()=>{
    if(d.preview?.touch)return true
    help.textContent='此设备需更新 Windows 客户端才能使用原生触摸';return false
  })
  function send(line){
    if(!enabled()||!line)return false
    const now=performance.now();times=times.filter(t=>now-t<1000)
    if(times.length>=20||!close?.input(line)){help.textContent='连接忙，操作未发送';return false}
    times.push(now);return true
  }
  function submit(){
    const line=textLine(input.value)
    if(!line){help.textContent='请输入单行文字，最多 90 个 UTF-8 字节';return}
    if(send(line)){help.textContent='已提交文本，尚未确认远端执行结果';canvas.focus({preventScroll:true})}
  }
  input.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();submit()}}
  const count=node('small','','0 / 90 字节')
  input.oninput=()=>{
    const size=new TextEncoder().encode(input.value).length
    count.textContent=size+' / 90 字节';count.classList.toggle('danger',size>90)
  }
  entry.append(input,count,btn('提交',submit))
  const toggle=btn('观看',()=>close?stop('已停止本次观看'):start(false))
  const take=btn('接管',()=>start(!control),'primary')
  const dismiss=btn('关闭',()=>modal.close())
  const resolution=node('small','pv-resolution')
  const quality=node('select','pv-quality');quality.setAttribute('aria-label','画面清晰度')
  for(const [value,title] of [[0,'自动'],[1920,'高清 · 1920'],[1600,'清晰 · 1600'],[1280,'标准 · 1280'],[960,'省流 · 960']])quality.add(new Option(title,String(value)))
  const qualityKey=d.temporary?'quality-guest':'quality-'+d.id
  restoreSelect(quality,qualityKey)
  const adaptation=adaptivePreviewEdge(resize)
  let autoEdge
  function targetEdge(){
    if(+quality.value){autoEdge=undefined;return +quality.value}
    const pixels=Math.max(stage.clientWidth,stage.clientHeight)*(devicePixelRatio||1)
    // Keep the current tier across fractional zoom and small toolbar/layout changes.
    if(autoEdge===1920&&pixels>=1536||autoEdge===1600&&pixels>=1216&&pixels<=1664||autoEdge===1280&&pixels<=1344)return adaptation.limit(autoEdge)
    autoEdge=pixels>1600?1920:pixels>1280?1600:1280
    return adaptation.limit(autoEdge)
  }
  let timer
  function fit(){
    if(!playing||!canvas.width||!canvas.height)return
    stage.style.setProperty('--screen-ratio',canvas.width+' / '+canvas.height)
    const scale=Math.min(stage.clientWidth/canvas.width,stage.clientHeight/canvas.height)
    canvas.style.width=canvas.width*scale+'px';canvas.style.height=canvas.height*scale+'px'
  }
  function resize(){
    fit();clearTimeout(timer)
    timer=setTimeout(()=>{if(playing)close?.resize(targetEdge())},350)
  }
  const observer=new ResizeObserver(resize);observer.observe(stage)
  quality.onchange=()=>{adaptation.reset();remember(qualityKey,quality.value);resize()};window.addEventListener('resize',resize)
  modal.onclose=()=>{stop();observer.disconnect();clearTimeout(timer);window.removeEventListener('resize',resize);modal.remove()}
  modal.sync=current=>{
    if(current?.id!==d.id){modal.close();return}
    if(current.preview?.allowed===d.preview?.allowed&&current.preview?.control===d.preview?.control&&current.preview?.touch===d.preview?.touch&&previewIssue(current)===issue)return
    d=current;issue=previewIssue(d);stop(issue||'可开始观看')
  }
  const full=btn('全屏',async()=>{
    try{if(document.fullscreenElement===group)await document.exitFullscreen();else await group.requestFullscreen()}
    catch{help.textContent='浏览器未允许全屏，请调整窗口大小'}
  })
  full.hidden=!document.fullscreenEnabled;bar.append(node('strong','truncate',d.name),label,resolution,quality,toggle,take,full,dismiss)
  group.onfullscreenchange=()=>{full.textContent=document.fullscreenElement===group?'退出全屏':'全屏'}
  function display(message){
    playing=!message;canvas.hidden=!playing;hint.hidden=playing;text.textContent=message
    if(!playing)reset()
    recovering=false
    group.classList.toggle('driving',control&&playing);canvas.tabIndex=control&&playing?0:-1
    label.textContent=control?'接管中':playing?'观看中':'主屏幕'
    toggle.textContent=close?'停止观看':'观看';toggle.disabled=!!issue
    take.disabled=!d.preview?.control||!playing;take.textContent=control?'退出接管':'接管'
    entry.hidden=!control||!playing;quality.disabled=full.disabled=!!issue
    help.textContent=issue?'':control?'Esc 退出接管':'只读'
    if(playing){resize();if(control&&!entry.contains(document.activeElement))canvas.focus({preventScroll:true})}
    else resolution.textContent=''
  }
  function stop(message='已停止'){
    adaptation.reset()
    clearTimeout(timer);document.removeEventListener('visibilitychange',hide);window.removeEventListener('pagehide',hide);window.removeEventListener('blur',blur)
    close?.();close=null;control=false;input.value='';canvas.width=0;display(message)
  }
  function hide(e){if(e.type==='pagehide'||document.hidden)stop('已暂停')}
  function blur(){if(control)stop('已退出接管')}
  group.addEventListener('keydown',e=>{
    if(control&&e.key==='Escape'){e.stopPropagation();e.preventDefault();start(false)}
  },true)
  function start(drive){
    if(issue||document.hidden||!group.isConnected||drive&&!d.preview.control)return
    stop();control=drive
    document.addEventListener('visibilitychange',hide);window.addEventListener('pagehide',hide);window.addEventListener('blur',blur)
    close=subscribeScreen(d.id,canvas,(state,size)=>{
      if(state==='pressure'&&!+quality.value)adaptation.pressure()
      if(state==='size'){resolution.textContent=size.width+' × '+size.height;fit()}
      if(state==='recovering'){recovering=true;reset();label.textContent='同步中'}
      if(state==='playing'){
        if(playing){recovering=false;label.textContent=control?'接管中':'观看中';fit()}
        else display('')
      }
      if(state==='waiting')display('等待画面…')
    },stop,drive,targetEdge())
    display('正在连接…')
  }
  modal.showModal();display(issue||'可开始观看');if(!issue)start(false)
}

// Only visible cards enter the queue. The Hub can replay a recent cover without capture.
const covers=new Map()
// Decode the bounded first list in parallel before painting the cards. A slow codec must not block the UI.
function prepareCovers(rows){
  return Promise.all(rows.map(d=>{
    const cached=d.preview?.cover
    if(!cached)return
    delete d.preview.cover
    if(previewIssue(d))return
    return new Promise(resolve=>{
      let decoder,finished=false
      function finish(){
        if(finished)return
        finished=true;clearTimeout(timer);try{decoder?.close()}catch{};resolve()
      }
      const timer=setTimeout(finish,160)
      try{
        const frame=startViewer.parseFrame(Uint8Array.from(atob(cached.data),c=>c.charCodeAt(0)))
        decoder=new VideoDecoder({error:finish,output(image){
          try{
            if(finished)return
            const canvas=node('canvas');drawCover(canvas,image,frame.width,frame.height)
            d.bitmap={canvas,at:Date.now()-cached.age}
          }finally{image.close();finish()}
        }})
        decoder.configure({codec:startViewer.avcCodec(frame.data),codedWidth:frame.width,codedHeight:frame.height,optimizeForLatency:true})
        decoder.decode(new EncodedVideoChunk({type:'key',timestamp:0,data:frame.data}))
        decoder.flush?.().catch(finish)
      }catch{finish()}
    })
  }))
}
function drawCover(canvas,frame,width,height){
  const scale=Math.min(1,540/Math.max(width,height))
  canvas.width=Math.round(width*scale);canvas.height=Math.round(height*scale)
  canvas.getContext('2d').drawImage(frame,0,0,canvas.width,canvas.height)
}
function showCover(item,at){
  item.image.hidden=false;item.box.classList.add('ready');item.queued=false;item.due=at+3600000
  item.caption.textContent=new Date(at).toLocaleTimeString('zh-CN',{hour12:false})
}
const intersections=new IntersectionObserver(entries=>{
  for(const {target,isIntersecting} of entries){
    const item=covers.get(target)
    if(!item)continue
    item.visible=isIntersecting
    if(!isIntersecting&&item.close){finishCover(item,'已停止');item.queued=true}
  }
  pumpCovers()
})
function finishCover(item,message){
  item.capture=null
  clearTimeout(item.timer);item.close?.();item.close=null
  item.box.classList.remove('loading')
  item.caption.textContent=message
}
function dropCover(item){
  intersections.unobserve(item.box);finishCover(item,'');item.image.width=0
  item.box.remove();covers.delete(item.box)
  parked.delete(item.id)
}
// Filtered-out and alternate-layout cards retain their canvas, not a subscription.
const parked=new Map()
function parkCovers(all=false){
  for(const item of covers.values()){
    if(!all&&item.box.isConnected&&fleetRows.classList.contains('covers'))continue
    if(item.image.hidden||item.due<=Date.now()){dropCover(item);continue}
    intersections.unobserve(item.box);finishCover(item,item.caption.textContent)
    item.visible=false;item.box.remove();covers.delete(item.box)
    parked.set(item.id,item)
    if(parked.size>64)dropCover(parked.values().next().value)
  }
}
function pruneCovers(rows){
  if(!covers.size&&!parked.size)return
  const allowed=new Set(rows.filter(d=>!previewIssue(d)).map(d=>d.id))
  for(const item of covers.values())if(!allowed.has(item.id)&&!item.issue)dropCover(item)
  for(const item of parked.values())if(!allowed.has(item.id)||item.due<=Date.now())dropCover(item)
}
function syncCovers(rows){
  parkCovers()
  if(document.hidden||!fleetRows.classList.contains('covers'))return
  rows.forEach(({d},i)=>{
    const card=fleetRows.children[i],issue=previewIssue(d)
    let box=card.querySelector('.cover'),item=covers.get(box)
    // Sorting reuses cards by ID. Never leave a cover or an in-flight capture
    // from the previous occupant on the new device's card.
    if(item&&item.id!==d.id){item.issue='设备已变更';dropCover(item);item=null}
    if(!item&&!issue&&parked.has(d.id)){
      item=parked.get(d.id);parked.delete(d.id);box=item.box
      card.lastChild.before(box);covers.set(box,item);intersections.observe(box)
    }
    if(!item){
      box=node('span','cover');const image=d.bitmap?.canvas||node('canvas'),caption=node('span'),reload=icon('refresh')
      reload.classList.add('reload');image.hidden=true;box.append(icon('device'),image,caption,reload);card.lastChild.before(box)
      item={id:d.id,box,image,caption,queued:true};covers.set(box,item);intersections.observe(box)
      if(d.bitmap){showCover(item,d.bitmap.at);delete d.bitmap}
      box.onclick=e=>{
        if(item.issue)return
        e.stopPropagation()
        if(item.close||item.force)return
        item.force=item.queued=true;pumpCovers()
      }
    }
    box.classList.toggle('available',!issue);box.title=issue||'点击更新此设备截图 · 每小时自动更新'
    if(issue){
      finishCover(item,issue);item.image.width=0;item.image.hidden=true;item.queued=false
      box.classList.remove('ready');box.title=''
    }else if(item.issue||(!item.close&&Date.now()>=item.due)){item.queued=true}
    item.issue=issue
    if(item.queued&&item.image.hidden)item.caption.textContent='等待截图'
  })
  pumpCovers()
}
function pumpCovers(){
  const items=[...covers.values()]
  if(document.hidden||fleet.hidden||items.some(c=>c.close))return
  const item=items.find(c=>c.visible&&c.queued&&!c.issue)
  if(!item)return
  item.box.classList.add('loading')
  item.queued=false;item.due=Date.now()+3600000
  if(item.image.hidden)item.caption.textContent='正在截图…'
  const mode=item.force?'refresh':'auto';item.force=false
  const capture=item.capture=Symbol(),scratch=node('canvas')
  const current=()=>item.capture===capture&&covers.get(item.box)===item
  const done=message=>{if(current()){finishCover(item,message);queueMicrotask(pumpCovers)}}
  item.timer=setTimeout(()=>done('截图超时'),10000)
  item.close=subscribeScreen(item.id,scratch,(state,age)=>{
    if(!current()||state!=='playing')return
    drawCover(item.image,scratch,scratch.width,scratch.height)
    showCover(item,Date.now()-age);done(item.caption.textContent)
  },()=>done('截图失败，请刷新'),false,640,mode)
}
// Navigation suspends capture without discarding the already painted card.
function leaveCovers(){
  for(const item of covers.values()){
    if(!item.close)continue
    finishCover(item,item.image.hidden?'等待截图':item.caption.textContent)
    item.queued=true
  }
}
document.addEventListener('visibilitychange',()=>{if(document.hidden)leaveCovers()})
window.addEventListener('pagehide',()=>{for(const item of [...covers.values(),...parked.values()])dropCover(item)})
