// Opt-in developer lab. Only operate on a fresh, nonce-bound window owned by our launch.
import {randomBytes,createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {setTimeout as delay} from 'node:timers/promises'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js'

export async function exercise(call,{screen=false,nested=false,long=false,probe=process.env.CW_LAB_PROBE}={}){
  const id=randomBytes(8).toString('hex'),title='CW-Lab-'+id
  const value='中文 CloudWork '+id+(long?'长文本'.repeat(3200):'')
  const digest=createHash('sha256').update(value).digest('hex').toUpperCase()
  const args=nested?[id,'--nested']:[id]
  const timings=[],start=performance.now()
  async function run(name,args={}){
    const begin=performance.now()
    try{
      const result=await call(name,args)
      if(result.isError)throw Error(name+': '+result.content[0]?.text?.slice(0,180))
      return result
    }finally{timings.push([name,Math.round(performance.now()-begin)])}
  }
  function requireState(ok,what){if(!ok)throw Error(what)}
  const image=r=>r.content.some(b=>b.type==='image')
  const windows=async pid=>(await run('list_windows',{pid})).structuredContent.windows
  try{
    await run('get_guide',{topic:'batching'})
    requireState(/^[a-z]:\\.*\\CloudWorkProbe\.exe$/i.test(probe),'CW_LAB_PROBE 需指向目标机 CloudWorkProbe.exe')
    const {pid}=(await run('launch_app',{path:probe,additional_arguments:args})).structuredContent
    requireState(Number.isSafeInteger(pid)&&pid>0,'未取得启动 PID')
    let win
    for(let i=0;i<20;i++){
      win=(await windows(pid)).find(w=>w.pid===pid&&w.title===title)
      if(win)break
      await delay(200)
    }
    requireState(win?.window_id,'未找到唯一测试窗')
    const target={pid,window_id:win.window_id}
    const bounds={x:100,y:100,width:480,height:240}
    await run('set_window_frame',{...target,...bounds})
    const front=await run('bring_to_front',target)
    requireState(front.structuredContent?.landed_on_target,'激活未命中')
    const state=await run('get_window_state',target)
    requireState(image(state)&&state.structuredContent?.tree_markdown?.includes('CloudWorkProbe'),'测试窗口或截图不匹配')
    requireState(image(await run('zoom',{...target,x1:12,y1:18,x2:130,y2:85})),'未取得截图局部')
    if(screen)requireState(image(await run('get_desktop_state',{max_image_dimension:320})),'未取得桌面截图')
    const other=(await windows(pid)).find(w=>w.pid===pid&&[title+' guard',title+' active',title+' interrupted'].includes(w.title))
    requireState(other?.window_id&&other.window_id!==target.window_id,'缺少焦点对照窗')
    const guard={pid,window_id:other.window_id}
    const active=await run('bring_to_front',guard)
    requireState(active.structuredContent?.landed_on_target,'对照窗激活失败')
    const field={role:'textfield',name:'CloudWorkProbe'}
    // UIA may expose only a prefix. The disk digest below always covers the full input.
    const expected=long?{value_contains:id}:{value}
    await run('run_steps',{...target,delivery_mode:'background',steps:[
      {wait_for:field},{set_value:{...field,value}},{expect:[{...field,...expected}]}]})
    const checks=[{window:{bounds:{...bounds,tolerance_px:3}}}]
    if(!long)checks.push({element:{selector:{label_contains:field.name},value_equals:value}})
    const verify=await run('verify_state',{...target,timeout_ms:1500,expect:checks})
    requireState(verify.structuredContent?.status==='satisfied','状态未满足: '+verify.structuredContent?.status)
    const held=(await windows(pid)).some(w=>w.window_id===guard.window_id&&w.title===title+' active')
    requireState(held,'后台输入期间对照窗失焦')
    await run('bring_to_front',target)
    try{
      await run('invoke_menu',{...target,path:nested?['File','Save']:['Save']})
    }catch(error){
      // A failed native submenu can leave a modal menu loop blocking the fixture timer.
      // Dismiss it via our other window only, never by replaying input or sending global Esc.
      if(nested){
        try{
          const ours=(await windows(pid)).some(w=>w.window_id===guard.window_id&&w.title===title+' interrupted')
          if(ours)await run('bring_to_front',guard)
        }catch{/* Keep the original menu failure. */}
      }
      throw error
    }
    let modal
    for(let i=0;i<16&&!modal;i++){
      modal=(await windows(pid)).find(w=>w.pid===pid&&w.title===title+' confirm')
      if(!modal)await delay(120)
    }
    requireState(modal?.window_id,'未找到保存确认框')
    const dialog={pid,window_id:modal.window_id}
    const confirm=await run('get_window_state',{...dialog,include_screenshot:false})
    requireState(confirm.structuredContent?.tree_markdown?.includes('Commit'),'确认框没有提交按钮')
    await run('run_steps',{...dialog,steps:[{click:{name:'Commit',role:'button'}}]})
    let saved=false
    for(let i=0;i<10&&!saved;i++){
      saved=(await windows(pid)).some(w=>w.window_id===target.window_id&&w.title===title+' '+digest)
      if(!saved)await delay(120)
    }
    requireState(saved,'文件读回的 SHA-256 不匹配')
    return {ok:true,calls:timings.length,ms:Math.round(performance.now()-start),timings}
  }catch(e){return {ok:false,error:e.message,calls:timings.length,ms:Math.round(performance.now()-start),timings}}
}

// Never close unrelated terminals. Compare only identifiers in this session.
const inventory=`$ErrorActionPreference='Stop'
$sid=(Get-Process -Id $PID).SessionId
$items=Get-CimInstance Win32_Process | Where-Object { $_.SessionId -eq $sid -and $_.ParentProcessId -ne $PID -and $_.Name -in 'conhost.exe','OpenConsole.exe','WindowsTerminal.exe','CloudWorkProbe.exe' }
ConvertTo-Json -Compress -InputObject @($items | ForEach-Object { $_.Name+':'+$_.ProcessId })`
async function audit(call,remote){
  let json
  if(remote){
    const reply=await call('ssh_exec',{command:inventory})
    const result=JSON.parse(reply.content[0].text)
    if(result.exitCode!==0)throw Error('无法读取开发机进程')
    json=result.stdout
  }else json=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',inventory],{windowsHide:true,encoding:'utf8',timeout:10000})
  const result=await call('list_windows',{app:'WindowsTerminal'})
  return [...JSON.parse(json),...result.structuredContent.windows.map(w=>'Terminal:'+w.pid+':'+w.window_id)]
}

export async function auditedExercise(call,options,remote){
  const before=new Set(await audit(call,remote))
  const result=await exercise(call,options)
  const deadline=Date.now()+(result.ok?10000:50000)
  do{
    result.residual=(await audit(call,remote)).filter(key=>!before.has(key))
    if(!result.residual.length)return result
    if(!result.residual.every(key=>key.startsWith('CloudWorkProbe.exe:')))break
    await delay(900)
  }while(Date.now()<deadline)
  return {...result,ok:false,error:result.error||'检测到新增窗口或进程，请核查'}
}

async function main(){
  const device=process.env.CW_LAB_DEVICE
  const client=new Client({name:'cloudwork-lab',version:'1'})
  if(device&&!process.env.CW_LAB_TOKEN)throw Error('缺少统一令牌')
  const transport=device?new StreamableHTTPClientTransport(new URL('http://127.0.0.1:7575/mcp'),{
    requestInit:{headers:{Authorization:'Bearer '+process.env.CW_LAB_TOKEN}}
  }):new StdioClientTransport({command:process.env.CW_DRIVER||'cua-driver',args:['mcp']})
  try{
    await client.connect(transport)
    const call=(name,args)=>client.callTool({name,arguments:args})
    if(device){
      const selected=await call('select_device',{id:device})
      if(selected.isError||JSON.parse(selected.content[0].text).id!==device)throw Error('选机失败')
    }
    const result=await auditedExercise(call,{long:process.argv.includes('--long'),screen:process.argv.includes('--screen'),nested:process.argv.includes('--nested')},!!device)
    console.log(JSON.stringify({route:device?'CloudWork':'native',...result}))
    if(!result.ok)process.exitCode=1
  }finally{await client.close()}
}
if(import.meta.main)await main()
