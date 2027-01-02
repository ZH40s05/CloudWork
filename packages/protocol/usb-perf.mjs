// Fixed dimensions and a rolling sample per operation. No descriptors, device IDs or payloads.
const kinds=['getLine','setLine','signals','break','descriptor','configure','control','in','out','unlink']
export function createUsbPerf(){
  const rows=new Map()
  function record({kind,ms,local=false,ok=true}){
    if(!kinds.includes(kind)||!Number.isFinite(ms)||ms<0)return
    const key=(local?'local.':'remote.')+kind
    if(!rows.has(key))rows.set(key,{count:0,errors:0,window:[]})
    const row=rows.get(key)
    row.window[row.count++%512]=Math.min(ms,3600000)
    if(!ok)row.errors++
  }
  function snapshot(){
    return Object.fromEntries(Array.from(rows,([name,{count,errors,window}])=>{
      const sorted=window.slice().sort((a,b)=>a-b)
      const p=q=>Math.round(sorted[Math.ceil(q*sorted.length)-1]*100)/100
      return [name,{count,errors,samples:sorted.length,p50:p(.5),p95:p(.95),p99:p(.99)}]
    }))
  }
  return {record,snapshot}
}
