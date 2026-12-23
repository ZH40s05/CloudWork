import {spawn} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {isAbsolute, join} from 'node:path'

const MAX_OUTPUT=32*1024 // bytes per stream; keep draining after the cap
const fields=new Set(['program','args','cwd','timeoutMs','description'])
const record=x=>x!==null && typeof x==='object' && !Array.isArray(x)
const string=x=>typeof x==='string' && !x.includes('\0')
const absolute=x=>string(x) && isAbsolute(x) &&
  (process.platform!=='win32' || /^[a-z]:[\\/]/i.test(x))

// Load a device-owned snapshot once. A new connection is needed after editing it.
function declarations(dir){
  let data
  try {data=readFileSync(join(dir,'tasks.json'),'utf8')}
  catch(e){if(e.code==='ENOENT') return new Map(); throw e}
  const config=JSON.parse(data.replace(/^\uFEFF/,''))
  if(!record(config) || Object.keys(config).length>64) throw Error('tasks.json 应为至多 64 个任务的对象')
  const tasks=new Map()
  for(const [id,item] of Object.entries(config)){
    if(!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id) || !record(item)) throw Error('任务 ID 或配置无效')
    const {program,cwd,args=[],timeoutMs=30000,description=''}=item
    if(Object.keys(item).some(k=>!fields.has(k)) || !absolute(program) || !absolute(cwd) ||
      !Array.isArray(args) || !args.every(string) || !Number.isInteger(timeoutMs) ||
      timeoutMs<1 || timeoutMs>60000 || !string(description) || description.length>120 ||
      /[\p{Cc}\p{Cf}]/u.test(description)) throw Error('任务配置无效：'+id)
    tasks.set(id,{program,cwd,args,timeoutMs,description})
  }
  return tasks
}

function capture(stream){
  const bytes=Buffer.alloc(MAX_OUTPUT)
  let length=0, truncated=false
  stream.on('data',chunk=>{
    const copied=chunk.copy(bytes,length)
    length+=copied
    if(copied<chunk.length) truncated=true
  })
  return ()=>({text:bytes.toString('utf8',0,length),truncated})
}

const result=(data,isError)=>({isError,content:[{type:'text',text:JSON.stringify(data)}]})

function run(task,{program,args,cwd,timeoutMs},signal){
  if(signal?.aborted)return result({task,error:'cancelled'},true)
  return new Promise(resolve=>{
    // LTspice reads its first-run preferences from the roaming profile.
    const env=process.platform==='win32' ? {SystemRoot:process.env.SystemRoot,APPDATA:process.env.APPDATA} : {}
    let proc
    try {
      proc=spawn(program,args,{signal,cwd,env,shell:false,windowsHide:true,stdio:['ignore','pipe','pipe']})
    } catch {
      resolve(result({task,exitCode:null,error:'start_failed'},true)); return
    }
    const readOut=capture(proc.stdout), readErr=capture(proc.stderr)
    let timedOut=false, error
    proc.on('error',()=>{error=proc.pid?'process_error':'start_failed'})
    const timer=setTimeout(()=>{
      timedOut=true
      // A child may have passed its pipes to another process. Bound this receipt,
      // not the lifetime of an independently started descendant.
      proc.kill('SIGKILL')
      proc.stdout.destroy(); proc.stderr.destroy()
    },timeoutMs)
    proc.once('close',(code,signal)=>{
      clearTimeout(timer)
      const out=readOut(), err=readErr()
      const exitCode=proc.pid?code:null
      resolve(result({task,exitCode,signal,timedOut,error,stdout:out.text,stderr:err.text,
        stdoutTruncated:out.truncated,stderrTruncated:err.truncated},
      timedOut || !!error || exitCode!==0))
    })
  })
}

export function projectTasks(dir){
  const tasks=declarations(dir)
  const tools=tasks.size?[{
    name:'project_task',
    description:'执行本机用户预设的固定任务。'+[...tasks].filter(([,t])=>t.description)
      .map(([id,t])=>id+'：'+t.description).join('；'),
    inputSchema:{type:'object',properties:{task:{type:'string',enum:[...tasks.keys()]}},
      required:['task'],additionalProperties:false}
  }]:[]
  return {tools,async callTool(params,{signal}={}){
    const args=params?.arguments
    if(params?.name!=='project_task' || !record(args) || Object.keys(args).length!==1 ||
      !Object.hasOwn(args,'task') || !tasks.has(args.task)) return result({error:'invalid_task'},true)
    return run(args.task,tasks.get(args.task),signal)
  }}
}
