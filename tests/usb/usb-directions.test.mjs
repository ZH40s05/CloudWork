import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer,connect,Socket} from 'node:net'
import {once} from 'node:events'
import {usbManager} from '../../packages/protocol/usb-endpoint.mjs'

const source='123e4567-e89b-12d3-a456-426614174000',target='123e4567-e89b-12d3-a456-426614174001'
const request=op=>({op,leaseId:op==='export'?source:target,busid:'1-2',key:op,bind:false})
function fixture(opts={}){
  const sent=[],calls=[]
  const manager=usbManager({independent:true,helper:'',send:m=>sent.push(m.usb),
    commands:{platform:'linux',client:'fake',server:'fake',run:async(_,args)=>{calls.push(args);return {out:'busid 1-2'}}},...opts})
  return {manager,sent,calls}
}
test('独立 USB 的四种初始和热切换组合：未共享时不得枚举或导出',async()=>{
  for(const enabled of [false,true])for(const receiveEnabled of [false,true]){
    const {manager,calls,sent}=fixture({enabled,receiveEnabled})
    const check=()=>{
      const {canExport,canImport,enabled:active,components}=manager.descriptor
      assert.deepEqual([canExport,canImport,active],[enabled,receiveEnabled,enabled||receiveEnabled])
      assert.deepEqual(components,{client:true,server:true})
    }
    check();await manager.setEnabled(!enabled);await manager.setReceive(!receiveEnabled)
    await manager.setEnabled(enabled);await manager.setReceive(receiveEnabled);check();manager.rescan();check()
    await manager.receive({op:'list'});assert.equal(sent.at(-1).devices.length,Number(enabled))
    if(!enabled){await manager.receive(request('export'));assert.equal(sent.at(-1).op,'error')}
    if(!receiveEnabled){await manager.receive(request('import'));assert.equal(sent.at(-1).op,'error')}
    assert.equal(calls.length,Number(enabled))
  }
})

for(const disable of ['export','import'])test('双向租约只清理被撤权的一侧：'+disable,async t=>{
  // Only in-process TCP loopbacks; neither native tools nor drivers are used.
  const server=createServer(),accepted=once(server,'connection')
  server.listen(0,'127.0.0.1');await once(server,'listening')
  let imported,exported
  const {manager,sent}=fixture({enabled:true,receiveEnabled:true,port:server.address().port,
    commands:{platform:'linux',client:'fake',server:'fake',run:async(_,args)=>{
      if(args[2]==='attach'){imported=connect(Number(args[1]),'127.0.0.1');await once(imported,'connect')}
      return {out:''}
    }}})
  t.after(async()=>{await manager.releaseAll();imported?.destroy();exported?.destroy();server.close()})
  await manager.receive(request('export'));[exported]=await accepted
  await manager.receive(request('import'));assert.equal(sent.at(-1).op,'attached')
  const keepImport=disable==='export'
  if(keepImport)await manager.setEnabled(false);else await manager.setReceive(false)
  const write=leaseId=>manager.receiveBinary({leaseId,payload:Buffer.from('live')})
  assert.equal(write(keepImport?source:target),false)
  const data=once(keepImport?imported:exported,'data',{signal:AbortSignal.timeout(1500)})
  assert.equal(write(keepImport?target:source),true)
  assert.equal((await data)[0].toString(),'live')
  await manager.releaseAll();assert.equal(write(keepImport?target:source),false)
})

test('共享撤权后，即使立即恢复也不得回传旧列表',async()=>{
  const gate=Promise.withResolvers()
  const {manager}=fixture({enabled:true,receiveEnabled:true,commands:{platform:'linux',client:'fake',server:'fake',run:()=>gate.promise}})
  const pending=manager.list();await manager.setEnabled(false);await manager.setEnabled(true)
  gate.resolve({out:'busid 1-2'});assert.deepEqual(await pending,[])
  assert.equal((await manager.list())[0].busid,'1-2')
})

test('Windows 仅接收时可验证主控，不枚举本地或误取消另一侧的探测',async t=>{
  const calls=[],responses=[]
  t.mock.method(Socket.prototype,'connect',function(path){
    assert.equal(path,'fake-pipe')
    this.write=line=>{
      calls.push(JSON.parse(line).argv)
      responses.shift().then(()=>this.emit('data',Buffer.from(JSON.stringify({code:0,out:''})+'\n')))
    }
    queueMicrotask(()=>this.emit('connect'));return this
  })
  const {manager}=fixture({receiveEnabled:true,helper:'fake-pipe',commands:{platform:'win32'}})
  const {descriptor}=manager,gate=Promise.withResolvers();responses.push(gate.promise)
  assert.equal(descriptor.enabled,false)
  const pending=manager.onReadinessChange(()=>{})
  await manager.setEnabled(true);await manager.setEnabled(false);gate.resolve();await pending
  assert.deepEqual([descriptor.enabled,descriptor.canExport,descriptor.canImport],[true,false,true])
  assert.deepEqual(await manager.list(),[]);assert.deepEqual(calls,[['port']])
  const stale=Promise.withResolvers();responses.push(stale.promise)
  const probe=manager.onReadinessChange(()=>{});await manager.setReceive(false);stale.resolve();await probe
  assert.deepEqual([descriptor.enabled,descriptor.canExport,descriptor.canImport],[false,false,false])
})

test('独立 USB 缺失组件时不宣告对应能力，保留组件探测信息',async()=>{
  const {manager}=fixture({enabled:true,commands:{platform:'win32',client:'fake',run:async()=>({out:''})}})
  const d=manager.descriptor
  assert.deepEqual([d.enabled,d.canExport,d.canImport],[false,false,false])
  assert.deepEqual(d.components,{client:true,server:false})
  await manager.setReceive(true)
  assert.deepEqual([d.enabled,d.canExport,d.canImport],[true,false,true])
  await manager.setEnabled(false);assert.equal(d.enabled,true)
})

test('收回接收并重新授权，不恢复探测中的旧导入请求',async()=>{
  const gate=Promise.withResolvers(),calls=[]
  const {manager,sent}=fixture({enabled:true,receiveEnabled:true,commands:{platform:'win32',client:'fake',server:'fake',
    run:(_,args)=>{calls.push(args);return gate.promise}}})
  const pending=manager.receive(request('import'))
  await manager.setReceive(false);await manager.setReceive(true)
  gate.resolve({out:'--once --terse'});await pending
  assert.deepEqual(calls,[['--help']]);assert.equal(sent.at(-1).op,'error')
  assert.equal(manager.descriptor.canImport,true)
})
