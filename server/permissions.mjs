import {randomUUID} from 'node:crypto'

export const flags=['master','ssh','cua','foreground','usb','usbReceive']
// New devices identify their command dialect and optionally report a local ceiling.
// Legacy clients did not send either field. Neither can grant a permission.
export function deviceProfile(msg,dev){
  const platform=['linux','darwin','win32'].includes(msg.platform)?msg.platform:undefined
  const traits=platform?{platform,shell:platform==='win32'?'powershell':'sh',
    ...(['arm64','x64'].includes(msg.arch)?{arch:msg.arch}:{})}:{}
  const permitted=k=>msg.available===undefined||msg.available?.[k]===true
  const usb=!dev&&platform!=='darwin'
  const available={cua:permitted('cua'),foreground:permitted('cua')&&permitted('foreground'),
    usb:usb&&permitted('usb'),usbReceive:usb&&permitted('usbReceive')}
  return {traits,available,windowsUpdates:msg.platform===undefined||platform==='win32'}
}

export function supportedChange(peer,key,value){
  if(key==='mode')return value==='terminal'||(value==='background'?peer.available.cua:peer.available.foreground)
  return value!==true||peer.available[key]!==false
}

export function validChange(version,key,value){
  if(version!==2)return flags.includes(key)&&typeof value==='boolean'
  if(key==='mode')return ['terminal','background','full'].includes(value)
  return (key==='usb'||key==='usbReceive'||key==='allowAccessRequests')&&typeof value==='boolean'
}
export function policyOf(value,temporary=false){
  if(!value || !flags.every(k=>typeof value[k]==='boolean'))throw Error('权限状态无效')
  const policy=Object.fromEntries(flags.map(k=>[k,value[k]]))
  if(temporary)Object.assign(policy,{ssh:false,usb:false,usbReceive:false})
  return policy
}

// No optimistic writes: the device serializes changes and reports its durable state.
export function requestPermission(peer,key,value,requestId){
  if(peer.change)throw Error('设备正在保存权限，请稍后再试')
  const id=randomUUID()
  return new Promise((resolve,reject)=>{
    const finish=error=>{
      if(peer.change?.id!==id)return
      clearTimeout(timer);peer.change=null
      if(error)reject(Error(error));else resolve()
    }
    const timer=setTimeout(()=>finish('设备未确认，请刷新后检查实际状态'),10000).unref()
    peer.change={id,key,value,finish}
    try{peer.socket.send(JSON.stringify({setPermission:{key,value,id,requestId}}))}
    catch{finish('设备连接已中断')}
  })
}

export function confirmPermission(peer,msg){
  const change=peer.change
  if(!change||msg.ack!==change.id)return
  const {cua,foreground}=peer.policy
  const actual=change.key==='allowAccessRequests'?peer.allowAccessRequests:
    change.key==='mode'?(!cua?'terminal':foreground?'full':'background'):peer.policy[change.key]
  change.finish(msg.error||actual!==change.value?'设备未能应用该权限，请检查客户端状态':null)
}
