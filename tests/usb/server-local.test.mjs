import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer,createConnection} from 'node:net'
import {once} from 'node:events'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {setImmediate as flush} from 'node:timers/promises'
import {createUsbRouter} from '../../server/usb.mjs'
import {localUsbEndpoint} from '../../server/local-usb.mjs'
import {USB_HELPER_PIPE} from '../../packages/protocol/usb-endpoint.mjs'
import {frame} from '../../packages/protocol/usb.mjs'

// Exercise the real endpoint, RPC and relay. Only the native service and remote device are simulated.
async function fixture(t,prior){
  const dir=mkdtempSync(join(tmpdir(),'cw-host-'))
  const helper=process.platform==='win32'?USB_HELPER_PIPE+'-test-'+randomUUID():join(dir,'ipc')
  const journal=join(dir,'local.json'),hubJournal=join(dir,'leases.json')
  if(prior){
    writeFileSync(journal,JSON.stringify([{id:prior,done:true}]))
    writeFileSync(hubJournal,JSON.stringify([{leaseId:prior,source:'server',target:'remote',busid:'1-3',waiting:['server']}]))
  }
  const seen=[],sockets=new Set(),state={service:true,controller:true}
  const track=s=>{sockets.add(s);s.once('close',()=>sockets.delete(s));return s}
  const service=createServer(socket=>{
    track(socket).once('data',async line=>{
      const {argv}=JSON.parse(line);seen.push(argv)
      const reply=(out='',code=0)=>socket.write(JSON.stringify({code,out,err:''})+'\n')
      switch(argv[0]){
        case 'cloudwork-status':return reply(JSON.stringify({helper:state.service,builtin:true,protocol:2}))
        case 'port':return reply(state.slot||'',state.controller?0:1)
        case 'state':return reply(JSON.stringify({Devices:state.devices??[{BusId:'1-3',InstanceId:'test',DeviceName:'Test'}]}))
        case 'export':state.stream=socket;return reply('capture:'+'a'.repeat(32))
        case 'wait-release':return state.returnError?reply(state.returnError,1):reply()
        case '--tcp-port':{
          state.controllerSocket=track(createConnection(Number(argv[1]),argv[4]))
          await once(state.controllerSocket,'connect')
          state.slot='Port 4:\r\n    -> usbip://127.0.0.1:'+argv[1]+'/'+argv[6]+'\r\n'
          return reply('4')
        }
        case 'detach':state.slot='';state.controllerSocket.destroy();return reply()
        default:assert.fail('unexpected native command '+argv[0])
      }
    })
  })
  service.listen(helper);await once(service,'listening')
  let router
  const settings={enabled:false,receive:false}
  const host=localUsbEndpoint({settings,save(){},journal,router:()=>router,platform:'win32',helper})
  const remote={id:'remote',usbEnabled:true,usb:{lifecycle:1,canImport:true,canExport:true},
    usbCall:async()=>({confirmed:true}),receiveBinary:p=>{state.received=p}}
  router=createUsbRouter({local:host.local,live:new Map([['remote',remote]]),list:()=>[remote],journal:hubJournal})
  host.start()
  t.after(async()=>{
    try{await host.close()}finally{
      for(const socket of sockets)socket.destroy()
      await new Promise(resolve=>service.close(resolve))
      rmSync(dir,{recursive:true,force:true})
    }
  })
  return {host,router,remote,state,seen}
}

test('服务器本机：未装、仅共享、主控就绪和失效分别上报；检查不能提权或打开任一开关',async t=>{
  const {host,state,seen,router}=await fixture(t)
  assert.equal(seen.length,0)
  state.service=false
  assert.equal((await host.set('receive',true)).available,false)
  assert.equal(host.local.usbEnabled,false)
  state.service=true;state.controller=false
  assert.equal((await host.set('enabled',true)).descriptor.canImport,false)
  assert.equal(host.local.usb.canExport,true)
  state.controller=true
  assert.equal((await router.inventory())[0].usb.canImport,true)
  state.controller=false
  assert.equal((await router.inventory())[0].usb.canImport,false)
  assert.ok(seen.every(([op])=>['port','cloudwork-status','state'].includes(op)))
})

