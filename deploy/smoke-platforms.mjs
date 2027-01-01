// Package acceptance: only isolated loopback instances and disposable accounts.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {chmodSync,existsSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js'

export function sandbox(){
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'cw-platform-'))
  return {dir,remove(){assert.equal(realpathSync(dir),dir);rmSync(dir,{recursive:true})}}
}
const runtime=Object.fromEntries(Object.entries(process.env).filter(([k])=>
  /^(?:PATH|USER|LANG|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY)$/.test(k)))

export async function until(fn,label){
  const deadline=Date.now()+20000
  do{
    const result=await fn()
    if(result)return result
    await delay(125)
  }while(Date.now()<deadline)
  throw Error('Timeout: '+label)
}
export function testApi(base,secret){
  assert.ok(base.startsWith('http://127.0.0.1:')&&new URL(base).origin===base)
  return {base,async post(route,data={},status=200){
    const res=await fetch(base+'/'+route,{method:'POST',headers:{'x-cloudwork':secret},body:JSON.stringify(data),signal:AbortSignal.timeout(20000)})
    assert.equal(res.status,status,route+' HTTP '+res.status)
    return res.json()
  }}
}
export async function localHub(path,dir,web,edge){
  const proc=spawn(join(path,'cloudwork-server'),[],{env:{...runtime,HOME:dir,CW_HOME:dir,
    CW_WEB_PORT:String(web),CW_DEVICE_PORT:String(edge),CW_DEVICE_BIND:'127.0.0.2'},stdio:['ignore','pipe','inherit']})
  const exit=once(proc,'exit')
  let output=''
  proc.stdout.on('data',buf=>{output+=buf})
  try{
    const code=await until(()=>{
      if(proc.exitCode!==null)throw Error('Hub stopped')
      return output.includes('WSS')&&output.match(/#([A-Za-z0-9_-]{32})/)?.[1]
    },'start Hub')
    return {...testApi('http://127.0.0.1:'+web,code),async stop(){proc.kill();await exit}}
  }catch(e){proc.kill();await exit;throw e}
}

export async function exercise(api,device,desktop=false){
  const {post,base}=api,{id,platform}=device
  const win=platform==='win32'
  assert.ok(['win32','linux','darwin'].includes(platform))
  assert.equal(device.updateMode,null)
  const {token}=await post('client')
  const client=new Client({name:'test-platform',version:'1'})
  try{
    await client.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+token}}}))
    const call=async(name,args={})=>{
      const result=await client.callTool({name,arguments:args})
      assert.ok(!result.isError,'tool failed: '+name)
      return result.content
    }
    const json=async(...args)=>JSON.parse((await call(...args))[0].text)
    const rows=await json('devices')
    if(device.dev){
      assert.ok(!rows.some(d=>d.id===id))
      // Only on this test's private, temporary Hub; never publish a real Dev device.
      await post('dev-access',{id,visible:true})
    }
    const info=await json('select_device',{id})
    assert.equal(info.platform,platform);assert.equal(info.shell,win?'powershell':'sh')
    assert.ok(info.tools.includes('ssh_exec'));assert.ok(info.tasks.names.includes('check'))
    const command=win?"[Console]::Write('cw-' + (4+7))":"printf 'cw-%s' $((4+7))"
    const sh=await json('ssh_exec',{command});assert.equal(sh.stdout,'cw-11');assert.equal(sh.exitCode,0)
    const fixed=await json('project_task',{task:'check'});assert.equal(fixed.stdout.trim(),'cw-task')
    await until(async()=>{const data=await post('monitor',{id,processes:true});return data.processes?.length&&data.history?.length},'monitor detail')
    if(desktop){
      assert.ok(info.tools.includes('run_steps'))
      const shot=await call('get_desktop_state',{})
      assert.ok(shot.some(item=>item.type==='image'&&item.data.length>512))
      await call('list_windows',{})
      await call('get_guide',{topic:'overview'})
      await post('access',{id,key:'mode',value:'terminal'})
      assert.ok(!(await json('select_device',{id})).tools.includes('run_steps'))
      await post('access',{id,key:'mode',value:'full'})
      assert.ok((await json('select_device',{id})).tools.includes('run_steps'))
    }else assert.ok(!info.tools.includes('run_steps'))
    console.log(platform,info.shell,'MCP, command, task, performance, processes'+(desktop?', desktop, revoke/restore':''),'OK')
  }finally{
    if(device.dev)await post('dev-access',{id,visible:false})
    await client.close()
  }
}

