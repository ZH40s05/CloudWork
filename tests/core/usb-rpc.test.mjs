import test from 'node:test'
import assert from 'node:assert/strict'
import {usbRpc} from '../../server/transport/usb-rpc.mjs'

test('USB: match connection, lease, key and operation; closed is not a receipt',async()=>{
  const sent=[],closed=[]
  const rpc=usbRpc(m=>sent.push(m),(...args)=>closed.push(args))
  const other=usbRpc(()=>{},assert.fail)
  const done=rpc.usbCall({op:'release',leaseId:'A'},'released')
  const reply={key:sent[0].key,leaseId:'A',op:'released',confirmed:true}
  other.usbReply(reply)
  rpc.usbReply({...reply,op:'closed',cleanupError:'pending'})
  rpc.usbReply({...reply,leaseId:'B'})
  rpc.usbReply({...reply,op:'attached'})
  rpc.usbReply({...reply,key:'stale'})
  rpc.usbReply(reply);rpc.usbReply(reply)
  assert.equal(await done,reply)
  assert.deepEqual(closed,[['A','pending']])
})

test('USB: targeted cancellation and disconnect never let old replies settle replacement calls',async()=>{
  const sent=[],rpc=usbRpc(m=>sent.push(m),assert.fail)
  const request=()=>rpc.usbCall({op:'import',leaseId:'A'},'attached')
  const first=request(),list=rpc.usbCall({op:'list'},'listResult')
  rpc.cancelUsb('A')
  await assert.rejects(first,/已取消/)
  const replacement=request()
  rpc.usbReply({...sent[0],op:'attached'})
  rpc.usbReply({...sent[1],op:'listResult',devices:[]})
  assert.deepEqual((await list).devices,[])
  rpc.cancelUsb();await assert.rejects(replacement,/已取消/)
})

test('USB: failed writes, endpoint errors and timeouts reject once, without retry',async t=>{
  for(const send of [()=>{throw Error('offline')},()=>Promise.reject(Error('offline'))]){
    await assert.rejects(usbRpc(send,assert.fail).usbCall({op:'list'},'listResult'),/offline/)
  }
  t.mock.timers.enable({apis:['setTimeout']})
  const sent=[],rpc=usbRpc(m=>sent.push(m),assert.fail)
  const list=()=>rpc.usbCall({op:'list'},'listResult')
  const first=list()
  rpc.usbReply({...sent[0],op:'error',error:'x'.repeat(600)})
  await assert.rejects(first,e=>e.message.length===512)
  const timeout=list();t.mock.timers.tick(35000)
  await assert.rejects(timeout,/超时/)
  rpc.usbReply({...sent[1],op:'listResult'})
  assert.equal(sent.length,2)
})
