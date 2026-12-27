import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {browserTools,validBrowser} from './packages/protocol/browser.mjs'
import {allowed,channel,validate} from './packages/protocol/policy.mjs'

test('browser is not a CUA relay and does not opt into a remote debugger',()=>{
  const manifest=JSON.parse(readFileSync(new URL('./packages/browser-extension/manifest.json',import.meta.url)))
  assert.equal(manifest.manifest_version,3)
  assert.equal(manifest.host_permissions,undefined)
  assert.equal(manifest.externally_connectable,undefined)
  assert.ok(manifest.permissions.includes('nativeMessaging'))
  for(const {name} of browserTools){assert.equal(channel(name),'browser');assert.equal(allowed.has(name),false)}
})
test('browser operation contract: literal addresses, scoped steps, bounded typed inputs',()=>{
  const nav=a=>validate({name:'browser_tabs',arguments:a})
  assert.ok(nav({action:'list'}));assert.ok(nav({action:'open',url:'http://127.0.0.1/'}))
  for(const url of ['chrome://version','data:text/html,1','file:///a','about:blank','javascript:0','https://user:pass@host'])assert.ok(!nav({action:'open',url}))
  for(const a of [{action:'list',tab:1},{action:'close'},{action:'navigate',tab:-1,url:'https://test/'},{action:'release',tab:0},{action:'list',method:'Runtime.evaluate'}])assert.ok(!nav(a))
  const ok=steps=>validate({name:'browser_act',arguments:{tab:1,steps}})
  assert.ok(ok([{action:'fill',ref:'snapshot-1',text:''},{action:'drag',x:5,y:5,toX:6,toY:7},{action:'wait',selector:'#done'}]))
  const click={action:'click',selector:'#ok'}
  for(const action of ['check','uncheck','open_link']){
    assert.ok(ok([{action,ref:'visible-5'},{action,selector:'button',timeoutMs:1600}]))
    for(const s of [{x:0,y:0},{selector:'a',url:'https://test/'},{selector:'input',key:'Space'},{ref:'e',text:'1'},{}])
      assert.equal(ok([click,{action,...s}]),false)
  }
  for(const step of [{action:'drag',x:1,y:2},{...click,ref:'old'},{...click,x:1,y:2},{action:'press'},{action:'eval'},
    {action:'wait',timeoutMs:10001,text:'ok'},{action:'fill',ref:'x',text:'A'.repeat(65536)},JSON.parse('{"action":"click","__proto__":{},"selector":"a"}')])assert.ok(!ok([step]))
  assert.ok(!ok([])&&!ok(Array(33).fill(click)))
  assert.equal(validBrowser('browser_debugger',{}),false)
  assert.equal(validBrowser('browser_snapshot',{tab:1,maxChars:0}),false)
  assert.equal(validBrowser('browser_screenshot',{tab:1}),true)
})
