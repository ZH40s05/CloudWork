import {accessSync,constants,statSync} from 'node:fs'
import {dirname,resolve} from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {randomUUID} from 'node:crypto'

const run=promisify(execFile)
const bounded={timeout:5000,maxBuffer:65536,killSignal:'SIGKILL'}

// CLI only: preflight the responsible terminal without prompting or collecting a frame.
// The menu-bar host reports its own native preflight instead. The driver and TCC
// remain authoritative at operation time, even after a successful host preflight.
export async function terminalAccess(invoke=run){
  const script=[
    "ObjC.import('ApplicationServices')", "ObjC.import('CoreGraphics')",
    'JSON.stringify({accessibility:!!$.AXIsProcessTrusted(),screen:!!$.CGPreflightScreenCaptureAccess()})'
  ].join(';')
  const {stdout}=await invoke('/usr/bin/osascript',['-l','JavaScript','-e',script],bounded)
  return JSON.parse(stdout)
}

async function missingAccess(probe){
  try{
    const state=await probe()
    if(state.accessibility!==true)return '未授权辅助功能'
    if(state.screen!==true)return '未授权屏幕录制'
    return ''
  }catch{return '无法核实辅助功能和屏幕录制权限'}
}

// No desktop request may make a shell-only CLI depend on a GUI session.
export async function desktopIssue({platform=process.platform,env=process.env,probe=terminalAccess,invoke=run}={}){
  if(platform==='linux'&&!env.DISPLAY&&!env.WAYLAND_DISPLAY)return '没有图形会话'
  const driver=env.CW_DRIVER||'cua-driver'
  const paths=driver.includes('/')?[resolve(driver)]:(env.PATH||'').split(':').filter(Boolean).map(dir=>resolve(dir,driver))
  const executable=paths.find(file=>{
    try{accessSync(file,constants.X_OK);return statSync(file).isFile()}catch{return false}
  })
  if(!executable)return '未找到可执行的 Cua 驱动'
  if(platform!=='darwin')return ''
  const target=executable.endsWith('/CuaDriver.app/Contents/MacOS/cua-driver')?dirname(dirname(dirname(executable))):executable
  try{await invoke('/usr/bin/codesign',['--verify','--strict','--all-architectures',target],bounded)}
  catch{return 'Cua 驱动签名校验未通过'}
  return missingAccess(probe)
}

// Reuse the paired socket and its existing retry rules. Never initiate a new
// connection from a wake event; a late pong must belong to this exact probe.
export function watchWake(socket,{now=Date.now,timeout=5000}={}){
  let last=now(),ticket,deadline
  function wake(){
    last=now()
    if(socket.readyState!==1||ticket)return
    ticket=Buffer.from(randomUUID())
    deadline=setTimeout(()=>{if(socket.readyState===1)socket.terminate()},timeout).unref()
    try{socket.ping(ticket)}catch{socket.terminate()}
  }
  function pong(bytes){
    if(ticket&&ticket.equals(bytes)){clearTimeout(deadline);ticket=null}
  }
  function tick(){
    const time=now()
    if(time-last>10000)wake()
    last=time
  }
  const timer=setInterval(tick,3000).unref()
  socket.on('pong',pong)
  socket.once('close',()=>{clearInterval(timer);clearTimeout(deadline);socket.off('pong',pong)})
  return {wake,tick}
}

// Intersect host readiness with the local ceiling, not the saved user intent.
// Preserve restrictions on non-desktop lanes, especially pause and SSH.
export async function portableSession(options,{start,notice,probe=terminalAccess,platform=process.platform,
  inspect=desktopIssue,bind=()=>{},status=()=>{}}){
  const {ui}=options
  const issue=ui.available.cua?await inspect({platform,probe}):null
  if(!ui.current())throw Error('连接已取消')
  let denied=!!issue
  const reason=text=>text+'，本次不开放桌面控制。请在本机检查后重新连接。'
  if(denied&&options.cua)notice(reason(issue))
  const active=()=>!denied&&ui.current()
  const socket=await start({...options,cua:!denied&&options.cua,ui:{...ui,
    available:denied?{...ui.available,cua:false,foreground:false}:ui.available,
    policy:()=>denied?{...ui.policy(),cua:false,foreground:false}:ui.policy(),
    isActive:lane=>(lane!=='cua'||active())&&ui.isActive(lane),
    foregroundAllowed:()=>active()&&ui.foregroundAllowed(),
    async setPermission(key,value){
      if(denied&&key==='mode'&&value!=='terminal')throw Error('本机桌面控制不可用')
      return ui.setPermission(key,value)
    }
  }})
  if(!ui.current())return socket
  const {wake}=watchWake(socket)
  let checking=false
  async function refresh(){
    if(checking||platform!=='darwin'||!ui.available.cua||!active())return
    checking=true
    const lost=await missingAccess(probe)
    checking=false
    if(!lost||!active()||socket.readyState>1)return
    denied=true
    socket.cancelCalls?.('cua')
    // Only retire the old connection when a peer cannot refresh its tool list.
    // This keeps unrelated SSH, file transfers and pause state intact.
    status()
    if(socket.setCua&&socket.reportPolicy){
      try{
        socket.reportPolicy()
        await socket.setCua(false)
        if(ui.current())notice(reason(lost))
        return
      }catch{}
    }
    socket.terminate()
    notice(lost+'，已停止桌面控制并断开旧连接。')
  }
  if(platform==='darwin'&&ui.available.cua&&!denied){
    // Cover revocation during asynchronous driver startup as well as CLI use.
    if(probe===terminalAccess){
      const timer=setInterval(refresh,15000).unref()
      socket.once('close',()=>clearInterval(timer))
    }else void refresh()
  }
  bind({current:ui.current,denied:()=>denied,refresh,wake})
  return socket
}
