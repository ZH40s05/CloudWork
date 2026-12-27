import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,rmSync,utimesSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {bridgeRelease,legacySupported,legacyUpdate} from './server/legacy-update.mjs'
import {validCommand} from './packages/protocol/ssh.mjs'

const options={from:'0.5.8',target:'0.5.9',beforeInstall:()=>true}
const reply=(stdout,extra={})=>({isError:false,content:[{type:'text',text:JSON.stringify({
  exitCode:0,truncated:false,timedOut:false,stderr:'',stdout,...extra
})}]})
const ticket=op=>op.arguments.command.match(/\$ticket='([a-f0-9-]{36})'/)[1]
function device(){
  return {updateTransport:'legacy',version:'0.5.8',socket:{readyState:1},policyV:2,enabled:true,
    temporary:false,paused:false,policy:{master:true,ssh:true},tools:[{name:'ssh_exec'}],
    pending:new Map(),calls:[],call(op){
      this.calls.push(op)
      return reply((this.calls.length===1?'staged:':'handoff:')+ticket(op)+'\r\n')
    }}
}

test('legacy upgrades require a known official build and a newer canonical target',async()=>{
  assert.equal(legacySupported('0.5.8'),true)
  for(const version of ['0.5.1','0.5.2','0.5.9','v0.5.8','0.5.8-dev',null,{}]){
    assert.equal(legacySupported(version),false)
    const p={...device(),version}
    await assert.rejects(legacyUpdate(p,{...options,from:version}))
    assert.equal(p.calls.length,0)
  }
  const invalid=['0.5.7','0.5.8','v0.5.9','01.5.9','1.2','1.2.3.4','0.5.9-beta','0.5.9\n',
    '1.0.0;calc',"1.0.0'",'1.2.3 $(id)','123456789.1.1',null,['1.0.0'],{}]
  const p=device()
  for(const target of invalid)await assert.rejects(legacyUpdate(p,{...options,target}))
  for(const field of ['command','url','hash','path','timeoutMs','installer'])
    await assert.rejects(legacyUpdate(p,{...options,[field]:'ignored'}))
  await assert.rejects(legacyUpdate(p,{...options,beforeInstall:null}))
  assert.equal(p.calls.length,0)
})

test('legacy rechecks permission, occupancy, identity and synchronous administrator commit before SSH #2',async()=>{
  for(const patch of [{temporary:true},{policyV:1},{version:'0.5.7'},{updateTransport:'native'},
    {policy:{master:true,ssh:false}},{policy:{master:false,ssh:true}},{paused:true},{restrict:true},
    {pending:new Map([['cua',{}]])},{change:{}},{preview:{watchers:new Set([1])}},{enabled:false},
    {socket:{readyState:3}},{tools:[]},{ssh:{}}]){
    const p={...device(),...patch}
    await assert.rejects(legacyUpdate(p,options));assert.equal(p.calls.length,0)
    const q=device(),first=q.call.bind(q)
    q.call=op=>{const result=first(op);Object.assign(q,patch);return result}
    await assert.rejects(legacyUpdate(q,options));assert.equal(q.calls.length,1)
  }
  for(const beforeInstall of [()=>false,()=>{},async()=>true,()=>{throw Error('rejected')}]){
    const p=device()
    await assert.rejects(legacyUpdate(p,{...options,beforeInstall}));assert.equal(p.calls.length,1)
  }
  const p=device(),events=[],call=p.call.bind(p)
  p.call=op=>{events.push('ssh');return call(op)}
  assert.equal(await legacyUpdate(p,{...options,beforeInstall(){
    events.push('check');queueMicrotask(()=>events.push('lock'));return true
  }}),true)
  assert.deepEqual(events,['ssh','check','ssh','lock'])
})

