import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync,rmdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {sessionRouter} from '../../server/sessions.mjs'
import {allowed} from '../../packages/protocol/policy.mjs'
import upstream from '../../server/cua-0.59.3.json' with {type:'json'}

test('CUA Driver 0.59.3: review upstream changes separately from Hub changes',()=>{
  const digest=createHash('sha256').update(JSON.stringify(upstream)).digest('hex')
  assert.equal(digest,'1be99945bb0ee036ae46d4fdf9b9d92ff422186d00d61893c149e12b953f9fdb')
  assert.equal(upstream.length,12)
})

test('MCP: upstream catalog and step forms survive selection, errors and revocation without replay',async t=>{
  const id='fixture', calls=[]
  const failure={isError:true,content:[{type:'text',text:'stale snapshot'}]}
  const observation={content:[{type:'text',text:'snapshot_id: fixture'},
    {type:'image',mimeType:'image/png',data:'AA=='}],structuredContent:{snapshot_id:'fixture'}}
  const peer={enabled:true,tools:upstream,call(params){
    calls.push(params)
    return params.name==='zoom'?failure:observation
  }}
  const home=mkdtempSync(join(tmpdir(),'cw-cua-contract-'))
  const router=sessionRouter({checkpoint:join(home,'checkpoint.json'),list:()=>[{id}],
    live:new Map([[id,peer]]),authorized:()=>true})
  const web=createServer((req,res)=>router.route(req,res,'local-test'))
  const client=new Client({name:'contract-test',version:'1'})
  t.after(async()=>{await client.close();router.clear();web.close();web.closeAllConnections();rmdirSync(home)})
  web.listen(0,'127.0.0.1');await once(web,'listening')
  const url=new URL('http://127.0.0.1:'+web.address().port+'/mcp')
  await client.connect(new StreamableHTTPClientTransport(url))
  const catalog=async()=>(await client.listTools()).tools.filter(tool=>allowed.has(tool.name))
  assert.deepEqual(await catalog(),upstream)
  assert.deepEqual(allowed,new Set(upstream.map(tool=>tool.name)))
  await client.callTool({name:'select_device',arguments:{id}})
  const batch={name:'run_steps',arguments:{pid:91,window_id:43,steps:[
    {tool:'click',args:{element_token:'fixture:2'}},
    {tool:'press_key',key:'Enter'},
    {click:{x:12,y:30},expect:{text:'ok'}},
    {wait_for:{name:'ready'},timeout_ms:500}
  ],observe:{since:'latest'}}}
  assert.deepEqual(await client.callTool(batch),observation)
  const zoom={name:'zoom',arguments:{window_id:43,x1:2,x2:40,y1:4,y2:26}}
  assert.deepEqual(await client.callTool(zoom),failure)
  peer.tools=[]
  await assert.rejects(client.callTool(batch),/未启用该能力/)
  assert.deepEqual(await catalog(),upstream)
  assert.deepEqual(calls,[batch,zoom])
})
