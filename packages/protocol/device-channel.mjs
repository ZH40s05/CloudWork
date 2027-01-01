import {fileFrame,packet} from './file-transfer.mjs'
import {updateFrame} from './update-transfer.mjs'
import {usbFrame} from './usb.mjs'

// One /device socket. A recognized but unavailable lane must never fall through to another.
// Authentication and direction are checked by the owner. Only the lane parses its payload.
export function routeBinary(raw,lanes){
  if(fileFrame(raw)&&lanes.file)return lanes.file(packet(raw))
  if(updateFrame(raw)&&lanes.update)return lanes.update(raw)
  if(usbFrame(raw)&&lanes.usb)return lanes.usb(raw)
  throw Error('设备二进制通道不可用')
}

// Common v2 contract, evaluated both on the signed offer and on the paired reply.
// v1 may report policy but has no independent USB receive or optional data services.
export function desktopServices(message,{policyV,signed,identity,temporary,transfer}){
  const v2=policyV===2, trusted=v2&&!!signed, permanent=trusted&&!temporary
  return {
    files:permanent&&transfer===true&&message.fileV===1,
    browser:permanent&&message.browserV===1,
    preview:trusted&&message.previewV===1,
    monitor:v2&&!!identity&&message.monitorV===1,
  }
}
