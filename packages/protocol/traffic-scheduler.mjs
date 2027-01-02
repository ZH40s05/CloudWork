// Per connection. Control RPCs bypass these queues; a USB stream is never reordered internally.
const lanes=new WeakMap(),KiB=1024,cap=16*1024*KiB
export function traffic(socket){
  if(!lanes.has(socket))lanes.set(socket,createScheduler(socket))
  return lanes.get(socket)
}
export function createScheduler(socket,{now=()=>performance.now()}={}){
  const usb=new Map(),bulk=[]
  let queued=0,count=0,flight=0,limit=8,window=256*KiB,burst=0,good=0,slow=0,peak=0,stale=0
  let busy=false,timer,closed=false,lastUsb=-Infinity
  const buffered=()=>socket.bufferedAmount||0
  function choose(){
    if(bulk.length&&(!usb.size||burst>=8||now()-bulk[0].start>=100)){burst=0;return bulk.shift()}
    const key=usb.keys().next().value,q=usb.get(key)
    const item=q.shift();usb.delete(key);if(q.length)usb.set(key,q)
    burst=Math.min(8,burst+1);return item
  }
  function pump(){
    if(busy||closed)return
    busy=true
    try{
      while(count&&flight<limit&&!closed){
        if(socket.readyState!==1){close();break}
        if(buffered()>=window){
          if(!timer){timer=setTimeout(()=>{timer=null;pump()},5);timer.unref?.()}
          break
        }
        const item=choose();queued-=item.size;count--
        if(!item.valid()){stale++;continue}
        const start=now();flight++
        const done=error=>{
          flight--
          if(error){close();socket.terminate?.();return}
          // Write callback measures local congestion, not remote or disk delivery.
          if(now()-start>50||buffered()>=window){
            slow++;good=0;limit=Math.max(2,limit>>1);window=Math.max(32*KiB,window>>1)
          }else if(++good>=16){
            good=0;limit=Math.min(32,limit+1);window=Math.min(512*KiB,window+16*KiB)
          }
          pump()
        }
        try{socket.send(item.data,done)}catch(error){done(error)}
      }
    }finally{busy=false}
  }
  function enqueue(id,data,valid){
    const size=Buffer.byteLength(data)
    if(closed||socket.readyState!==1||count>=4096||buffered()+queued+size>cap)return false
    const item={size,data,start:now(),valid}
    if(id){
      lastUsb=item.start
      if(!usb.has(id))usb.set(id,[])
      usb.get(id).push(item)
    }else bulk.push(item)
    queued+=size;count++;peak=Math.max(peak,queued);pump();return !closed
  }
  function close(){closed=true;usb.clear();bulk.length=0;queued=count=0;clearTimeout(timer)}
  socket.once?.('close',close)
  return {enqueue,close,blockSize:()=>now()-lastUsb<1500?Math.min(64*KiB,window):Math.min(256*KiB,window),
    snapshot:()=>({queued,count,peak,flight,limit,window,slow,stale})}
}
