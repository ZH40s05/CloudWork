// All changes are confined to this document. Only UI preferences survive a reload.
el('#endpoint').textContent='演示环境 · MCP 不可连接'
el('#demo-reset').onclick=()=>{
  try{for(const k of Object.keys(sessionStorage))if(k.startsWith('cw-demo:'))sessionStorage.removeItem(k)}catch{}
  location.reload()
}
const demoStart=Date.now(),GiB=2**30
let demoSeq=0,demoName='CloudWork Demo',leasesDemo=[]
const demoUsb={available:true,enabled:false,receive:false}
const demoKeys=[{id:'sample',name:'开发环境',devices:6,uses:6,maxUses:10,enabled:true,createdAt:demoStart-86400000}]
function demoHost(name,i){
  return {name,i,id:'demo-'+i,online:i!==5,paused:i===4,policyV:2,temporary:i>5,
    expiresAt:i>5?Date.now()+3600000:0,capabilities:['ssh','cua','usb'],
    access:{master:true,ssh:true,cua:i!==1,foreground:i===0||i===3||i>5,usb:i===0,usbReceive:i===2}}
}
const demoHosts=['Studio-01','Build-Runner','Lab-PC','Design-02','Test-VM','Notebook'].map(demoHost)
function demoMetrics(d,full=false,processes=false){
  const now=Date.now(),i=d.i%6,memTotal=32*GiB,diskTotal=1024*GiB
  const sampleAt=at=>{
    const t=(at-demoStart)/2000+i*19
    const wave=n=>.5+.32*Math.sin(t/n)+.12*Math.sin(t*.58)+.05*Math.sin(t*1.7)
    return {at,uptime:380000-i*53150+(now-demoStart)/1000,cpu:[16,58,4,27,20,14][i]+wave(7)*29,
      memTotal,memUsed:(10+i+wave(24)*9)*GiB,diskTotal,diskUsed:[582,943,224,447,245,320][i]*GiB,
      read:3e7*wave(4)**3,write:1e7*wave(9)**4,gpu:9+70*wave(14),rx:8e6*wave(8)**3,tx:1e6*wave(6)**2,
      cwRx:8500*wave(9),cwTx:6700*wave(12),rttMs:Math.round(3+i*3+wave(4)*8)}
  }
  const sample=sampleAt(now)
  sample.interfaces=[{name:'Ethernet',rx:sample.rx,tx:sample.tx}]
  return {ageMs:0,sample,rttMs:sample.rttMs,info:{os:'Windows 11 专业版',arch:'x64',cpu:'AMD Ryzen 7 7700',cores:8,threads:16,
    ...i===3?{battery:78,batteryState:'charging',batteryWatts:23.4}:i===2?{battery:46,batteryState:'discharging',batteryWatts:9.8}:{},
    gpus:[{name:'Radeon Graphics',vram:8*GiB}],displays:[{width:1920,height:1080,scale:100}],
    disks:[{name:'C:',free:diskTotal-sample.diskUsed,total:diskTotal}],localAddress:'192.0.2.'+(i+10),remoteAddress:'192.0.2.1',interfaces:[{name:'Ethernet',up:true,speed:1000,addresses:['192.0.2.'+(i+10)]}]},
    history:full?Array.from({length:451},(_,j)=>sampleAt(now-(450-j)*2000)):[],
    processes:processes?['Editor','Browser','Explorer','Terminal'].map((name,j)=>({name,pid:1200+j*10,cpu:sample.cpu/(2+j*3),mem:GiB/(j+1)})):[]}
}
function demoSnapshot(d){
  const live=d.online&&!d.paused
  return {...d,access:d.online?{...d.access}:null,usbReady:live&&d.access.usbReceive,usbExportReady:live&&d.access.usb,
    health:d.online?{version:'%%VERSION%%',heartbeatSeconds:1,connectedSeconds:Math.floor((Date.now()-demoStart)/1000)+2100}:null,
    preview:{supported:true,allowed:live,control:d.access.foreground,touch:true},monitor:live?demoMetrics(d):null}
}
function demoInventory(){
  const hub={id:'server',name:demoName,online:true,access:{usb:demoUsb.enabled,usbReceive:demoUsb.receive}}
  return [hub,...demoHosts].map(({id,name,online,paused,access,temporary})=>{
    const canExport=online&&!paused&&access.usb,canImport=online&&!paused&&access.usbReceive
    return {id,name,online,paused,temporary,leases:leasesDemo.filter(l=>l.source===id||l.target===id),
      usb:{enabled:canImport||canExport,canExport,canImport,lifecycle:1,devices:canExport?[{busid:'2-1',raw:'USB Serial · ESP32 Demo',shared:true}]:[]}}
  })
}
async function api(path,data={}){
  const {key,value,id,action,name}=data,now=Date.now()
  const d=demoHosts.find(row=>row.id===id)
  switch(path){
    case 'list':return demoHosts.map(demoSnapshot)
    case 'monitor':return demoMetrics(d,true,data.processes)
    case 'server-monitor':{
      const stats=demoMetrics({i:0},true,data.processes)
      stats.info.os='Linux';stats.info.disks[0].name='/';return stats
    }
    case 'server-name':
      if(name!==undefined)demoName=name
      return {name:demoName,display:demoName||'CloudWork Demo'}
    case 'access':
      if(key==='mode')Object.assign(d.access,{cua:value!=='terminal',foreground:value==='full'})
      else if(['usb','usbReceive'].includes(key))d.access[key]=value
      break
    case 'edit':Object.assign(d,{name,note:data.note});return {}
    case 'revoke':demoHosts.splice(demoHosts.indexOf(d),1);break
    case 'assist':{
      if(data.pin!=='123456')throw Error('演示码为 123456，请勿输入真实协助码。')
      const guest=demoHost('Guest-'+(++demoSeq),6+demoSeq)
      demoHosts.push(guest);return guest
    }
    case 'client':case 'grant':case 'api/v1/preview/grant':return {token:'DEMO-ONLY-NOT-A-TOKEN-'+(++demoSeq)}
    case 'keys':{
      if(!action)return structuredClone(demoKeys)
      if(action==='create'){
        const key={id:'key-'+(++demoSeq),name:name||'演示密码',enabled:true,createdAt:now,devices:0,uses:0,maxUses:data.maxUses,expiresAt:data.days?now+86400000*data.days:0}
        demoKeys.unshift(key);return {key,password:data.password||'DEMO-ONLY-NOT-A-PASSWORD-'+demoSeq}
      }
      const item=demoKeys.find(k=>k.id===id)
      if(action==='rename')item.name=name
      else if(action==='revoke')demoKeys.splice(demoKeys.indexOf(item),1)
      else item.enabled=action==='enable'
      return {}
    }
    case 'usb':if(['enabled','receive'].includes(key))demoUsb[key]=value;break
    case 'usb-devices':return {devices:demoInventory()}
    case 'usb-move':{
      const lease={source:data.source,target:data.target,busid:data.busid,state:'attached',leaseId:'demo-'+(++demoSeq)}
      leasesDemo.push(lease);return lease
    }
    case 'usb-release':leasesDemo=leasesDemo.filter(l=>l.leaseId!==data.leaseId);return {released:true}
    default:throw Error('此功能不在演示范围内')
  }
  const hosts=demoInventory()
  leasesDemo=leasesDemo.filter(l=>hosts.some(h=>h.id===l.source&&h.usb.canExport)&&hosts.some(h=>h.id===l.target&&h.usb.canImport))
  return path==='access'?demoSnapshot(d):{...demoUsb}
}
