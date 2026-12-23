import {spawn as spawnProcess} from 'node:child_process'
import {once} from 'node:events'
import {createHash,randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {copyFileSync} from 'node:fs'
import {createInterface} from 'node:readline'
import {join} from 'node:path'
import {existsSync, readFileSync, rmSync, mkdirSync, writeFileSync, renameSync} from 'node:fs'
import {startDevice} from '../../packages/client-core/device.mjs'
import {maintainUsb,prepareReceiver} from './usb-maintenance.mjs'
import {probeWindowsUsb} from '../../packages/protocol/usb-endpoint.mjs'
import {desktopReader,withDesktopFrame} from './desktop-capture.mjs'
import {discover} from '../../packages/client-core/discovery.mjs'
import {current as clientVersion,latest,newer,updateMessage,stableRelease,windowsInstaller} from '../../packages/update.mjs'

// Only send risk and native target IDs over the private tray pipe, never input text.
export function activityFor({name,arguments:a}){
  if(['ssh_exec','project_task','list_apps','list_windows','get_guide'].includes(name))return {mode:'background'}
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
  const text=value?.trim()
  if(!text)throw Error('请先选择服务器，或输入主机名或 IP 地址。')
  try{
    const url=new URL(text.includes('://')?text:'wss://'+text)
    if(url.username||url.password||url.search||url.hash||!['/','/device'].includes(url.pathname))throw Error()
    if(url.protocol!=='wss:'&&!(url.protocol==='ws:'&&url.hostname==='127.0.0.1'))throw Error()
    if(!text.includes('://')&&!url.port&&!/:443(?:\/|$)/.test(text))url.port='7576'
    url.pathname='/device'
    return url.href
  }catch{throw Error('地址格式不正确。可输入主机名、IP 或完整的 wss:// 地址。')}
}

function connectionHint(code,bound){
  if(['ENOTFOUND','EAI_AGAIN'].includes(code))return '找不到主机。请检查名称，或改用 IP 地址。'
  if(['ECONNREFUSED','ETIMEDOUT','EHOSTUNREACH','ENETUNREACH'].includes(code))return '无法访问服务器。请检查网络、端口和服务状态。'
  if(/CERT|TLS|SSL|ISSUER|SELF_SIGNED/.test(code||''))return '无法验证证书。请核对服务器名称和受信任证书。'
  return bound?'未能连接已配对的服务器。请检查服务和设备授权。':'未能连接。请核对服务器地址和设备服务状态。'
}

// The privileged USB helper listens on this pipe; the endpoint reads its path from the environment.
export const USB_HELPER_PIPE='\\\\.\\pipe\\CloudWorkUsbHelper'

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
  maintenance=maintainUsb,prepare=prepareReceiver,platform=process.platform,app=join(import.meta.dirname,'..','..'),exists=existsSync,now=Date.now}={}){
  const win32=platform==='win32'
  const reader=win32?desktopReader(join(app,'CloudWorkCapture.exe')):null
  const activity=activityTracker(send,{reader})
  let session, closing=false, maintaining=false, installing=false, download, generation=0
  let pauses=0,desktopChanges=0
  const settings=join(root,'update-settings.json')
  let silentUpdate=false
  try{silentUpdate=JSON.parse(readFileSync(settings,'utf8')).silentUpdate===true}catch{}
  const checkUpdates=updateChecker(root,send,query,now,async (release,automatic)=>{
    if(closing)return true
    if(download||installing){
      if(!automatic){
        if(download)download.manual=true
        send({type:'update',text:'已有更新任务，空闲时将静默安装。'})
      }
      return true
    }
    if(automatic&&!silentUpdate)return false
    const job=download={manual:!automatic,ticket:generation}
    const allowed=()=>!closing&&(job.manual||job.ticket===generation)
    try{
      if(job.manual)send({type:'update',text:`正在下载 ${release.tag_name}，校验通过后将自动安装。`})
      const bytes=await downloadInstaller(release)
      let notified=false
      while(allowed()){
        if(!maintaining&&(!session||!session.temporary&&session.state==='online')&&(idle??activity.idle)(job.manual?0:60000)){
          installing=true
          await install(root,bytes)
          return true
        }
        if(job.manual&&!notified){
          send({type:'update',text:'下载已校验。等待远程操作结束并解除暂停或重连后安装。'})
          notified=true
        }
        await delay(1000)
      }
    }catch{
      const text=installing?'无法启动安装，请退出占用程序后重试。':'下载或校验失败，未安装。请稍后重试。'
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
  function savePrefs(next,manual=manualOnly){
    try{
      mkdirSync(root,{recursive:true})
      writeFileSync(file+'.tmp',JSON.stringify({...next,policyV:2,manualOnly:manual||undefined}),{mode:0o600})
      renameSync(file+'.tmp',file)
    }catch{status();throw Error('无法保存权限，仍使用原设置')}
    prefs=next;manualOnly=manual
  }
  const saved=()=>{
    const file=join(root,'device','device.json')
    return existsSync(file)?JSON.parse(readFileSync(file,'utf8')).url:''
  }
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
  let history=[]
  try{
    const rows=JSON.parse(readFileSync(historyFile,'utf8'))
    history=rows.filter(r=>{try{return typeof r.name==='string'&&serverAddress(r.url)===r.url}catch{return false}}).slice(0,12)
  }catch{}
  function updateHistory(url,remember=false){
    const rows=history.filter(r=>r.url!==url)
    if(remember&&url)rows.unshift({url,name:label.url===url?label.name||'':''})
    if(!remember&&rows.length===history.length)return
    const next=rows.slice(0,12)
    writeFileSync(historyFile+'.tmp',JSON.stringify(next),{mode:0o600})
    renameSync(historyFile+'.tmp',historyFile);history=next
  }
  function previewReady(s){
    const p=s?.policy??prefs
    return !!(s?.preview?.supported&&s.state==='online'&&!s.paused&&p.master&&p.ssh&&
      s.address.startsWith('wss://')&&(!s.temporary||s.expiresAt>now()))
  }
  const status=()=>{
    const temporary=session?.temporary===true,url=temporary?session.address:saved()
    const p=session?.policy??prefs
    send({type:'status',version:clientVersion,silentUpdate,state:session?.state||'offline',host:url,temporary,
      preview:previewReady(session)?{...session.preview}:undefined,
      policyV:2,mode:modeOf(p),usbExportReady:session?.usbExportReady??null,usbReady:session?.usbReady??null,
      history:temporary?[]:history.filter(r=>r.url!==url),serverName:temporary?session.name||'':url&&label.url===url?label.name||'':'',
      bound:!temporary&&!!url,...p,pauseRequested:session?.paused===true,
      pin:session?.state==='waiting'?session.pin:undefined,expiresAt:session?.expiresAt||0})
  }
  function disconnect(){
    activity.reset()
    const old=session;session=null;clearTimeout(old?.timer);old?.socket?.terminate();status()
  }
  async function connect({url,restore=false,paused=false,password,temporary=false,mode='full',usb=false,usbReceive=false}){
    if(maintaining||installing)throw Error('组件维护期间不能连接')
    if(session) throw Error('请先断开当前设备')
    const manual=serverAddress(url)
    if(!temporary&&saved()&&saved()!==manual)throw Error('请先解除旧配对，再更换服务器。')
    if(!temporary&&manualOnly){
      if(restore)return status()
      savePrefs(prefs,false)
    }
    const s={state:'connecting',address:manual,paused,temporary}
    if(temporary)s.policy={...defaults,...desktop(mode),usb:usb===true,usbReceive:usbReceive===true}
    session=s
    const policy=()=>s.policy??prefs
    status()
    let delay=retryMs
    function lost(_paired,code){
      if(session!==s)return
      s.preview=null
      activity.reset()
      if(temporary||!restore||s.error){
        disconnect()
        send({type:'error',text:s.error||(temporary&&(_paired||s.pin)?'临时协助已结束或过期。':connectionHint(code,!temporary&&!!saved()))});return
      }
      s.usbExportReady=s.usbReady=null
      s.state='retrying';status()
      s.timer=setTimeout(attempt,delay);delay=Math.min(30000,delay*2)
    }
    const ui={
      current:()=>session===s,policy,paused:()=>s.paused,
      restrict(limit){
        if(temporary||session!==s)return
        const next={...prefs}
        for(const key of Object.keys(defaults))if(limit[key]===false)next[key]=false
        if(limit.usb===false)next.usbReceive=false
        if(!next.cua)next.foreground=false
        try{savePrefs(next)}catch(e){s.error=e.message;throw e}
      },
      usbStatus(descriptor){
        if(session!==s)return
        const exportReady=policy().usb?!!descriptor.canExport:null
        const receiveReady=policy().usbReceive?!!descriptor.canImport:null
        if(exportReady===s.usbExportReady&&receiveReady===s.usbReady)return
        s.usbExportReady=exportReady;s.usbReady=receiveReady
        if(!changing)status()
      },
      failed(text){s.error=text.slice(0,256)},
      waiting(pin,expiresAt){if(session===s){Object.assign(s,{state:'waiting',pin,expiresAt});status()}},
      renamed(name){if(session===s){if(temporary)s.name=name;else cacheLabel(s.address,name);status()}},
      paired(address,name='',expiresAt=0){
        if(session!==s)return
        if(temporary){delete s.pin;s.expiresAt=expiresAt;s.name=name}
        else {cacheLabel(address,name);restore=true}
        delay=retryMs
        s.address=address;s.state=s.paused?'paused':'online';status()
      },
      closed:lost,begin:activity.begin,
      setPermission(key,value){
        if(session!==s||s.socket?.readyState!==1)throw Error('连接已结束')
        return changePermission(key,value,true)
      },
      foregroundAllowed(){const p=policy();return p.master && p.cua && p.foreground},
      revision(lane){return lane==='cua'?pauses+desktopChanges:pauses},
      isActive(lane){
        const p=policy()
        if(installing||session!==s||s.state!=='online'||!p.master)return false
        if(temporary&&lane==='tasks')return false
        if(lane==='usb')return p.usb||p.usbReceive
        return lane===undefined||lane==='tasks'||p[lane]===true
      }
    }
    async function attempt(){
      if(session!==s)return
      // The endpoint reads the privileged helper's pipe from the environment when it starts.
      if(win32&&process.env.CW_USB_HELPER===undefined)process.env.CW_USB_HELPER=USB_HELPER_PIPE
      try{
        const p=policy()
        const preview=s.preview={supported:false,viewers:0}
        const current=()=>session===s&&s.preview===preview
        const previewAllowed=()=>current()&&previewReady(s)
        function previewStatus({supported,viewers,error}){
          if(!current())return
          preview.supported=supported===true&&manual.startsWith('wss://')
          preview.viewers=!error&&previewAllowed()&&Number.isSafeInteger(viewers)&&viewers>0?Math.min(viewers,9999):0
          status()
        }
        const options={dir:join(root,'device'),manual,restore,temporary,password:!temporary&&!restore&&!saved()?password:undefined,
          cua:p.cua,usbEnabled:p.usb,usbReceiveEnabled:p.usbReceive,ui:{...ui,previewAllowed,previewStatus}}
        password=undefined
        s.socket=await start(options)
        if(session!==s)s.socket.terminate()
      }catch(e){lost(false,e.code)}
    }
    return attempt()
  }
  let changing=false
  async function changePermission(key,value,remote=false){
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
    changing=true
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
        try{await prepare(app,USB_HELPER_PIPE,current)}finally{maintaining=false}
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
    switch(m.action){
      case 'usbComponent':{
        const report=text=>send({type:'usbComponent',text})
        if(!win32||maintaining||installing)return report('当前不能维护 USB 组件。')
        if(m.operation==='check')return report(await probeWindowsUsb(USB_HELPER_PIPE))
        if(session)return report('请先断开连接，再维护 USB 组件。')
        maintaining=true
        try{report(await maintenance(app,m.operation))}
        catch{report('无法验证或启动 USB 助手，请使用完整的新版安装包。')}
        finally{maintaining=false}
        break
      }
      case 'painted':activity.painted(m.id,m.edge);break
      case 'permissions':return changePermission(m.key,m.value)
      case 'acceptTrust':{
        if(session?.temporary||changing||session&&!['online','paused'].includes(session.state))throw Error('当前不能确认长期授权')
        if(prefs.master&&prefs.ssh)return status()
        savePrefs({...prefs,master:true,ssh:true})
        session?.socket?.refreshUsb?.();session?.socket?.reportPolicy?.();status();break
      }
      case 'removeHistory':
        if(typeof m.url!=='string'||m.url===saved())throw Error('请选择历史记录')
        updateHistory(m.url);status();break
      case 'switch':
      case 'forget':{
        if(session?.temporary)throw Error('请先结束临时协助')
        const url=saved()
        if(!url || (m.url && m.url!==url))throw Error('配对状态已改变')
        updateHistory(url,m.action==='switch')
        if(session)disconnect()
        rmSync(join(root,'ssh-server.json'),{force:true})
        rmSync(join(root,'device','device.json'),{force:true})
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
      case 'connect':return connect({url:m.url,password:typeof m.password==='string'?m.password:undefined,
        temporary:m.temporary===true,mode:m.mode,usb:m.usb,usbReceive:m.usbReceive})
      case 'reconnect':{
        const url=saved()
        if(!url) throw Error('请先配对服务器')
        return connect({url,restore:true,paused:m.paused===true})
      }
      case 'pause':
        if(session?.state==='online'){
          pauses++;session.paused=true;session.state='paused'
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
      case 'quit':closing=true;disconnect();break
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

if(import.meta.main){
  process.env.CW_DRIVER=join(import.meta.dirname,'..','..','driver','cua-driver.exe')
  const send=m=>process.stdout.write(JSON.stringify(m)+'\n')
  const root=join(process.env.LOCALAPPDATA,'CloudWork','data')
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
      const tray=join(import.meta.dirname,'..','..','CloudWork.exe')
      spawnProcess(tray,[arg],{detached:true,stdio:'ignore'}).unref()
    }),750)
    setTimeout(()=>process.exit(),1200).unref()
  })
  ctl.status()
  const automatic=()=>void ctl.checkUpdates(true)
  setTimeout(automatic,12000).unref()
  setInterval(automatic,3600000).unref()
  for await(const line of input){
    try{
      const msg=JSON.parse(line)
      if(['update','discover','usbComponent'].includes(msg.action)){
        void ctl.command(msg).catch(e=>send({type:'error',text:e.message}))
        continue
      }
      await ctl.command(msg);if(msg.action==='quit')break
    }
    catch(e){send({type:'error',text:e.message})}
  }
}
