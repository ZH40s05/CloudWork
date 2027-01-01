import {randomUUID} from 'node:crypto'

export const usbToolNames=new Set(['usb_devices','usb_move','usb_release'])
export const usbTools=[
  {name:'usb_devices',description:'列出已配对端点上的 USB/IP 设备与当前流转租约。',inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'usb_move',description:'把一个 USB/IP 设备从源端点流转到目标端点。设备由目标端点以本地 USB 设备形式接收。',inputSchema:{type:'object',properties:{source:{type:'string'},target:{type:'string'},busid:{type:'string'},bind:{type:'boolean'}},required:['source','target','busid'],additionalProperties:false}},
  {name:'usb_release',description:'释放一个 USB/IP 流转租约并断开目标端点上的设备。',inputSchema:{type:'object',properties:{leaseId:{type:'string',pattern:'^[0-9a-f-]{36}$'}},required:['leaseId'],additionalProperties:false}}
]

export function validateUsb(name,args={}){
  if(name==='usb_move'&&args?.bind!==undefined&&typeof args.bind!=='boolean')return false
  if(!usbToolNames.has(name)||!args||typeof args!=='object'||Array.isArray(args))return false
  if(name==='usb_devices')return Object.keys(args).length===0
  if(name==='usb_release')return typeof args.leaseId==='string'&&/^[0-9a-f-]{36}$/.test(args.leaseId)&&Object.keys(args).every(k=>k==='leaseId')
  return typeof args.source==='string'&&args.source.length>0&&args.source.length<100&&typeof args.target==='string'&&args.target.length>0&&args.target.length<100&&args.source!==args.target&&typeof args.busid==='string'&&/^[A-Za-z0-9_.:-]{1,64}$/.test(args.busid)&&Object.keys(args).every(k=>['source','target','busid','bind'].includes(k))
}

const magic=Buffer.from('CWUSB1')
export const usbFrame=b=>b.length>=22&&b.subarray(0,magic.length).equals(magic)
export const frame=(leaseId,payload)=>{
  const id=Buffer.from(leaseId.replaceAll('-',''),'hex')
  if(id.length!==16)throw Error('USB 租约标识无效')
  return Buffer.concat([magic,id,Buffer.from(payload)])
}
export const unframe=data=>{
  const b=Buffer.from(data)
  if(!usbFrame(b))return null
  const x=b.subarray(6,22).toString('hex')
  return {leaseId:x.slice(0,8)+'-'+x.slice(8,12)+'-'+x.slice(12,16)+'-'+x.slice(16,20)+'-'+x.slice(20),payload:b.subarray(22)}
}
export const newLease=({source,target,busid})=>({leaseId:randomUUID(),source,target,busid,state:'preparing',createdAt:Date.now()})
