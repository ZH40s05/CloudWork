import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {projectTasks} from './packages/client-core/tasks.mjs'

function fixture(t){
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'cloudwork-tasks-'))
  t.after(()=>{
    assert.equal(realpathSync(dir),dir)
    rmSync(dir,{recursive:true})
  })
  const task={program:process.execPath,cwd:dir,args:['probe.mjs','$(literal) & *']}
  writeFileSync(join(dir,'probe.mjs'),[
    "const [mode]=process.argv.slice(2)",
    "if(mode==='wait') setTimeout(()=>{},10000)",
    "else if(mode==='large') process.stdout.write('x'.repeat(90000))",
    "else process.stdout.write(JSON.stringify({mode,cwd:process.cwd(),appData:process.env.APPDATA,secret:process.env.CW_TEST_SECRET}))",
    "process.stderr.write('诊断')",
    "process.exitCode=mode==='fail'?17:0"
  ].join('\n'))
  function configure(data){
    writeFileSync(join(dir,'tasks.json'),JSON.stringify(data))
    return projectTasks(dir)
  }
  return {dir,task,configure}
}

const call=(provider,task)=>provider.callTool({name:'project_task',arguments:{task}})
const receipt=result=>JSON.parse(result.content[0].text)

test('任务撤权信号在启动前和运行中均生效',{timeout:3000},async t=>{
  const {task,configure}=fixture(t)
  const provider=configure({hold:{...task,args:['probe.mjs','wait']}})
  const ctrl=new AbortController(),invoke=()=>provider.callTool({name:'project_task',arguments:{task:'hold'}},{signal:ctrl.signal})
  const running=invoke();ctrl.abort()
  assert.equal((await running).isError,true)
  assert.equal(receipt(await invoke()).error,'cancelled')
})

test('缺少或清空配置不注册命令工具；仅公开任务名称和描述',async t=>{
  const {dir,task,configure}=fixture(t)
  assert.deepEqual(projectTasks(dir).tools,[])
  assert.deepEqual(configure({}).tools,[])
  const provider=configure({build:{...task,description:'构建'},test:task})
  assert.deepEqual(provider.tools.map(x=>x.name),['project_task'])
  const [{description,inputSchema}]=provider.tools
  assert.match(description,/构建/)
  assert.deepEqual(inputSchema.properties.task.enum,['build','test'])
  assert.equal(inputSchema.additionalProperties,false)
  assert.ok(!JSON.stringify(provider.tools).includes('probe.mjs'))
  for(const args of [{},null,[],{task:['test']},{task:'constructor'},
    ...['args','cwd','env','program','command','timeoutMs'].map(k=>({task:'test',[k]:'override'}))]){
    const r=await provider.callTool({name:'project_task',arguments:args})
    assert.ok(r.isError)
    assert.equal(receipt(r).error,'invalid_task')
  }
  assert.ok((await provider.callTool({name:'other',arguments:{task:'test'}})).isError)
})

test('拒绝目录和命令相对路径、额外字段、越界超时及无效参数',t=>{
  const {task,configure}=fixture(t)
  for(const patch of [{cwd:'.'},{program:'node'},{args:['x',42]},{env:{}},{shell:true},
    {timeoutMs:0},{timeoutMs:60001},{timeoutMs:1.1}]){
    assert.throws(()=>configure({build:{...task,...patch}}),/配置无效/)
  }
  assert.throws(()=>configure({'bad id':task}),/ID/)
})

test('真实退出码、工作目录、固定参数、环境隔离和独立输出流',async t=>{
  const {dir,task,configure}=fixture(t)
  const provider=configure({build:task,fail:{...task,args:['probe.mjs','fail']}})
  configure({}) // an existing provider keeps only the approved startup snapshot
  const previous=process.env.CW_TEST_SECRET
  process.env.CW_TEST_SECRET='fake-only'
  t.after(()=>{if(previous===undefined) delete process.env.CW_TEST_SECRET; else process.env.CW_TEST_SECRET=previous})
  const ok=await call(provider,'build')
  assert.equal(ok.isError,false)
  assert.equal(receipt(ok).exitCode,0)
  const expected={mode:'$(literal) & *',cwd:dir}
  if(process.platform==='win32' && process.env.APPDATA) expected.appData=process.env.APPDATA
  assert.deepEqual(JSON.parse(receipt(ok).stdout),expected)
  assert.equal(receipt(ok).stderr,'诊断')
  const failed=await call(provider,'fail')
  assert.ok(failed.isError)
  assert.equal(receipt(failed).exitCode,17)
  assert.equal(receipt(failed).stderr,'诊断')
})

test('限时、截断和启动失败不混作成功',async t=>{
  const {dir,task,configure}=fixture(t)
  const p=configure({large:{...task,args:['probe.mjs','large']},
    wait:{...task,args:['probe.mjs','wait'],timeoutMs:150},missing:{...task,program:join(dir,'missing.exe')}})
  const large=receipt(await call(p,'large'))
  assert.equal(large.stdout.length,32768)
  assert.ok(large.stdoutTruncated)
  assert.equal(large.stderrTruncated,false)
  assert.equal(large.stderr,'诊断')
  const wait=await call(p,'wait')
  assert.ok(wait.isError && receipt(wait).timedOut)
  const missing=await call(p,'missing')
  assert.ok(missing.isError)
  assert.equal(receipt(missing).error,'start_failed')
  assert.equal(receipt(missing).exitCode,null)
})
