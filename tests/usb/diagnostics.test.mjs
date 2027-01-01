import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {frame} from '../../packages/protocol/usb.mjs'
import {createUsbRouter} from '../../server/usb.mjs'

const args={source:'secret-source',target:'secret-target',busid:'7-123.4'}
function fixture(journal){
  const sent=[]
  const peer=id=>({id,usbEnabled:true,usb:{canExport:true,canImport:true,lifecycle:1},
    socket:{readyState:1,bufferedAmount:0,send:packet=>sent.push(packet)},usbCall:async()=>({confirmed:true})})
  const source=peer(args.source),target=peer(args.target)
  const router=createUsbRouter({journal,list:()=>[],live:new Map([[args.source,source],[args.target,target]])})
  return {router,source,target,sent}
}

test('USB 阶段计时以 Hub 为准，独立于本机时钟调整；中继只计一次有效载荷',async t=>{
  let now=100
  t.mock.method(performance,'now',()=>now)
  const {router,source,target,sent}=fixture()
  source.usbCall=async()=>{now+=12.25;return {confirmed:true}}
  target.usbCall=async()=>{now+=3.5;return {confirmed:true}}
  const item=await router.move(args)
  assert.deepEqual(Object.keys(item).sort(),['busid','createdAt','leaseId','source','state','target'])
  const secret=Buffer.from('secret-payload')
  const packet=frame(item.leaseId,secret)
  assert.equal(router.relay({},packet),false)
  assert.equal(router.relay(source,packet),true)
  assert.equal(router.relay(target,frame(item.leaseId,Buffer.alloc(17))),true)
  assert.equal(sent.length,2)
  const before=router.diagnostics()
  assert.deepEqual(before.stages.export,{count:1,failed:0,lastMs:12.25,maxMs:12.25,totalMs:12.25})
  assert.equal(before.stages.import.lastMs,3.5)
  assert.deepEqual(before.bytes,{toSource:17,toTarget:secret.length})
  assert.equal(before.lastFailure,null)
  assert.equal(before.droppedFrames,1)
  assert.equal(JSON.stringify(before).includes(item.leaseId),false)
  assert.doesNotMatch(JSON.stringify(before),/secret|7-123/)
  before.stages.export.count=-1;before.bytes.toTarget=-1
  assert.equal(router.diagnostics().stages.export.count,1)
  assert.equal(router.diagnostics().bytes.toTarget,secret.length)
  assert.deepEqual(await router.release(item.leaseId),{leaseId:item.leaseId,released:true})
  assert.equal(router.relay(target,packet),true)
  assert.equal(router.diagnostics().droppedFrames,2)
  assert.equal(router.diagnostics().lastFailure,null)
  source.usbCall=async()=>{now+=0.003;return {confirmed:true}}
  for(let i=0;i<10;i++)await router.release((await router.move(args)).leaseId)
  assert.deepEqual(router.diagnostics().stages.export,{count:11,failed:0,lastMs:0,maxMs:12.25,totalMs:12.28})
})

test('导入导出、权限和持久化失败独立归因；快照不含错误文本、路径或端点信息',async()=>{
  const {router,source,target}=fixture()
  target.usbPaused=true
  await assert.rejects(router.move(args),/暂停/)
  assert.equal(router.diagnostics().lastFailure,'preflight')
  target.usbPaused=false
  const fail=async m=>{if(m.op!=='release')throw Error('secret-'+m.op)}
  source.usbCall=fail
  await assert.rejects(router.move(args),/secret-export/)
  assert.equal(router.diagnostics().lastFailure,'export')
  source.usbCall=target.usbCall;target.usbCall=fail
  for(let i=0;i<50;i++)await assert.rejects(router.move({...args,busid:String(i)}),/secret-import/)
  const report=router.diagnostics()
  assert.equal(report.lastFailure,'import')
  assert.equal(report.stages.preflight.failed,1)
  assert.equal(report.stages.export.failed,1)
  assert.equal(report.stages.import.failed,50)
  assert.equal(report.stages.releaseSource.count,51)
  assert.equal(report.stages.releaseTarget.count,50)
  assert.equal(report.pendingCleanup,0)
  assert.doesNotMatch(JSON.stringify(report),/secret|7-123/)
  assert.ok(JSON.stringify(report).length<1600)
  const broken=fixture(join(tmpdir(),randomUUID(),'secret-journal')).router
  await assert.rejects(broken.move(args),{code:'ENOENT'})
  assert.equal(broken.leases.size,0)
  assert.equal(broken.diagnostics().lastFailure,'persist')
  assert.equal(broken.diagnostics().stages.export.count,0)
  assert.doesNotMatch(JSON.stringify(broken.diagnostics()),/secret|ENOENT/)
})

test('USB 背压只触发一次停止，错过的帧不计字节；清理失败复核只计实际发起次数',async()=>{
  const {router,source,target,sent}=fixture()
  const {leaseId}=await router.move(args)
  target.socket.bufferedAmount=16*1024*1024+1
  target.usbCall=async()=>{throw Error('secret-final-reply')}
  const packet=frame(leaseId,Buffer.alloc(7))
  assert.equal(router.relay(source,packet),true)
  assert.equal(router.diagnostics().lastFailure,'relay')
  router.closed(source,leaseId)
  assert.equal(router.relay(source,packet),true)
  await assert.rejects(router.release(leaseId),/未确认/)
  const report=router.diagnostics()
  assert.deepEqual(report.interruptions,{source:0,target:0,backpressure:1})
  assert.equal(report.droppedFrames,2)
  assert.equal(report.bytes.toTarget,0)
  assert.equal(sent.length,0)
  assert.equal(report.lastFailure,'releaseTarget')
  assert.equal(report.pendingCleanup,1)
  assert.doesNotMatch(JSON.stringify(report),/secret|7-123/)
  target.usbCall=async()=>({confirmed:true})
  await Promise.all([router.release(leaseId),router.release(leaseId)])
  const recovered=router.diagnostics()
  assert.equal(recovered.cleanupRetries,1)
  assert.equal(recovered.pendingCleanup,0)
  assert.equal(recovered.stages.releaseSource.count,1)
  assert.equal(recovered.stages.releaseTarget.count,2)
  assert.equal(recovered.stages.releaseTarget.failed,1)
})
