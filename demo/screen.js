function previewIssue(d){
  if(!d.online)return '设备离线'
  if(d.paused||!d.access?.master)return '设备已暂停'
  return ''
}
// A local canvas substitutes for the desktop stream and never executes input.
function subscribeScreen(id,canvas,state,end,control=false,edge=640,cover){
  const d=demoHosts.find(row=>row.id===id),ctx=canvas.getContext('2d')
  let timer,closed=false,cursor,example='',paused=false,percent=42
  function paint(){
    const w=1280,h=720
    ctx.setTransform(canvas.width/w,0,0,canvas.height/h,0,0)
    const bg=ctx.createLinearGradient(0,0,w,h)
    bg.addColorStop(0,['#164c8b','#393778','#006860','#873d66'][d.i%4]);bg.addColorStop(1,'#091326')
    ctx.fillStyle=bg;ctx.fillRect(0,0,w,h)
    const text=(str,x,y,size,color='#fff')=>{ctx.fillStyle=color;ctx.font=size+'px sans-serif';ctx.fillText(str,x,y)}
    const rect=(x,y,width,height,color)=>{ctx.fillStyle=color;ctx.beginPath();ctx.roundRect(x,y,width,height,14);ctx.fill()}
    text('CloudWork   /   模拟桌面',50,60,24);text(new Date().toLocaleTimeString(),1070,60,24)
    rect(155,126,970,474,'#111c31');text(d.name,210,210,46)
    text(['工作区同步','构建项目','设备测试','导出设计稿'][d.i%4],210,288,28,'#b3ccff')
    text(percent+'%',980,288,28);rect(210,318,860,20,'#263856');rect(210,318,8.6*percent,20,'#71c6ff')
    rect(210,393,200,62,control?'#2264d9':'#344666');text(paused?'继续任务':'暂停任务',253,433,27)
    text(control?'点击按钮或试着输入文字':'只读演示 · 完整控制模式可体验接管',444,433,25,'#c9d9f5')
    text(example,210,540,25,'#bce6ff');text('仅限浏览器模拟 · 不会操作真实电脑',50,677,23,'#bacde5')
    if(cursor){ctx.fillStyle='#ffb563';ctx.beginPath();ctx.arc(...cursor,10,0,Math.PI*2);ctx.fill()}
  }
  function size(next){canvas.width=next;canvas.height=Math.round(next*9/16);paint();state('size',{width:canvas.width,height:canvas.height})}
  function close(){closed=true;clearInterval(timer)}
  close.resize=size
  close.input=line=>{
    if(!control||closed)return false
    const [op,...args]=line.split(' ')
    if(op==='text')example=(example+new TextDecoder().decode(Uint8Array.from(atob(args[0]),c=>c.charCodeAt(0)))).slice(-26)
    else if(op==='key')example=args[0]==='8'?example.slice(0,-1):''
    else{
      const [x,y]=(op==='touch'?args.slice(1):op==='drag'?args.slice(2):args).map(Number)
      cursor=[x*1280/65535,y*720/65535]
      if((op==='click'||op==='touch'&&args[0]==='2')&&cursor[0]>=210&&cursor[0]<=410&&cursor[1]>=393&&cursor[1]<=455)paused=!paused
    }
    paint();return true
  }
  queueMicrotask(()=>{
    if(closed)return
    size(edge);state('playing',0)
    if(!cover&&!closed)timer=setInterval(()=>{if(!paused)percent=percent%100+1;paint()},1000)
  })
  return close
}
