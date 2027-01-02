// Deterministic virtual link. It models ordered transport, not a physical USB host.
import {pathToFileURL} from 'node:url'
import {createCdcBridge} from '../packages/protocol/usb-cdc.mjs'
import {createUsbPerf} from '../packages/protocol/usb-perf.mjs'
import {createScheduler} from '../packages/protocol/traffic-scheduler.mjs'
import {req,rep,cfg,line,enumerate} from '../tests/usb/usb-wire.fixture.mjs'
export const profiles=[[1,0],[5,0],[20,.001],[50,.005],[100,.01],[200,.03]]
export function runProfile(rtt,loss,{accelerate=true,seed=64,cycles=90,concurrent=true}={}){
  let time=0,tx=0,retries=0,files=0,seq=3,ack=0,free=0,physical=0
  const rng=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/2**32)
  const perf=createUsbPerf(),events=[]
  const after=(at,fn)=>{events.push({at,fn});events.sort((a,b)=>a.at-b.at)}
  function step(){const e=events.shift();if(!e)throw Error('missing delivery');time=e.at;e.fn()}
  const socket={readyState:1,bufferedAmount:0,send(b,done){
    // Ordered 50 Mbit/s transmitter; a lost segment delays subsequent ones.
    free=Math.max(time,free)+b.length*8/50000
    if(rng()<loss){retries++;free+=Math.max(200,rtt*2)}
    socket.bufferedAmount+=b.length;after(free,()=>{socket.bufferedAmount-=b.length;done()})
    if(b===file){files++;return}
    const n=b.readUInt32BE(4),op=b.readUInt16BE(40);physical++
    after(free+rtt*(.85+.3*rng()),()=>bridge.response(op===0xa121?rep(n,7,line):rep(n,op===0x2120?7:0)))
  }}
  const q=createScheduler(socket,{now:()=>time}),file=Buffer.alloc(65536)
  let ready=false
  const bridge=createCdcBridge({accelerate,now:()=>time,onSample:s=>{if(ready)perf.record(s)},
    forward:b=>{if(ready&&!q.enqueue('usb',b,()=>true))throw Error('overflow')},
    deliver:b=>{if(ready){if(b.readUInt32BE(4)!==seq||b.readUInt32BE(20))throw Error('out of order');ack++}}})
  enumerate(bridge,cfg);ready=true
  const elapsed=[]
  for(let i=0;i<cycles;i++){
    if(concurrent&&i%10===0)for(let j=0;j<12;j++)if(!q.enqueue(null,file,()=>true))throw Error('file overflow')
    const start=time
    // Approximate the Windows 6 GET : 2 SET : 2 signal mix. Preserve every DTR/RTS request.
    for(const op of [0xa121,0xa121,0x2120,0xa121,0xa121,0x2120,0x2122,0xa121,0xa121,0x2122]){
      tx++;bridge.request(op===0x2122?req(seq,op,0,i%30===0?0:3):req(seq,op,7,0,op===0x2120?line:null))
      while(ack<tx)step()
      seq++
    }
    elapsed.push(time-start)
  }
  while(events.length)step()
  const {hits}=bridge.snapshot();bridge.close();q.close();elapsed.sort((a,b)=>a-b)
  const p=v=>+elapsed[Math.ceil(cycles*v)-1].toFixed(2)
  return {rtt,loss,accelerate,tx,ack,hits,physical,files,retries,ms:+time.toFixed(2),p50:p(.5),p95:p(.95),p99:p(.99),requests:perf.snapshot(),queue:q.snapshot()}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  console.log(JSON.stringify({simulation:true,profiles:profiles.flatMap(([r,l])=>[false,true].map(accelerate=>runProfile(r,l,{accelerate})))},null,2))
}
