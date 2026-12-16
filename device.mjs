import {randomBytes} from 'node:crypto'
import {hostname} from 'node:os'
import {join} from 'node:path'
import {mkdirSync, readFileSync, writeFileSync, existsSync} from 'node:fs'
import {createInterface} from 'node:readline/promises'
import WebSocket from 'ws'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {allowed, validate} from './policy.mjs'

export async function connectDriver(transport) {
  const client=new Client({name:'cloudwork-device',version:'0.1.0'})
  try {
    await client.connect(transport)
    const tools=[]
    let cursor
    do {
      const page=await client.listTools({cursor})
      tools.push(...page.tools.filter(t=>allowed.has(t.name)))
      cursor=page.nextCursor
    } while(cursor)
    if(!tools.some(t=>t.name==='run_steps')) throw Error('驱动未提供 run_steps，不降级为逐步调用')
    return {tools,client}
  } catch(e){await client.close(); throw e}
}

export function attach(socket,driver,credentials,confirm,onPaired) {
  let busy=false, paired=false
  socket.on('open',()=>socket.send(JSON.stringify({...credentials,tools:driver.tools})))
  socket.on('message',async raw=>{
    try {
      const {paired:id,key,params}=JSON.parse(raw.toString())
      if(!paired && id){paired=true;onPaired(id);return}
      if(!paired || busy || !key || !validate(params)) return socket.terminate()
      busy=true
      const approved=await confirm(params)
      if(socket.readyState!==WebSocket.OPEN) return
      const result=approved ? await driver.client.callTool(params) :
        {isError:true,content:[{type:'text',text:'设备用户未批准'}]}
      if(socket.readyState===WebSocket.OPEN) socket.send(JSON.stringify({key,result}))
      busy=false
    } catch {socket.terminate()}
  })
}

if(import.meta.main){
  if(!process.stdin.isTTY) throw Error('需要本机交互确认')
  const address=new URL(process.argv[2]||'ws://127.0.0.1:7576/device')
  if(address.protocol!=='wss:' && !(address.protocol==='ws:' && address.hostname==='127.0.0.1')) throw Error('远程连接必须使用 WSS')
  const dir=process.env.CW_HOME||'.cloudwork'
  mkdirSync(dir,{recursive:true,mode:0o700})
  const file=join(dir,'device.json')
  const saved=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):null
  if(saved && saved.url!==address.href) throw Error('设备已绑定其他地址')
  const token=saved?.token||randomBytes(24).toString('base64url')
  const rl=createInterface({input:process.stdin,output:process.stdout})
  const invite=saved?undefined:(await rl.question('一次性配对码：')).trim()
  const driver=await connectDriver(new StdioClientTransport({command:'cua-driver',args:['mcp']}))
  const socket=new WebSocket(address,{maxPayload:65536})
  socket.on('error',e=>console.error(e.message))
  socket.on('close',async()=>{rl.close();await driver.client.close();console.log('连接已关闭，未确认结果的批次请人工核查。')})
  process.once('SIGINT',()=>socket.terminate())
  rl.on('SIGINT',()=>socket.terminate())
  driver.client.onclose=()=>socket.terminate()
  attach(socket,driver,{token,invite,name:hostname()},async params=>{
    const text=JSON.stringify(params).replace(/[\p{Cc}\p{Cf}]/gu,'?')
    return await rl.question(text+'\n是否允许此次观察或整批操作？输入 yes 确认：')==='yes'
  },()=>{
    if(!saved) writeFileSync(file,JSON.stringify({token,url:address.href}),{flag:'wx',mode:0o600})
    console.log('设备已连接，Ctrl+C 断开。')
  })
}
