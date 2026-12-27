'use strict'
// Executes in a named isolated world. Arguments are structured values, not code.
function pageOp(op,s){
  const clip=(s,n=180)=>String(s??'').replace(/\s+/g,' ').trim().slice(0,n)
  const visible=e=>!!e.getClientRects().length&&getComputedStyle(e).visibility==='visible'
  const label=e=>clip(e.getAttribute('aria-label')||e.labels?.[0]?.innerText||e.innerText||e.alt||e.placeholder||e.title||e.name)
  const disabled=e=>e.matches(':disabled')||!!e.closest('[inert],[aria-disabled=true]')
  const toggle=e=>e.matches('input[type=checkbox],input[type=radio]')
  if(op==='snapshot'){
    const refs=new Map(),prefix=crypto.getRandomValues(new Uint32Array(1))[0].toString(36),elements=[]
    globalThis.cwRefs=refs
    const nodes=document.querySelectorAll('a[href],button,input:not([type=hidden]),textarea,select,summary,[role],[contenteditable=true],[tabindex],[onclick],iframe')
    for(const e of nodes){
      if(!visible(e))continue
      const ref=prefix+'-'+(elements.length+1);refs.set(ref,e)
      elements.push({ref,role:e.getAttribute('role')||e.localName,type:clip(e.type,35)||undefined,name:label(e),
        disabled:disabled(e)||undefined,checked:toggle(e)?e.checked:undefined,
        hasValue:e.matches('input[type=password]')?!!e.value:undefined,
        newTab:e.matches('a[target="_blank" i]')||undefined,
        href:e.localName==='a'?clip(e.href,512):undefined,
        value:e.matches('input:not([type=password]):not([type=file]),textarea,select')?clip(e.value):undefined,
        options:e.localName==='select'?Array.from(e.options).slice(0,50).map(o=>[clip(o.value,60),clip(o.text,60)]):undefined})
      if(elements.length===300)break
    }
    const body=document.body?.innerText||'',offset=s.offset||0
    return {url:location.href.slice(0,2048),title:clip(document.title),visibility:document.visibilityState,text:body.slice(offset,offset+(s.maxChars||12000)),
      offset,totalChars:body.length,elements,elementLimitReached:elements.length===300}
  }
  // A postcondition refers to the original node, never a replacement matching the same selector.
  if(op==='verify'){
    const ok=globalThis.cwVerify?.()===true
    if(ok||s.final)delete globalThis.cwVerify
    return ok
  }
  if(op==='wait')return (!s.text||!!document.body?.innerText.includes(s.text))&&
    (!s.selector||Array.from(document.querySelectorAll(s.selector)).some(visible))
  if(op==='pointer')return globalThis.cwPointer?.()??{error:'页面已改变，请重新读取快照'}
  const e=s.ref?globalThis.cwRefs?.get(s.ref):document.querySelector(s.selector)
  if(s.ref&&!e?.isConnected)return {error:'引用已过期，请重新读取快照'}
  if(!e||!visible(e))return {pending:'未找到可见控件'}
  if(disabled(e))return {pending:'控件已禁用'}
  if(op==='open_link'){
    if(!e.matches('a[href]')||e.hasAttribute('download'))return {error:'请选择有地址的非下载链接'}
    return {href:e.href}
  }
  const expect=(node,match)=>{
    globalThis.cwVerify=()=>node.isConnected&&match()
    return {verify:true}
  }
  if(op==='select'){
    if(!(e instanceof HTMLSelectElement))return {error:'请选择 select 控件'}
    if(!Array.from(e.options).some(o=>!o.matches(':disabled')&&o.value===s.text))return {pending:'未找到可用选项'}
    e.value=s.text
    for(const k of ['input','change'])e.dispatchEvent(new Event(k,{bubbles:true}))
    return expect(e,()=>e.value===s.text&&e.selectedIndex>=0)
  }
  if(['fill','type','press'].includes(op)){
    if(op!=='press'&&(e.readOnly||e.type==='file'))return {error:'控件不可编辑'}
    e.focus({preventScroll:true});if(document.activeElement!==e)return {error:'无法聚焦目标控件'}
    if(op==='press'){
      if(s.key==='Space'&&toggle(e)){
        const wanted=e.type==='radio'||!e.checked
        return expect(e,()=>e.checked===wanted)
      }
      return {}
    }
    if(e.isContentEditable){
      const r=document.createRange();r.selectNodeContents(e);if(op==='type')r.collapse(false)
      getSelection().removeAllRanges();getSelection().addRange(r)
      return {} // The rendered value of a rich-text editor is site-specific.
    }
    if(!(e instanceof HTMLInputElement||e instanceof HTMLTextAreaElement)||toggle(e))return {error:'目标不是文本控件'}
    const wanted=(op==='fill'?'':e.value)+s.text
    if(op==='fill')e.select()
    else if(e.selectionStart!==null)e.setSelectionRange(e.value.length,e.value.length)
    return expect(e,()=>e.value===wanted)
  }
  e.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'})
  const point=()=>{
    if(!e.isConnected||!visible(e)||disabled(e))return {error:'目标已失效，请重新读取快照'}
    const b=e.getBoundingClientRect(),x=(Math.max(0,b.left)+Math.min(innerWidth,b.right))/2,
      y=(Math.max(0,b.top)+Math.min(innerHeight,b.bottom))/2
    return e.contains(document.elementFromPoint(x,y))?{x,y}:{pending:'目标被遮挡，请用截图确认位置'}
  }
  const hit=point()
  if(hit.pending||hit.error)return hit
  const input=e instanceof HTMLLabelElement?e.control:e
  if(op==='check'||op==='uncheck'||op==='click'&&input&&toggle(input)){
    if(!input||!toggle(input))return {error:'需要原生单选框或复选框'}
    if(disabled(input))return {pending:'控件已禁用'}
    if(op==='uncheck'&&input.type==='radio')return {error:'单选框请改选同组的另一项'}
    const wanted=op==='click'?input.type==='radio'||!input.checked:op==='check'
    // Native activation runs the site's handlers (including preventDefault); never force checked.
    if(op==='click'||input.checked!==wanted)e.click()
    return expect(input,()=>input.checked===wanted)
  }
  if(op==='click'&&document.hidden&&e.matches('a[href],button,input[type=submit],input[type=button]')){
    e.click();return {dispatched:true}
  }
  if(op==='scroll')return hit
  // Pin the original element, not its selector, while the viewport settles.
  globalThis.cwPointer=point
  return {...hit,pointer:true}
}
async function pageCommand(name,a,send,openLink){
  async function dom(op,s){
    const {frameTree:{frame}}=await send('Page.getFrameTree')
    const {executionContextId}=await send('Page.createIsolatedWorld',{frameId:frame.id,worldName:'cloudwork-ui-v1'})
    const {result,exceptionDetails}=await send('Runtime.callFunctionOn',{executionContextId,functionDeclaration:pageOp.toString(),
      arguments:[{value:op},{value:s}],returnByValue:true})
    if(exceptionDetails||result.value?.error)throw Error(result.value?.error||'无法读取网页，请检查选择器或重新读取快照')
    return result.value
  }
  if(name==='browser_snapshot')return output(await dom('snapshot',a))
  if(name==='browser_screenshot'){
    const {cssVisualViewport:{clientWidth:width,clientHeight:height}}=await send('Page.getLayoutMetrics')
    const {data}=await send('Page.captureScreenshot',{format:'jpeg',quality:80,captureBeyondViewport:false})
    if(data.length>7*1024*1024)throw Error('截图过大，请缩小窗口')
    return {content:[text({width,height,units:'CSS px'}),{type:'image',data,mimeType:'image/jpeg'}]}
  }
  if(name!=='browser_act')throw Error('未知工具')
  async function key(value){
    const parts=value.split('+'),key=parts.pop(),mods={Alt:1,Ctrl:2,Control:2,Meta:4,Shift:8}
    let modifiers=0
    for(const part of parts){if(!Object.hasOwn(mods,part))throw Error('不支持的修饰键');modifiers|=mods[part]}
    const codes={Backspace:8,Tab:9,Enter:13,Escape:27,Space:32,PageUp:33,PageDown:34,End:35,Home:36,ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40,Delete:46}
    const code=Object.hasOwn(codes,key)?codes[key]:/^[a-z0-9]$/i.test(key)?key.toUpperCase().charCodeAt(0):null
    if(!code)throw Error('不支持的按键')
    const k={key:key==='Space'?' ':key,modifiers,windowsVirtualKeyCode:code,code:key.length>1?key:(code<=57?'Digit':'Key')+key.toUpperCase()}
    const char=key==='Enter'?'\r':key==='Space'?' ':key.length===1&&!modifiers?key:''
    await send('Input.dispatchKeyEvent',{...k,type:'keyDown',text:char})
    await send('Input.dispatchKeyEvent',{...k,type:'keyUp'})
  }
  const deadline=performance.now()+23500
  async function target(s){
    const wait=s.action==='wait',end=Math.min(deadline,performance.now()+(s.timeoutMs||(wait?4000:1500)))
    // Retry only a precondition that explicitly returned pending, never a dispatched action.
    for(;;){
      let result
      try{result=await dom(s.action,s)}catch(e){
        // A wait is a read, so it can cross a document change. Never resend an input event.
        if(!wait||!/Cannot find context|Execution context was destroyed|No frame with given id/i.test(e.message))throw e
      }
      if(result?.pointer)return {...result,end}
      if(wait?result:!result.pending)return result
      const left=end-performance.now()
      if(left>0)await delay(Math.min(85,left))
      if(performance.now()>=end)throw Error(wait?'等待超时':result.pending)
    }
  }
  // Tab activation, debugger infobars and hover styles can move the hit point.
  // Re-read geometry only. Never retry a mouse button or call site handlers twice.
  async function stablePoint(previous,end){
    while(performance.now()<end){
      await delay(Math.min(40,end-performance.now()))
      if(performance.now()>=end)break
      const next=await dom('pointer',{})
      if(!next.pending&&previous.x===next.x&&previous.y===next.y)return next
      previous=next
    }
    throw Error(previous.pending||'目标位置未稳定，请重新读取快照')
  }
  async function verify(){
    // Use the worker clock: timers in a hidden document can be heavily throttled.
    for(const ms of [20,60,150,300]){
      await delay(ms)
      if(await dom('verify',{final:ms===300}))return {status:'verified'}
      if(performance.now()>=deadline)break
    }
    throw Error('控件状态未确认（页面可能拦截、修改或替换了控件），请读取快照')
  }
  async function step(s){
    const {action}=s
    if(action==='wait'){await target(s);return {status:'verified'}}
    const hit=s.ref||s.selector?await target(s):s
    if(action==='open_link')return {status:'opened',tab:await openLink(hit.href)}
    if(action==='press'){await key(s.key);return hit.verify?verify():undefined}
    if(action==='fill'||action==='type'){
      if(!s.text&&action==='fill')await key('Backspace')
      else await send('Input.insertText',{text:s.text})
      return hit.verify?verify():undefined
    }
    if(hit.verify)return verify()
    if(hit.dispatched)return
    if(!['click','double_click','hover','drag','scroll'].includes(action))throw Error('不支持的操作')
    let {x=10,y=10}=hit.pointer?await stablePoint(hit,hit.end):hit
    const mouse=(type,fields)=>send('Input.dispatchMouseEvent',{type,x,y,...fields})
    if(action==='scroll'){await mouse('mouseWheel',{deltaX:s.deltaX||0,deltaY:s.deltaY||0});return}
    await mouse('mouseMoved',{})
    if(action==='hover')return
    if(hit.pointer)({x,y}=await stablePoint({x,y},hit.end))
    if(action==='drag'){
      await mouse('mousePressed',{button:'left',buttons:1,clickCount:1})
      for(let i=1;i<=8;i++)await mouse('mouseMoved',{x:x+(s.toX-x)*i/8,y:y+(s.toY-y)*i/8,button:'left',buttons:1})
      await mouse('mouseReleased',{x:s.toX,y:s.toY,button:'left',buttons:0,clickCount:1});return
    }
    for(let clickCount=1;clickCount<=(action==='click'?1:2);clickCount++){
      await mouse('mousePressed',{button:'left',clickCount,buttons:1})
      await mouse('mouseReleased',{button:'left',clickCount,buttons:0})
    }
  }
  const results=[]
  for(const [i,s] of a.steps.entries()){
    const start=performance.now(),receipt={step:i+1,action:s.action}
    try{
      if(start>=deadline)throw Error('批次超时')
      const result=await step(s)
      results.push({...receipt,status:'dispatched',...result,ms:Math.round(performance.now()-start)})
    }catch(e){
      const error=String(e.message||'操作中断').slice(0,240)
      results.push({...receipt,status:'failed',ms:Math.round(performance.now()-start)})
      return {isError:true,...output({completed:i,failedStep:i+1,results,error:'第 '+(i+1)+' 步：'+error+'；操作可能已生效，请先核对，勿直接重放。'})}
    }
  }
  const response={completed:results.length,results}
  if(a.observe){
    try{response.snapshot=await dom('snapshot',{})}
    catch{response.observationError='页面已变化，重新读取快照，不要重复操作'}
  }
  return output(response)
}
