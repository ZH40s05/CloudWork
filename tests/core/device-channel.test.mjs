import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import {desktopServices,routeBinary} from '../../packages/protocol/device-channel.mjs'
import {frame as file} from '../../packages/protocol/file-transfer.mjs'
import {frame as usb,unframe} from '../../packages/protocol/usb.mjs'
import {encodeBlock} from '../../packages/protocol/update-transfer.mjs'
import {deviceCalls} from '../../server/transport/device-calls.mjs'

test('binary lanes: direction, framing and nested magic cannot switch services',()=>{
  const id=randomUUID(),data=Buffer.from('CWUSB1'.repeat(10))
  const fileFrame=file(id,23,data),update=encodeBlock(id,data,0),relay=usb(id,fileFrame)
  const lanes={file:m=>m,update:b=>b,usb:b=>unframe(b)}
  assert.deepEqual(routeBinary(fileFrame,lanes),{id,offset:23,data})
  assert.equal(routeBinary(update,lanes),update)
  assert.deepEqual(routeBinary(relay,lanes),{leaseId:id,payload:fileFrame})
  for(const raw of [update,fileFrame,Buffer.from('CWV1'),relay.subarray(0,21)])
    assert.throws(()=>routeBinary(raw,{usb:()=>true}))
  assert.throws(()=>routeBinary(fileFrame.subarray(0,12),lanes))
})

test('desktop capabilities cannot be inferred from a newer version or an unsigned reply',()=>{
  const all={browserV:1,fileV:1,previewV:1,monitorV:1}
  const context={policyV:2,signed:true,identity:true,temporary:false,transfer:true}
  const none={files:false,browser:false,preview:false,monitor:false}
  const services=(options,message=all)=>desktopServices(message,{...context,...options})
  assert.deepEqual(services({}),{files:true,browser:true,preview:true,monitor:true})
  for(const policyV of [0,1,3])assert.deepEqual(services({policyV}),none)
  assert.deepEqual(services({temporary:true}),{...none,monitor:true,preview:true})
  assert.deepEqual(services({signed:false}),{...none,monitor:true})
  assert.deepEqual(services({signed:false,identity:false}),none)
  assert.deepEqual(services({},{browserV:2,fileV:true,previewV:2,monitorV:2}),none)
})

test('stale completion and a revoked result cannot free or populate a new CUA lane',async()=>{
  let online=true
  const sent=[],socket={readyState:1,send:s=>sent.push(JSON.parse(s))}
  const call={name:'get_window_state',arguments:{pid:42}}
  const rpc=deviceCalls({socket,tools:[call]},()=>online,randomUUID)
  const first=rpc.call(call)
  const previous=rpc.pending.get('cua')
  assert.throws(()=>rpc.call(call),/忙/)
  previous.revoked=true
  rpc.reply({key:sent[0].key,result:{content:[{type:'text',text:'hidden'}]}})
  const a=await first;assert.equal(a.isError,true);assert.doesNotMatch(JSON.stringify(a),/hidden/)
  const second=rpc.call(call)
  previous.finish({content:[]})
  rpc.reply({key:sent[0].key,result:{content:[]}})
  rpc.reply({key:sent[1].key,result:{}})
  assert.equal(rpc.pending.size,1)
  rpc.reply({key:sent[1].key,result:{content:[]}})
  assert.deepEqual(await second,{content:[]})
  online=false;assert.throws(()=>rpc.call(call),/离线/)
  assert.equal(sent.length,2)
})

test('a synchronous socket failure does not leave a busy lane or timer behind',async()=>{
  const socket={readyState:1,send(){throw Error('disconnected')}}
  const request={name:'list_windows',arguments:{}}
  const rpc=deviceCalls({socket,tools:[request]},()=>true,randomUUID)
  await assert.rejects(rpc.call(request),/disconnected/)
  assert.equal(rpc.pending.size,0)
})

test('管理页按需生成统计摘要，不透传设备身份或错误原文',()=>{
  const html=readFileSync(new URL('../../server/index.html',import.meta.url),'utf8')
  const summary=runInNewContext(html.slice(html.indexOf('function transportSummary('),html.indexOf('const readStats='))+';transportSummary')
  const usb={bytes:{toSource:600,toTarget:424},pendingCleanup:1,cleanupRetries:3,lastFailure:'receipt',droppedFrames:2,
    stages:{receipt:{count:1,lastMs:16}},id:'sensitive'}
  assert.match(summary({usb,preview:{activeViewers:0}}).join(' '),/回执核对 16 ms.*没有实时观看/)
  const viewer={bytes:512,dropped:{congestion:1,waitingKey:2}}
  const preview={activeSources:1,activeViewers:2,sources:[{sourceBytes:512,viewers:[viewer,viewer],name:'sensitive'}]}
  const text=summary({usb,preview}).join(' ')
  assert.match(text,/待核实归还 1.*转发 1.0 KiB.*跳过 6 帧/)
  assert.doesNotMatch(text,/sensitive/)
})
