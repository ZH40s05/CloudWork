import test from 'node:test'
import assert from 'node:assert/strict'
import {makeFrame,parseFrame,maxPreviewFrame} from '../../packages/protocol/preview.mjs'
const key={width:960,height:540,seq:0xffffffff,timestamp:0x12345678,key:true,
  data:Uint8Array.of(0,0,0,1,103,66,0,31,0,0,1,104,206,0,0,1,101,136)}
test('CWV1：大端、非零偏移切片与 Annex B 访问单元',()=>{
  const msg=makeFrame(key),buf=new Uint8Array(msg.length+70);buf.set(msg,9)
  assert.deepEqual(parseFrame(buf.subarray(9,9+msg.length)),key)
  assert.equal(Buffer.from(msg.subarray(0,20)).toString('hex'),'43575631010003c0021c0000ffffffff12345678')
  const p={...key,key:false,seq:0,data:Uint8Array.of(0,0,1,65,3)}
  assert.deepEqual(parseFrame(makeFrame(p).buffer),p)
})
test('CWV1：拒绝伪造关键帧、保留位、截断和过大数据',()=>{
  for(const i of [0,4,5,7,9,10,11,20]){const b=makeFrame(key);b[i]^=1;assert.throws(()=>parseFrame(b))}
  for(const b of [new Uint8Array(maxPreviewFrame+1),makeFrame(key).slice(0,-1),null])assert.throws(()=>parseFrame(b))
  for(const bad of [{seq:-1},{timestamp:2**32},{width:65538},{height:0},{key:false},{data:Uint8Array.of(0,0,1,101,55)}])assert.throws(()=>makeFrame({...key,...bad}))
})
