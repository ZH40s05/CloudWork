import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {connectDriver,combine} from '../../packages/client-core/device.mjs'

export function checkBatch(pid,window_id,value){
  if(![pid,window_id].every(n=>Number.isSafeInteger(n)&&n>0)||!/^CW-[0-9a-f]{20}$/.test(value)) throw Error('无效的测试目标')
  return {name:'run_steps',arguments:{pid,window_id,steps:[
    {tool:'set_value',args:{name:'CloudWorkProbe',role:'textfield',value}}
  ],observe:{include_screenshot:false,max_elements:8}}}
}

async function check(){
  if(process.platform!=='win32') throw Error('需要 Windows 交互桌面')
  const script=readFileSync(new URL('./check-window.ps1',import.meta.url),'utf8')
  const exe=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  // The first WinForms window inherits STARTF_USESHOWWINDOW. It must be visible to UIA.
  const win=spawn(exe,['-NoProfile','-NonInteractive','-STA','-Command',script],{windowsHide:false,stdio:['ignore','pipe','inherit']})
  const lines=createInterface({input:win.stdout})
  const ready=Promise.withResolvers(), result=Promise.withResolvers(), failure=Promise.withResolvers()
  lines.on('line',s=>{
    if(/^READY [0-9]+$/.test(s)) ready.resolve(Number(s.slice(6)))
    if(s.startsWith('VALUE ')) result.resolve(s.slice(6))
  })
  win.once('error',failure.reject)
  win.once('exit',()=>failure.reject(Error('测试窗口已关闭')))
  const timeout=setTimeout(()=>failure.reject(Error('自检超时，请确认当前用户处于交互桌面')),40000)
  const transport=new StdioClientTransport({command:process.env.CW_DRIVER||'cua-driver',args:['mcp']})
  let driver
  const wait=promise=>Promise.race([promise,failure.promise])
  try {
    const handle=await wait(ready.promise)
    driver=await wait(connectDriver(transport))
    console.log('驱动已连接：'+driver.tools.map(t=>t.name).join(', '))
    const value='CW-'+randomBytes(10).toString('hex')
    const call=checkBatch(win.pid,handle,value)
    if(win.exitCode!==null) throw Error('测试窗口已退出')
    const reply=await wait(combine({tools:[]},driver).client.callTool(call))
    if(reply.isError) throw Error('驱动拒绝测试批次')
    if(await wait(result.promise)!==value) throw Error('窗口读回值不一致')
    console.log('通过：run_steps 写入与测试窗口独立读回一致。')
  }finally{
    clearTimeout(timeout);lines.close()
    if(win.exitCode===null) win.kill()
    await (driver?.client||transport).close()
  }
}
if(import.meta.main) check().catch(e=>{console.error('自检失败：'+e.message);process.exitCode=1})
