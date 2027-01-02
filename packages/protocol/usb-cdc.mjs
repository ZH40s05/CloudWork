// A single bridge lives for one authorized import. No cross-device or cross-lease cache.
function espConfiguration(b){
  if(b.length<9||b[0]!==9||b[1]!==2||b.readUInt16LE(2)!==b.length||b[4]!==3||b[5]!==1)return false
  let current=-1,union=false,bulk=false
  const interfaces=new Set()
  for(let i=9;i<b.length;i+=b[i]){
    const n=b[i],type=b[i+1]
    if(n<2||i+n>b.length)return false
    if(type===4){
      if(n!==9||b[i+3]!==0||interfaces.has(b[i+2]))return false
      current=b[i+2];interfaces.add(current)
      const cls=b[i+5],sub=b[i+6]
      if(current===0&&(cls!==2||sub!==2))return false
      if(current===1&&(cls!==10||![0,2].includes(sub)))return false
      if(current===2&&cls!==255)return false
    }else if(type===0x24&&b[i+2]===6){
      if(n!==5||current!==0||b[i+3]!==0||b[i+4]!==1||union)return false
      union=true
    }else if(type===5&&current===1&&n>=7&&b[i+3]===2&&(b[i+2]&128)){
      if(bulk||!(b[i+2]&15))return false
      bulk=true
    }
  }
  return union&&bulk&&interfaces.size===3&&interfaces.has(2)
}
function classify(b){
  if(b.readUInt32BE(0)===2)return 'unlink'
  if(b.readUInt32BE(16)!==0)return b.readUInt32BE(12)?'in':'out'
  switch(b.readUInt16BE(40)){
    case 0x8006:return 'descriptor'
    case 0x0009:return 'configure'
    case 0xa121:return 'getLine'
    case 0x2120:return 'setLine'
    case 0x2122:return 'signals'
    case 0x2123:return 'break'
    default:return 'control'
  }
}
// Only buffer a bounded PDU. On unsupported framing flush both tails exactly once,
// then stay transparent. Never resynchronize by scanning application data.
export function createCdcBridge({forward,deliver,onSample=()=>{},accelerate=false,now=()=>performance.now()}){
  const pending=new Map(),sides=[forward,deliver].map(send=>({send,first:true,tail:Buffer.alloc(0)}))
  let bypass=false,closed=false,eligible=false,configured=false,verified=false,device,control=0,epoch=0,hits=0
  let line,until=0,confirmed=false,reason=null,matched=0,overlap=0
  let configRead=false,selected=false,sameDevice=false,unlinks=0
  let signalState,stableSignals=0
  let alternateZero=0,otherControls=0,configVerified=false
  function invalidate(){epoch++;signalState=undefined;line=undefined;confirmed=false}
  function fallback(){
    bypass=true;invalidate();pending.clear()
    for(const s of sides){const b=s.tail;s.tail=Buffer.alloc(0);if(!closed&&b.length)s.send(b)}
  }
  function size(b,reply){
    const cmd=b.readUInt32BE(0),seq=b.readUInt32BE(4)
    if(cmd===(reply?4:2))return 48
    if(cmd!==(reply?3:1))return -1
    const p=reply?pending.get(seq):null
    if(reply&&(!p||p.kind==='unlink'))return -1
    const len=b.readUInt32BE(24),packets=b.readUInt32BE(32)
    if((packets!==0&&packets!==0xffffffff)||len>16*1024*1024||(p&&len>p.len))return -1
    if(!reply&&(b.readUInt32BE(12)>1||b.readUInt32BE(16)>15))return -1
    const bytes=(reply?p.input:!b.readUInt32BE(12))?len:0
    return bytes>65536?-1:48+bytes
  }
  function request(b){
    const kind=classify(b),seq=b.readUInt32BE(4),len=b.readUInt32BE(24),input=!!b.readUInt32BE(12)
    if(pending.has(seq)||pending.size>=128)return false
    // Windows returns RET_UNLINK(-ECONNRESET) instead of RET_SUBMIT for a cancelled read.
    if(kind==='unlink'){
      const target=b.readUInt32BE(20),original=pending.get(target)
      if(!original||original.control||original.unlink||original.cancelling)return false
      original.cancelling=true;invalidate();unlinks++
      pending.set(seq,{kind,unlink:true,target,original,start:now()});forward(b);return true
    }
    const p={kind,len,input,start:now(),control:b.readUInt32BE(16)===0}
    if(p.control){
      const setup=b.readUInt16LE(42),iface=b.readUInt16LE(44),length=b.readUInt16LE(46)
      const isLine=(kind==='getLine'&&input||kind==='setLine'&&!input)&&len===7&&length===7&&setup===0&&iface===0
      // Never answer DTR/RTS locally. Keep the line only through a successful edge-free round trip.
      if(kind==='signals'&&!input&&iface===0&&length===0&&len===0&&setup<4&&device===b.readUInt32BE(8))p.signals=setup
      const repeat=p.signals!==undefined&&p.signals===signalState
      if(control||(!isLine&&!repeat))invalidate()
      if(repeat)stableSignals++
      if(control){overlap++;configured=false;verified=false}
      if(kind==='descriptor'&&input&&setup===0x200&&iface===0&&length===len&&len>=9)p.config=true
      if(kind==='configure'){configured=false;p.select=!input&&setup===1&&iface===0&&len===0&&length===0}
      if(kind==='control'){
        // A confirmed alternate zero on an interface with no alternate settings cannot change the topology.
        const standard=b.readUInt16BE(40)
        if(standard===0x010b&&iface<3&&setup===0&&len===0&&length===0&&!input){alternateZero++;p.reselect=true}
        // ESP USB-Serial/JTAG WinUSB descriptor query. Always forward; never serve vendor data locally.
        else if(standard===0xc010&&input&&[4,5,7].includes(iface)&&length===len&&len>0)p.osDescriptor=true
        else if(![0x8000,0x8100,0x8200,0x8008,0x810a,0x0201].includes(standard)){
          otherControls++;verified=false;configured=false
        }
      }
      if(isLine)sameDevice=device===b.readUInt32BE(8)
      if(isLine&&!control&&eligible&&configured&&verified&&device===b.readUInt32BE(8)){
        matched++
        const set=kind==='setLine'
        if(set)p.value=Buffer.from(b.subarray(48))
        const fresh=line&&p.start<until
        if(accelerate&&fresh&&(!set||confirmed&&p.value.equals(line))&&!sides[1].tail.length){
          const response=Buffer.alloc(set?48:55)
          response.writeUInt32BE(3);response.writeUInt32BE(seq,4);response.writeUInt32BE(7,24)
          response.writeUInt32BE(b.readUInt32BE(32),32)
          if(!set)line.copy(response,48)
          hits++;onSample({kind,local:true,ok:true,ms:now()-p.start});deliver(response);return true
        }
        if(set){epoch++;line=undefined;confirmed=false}
        p.line=true
      }else if(isLine)invalidate()
      p.epoch=epoch;control++
    }
    pending.set(seq,p);forward(b);return true
  }
  function response(b){
    const seq=b.readUInt32BE(4),p=pending.get(seq)
    if(p?.unlink&&b.readUInt32BE(0)===4){
      pending.delete(seq)
      const status=b.readInt32BE(20)
      if(status===-104&&pending.get(p.target)===p.original)pending.delete(p.target)
      else if(status!==0||pending.get(p.target)===p.original)return false
      onSample({kind:'unlink',ms:now()-p.start,local:false,ok:true});deliver(b);return true
    }
    if(!p||b.readUInt32BE(0)!==3)return false
    pending.delete(seq)
    const ok=b.readUInt32BE(20)===0,end=now(),actual=b.readUInt32BE(24)
    if(p.control)control--
    if(!ok){invalidate();if(p.reselect)configured=false}
    else if(p.control&&!control&&p.epoch===epoch){
      if(p.signals!==undefined){if(actual===0)signalState=p.signals;else invalidate()}
      if(p.config&&actual>=9&&actual>=b.readUInt16LE(50)){configRead=true;configVerified=verified=espConfiguration(b.subarray(48))}
      if(p.select&&actual===0){configured=true;selected=true}
      if(p.line&&actual===7){
        line=p.value??Buffer.from(b.subarray(48));confirmed=!!p.value;until=end+1000
      }else if(p.line)invalidate()
    }
    onSample({kind:p.kind,ms:end-p.start,local:false,ok});deliver(b);return true
  }
  function consume(input,reply){
    if(closed||!input.length)return
    const side=sides[+reply]
    if(bypass)return side.send(input)
    let b=input
    while(b.length&&!closed){
      if(bypass)return side.send(b)
      const header=side.first?8:48
      let need=side.need||header
      if(side.tail.length||b.length<need){
        const n=Math.min(need-side.tail.length,b.length)
        if(!side.store)side.store=Buffer.allocUnsafe(need)
        b.copy(side.store,side.tail.length,0,n)
        side.tail=side.store.subarray(0,side.tail.length+n);b=b.subarray(n)
        if(side.tail.length<need)return
      }
      const head=side.tail.length?side.tail:b
      if(side.first)need=head.readUInt32BE(0)===(reply?0x01110003:0x01118003)&&head.readUInt32BE(4)===0?(reply?320:40):-1
      else need=size(head,reply)
      if(need<0){reason=reply?'response':'request';fallback();if(!closed&&b.length)side.send(b);return}
      let packet
      if(side.tail.length){
        if(side.tail.length<need){
          side.store=Buffer.allocUnsafe(need);side.tail.copy(side.store);side.need=need;continue
        }
        packet=side.tail;side.store=null;side.need=0;side.tail=Buffer.alloc(0)
      }else if(b.length<need){
        side.need=need;side.store=Buffer.allocUnsafe(need);b.copy(side.store);side.tail=side.store.subarray(0,b.length);return
      }else{packet=b.subarray(0,need);b=b.subarray(need)}
      let valid
      if(side.first){
        side.first=false
        valid=packet.readUInt32BE(0)===(reply?0x01110003:0x01118003)&&packet.readUInt32BE(4)===0
        if(reply&&valid){
          device=packet.readUInt32BE(296)*65536+packet.readUInt32BE(300)
          eligible=packet.readUInt32BE(308)===0x303a1001&&packet[319]===3&&!sides[0].first
          if(!eligible)valid=false
        }
        if(valid)side.send(packet)
      }else valid=reply?response(packet):request(packet)
      if(!valid){
        reason=!eligible?'unsupported':!reply&&packet.readUInt32BE(0)===2?'unlink':'sequence';side.tail=packet;fallback();if(!closed&&b.length)side.send(b);return
      }
    }
  }
  return {request:b=>consume(b,false),response:b=>consume(b,true),
    snapshot:()=>({bypass,hits,reason,stableSignals,alternateZero,otherControls,configVerified,configRead,selected,sameDevice,unlinks,verified,configured,matched,overlap,eligible:eligible&&verified&&configured&&!bypass&&!closed}),
    close(){closed=true;pending.clear();invalidate();for(const s of sides){s.tail=Buffer.alloc(0);s.store=null}}}
}
