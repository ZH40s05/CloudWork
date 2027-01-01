import {existsSync,mkdirSync,writeFileSync,readFileSync,lstatSync,renameSync,unlinkSync} from 'node:fs'
import {hostname,homedir} from 'node:os'
import {dirname,join,resolve} from 'node:path'
import {randomUUID} from 'node:crypto'
import {createInterface} from 'node:readline'
import {controller,servePanel} from '../windows/tray.mjs'
import {startDevice} from '../../packages/client-core/device.mjs'
import {privateHome} from './client.mjs'
import {desktopIssue,portableSession} from './session.mjs'
import {screenTools,previewLaunch} from './desktop.mjs'
import metadata from '../../package.json' with {type:'json'}

function replace(path,data){
  mkdirSync(dirname(path),{recursive:true,mode:0o700})
  const temp=path+'.'+randomUUID()
  writeFileSync(temp,data,{mode:0o600,flag:'wx',flush:true})
  renameSync(temp,path)
}

// Executable tokens in .desktop files are not POSIX shell strings.
export function desktopEntry(path,login=false){
  if(/[\x00-\x1f]/.test(path))throw Error('不支持此安装路径')
  const exec=path.replace(/%/g,'%%').replace(/["$`\\]/g,s=>'\\'+s).replaceAll('\\','\\\\')
  return ['[Desktop Entry]','Type=Application','Name=CloudWork','Comment=服务器连接与远程协助',
    'Exec="'+exec+'"'+(login?' --login':''),'Terminal=false','Icon=network-workgroup',
    'Categories=Network;RemoteAccess;','StartupWMClass=CloudWork','X-CloudWork-Owner=client',''].join('\n')
}

export function integration(base,{home=homedir(),config=process.env.XDG_CONFIG_HOME,platform=process.platform}={}){
  const mac=platform==='darwin'
  const file=mac?join(home,'Library/LaunchAgents/io.cloudwork.Client.plist'):
    join(config||join(home,'.config'),'autostart/io.cloudwork.Client.desktop')
  const path=mac?join(base,'Contents/MacOS/CloudWork'):join(base,'cloudwork-client')
  const xml=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  const enabled=()=>{
    const stat=lstatSync(file,{throwIfNoEntry:false})
    if(!stat)return false
    if(!stat.isFile()||stat.uid!==process.getuid()||!readFileSync(file,'utf8').includes(mac?'<!-- CloudWork Client -->':'X-CloudWork-Owner=client'))
      throw Error('登录项由其他程序管理，未覆盖')
    return true
  }
  function set(value){
    const active=enabled()
    if(!value){if(active)unlinkSync(file);return}
    replace(file,mac?`<?xml version="1.0" encoding="UTF-8"?>\n<!-- CloudWork Client -->\n<plist version="1.0"><dict><key>Label</key><string>io.cloudwork.Client</string><key>ProgramArguments</key><array><string>${xml(path)}</string><string>--login</string></array><key>RunAtLoad</key><true/></dict></plist>\n`:desktopEntry(path,true))
  }
  return {set,enabled}
}

export function panel({base,dir,send,login=false,start=startDevice,autostart=integration(base),tools=screenTools(),
  platform=process.platform,inspect=desktopIssue}){
  privateHome(dir)
  const root=join(dir,'panel')
  privateHome(root)
  const state=join(root,'startup.json')
  let intent='disconnected',ready=false,closing=false,initial=true,loginEnabled=false,last
  try{loginEnabled=autostart.enabled()}catch{}
  if(existsSync(state)){
    try{intent=JSON.parse(readFileSync(state,'utf8')).intent}catch{}
  }
  const remember=value=>{
    if(intent===value)return
    replace(state,JSON.stringify({intent:value}));intent=value
  }
  const usb=platform==='linux'&&!!process.env.CW_USB_HELPER
  let session,access
  const probe=platform==='darwin'?()=>access:undefined
  const unavailable=()=>session?.current()&&session.denied()
  const info=()=>send({type:'info',machine:hostname(),portable:true,usbAvailable:usb,canPreview:tools.capture,login:loginEnabled,canUpdate:false})
  const notice=text=>send({type:'notice',text})
  const startSession=options=>{
    if(!tools.capture){delete options.ui.previewAllowed;delete options.ui.previewStatus}
    else {options.ui.previewLaunch=previewLaunch;options.ui.previewInput=tools.input}
    return portableSession(options,{start,platform,probe,inspect,notice,status:ctl.status,bind:value=>{session=value}})
  }
  const emit=m=>{
    if(!ready||closing)return
    if(m.type==='activity'){queueMicrotask(()=>void ctl.command({action:'painted',id:m.id}));return}
    if(['accessNotice','update','updateFailed','updateAvailable','usbComponent'].includes(m.type)){
      if(m.type==='accessNotice')send({type:'show'})
      return notice(m.text+(m.type==='updateAvailable'?' · 请从发行页下载对应系统版本。':''))
    }
    if(m.type==='status'){
      if(unavailable())m={...m,cua:false,foreground:false,mode:'terminal'}
      if(!m.temporary&&['online','paused'].includes(m.state)){
        try{remember(m.state)}catch{notice('无法保存重连设置，请检查目录权限。')}
      }
      if(m.temporary&&m.state==='waiting')send({type:'show'})
      last=m
    }
    if(m.type==='forgot')remember('disconnected')
    send(m)
  }
  const ctl=controller(root,emit,{nativePrompts:true,deviceDir:dir,start:startSession,platform,
    available:{cua:true,foreground:true,usb,usbReceive:usb}})
  async function command(m){
    if(closing)return
    switch(m.action){
      case 'hostAccess':{
        if(platform!=='darwin')return
        access={accessibility:m.accessibility===true,screen:m.screen===true}
        if(session?.current())await session.refresh()
        return
      }
      case 'hostWake':if(session?.current())session.wake();return
      case 'permissions':
        if(m.key==='mode'&&m.value!=='terminal'&&unavailable())throw Error('请检查本机桌面权限并重新连接。')
        break
      case 'ready':{
        ready=true;info();ctl.status()
        if(!initial)return
        initial=false
        if(last?.bound&&['online','paused'].includes(intent))return ctl.command({action:'reconnect',paused:intent==='paused'})
        if(login)send({type:'show'})
        return
      }
      case 'login':
        if(typeof m.value!=='boolean')throw Error('无效的启动设置')
        autostart.set(m.value);loginEnabled=m.value;info();return
      case 'check':{
        const issue=await inspect({platform,probe})
        if(platform==='darwin')return notice(issue||'Cua 驱动签名和本机辅助功能、屏幕录制预检通过。')
        const driver=issue||'已安装'
        return notice('Cua 驱动：'+driver+' · '+(tools.capture?'X11 实时预览就绪'+(tools.input?'，支持输入':'，缺少 xdotool 输入'):
          '预览需 X11 和 FFmpeg，输入需 xdotool'))
      }
      case 'checkUsb':return notice(usb?'已配置 Linux USB/IP 助手':'未配置 CW_USB_HELPER')
      case 'removePair':return ctl.command({...m,action:'forget'})
      case 'disconnect':if(!last?.temporary)remember('disconnected');break
      case 'connect':if(!m.temporary&&last?.bound&&m.url===last.host&&!m.password)return ctl.command({action:'reconnect'});break
      case 'pause':if(!last?.temporary&&last?.state==='online')remember('paused');break
      case 'silentUpdate':throw Error('请使用对应系统的安装包更新')
      case 'quit':closing=true;break
    }
    return ctl.command(m)
  }
  return {command,check:()=>ctl.checkUpdates(true)}
}

if(import.meta.main){
  process.umask(0o077)
  delete process.env.CW_ENROLLMENT_PASSWORD
  const base=resolve(import.meta.dirname,'../..')
  process.env.CW_DRIVER??=join(base,'driver',process.platform==='darwin'?'CuaDriver.app/Contents/MacOS/cua-driver':'cua-driver')
  if(process.argv[2]==='--register'){
    const file=join(process.env.XDG_DATA_HOME||join(homedir(),'.local/share'),'applications/io.cloudwork.Client.desktop')
    if(existsSync(file)&&!readFileSync(file,'utf8').includes('X-CloudWork-Owner=client'))throw Error('不能覆盖其他程序的启动项')
    replace(file,desktopEntry(join(process.argv[3]||base,'cloudwork-client')))
  }else{
    const dir=resolve(process.env.CW_HOME||join(homedir(),'.cloudwork-client'))
    const send=m=>process.stdout.write(JSON.stringify(m)+'\n')
    const input=createInterface({input:process.stdin,crlfDelay:Infinity})
    const ctl=panel({dir,base:process.env.CW_CLIENT_ENTRY||base,login:process.argv[2]==='--login',send})
    const quit=()=>{void ctl.command({action:'quit'});setTimeout(()=>process.exit(),1200).unref()}
    input.once('close',quit);process.stdout.once('error',quit)
    process.once('SIGTERM',quit);process.once('SIGINT',quit)
    if(!metadata.build){setTimeout(ctl.check,12000).unref();setInterval(ctl.check,3600000).unref()}
    await servePanel(input,ctl,send);quit()
  }
}
