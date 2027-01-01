import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {mkdtempSync,rmSync,writeFileSync,chmodSync,mkdirSync} from 'node:fs'
import {terminalAccess,desktopIssue,watchWake,portableSession} from '../../clients/portable/session.mjs'
import {panel} from '../../clients/portable/panel.mjs'

const yes={accessibility:true,screen:true}
function fakeSocket(){
  return Object.assign(new EventEmitter(),{
    readyState:1,pings:[],cancelled:[],
    ping(data){this.pings.push(data)},
    cancelCalls(lane){this.cancelled.push(lane)},
    terminate(){this.readyState=3;this.emit('close')}
  })
}

test('macOS: TCC preflight never prompts or captures; malformed and denied grants fail closed',async()=>{
  const invoke=async(file,args,options)=>{
    assert.equal(file,'/usr/bin/osascript');assert.ok(options.timeout>0)
    assert.match(args.at(-1),/CGPreflightScreenCaptureAccess/)
    assert.doesNotMatch(args.at(-1),/Request|WithOptions|Image/)
    return {stdout:JSON.stringify(yes)}
  }
  assert.deepEqual(await terminalAccess(invoke),yes)
  const check=probe=>desktopIssue({platform:'darwin',env:{CW_DRIVER:process.execPath},probe,invoke:async()=>{}})
  assert.equal(await check(()=>yes),'')
  assert.match(await check(()=>({...yes,accessibility:'true'})),/辅助功能/)
  assert.match(await check(()=>({...yes,screen:false})),/屏幕录制/)
  assert.match(await check(()=>{throw Error()}),/无法核实/)
})

test('macOS: reject a bad bundle signature before probing; Linux headless never claims a desktop',{skip:process.platform==='win32'},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'cw-probe-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const app=join(dir,'CuaDriver.app'),bin=join(app,'Contents','MacOS'),driver=join(bin,'cua-driver')
  mkdirSync(bin,{recursive:true});writeFileSync(driver,'fixture');chmodSync(driver,0o700)
  let probed=false,called
  const env={CW_DRIVER:driver},platform='darwin'
  const issue=await desktopIssue({platform,env,probe:()=>{probed=true},invoke:async(...args)=>{called=args;throw Error()}})
  assert.match(issue,/签名/);assert.equal(probed,false)
  assert.equal(called[0],'/usr/bin/codesign')
  assert.deepEqual(called[1],['--verify','--strict','--all-architectures',app])
  assert.match(await desktopIssue({platform:'linux',env}),/图形会话/)
  assert.equal(await desktopIssue({platform:'linux',env:{...env,DISPLAY:':1'}}),'')
  chmodSync(driver,0o600);assert.match(await desktopIssue({platform,env}),/可执行/)
})

test('resume: ping only an open socket; unrelated pong and old replies cannot mask a dead link',t=>{
  t.mock.timers.enable({apis:['setInterval','setTimeout']})
  let now=0
  const s=fakeSocket(),control=watchWake(s,{now:()=>now,timeout:1000})
  s.readyState=0;control.wake();assert.equal(s.pings.length,0)
  s.readyState=1;now=60000;t.mock.timers.tick(3000)
  control.wake();assert.equal(s.pings.length,1)
  s.emit('pong',s.pings[0]);t.mock.timers.tick(1200);assert.equal(s.readyState,1)
  control.wake();s.emit('pong',Buffer.alloc(0));s.emit('pong',s.pings[0])
  t.mock.timers.tick(1200);assert.equal(s.readyState,3)
  assert.equal(s.listenerCount('pong'),0);control.wake();assert.equal(s.pings.length,2)
})

test('portable session: do not probe terminal-only CLI; late macOS revocation cancels desktop and retires only the active socket',async()=>{
  let checked=0,current=true,permission=yes,hook,session
  const ui={available:{cua:false},current:()=>current,policy:()=>({ssh:false,cua:true,foreground:true}),
    foregroundAllowed:()=>true,isActive:()=>true}
  const config={platform:'darwin',start:async options=>{session=options;return fakeSocket()},notice:()=>{},
    inspect:async()=>{checked++;return ''},probe:()=>permission,bind:value=>{hook=value}}
  const cli=await portableSession({ui,cua:false},config)
  assert.equal(checked,0);cli.terminate()
  ui.available.cua=true
  const socket=await portableSession({ui,cua:true},config)
  assert.equal(checked,1);assert.equal(session.cua,true)
  permission={...yes,screen:false};current=false;await hook.refresh()
  assert.equal(socket.readyState,1);current=true;await hook.refresh()
  assert.deepEqual(socket.cancelled,['cua']);assert.equal(socket.readyState,3)
  assert.deepEqual(session.ui.policy(),{ssh:false,cua:false,foreground:false})
  assert.equal(session.ui.foregroundAllowed(),false);assert.equal(session.ui.isActive('cua'),false)
})

test('Mac panel: denied mode is masked locally and remotely, wake preserves pause, reconnect rechecks only current host state',{skip:process.platform==='win32'},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'cw-host-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const url='wss://example.test:7576/device'
  writeFileSync(join(dir,'device.json'),JSON.stringify({url}),{mode:0o600})
  const events=[];let captured,socket
  const ctl=panel({dir,base:dir,platform:'darwin',autostart:{enabled:()=>false},tools:{capture:false},send:m=>events.push(m),
    inspect:async({probe})=>probe()?.screen?'':'未授权屏幕录制',
    start:async options=>{captured=options;socket=fakeSocket();return socket}})
  const command=(action,fields)=>ctl.command({action,...fields})
  t.after(()=>command('quit'))
  await command('hostAccess',{...yes,screen:false});await command('ready');await command('reconnect',{paused:true})
  captured.ui.paired(url)
  assert.equal(events.findLast(e=>e.type==='status').mode,'terminal')
  assert.equal(captured.cua,false);assert.equal(captured.ui.available.cua,false)
  assert.equal(captured.ui.policy().ssh,true);assert.equal(captured.ui.policy().cua,false)
  await assert.rejects(captured.ui.setPermission('mode','full'));await assert.rejects(command('permissions',{key:'mode',value:'full'}))
  await command('hostWake');assert.equal(socket.pings.length,1);assert.equal(captured.ui.paused(),true)
  await command('hostAccess',yes);assert.equal(captured.ui.policy().cua,false)
  await command('disconnect');await command('hostWake');assert.equal(socket.pings.length,1)
  await command('reconnect');captured.ui.paired(url);assert.equal(captured.cua,true)
  const changes=[]
  socket.reportPolicy=()=>changes.push(captured.ui.policy().cua)
  socket.setCua=async value=>changes.push(value)
  await command('hostAccess',{...yes,screen:false});assert.equal(socket.readyState,1)
  assert.deepEqual(changes,[false,false]);assert.equal(captured.ui.isActive('ssh'),true)
  assert.equal(events.findLast(e=>e.type==='status').mode,'terminal')
  await command('hostAccess',yes);assert.equal(captured.ui.policy().cua,false)
})
