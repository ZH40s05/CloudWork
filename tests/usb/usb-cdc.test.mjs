import test from 'node:test'
import assert from 'node:assert/strict'
import {createCdcBridge} from '../../packages/protocol/usb-cdc.mjs'
import {createUsbPerf} from '../../packages/protocol/usb-perf.mjs'
import {enumerate,reqImport,repImport,req,rep,cfg,line} from './usb-wire.fixture.mjs'
const set=n=>req(n,0x2120,7,0,line),get=n=>req(n,0xa121,7)
function setup(accelerate=true,split=false,config=cfg){
  let t=0;const a=[],b=[],perf=createUsbPerf()
  const c=createCdcBridge({forward:p=>a.push(p),deliver:p=>b.push(p),accelerate,now:()=>t,onSample:perf.record})
  const send=f=>p=>{if(split)for(const x of p)f(Buffer.from([x]));else f(p)}
  const s={...c,request:send(c.request),response:send(c.response)}
  enumerate(s,config);s.request(set(3));t=20;s.response(rep(3,7))
  return {...s,a,b,perf,tick:()=>t+=1500}
}
test('split and joined PDUs: only confirmed repeated CDC requests are local',()=>{
  for(const split of [true,false]){
    const s=setup(true,split);s.request(Buffer.concat([set(4),get(5)]))
    assert.deepEqual(s.b.slice(-2),[rep(4,7),rep(5,7,line)]);assert.equal(s.a.length,4)
    assert.equal(s.perf.snapshot()['local.getLine'].count,1)
    s.tick();s.request(get(6));assert.deepEqual(s.a.at(-1),get(6))
    s.close();s.response(rep(6,7,line));assert.equal(s.b.length,6)
  }
})
test('DTR/RTS, break, configuration, failed or overlapped requests invalidate cache',()=>{
  for(const op of [0x2122,0x2123,9,0x010b,0x4001]){
    const s=setup();const control=req(4,op);s.request(control);s.response(rep(4));s.request(get(5))
    assert.deepEqual(s.a.slice(-2),[control,get(5)])
  }
  const s=setup();const change=set(4);change[48]=1;s.request(change);s.response(rep(4,0,null,-32));s.request(get(5));s.request(set(6));s.response(rep(6,7));s.response(rep(5,7,line));s.request(get(7));assert.equal(s.snapshot().hits,0)
})
test('unknown adapters, ambiguous descriptors, and observer do not answer locally',()=>{
  const cfg2=Buffer.from(cfg);cfg2[15]=3
  for(const s of [setup(false),setup(true,false,cfg2)]){s.request(set(4));assert.deepEqual(s.a.at(-1),set(4))}
  const a=[],b=[],c=createCdcBridge({forward:v=>a.push(v),deliver:v=>b.push(v),accelerate:true})
  const other=Buffer.from(repImport);other[308]=1;c.request(reqImport);c.response(other);c.request(set(2))
  assert.deepEqual(a,[reqImport,set(2)]);assert.deepEqual(b,[other]);assert.equal(c.snapshot().bypass,true)
})
test('no locally synthesized reply inside a partial remote PDU; unlink falls back without byte loss',()=>{
  const s=setup();const out=req(4,0x8000,7);out.writeUInt32BE(1,16);s.request(out);const r=rep(4,7,line);s.response(r.subarray(0,49));s.request(get(5));assert.equal(s.snapshot().hits,0)
  const u=req(6,0);u.writeUInt32BE(2);const data=Buffer.concat([u,set(7)]);s.request(data.subarray(0,3));s.request(data.subarray(3));s.response(r.subarray(49))
  assert.deepEqual(Buffer.concat(s.a.slice(-2)),data);assert.deepEqual(Buffer.concat(s.b.slice(-2)),r);assert.equal(s.snapshot().bypass,true)
})
test('bounded percentile window, fixed keys and isolated snapshots',()=>{
  const p=createUsbPerf();for(let i=0;i<1024;i++)p.record({kind:"getLine",ms:i,ok:i!==0})
  p.record({kind:"private",ms:4});const d=p.snapshot();assert.deepEqual(Object.keys(d),["remote.getLine"])
  assert.deepEqual(d["remote.getLine"],{count:1024,errors:1,samples:512,p50:767,p95:998,p99:1018});d["remote.getLine"].count=0;assert.equal(p.snapshot()["remote.getLine"].count,1024)
})
test('identical signals stay remote; only a confirmed edge-free round trip preserves coding',()=>{
  for(const [level,status,hits] of [[3,0,1],[2,0,0],[3,-32,0]]){
    const s=setup();s.request(req(4,0x2122,0,3));s.response(rep(4));s.request(set(5));s.response(rep(5,7))
    const op=req(6,0x2122,0,level);s.request(op);assert.deepEqual(s.a.at(-1),op)
    s.response(rep(6,0,null,status));s.request(get(7));assert.equal(s.snapshot().hits,hits)
  }
})
test('WinUSB OS query and explicit cancelled bulk read: all forwarded, never replayed',()=>{
  const s=setup();const query=req(4,0xc010,4,0,null,7);s.request(query);s.response(rep(4,4,Buffer.alloc(4)))
  const read=req(5,0x8000,64);read.writeUInt32BE(1,16);s.request(read)
  const cancel=req(6,0);cancel.writeUInt32BE(2);cancel.writeUInt32BE(5,20);s.request(cancel)
  const ack=rep(6,0,null,-104);ack.writeUInt32BE(4);s.response(ack)
  assert.deepEqual(s.a.slice(-3),[query,read,cancel]);assert.deepEqual(s.b.at(-1),ack)
  s.request(set(7));s.response(rep(7,7));s.request(get(8));assert.equal(s.snapshot().hits,1)
})
test('short import failures are flushed immediately even byte by byte',()=>{
  const out=[],s=createCdcBridge({forward:()=>{},deliver:b=>out.push(b)})
  s.request(reqImport);const failure=Buffer.from(repImport.subarray(0,8));failure[7]=1
  for(const byte of failure)s.response(Buffer.from([byte]))
  assert.deepEqual(Buffer.concat(out),failure);assert.equal(s.snapshot().bypass,true)
})
