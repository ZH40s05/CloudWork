import os from 'node:os'
import {spawn} from 'node:child_process'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {readFile,statfs} from 'node:fs/promises'

const normal=5000,fast=1500,inventory=30000
const valid=n=>Number.isFinite(n)&&n>=0
const text=value=>typeof value==='string'?value.trim().replace(/[\x00-\x1f\x7f]/g,'').slice(0,96):''
const rows=(items,max=24)=>Array.isArray(items)?items.filter(x=>x&&typeof x==='object').slice(0,max):[]
const percent=n=>valid(n)?Math.min(100,Math.round(n*10)/10):undefined
const size=n=>valid(n)?Math.round(n):undefined
const rate=(next,prev,ms)=>ms>0&&valid(next)&&valid(prev)&&next>=prev?Math.round(1000*(next-prev)/ms):undefined

// Only one outstanding read. Discard the stream on timeout to avoid correlating
// a late process reply with the next tick or a newly resumed session.
function windowsReader(launch,now){
  let child,pending,retryAt=0
  function stop(){
    const old=child;child=undefined
    pending?.({});pending=undefined
    old?.stdin.destroy();old?.stdout.destroy();old?.kill()
  }
  function fail(){retryAt=now()+60000;stop()}
  function open(){
    const executable=join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
    const file=fileURLToPath(new URL('monitor.ps1',import.meta.url))
    const proc=child=launch(executable,['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-File',file],
      {windowsHide:true,shell:false,stdio:['pipe','pipe','ignore']})
    let buffer=''
    const failed=()=>{if(proc===child)fail()}
    proc.once('error',failed).once('close',failed)
    proc.stdin.on('error',failed);proc.stdout.on('error',failed)
    proc.stdout.setEncoding('utf8').on('data',part=>{
      if(proc!==child)return
      buffer+=part
      if(!pending||buffer.length>131072)return fail()
      if(!buffer.includes('\n'))return
      try{
        const data=JSON.parse(buffer);buffer=''
        if(!data||typeof data!=='object'||Array.isArray(data))return fail()
        pending(data);pending=undefined
      }catch{fail()}
    })
  }
  function read(processes){
    if(now()<retryAt)return {}
    const starting=!child
    try{
      if(starting)open()
      return new Promise(resolve=>{
        const timer=setTimeout(fail,starting?12000:6000).unref()
        pending=data=>{clearTimeout(timer);resolve(data)}
        try{child.stdin.write(processes?'processes\n':'sample\n')}catch{fail()}
      })
    }catch{fail();return {}}
  }
  return {read,stop}
}

// CLI hosts can still provide the system volume and network counters without
// spawning external commands. Do not label a missing counter as zero.
function portableReader(platform,host,now){
  let info={},next=0
  async function read(){
    if(now()>=next){
      next=now()+inventory
      try{
        const {blocks,bsize,bfree}=await statfs('/')
        info.disks=[{name:'/',total:blocks*bsize,free:bfree*bsize}]
      }catch{delete info.disks}
    }
    const result={info}
    try{
      result.interfaces=adapters(host)
      if(platform==='linux'){
        const counters=new Map()
        for(const line of (await readFile('/proc/net/dev','utf8')).split('\n')){
          const [name,values]=line.trim().split(/:\s*/)
          if(!values)continue
          const numbers=values.split(/\s+/).map(Number)
          counters.set(name,{rx:numbers[0],tx:numbers[8]})
        }
        for(const row of result.interfaces)Object.assign(row,counters.get(row.name))
      }
    }catch{}
    return result
  }
  return {read,stop(){}}
}
function adapters(host){
  return Object.entries(host.networkInterfaces()).map(([name,items])=>({
    name,addresses:items.filter(ip=>!ip.internal).map(ip=>ip.address)
  })).filter(row=>row.addresses.length)
}

