// Synthetic stdio peer. Never invokes a device or performs input.
import {Server} from '@modelcontextprotocol/sdk/server/index.js'
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js'
import {ListToolsRequestSchema,CallToolRequestSchema} from '@modelcontextprotocol/sdk/types.js'
const s=new Server({name:'fixture',version:'1'},{capabilities:{tools:{}}})
s.setRequestHandler(ListToolsRequestSchema,()=>({tools:['run_steps','get_window_state','run_script','click'].map(name=>({name,inputSchema:{type:'object'}}))}))
let count=0
s.setRequestHandler(CallToolRequestSchema,({params})=>({content:[{type:'text',text:JSON.stringify({device:process.argv[2],count:++count,args:params.arguments})}]}))
await s.connect(new StdioServerTransport())