test('服务器本机：接收无需开启共享；导入与导出均传输二进制并归还原租约',{timeout:6000},async t=>{
  const {host,state,remote,router,seen}=await fixture(t)
  await host.set('receive',true)
  const inbound={source:'remote',target:'server',busid:'1-3'},outbound={...inbound,source:'server',target:'remote'}
  await assert.rejects(router.move(outbound),/未授权/)
  const incoming=await router.move(inbound)
  const packet=Buffer.from([0,2,10,255]),data=once(state.controllerSocket,'data')
  assert.ok(router.relay(remote,frame(incoming.leaseId,packet)))
  assert.deepEqual((await data)[0],packet)
  await router.release(incoming.leaseId)
  assert.deepEqual(seen.at(-1),['detach','-p','4'])
  await host.set('receive',false);await host.set('enabled',true)
  const outgoing=await router.move(outbound)
  const arrived=Promise.withResolvers()
  remote.receiveBinary=arrived.resolve
  state.stream.write(packet)
  assert.deepEqual((await arrived.promise).payload,packet)
  await router.release(outgoing.leaseId)
  assert.deepEqual(seen.at(-1),['wait-release','a'.repeat(32)])
  assert.equal(router.leases.size,0)
  const report=router.diagnostics()
  assert.equal(report.stages.preflight.failed,1)
  assert.equal(report.stages.persist.count,6)
  assert.deepEqual(report.bytes,{toSource:0,toTarget:packet.length*2})
})

test('本机复合设备拔出中断：两项功能共享一个租约，缺失和存根不能当作归还',{timeout:6000},async t=>{
  const {host,router,remote,state,seen}=await fixture(t)
  const composite={BusId:'1-3',InstanceId:'secret-instance',DeviceName:'secret-composite',Interfaces:2,
    FunctionDrivers:['usbser','WinUSB'],Physical:true,Stub:false,ClientIPAddress:null}
  state.devices=[composite]
  await host.set('enabled',true)
  const inventory=async()=>(await router.inventory())[0].usb.devices
  const before=await inventory()
  assert.equal(before.length,1);assert.equal(before[0].interfaces,2)
  const args={source:'server',target:'remote',busid:'1-3'}
  const {leaseId}=await router.move(args)
  await assert.rejects(router.move(args),/租约/)
  state.devices=[];state.returnError='USB native device did not return: 1-3'
  router.closed(remote,leaseId)
  await assert.rejects(router.release(leaseId),/未确认/)
  assert.equal(router.diagnostics().pendingCleanup,1)
  state.devices=[{...composite,Stub:true}]
  await assert.rejects(router.release(leaseId),/未确认/)
  state.devices=[composite]
  await router.release(leaseId)
  assert.deepEqual(await inventory(),before)
  assert.equal(seen.filter(([op])=>op==='export').length,1)
  const report=router.diagnostics()
  assert.equal(report.interruptions.target,1)
  assert.equal(report.stages.releaseSource.failed,2)
  assert.equal(report.stages.releaseTarget.count,1)
  assert.equal(report.cleanupRetries,2)
  assert.equal(report.pendingCleanup,0)
  assert.doesNotMatch(JSON.stringify(report),/secret|1-3|native device/)
})

test('本机重启：只有恢复共享授权后，才能用持久化回执核销原租约',async t=>{
  const {host,seen,router}=await fixture(t,randomUUID())
  await host.view();await flush();assert.equal(router.leases.size,1)
  await host.set('enabled',true);await flush()
  assert.equal(router.leases.size,0)
  assert.ok(seen.every(([op])=>op==='cloudwork-status'))
})
