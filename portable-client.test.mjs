import test from 'node:test'
import {deviceProfile,supportedChange} from './server/permissions.mjs'
import assert from 'node:assert/strict'
import {options,approvedPin,controls} from './clients/portable/client.mjs'

test('Unix 连接参数：仅 WSS、恢复不覆盖绑定、平台和 USB 方向独立',()=>{
  assert.equal(options(['host-name']).manual,'wss://host-name:7576/device')
  assert.equal(options(['--usb-receive'],'linux').usb,false)
  assert.equal(options(['--foreground'],'darwin').cua,true)
  for(const args of [['--usb'],['ws://127.0.0.1:1234/device'],['--temporary','--restore'],['--restore','--trust-code','0000'],['--password','oops']])
    assert.throws(()=>options(args,'darwin'))
})
test('Unix 绑定：核对完整短码，只保存全长 SPKI，不接受更换或过期身份',async()=>{
  const info={state:'untrusted',hash:'1234'.repeat(16)}
  const code='1234 1234 1234 1234 1234 1234'
  assert.equal(await approvedPin(info,undefined,async()=>code),info.hash)
  assert.equal(await approvedPin({...info,state:'ready'}),undefined)
  for(const state of ['untrusted','ready'])await assert.rejects(approvedPin({...info,state},'aaaa'.repeat(6)))
  for(const state of ['changed','expired','invalid'])await assert.rejects(approvedPin({...info,state},code))
})
test('Unix 控制会话：本机开关为授权上限，降权取消旧桌面操作',async()=>{
  const events=[],c=controls(options(['--cua','--usb-receive'],'linux'),()=>({
    setCua:value=>events.push(value),cancelCalls:lane=>events.push(lane),setUsbReceive:value=>events.push(value),refreshUsb(){}
  }))
  await assert.rejects(c.setPermission('mode','full'));await assert.rejects(c.setPermission('usb',true))
  await c.setPermission('mode','terminal');assert.equal(c.isActive('cua'),false)
  await c.setPermission('usbReceive',false);assert.equal(c.isActive('usb'),false)
  assert.deepEqual(events,['cua',false,false]);assert.equal(c.isActive('tasks'),true)
  c.restrict({master:false});assert.equal(c.isActive('ssh'),false)
})

test('跨平台握手：Unix 不推 Windows 更新，不把缺少的 USB 或桌面权限当作已支持',()=>{
  const mac=deviceProfile({platform:'darwin',arch:'arm64',available:{cua:true,foreground:false,usb:true}},false)
  assert.deepEqual(mac.traits,{platform:'darwin',shell:'sh',arch:'arm64'})
  assert.equal(mac.windowsUpdates,false);assert.equal(supportedChange(mac,'usb',true),false)
  assert.equal(supportedChange(mac,'mode','background'),true);assert.equal(supportedChange(mac,'mode','full'),false)
  const linux=deviceProfile({platform:'linux',available:{usbReceive:true}},false)
  assert.equal(linux.windowsUpdates,false);assert.equal(linux.available.usbReceive,true);assert.equal(linux.available.usb,false)
  assert.equal(deviceProfile({},false).windowsUpdates,true)
  assert.equal(deviceProfile({platform:'win32'},true).available.usb,false)
  assert.equal(deviceProfile({platform:'anything'},false).windowsUpdates,false)
})
