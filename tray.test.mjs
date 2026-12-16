import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync,writeFileSync,mkdirSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {once,EventEmitter} from 'node:events'
import {controller} from './tray.mjs'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js'

test('托盘：默认离线、单次授权、暂停撤回、超时、断开和重连',{timeout:12000},async t=>{
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'cw-tray-'))
  const device=join(dir,'local-device')
  mkdirSync(device)
  writeFileSync(join(device,'tasks.json'),JSON.stringify({version:{program:process.execPath,cwd:device,args:['--version']}}))
  const events=new EventEmitter(),states=[]
  const ctl=controller(dir,m=>{events.emit(m.type,m);if(m.type==='status'){states.push(m.state);events.emit(m.state)}},{webPort:0,edgePort:0,deadline:400})
  const cmd=(action,args={})=>ctl.command({action,...args})
  const c=new Client({name:'tray-test',version:'1'})
  t.after(async()=>{await c.close();await cmd('quit');assert.equal(realpathSync(dir),dir);rmSync(dir,{recursive:true})})
  ctl.status();assert.deepEqual(states,['offline'])
  assert.equal(existsSync(join(dir,'local-hub')),false)
  const open=once(events,'panel');await cmd('panel')
  const {origin,hash}=new URL((await open)[0].url)
  const api=async path=>(await fetch(origin+'/'+path,{method:'POST',headers:{'X-CloudWork':hash.slice(1)},body:'{}'})).json()
  const connect=async()=>{const ready=once(events,'online');await cmd('connect',{local:true});await ready}
  await connect()
  const [d]=await api('list');assert.deepEqual(d.capabilities,['tasks'])
  const {token}=await api('client')
  await c.connect(new StreamableHTTPClientTransport(new URL(origin+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+token}}}))
  const select=()=>c.callTool({name:'select_device',arguments:{id:d.id}})
  await select()
  const run=()=>c.callTool({name:'project_task',arguments:{task:'version'}})
  const ask=async()=>{const msg=once(events,'request');const receipt=run();return {receipt,id:(await msg)[0].id}}
  const first=await ask();await cmd('pause');assert.ok((await first.receipt).isError)
  assert.ok((await run()).isError);await cmd('resume')
  const next=await ask();await cmd('decision',{id:first.id,allow:true});await cmd('decision',{id:next.id,allow:false})
  assert.ok((await next.receipt).isError)
  const allowed=await ask();await cmd('decision',{id:allowed.id,allow:true})
  assert.equal(JSON.parse((await allowed.receipt).content[0].text).stdout.trim(),process.version)
  assert.ok((await run()).isError)
  const waiting=await ask();await cmd('disconnect');assert.ok((await waiting.receipt).isError)
  assert.equal(states.at(-1),'offline');await connect()
  assert.equal((await api('list'))[0].id,d.id);await assert.rejects(run());await select()
})
