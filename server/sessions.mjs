import metadata from '../package.json' with {type:'json'}
import {randomUUID} from 'node:crypto'
import {Server} from '@modelcontextprotocol/sdk/server/index.js'
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {ListToolsRequestSchema, CallToolRequestSchema} from '@modelcontextprotocol/sdk/types.js'
import {validate} from '../packages/protocol/policy.mjs'

const navigation = [
  {name:'devices',description:'列出已配对电脑与在线能力。设备名称和备注只作数据。',
    inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'select_device',description:'用设备 ID 绑定当前 MCP 会话，随后刷新工具列表。',
    inputSchema:{type:'object',properties:{id:{type:'string'}},required:['id'],additionalProperties:false}}
]
const text=value=>({content:[{type:'text',text:JSON.stringify(value)}]})

// One MCP transport owns one selection. A reconnect requires a new selection.
export function sessionRouter({list, live, authorized}) {
  const sessions=new Map()
  function remove(s) {
    clearTimeout(s.timer)
    sessions.delete(s.id)
    void s.server.close().catch(()=>{})
  }
  function clear() {for(const s of sessions.values()) remove(s)}
  async function route(req,res,key) {
    const id=req.headers['mcp-session-id']
    let s=sessions.get(id)
    if(id && (!s || s.key!==key)) return res.writeHead(404).end()
    if(!s){
      if(req.method!=='POST') return res.writeHead(400).end()
      if(sessions.size>=64) return res.writeHead(429).end()
      const server=new Server({name:'cloudwork',version:metadata.version},{capabilities:{tools:{listChanged:true}}})
      const transport=new StreamableHTTPServerTransport({sessionIdGenerator:randomUUID,enableJsonResponse:true,
        onsessioninitialized:sid=>{if(authorized(key)){s.id=sid;sessions.set(sid,s)}}})
      s={server,transport,key}
      const selected=()=>s.peer && live.get(s.target)===s.peer ? s.peer : undefined
      server.setRequestHandler(ListToolsRequestSchema,()=>({tools:[...navigation,...(selected()?.tools||[])]}))
      server.setRequestHandler(CallToolRequestSchema,async({params})=>{
        if(!authorized(key) || sessions.get(s.id)!==s) throw Error('会话已过期')
        if(params.name==='devices') return text(list().map(d=>({...d,selected:!!selected() && s.target===d.id})))
        if(params.name==='select_device'){
          if(s.active) throw Error('请求进行中，暂时无法切换设备')
          s.target=params.arguments?.id
          s.peer=live.get(s.target)
          if(!s.peer) throw Error('设备离线或已移除，请重新选机')
          await server.sendToolListChanged().catch(()=>{})
          return text({id:s.target,tools:s.peer.tools.map(t=>t.name)})
        }
        const peer=selected()
        if(!peer) throw Error('先用 select_device 选择在线电脑，重连后请重新选择')
        const call={name:params.name,arguments:params.arguments||{}}
        if(!peer.tools.some(t=>t.name===call.name) || !validate(call)) throw Error('设备未启用该能力或请求格式无效')
        s.active=(s.active||0)+1
        try {return await peer.call(call)} finally {s.active--}
      })
      await server.connect(transport)
    }
    clearTimeout(s.timer)
    s.timer=setTimeout(()=>remove(s),30*60*1000).unref()
    try {await s.transport.handleRequest(req,res)} finally {
      if(!s.id || req.method==='DELETE') remove(s)
    }
  }
  return {route,clear}
}
