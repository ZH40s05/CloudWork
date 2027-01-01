import {randomBytes} from 'node:crypto'

// One request table per authenticated endpoint, including the local adapter.
// Correlation is not a lease: cancelling a request does not prove native release.
export function usbRpc(send,onClosed){
  const pending=new Map()
  function finish(key,error,value){
    const request=pending.get(key)
    if(!request)return
    pending.delete(key)
    clearTimeout(request.timer)
    if(error)request.reject(error)
    else request.resolve(value)
  }

  function usbCall(message,expect){
    const key=randomBytes(24).toString('base64url')
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>finish(key,Error('USB/IP 端点响应超时')),35000).unref()
      pending.set(key,{leaseId:message.leaseId,expect,timer,resolve,reject})
      try{
        Promise.resolve(send({...message,key})).catch(error=>finish(key,error))
      }catch(error){finish(key,error)}
    })
  }

  function usbReply(message){
    if(message.op==='closed'){onClosed(message.leaseId,message.cleanupError);return}
    const request=pending.get(message.key)
    if(!request||request.leaseId!==message.leaseId)return
    if(message.op==='error'){
      const detail=typeof message.error==='string'?message.error.slice(0,512):'USB/IP 端点错误'
      finish(message.key,Error(detail))
    }else if(message.op===request.expect)finish(message.key,null,message)
  }

  function cancelUsb(leaseId){
    for(const [key,request] of pending){
      if(leaseId===undefined||request.leaseId===leaseId)finish(key,Error('USB/IP 请求已取消'))
    }
  }
  return {usbCall,usbReply,cancelUsb}
}
