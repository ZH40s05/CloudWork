import assert from 'node:assert/strict'
import test from 'node:test'
import {join} from 'node:path'
import {readFileSync,existsSync} from 'node:fs'
import {once} from 'node:events'
import {randomUUID} from 'node:crypto'
import {spawn} from 'node:child_process'
import {sandbox,until} from './deploy/smoke-fixture.mjs'
import {packet,packets} from './packages/browser-bridge/native.mjs'
import {createBrowserBridge} from './packages/browser-bridge/index.mjs'
import {locations} from './packages/browser-bridge/install.mjs'

test('native framing assembles split headers, coalesced data and rejects oversized frames',async()=>{
  const chunks=packets(100),messages=[]
  chunks.on('data',m=>messages.push(m))
  const input=Buffer.concat([packet({id:1}),packet({id:2})])
  for(const b of input.subarray(0,5))chunks.write(Buffer.of(b))
  chunks.write(input.subarray(5));assert.deepEqual(messages,[{id:1},{id:2}])
  const bad=once(chunks,'error');chunks.write(Buffer.from([101,0,0,0]));await bad
})
test('Windows and Unix installation is per browser, app channel and current user',()=>{
  const edge=locations('client','edge',true,'win32'),chrome=locations('client','chrome',false,'win32')
  assert.ok(edge.registry.startsWith('HKCU'));assert.match(edge.registry,/Microsoft.*Edge.*NativeMessagingHosts/)
  assert.notEqual(chrome.host,edge.host);assert.notEqual(chrome.launcher,edge.launcher)
  assert.throws(()=>locations('client','../bad',false))
})
test('real native host: one origin, no automatic profile takeover, pending cancellation and channel isolation',{skip:process.platform!=='linux',timeout:25000},async t=>{
  const tmp=sandbox(),root=join(tmp.dir,"a ' quoted path"),prev=process.env.CHROME_CONFIG_HOME
  process.env.CHROME_CONFIG_HOME=tmp.dir
  const app=dev=>createBrowserBridge({root:dev?root+' dev':root,dev})
  const main=app(false),dev=app(true),children=[]
  t.after(async()=>{
    dev.close();main.close()
    for(const child of children)if(child.exitCode===null&&!child.signalCode){child.kill();await once(child,'exit')}
    if(prev===undefined)delete process.env.CHROME_CONFIG_HOME;else process.env.CHROME_CONFIG_HOME=prev
    tmp.remove()
  })
  const install={op:'install',target:'chromium'}
  for(const ctl of [main,dev]){await ctl.command(install);assert.equal(ctl.status().error,'');assert.equal(ctl.status().enabled,false)}
  const loc=locations(root,'chromium',false),alt=locations(root+' dev','chromium',true)
  const get=path=>JSON.parse(readFileSync(path))
  const [origin]=get(loc.manifest).allowed_origins
  const other=get(alt.manifest).allowed_origins[0];assert.notEqual(origin,other)
  const run=identity=>{const p=spawn(loc.launcher,[identity],{stdio:'pipe'});children.push(p);return p}
  assert.equal((await once(run(other),'exit'))[0],1)
  const send=async profile=>{
    const p=run(origin),frames=[];p.stdout.pipe(packets()).on('data',m=>frames.push(m))
    p.stdin.write(packet({type:'hello',v:1,profile}));await until(()=>frames.length,'native session');return {p,frames}
  }
  const first=randomUUID(),second=randomUUID()
  const a=await send(first),b=await send(second)
  assert.equal(main.status().selected,first);assert.equal(main.status().ready,false)
  await main.command({op:'enable',value:true});main.activate(true)
  assert.equal(main.status().actionsV,1)
  await assert.rejects(()=>main.callTool({name:'browser_act',arguments:{tab:1,steps:[
    {action:'click',selector:'#first'},{action:'check',selector:'#second'}]}}),/重新加载浏览器扩展/)
  assert.equal(a.frames.some(m=>m.type==='call'),false)
  const list=()=>main.callTool({name:'browser_tabs',arguments:{action:'list'}})
  const pending=list();const sent=await until(()=>a.frames.find(m=>m.type==='call'),'call')
  assert.equal(b.frames.some(m=>m.enabled||m.type==='call'),false)
  a.p.stdin.write(packet({type:'reply',id:sent.id,result:{content:[{type:'text',text:'OK'}]}}))
  assert.equal((await pending).content[0].text,'OK')
  const interrupted=assert.rejects(list(),/中断/);a.p.stdin.end();await interrupted
  assert.equal(main.status().ready,false);assert.equal(main.status().selected,first)
  await main.command({op:'profile',id:second});assert.ok(main.status().ready)
  await main.command({op:'remove'});assert.ok(!existsSync(loc.manifest)&&existsSync(alt.manifest))
  await dev.command({op:'remove'});assert.ok(!existsSync(alt.manifest))
})
