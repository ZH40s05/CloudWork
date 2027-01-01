import {projectAccess} from './capabilities.mjs'

// Preserve the revocation order. USB cleanup may still need the original authenticated socket.
export function reconcileAccess(peer,{usb,preview},saved){
  const next=projectAccess(peer,saved)
  const previous=peer.usb,wasUsbEnabled=peer.usbEnabled
  peer.usb=next.usb
  if(previous?.canExport&&!next.usb?.canExport)usb.disconnected(peer,'send')
  if(previous?.canImport&&!next.usb?.canImport)usb.disconnected(peer,'receive')

  peer.enabled=next.enabled
  if(!peer.enabled){peer.browserReady=false;peer.power=undefined}
  peer.monitor?.enable(next.monitor)
  if(!next.preview)preview.disable(peer.preview)
  else if(peer.preview?.input&&!next.input)preview.prune()
  peer.usbEnabled=next.usbEnabled
  if(wasUsbEnabled&&!peer.usbEnabled)usb.disconnected(peer)
  if(next.stopSsh)peer.ssh?.stop('SSH 权限已撤销，执行可能已部分完成')

  // Keep revoked lanes occupied. Re-granting must not revive their late replies.
  peer.tools=next.tools
  const active=new Set(peer.tools.map(tool=>tool.name))
  for(const op of peer.pending.values())if(!active.has(op.name))op.revoked=true
  if(peer.transfer&&!active.has(peer.transfer.name))peer.transfer.abort()
}

// Stop ordinary work immediately. A temporary session keeps only its USB receipt path
// until the native release settles or the original socket closes.
export function retireSession(peer,{requests,preview},revoked=false){
  if(peer.retired)return
  peer.retired=true
  peer.enabled=peer.usbEnabled=peer.browserReady=false;peer.tools=[]
  requests.forgetPeer(peer)
  peer.change?.finish('设备已断开，请重新检查权限')
  peer.ssh?.stop()
  peer.transfer?.abort();peer.fileLane?.stop()
  peer.monitor?.enable(false)
  preview.disable(peer.preview)
  for(const op of peer.pending.values()){
    if(revoked)op.revoked=true
    op.finish({isError:true,content:[{type:'text',text:'连接中断，执行结果未知。重新观察，勿重放。'}]})
  }
}
