import test from 'node:test'
import assert from 'node:assert/strict'
import {generateKeyPairSync,sign} from 'node:crypto'
import {once} from 'node:events'
import WebSocket from 'ws'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {automaticTLS} from './server/identity.mjs'
import {hub} from './server/hub.mjs'
import {sandbox,testApi,until} from './deploy/smoke-fixture.mjs'

test('browser WSS: no spoofed CUA grant, hot ready, revoke while in flight, legacy fallback',{timeout:25000},async t=>{
  const tmp=sandbox(),ip='127.0.0.1',client=new Client({name:'browser-test',version:'1'})
  const {tls}=automaticTLS(tmp.dir,ip),srv=hub(tmp.dir,tls);let ws
  t.after(async()=>{
    ws?.terminate();await client.close();srv.ws.close()
    await Promise.all([srv.web,srv.edge].map(s=>new Promise(done=>s.close(done))));tmp.remove()
  })
  for(const s of [srv.edge,srv.web]){s.listen(0,ip);await once(s,'listening')}
  const {base,post}=testApi('http://'+ip+':'+srv.web.address().port,srv.admin)
  const {password}=await post('keys',{action:'create',days:1,maxUses:1,name:'isolated'})
  const keys=generateKeyPairSync('ed25519'),publicKey=keys.publicKey.export({format:'jwk'}).x
  const policy={master:true,cua:false,foreground:false,usb:false,usbReceive:false,ssh:false}
  const send=m=>ws.send(JSON.stringify(m))
  async function pair(auth,policyV=2){
    ws=new WebSocket(`wss://${ip}:${srv.edge.address().port}/device`,{ca:tls.cert})
    let binding;ws.once('upgrade',r=>{binding=r.socket.exportKeyingMaterial(32,'EXPORTER-CloudWork-device').toString('hex')})
    const rpc=async msg=>{send(msg);return JSON.parse((await once(ws,'message'))[0])}
    await once(ws,'open')
    const {challenge}=await rpc({...auth,publicKey,browserV:1,policyV,policy,platform:'linux',name:'test',tools:[{name:'browser_tabs',description:'fake'}]})
    return rpc({proof:sign(null,Buffer.from(`CloudWork/device/v1:${challenge}:${binding}`),keys.privateKey).toString('base64url')})
  }
  const {paired:id,browserV,issued}=await pair({enroll:true,password});assert.equal(browserV,1)
  const {token}=await post('client')
  await client.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+token}}}))
  const call=(name,args)=>client.callTool({name,arguments:args})
  const tabs=()=>call('browser_tabs',{action:'list'})
  const select=async()=>JSON.parse((await call('select_device',{id})).content[0].text).tools
  const has=async()=> (await select()).includes('browser_tabs')
  assert.ok(!await has());await assert.rejects(tabs)
  send({browser:{ready:true}});await until(has,'browser available')
  assert.ok(!(await select()).some(t=>['run_steps','ssh_exec'].includes(t)))
  await assert.rejects(()=>call('browser_tabs',{action:'navigate',tab:1,url:'file:///secret'}))
  const act=()=>call('browser_act',{tab:12,steps:[{action:'click',ref:'btn'},{action:'open_link',ref:'link'}]})
  await assert.rejects(act,/整批未执行/)
  send({browser:{ready:true,actionsV:2}})
  await until(async()=>JSON.parse((await call('select_device',{id})).content[0].text).browserActionsV===2,'version ready')
  await assert.rejects(()=>call('browser_act',{tab:12,steps:[{action:'click',ref:'btn'},{action:'wait',stableMs:300}]}),/整批未执行/)
  assert(!(await select()).includes('browser_upload'));assert(!(await select()).includes('file_push'))
  const received=once(ws,'message'),response=act(),frame=JSON.parse((await received)[0])
  assert.equal(frame.params.arguments.steps[1].action,'open_link')
  send({key:frame.key,result:{content:[{type:'text',text:'received'}]}})
  assert.equal((await response).content[0].text,'received')
  const waiting=once(ws,'message'),request=tabs();const {key}=JSON.parse((await waiting)[0])
  send({browser:{ready:false}});send({browser:{ready:true}})
  send({key,result:{content:[{type:'text',text:'stale'}]}})
  const stale=await request;assert.ok(stale.isError);assert.doesNotMatch(stale.content[0].text,/stale/)
  send({policy,paused:true});send({policy,paused:false})
  await until(async()=>!(await has()),'resume needs fresh local readiness');await assert.rejects(tabs)
  ws.close();await once(ws,'close')
  const legacy=await pair({token:issued},1);assert.equal(legacy.paired,id);assert.equal(legacy.browserV,undefined)
  await assert.rejects(tabs)
})
