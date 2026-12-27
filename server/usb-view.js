// Admin-only view. Refreshing the inventory never binds, moves or releases a device.
function renderUsb(box,id=null){
  const current=()=>box.isConnected&&box.firstElementChild===view
  const view=node('div','uv'),head=node('div','uv-row'),stamp=node('small')
  const refreshButton=btn('刷新清单',()=>load())
  refreshButton.prepend(icon('refresh'))
  const title=node(id===null?'h1':'h3','',id===null?'USB 设备':'USB 设备与租约')
  head.append(title,stamp,refreshButton)
  const status=node('div','uv-status'),content=node('div','uv-content')
  status.setAttribute('role','status')
  view.append(head,node('p','','在源主机打开「共享本地 USB 设备」，在目标主机打开「接收远端 USB 设备」。清单只读，流转和释放均需确认。'),status,content)
  box.replaceChildren(view)
  box.refreshUsb=load
  let rows=[],pending=false,revision=0
  const host=key=>rows.find(h=>h.id===key)
  // Keep host-supplied labels from visually reordering the IDs in the confirmation.
  const clean=text=>text.replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g,' ')
  const name=h=>h.id==='server'?'服务器本机':clean(h.name||'未命名主机')+(h.temporary?' · 临时协助':'')+' · '+h.id.slice(0,8)
  const label=key=>host(key)?name(host(key)):key||'未知端点'
  const usable=h=>h.online&&!h.paused&&h.usb?.enabled&&h.usb.lifecycle===1
  const receives=h=>usable(h)&&h.usb.canImport===true
  const devices=h=>Array.isArray(h?.usb?.devices)?h.usb.devices:[]
  const valid=d=>typeof d?.busid==='string'&&/^[A-Za-z0-9_.:-]{1,64}$/.test(d.busid)
  const desc=d=>typeof d?.raw==='string'&&d.raw.trim()?clean(d.raw.slice(0,220)):'USB 设备'
  function driverHint(d){
    if(!['known-driver','unverified'].includes(d.compatibility))return ''
    const hint=d.compatibility==='known-driver'?'已识别驱动':'兼容性未验证'
    const names=Array.isArray(d.functionDrivers)&&d.functionDrivers.length?d.functionDrivers:[d.driver]
    const drivers=names.filter(x=>typeof x==='string'&&x).join(', ')
    return ' · '+(drivers?clean(drivers.slice(0,160))+' · ':'')+hint
  }
  const leases=()=>new Map(rows.flatMap(h=>h.leases||[]).map(l=>[l.leaseId,l]))
  function notice(text,problem=false){
    status.classList.toggle('danger',problem);status.textContent=text
  }
  async function inventory(){
    const {devices}=await api('usb-devices')
    if(!Array.isArray(devices))throw Error('未收到有效的 USB 清单，请确认服务器版本。')
    return devices
  }
  async function load(){
    if(!current()||pending)return
    revision++;pending=refreshButton.disabled=true;stamp.textContent='正在读取…'
    content.replaceChildren();notice('')
    try{
      rows=await inventory()
      if(!current())return
      stamp.textContent='更新于 '+new Date().toLocaleTimeString()
      render()
    }catch(e){
      if(current()){stamp.textContent='清单不可用';notice(e.message,true)}
    }finally{pending=refreshButton.disabled=false}
  }
  // A new snapshot invalidates open confirmations. Never retry a write with unknown outcome.
  function confirm(title,items,action,run,success){
    const before=revision
    promptFor(title,items,action,async values=>{
      if(!current()||before!==revision||pending)throw Error('清单已变化，请取消后重新核对。')
      pending=refreshButton.disabled=true
      let failure
      try{await run(values)}catch(e){failure=e}
      pending=refreshButton.disabled=false
      if(!current())return
      // The dialog can close without waiting for another inventory round-trip.
      void load()
      if(failure)message(failure.message+' 请先核实两端状态；可稍后刷新清单，再决定是否重试清理。')
      else message(success,true)
    },true)
  }
  function move(h,d,targets){
    const select=node('select','uv-target');select.name='target';select.required=true
    select.add(new Option('请选择可信的目标主机','',true,true))
    for(const target of targets)select.add(new Option(name(target),target.id))
    const dest=node('label','','接收主机');dest.append(select)
    const details=[node('strong','uv-name',desc(d)),node('p','uv-name','来自 '+name(h)+'　·　端口 '+d.busid),dest,
      node('p','uv-risk','目标将独占设备并可访问或改写数据。USB 驱动可能导致系统不稳定；恶意设备可能注入输入或改变网络。请保存工作、停止读写并核对两端与实物。')]
    if(d.shared!==true){
      const accept=node('label','uv-accept'),input=node('input')
      input.type='checkbox';input.required=d.shared===false;input.name='bind'
      accept.append(input,d.shared===false?'允许本次绑定并捕获设备，源主机将暂时失去访问权。':'允许按需绑定并捕获设备。不勾选时仅使用已有共享。')
      details.push(accept)
    }
    confirm('确认流转 USB 设备',details,'确认流转',async({target,bind})=>{
      if(!targets.some(t=>t.id===target))throw Error('请选择有效目标。')
      // USB ports can be reused while the confirmation is on screen.
      const fresh=await inventory(),source=fresh.find(x=>x.id===h.id),to=fresh.find(x=>x.id===target)
      const matches=devices(source).filter(x=>x?.busid===d.busid),item=matches[0]
      if(!current()||!source||!usable(source)||!source.usb.canExport||source.name!==h.name||
         !to||!receives(to)||to.name!==host(target)?.name||matches.length!==1||item.attached||item.error||
         item.raw!==d.raw||item.vidPid!==d.vidPid||item.shared!==d.shared||source.leases?.some(l=>l.busid===d.busid&&l.source===h.id))
        throw Error('主机或设备状态发生变化，未提交流转。')
      const result=await api('usb-move',{source:h.id,target,busid:d.busid,bind:d.shared!==true&&bind==='on'})
      if(result.state!=='attached')throw Error('未确认目标主机已接收。')
    },'目标主机已完成 USB 挂接；仍需确认设备枚举和功能可用。')
  }
  function release(l){
    confirm('确认释放 USB 设备',[node('strong','uv-name',label(l.source)+' → '+label(l.target)),
      node('p','','端口 '+l.busid+'　·　租约 '+l.leaseId),
      node('p','uv-risk','目标主机会立即断开此设备。请先停止读写，安全弹出存储设备，以免数据丢失。')],
      '确认释放',async()=>{
        const result=await api('usb-release',{leaseId:l.leaseId})
        if(result.released!==true)throw Error('设备清理未确认。')
      },'USB 租约已释放，相关端点已返回清理结果，设备功能仍需本机验证。')
  }
  function line(title,meta,action){
    const row=node('div','uv-row'),text=node('div','uv-name')
    text.append(node('strong','',title),node('small','',meta));row.append(text)
    if(action)row.append(action)
    return row
  }
  function render(){
    const all=[...leases().values()],active=all.filter(l=>id===null||l.source===id||l.target===id)
    const live=node('div','uv-group'),states={preparing:'正在准备',exported:'已导出',attached:'已挂接，未验证功能',releasing:'释放中',cleanup_failed:'清理未确认 · 请检查两端'}
    for(const l of active){
      const d=devices(host(l.source)).find(x=>x?.busid===l.busid)
      const button=btn(l.state==='cleanup_failed'?'重试清理':'释放',()=>release(l),'danger');button.disabled=l.state==='releasing'
      live.append(line(label(l.source)+' → '+label(l.target),desc(d)+' · '+l.busid+' · '+(states[l.state]||'状态未知'),button))
      if(l.cleanupError)live.append(node('p','danger',String(l.cleanupError).slice(0,600)))
    }
    if(!active.length)live.append(node('p','','当前没有流转中的设备。'))
    content.append(node('h3','','流转租约 · '+active.length),live)
    const focus=host(id)
    if(id!==null&&!focus){content.append(node('p','','该主机未出现在清单中，请检查连接和授权。'));return}
    const endpoints=focus?[focus,...(receives(focus)?rows.filter(h=>h.id!==id&&h.usb?.canExport):[])]:rows
    if(!endpoints.length)content.append(node('p','','暂无可查看的主机。'))
    for(const h of endpoints){
      const incoming=focus&&id!==h.id
      const targets=rows.filter(t=>t.id!==h.id&&receives(t)&&(!incoming||t.id===id))
      const group=node('div','uv-group'),ports=devices(h)
      const capabilities=[h.usb?.canExport?'可共享':'',h.usb?.canImport?'可接收':''].filter(Boolean)
      const state=!h.online?'已离线':h.paused?'已暂停':!h.usb?.enabled?'未授权、暂停或组件未就绪':h.usb.lifecycle!==1?'请升级 USB 组件':capabilities.join(' · ')||'组件未就绪'
      const row=line(name(h),state);row.prepend(icon(h.id==='server'?'server':'device'));group.append(row)
      if(usable(h)&&h.usb.canExport){
        if(!ports.length)group.append(node('p','','未发现可共享的 USB 设备。'))
        for(const d of ports){
          if(!valid(d)||d.error){group.append(node('p','danger',String(d?.error||'无效的设备记录').slice(0,350)));continue}
          const lease=all.find(l=>l.source===h.id&&l.busid===d.busid)
          const reason=lease?'流转至 '+label(lease.target):d.attached?'已被占用':!targets.length?'暂无可接收的其他主机':d.shared===true?'已共享':d.shared===false?'需绑定':'共享状态未知'
          const button=lease||d.attached||!targets.length?null:btn(incoming?'接收到此主机':'流转',()=>move(h,d,targets))
          group.append(line(desc(d),'端口 '+d.busid+' · '+reason+driverHint(d),button))
        }
      }
      content.append(group)
    }
    live.after(node('h3','',focus?'本机与可用来源':'主机与设备 · '+rows.length))
  }
  queueMicrotask(load)
}
