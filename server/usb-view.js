// Admin-only view. Refreshing the inventory never binds, moves or releases a device.
// One in-memory snapshot for the fleet and per-host views. Never use it to authorize a move.
const usbInterval=5000,usbWarmInterval=30000
let usbSnapshot,usbRequest,usbCheckedAt=-Infinity,usbWriting=false
async function readUsbRows(){
  const {devices}=await api('usb-devices')
  if(!Array.isArray(devices))throw Error('未收到有效的 USB 清单，请确认服务器版本。')
  return devices.map(({id,name,online,paused,temporary,usb,leases})=>({id,name,online,paused,temporary,usb,leases}))
}
function invalidateUsb(){
  usbSnapshot=usbRequest=undefined;usbCheckedAt=-Infinity
}
function scanUsb(){
  if(usbRequest)return usbRequest
  const request=readUsbRows().then(rows=>{
    if(request!==usbRequest)return // A write or permission change superseded this scan.
    return usbSnapshot={rows,key:JSON.stringify(rows),at:Date.now()}
  }).finally(()=>{
    if(request===usbRequest){usbRequest=undefined;usbCheckedAt=Date.now()}
  })
  return usbRequest=request
}
// Reuse the admin page's visibility-aware heartbeat. No timers survive a view change.
function syncUsb(){
  if(document.hidden||dialog.open||busy||saving||usbWriting||usbRequest||el('.pv-dialog[open]'))return
  const panel=el('#usb > div, #detail .pane > div')
  if(Date.now()-usbCheckedAt<(panel?.refreshUsb?usbInterval:usbWarmInterval))return
  if(panel?.refreshUsb)return panel.refreshUsb()
  if(view==='devices')return scanUsb().catch(()=>{}) // Prefetch failures do not interrupt other pages.
}