test('legacy issues exactly two bounded, pinned local actions; only the second can start the guard',async()=>{
  const p=device()
  await legacyUpdate(p,{...options,target:'99999999.99999999.99999999'})
  const [stage,commit]=p.calls
  assert.deepEqual(p.calls.map(c=>c.arguments.timeoutMs),[60000,10000])
  assert.equal(ticket(stage),ticket(commit))
  for(const op of p.calls){
    assert.equal(op.name,'ssh_exec');assert.ok(validCommand(op.arguments))
    const code=op.arguments.command
    assert.doesNotMatch(code,/[^\x0A\x20-\x7e]|https?:|Invoke-|DownloadString|RunAs|taskkill|Stop-Process|Bypass|EncodedCommand|update-settings|Set-Item|Remove-Item|rmSync/i)
    for(const expected of ['Get-FileHash','ReparsePoint','IsInRole','SessionId','ParentProcessId','--connect-cua',
      'DisplayVersion','--use-bundled-ca','windowsInstaller','stableRelease','usb-recovery-',
      '3059c7afb305a77c917f39c32eae77799ebae2d16c124f24614a651ae1a6e663',
      '589e04b6a02f97b24a93b8babf7b782b6e09a5a768b09367bc58bd6ce422f92b'])assert.ok(code.includes(expected),expected)
  }
  assert.doesNotMatch(stage.arguments.command,/--guard-update|ProcessStartInfo|::Start\(/)
  assert.match(commit.arguments.command,/--guard-update /)
  assert.doesNotMatch(commit.arguments.command,/writeFileSync/)
  const next=device();await legacyUpdate(next,options);assert.notEqual(ticket(stage),ticket(next.calls[0]))
})

test('legacy refuses mismatched receipts and never retries uncertain installation handoffs',async()=>{
  for(const bad of [{isError:true},reply('unknown'),reply('handoff:not-this-ticket'),reply('rejected',{truncated:true}),
    reply('rejected',{timedOut:true}),reply('rejected',{exitCode:2}),reply('rejected',{stderr:'sensitive'}),null]){
    const p=device()
    p.call=op=>{p.calls.push(op);return bad}
    await assert.rejects(legacyUpdate(p,options),e=>!e.unknown&&!e.message.includes('sensitive'))
    assert.equal(p.calls.length,1)
    const q=device(),first=q.call.bind(q)
    q.call=op=>{if(!q.calls.length)return first(op);q.calls.push(op);if(!bad)throw Error('sensitive');return bad}
    await assert.rejects(legacyUpdate(q,options),e=>e.unknown===true&&!e.message.includes('sensitive'))
    assert.equal(q.calls.length,2)
  }
  const p=device(),first=p.call.bind(p)
  p.call=op=>p.calls.length?reply('rejected\r\n'):first(op)
  await assert.rejects(legacyUpdate(p,options),e=>!e.unknown)
})

// Execute only the two fixed JS verification bodies, with the maintained updater's
// 0.5.8-compatible interface, a network stub and an isolated temporary data tree.
// No PowerShell commands, installed executables, real devices or network access.
async function fixture(t){
  const p=device();await legacyUpdate(p,options)
  const local=mkdtempSync(join(tmpdir(),'cloudwork-legacy-'))
  t.after(()=>rmSync(local,{recursive:true,force:true}))
  const app=join(local,'Programs','CloudWork'),root=join(local,'CloudWork','data')
  const devices=join(root,'device'),prefs=join(root,'permissions.json')
  const id=ticket(p.calls[0]),setup=join(root,'updates','upgrade-'+id,'setup.exe')
  mkdirSync(join(app,'packages'),{recursive:true});mkdirSync(devices,{recursive:true})
  copyFileSync(new URL('./packages/update.mjs',import.meta.url),join(app,'packages','update.mjs'))
  writeFileSync(join(app,'package.json'),JSON.stringify({version:options.from}))
  for(const name of ['identity.pem','device.json'])writeFileSync(join(devices,name),'test-only')
  writeFileSync(prefs,JSON.stringify({policyV:2,master:true,ssh:true}))
  const bytes='not-an-executable',digest=createHash('sha256').update(bytes).digest('hex')
  const name='CloudWork-Client-0.5.9-win-x64.exe'
  const asset={name,state:'uploaded',size:bytes.length,digest:'sha256:'+digest,
    browser_download_url:'https://github.com/ZH40s05/CloudWork/releases/download/v0.5.9/'+name}
  const release={tag_name:'v0.5.9',draft:false,prerelease:false,assets:[asset]}
  function check(index,metadata={},version=options.target,key=id){
    const source=p.calls[index].arguments.command.split("$src=@'\n")[1].split("\n'@")[0]
    const input=[
      'const release='+JSON.stringify({...release,...metadata}),
      'globalThis.fetch=async(url,opt)=>{',
      '  if(!opt.signal)throw Error()',
      "  if(url==='https://api.github.com/repos/ZH40s05/CloudWork/releases/latest')return Response.json(release)",
      '  if('+index+'===0&&url==='+JSON.stringify(asset.browser_download_url)+')return new Response('+JSON.stringify(bytes)+')',
      "  throw Error('unexpected request')",
      '}',source,
    ].join('\n')
    const out=spawnSync(process.execPath,['--use-bundled-ca','--input-type=module','-',local,version,key],
      {input,encoding:'utf8',timeout:5000})
    assert.ifError(out.error)
    return out.status===0?out.stdout.trim():null
  }
  return {check,setup,devices,prefs,asset,bytes,digest}
}

test('legacy checks exact latest metadata twice and refuses expired or changed staged bytes',async t=>{
  const {check,setup,asset,bytes,digest}=await fixture(t)
  assert.equal(check(0,{},'v0.5.9'),null)
  assert.equal(check(0,{},'0.5.9','invalid-ticket'),null)
  for(const bad of [{draft:true},{prerelease:true},{tag_name:'v0.6.0'},{assets:[{...asset,digest:'sha256:'+'0'.repeat(64)}]}])
    assert.equal(check(0,bad),null)
  assert.equal(check(0),'verified');assert.equal(readFileSync(setup,'utf8'),bytes)
  assert.equal(check(0),null,'cannot reuse a staging directory')
  assert.equal(check(1),digest)
  assert.equal(check(1,{tag_name:'v0.6.0'}),null)
  assert.equal(check(1,{assets:[{...asset,size:bytes.length-1}]}),null)
  writeFileSync(setup,'x'.repeat(bytes.length));assert.equal(check(1),null)
  writeFileSync(setup,bytes);utimesSync(setup,1,1);assert.equal(check(1),null)
})

test('legacy refuses changed local permissions or any USB recovery obligation, independent of scheduled settings',async t=>{
  const {check,devices,prefs,digest}=await fixture(t)
  const journal=join(devices,'usb-recovery-'+'a'.repeat(64)+'.json')
  writeFileSync(journal,'[{}]');assert.equal(check(0),null)
  writeFileSync(journal,JSON.stringify([{id:'bad',done:true}]));assert.equal(check(0),null)
  const done=Array.from({length:256},(_,i)=>({id:'01234567-0123-4abc-89ab-'+String(i).padStart(12,'0'),done:true}))
  writeFileSync(journal,JSON.stringify(done));assert.equal(check(0),'verified')
  assert.equal(check(1),digest)
  writeFileSync(journal,'invalid');assert.equal(check(1),null)
  writeFileSync(journal,'[{}]');assert.equal(check(1),null)
  writeFileSync(journal,'[]');writeFileSync(prefs,'{}');assert.equal(check(1),null)
  writeFileSync(prefs,JSON.stringify({policyV:2,master:true,ssh:false}));assert.equal(check(1),null)
  writeFileSync(prefs,JSON.stringify({policyV:2,master:true,ssh:true}));assert.equal(check(1),digest)
  writeFileSync(journal+'.new','[]');assert.equal(check(1),null)
})

test('0.5.3–7：只交给 0.5.8 的固定安装器，不能运行旧版守护或定向其他版本',async t=>{
  const hash='74ca82e02c7ebfb5b171c6f0fbccb8e6cc56cd45d0515c77a605a38647190643'
  for(const from of ['0.5.3','0.5.4','0.5.5','0.5.6','0.5.7']){
    const p=Object.assign(device(),{version:from})
    assert.equal(legacySupported(from),true)
    await assert.rejects(legacyUpdate(p,{...options,from}));assert.equal(p.calls.length,0)
    await legacyUpdate(p,{...options,from,target:'0.5.8'})
    for(const op of p.calls){
      const {command}=op.arguments;assert.ok(validCommand(op.arguments))
      assert.ok(command.includes('tags/v0.5.8')&&command.includes(hash)&&command.includes("current==='"+from+"'"))
      assert.doesNotMatch(command,/--guard-update|RunAs|Stop-Process|Bypass|Update-Settings/i)
    }
    assert.doesNotMatch(p.calls[0].arguments.command,/ProcessStartInfo/)
    assert.ok(p.calls[1].arguments.command.includes('verify $setup $result'))
    assert.ok(p.calls[1].arguments.command.includes("::new($setup,'/S')"))
  }
  const name='CloudWork-Client-0.5.8-win-x64.exe'
  const asset={name,size:100,state:'uploaded',digest:'sha256:'+hash,browser_download_url:'https://github.com/ZH40s05/CloudWork/releases/download/v0.5.8/'+name}
  let stable='v0.5.8',lookups=0
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    lookups++;assert.equal(opts.redirect,'error')
    if(url==='https://api.github.com/repos/ZH40s05/CloudWork/releases/latest')return Response.json({tag_name:stable,draft:false,prerelease:false,assets:[asset]})
    assert.equal(url,'https://api.github.com/repos/ZH40s05/CloudWork/releases/tags/v0.5.8')
    return Response.json({tag_name:'v0.5.8',draft:false,prerelease:false,assets:[asset]})
  })
  assert.equal((await bridgeRelease()).tag_name,'v0.5.8');assert.equal(lookups,1)
  stable='v0.5.9';assert.equal((await bridgeRelease()).tag_name,'v0.5.8');assert.equal(lookups,3)
  asset.digest='sha256:'+'0'.repeat(64)
  await assert.rejects(bridgeRelease())
})
