import {channel,decodeStep,legacyLimit} from '../../packages/protocol/policy.mjs'
import {isBrowser} from '../../packages/protocol/browser.mjs'
import {sshCall} from '../ssh.mjs'

// One operation per lane, scoped to the original connection. Never replay after timeout.
export function deviceCalls(peer,current,secret){
  const {socket}=peer,pending=new Map()
  function reply({key,result}){
    if(!Array.isArray(result?.content))return
    for(const op of pending.values())if(op.key===key)return op.finish(result)
  }
  function call(params){
    if(peer.handoff?.())throw Error('设备正在交接安装，请等待重新连接')
    if(!peer.tools.some(t=>t.name===params.name))throw Error('此通道未开放')
    if(peer.transfer?.name==='browser_upload'&&isBrowser(params.name))throw Error('正在向网页传送文件')
    // Older clients disconnect on standalone checks and silently drop flat fields.
    if(params.name==='run_steps' && !peer.batchChecks){
      const steps=params.arguments.steps.map(decodeStep)
      if(steps.some(step=>!step.tool || step.timeout_ms!==undefined))throw Error('目标客户端需升级才能使用独立检查或步骤超时，整批未执行')
      params={...params,arguments:{...params.arguments,steps}}
    }
    if(!peer.longInput && JSON.stringify(params.arguments).length>legacyLimit)
      throw Error('目标客户端仅支持 8192 个 UTF-16 码元，请升级或缩短参数，整批未执行')
    const lane=channel(params.name)
    if(pending.has(lane) || !current() || socket.readyState!==1) throw Error('设备忙或离线')
    if(lane==='ssh'){
      if(peer.ssh)throw Error('SSH 正忙')
      const op=peer.ssh=sshCall(socket,params.arguments)
      return op.promise.finally(()=>{if(peer.ssh===op)peer.ssh=null})
    }
    const key=secret(),frame=JSON.stringify({key,params})
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>socket.terminate(),90000)
      const op={key,name:params.name,finish(result){
        if(pending.get(lane)!==op)return
        clearTimeout(timer);pending.delete(lane)
        resolve(op.revoked?{isError:true,content:[{type:'text',text:'权限已撤销，操作可能已执行，结果已丢弃，勿重放。'}]}:result)
      }}
      pending.set(lane,op)
      try{socket.send(frame)}catch(error){
        clearTimeout(timer);pending.delete(lane);reject(error)
      }
    })
  }
  return {pending,call,reply}
}