export async function unixClient(api,folder,address,desktop=false){
  const {dir,remove}=sandbox()
  const post=(...args)=>api.post(...args)
  const launch=join(folder,'cloudwork-client')
  const {identityCode}=await post('server-name')
  const {password}=await post('keys',{action:'create',name:'test',days:1,maxUses:1})
  const tasks={check:{program:'/bin/echo',args:['cw-task'],cwd:'/'}}
  writeFileSync(join(dir,'tasks.json'),JSON.stringify(tasks),{mode:0o600})
  let proc,closed,log
  function run(args,enroll=false,home=dir){
    log=''
    proc=spawn(launch,args,{env:{...runtime,HOME:dir,CW_HOME:home,...enroll?{CW_ENROLLMENT_PASSWORD:password}:{}},stdio:['ignore','pipe','pipe']})
    closed=once(proc,'exit')
    proc.stdout.setEncoding('utf8').on('data',part=>{log+=part})
    proc.stderr.resume()
  }
  const active=fn=>until(async()=>{
    if(proc.exitCode!==null||proc.signalCode)throw Error('Client exited: '+proc.exitCode)
    return fn()
  },'device online')
  const stop=async()=>{if(proc){proc.kill('SIGINT');await closed;proc=null}}
  try{
    const bad=(identityCode[0]==='A'?'B':'A')+identityCode.slice(1)
    run([address,'--trust-code',bad],true)
    assert.notEqual((await closed)[0],0);assert.ok(!existsSync(join(dir,'device.json')))
    run([address,'--trust-code',identityCode,...desktop?['--foreground']:[]],true)
    const device=await active(async()=>(await post('list')).find(d=>d.online&&d.platform===process.platform&&d.capabilities.includes('ssh')))
    assert.equal(device.available.usb,false);assert.equal(device.available.cua,desktop)
    await exercise(api,device,desktop)
    await stop()
    await until(async()=>!(await post('list')).some(d=>d.id===device.id&&d.online),'disconnect')
    run(['--restore'])
    await active(async()=>(await post('list')).some(d=>d.id===device.id&&d.online&&!d.available.cua))
    if(api.restart){
      const pid=proc.pid
      await api.restart()
      assert.equal((await post('server-name')).identityCode,identityCode)
      await active(async()=>{
        const list=await post('list')
        return list.some(d=>d.id===device.id&&d.online&&d.capabilities.includes('ssh'))
      })
      assert.equal(proc.pid,pid)
      console.log('automatic reconnect after Hub restart: same client PID, identity and pin OK')
    }
    await post('access',{id:device.id,key:'mode',value:'full'},400)
    await stop()
    const temp=mkdtempSync(join(dir,'guest-'));chmodSync(temp,0o700)
    run([address,'--temporary','--trust-code',identityCode],false,temp)
    const pin=await active(()=>log.trim().match(/([0-9]{6})$/)?.[1])
    const guest=await post('assist',{pin})
    await active(async()=>(await post('list')).some(d=>d.id===guest.id&&d.temporary&&d.online&&!d.capabilities.includes('tasks')))
    await post('revoke',{id:guest.id});await closed
    assert.ok(!existsSync(join(temp,'device.json'))&&!existsSync(join(temp,'identity.pem')))
    console.log('incorrect pin rejected, same device restore, temporary assistance, no guest binding OK')
  }finally{await stop();remove()}
}

if(import.meta.main){
  const [server,client]=process.argv.slice(2)
  const {dir,remove}=sandbox()
  let hub
  try{
    const start=()=>localHub(resolve(server),dir,43173,43174)
    hub=await start()
    const test={...hub,async restart(){
      await hub.stop()
      hub=await start()
      test.post=hub.post
    }}
    await unixClient(test,resolve(client),'127.0.0.2:43174',process.argv.includes('--desktop'))
  }finally{await hub?.stop();remove()}
}