function renderUsb(box,id=null){
  const current=()=>box.isConnected&&box.firstElementChild===view
  const view=node('div','uv'),head=node('div','uv-row'),stamp=node('small')
  const refreshButton=btn('刷新清单',()=>load())
  refreshButton.prepend(icon('refresh'))
  const title=node(id===null?'h1':'h3','',id===null?'USB 设备':'USB 设备与共享')
  head.append(title,stamp,refreshButton)
  const status=node('div','uv-status'),content=node('div','uv-content')
  status.setAttribute('role','status')
  view.append(head,status,content)
  box.replaceChildren(view)
  box.refreshUsb=load
  let rows=[],pending=null,revision=0,shown='',previousDrivers=new Map()
  const host=key=>rows.find(h=>h.id===key)
  // Keep host-supplied labels from visually reordering the IDs in the confirmation.
  const clean=text=>text.replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g,' ')
  const name=h=>h.id==='server'?'服务器本机':clean(h.name||'未命名主机')+(h.temporary?' · 临时协助':'')+' · '+h.id.slice(0,8)
  const label=key=>host(key)?name(host(key)):key||'未知端点'
  const usable=h=>h.online&&!h.paused&&h.usb?.enabled&&h.usb.lifecycle===1
  const receives=h=>usable(h)&&h.usb.canImport===true
  const devices=h=>Array.isArray(h?.usb?.devices)?h.usb.devices:[]
  const valid=d=>typeof d?.busid==='string'&&/^[A-Za-z0-9_.:-]{1,64}$/.test(d.busid)
  const titleFor=d=>typeof d?.displayName==='string'?clean(d.displayName.slice(0,180)).trim():''
  const desc=d=>titleFor(d)||(typeof d?.raw==='string'&&d.raw.trim()?clean(d.raw.slice(0,220)):'USB 设备')
  const port=d=>'端口 '+d.busid+(titleFor(d)&&typeof d.vidPid==='string'&&/^[a-f0-9]{4}:[a-f0-9]{4}$/i.test(d.vidPid)?' · '+d.vidPid.toUpperCase():'')
  function driverDetails(d){
    const service=v=>typeof v==='string'?clean(v.slice(0,160)).trim():''
    const driver=service(d.driver),names=new Map()
    if(Array.isArray(d.functionDrivers))for(const raw of d.functionDrivers){
      const name=service(raw),key=name.toLowerCase()
      if(name&&!names.has(key))names.set(key,name)
    }
    if(!driver&&!names.size)return
    const details=node('details','uv-driver')
    details.append(node('summary','','查看驱动'))
    if(driver)details.append(node('small','','设备驱动服务：'+driver))
    if(names.size)details.append(node('small','','接口驱动服务：'+[...names.values()].join('、')))
    return details
  }
  const leases=()=>new Map(rows.flatMap(h=>h.leases||[]).map(l=>[l.leaseId,l]))
  function notice(text,problem=false){
    status.classList.toggle('danger',problem);status.textContent=text
  }
  function display(snapshot){
    if(snapshot.key!==shown){
      const next=node('div'),drivers=new Map()
      rows=snapshot.rows
      render(next,drivers)
      content.replaceChildren(...next.children)
      previousDrivers=drivers;shown=snapshot.key;revision++
    }
    if(status.textContent)notice('')
    stamp.textContent='更新于 '+new Date(snapshot.at).toLocaleTimeString()
    content.inert=false
  }
  async function load(){
    if(!current()||pending||usbWriting||document.hidden)return
    const request=pending=scanUsb()
    refreshButton.disabled=true;content.setAttribute('aria-busy','true')
    if(!shown)stamp.textContent='正在读取…'
    try{
      const snapshot=await request
      if(current()&&pending===request&&snapshot&&!dialog.open)display(snapshot)
    }catch(e){
      if(current()&&pending===request&&!dialog.open){
        if(!shown)stamp.textContent='清单不可用'
        notice(e.message,true)
      }
    }finally{
      if(pending===request){
        pending=null;refreshButton.disabled=false;content.setAttribute('aria-busy','false')
      }
    }
  }
  // A new snapshot invalidates open confirmations. Never retry a write with unknown outcome.
  function confirm(title,items,action,run,success){
    const before=revision
    promptFor(title,items,action,async values=>{
      if(!current()||before!==revision||usbWriting)throw Error('清单已变化，请取消后重新核对。')
      // A scan may have started before the dialog opened. Its late result must not undo the write.
      invalidateUsb();pending=null;usbWriting=refreshButton.disabled=content.inert=true
      let failure
      try{await run(values)}catch(e){failure=e}
      finally{usbWriting=refreshButton.disabled=false}
      if(!current())return
      // The dialog can close without waiting for another inventory round-trip.
      void load()
      if(failure)message(failure.unconfirmed?'未收到操作结果，请核对两台电脑上的设备状态。':failure.message)
      else message(success,true)
    },true)
  }
  function move(h,d,targets){
    const select=node('select','uv-target');select.name='target';select.required=true
    select.add(new Option('选择接收主机','',true,true))
    for(const target of targets)select.add(new Option(name(target),target.id))
    const dest=node('label','','接收主机');dest.append(select)
    const details=[node('strong','uv-name',desc(d)),node('p','uv-name','来自 '+name(h)+'　·　'+port(d)),dest]
    details.push(node('p','uv-risk','共享期间，原电脑暂时无法使用此设备。请先保存数据并关闭正在使用它的程序。'))
    if(d.shared!==true){
      const accept=node('label','uv-accept'),input=node('input')
      input.type='checkbox';input.required=d.shared===false;input.name='bind'
      accept.append(input,d.shared===false?'允许临时共享此设备':'如果尚未共享，允许临时共享此设备')
      details.push(accept)
    }
    confirm('共享 USB 设备',details,'确认共享',async({target,bind})=>{
      if(!targets.some(t=>t.id===target))throw Error('请选择有效目标。')
      if(d.shared===false&&bind!=='on')throw Error('请先确认允许临时共享此设备。')
      // USB ports can be reused while the confirmation is on screen.
      const fresh=await readUsbRows(),source=fresh.find(x=>x.id===h.id),to=fresh.find(x=>x.id===target)
      const matches=devices(source).filter(x=>x?.busid===d.busid),item=matches[0]
      if(!current()||!source||!usable(source)||!source.usb.canExport||source.name!==h.name||
         !to||!receives(to)||to.name!==host(target)?.name||matches.length!==1||item.attached||item.error||
         item.raw!==d.raw||item.displayName!==d.displayName||item.vidPid!==d.vidPid||item.shared!==d.shared||source.leases?.some(l=>l.busid===d.busid&&l.source===h.id))
        throw Error('主机或设备状态发生变化，请重新选择。')
      const result=await api('usb-move',{source:h.id,target,busid:d.busid,bind:d.shared!==true&&bind==='on'})
      if(result.state!=='attached')throw Error('未确认目标主机已接收。')
    },'接收主机已连接此设备。')
  }
  function release(l){
    confirm('停止共享 USB 设备',[node('strong','uv-name',label(l.source)+' → '+label(l.target)),
      node('p','','端口 '+l.busid+' · 接收电脑将断开此设备，请先保存数据。')],
      '停止共享',async()=>{
        const result=await api('usb-release',{leaseId:l.leaseId})
        if(result.released!==true)throw Error('尚未确认设备已归还。')
    },'已停止共享。')
  }
  function line(title,meta,action){
    const row=node('div','uv-row'),text=node('div','uv-name')
    text.append(node('strong','',title),node('small','',meta));row.append(text)
    if(action)row.append(action)
    return row
  }
  function render(content,driversByDevice){
    const all=[...leases().values()],active=all.filter(l=>id===null||l.source===id||l.target===id)
    const live=node('div','uv-group'),states={preparing:'正在准备',exported:'等待接收',attached:'已连接',releasing:'正在归还',cleanup_failed:'归还未确认'}
    for(const l of active){
      const d=devices(host(l.source)).find(x=>x?.busid===l.busid)
      const button=btn(l.state==='cleanup_failed'?'重试归还':'停止共享',()=>release(l),'danger');button.disabled=l.state==='releasing'
      live.append(line(label(l.source)+' → '+label(l.target),desc(d)+' · '+l.busid+' · '+(states[l.state]||'状态未知'),button))
      if(l.cleanupError)live.append(node('p','danger',String(l.cleanupError).slice(0,600)))
    }
    if(!active.length)live.append(node('p','','暂无共享设备'))
    content.append(node('h3','','当前共享 · '+active.length),live)
    const focus=host(id)
    if(id!==null&&!focus){content.append(node('p','','未找到这台主机'));return}
    const endpoints=focus?[focus,...(receives(focus)?rows.filter(h=>h.id!==id&&h.usb?.canExport):[])]:rows
    if(!endpoints.length)content.append(node('p','','暂无可查看的主机。'))
    for(const h of endpoints){
      const incoming=focus&&id!==h.id
      const targets=rows.filter(t=>t.id!==h.id&&receives(t)&&(!incoming||t.id===id))
      const group=node('div','uv-group'),ports=devices(h)
      const capabilities=[h.usb?.canExport?'可共享':'',h.usb?.canImport?'可接收':''].filter(Boolean)
      const state=!h.online?'已离线':h.paused?'已暂停':!h.usb?.enabled?'USB 不可用':h.usb.lifecycle!==1?'请升级 USB 组件':capabilities.join(' · ')||'组件未就绪'
      const row=line(name(h),state);row.prepend(icon(h.id==='server'?'server':'device'));group.append(row)
      if(usable(h)&&h.usb.canExport){
        if(!ports.length)group.append(node('p','','未发现可共享的 USB 设备。'))
        for(const d of ports){
          if(!valid(d)||d.error){group.append(node('p','danger',String(d?.error||'无效的设备记录').slice(0,350)));continue}
          const lease=all.find(l=>l.source===h.id&&l.busid===d.busid)
          const reason=lease?(lease.state==='attached'?'已共享给 '+label(lease.target):states[lease.state]||'状态未知'):
            d.attached?'已被占用':!targets.length?'暂无可接收的其他主机':d.shared===true?'已共享':d.shared===false?'未共享':'共享状态未知'
          const button=lease||d.attached||!targets.length?null:btn(incoming?'接收到此主机':'共享到…',()=>move(h,d,targets))
          const row=line(desc(d),port(d)+' · '+reason,button),drivers=driverDetails(d)
          if(drivers){
            const key=JSON.stringify([h.id,d.busid,d.vidPid,d.raw,d.displayName])
            drivers.open=previousDrivers.get(key)?.open??false
            driversByDevice.set(key,drivers);row.firstChild.append(drivers)
          }
          group.append(row)
        }
      }
      content.append(group)
    }
    live.after(node('h3','',focus?'本机与可用来源':'主机与设备 · '+rows.length))
  }
  const age=usbSnapshot?Date.now()-usbSnapshot.at:Infinity
  if(age<usbWarmInterval)display(usbSnapshot)
  if(age>=usbInterval||usbRequest)queueMicrotask(load)
}
