import {validCommand} from './ssh.mjs'
import {isBrowser,validBrowser} from './browser.mjs'
export function heartbeat(socket,interval=20000){
  let alive=true
  socket.on('pong',()=>{alive=true})
  const timer=setInterval(()=>{
    if(!alive)return socket.terminate()
    alive=false;socket.ping()
  },interval)
  socket.once('close',()=>clearInterval(timer))
}

// These are requests for existing switches, not new execution channels.
export const accessLabels=Object.freeze({cua:'后台桌面控制',foreground:'完整桌面控制（含前台）',
  usb:'共享本机 USB 设备',usbReceive:'接收远端 USB 设备'})
export const validWait=n=>Number.isInteger(n)&&n>=10&&n<=120
export const validAccessId=id=>typeof id==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)
export const validReason=value=>typeof value==='string'&&value.length<=120&&!!value.trim()&&
  !/[\p{C}\p{Zl}\p{Zp}]/u.test(value)
export const accessEnabled=(policy,key)=>key==='foreground'?policy.cua&&policy.foreground:policy[key]===true

export const allowed=new Set(['list_apps','list_windows','get_window_state','run_steps',
  'verify_state','launch_app','bring_to_front','set_window_frame','invoke_menu','get_desktop_state','zoom','get_guide'])
export const channel=name=>name==='file_push'||name==='file_pull'?'files':isBrowser(name)||name==='browser_upload'?'browser':name==='project_task'?'tasks':name==='ssh_exec'?'ssh':name==='android_exec'?'command':'cua'

const steps=new Set(['click','double_click','right_click','set_value','type_text','press_key',
  'hotkey','scroll','drag','move_cursor','get_window_state','zoom'])

const record=value=>value!==null && typeof value==='object' && !Array.isArray(value)

// Decode the three upstream action spellings before checking local delivery policy.
// A check alone is a step; never guess between competing action payloads.
export function decodeStep(step){
  if(!record(step))return null
  const {tool,args,wait_for,expect,timeout_ms,...fields}=step
  const checks={}
  if(wait_for!==undefined){
    if(!record(wait_for))return null
    checks.wait_for=wait_for
  }
  if(expect!==undefined){
    const list=record(expect)?[expect]:expect
    if(!Array.isArray(list)||list.length>4||!list.every(record))return null
    checks.expect=list
  }
  if(timeout_ms!==undefined){
    if(!Number.isInteger(timeout_ms)||timeout_ms<0||timeout_ms>10000)return null
    checks.timeout_ms=timeout_ms
  }
  const keys=Object.keys(fields)
  if(tool!==undefined){
    if(!steps.has(tool)||keys.some(key=>steps.has(key)))return null
    if(args!==undefined && (!record(args)||keys.length))return null
    return {tool,args:args??fields,...checks}
  }
  if(args!==undefined)return null
  if(!keys.length)return (wait_for || checks.expect?.length) ? checks : null
  const [name]=keys
  if(keys.length!==1||!steps.has(name)||!record(fields[name]))return null
  return {tool:name,args:fields[name],...checks}
}

export const maxFrameBytes=12*1024*1024
export const legacyLimit=8192
export function validate({name,arguments:args}) {
  const limit=(isBrowser(name)||name==='run_steps'||name==='verify_state')?65536:legacyLimit
  if(!args || typeof args!=='object' || Array.isArray(args) || JSON.stringify(args).length>limit) return false
  if(isBrowser(name))return validBrowser(name,args)
  if(name==='ssh_exec'||name==='android_exec')return validCommand(args)
  if(name==='project_task') return Object.keys(args).length===1 && typeof args.task==='string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(args.task)
  if(!allowed.has(name)) return false
  if(name!=='run_steps') return true
  return Array.isArray(args.steps) && args.steps.length>0 && args.steps.length<=64 &&
    args.steps.every(step=>decodeStep(step)!==null)
}
