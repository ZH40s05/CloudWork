import {createHash} from 'node:crypto'
import {clientVersion,newer,validWindowsPayload} from '../update.mjs'

// A distinct binary lane on the paired device WebSocket. Never a URL, path or command.
const magic=Buffer.from('CWUPD1'), header=magic.length+16+4
export const blockSize=256*1024
const taskBytes=id=>Buffer.from(id.replaceAll('-',''),'hex')
export const updateFrame=raw=>raw.length>=magic.length&&raw.subarray(0,magic.length).equals(magic)
export function validOffer(m){
  return typeof m?.id==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(m.id)&&
    Object.keys(m).length===4&&clientVersion(m.target)&&newer(m.target)&&validWindowsPayload(m)
}

export function encodeBlock(id,bytes,offset){
  const data=bytes.subarray(offset,offset+blockSize)
  const frame=Buffer.allocUnsafe(header+data.length)
  magic.copy(frame);taskBytes(id).copy(frame,magic.length);frame.writeUInt32BE(offset,header-4)
  data.copy(frame,header)
  return frame
}

// One task per tray. Only acknowledge contiguous, complete blocks; never expose a partial file.
export function receiveInstaller(offer,ack,signal){
  if(!validOffer(offer)||signal.aborted)throw Error('invalid update offer')
  const {size,digest}=offer,key=taskBytes(offer.id)
  const hash=createHash('sha256'),result=Promise.withResolvers()
  let bytes=Buffer.allocUnsafe(size),offset=0,timer
  function finish(ok){
    if(!bytes)return
    clearTimeout(timer);signal.removeEventListener('abort',abort)
    if(ok)result.resolve(bytes);else result.reject(Error('incomplete or invalid update'))
    bytes=null
  }
  const abort=()=>finish(false)
  signal.addEventListener('abort',abort,{once:true})
  // The first block may wait for the Hub’s upstream download.
  timer=setTimeout(abort,330000).unref()
  function receive(raw){
    if(!bytes||!updateFrame(raw)||raw.length<header||!raw.subarray(magic.length,header-4).equals(key))return
    const data=raw.subarray(header)
    if(raw.readUInt32BE(header-4)!==offset||data.length!==Math.min(size-offset,blockSize))return abort()
    clearTimeout(timer)
    data.copy(bytes,offset);hash.update(data);offset+=data.length
    if(offset===size){if('sha256:'+hash.digest('hex')!==digest)return abort();finish(true)}
    else timer=setTimeout(abort,40000).unref()
    ack(offset)
  }
  return {receive,result:result.promise}
}
