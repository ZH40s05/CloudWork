import {credential,introduce} from './pair-fixture.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import {once} from 'node:events'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {request} from 'node:http'
import WebSocket from 'ws'
import {hub} from './server/hub.mjs'

const init={jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'test',version:'1'}}}
const call=(name,args={})=>({jsonrpc:'2.0',id:2,method:'tools/call',params:{name,arguments:args}})
async function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'cloudwork-session-'))
  const {web,edge,ws,admin}=hub(dir)
  t.after(async()=>{
    for(const s of ws.clients)s.terminate()
    ws.close()
    await Promise.all([edge,web].map(server=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections()})))
    rmSync(dir,{recursive:true,force:true})
  })
  for(const s of [web,edge]){s.listen(0,'127.0.0.1');await once(s,'listening')}
  const base='http://127.0.0.1:'+web.address().port,url=base+'/mcp'
  const api=async(path,data={})=>{
    const res=await fetch(base+'/'+path,{method:'POST',headers:{'x-cloudwork':admin},body:JSON.stringify(data)})
    assert.equal(res.status,200);return res.json()
  }
  const token=(await api('client')).token
  const headers=(sid,key=token)=>({authorization:'Bearer '+key,'content-type':'application/json',
    accept:'application/json, text/event-stream',...(sid?{'mcp-session-id':sid}:{})})
  const post=(body,sid,key)=>fetch(url,{method:'POST',headers:headers(sid,key),body:JSON.stringify(body),signal:AbortSignal.timeout(5000)})
  const start=async()=>{const res=await post(init);await res.json();assert.equal(res.status,200);return res.headers.get('mcp-session-id')}
  const connect=async()=>{
    const sock=new WebSocket('ws://127.0.0.1:'+edge.address().port+'/device')
    await once(sock,'open')
    const {paired:id}=await introduce(sock,{enroll:true,password:await credential(api),
      tools:['run_steps','list_windows'].map(name=>({name,inputSchema:{type:'object'}}))})
    const sid=await start()
    assert.ok((await (await post(call('select_device',{id}),sid)).json()).result)
    async function begin(key){
      const msg=once(sock,'message',{signal:AbortSignal.timeout(3000)})
      const response=post(call('list_windows'),key?undefined:sid,key)
      const wire=JSON.parse((await msg)[0])
      const reply=()=>sock.send(JSON.stringify({key:wire.key,result:{content:[{type:'text',text:'private-result'}]}}))
      return {response,reply}
    }
    return {id,begin,sid,sock}
  }
  return {web,api,start,post,connect,url,headers}
}

test('撤权后重开不会恢复旧帧；单设备授权轮换不影响共享会话',async t=>{
  const {api,connect}=await fixture(t)
  const {id,begin}=await connect()
  const grant=async()=>(await api('grant',{id})).token
  const old=await grant()
  for(const key of ['cua','master']){
    const op=await begin(key==='master'?old:undefined)
    for(const value of [false,true])await api('access',{id,key,value})
    op.reply()
    const {result}=await (await op.response).json()
    assert.equal(result.isError,true);assert.match(result.content[0].text,/撤销.*勿重放/)
  }
  const stale=await begin(old)
  await grant();stale.reply()
  assert.match((await (await stale.response).json()).error.message,/授权已失效.*勿重放/)
  const fresh=await begin();fresh.reply()
  assert.equal((await (await fresh.response).json()).result.content[0].text,'private-result')
})

test('轮换共享授权立即结束旧请求，迟到帧不进入新会话',async t=>{
  const {api,connect,post}=await fixture(t)
  const {id,begin}=await connect()
  const op=await begin()
  const {token}=await api('client')
  const res=await op.response
  assert.equal(res.status,404);assert.match((await res.json()).error.message,/勿自动重放/)
  op.reply()
  const next=await post(init,undefined,token);await next.json()
  const sid=next.headers.get('mcp-session-id')
  const inventory=await (await post(call('devices'),sid,token)).json()
  assert.equal(JSON.parse(inventory.result.content[0].text).find(d=>d.id===id).selected,false)
})

test('设备中断只结束对应请求，其他设备仍能正常返回',async t=>{
  const {connect}=await fixture(t)
  const a=await connect(),b=await connect()
  const lost=await a.begin(),other=await b.begin()
  a.sock.terminate()
  const {result}=await (await lost.response).json()
  assert.equal(result.isError,true);assert.match(result.content[0].text,/未知.*勿重放/)
  other.reply()
  assert.equal((await (await other.response).json()).result.content[0].text,'private-result')
})

test('初始化请求体尚未到达也占用会话配额，失败后归还',async t=>{
  const {web,start,post,url,headers}=await fixture(t)
  for(let i=0;i<63;i++)await start()
  const incoming=once(web,'request')
  const req=request(url,{method:'POST',headers:headers()})
  const response=once(req,'response')
  req.flushHeaders();await incoming
  const full=await post(init);await full.text()
  req.end('{}')
  const [bad]=await response;bad.resume()
  assert.equal(full.status,429);assert.ok(bad.statusCode>=400)
  assert.ok(await start())
})
