import {usbManager,USB_HELPER_PIPE,windowsUsbPresent} from '../packages/protocol/usb-endpoint.mjs'
import {usbRpc} from './transport/usb-rpc.mjs'

// A Hub is an endpoint too. The native service is machine-wide, the grants and journal are not.
export function localUsbEndpoint({settings,save,journal,router,platform=process.platform,
  helper=process.env.CW_USB_HELPER??(platform==='win32'?USB_HELPER_PIPE:''),probe=windowsUsbPresent}){
  const local={id:'server',usbEnabled:false,usb:null,refreshUsb:()=>settings.receive||settings.enabled?check():undefined,
    ...usbRpc(m=>manager.receive(m),(id,error)=>router().closed(local,id,error)),
    receiveBinary:data=>manager.receiveBinary(data)}
  const manager=usbManager({independent:true,helper,enabled:settings.enabled&&!!helper,
    receiveEnabled:settings.receive&&!!helper,commands:platform===process.platform?undefined:{platform},
    send:m=>m.binary?router().relay(local,m.binary):local.usbReply(m.usb)})
  manager.restoreJournal(journal)
  const info=manager.descriptor,configured=!!helper&&info.builtin===true
  const windows=platform==='win32'&&configured
  let available=configured&&!windows,checking,closed=false

  function publish(){
    const enabled=!closed&&available&&info.enabled
    const canExport=enabled&&settings.enabled&&info.canExport
    const canImport=enabled&&settings.receive&&info.canImport
    local.usbEnabled=canImport||canExport
    local.usb={...info,enabled:local.usbEnabled,canImport,canExport}
    if(!closed&&local.usbEnabled&&(info.orphaned?.length||info.releaseProofV))
      router().note(local,info.orphaned??[],info.releaseProofV)
  }
  // No installation or authorization is performed by a probe. Coalesce concurrent UI polls.
  async function check(){
    if(closed||!windows)return
    if(checking)return checking
    checking=(async()=>{
      available=await probe(helper)
      if(!closed&&available&&settings.receive)await manager.onReadinessChange(publish)
      publish()
    })().finally(()=>{checking=undefined})
    return checking
  }
  async function view(){
    await check()
    return {enabled:settings.enabled,receive:settings.receive,available,descriptor:local.usb}
  }
  async function set(key,value){
    const old=settings[key]
    settings[key]=value
    try{save()}catch(e){settings[key]=old;throw e}
    const receive=key==='receive'
    const cleanup=receive?manager.setReceive(value&&configured):manager.setEnabled(value&&configured)
    publish()
    if(!value)void router().disconnected(local,receive?'receive':'send')
    await cleanup
    return view()
  }
  return {local,view,set,start(){
    publish()
    void local.refreshUsb()?.catch(e=>console.error('USB/IP 本机检查失败：'+e.message))
  },close(){
    closed=true;publish();local.cancelUsb()
    void router().disconnected(local)
    return manager.releaseAll()
  }}
}
