import test from 'node:test'
import assert from 'node:assert/strict'
import {createUsbRouter} from '../../server/usb.mjs'
import {frame,unframe} from '../../packages/protocol/usb.mjs'
import {enumerate,req,rep,line} from './usb-wire.fixture.mjs'
import {profiles,runProfile} from '../../deploy/bench-usb-network.mjs'
test('closed-loop relay only accelerates supported, actively authorized pairs; release forgets all state',async()=>{
  for(const cdc of ['observe','esp32s3','auto','off'])for(const legacy of [true,false]){
    const peer=id=>({id,usbEnabled:true,usb:{platform:'win32',lifecycle:1,canImport:true,canExport:true,cdcV:1},
      socket:{readyState:1,bufferedAmount:0,send(b,done){this.last=unframe(b).payload;done?.()}},usbCall:async()=>({confirmed:true})})
    const s=peer('src'),t=peer('dst');if(legacy)delete t.usb.cdcV
    const live=new Map([[s.id,s],[t.id,t]])
    const hub=createUsbRouter({cdc,live,list:()=>[]})
    const args={source:s.id,target:t.id,busid:'3-5'}
    const {leaseId}=await hub.move(args)
    const bridge={request:p=>hub.relay(t,frame(leaseId,p)),response:p=>hub.relay(s,frame(leaseId,p))}
    enumerate(bridge);bridge.request(req(3,0x2120,7,0,line));bridge.response(rep(3,7))
    const get=req(4,0xa121,7);bridge.request(get)
    if(!legacy&&['auto','esp32s3'].includes(cdc)){
      assert.deepEqual(t.socket.last,rep(4,7,line));assert.equal(hub.diagnostics().requests['local.getLine'].count,1)
    }else assert.deepEqual(s.socket.last,get)
    const prev=t.socket.last;s.usb.canExport=false;bridge.request(req(5,0xa121,7));assert.equal(t.socket.last,prev)
    s.usb.canExport=true;await hub.release(leaseId);bridge.request(get);assert.equal(t.socket.last,prev)
  }
})
test('weak network profiles exercise real PDUs and fair scheduling without dropping requests',()=>{
  for(const [r,l] of profiles){
    const a=runProfile(r,l,{accelerate:false}),b=runProfile(r,l)
    assert.equal(a.hits,0);assert.ok(b.hits>0);assert.ok(b.physical<a.physical)
    for(const s of [a,b]){assert.equal(s.ack,s.tx);assert.equal(s.requests['remote.signals'].count,180);assert.equal(s.files,108);assert.equal(s.physical+s.hits,s.tx);assert.equal(s.queue.flight,0)}
    assert.deepEqual(runProfile(r,l),b)
  }
})
