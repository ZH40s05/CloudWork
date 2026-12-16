import {spawn,spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {join} from 'node:path'
import {createInterface} from 'node:readline/promises'
import {readFileSync} from 'node:fs'
import {hub} from './hub.mjs'
import {startDevice} from './device.mjs'

const root=join(process.env.LOCALAPPDATA,'CloudWork','data')
process.env.CW_DRIVER=join(import.meta.dirname,'driver','cua-driver.exe')
const version=JSON.parse(readFileSync(new URL('./package.json',import.meta.url))).version
const webURL='http://127.0.0.1:7575'
const deviceURL='ws://127.0.0.1:7576/device'

async function local(){
  const h=hub(join(root,'local-hub'))
  const serve=async(s,port)=>{s.listen(port,'127.0.0.1');await once(s,'listening')}
  await serve(h.edge,7576);await serve(h.web,7575)
  const link=webURL+'/#'+h.admin
  const socket=await startDevice({dir:join(root,'local-device'),manual:deviceURL,cua:true,localInvite:async()=>{
    const res=await fetch(webURL+'/invite',{method:'POST',headers:{'X-CloudWork':h.admin},body:'{}',redirect:'error'})
    if(!res.ok) throw Error('本机配对初始化失败')
    return (await res.json()).code
  }})
  socket.once('message',()=>{
    console.log('本机管理页（仅自己使用）：'+link)
    console.log('MCP：'+webURL+'/mcp  ·  在管理页签发令牌；保持此窗口打开。')
    const browser=spawn(join(process.env.SystemRoot,'explorer.exe'),[link],{stdio:'ignore'})
    browser.on('error',()=>console.log('请手动打开上面的地址。'));browser.unref()
  })
  socket.once('close',()=>{h.ws.close();h.edge.close();h.web.close();h.web.closeAllConnections()})
}

async function launch(){
  console.log('\n  CloudWork  '+version+'  |  Windows x64\n')
  console.log('  1   桌面自检    在临时窗口验证 CUA 写入和读回')
  console.log('  2   本机试用    一起启动管理面板、MCP 与 CUA')
  console.log('  3   连接服务器  发现和配对，启用 CUA')
  console.log('  4   连接服务器  仅提供已配置的项目任务')
  console.log('  5   独立服务器  使用 CW_CERT / CW_KEY 配置跨机连接')
  console.log('  6   检查更新    GitHub Releases')
  console.log('  0   退出\n')
  const rl=createInterface({input:process.stdin,output:process.stdout})
  const choice=(await rl.question('请选择：')).trim();rl.close()
  if(choice==='0') return
  if(choice==='2') return local()
  if(choice==='3'||choice==='4') return startDevice({dir:join(root,'device'),cua:choice==='3'})
  const script=new Map([['1','desktop-check.mjs'],['5','hub.mjs'],['6','update.mjs']]).get(choice)
  if(!script) throw Error('请选择菜单中的编号')
  process.env.CW_HOME=join(root,'hub')
  const result=spawnSync(process.execPath,[join(import.meta.dirname,script)],{stdio:'inherit'})
  process.exitCode=result.status??1
}
launch().catch(e=>{console.error(e.code==='EADDRINUSE'?'端口已占用，请关闭重复启动的 CloudWork。':e.message);process.exit(1)})
