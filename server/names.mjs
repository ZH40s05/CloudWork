import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {hostname} from 'node:os'
import {tailIP,tailName,displayName} from '../packages/protocol/discovery.mjs'

export const hostLabel=displayName(hostname())||'CloudWork'

// Read only the local daemon. No DNS probes or lookups on the tool-call path.
export function tailDirectory(run=promisify(execFile)){
  let snapshot,until=0
  return async (local,remote)=>{
    if(!tailIP(local))return {}
    if(!snapshot||Date.now()>=until){
      until=Date.now()+30000
      snapshot=run('tailscale',['status','--json'],{timeout:1500,maxBuffer:4194304})
        .then(({stdout})=>{
          const {Self,Peer}=JSON.parse(stdout)
          const names=new Map()
          for(const peer of Object.values(Peer||{})){
            for(const address of peer?.TailscaleIPs||[])names.set(address,tailName(peer))
          }
          return {self:Self,names}
        }).catch(()=>({}))
    }
    const {self,names}=await snapshot
    if(!self?.TailscaleIPs?.includes(local))return {}
    return {server:tailName(self),device:names.get(remote)}
  }
}

export function autoNamed(record,host,tail){
  // Older records have no flag. Preserve any name that differs from the reported hostname.
  if(record.manualName || (record.manualName===undefined && record.name!==host))return record
  const name=tail||host
  if(record.name===name && record.manualName===false)return record
  return {...record,name,manualName:false}
}
