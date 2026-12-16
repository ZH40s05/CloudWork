import metadata from '../../package.json' with {type:'json'}
import {randomBytes} from 'node:crypto'
import {hostname} from 'node:os'
import {join} from 'node:path'
import {mkdirSync, readFileSync, writeFileSync, existsSync} from 'node:fs'
import {createInterface} from 'node:readline/promises'
import WebSocket from 'ws'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {allowed, validate, channel} from '../protocol/policy.mjs'
import {discover} from './discovery.mjs'
import {projectTasks} from './tasks.mjs'

export async function connectDriver(transport) {
  const client=new Client({name:'cloudwork-device',version:metadata.version})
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
  let paired=false
  const busy=new Set()
  socket.on('open',()=>socket.send(JSON.stringify({...credentials,tools:driver.tools})))
  socket.on('message',async raw=>{
    try {
      const {paired:id,key,params}=JSON.parse(raw.toString())
      if(!paired && id){paired=true;onPaired(id);return}
      if(!paired || !key || !validate(params) || !driver.tools.some(t=>t.name===params.name)) return socket.terminate()
      const lane=channel(params.name)
      if(busy.has(lane)) return socket.terminate()
      busy.add(lane)
      const approved=await confirm(params)
      if(socket.readyState!==WebSocket.OPEN) return
      const result=approved ? await driver.client.callTool(params) :
        {isError:true,content:[{type:'text',text:'设备用户未批准'}]}
      if(socket.readyState===WebSocket.OPEN) socket.send(JSON.stringify({key,result}))
      busy.delete(lane)
    } catch {socket.terminate()}
  })
}

export function combine(tasks,driver) {
  const tools=[...tasks.tools,...(driver?.tools||[])]
  return {tools,client:{callTool(params){
    if(!tools.some(t=>t.name===params.name) || !validate(params)) throw Error('未启用或参数错误')
    return params.name==='project_task'?tasks.callTool(params):driver.client.callTool(params)
  }}}
}

export async function chooseAddress(saved,manual,ask,search=discover){
  let url=manual||saved?.url
  if(!url){
    const choices=await search()
    const menu=choices.map((s,i)=>`${i+1}. ${s}`).join('\n')
    const answer=(await ask(menu+'\n选择服务器编号或填写 WSS 地址：')).trim()
    url=choices[Number(answer)-1]||answer
  }
  const address=new URL(url)
  const local=address.protocol==='ws:' && address.hostname==='127.0.0.1'
  if((!local && address.protocol!=='wss:') || address.username || address.password || address.search || address.hash || address.pathname!=='/device') throw Error('请使用 wss://服务器:7576/device')
  if(saved && saved.url!==address.href) throw Error('设备已绑定其他地址')
  return address
}

export async function startDevice({dir=process.env.CW_HOME||'.cloudwork',manual,cua=false,pairCode,ui}={}){
  if(!ui && !process.stdin.isTTY) throw Error('需要本机交互确认')
  mkdirSync(dir,{recursive:true,mode:0o700})
  const file=join(dir,'device.json')
  const saved=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):null
  const tasks=projectTasks(dir)
  const token=saved?.token||randomBytes(24).toString('base64url')
  const rl=ui?null:createInterface({input:process.stdin,output:process.stdout})
  const address=await chooseAddress(saved,manual,q=>rl.question(q))
  if(!ui) console.log('服务器：',address.href)
  const invite=saved?undefined:(pairCode??(await rl.question('核对地址后输入一次性配对码：')).trim())
  const cert=join(dir,'server.pem')
  const ca=address.protocol==='wss:' && existsSync(cert)?readFileSync(cert):undefined
  const driver=cua?await connectDriver(new StdioClientTransport({command:process.env.CW_DRIVER||'cua-driver',args:['mcp']})):null
  const device=combine(tasks,driver)
  if(!ui) console.log('本次提供：',device.tools.map(t=>t.name).join(', ')||'仅配对')
  const socket=new WebSocket(address,{ca,maxPayload:65536,handshakeTimeout:10000})
  let paired=false
  socket.on('error',e=>console.error(e.message))
  const stop=()=>socket.terminate()
  socket.on('close',()=>{
    process.off('SIGINT',stop);rl?.close()
    if(driver){driver.client.onclose=undefined;void driver.client.close().catch(()=>{})}
    if(ui) ui.closed(paired)
    else console.log(paired?'连接已关闭，未确认结果的批次请人工核查。':'配对失败，请核对地址、配对码和已保存的设备身份。')
  })
  if(rl){process.once('SIGINT',stop);rl.on('SIGINT',stop)}
  if(driver) driver.client.onclose=stop
  let prompt=Promise.resolve()
  attach(socket,device,{token,invite,name:hostname()},params=>{
    if(ui) return ui.confirm(params)
    prompt=prompt.then(async()=>{
      if(socket.readyState!==WebSocket.OPEN) return false
      const text=JSON.stringify(params).replace(/[\p{Cc}\p{Cf}]/gu,'?')
      return await rl.question(text+'\n允许此次请求？输入 yes 确认：')==='yes'
    })
    return prompt
  },()=>{
    if(!saved) writeFileSync(file,JSON.stringify({token,url:address.href}),{flag:'wx',mode:0o600})
    paired=true
    if(ui) ui.paired(address.href)
    else console.log('设备已连接，Ctrl+C 断开。')
  })
  return socket
}

if(import.meta.main) await startDevice({
  manual:process.argv.slice(2).find(s=>!s.startsWith('--')),cua:process.argv.includes('--cua')
})
