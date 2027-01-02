import {allowed,channel} from '../../packages/protocol/policy.mjs'
import {isBrowser} from '../../packages/protocol/browser.mjs'

// These switches only apply to legacy peers without a negotiated policy.
export const legacyAccess=Object.freeze({master:true,cua:true,usb:false})

// Only the desktop adapter accepts a device tool list. Mobile offers are built by androidProfile.
export function deviceTools(tools,allowTasks){
  const offered=tools.filter(t=>allowed.has(t.name)||(allowTasks&&t.name==='project_task'))
    .map(({name,description,inputSchema})=>({name,description,inputSchema}))
  if(offered.some(t=>allowed.has(t.name))&&!offered.some(t=>t.name==='run_steps'))throw Error()
  return offered
}

// Unknown descriptor fields are dropped. The Windows variant and component flags pass only with exact types.
export function usbDescriptor(value){
  if(![undefined,'win32','linux'].includes(value?.platform)||value?.protocol!=='usbip-1.1.1'||
    !['enabled','canImport','canExport'].every(key=>typeof value[key]==='boolean'))return null
  const {platform,protocol,enabled,canImport,canExport,variant,builtin,components}=value
  const descriptor={platform:platform==='win32'?'win32':'linux',protocol,enabled,canImport,canExport,
    lifecycle:value.lifecycle===1?1:0}
  if(platform==='win32'&&value.cdcV===1)descriptor.cdcV=1
  if(variant==='modern'||variant==='legacy')descriptor.variant=variant
  if(platform==='linux'&&typeof builtin==='boolean')descriptor.builtin=builtin
  if(typeof components?.client==='boolean'&&typeof components.server==='boolean'){
    descriptor.components={client:components.client,server:components.server}
  }
  return descriptor
}

function effectiveUsb(peer,access){
  const reported=peer.reportedUsb
  if(!reported)return reported
  // V2 supports receive-only. Older clients tie reception to their share switch.
  const receive=peer.policyV===2?access.usbReceive:access.usb&&peer.policy?.usbReceive!==false
  return {...reported,
    canExport:peer.available.usb&&reported.canExport&&access.usb===true,
    canImport:peer.available.usbReceive&&reported.canImport&&receive
  }
}

function toolEnabled(peer,access,name){
  if(peer.mobile)return true // Fixed at pairing; changes require a new local session.
  if(name==='browser_upload')return peer.browserReady&&peer.browserFlowV===1
  if(name==='file_push'||name==='file_pull')return access.ssh===true
  if(isBrowser(name))return peer.browserReady===true
  if(name==='project_task')return !peer.temporary&&!peer.tasksBlocked&&access.tasks!==false
  if(name==='ssh_exec')return peer.policy?.ssh!==false
  return peer.available.cua&&access.cua===true
}

// Pure projection of validated inputs. Keep raw offers and hardware readiness for later grants.
export function projectAccess(peer,saved=legacyAccess){
  const access=peer.policy??saved
  const enabled=!peer.paused&&!peer.restrict&&access.master===true
  const usb=effectiveUsb(peer,access)
  return {
    enabled,usb,
    usbEnabled:enabled&&usb?.enabled===true&&!!(usb.canImport||usb.canExport),
    tools:enabled?peer.offered.filter(t=>toolEnabled(peer,access,t.name)):[],
    monitor:enabled&&access.ssh===true,
    preview:enabled&&!!access.ssh,
    input:!!(access.cua&&access.foreground),
    stopSsh:!enabled||peer.policy?.ssh===false
  }
}

// This summary describes availability, not authority to execute a call.
export function capabilityNames(peer){
  if(!peer)return []
  if(peer.mobile)return ['command','screen','cua'].filter(k=>peer.enabled&&peer.policy[k])
  const names=new Set(peer.tools.map(t=>channel(t.name)))
  if(peer.usbEnabled&&!peer.usbPaused)names.add('usb')
  return [...names]
}
