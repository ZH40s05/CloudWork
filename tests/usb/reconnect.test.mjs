import test from 'node:test'
import assert from 'node:assert/strict'
import {setImmediate as flush} from 'node:timers/promises'
import {createUsbRouter} from '../../server/usb.mjs'

const args={source:'a',target:'b',busid:'3-4'}
function endpoint(id,usbCall){
  return {id,usbEnabled:true,usb:{platform:'win32',canImport:true,canExport:true,lifecycle:1},usbCall}
}

test('快速重连先于接收端归还：只补查新连接的源端凭据，不向已归还端重发释放',async()=>{
  const wait=Promise.withResolvers(),calls=[]
  const a=endpoint('a',async m=>{if(m.op==='release')throw Error('断线')})
  const b=endpoint('b',async m=>{calls.push(['b',m.op]);if(m.op==='release')return wait.promise})
  const live=new Map([['a',a],['b',b]])
  const router=createUsbRouter({live,list:()=>[]})
  const {leaseId}=await router.move(args)
  const drain=router.disconnected(a)
  await flush()
  const next=endpoint('a',async m=>{calls.push(['a',m.op,m.leaseId]);return {confirmed:true}})
  live.set('a',next);router.note(next,[],1);router.note(next,[],1)
  await flush()
  assert.equal(router.leases.get(leaseId).state,'releasing')
  assert.deepEqual(calls,[['b','import'],['b','release']])
  wait.resolve({confirmed:true});await drain;await flush()
  assert.deepEqual(calls,[['b','import'],['b','release'],['a','receipt',leaseId]])
  assert.equal(router.leases.size,0)
  const report=router.diagnostics()
  assert.equal(report.interruptions.source,1)
  assert.equal(report.stages.releaseSource.failed,1)
  assert.equal(report.stages.receipt.count,1)
  assert.equal(report.stages.receipt.failed,0)
  assert.equal(report.pendingCleanup,0)
  assert.equal(report.cleanupRetries,0) // Reading a receipt must not be a second release.
})

test('一个凭据查询失败不阻塞其余租约，重复报告不产生重复查询',async()=>{
  const calls=[]
  const a=endpoint('a',async m=>{if(m.op==='release')throw Error('断线')})
  const b=endpoint('b',async()=>({confirmed:true}))
  const live=new Map([['a',a],['b',b]])
  const router=createUsbRouter({live,list:()=>[]})
  const first=await router.move(args)
  const second=await router.move({...args,busid:'3-5'})
  await router.disconnected(a)
  const next=endpoint('a',async m=>{
    calls.push(m)
    if(m.leaseId===first.leaseId)throw Error('端点超时')
    return {confirmed:true}
  })
  live.set('a',next);router.note(next,[],1);await flush();router.note(next,[],1);await flush()
  assert.deepEqual(calls,[first,second].map(({leaseId})=>({op:'receipt',leaseId})))
  assert.deepEqual([...router.leases.keys()],[first.leaseId])
  const report=router.diagnostics()
  assert.equal(report.stages.receipt.count,2)
  assert.equal(report.stages.receipt.failed,1)
  assert.equal(report.lastFailure,'receipt')
  assert.equal(report.pendingCleanup,1)
})

test('重连先报告回执版本，后恢复共享授权：不需要再次报告描述符',async()=>{
  const old=endpoint('a',async m=>{if(m.op==='release')throw Error('断线')})
  const live=new Map([['a',old],['b',endpoint('b',async()=>({confirmed:true}))]])
  const router=createUsbRouter({live,list:()=>[]})
  await router.move(args);await router.disconnected(old)
  const calls=[]
  const next=endpoint('a',async m=>{calls.push(m.op);return {confirmed:true}})
  next.usbEnabled=false;live.set('a',next);router.note(next,[],1);await flush()
  assert.deepEqual(calls,[]);assert.equal(router.leases.size,1)
  next.usbEnabled=true;router.resumed(next);router.resumed(next);await flush()
  assert.deepEqual(calls,['receipt']);assert.equal(router.leases.size,0)
})
