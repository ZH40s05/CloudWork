import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readFileSync,writeFileSync,chmodSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {desktopEntry,integration,panel} from './clients/portable/panel.mjs'

test('Unix panel: safe opt-in XDG entry or launch agent, preserve external ownership',{skip:process.platform==='win32'},t=>{
  const home=mkdtempSync(join(tmpdir(),'cw-login-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  assert.throws(()=>desktopEntry('path\nExec=bad'))
  for(const platform of ['darwin','linux']){
    const base='/Applications/Test A&B 100%/CloudWork.app'
    const reg=integration(base,{platform,home,config:home})
    assert.equal(reg.enabled(),false);reg.set(true);assert.equal(reg.enabled(),true)
    const path=join(home,platform==='darwin'?'Library/LaunchAgents/io.cloudwork.Client.plist':'autostart/io.cloudwork.Client.desktop')
    const text=readFileSync(path,'utf8');assert.ok(text.includes('--login'))
    if(platform==='darwin'){assert.ok(text.includes('A&amp;B'));assert.ok(text.includes('CloudWork.app/Contents/MacOS/CloudWork'))}
    else assert.ok(text.includes('100%%'))
    reg.set(false);assert.equal(reg.enabled(),false)
    writeFileSync(path,'other app');assert.throws(()=>reg.set(false));assert.throws(()=>reg.set(true));assert.equal(readFileSync(path,'utf8'),'other app')
  }
})
test('Unix controller advertises only installed features and never installs Windows updates',{skip:process.platform==='win32'},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'cw-panel-'));chmodSync(dir,0o700);t.after(()=>rmSync(dir,{recursive:true,force:true}))
  let login=false;const events=[]
  const ctl=panel({base:dir,dir,send:m=>events.push(m),tools:{capture:false},autostart:{enabled:()=>login,set:v=>login=v}})
  const command=(action,args)=>ctl.command({action,...args})
  await command('ready');await command('login',{value:true})
  const info=events.findLast(e=>e.type==='info');assert.equal(info.portable,true);assert.equal(info.login,true)
  assert.equal(info.canPreview,false);assert.equal(info.canUpdate,false)
  await assert.rejects(command('silentUpdate'));await command('quit')
})