function cpuCounters(host){
  const cpus=host.cpus()
  let total=0,idle=0
  for(const {times} of cpus){
    total+=times.user+times.nice+times.sys+times.idle+times.irq
    idle+=times.idle
  }
  return {idle,total,model:text(cpus[0]?.model),count:cpus.length}
}
function snapshot(session,extra,host,wire,instant,wall){
  const {prev}=session,ms=instant-prev.instant
  const cpu=cpuCounters(host),total=cpu.total-prev.cpu.total,idle=cpu.idle-prev.cpu.idle
  const memTotal=host.totalmem(),memUsed=memTotal-host.freemem()
  const config=extra.info||{}
  const info={os:text(config.os)||text(host.version()),arch:host.arch(),cpu:cpu.model||undefined,
    cores:size(config.cores)||undefined,threads:cpu.count||undefined,
    localAddress:text(wire?.localAddress)||undefined,remoteAddress:text(wire?.remoteAddress)||undefined}
  const sample={at:wall,uptime:size(host.uptime()),memUsed:size(memUsed),memTotal:size(memTotal),gpu:percent(extra.gpu),
    read:rate(extra.read,prev.read,ms),write:rate(extra.write,prev.write,ms),
    cwRx:rate(wire?.bytesRead,prev.cwRx,ms),cwTx:rate(wire?.bytesWritten,prev.cwTx,ms)}
  if(total>0&&idle>=0&&idle<=total&&prev.cpu.count===cpu.count)sample.cpu=percent(100*(total-idle)/total)
  if(valid(config.battery)&&config.battery<=100)info.battery=Math.round(config.battery)
  if(typeof config.charging==='boolean')info.charging=config.charging
  if(Array.isArray(config.gpus))info.gpus=rows(config.gpus,8).map(g=>({name:text(g.name),vram:size(g.vram)}))
  if(Array.isArray(config.displays))info.displays=rows(config.displays,12).map(d=>({width:size(d.width),height:size(d.height),scale:size(d.scale)}))
  if(Array.isArray(config.disks)){
    info.disks=rows(config.disks).filter(d=>valid(d.total)&&valid(d.free)&&d.free<=d.total)
      .map(d=>({name:text(d.name),total:size(d.total),free:size(d.free)}))
    if(info.disks.length){
      sample.diskTotal=info.disks.reduce((n,d)=>n+d.total,0)
      sample.diskUsed=info.disks.reduce((n,d)=>n+d.total-d.free,0)
    }
  }
  let raw=rows(extra.interfaces)
  if(!extra.interfaces)try{raw=rows(adapters(host))}catch{}
  const counters=new Map()
  info.interfaces=raw.map(i=>({name:text(i.name),type:text(i.type)||undefined,up:typeof i.up==='boolean'?i.up:undefined,
    speed:valid(i.speed)?i.speed:undefined,addresses:Array.isArray(i.addresses)?i.addresses.slice(0,10).map(text):undefined}))
  sample.interfaces=raw.map(i=>{
    const name=text(i.name),old=prev.counters?.get(name)
    counters.set(name,{rx:i.rx,tx:i.tx})
    return {name,rx:rate(i.rx,old?.rx,ms),tx:rate(i.tx,old?.tx,ms)}
  })
  for(const key of ['rx','tx']){
    const values=sample.interfaces.map(i=>i[key]).filter(valid)
    if(values.length)sample[key]=values.reduce((a,b)=>a+b,0)
  }
  session.prev={instant,cpu,counters,read:extra.read,write:extra.write,cwRx:wire?.bytesRead,cwTx:wire?.bytesWritten}
  const message={sample},signature=JSON.stringify(info)
  if(session.signature!==signature||instant>=session.refresh){
    message.info=info;session.signature=signature;session.refresh=instant+inventory
  }
  return message
}

export function createMonitor({report,socket,host=os,platform=process.platform,launch=spawn,now=()=>performance.now()}){
  let active
  function schedule(s){
    if(s!==active||s.running)return
    clearTimeout(s.timer)
    const time=now(),period=time<s.detailUntil?fast:normal
    // Expensive first reads must not trigger a catch-up burst into the Hub.
    const due=Math.max(s.last+period,s.completed+1050)
    s.timer=setTimeout(()=>tick(s),Math.max(0,due-time)).unref()
  }
  async function tick(s){
    if(s!==active)return
    s.running=true;s.last=now()
    const tasks=s.request;s.request=false
    try{
      const extra=await s.reader.read(tasks)
      if(s!==active)return
      const ws=typeof socket==='function'?socket():socket
      const message=snapshot(s,extra,host,ws?._socket,now(),Date.now())
      if(tasks&&Array.isArray(extra.processes))message.processes=rows(extra.processes,20)
        .filter(p=>Number.isSafeInteger(p.pid)&&p.pid>0&&text(p.name))
        .map(p=>({pid:p.pid,name:text(p.name),mem:size(p.mem),cpu:percent(p.cpu)}))
      // Keep large virtual-network inventories below the WSS telemetry budget.
      if(message.info&&Buffer.byteLength(JSON.stringify(message))>65000){
        message.info.interfaces=message.info.interfaces.slice(0,4)
        if(Buffer.byteLength(JSON.stringify(message))>65000)delete message.info.interfaces
      }
      report(message)
    }catch{ /* Telemetry is optional; a failed read cannot tear down a session. */ }
    finally{s.completed=now();s.running=false;schedule(s)}
  }
  return {
    start(){
      if(active)return
      const reader=platform==='win32'?windowsReader(launch,now):portableReader(platform,host,now)
      const prev={instant:now(),cpu:cpuCounters(host)}
      active={reader,prev,request:false,detailUntil:0,allowTasks:0}
      void tick(active)
    },
    stop(){
      const old=active;active=undefined
      if(old){clearTimeout(old.timer);old.reader.stop()}
    },
    detail(processes=false){
      if(!active)return
      const time=now();active.detailUntil=time+7000
      if(processes===true&&time>=active.allowTasks){
        active.request=true;active.allowTasks=time+normal
      }
      schedule(active)
    }
  }
}
