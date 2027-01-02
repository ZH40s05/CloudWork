import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {createScheduler,traffic} from '../../packages/protocol/traffic-scheduler.mjs'
function harness(){
  const sent=[],acks=[],socket=Object.assign(new EventEmitter(),{readyState:1,bufferedAmount:0,send(data,done){sent.push(data);acks.push(done)}})
  let t=0;const q=createScheduler(socket,{now:()=>t})
  const put=(x,id='a',valid=()=>true)=>q.enqueue(id,x,valid)
  function ack(ms=0){t+=ms;acks.shift()()}
  return {sent,acks,socket,q,put,ack}
}
test('busy socket: bounded credits, FIFO per lease, fair file progress and independent controls',()=>{
  const {put,ack,socket,sent,acks,q}=harness()
  for(let i=0;i<28;i++)put('A'+i)
  assert.equal(sent.length,8);put('file',null);put('B','b');let grant=true;put('revoked','c',()=>grant);grant=false
  while(acks.length)ack()
  assert.ok(sent.indexOf('file')>=8&&sent.indexOf('file')<=16);assert.ok(sent.indexOf('B')<13)
  assert.deepEqual(sent.filter(x=>x.startsWith('A')),Array.from({length:28},(_,i)=>'A'+i))
  assert.equal(q.snapshot().stale,1);assert.ok(!sent.includes('revoked'));assert.equal(q.snapshot().queued,0)
  assert.equal(traffic(socket),traffic(socket))
})
test('slow writes reduce concurrency and block size, sustained healthy writes recover',()=>{
  const {q,put,ack}=harness();const initial=q.snapshot();put('x');ack(70);assert.equal(q.snapshot().limit,4)
  assert.equal(q.blockSize(),65536);for(let i=0;i<80;i++){put('fast');ack(1)}
  assert.ok(q.snapshot().limit>initial.limit);assert.equal(q.snapshot().slow,1)
})
test('bounded backpressure, close detaches pending work; no stale data on reconnect',()=>{
  const {socket,put,q,sent}=harness();socket.bufferedAmount=1024*1024
  assert.equal(put(Buffer.alloc(16*1024*1024)),false);assert.ok(put('secret'));assert.equal(q.snapshot().count,1)
  socket.emit('close');assert.equal(q.snapshot().count,0);assert.equal(put('next'),false);assert.deepEqual(sent,[])
})
