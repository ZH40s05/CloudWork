import test from 'node:test'
import assert from 'node:assert/strict'
import {negotiateServices} from '../../server/core/negotiate.mjs'
import {retireSession} from '../../server/core/lifecycle.mjs'

const policy={master:true,ssh:true,cua:true,foreground:true,usb:true,usbReceive:true}
const hello={platform:'win32',publicKey:'verified',policy,policyV:2,browserV:1,fileV:1,sshExec:true,
  monitorV:1,previewV:1,previewInputV:1,previewTouchV:1,managedUpdateV:1,updatePushV:1}
const tools=Object.freeze([{name:'run_steps'}])
const plan=(overrides={},session={})=>negotiateServices({...hello,...overrides},
  {dev:false,temporary:false,tls:true,tools,...session})

test('协商只派生当前会话的服务，设备上限不能被权限或预览输入版本放宽',()=>{
  const {state,preview,monitor,files}=plan({available:{cua:true,foreground:false,usbReceive:true}})
  assert.ok(files&&monitor&&state.accessRequests)
  assert.equal(state.updateTransport,'push')
  assert.equal(preview.input,false);assert.equal(preview.touch,false)
  assert.equal(state.available.usb,false);assert.equal(state.available.usbReceive,true)
  assert.ok(state.offered.some(t=>t.name==='browser_upload'))
  assert.equal(tools.length,1);assert.ok(!('publicKey' in state))
  const dev=plan({},{dev:true}).state
  assert.equal(dev.available.usb,false);assert.equal(dev.available.usbReceive,false)
  assert.equal(dev.updateTransport,undefined)
})

test('未协商版本、临时接入或未加密连接不继承永久桌面服务',()=>{
  for(const p of [plan({policy:undefined}),plan({policyV:1}),plan({},{temporary:true}),plan({},{tls:false})]){
    assert.equal(p.files,false);assert.equal(p.state.browserV,undefined)
    assert.equal(p.state.updateTransport,undefined);assert.equal(p.state.accessRequests,false)
  }
  assert.equal(plan({},{tls:false}).preview,null)
  assert.equal(plan({},{temporary:true}).state.offered.some(t=>t.name==='ssh_exec'),true)
  assert.equal(plan({policyV:1},{temporary:true}).state.offered.some(t=>t.name==='ssh_exec'),false)
})

test('撤销后迟到的 socket close 不得重复清理或将撤权改为普通断线',()=>{
  const events=[],record=x=>()=>events.push(x)
  const op={finish:record('finish')},p={enabled:true,usbEnabled:true,tools:[1],pending:new Map([['lane',op]]),
    ssh:{stop:record('ssh')},fileLane:{stop:record('file')},transfer:{abort:record('abort')},monitor:{enable:record('monitor')}}
  const resources={requests:{forgetPeer:record('requests')},preview:{disable:record('preview')}}
  retireSession(p,resources,true);retireSession(p,resources)
  assert.equal(p.enabled,false);assert.equal(p.usbEnabled,false);assert.equal(op.revoked,true)
  assert.deepEqual(events,['requests','ssh','abort','file','monitor','preview','finish'])
})
