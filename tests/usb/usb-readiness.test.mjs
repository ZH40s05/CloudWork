import test from 'node:test'
import assert from 'node:assert/strict'
import {Socket} from 'node:net'
import {usbDescriptor,usbManager} from '../../packages/protocol/usb-endpoint.mjs'

const empty={code:0,out:'',err:''}
const absent={code:1,out:'',err:'未找到 VHCI 接口'}
const occupied={...empty,out:'Port 3:\r\n    -> usbip://127.0.0.1:54321/2-7\r\n'}
const request={op:'import',busid:'1-2',key:'move',leaseId:'123e4567-e89b-12d3-a456-426614174000'}

// Model the one-line named pipe in memory. No helper, device, or external program is opened.
function fixture(t,{platform='win32',receiveEnabled=true,enabled=true}={}){
  const helper='test-controller',calls=[],sent=[],changes=[],responses=[]
  t.mock.method(Socket.prototype,'connect',function(path){
    assert.equal(path,helper)
    this.write=line=>{
      const {argv}=JSON.parse(line);calls.push(argv)
      const reply=argv[0]==='state'?{...empty,out:JSON.stringify({Devices:[]})}:responses.shift()
      Promise.resolve(reply).then(value=>{
        if(value===undefined)this.emit('error',Error('pipe not found'))
        else if(value===null)this.emit('timeout')
        else this.emit('data',Buffer.from(JSON.stringify(value)+'\n'))
      })
    }
    queueMicrotask(()=>this.emit('connect'))
    return this
  })
  const manager=usbManager({enabled,receiveEnabled,helper,commands:{platform},send:m=>sent.push(m.usb)})
  const listen=()=>manager.onReadinessChange(()=>changes.push(manager.descriptor.canImport))
  return {manager,listen,calls,sent,changes,responses}
}

test('Windows 管道须在配对后读到主控，配置助手本身不等于就绪',async t=>{
  assert.equal(usbDescriptor({helper:'configured',platform:'win32'}).canImport,false)
  const {manager,listen,calls,changes,responses,sent}=fixture(t)
  assert.equal(manager.descriptor.canImport,false);assert.deepEqual(calls,[])
  responses.push(empty,occupied,absent,empty)
  await listen()
  assert.equal(manager.descriptor.canImport,true)
  assert.deepEqual(await manager.list(),[])
  await manager.receive({op:'list',key:'inventory'})
  assert.match(sent.at(-1).devices[0].error,/主控/)
  assert.equal(manager.descriptor.canImport,false);assert.equal(manager.descriptor.canExport,true)
  assert.deepEqual(await manager.list(),[])
  assert.deepEqual(changes,[true,false,true])
  assert.deepEqual(calls.map(a=>a[0]),['port','port','state','port','state','port','state'])
})

test('失败、超时、缺字段、错误文本和截断记录不会被误认成空闲，导出仍独立',async t=>{
  const {manager,listen,responses,sent}=fixture(t)
  for(const reply of [undefined,null,absent,{code:0},{...empty,err:'error'},{...empty,out:'Port 7:'}]){
    responses.push(reply,reply)
    await listen()
    await manager.receive({op:'list',key:'inventory'})
    assert.equal(manager.descriptor.canImport,false);assert.equal(manager.descriptor.enabled,true)
    assert.equal(sent.at(-1).op,'listResult');assert.match(sent.at(-1).devices[0].error,/主控/)
  }
})

test('导入前重新核验主控，主控消失不发送 ready 或 attach',async t=>{
  const {manager,listen,responses,calls,sent,changes}=fixture(t)
  responses.push(empty,absent);await listen()
  await manager.receive(request);await new Promise(resolve=>setTimeout(resolve,0))
  assert.deepEqual(calls,[['port'],['port']]);assert.deepEqual(changes,[true,false])
  assert.deepEqual(sent.map(s=>s.op),['error']);assert.match(sent[0].error,/主控/)
})

test('撤权、关闭及断开会使迟到结果失效，重新授权才重新探测',async t=>{
  const {manager,listen,responses,calls,changes}=fixture(t,{receiveEnabled:false})
  await listen();assert.deepEqual(calls,[])
  for(const stop of [()=>manager.setReceive(false),()=>manager.setEnabled(false),()=>manager.releaseAll()]){
    await manager.setReceive(false)
    const wait=Promise.withResolvers();responses.push(wait.promise)
    await manager.setEnabled(true);await manager.setReceive(true)
    const pending=listen()
    await stop();wait.resolve(empty);await pending
    assert.equal(manager.descriptor.canImport,false)
  }
  assert.deepEqual(changes,[])
  assert.deepEqual(calls,[['port'],['port'],['port']])
  responses.push(empty);manager.rescan();await listen()
  assert.equal(manager.descriptor.canImport,true)
})

test('Linux 内置助手不探测 Windows 主控',async t=>{
  const {manager,listen,calls}=fixture(t,{platform:'linux'})
  await listen();manager.rescan();assert.equal(manager.descriptor.canImport,true);assert.deepEqual(calls,[])
})
