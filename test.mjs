import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import WebSocket from 'ws'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {hub} from './hub.mjs'
import {connectDriver,attach} from './device.mjs'

test('隔离配对、同名设备、持久连接、整批透传、拒绝和撤销',{timeout:15000},async t=>{
  let clock=0
  const dir=mkdtempSync(join(tmpdir(),'cloudwork-test-'))
  const pem=execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout','-','-out','-'],{encoding:'utf8',stdio:['ignore','pipe','pipe']})
  const cert=pem.slice(pem.indexOf('-----BEGIN CERTIFICATE'))
  const h=hub(dir,{key:pem,cert},()=>clock)
  const clients=[],drivers=[],sockets=[]
  t.after(async()=>{
    for(const s of sockets)s.terminate()
    for(const c of [...clients,...drivers])await c.close()
    h.ws.close();h.web.close();h.edge.close()
  })
  for(const s of [h.web,h.edge]){s.listen(0,'127.0.0.1');await once(s,'listening')}
  const base='http://127.0.0.1:'+h.web.address().port
  const edge='wss://127.0.0.1:'+h.edge.address().port+'/device'
  const post=(path,obj={},admin=h.admin)=>fetch(base+'/'+path,{method:'POST',headers:{'x-cloudwork':admin},body:JSON.stringify(obj)})
  const api=async(path,obj)=>(await post(path,obj)).json()
  assert.equal((await post('invite',{},'bad')).status,403)
  assert.match(await (await fetch(base)).text(),/我的电脑/)
  let approve=true
  async function pair(label,invite){
    const d=await connectDriver(new StdioClientTransport({command:process.execPath,args:['fixture.mjs',label]}))
    drivers.push(d.client)
    const socket=new WebSocket(edge,{ca:cert});sockets.push(socket)
    return new Promise(resolve=>{
      socket.once('close',()=>resolve(null))
      attach(socket,d,{name:'同名',token:label.repeat(32),invite},async()=>{
        if(approve==='disconnect') socket.terminate()
        return approve===true
      },resolve)
    })
  }
  const expired=(await api('invite')).code; clock+=300001
  assert.equal(await pair('E',expired),null)
  const code=(await api('invite')).code
  const a=await pair('A',code);assert.ok(a)
  assert.equal(await pair('C',code),null)
  const b=await pair('B',(await api('invite')).code);assert.ok(b);assert.notEqual(a,b)
  await api('edit',{id:a,name:'同名',note:'Zepp'})
  assert.deepEqual((await api('list')).map(x=>x.note),['Zepp',''])
  assert.ok(!readFileSync(join(dir,'devices.json'),'utf8').includes('A'.repeat(32)))
  async function connect(id){
    const {token}=await api('grant',{id})
    const client=new Client({name:'test',version:'1'});clients.push(client)
    await client.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+token}}}))
    return client
  }
  const A=await connect(a), B=await connect(b)
  assert.deepEqual((await A.listTools()).tools.map(t=>t.name),['run_steps','get_window_state'])
  const args={steps:[{tool:'click',args:{}},{tool:'scroll',args:{}}],observe:{}}
  const run=c=>c.callTool({name:'run_steps',arguments:args})
  const receipt=async c=>JSON.parse((await run(c)).content[0].text)
  await assert.rejects(A.callTool({name:'click',arguments:{}}))
  await assert.rejects(A.callTool({name:'run_steps',arguments:{steps:[{tool:'run_script'}]}}))
  assert.deepEqual(await receipt(A),{device:'A',count:1,args})
  approve=false;assert.ok((await run(B)).isError);approve=true
  assert.equal((await receipt(A)).count,2)
  await api('revoke',{id:a});await assert.rejects(A.listTools())
  assert.equal(await pair('A'),null)
  assert.deepEqual(await receipt(B),{device:'B',count:1,args})
  approve='disconnect'
  const lost=await run(B)
  assert.ok(lost.isError);assert.match(lost.content[0].text,/未知/)
  approve=true;assert.equal(await pair('B'),b)
  assert.deepEqual(await receipt(B),{device:'B',count:1,args})
  const rotated=await connect(b)
  await assert.rejects(B.listTools())
  assert.equal((await receipt(rotated)).count,2)
})
