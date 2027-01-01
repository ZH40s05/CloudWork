import {desktopServices} from '../../packages/protocol/device-channel.mjs'
import {deviceProfile,policyOf} from '../permissions.mjs'
import {usbDescriptor} from './capabilities.mjs'
import {browserTools} from '../../packages/protocol/browser.mjs'
import {sshTool} from '../../packages/protocol/ssh.mjs'
import {transferTools} from '../files.mjs'

// The caller has already verified identity and validated the desktop/mobile offer.
// Derive only the existing wire decisions; do not retain credentials or mutate the offer.
export function negotiateServices(msg,{temporary,dev,mobile,tls,tools}){
  const profile=deviceProfile(msg,dev)
  if(mobile){
    profile.traits=mobile.traits;profile.windowsUpdates=false
    profile.available={cua:mobile.traits.input,foreground:mobile.traits.input,usb:false,usbReceive:false}
  }
  const policyV=mobile?3:msg.policy===undefined?0:msg.policyV===2?2:1
  const legacyGuest=temporary&&policyV!==2
  const managed=msg.policy!==undefined
  const signed=!!msg.publicKey&&!!tls
  const desktop=policyV===2&&signed
  const accessRequests=desktop&&!temporary
  const services=desktopServices(msg,{policyV,signed,identity:msg.publicKey,temporary,transfer:msg.sshExec})
  const {files}=services,browserV=services.browser?1:undefined
  const popup=accessRequests&&msg.accessPromptV===1
  const offered=[...tools]
  if(browserV){profile.available.browser=true;offered.push(...browserTools)}
  if(files)offered.push(...transferTools.filter(t=>t.name!=='browser_upload'||browserV))
  if(!legacyGuest&&signed&&msg.sshExec===true)offered.push(sshTool)
  let updateTransport
  if(profile.windowsUpdates&&!dev&&accessRequests&&msg.sshExec===true){
    if(msg.managedUpdateV===1)updateTransport=msg.updatePushV===1?'push':'native'
    else if(msg.managedUpdateV===undefined&&msg.updateV===undefined&&msg.previewV===1)updateTransport='legacy'
  }
  const input=profile.available.foreground&&msg.previewInputV===1
  return {
    state:{...profile,temporary,dev,devBuild:dev?msg.devBuild:undefined,offered,policyV,managed,
      policy:mobile?.policy??(managed?policyOf(msg.policy,legacyGuest):null),paused:msg.paused===true,
      accessRequests,browserV,updateTransport,clientPopup:popup,clientNotice:accessRequests&&msg.accessNoticeV===1,
      allowAccessRequests:!popup||msg.allowAccessRequests===true,names:msg.serverNames===true,
      batchChecks:msg.batchChecks===true,longInput:msg.longInput===true,
      batteryV:mobile&&msg.batteryV===1?1:undefined,assistEndV:temporary&&msg.assistEndV===1?1:undefined,
      reportedUsb:legacyGuest?null:usbDescriptor(msg.usb),usbPaused:msg.usb?.paused===true},
    files,monitor:services.monitor,
    preview:services.preview?{input,touch:input&&msg.previewTouchV===1,snapshots:msg.previewSnapshotV===1}:null
  }
}
