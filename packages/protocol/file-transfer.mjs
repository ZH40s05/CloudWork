import {traffic} from './traffic-scheduler.mjs'
import {hex,block,validSize} from './file-store.mjs'
import {randomUUID} from 'node:crypto'
const magic=Buffer.from('CWFILE1:'),header=magic.length+36+4
export const fileFrame=b=>b.length>=magic.length&&b.subarray(0,magic.length).equals(magic)
export const ticket=id=>typeof id==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)
export const metadata=m=>m&&hex(m.sha256)&&validSize(m.size)
export const operation=name=>['file_push','file_pull','browser_upload'].includes(name)
export function frame(id,offset,data){
  if(!ticket(id)||!validSize(offset)||!Buffer.isBuffer(data)||!data.length||data.length>block)throw Error('文件帧无效')
  const b=Buffer.allocUnsafe(header+data.length)
  magic.copy(b);b.write(id,magic.length,36,'ascii');b.writeUInt32BE(offset,header-4);data.copy(b,header)
  return b
}
export function packet(raw){
  if(!fileFrame(raw)||raw.length<=header||raw.length>header+block)throw Error('文件帧大小无效')
  const id=raw.toString('utf8',magic.length,header-4)
  if(!ticket(id))throw Error('文件帧编号无效')
  return {id,offset:raw.readUInt32BE(header-4),data:raw.subarray(header)}
}
export const message=m=>JSON.stringify({file:m})
// One outstanding block per device; a cancelled or late response cannot advance another block.
export function fileLane(socket){
  let waiting
  function receive(m){if(waiting&&m?.id===waiting.id)waiting.finish(m)}
  function ask(payload,signal){
    signal.throwIfAborted()
    if(waiting||socket.readyState!==1)throw Error('文件通道忙或已断开')
    const id=randomUUID(),bytes=payload.data?frame(id,payload.offset,payload.data):message({...payload,id})
    return new Promise((resolve,reject)=>{
      function finish(reply){
        if(waiting?.id!==id)return
        waiting=null;clearTimeout(timer);signal.removeEventListener('abort',abort)
        if(!reply||reply.error)reject(Error(reply?.error==='exists'?'目标已存在，请更换文件名':reply?.error==='invalid'?'文件、路径或摘要校验失败':'传输中断，请核实目标状态；未完成的普通文件可用相同参数续传'))
        else resolve(reply)
      }
      const abort=()=>finish(null),timer=setTimeout(abort,45000).unref()
      waiting={id,finish};signal.addEventListener('abort',abort,{once:true})
      try{
        if(!payload.data)socket.send(bytes)
        else if(!traffic(socket).enqueue(null,bytes,()=>waiting?.id===id&&!signal.aborted))abort()
      }catch{abort()}
    })
  }
  return {receive,ask,stop:()=>waiting?.finish(null)}
}
