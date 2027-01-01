import test from 'node:test'
import assert from 'node:assert/strict'
import {capabilityNames,deviceTools,projectAccess,usbDescriptor} from '../../server/core/capabilities.mjs'
import {reconcileAccess} from '../../server/core/lifecycle.mjs'
import {androidProfile} from '../../server/android.mjs'

const offer=(...names)=>names.map(name=>({name,inputSchema:{type:'object'}}))
const names=peer=>peer.tools.map(t=>t.name)
const reportedUsb=Object.freeze({enabled:true,canImport:true,canExport:true,protocol:'usbip-1.1.1'})
function endpoint(){
  return {policyV:2,available:{cua:true,usb:true,usbReceive:true},reportedUsb,
    policy:{master:true,cua:true,foreground:true,ssh:true,usb:true,usbReceive:true},
    offered:offer('run_steps','zoom','ssh_exec','file_push','browser_tabs','browser_upload','project_task'),
    browserReady:true,browserFlowV:1,pending:new Map()}
}

test('Desktop offers keep upstream schemas and order but not untrusted extensions',()=>{
  const raw=offer('adb','get_guide','ssh_exec','run_steps','project_task','browser_tabs')
  const tools=deviceTools(raw,false)
  assert.deepEqual(tools.map(t=>t.name),['get_guide','run_steps'])
  assert.equal(tools[0].inputSchema,raw[1].inputSchema)
  assert.equal(deviceTools(raw,true).at(-1).name,'project_task')
  assert.throws(()=>deviceTools(offer('get_window_state'),true))
  const peer=endpoint()
  peer.temporary=true;peer.browserFlowV=undefined
  assert.deepEqual(names(projectAccess(peer)),['run_steps','zoom','ssh_exec','file_push','browser_tabs'])
  peer.available.cua=false;peer.browserReady=false
  assert.deepEqual(names(projectAccess(peer)),['ssh_exec','file_push'])
  for(const key of ['paused','restrict']){
    const view=projectAccess({...peer,[key]:true})
    assert.deepEqual(view.tools,[])
    assert.equal(view.usbEnabled,false)
    assert.equal(view.monitor,false)
    assert.equal(view.preview,false)
  }
})

test('USB readiness is independent of policy and a receive-only v2 grant cannot enable export',()=>{
  assert.equal(usbDescriptor({...reportedUsb,canImport:1}),null)
  assert.deepEqual(usbDescriptor({...reportedUsb,platform:'win32',lifecycle:2,secret:'hidden'}),
    {...reportedUsb,platform:'win32',lifecycle:0})
  const peer=endpoint();peer.policy.usb=false
  const v2=projectAccess(peer)
  assert.equal(v2.usb.canImport,true);assert.equal(v2.usb.canExport,false)
  assert.equal(projectAccess({...peer,policyV:1}).usbEnabled,false)
  assert.equal(projectAccess({...peer,available:{usbReceive:false}}).usbEnabled,false)
  peer.policy.usb=true;peer.policy.usbReceive=false
  assert.equal(projectAccess(peer).usb.canImport,false)
  assert.equal(projectAccess(peer).usb.canExport,true)
  assert.equal(reportedUsb.canImport,true)
  const old={offered:offer('run_steps'),available:{cua:true},policyV:0}
  assert.deepEqual(names(projectAccess(old)),['run_steps'])
  assert.deepEqual(names(projectAccess(old,{master:false,cua:true})),[])
})

test('Android screenshot authority does not imply input, preview, USB, or desktop SSH',()=>{
  const policy={master:true,command:false,screen:true,foreground:false,cua:false,usb:false,usbReceive:false,ssh:false}
  const mobile=androidProfile({mobileV:1,policyV:3,platform:'android',publicKey:'fixture',tools:[],policy},true)
  const peer={mobile,policy:mobile.policy,offered:mobile.tools}
  const view=projectAccess(peer)
  assert.deepEqual(names(view).sort(),['get_desktop_state','get_guide'])
  assert.deepEqual(capabilityNames({...peer,...view}),['screen'])
  assert.equal(view.preview,false);assert.equal(view.usbEnabled,false)
  assert.deepEqual(capabilityNames({...peer,enabled:false}),[])
  assert.deepEqual(capabilityNames(undefined),[])
})

test('Revocation invalidates old results without freeing the lane or enabling unavailable services',()=>{
  const p=endpoint(),events=[]
  const hooks={usb:{disconnected:(_,side)=>events.push(side??'all')},
    preview:{disable:()=>events.push('video'),prune:()=>events.push('input')}}
  p.preview={input:true}
  reconcileAccess(p,hooks)
  assert.deepEqual(capabilityNames(p),['cua','ssh','files','browser','tasks','usb'])
  const op={name:'run_steps'};p.pending.set('cua',op)
  p.transfer={name:'file_push',abort:()=>events.push('file')}
  p.ssh={stop:()=>events.push('ssh')}
  p.policy.foreground=false;p.policy.usb=false
  reconcileAccess(p,hooks)
  assert.deepEqual(events,['send','input'])
  assert.equal(op.revoked,undefined)
  p.paused=true;reconcileAccess(p,hooks)
  assert.deepEqual(events,['send','input','video','all','ssh','file'])
  assert.equal(p.browserReady,false);assert.equal(op.revoked,true)
  p.paused=false;reconcileAccess(p,hooks)
  assert.equal(p.pending.get('cua'),op);assert.equal(op.revoked,true)
  assert.ok(names(p).includes('run_steps'));assert.ok(!names(p).includes('browser_tabs'))
  assert.equal(p.offered.length,7)
})
