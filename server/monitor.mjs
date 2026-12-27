import {randomBytes} from 'node:crypto'
import {isIP} from 'node:net'
import {createMonitor} from '../packages/monitor/monitor.mjs'

// Only this allow-list can reach an administrator. The remote clock and any
// extra fields (serials, command lines, credentials, etc.) never enter history.
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)
const number=x=>Number.isFinite(x)&&x>=0&&x<=Number.MAX_SAFE_INTEGER?x:undefined
const percent=x=>number(x)!==undefined&&x<=100?x:undefined
const integer=x=>Number.isSafeInteger(x)&&x>=0&&x<=0xffffffff?x:undefined
const flag=x=>typeof x==='boolean'?x:undefined
const text=x=>typeof x==='string'&&x.length<=128&&x.trim()&&!/[\x00-\x1f\x7f]/.test(x)?x:undefined
const address=x=>text(x)&&isIP(x)?x:undefined
function shape(schema){
  const entries=Object.entries(schema)
  return source=>{
    if(!object(source))return
    const result={}
    for(const [key,read] of entries){
      const value=read(source[key])
      if(value!==undefined)result[key]=value
    }
    if(Object.keys(result).length)return result
  }
}
const array=(max,item)=>x=>Array.isArray(x)?x.slice(0,max).map(item).filter(v=>v!==undefined):undefined
const powerFields={battery:percent,charging:flag,
  batteryState:x=>['charging','discharging','full','plugged','unknown'].includes(x)?x:undefined,
  batteryWatts:x=>number(x)!==undefined&&x<=5000?x:undefined}
export const readPower=shape(powerFields)
const readInfo=shape({
  os:text,arch:text,cpu:text,cores:integer,threads:integer,
  gpus:array(8,shape({name:text,vram:number})),
  disks:array(32,shape({name:text,total:number,free:number})),
  interfaces:array(24,shape({name:text,addresses:array(12,address),speed:number,up:flag,type:text})),
  displays:array(12,shape({width:integer,height:integer,scale:number})),
  ...powerFields,localAddress:address,remoteAddress:address
})
const readSample=shape({
  cpu:percent,memUsed:number,memTotal:number,diskUsed:number,diskTotal:number,
  rx:number,tx:number,read:number,write:number,gpu:percent,uptime:number,
  interfaces:array(24,shape({name:text,rx:number,tx:number})),cwRx:number,cwTx:number
})
const readProcesses=array(32,shape({name:text,pid:integer,cpu:percent,mem:number}))

const retention=15*60*1000
export function emptyDetail(){
  return {info:null,sample:null,history:[],processes:[],rttMs:null,ageMs:null}
}

// A device cache belongs to its negotiated socket. The server cache has a local reader instead.
export function monitorSession(socket,now=Date.now,localDetail){
  let enabled=false,info=null,history=[],processes=[]
  let sampleAt=-Infinity,detailAt=-Infinity,requestedAt=-Infinity,processAt=-Infinity
  let windowAt=-Infinity,frames=0,ping,rttMs=null,pongAt=-Infinity
  function reset(){
    info=null;history=[];processes=[];ping=null;rttMs=null
    sampleAt=detailAt=requestedAt=processAt=windowAt=pongAt=-Infinity
  }
  function expire(time){
    while(history.length&&history[0].at<time-retention)history.shift()
    if(time-processAt>12000)processes=[]
    if(time-pongAt>12000)rttMs=null
  }
  // Tagged pings coexist with the existing untagged liveness heartbeat.
  socket?.on('pong',data=>{
    if(!enabled||!ping||!ping.tag.equals(data))return
    const time=now(),elapsed=time-ping.at;ping=null
    if(elapsed>=0&&elapsed<=12000){rttMs=elapsed;pongAt=time}
  })
  function summary(){
    if(!enabled)return null
    const time=now();expire(time)
    const sample=history.at(-1)??null
    return {info,sample,rttMs,ageMs:sample?Math.max(0,time-sample.at):null}
  }
  return {
    enable(active){
      if(enabled===active)return
      enabled=active
      if(!enabled)reset()
    },
    summary,
    receive(data){
      if(!enabled||!object(data))return
      const time=now()
      if(time-windowAt>=1000){frames=0;windowAt=time}
      if(++frames>8)return
      expire(time)
      if(data.info!==undefined)info=readInfo(data.info)??info
      if(time-requestedAt<=10000&&processAt<requestedAt&&Array.isArray(data.processes)){
        processes=readProcesses(data.processes);processAt=time
      }
      if(time-sampleAt<1000)return
      const sample=readSample(data.sample)
      if(!sample)return
      sampleAt=time;sample.at=time
      if(rttMs!==null)sample.rttMs=rttMs
      if(history.length>=901)history.shift()
      // Per-adapter rates are displayed live; charts need aggregate rates only.
      if(history.length)delete history.at(-1).interfaces
      history.push(sample)
      if(socket&&(!ping||time-ping.at>=12000)&&socket.bufferedAmount<65536){
        ping={tag:randomBytes(8),at:time};socket.ping(ping.tag)
      }
    },
    detail(wantProcesses=false){
      if(!enabled||socket&&socket.readyState!==1)return emptyDetail()
      const time=now()
      const request=wantProcesses&&time-requestedAt>=5000
      if((request||time-detailAt>=1500)&&(!socket||socket.bufferedAmount<65536)){
        detailAt=time;if(request)requestedAt=time
        if(socket)socket.send(JSON.stringify({monitorDetail:{processes:request}}))
        else localDetail(request)
      }
      return {...summary(),history,processes:wantProcesses?processes:[]}
    }
  }
}

// One reader for all admin tabs. No synthetic device, socket, ping or MCP entry.
export function serverMonitor(now=Date.now,create=createMonitor){
  let timer,reader
  const cache=monitorSession(null,now,processes=>reader.detail(processes))
  function stop(){
    clearTimeout(timer);reader?.stop();reader=null;cache.enable(false)
  }
  return {stop,detail(processes){
    if(!reader){
      reader=create({report:cache.receive})
      cache.enable(true)
      try{reader.start()}catch(error){stop();throw error}
    }
    clearTimeout(timer);timer=setTimeout(stop,60000).unref()
    return cache.detail(processes)
  }}
}
