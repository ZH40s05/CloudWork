// The parent detaches this element when the tab, connection or grant changes.
function renderMetrics(box,d,tab){
  box.className='metrics'
  const el=(tag,cls,text)=>node(tag,cls,text), dim=text=>el('small','',text)
  if(!d.online||d.paused||!d.monitor){
    box.append(el('p','mt-empty',!d.online?'设备已离线，当前没有实时数据。':d.paused?'已暂停，停止采集并清空趋势。':!d.access?.master||!d.access.ssh?'请在主机上确认连接授权。':'此设备未提供监控数据，请升级 Windows 客户端至 0.4.0。'));return
  }
  const toolbar=el('div','mt-tools'),stamp=dim('正在同步…'),content=el('div','mt-body')
  toolbar.append(stamp);box.append(toolbar,content)
  let range=preference('range-'+tab,5,[1,5,15]),data=d.monitor,timer,busy=false,processes=false,received=Date.now(),failed=false
  const num=Number.isFinite,fmt=n=>num(n)?String(Math.round(n*10)/10):'—',pct=n=>num(n)?fmt(n)+'%':'—'
  function bytes(n){
    if(!num(n))return '—'
    const i=Math.min(4,Math.floor(Math.log2(Math.max(1,n))/10))
    return fmt(n/1024**i)+' '+['B','KiB','MiB','GiB','TiB'][i]
  }
  const speed=n=>num(n)?bytes(n)+'/s':'—',ms=n=>num(n)?fmt(n)+' ms':'—'
  const ratio=(x,total)=>num(x)&&total>0?100*x/total:null
  function section(name,items){
    const list=el('dl','mt-list')
    for(const [key,value] of items)list.append(el('dt','',key),el('dd','',value??'—'))
    content.append(el('h3','',name),list)
  }
  function plot(grid,name,points,format,unitMax=0){
    const tile=el('div','mt-tile'),top=el('div','mt-top'),latest=points.at(-1)?.[1]
    top.append(dim(name),el('strong','',format(latest)));tile.append(top);grid.append(tile)
    const valid=points.filter(p=>num(p[1]))
    if(!valid.length){tile.append(el('div','mt-missing','暂无采样'));return}
    const high=unitMax||Math.max(1,...valid.map(p=>p[1])),end=points.at(-1)[0],span=range*60000
    const svg=(tag,attrs)=>{const s=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const k in attrs)s.setAttribute(k,attrs[k]);return s}
    const chart=svg('svg',{viewBox:'0 0 320 82',preserveAspectRatio:'none','aria-hidden':true})
    let path='',last=null,x,y
    for(const [at,n] of points){
      if(!num(n)){last=null;continue}
      x=2+316*(1-(end-at)/span);y=78-74*Math.min(1,n/high)
      path+=(last===null||at-last>15000?'M':'L')+x.toFixed(2)+' '+y.toFixed(2);last=at
    }
    chart.append(svg('path',{d:path,fill:'none',stroke:'currentColor','stroke-width':2,'vector-effect':'non-scaling-stroke'}),svg('circle',{cx:x,cy:y,r:2.6,fill:'currentColor'}))
    tile.append(chart,dim('近 '+range+' 分钟 · 峰值 '+format(Math.max(...valid.map(p=>p[1])))))
  }
  function draw(){
    const age=num(data.ageMs)?data.ageMs+Date.now()-received:null
    stamp.textContent=failed?'同步失败，正在重试':!num(age)?'等待主机采样':age>15000?'数据已过期':Math.floor(age/1000)+' 秒前采样'
    stamp.classList.toggle('mt-warn',failed||age>15000)
    const info=data.info||{},s=data.sample||{},history=data.history?.length?data.history:s.at?[s]:[]
    const end=history.at(-1)?.at||0,rows=history.filter(r=>r.at>=end-range*60000)
    content.replaceChildren()
    const grid=el('div','mt-grid')
    const chart=(label,key,format=speed,max=0)=>plot(grid,label,rows.map(r=>[r.at,typeof key==='function'?key(r):r[key]]),format,max)
    if(tab==='overview'){
      const load=[['CPU',pct(s.cpu)],['内存',pct(ratio(s.memUsed,s.memTotal))],['磁盘',pct(ratio(s.diskUsed,s.diskTotal))],['往返延迟',ms(data.rttMs)]]
      const strip=el('div','mt-strip');for(const [k,v] of load){const cell=el('div');cell.append(dim(k),el('strong','',v));strip.append(cell)}content.append(strip)
      const duration=num(s.uptime)?Math.floor(s.uptime/86400)+' 天 '+Math.floor(s.uptime%86400/3600)+' 小时 '+Math.floor(s.uptime%3600/60)+' 分钟':'—'
      section('系统与硬件',[['系统',[info.os,info.arch].filter(Boolean).join(' · ')||'—'],['运行时间',duration],['处理器',info.cpu],['核心 / 线程',fmt(info.cores)+' / '+fmt(info.threads)],['物理内存',bytes(s.memUsed)+' / '+bytes(s.memTotal)],...(info.gpus||[]).map(g=>['显卡',g.name+(g.vram?' · '+bytes(g.vram):'')]),...(info.displays||[]).map(m=>['显示器',fmt(m.width)+' × '+fmt(m.height)+(m.scale?' · '+pct(m.scale):'')]),...(num(info.battery)?[['电池',pct(info.battery)+(info.charging?' · 正在充电':'')]]:[])])
      section('存储空间',info.disks?.length?info.disks.map(x=>[x.name,bytes(x.free)+' 可用 / '+bytes(x.total)]):[['总容量',bytes(s.diskTotal)]])
      section('当前连接',[['本机地址',info.localAddress],['Hub 地址',info.remoteAddress],['接收 / 发送',speed(s.cwRx)+' / '+speed(s.cwTx)]])
    }else if(tab==='network'){
      content.append(grid);chart('主机下载','rx');chart('主机上传','tx');chart('CloudWork 接收','cwRx');chart('CloudWork 发送','cwTx');chart('Hub 往返延迟','rttMs',ms)
      section('连接路径',[['本机地址',info.localAddress],['Hub 地址',info.remoteAddress],['当前往返',ms(data.rttMs)]])
      for(const card of info.interfaces||[]){
        const rate=s.interfaces?.find(n=>n.name===card.name)
        section(card.name||'网络接口',[['状态',[card.up==null?'未知':card.up?'已连接':'已断开',card.type,card.speed?fmt(card.speed)+' Mbps':null].filter(Boolean).join(' · ')],['IP 地址',card.addresses?.join('  /  ')||'—'],['接收 / 发送',speed(rate?.rx)+' / '+speed(rate?.tx)]])
      }
      content.append(dim('主机流量汇总各接口，VPN 与虚拟网卡可能重复计数。CloudWork 仅统计本次连接。'))
    }else{
      content.append(grid);chart('CPU','cpu',pct,100);chart('内存',r=>ratio(r.memUsed,r.memTotal),pct,100);chart('磁盘读取','read');chart('磁盘写入','write');chart('GPU','gpu',pct,100);chart('磁盘空间',r=>ratio(r.diskUsed,r.diskTotal),pct,100)
      if(processes){
        const table=el('table'),body=el('tbody'),head=table.createTHead().insertRow()
        for(const name of ['进程','PID','CPU','内存'])head.append(el('th','',name))
        for(const proc of data.processes||[]){const row=body.insertRow();for(const v of [proc.name,proc.pid,pct(proc.cpu),bytes(proc.mem)])row.insertCell().textContent=v??'—'}
        table.append(body);content.append(el('h3','','高占用进程'),body.rows.length?table:dim('等待进程快照；不支持的设备可能不返回数据。'))
      }
    }
  }
  async function poll(){
    if(!box.isConnected||document.hidden||busy)return
    busy=true;clearTimeout(timer)
    const requested=processes
    try{const reply=await api('monitor',{id:d.id,processes:requested});if(!box.isConnected)return;data=reply;received=Date.now();failed=false}
    catch{failed=true}
    finally{busy=false;if(box.isConnected&&!document.hidden){draw();timer=setTimeout(poll,requested!==processes?0:2000)}}
  }
  if(tab!=='overview'){
    const group=el('div','mt-switch')
    for(const n of [1,5,15]){const button=btn(n+' 分钟',()=>{range=n;remember('range-'+tab,n);for(const item of group.children)item.setAttribute('aria-pressed',String(item===button));draw()});button.setAttribute('aria-pressed',String(n===range));group.append(button)}
    toolbar.append(group)
  }
  if(tab==='performance'){
    const toggle=btn('查看进程',()=>{processes=!processes;toggle.textContent=processes?'收起进程':'查看进程';toggle.setAttribute('aria-pressed',String(processes));data.processes=[];draw();poll()});toolbar.append(toggle)
  }
  function visibility(){clearTimeout(timer);if(!document.hidden)poll()}
  const observer=new MutationObserver(()=>{if(!box.isConnected){observer.disconnect();clearTimeout(timer);document.removeEventListener('visibilitychange',visibility)}})
  observer.observe(document.querySelector('#detail'),{childList:true})
  document.addEventListener('visibilitychange',visibility);draw();poll()
}
