import {spawn as spawnProcess} from 'node:child_process'
import {once} from 'node:events'
import {createHash,randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {copyFileSync} from 'node:fs'
import {createInterface} from 'node:readline'
import {join} from 'node:path'
import metadata from '../../package.json' with {type:'json'}
import {existsSync, readFileSync, readdirSync, rmSync, mkdirSync, writeFileSync, renameSync} from 'node:fs'
import {deviceAddress,inspectServer} from '../../packages/client-core/server-trust.mjs'
import {startDevice,deviceEndpoint} from '../../packages/client-core/device.mjs'
import {createBrowserBridge} from '../../packages/browser-bridge/index.mjs'
import {accessLabels} from '../../packages/protocol/policy.mjs'
import {maintainUsb,prepareReceiver} from './usb-maintenance.mjs'
import {probeWindowsUsb,USB_HELPER_PIPE} from '../../packages/protocol/usb-endpoint.mjs'
import {desktopReader,withDesktopFrame} from './desktop-capture.mjs'
import {discover} from '../../packages/client-core/discovery.mjs'
import {current as clientVersion,latest,newer,updateMessage,stableRelease,windowsAsset,windowsInstaller} from '../../packages/update.mjs'
import {receiveInstaller} from '../../packages/protocol/update-transfer.mjs'

// Only send risk and native target IDs over the private tray pipe, never input text.
export function activityFor({name,arguments:a}){
  if(name.startsWith('browser_'))return {mode:'background'}
  if(['file_push','file_pull','ssh_exec','project_task','list_apps','list_windows','get_guide'].includes(name))return {mode:'background'}
  if(name==='get_desktop_state')return {mode:'foreground',desktopRead:true}
  if(['bring_to_front','set_window_frame','launch_app'].includes(name))return {mode:'foreground'}
  const targets=new Set()
  const steps=name==='run_steps'?a.steps:[{args:a}]
  if(a.foreground_fallback || a.delivery_mode==='foreground') return {mode:'foreground'}
  for(const step of steps){
    const args=step.args??{}
    const id=args.window_id??a.window_id
    if(args.delivery_mode==='foreground'||args.foreground_fallback||!Number.isSafeInteger(id)||id<=0||
       args.target?.kind==='desktop'||args.app||args.window||args.pid&&a.pid!==args.pid&&!args.window_id)
      return {mode:'foreground'}
    targets.add(id)
  }
  const observed=a.observe?.window_id
  if(observed!=null){
    if(!Number.isSafeInteger(observed)||observed<=0)return {mode:'foreground'}
    targets.add(observed)
  }
  return {mode:'target',windows:[...targets]}
}

// One outstanding call per lane. Ignore late completions from a prior socket.
export function activityTracker(send,{paintMs=250,reader}={}){
  let serial=0, lastEnd=Date.now()
  const active=new Map()
  function paint(hint){
    const id=++serial, cancel=new AbortController()
    const ready=new Promise(resolve=>{
      const timer=setTimeout(resolve,paintMs)
      active.set(id,{ack:hwnd=>{clearTimeout(timer);resolve(hwnd)},cancel})
    })
    send({type:'activity',id,...hint})
    return {id,ready,signal:cancel.signal}
  }
  function finish(id){
    const call=active.get(id)
    if(!call)return
    lastEnd=Date.now();active.delete(id);call.ack();call.cancel.abort()
    send({type:'end',id})
  }
  return {
    async begin(params,allowed=()=>true){
      const hint=activityFor(params)
      if(hint.desktopRead && reader?.accepts(params.arguments)){
        // Never arm global capture exclusion while the session-only reader runs.
        const shot=paint({mode:'foreground',nativeRead:true})
        const hwnd=await shot.ready
        let frame
        if(!shot.signal.aborted && hwnd && allowed()){
          try{frame=await reader.read(hwnd,params.arguments.max_image_dimension??0,shot.signal)}catch{}
        }
        if(shot.signal.aborted)return
        if(frame){
          const end=()=>finish(shot.id)
          end.mapDesktop=result=>withDesktopFrame(result,frame)
          return end
        }
        // Repaint under a fresh ID so a late acknowledgement cannot release fallback early.
        finish(shot.id)
      }
      const call=paint(hint)
      if(hint.mode!=='background')await call.ready
      return ()=>finish(call.id)
    },
    idle(quietMs=60000){return active.size===0&&Date.now()-lastEnd>=quietMs},
    painted(id,hwnd){active.get(id)?.ack(hwnd)},
    reset(){for(const call of active.values()){call.ack();call.cancel.abort()}active.clear();send({type:'idle'})}
  }
}

// Short addresses are a convenience only. Never turn a remote endpoint into plain WS.
export function serverAddress(value){
  const text=typeof value==='string'?value.trim():''
  if(!text)throw Error('请先选择服务器，或输入主机名或 IP 地址。')
  try{return deviceAddress(text,true).href}
  catch{throw Error('地址格式不正确。可输入主机名、IP 或完整的 wss:// 地址。')}
}

const certificateError=code=>/CERT|TLS|SSL|ISSUER|SELF_SIGNED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|INVALID_CA|INVALID_PURPOSE|KEY_TOO_SMALL/.test(code||'')
const badBinding='无法读取本机配对记录，请检查文件权限或从备份恢复。'
function connectionHint(code,bound){
  if(code==='CW_BINDING')return badBinding
  if(['ENOTFOUND','EAI_AGAIN'].includes(code))return '找不到主机。请检查名称，或改用 IP 地址。'
  if(['ECONNREFUSED','ETIMEDOUT','EHOSTUNREACH','ENETUNREACH'].includes(code))return '无法访问服务器。请检查网络、端口和服务状态。'
  if(code==='CW_IDENTITY_CHANGED')return '服务器身份已改变。连接已停止，请从可信管理端核对。'
  if(code==='CW_INCOMPATIBLE'||code==='EPROTO')return '未识别到 CloudWork 设备服务，请检查端口或升级服务器。'
  if(code==='CW_CERT_UNTRUSTED')return '服务器证书尚未核实，请重新检查地址并核对身份。'
  if(code==='CERT_HAS_EXPIRED'||code==='CERT_NOT_YET_VALID')return '证书已过期或尚未生效，请检查系统时间并联系管理员。'
  if(certificateError(code))return '无法验证证书。请核对服务器名称和受信任证书。'
  return bound?'未能连接已配对的服务器。请检查服务和设备授权。':'未能连接。请核对服务器地址和设备服务状态。'
}

// The privileged USB helper listens on this pipe; the endpoint reads its path from the environment.
export {USB_HELPER_PIPE}

// Only the parent tray process owns these two anonymous pipes.
// Only record the check time and validated public tag, never credentials or device identity.
export function updateChecker(root,send,query=latest,now=Date.now,apply=async()=>false){
  const file=join(root,'update-check.json'),day=86400000
  let pending
  return async function check(automatic=false,force=false){
    if(automatic&&!force){
      try{
        const {checked}=JSON.parse(readFileSync(file,'utf8'))
        const age=now()-checked
        if(age>=0&&age<day)return
      }catch{}
    }
    try{
      pending??=query().finally(()=>{pending=undefined})
      const release=await pending,tag=release.tag_name??release,text=updateMessage(tag)
      if(automatic){
        try{
          mkdirSync(root,{recursive:true})
          writeFileSync(file,JSON.stringify({checked:now(),tag}),{mode:0o600})
        }catch{}
      }
      if(newer(tag)){
        if(await apply(release,automatic))return
        if(automatic)return send({type:'updateAvailable',text})
      }
      if(!automatic)send({type:'update',text})
    }catch{
      if(!automatic)send({type:'update',text:'暂时无法查询更新，请检查网络或稍后重试。'})
    }
  }
}

// A leftover journal can outlive the original transport or even a process crash.
function unfinishedUsb(root,proof){
  const dir=join(root,'device')
  if(!existsSync(dir))return !!proof
  let confirmed=!proof
  try{
    for(const name of readdirSync(dir)){
      if(!name.toLowerCase().startsWith('usb-recovery-'))continue
      if(!name.endsWith('.json'))return true
      const rows=JSON.parse(readFileSync(join(dir,name),'utf8'))
      // The USB journal also retains the last 256 *completed* lease receipts.
      if(!Array.isArray(rows)||rows.length>256||rows.some(row=>row?.done!==true||Object.keys(row).length!==2||
        typeof row.id!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(row.id)))return true
      if(proof?.journal===join(dir,name)){
        const seen=new Set(rows.map(r=>r.id))
        confirmed=seen.size===rows.length&&proof.ids.length>0&&proof.ids.every(id=>seen.has(id))
      }
    }
    return !confirmed
  }catch{return true}
}

async function launchInstaller(root,bytes){
  if(process.platform!=='win32')throw Error('仅支持 Windows')
  const dir=join(root,'updates','upgrade-'+randomUUID())
  mkdirSync(dir,{recursive:true})
  const file=join(dir,'setup.exe'),guard=join(dir,'Guard.exe')
  copyFileSync(join(import.meta.dirname,'..','..','CloudWork.exe'),guard)
  const digest=createHash('sha256').update(bytes).digest('hex')
  writeFileSync(file,bytes,{flag:'wx',mode:0o700})
  try{
    const child=spawnProcess(guard,['--guard-update',digest],{cwd:dir,detached:true,stdio:'ignore',windowsHide:true})
    const [code]=await once(child,'exit')
    // A successful upgrade stops this worker before replacing program files.
    throw Error('安装程序未接管：'+code)
  }finally{rmSync(file,{force:true})}
}

export function controller(root,send,{retryMs=1000,start=startDevice,scan=discover,query=stableRelease,downloadInstaller=windowsInstaller,install=launchInstaller,idle,
  dev=metadata.dev===true,devBuild=metadata.build??'dev',
  deviceDir=join(root,'device'),nativePrompts,available,
  maintenance=maintainUsb,prepare=prepareReceiver,platform=process.platform,app=join(import.meta.dirname,'..','..'),exists=existsSync,now=Date.now}={}){
  const win32=platform==='win32'
  const promptsEnabled=nativePrompts??win32
  const reader=win32?desktopReader(join(app,'CloudWorkCapture.exe')):null
  const activity=activityTracker(send,{reader})
  let session, closing=false, maintaining=false, installing=false, download, generation=0
  const browser=createBrowserBridge({root,dev,onChange:m=>{
    session?.socket?.refreshBrowser?.()
    if(!closing)send(m)
  }})
  let nextNotice=0
  let pauses=0,desktopChanges=0
  let receiverFailed=false
  const usbBusy=new Set()
  const occupied=()=>maintaining||changing||!!session?.prompt||usbBusy.size>0||session?.preview?.viewers>0
  function trackLeases(socketKey,active,proof){
    // A closed socket cannot get another callback once a new pairing session
    // finishes its work. Only retire it with all of its exact local receipts.
    if(proof)socketKey.closed=proof
    if(!proof&&usbBusy.has(socketKey)===active)return
    if(active)usbBusy.add(socketKey);else usbBusy.delete(socketKey)
    for(const key of usbBusy)if(key.closed&&!unfinishedUsb(root,key.closed))usbBusy.delete(key)
    status()
  }
  const askFile=join(root,'access-requests.json')
  let allowAccessRequests=true
  try{allowAccessRequests=JSON.parse(readFileSync(askFile,'utf8')).enabled===true}
  catch(e){allowAccessRequests=e.code==='ENOENT'}
  const settings=join(root,'update-settings.json')
  let silentUpdate=false
  if(!dev)try{silentUpdate=JSON.parse(readFileSync(settings,'utf8')).silentUpdate===true}catch{}
  // Admin requests and local checks share a single installer lock. A one-off
  // task never changes the user's preference for scheduled updates.
  const attemptFile=join(root,'update-attempt.json')
  function recentAttempt(tag){
    try{
      const row=JSON.parse(readFileSync(attemptFile,'utf8'))
      return row.from===clientVersion&&row.to===tag&&now()-row.at<86400000
    }catch(e){return e.code!=='ENOENT'}
  }
  function rememberAttempt(tag){
    mkdirSync(root,{recursive:true})
    writeFileSync(attemptFile+'.tmp',JSON.stringify({from:clientVersion,to:tag,at:now()}),{mode:0o600,flush:true})
    renameSync(attemptFile+'.tmp',attemptFile)
  }
  function cancelPush(){
    const job=download
    if(!job?.remote||installing)return
    download=undefined;job.abort.abort();job.confirm?.('cancel');job.report('cancelled')
  }
  function authorize(job){
    return new Promise(resolve=>{
      const timeout=setTimeout(()=>job.confirm?.('timeout'),10000)
      job.confirm=decision=>{clearTimeout(timeout);job.confirm=null;resolve(decision)}
      job.report('ready')
    })
  }
  let lastPush=-Infinity
  async function push(s,current,id,target,report,offer){
    const connected=()=>current()&&!closing&&!s.temporary&&s.state==='online'&&!s.paused&&prefs.master&&prefs.ssh&&s.socket?.readyState===1
    if(download||installing||now()-lastPush<30000)return report('busy')
    if(!connected())return report('cancelled')
    const job=download={remote:true,id,abort:new AbortController(),report}
    const active=()=>download===job&&connected()
    const free=()=>!occupied()&&(idle??activity.idle)(60000)
    let failure='source'
    try{
      if(saved()!==s.address||!s.address.startsWith('wss://'))return report('cancelled')
      if(unfinishedUsb(root))return report('cleanup')
      const tag='v'+target
      if(recentAttempt(tag))return report('retry')
      lastPush=now()
      const expires=now()+9*60000
      let bytes
      if(offer){
        failure='transfer'
        const receiver=receiveInstaller(offer,offset=>report('ack',offset),job.abort.signal)
        job.receive=receiver.receive;report('ack',0)
        bytes=await receiver.result
        job.receive=null
      }else{
        report('checking')
        const release=await query()
        if(!active())return
        if(release.tag_name!==tag||release.draft!==false||release.prerelease!==false||!newer(tag))return report('source')
        windowsAsset(release)
        failure='download';report('downloading')
        bytes=await downloadInstaller(release,undefined,job.abort.signal)
      }
      let waiting=false
      while(active()&&now()<expires){
        if(free()){
          if(unfinishedUsb(root))return report('cleanup')
          const answer=await authorize(job)
          if(!active())return
          if(answer==='timeout'||now()>=expires)return report('timeout')
          if(answer==='cancel')return report('cancelled')
          if(answer==='install'){
            // Activity may have started between the request and the reply.
            if(!free()||saved()!==s.address)return report('busy')
            if(unfinishedUsb(root))return report('cleanup')
            failure='guard';rememberAttempt(tag);installing=true
            await install(root,bytes)
            return
          }
        }
        if(!waiting){report('waiting');waiting=true}
        await delay(1000,undefined,{signal:job.abort.signal})
      }
      if(download===job)report(active()?'timeout':'cancelled')
    }catch{
      if(download===job){installing=false;report(failure)}
    }finally{if(download===job)download=undefined}
  }
  const checkUpdates=dev?async()=>false:updateChecker(root,send,query,now,async (release,automatic)=>{
    if(!win32)return false
    if(closing)return true
    if(download||installing){
      if(!automatic){
        if(download&&!download.remote)download.manual=true
        send({type:'update',text:'更新正在进行中。'})
      }
      return true
    }
    if(automatic&&(!silentUpdate||recentAttempt(release.tag_name)))return false
    const job=download={manual:!automatic,ticket:generation}
    const allowed=()=>!closing&&(job.manual||job.ticket===generation)
    try{
      if(job.manual)send({type:'update',text:`正在下载 ${release.tag_name}，校验后将自动安装。`})
      const bytes=await downloadInstaller(release)
      let notified=false
      while(allowed()){
        if(!occupied()&&(!session||!session.temporary&&session.state==='online')&&(idle??activity.idle)(job.manual?0:60000)){
          if(unfinishedUsb(root)){send({type:'updateFailed',text:'USB 设备归还未确认，已取消本次安装。'});return true}
          rememberAttempt(release.tag_name)
          installing=true
          await install(root,bytes)
          return true
        }
        if(job.manual&&!notified){
          const wait=session?.temporary?'临时协助结束':session?.paused?'恢复控制':session&&session.state!=='online'?'重新连接':'远程操作结束'
          send({type:'update',text:`等待${wait}后安装更新。`})
          notified=true
        }
        await delay(1000)
      }
    }catch{
      const text=installing?'无法启动安装，请退出占用程序后重试。':'更新包下载或校验失败，请稍后重试。'
      installing=false
      if(allowed())send({type:'updateFailed',text})
    }finally{download=undefined}
    return true
  })
  const file=join(root,'permissions.json')
  const defaults={master:true,ssh:true,cua:true,foreground:false,usb:false,usbReceive:false}
  function desktop(mode){
    if(!['terminal','background','full'].includes(mode))throw Error('无效的桌面模式')
    return {cua:mode!=='terminal',foreground:mode==='full'}
  }
  const modeOf=p=>!p.cua?'terminal':p.foreground?'full':'background'
  let prefs={...defaults},manualOnly=false
  if(existsSync(file)){
    try{
      const data=JSON.parse(readFileSync(file,'utf8'))
      // Pre-0.3.6 master also governed unattended startup. Retain both restrictions.
      const legacy=!Object.hasOwn(data,'ssh')
      manualOnly=data.manualOnly===true || (legacy && data.master===false)
      for(const key of Object.keys(defaults))prefs[key]=legacy&&['master','ssh'].includes(key)?data[key]!==false:data[key]===true
      if(data.policyV!==2)prefs.usbReceive=prefs.usb&&prefs.usbReceive
      if(!prefs.cua)prefs.foreground=false
    }catch{for(const key of Object.keys(prefs))prefs[key]=false;manualOnly=true}
  }
  if(dev||available?.usb===false)prefs.usb=prefs.usbReceive=false
  function savePrefs(next,manual=manualOnly){
    try{
      mkdirSync(root,{recursive:true})
      writeFileSync(file+'.tmp',JSON.stringify({...next,policyV:2,manualOnly:manual||undefined}),{mode:0o600})
      renameSync(file+'.tmp',file)
    }catch{status();throw Error('无法保存权限，仍使用原设置')}
    prefs=next;manualOnly=manual
    if(!prefs.master||!prefs.ssh)cancelPush()
  }
  let bindingWarning=false
  const binding=()=>{
    const file=join(deviceDir,'device.json')
    try{
      const active=JSON.parse(readFileSync(file,'utf8'))
      if(serverAddress(active.url)!==active.url)throw Error()
      return active
    }catch(e){
      if(e.code==='ENOENT')return null
      // Never forward parser diagnostics: they can include credential fragments.
      throw Object.assign(Error(badBinding),{code:'CW_BINDING'})
    }
  }
  const saved=()=>binding()?.url||''
  // Keep display metadata separate from the credential file.
  const labelFile=join(root,'server-label.json')
  let label={}
  try{label=JSON.parse(readFileSync(labelFile,'utf8'))??{}}catch{}
  function cacheLabel(url,name){
    if(label.url===url && label.name===name)return
    label={url,name}
    try{
      writeFileSync(labelFile+'.tmp',JSON.stringify(label),{mode:0o600})
      renameSync(labelFile+'.tmp',labelFile)
    }catch{} // Display caching must never interrupt a session.
  }
  // History is a short list of previous destinations, never credentials.
  const historyFile=join(root,'server-history.json')
  const fullList='服务器列表已满，请先移除不再使用的地址。'
  const busyCheck='正在检查其他服务器，请稍后再试。'
  const badHistory='无法读取服务器列表，请检查本机配置和文件权限。'
  let history=[],unreadable=false
  try{
    const rows=JSON.parse(readFileSync(historyFile,'utf8'))
    history=rows.filter(r=>{try{return typeof r.name==='string'&&serverAddress(r.url)===r.url}catch{return false}}).slice(0,64)
  }catch(e){unreadable=e.code!=='ENOENT'}
  function updateHistory(url,remember=false,name,serverPin){
    if(unreadable)throw Error(badHistory)
    const previous=history.find(r=>r.url===url)
    // The active binding has its own pin. A full list still has room to swap
    // a saved destination for the former binding without evicting other rows.
    const active=saved()
    const rows=history.filter(r=>r.url!==url&&r.url!==active)
    if(remember&&url)rows.unshift({url,name:name??(label.url===url?label.name||'':previous?.name||''),
      serverPin:serverPin??previous?.serverPin})
    if(!remember&&rows.length===history.length)return
    if(rows.length>64)throw Error(fullList)
    mkdirSync(root,{recursive:true,mode:0o700})
    writeFileSync(historyFile+'.tmp',JSON.stringify(rows),{mode:0o600,flush:true})
    renameSync(historyFile+'.tmp',historyFile);history=rows
  }
  // Only opaque, short-lived tickets cross the UI bridge. Never accept a key from the UI.
  const tickets=new Map(),pendingChecks=new Set()
  const pinFor=url=>{
    const active=binding()
    if(active?.url===url)return active.serverPin
    if(unreadable)throw Error(badHistory)
    return history.find(r=>r.url===url)?.serverPin
  }
  function invalidate(url){
    for(const check of pendingChecks)if(check.url===url)check.stale=true
    for(const [ticket,item] of tickets)if(item.url===url)tickets.delete(ticket)
  }
  function inspectOnce(url,fresh=false){
    const pin=pinFor(url)
    // A trust confirmation must observe a new handshake, not a concurrent row probe.
    if(!fresh)for(const check of pendingChecks)if(!check.stale&&check.url===url&&check.pin===pin)return check
    if(pendingChecks.size>=32)throw Error(busyCheck)
    const target=deviceEndpoint(new URL(url),join(deviceDir,'server.pem'))
    const check={url,pin,task:inspectServer(target,pin)}
    pendingChecks.add(check)
    return check
  }
  async function serverCommand({action,url:input,requestId,ticket}){
    let url=''
    function reply(result,type='probeResult'){
      if(closing)return
      const {name='',state,code,text}=result
      let next
      if(type==='probeResult'&&['ready','untrusted','offline'].includes(state)){
        if(tickets.size>=128)tickets.delete(tickets.keys().next().value)
        next=randomUUID();tickets.set(next,{url,state,name,text,hash:result.hash,expires:now()+120000})
      }
      send({type,url,requestId,state,name,code,text,ticket:next})
    }
    try{url=serverAddress(input)}catch{return reply({state:'invalid',text:'请输入有效的服务器名称或 IP 地址。'})}
    const stale={state:'invalid',text:'验证已失效，请重新检查服务器。'}
    let check
    try{
      if(action==='probe'){
        check=inspectOnce(url)
        const info=await check.task
        if(check.stale)return reply(stale)
        if(info.state==='untrusted'&&saved()===url)return reply({state:'changed',text:'已绑定服务器的证书不再可信，已阻止连接。请核实后移除并重新添加。'})
        return reply(info)
      }
      const item=tickets.get(ticket)
      tickets.delete(ticket)
      if(!item||item.url!==url||now()>=item.expires)return reply(stale)
      if(action==='trustServer'){
        if(item.state!=='untrusted'||session?.address===url||saved()===url||pinFor(url)!==undefined)return reply(stale)
        check=inspectOnce(url,true)
        const fresh=await check.task
        if(closing||check.stale||now()>=item.expires||session?.address===url||saved()===url||pinFor(url)!==undefined)return reply(stale)
        if(fresh.state==='offline'||fresh.state==='expired'||fresh.state==='incompatible')return reply(fresh)
        if(!item.hash||fresh.hash!==item.hash)return reply({state:'changed',text:'核对期间服务器身份已改变，未保存信任。'})
        updateHistory(url,true,fresh.name,item.hash);invalidate(url)
        status();return reply({state:'ready',name:fresh.name,text:'身份已核实',hash:item.hash})
      }
      if(!['ready','offline'].includes(item.state))return reply(stale)
      if(url!==saved()){updateHistory(url,true,item.name||undefined);invalidate(url)}
      status();reply({...item,name:history.find(r=>r.url===url)?.name??item.name},'serverSaved')
    }catch(e){
      const text=[fullList,busyCheck,badHistory].includes(e.message)?e.message:'无法完成检查或保存，请检查本机配置和文件权限。'
      return reply({state:'invalid',text})
    }finally{pendingChecks.delete(check)}
  }
  function setRequests(value,remote=false){
    if(typeof value!=='boolean'||installing||changing)throw Error('暂时无法修改询问设置')
    if(remote&&(session?.temporary||!prefs.master||!prefs.ssh))throw Error('需要本机确认连接授权')
    try{
      mkdirSync(root,{recursive:true})
      writeFileSync(askFile+'.tmp',JSON.stringify({enabled:value}),{mode:0o600})
      renameSync(askFile+'.tmp',askFile)
    }catch{status();throw Error('未能保存权限申请设置')}
    allowAccessRequests=value
    if(!value)answer(session,session?.prompt?.requestId,false)
    if(!remote)session?.socket?.reportPolicy?.()
    status()
  }
  function dismiss(s,id){
    if(!s?.prompt||s.prompt.requestId!==id)return
    clearTimeout(s.prompt.timer);delete s.prompt
    send({type:'dismissAccess',requestId:id});send({type:'upgradeBusy',value:occupied()})
  }
  function answer(s,id,allow){
    if(!s?.prompt||s!==session||s.prompt.requestId!==id)return
    const approve=allow&&allowAccessRequests&&s.prompt.until>now()&&!changing&&!installing
    dismiss(s,id)
    if(s.state==='online'&&!s.paused)s.socket?.accessDecision?.(id,approve)
  }
  function previewReady(s){
    const p=s?.policy??prefs
    return !!(s?.preview?.supported&&s.state==='online'&&!s.paused&&p.master&&p.ssh&&
      s.address.startsWith('wss://')&&(!s.temporary||s.expiresAt>now()))
  }
  const status=()=>{
    const temporary=session?.temporary===true
    let url='',damaged=false
    try{url=temporary?session.address:saved()}catch{damaged=true}
    const p=session?.policy??prefs
    send({type:'status',...dev?{dev:true,devBuild}:{},version:clientVersion,silentUpdate,allowAccessRequests,upgradeBusy:occupied(),state:session?.state||'offline',host:url,temporary,
      preview:previewReady(session)?{...session.preview}:undefined,
      cleanupNotice:session?.cleanupIssues>0,
      receiverFailed,
      policyV:2,mode:modeOf(p),usbExportReady:session?.usbExportReady??null,usbReady:session?.usbReady??null,
      history:temporary?[]:history.filter(r=>r.url!==url).map(({name,url})=>({name,url})),serverName:temporary?session.name||'':url&&label.url===url?label.name||'':'',
      usbCleanupIssues:session?.cleanupIssues??0,
      bound:!temporary&&!!url,...p,pauseRequested:session?.paused===true,
      pin:session?.state==='waiting'?session.pin:undefined,expiresAt:session?.expiresAt||0})
    if(damaged&&!bindingWarning)send({type:'error',text:badBinding})
    bindingWarning=damaged
  }
  function disconnect(){
    browser.activate(false)
    cancelPush();activity.reset()
    const old=session;session=null;clearTimeout(old?.timer);dismiss(old,old?.prompt?.requestId)
    if(!old?.temporary||!old.socket?.endAssistance?.())old?.socket?.terminate()
    status()
  }
  async function connect({url,replaceUrl,restore=false,paused=false,password,temporary=false,mode='full',usb=false,usbReceive=false}){
    if(dev&&temporary)throw Error('开发版仅支持独立长期配对')
    if(temporary&&(usb||usbReceive)&&available?.usb===false)throw Error('当前设备未启用 USB/IP')
    if(maintaining||installing)throw Error('组件维护期间不能连接')
    if(session) throw Error('请先断开当前设备')
    const manual=serverAddress(url)
    if(replaceUrl!==undefined&&(!replaceUrl||temporary||restore||replaceUrl!==saved()||manual===replaceUrl||!password))throw Error('配对状态已改变')
    if(!replaceUrl&&!temporary&&saved()&&saved()!==manual)throw Error('请先解除旧配对，再更换服务器。')
    if(!temporary&&manualOnly&&restore)return status()
    if(replaceUrl&&history.length>=64&&!history.some(r=>r.url===replaceUrl||r.url===manual))throw Error(fullList)
    const enrolling=!temporary&&!restore&&(!!replaceUrl||!saved())
    if(replaceUrl&&browser.status().enabled)await browser.command({op:'enable',value:false})
    const oldPin=replaceUrl?pinFor(replaceUrl):undefined
    const s={state:'connecting',address:manual,paused,temporary}
    if(temporary)s.policy={...defaults,...desktop(mode),usb:usb===true,usbReceive:usbReceive===true}
    session=s
    const policy=()=>s.policy??prefs
    status()
    let delay=retryMs
    function lost(_paired,code){
      if(session!==s)return
      browser.activate(false)
      cancelPush();s.preview=null;dismiss(s,s.prompt?.requestId)
      activity.reset()
      const terminal=['PAIR_FAILED','CW_IDENTITY_CHANGED','CW_INCOMPATIBLE','CW_BINDING','EPROTO'].includes(code)||certificateError(code)
      if(temporary||!restore||s.error||terminal){
        const retry=enrolling&&!restore&&!_paired&&code==='PAIR_FAILED'&&!!s.error
        disconnect()
        const text=s.error||(temporary&&(_paired||s.pin)?'临时协助已结束或过期。':connectionHint(code,!temporary&&(!enrolling||restore)))
        send({type:'error',text,...(retry?{retryUrl:manual}:{})});return
      }
      s.usbExportReady=s.usbReady=null
      s.state='retrying';status()
      s.timer=setTimeout(attempt,delay);delay=Math.min(30000,delay*2)
    }
    const handlers=current=>({
      current,policy,paused:()=>s.paused,
      browser:temporary?undefined:browser,
      prompts:!promptsEnabled||temporary?undefined:{
        enabled:()=>allowAccessRequests,
        dismiss:id=>{if(current())dismiss(s,id)},
        show({requestId,reason,capability,timeoutSeconds}){
          if(!current()||s.state!=='online'||s.paused||!allowAccessRequests||s.prompt||installing||changing||now()<nextNotice)return
          nextNotice=now()+60000
          const waitMs=timeoutSeconds*1000
          s.prompt={requestId,until:now()+waitMs,timer:setTimeout(()=>answer(s,requestId,false),waitMs).unref()}
          send({type:'upgradeBusy',value:true})
          send({type:'accessPrompt',requestId,label:accessLabels[capability],reason,host:s.address,waitMs})
        }
      },
      accessNotice:!promptsEnabled||temporary?undefined:(label,reason)=>{
        if(!allowAccessRequests||!current()||s.state!=='online'||s.paused||installing||changing||now()<nextNotice)return
        nextNotice=now()+60000
        send({type:'accessNotice',text:'AI 申请：'+label+'\n用途：'+reason})
      },
      updates:win32&&!dev&&!temporary?{
        start(id,target,report,offer){void push(s,current,id,target,report,offer)},
        chunk(raw){if(current()&&download?.remote)download.receive?.(raw)},
        commit(id,decision){
          if(!current()||!download?.remote||download.id!==id)return
          if(decision==='cancel'&&!download.confirm)return cancelPush()
          download.confirm?.(decision)
        }
      }:null,
      restrict(limit){
        if(temporary||!current())return
        const next={...prefs}
        for(const key of Object.keys(defaults))if(limit[key]===false)next[key]=false
        if(limit.usb===false)next.usbReceive=false
        if(!next.cua)next.foreground=false
        try{savePrefs(next)}catch(e){s.error=e.message;throw e}
      },
      usbStatus(descriptor){
        if(session!==s)return
        const cleanupIssues=Number.isSafeInteger(descriptor.cleanupIssues)?descriptor.cleanupIssues:0
        if(cleanupIssues!==s.cleanupIssues){s.cleanupIssues=cleanupIssues;status()}
        const exportReady=policy().usb?!!descriptor.canExport:null
        const receiveReady=policy().usbReceive?!!descriptor.canImport:null
        if(exportReady===s.usbExportReady&&receiveReady===s.usbReady)return
        s.usbExportReady=exportReady;s.usbReady=receiveReady
        if(!changing)status()
      },
      failed(text){if(current())s.error=text.slice(0,256)||'服务器拒绝了接入。'},
      waiting(pin,expiresAt){if(current()){Object.assign(s,{state:'waiting',pin,expiresAt});status()}},
      renamed(name){if(current()){if(temporary)s.name=name;else cacheLabel(s.address,name);status()}},
      paired(address,name='',expiresAt=0){
        if(!current())return
        if(temporary){delete s.pin;s.expiresAt=expiresAt;s.name=name}
        else {
          if(!restore)invalidate(address)
          if(manualOnly)try{savePrefs(prefs,false)}catch(e){send({type:'error',text:e.message})}
          if(replaceUrl){
            invalidate(replaceUrl)
            try{updateHistory(replaceUrl,true,undefined,oldPin)}catch{send({type:'error',text:'已切换，但旧地址未能保存。'})}
            replaceUrl=undefined
            try{rmSync(join(root,'ssh-server.json'),{force:true})}catch{}
          }
          cacheLabel(address,name);restore=true
        }
        delay=retryMs
        s.address=address;s.state=s.paused?'paused':'online';status()
      },
      ended(){if(current())disconnect()},
      closed(...args){if(current())lost(...args)},begin:activity.begin,
      setPermission(key,value){
        if(!current()||s.socket?.readyState!==1)throw Error('连接已结束')
        if(key==='allowAccessRequests')return setRequests(value,true)
        return changePermission(key,value,true)
      },
      foregroundAllowed(){const p=policy();return p.master && p.cua && p.foreground},
      revision(lane){return lane==='cua'?pauses+desktopChanges:pauses},
      isActive(lane){
        const p=policy()
        if(installing||!current()||s.state!=='online'||!p.master)return false
        if(lane==='browser')return !temporary&&browser.status().ready
        if(temporary&&lane==='tasks')return false
        if(lane==='usb')return p.usb||p.usbReceive
        return lane===undefined||lane==='tasks'||p[lane]===true
      }
    })
    async function attempt(){
      if(session!==s)return
      let options
      // The endpoint reads the privileged helper's pipe from the environment when it starts.
      if(win32&&!dev&&process.env.CW_USB_HELPER===undefined)process.env.CW_USB_HELPER=USB_HELPER_PIPE
      try{
        const p=policy()
        const key={}
        const preview=s.preview={supported:false,viewers:0}
        const current=()=>session===s&&s.preview===preview
        const previewAllowed=()=>current()&&previewReady(s)
        function previewStatus({supported,viewers,error}){
          if(!current())return
          preview.supported=supported===true&&manual.startsWith('wss://')
          preview.viewers=!error&&previewAllowed()&&Number.isSafeInteger(viewers)&&viewers>0?Math.min(viewers,9999):0
          status()
        }
        options={dir:deviceDir,...dev?{dev:true,devBuild}:{},manual,restore,temporary,replaceUrl,serverPin:pinFor(manual),
          checkService:!restore&&history.some(r=>r.url===manual),
          password:enrolling&&!restore?password:undefined,
          cua:p.cua,usbEnabled:p.usb,usbReceiveEnabled:p.usbReceive,ui:{...handlers(current),platform,available,previewAllowed,previewStatus,usbBusy:(active,proof)=>trackLeases(key,active,proof)}}
        password=undefined
        const socket=await start(options)
        if(current())s.socket=socket
        else socket.terminate()
      }catch(e){if(!options||options.ui.current())lost(false,e.code)}
    }
    return attempt()
  }
  let changing=false
  async function changePermission(key,value,remote=false){
    if(dev&&['usb','usbReceive'].includes(key))throw Error('开发版不接管 USB')
    if(value===true&&available?.[key]===false)throw Error('当前设备未启用此能力')
    const s=session,socket=s?.socket,p=s?.policy??prefs
    if(changing)throw Error('权限正在修改，请稍后再试')
    if(s?.temporary&&remote)throw Error('临时协助权限只能在本机修改')
    if(remote&&(!p.master||!p.ssh))throw Error('请先在本机确认连接授权')
    if(s&&!['online','paused'].includes(s.state))throw Error('连接期间暂不能修改权限')
    const next={...p}
    let method,enabled
    if(key==='mode'){
      Object.assign(next,desktop(value))
      if(modeOf(p)===value)return status()
      if(next.cua!==p.cua){method='setCua';enabled=next.cua}
    }else if((key==='usb'||key==='usbReceive')&&typeof value==='boolean'){
      if(p[key]===value)return status()
      next[key]=enabled=value
      method=key==='usb'?'setUsb':'setUsbReceive'
    }else throw Error('无效的权限设置')
    const save=state=>{if(s?.temporary)s.policy=state;else savePrefs(state)}
    changing=true;send({type:'upgradeBusy',value:true})
    try{
      // Do not grant a desktop mode before the driver has started. Pause and disconnect
      // must keep working while it loads, without reporting an unconfirmed escalation.
      if(method==='setCua'&&enabled&&socket?.setCua){
        try{await socket.setCua(true)}catch{throw Error('无法切换桌面控制，请检查桌面驱动。')}
        if(session!==s||socket!==s.socket||!['online','paused'].includes(s.state))throw Error('连接已结束')
        try{save(next)}catch(e){disconnect();throw e}
        desktopChanges++;return
      }
      if(win32&&key==='usbReceive'&&enabled&&!remote&&!s?.temporary){
        if(maintaining||installing)throw Error('组件维护中，请稍后再试。')
        const current=()=>!closing&&session===s&&s?.socket===socket&&prefs===p
        maintaining=true
        try{await prepare(app,USB_HELPER_PIPE,current);receiverFailed=false}
        catch(error){receiverFailed=true;throw error}
        finally{maintaining=false}
        if(!current())throw Error('连接或权限已改变，未开启接收。')
      }
      save(next)
      if(key==='mode'){
        desktopChanges++
        if(!next.cua||p.foreground&&!next.foreground)socket?.cancelCalls?.('cua')
      }
      if(s&&method){
        if(!socket?.[method]&&key==='mode'&&!s.temporary&&!remote){
          disconnect()
          if(saved())return connect({url:saved(),restore:true,paused:s.paused})
          return
        }
        try{await socket[method](enabled)}catch{
          if(enabled)save(p)
          else if(session===s)disconnect()
          throw Error(!enabled?'无法切换权限，已断开连接以保留撤权。':key==='mode'?'无法切换桌面控制，请检查桌面驱动。':'无法切换 USB/IP 权限，请检查组件。')
        }
      }
    }finally{
      changing=false;status()
      if(!remote&&session===s)socket?.reportPolicy?.()
    }
  }
  async function command(m){
    if(closing)return
    if(dev&&['silentUpdate','update','usbComponent'].includes(m.action))throw Error('开发版不安装正式版或维护 USB 组件')
    switch(m.action){
      case 'browser':
        if(session?.temporary&&m.op!=='status')throw Error('临时协助不支持浏览器授权')
        return browser.command(m)
      case 'usbComponent':{
        const report=text=>send({type:'usbComponent',text})
        if(!win32||maintaining||installing)return report('当前不能维护 USB 组件。')
        if(m.operation==='check')return report(await probeWindowsUsb(USB_HELPER_PIPE))
        if(m.operation==='receiver'){
          if(changing||session?.temporary||usbBusy.size)return report('请先结束临时协助或归还 USB 设备。')
          maintaining=true
          try{
            // Retry only the controller. Never elevate to a service repair on a pipe error.
            await prepare(app,USB_HELPER_PIPE,()=>!closing,{installed:()=>true})
            receiverFailed=false;session?.socket?.refreshUsb?.()
            report('USB 接收主控已就绪。')
          }catch(error){receiverFailed=true;report(error.message)}
          finally{maintaining=false;status()}
          break
        }
        if(session)return report('请先断开连接，再维护 USB 组件。')
        maintaining=true
        try{report(await maintenance(app,m.operation))}
        catch{report('无法验证或启动 USB 系统服务，请使用完整的新版安装包。')}
        finally{maintaining=false;status()}
        break
      }
      case 'painted':activity.painted(m.id,m.edge);break
      case 'allowAccessRequests':return setRequests(m.value)
      case 'accessDecision':return answer(session,m.requestId,m.allow===true)
      case 'permissions':return changePermission(m.key,m.value)
      case 'acceptTrust':{
        if(session?.temporary||changing||session&&!['online','paused'].includes(session.state))throw Error('当前不能确认长期授权')
        if(prefs.master&&prefs.ssh)return status()
        savePrefs({...prefs,master:true,ssh:true})
        session?.socket?.refreshUsb?.();session?.socket?.reportPolicy?.();status();break
      }
      case 'probe':case 'trustServer':case 'saveServer':return serverCommand(m)
      case 'removeHistory':
        if(typeof m.url!=='string'||m.url===saved()||m.url===session?.address)throw Error('请选择历史记录')
        invalidate(m.url);updateHistory(m.url);status();break
      case 'switch':
      case 'forget':{
        if(session?.temporary)throw Error('请先结束临时协助')
        const url=saved()
        if(!url || (m.url && m.url!==url))throw Error('配对状态已改变')
        invalidate(url);updateHistory(url,m.action==='switch',undefined,pinFor(url))
        if(session)disconnect()
        if(browser.status().enabled)await browser.command({op:'enable',value:false})
        rmSync(join(root,'ssh-server.json'),{force:true})
        rmSync(join(deviceDir,'device.json'),{force:true})
        cacheLabel('','')
        status();send({type:'forgot'});break
      }
      case 'address':{
        let url
        try{url=serverAddress(m.url)}catch{send({type:'invalidAddress'});break}
        send({type:'address',url});break
      }
      case 'discover': {
        const names={}
        try{send({type:'servers',urls:await scan({names}),names})}
        catch{send({type:'servers',urls:[],failed:true})}
        break
      }
      case 'connect':return connect({url:m.url,replaceUrl:m.replaceUrl,password:typeof m.password==='string'?m.password:undefined,
        temporary:m.temporary===true,mode:m.mode,usb:m.usb,usbReceive:m.usbReceive})
      case 'reconnect':{
        const url=saved()
        if(!url) throw Error('请先配对服务器')
        return connect({url,restore:true,paused:m.paused===true})
      }
      case 'pause':
        if(session?.state==='online'){
          cancelPush();pauses++;session.paused=true;session.state='paused'
          dismiss(session,session.prompt?.requestId)
          if(session.preview)session.preview.viewers=0
          session.socket?.cancelSSH?.();session.socket?.cancelCalls?.();session.socket?.refreshUsb?.();session.socket?.reportPolicy?.();status()
        }
        break
      case 'resume':if(session?.state==='paused'){session.paused=false;session.state='online';session.socket?.refreshUsb?.();session.socket?.reportPolicy?.();status()}break
      case 'disconnect':disconnect();break
      case 'silentUpdate':{
        if(typeof m.value!=='boolean'||installing)throw Error('无法修改更新设置')
        mkdirSync(root,{recursive:true})
        writeFileSync(settings+'.tmp',JSON.stringify({silentUpdate:m.value}),{mode:0o600})
        renameSync(settings+'.tmp',settings)
        silentUpdate=m.value;generation++;status()
        if(silentUpdate)void checkUpdates(true,true)
        break
      }
      case 'update':return checkUpdates()
      case 'quit':closing=true;disconnect();browser.close();break
    }
  }
  return {command,status,checkUpdates,recoveryState:()=>closing||installing||session?.temporary?null:session?.paused?'paused':session?.state}
}

export function recoverTray(root,state,now,launch){
  if(!['online','retrying','paused'].includes(state))return false
  try{
    const file=join(root,'tray-restarts.json')
    const recent=existsSync(file)?JSON.parse(readFileSync(file,'utf8')).filter(t=>now-t<120000):[]
    if(recent.length>=3)return false
    writeFileSync(file,JSON.stringify([...recent,now]),{mode:0o600})
    launch(state==='paused'?'--paused':'--connect-cua')
    return true
  }catch{return false}
}

// Dispatch in receive order, but never hold the pipe behind TLS, a driver startup
// or a local UAC dialog. Session ownership and the permission lock live in controller.
export async function servePanel(input,ctl,send){
  const fail=e=>send({type:'error',text:e.message})
  for await(const line of input){
    try{
      const msg=JSON.parse(line)
      if(['update','discover','usbComponent','probe','trustServer','permissions','connect','reconnect'].includes(msg.action)){
        void ctl.command(msg).catch(fail)
        continue
      }
      await ctl.command(msg);if(msg.action==='quit')break
    }catch(e){fail(e)}
  }
}

if(import.meta.main){
  process.env.CW_DRIVER=join(import.meta.dirname,'..','..','driver','cua-driver.exe')
  const send=m=>process.stdout.write(JSON.stringify(m)+'\n')
  const dev=metadata.dev===true
  const product=dev?'CloudWorkDev':'CloudWork'
  if((process.argv[2]==='--dev')!==dev)throw Error('启动器与客户端通道不一致')
  if(dev)delete process.env.CW_USB_HELPER
  const root=join(process.env.LOCALAPPDATA,product,'data')
  const ctl=controller(root,send)
  // Old verified directories can contain a complete user installation. Never prune by name.
  const input=createInterface({input:process.stdin,crlfDelay:Infinity})
  process.stdout.on('error',()=>{})
  let quitRequested=false
  input.on('line',line=>{try{if(JSON.parse(line).action==='quit')quitRequested=true}catch{}})
  input.once('close',()=>{
    const state=quitRequested?null:ctl.recoveryState()
    void ctl.command({action:'quit'})
    if(process.platform==='win32'&&state)setTimeout(()=>recoverTray(root,state,Date.now(),arg=>{
      const tray=join(import.meta.dirname,'..','..',product+'.exe')
      spawnProcess(tray,[arg],{detached:true,stdio:'ignore'}).unref()
    }),750)
    setTimeout(()=>process.exit(),1200).unref()
  })
  ctl.status()
  const automatic=()=>void ctl.checkUpdates(true)
  if(!dev){
    setTimeout(automatic,12000).unref()
    setInterval(automatic,3600000).unref()
  }
  await servePanel(input,ctl,send)
}
