import {randomUUID} from 'node:crypto'
import {clientVersion,newer,stableRelease,windowsAsset} from '../packages/update.mjs'
import {validCommand} from '../packages/protocol/ssh.mjs'

// Earlier trays lack the new guard ABI. For those clients use *only* the exact
// v0.5.8 official installer: its own preflight handles an older running tray,
// stages on the same volume and restores the previous tree on a failed move.
// The original updater and Node binary are identical in all six x64 releases.
const builds=new Map([
  ['0.5.3',{tray:'184c229a348c250abe6e24342d0c0a0acc4b07e24af9610ec6b6e889e192bff9',meta:'637f4fabb8b443034df832c35f3da2aa4c0e425be8c2150759d12560e8cec03d'}],
  ['0.5.4',{tray:'23d1e8d5a27fee0e125e9f20db2546423c8edd2f6597753057c76dc6a2f3294b',meta:'fb546599becce1cfddfa0ea04541889f255c020f8130adbd9d0c61e8605ef00a'}],
  ['0.5.5',{tray:'5c324eaccc58bcd992cf00167cbec33175f7d66097e18e4a1943ddbf3873f6af',meta:'fb280587982053246489f699d9ac96071909efffb431afb68d941e10eff6944c'}],
  ['0.5.6',{tray:'5c324eaccc58bcd992cf00167cbec33175f7d66097e18e4a1943ddbf3873f6af',meta:'b48b839ea5d8185b8c6163b47b9ca58c33c27cd7b16745b3fc35e3298acd0647'}],
  ['0.5.7',{tray:'5c324eaccc58bcd992cf00167cbec33175f7d66097e18e4a1943ddbf3873f6af',meta:'9b225612132c709f956145758b05c81fbac43e9e2c47893a4df3d0f5ede3a4c6'}],
  ['0.5.8',{tray:'3059c7afb305a77c917f39c32eae77799ebae2d16c124f24614a651ae1a6e663',meta:'d16774f63d40756bf84f5377c8fc4a009c0ca4e9ca2190e0f56b73a75a8f09e7'}],
])
export const legacySupported=version=>builds.has(version)
export const needsBridge=version=>builds.has(version)&&version!=='0.5.8'
const bridgeSha='74ca82e02c7ebfb5b171c6f0fbccb8e6cc56cd45d0515c77a605a38647190643'
export async function bridgeRelease(){
  let r=await stableRelease()
  if(newer(r.tag_name,'0.5.8'))r=await stableRelease((url,opts)=>fetch(url.replace(/latest$/,'tags/v0.5.8'),opts))
  if(r.tag_name!=='v0.5.8'||windowsAsset(r).digest!=='sha256:'+bridgeSha)throw Error('无法核实兼容版')
  return r
}

// Run inside the existing tray's SSH worker, never Session 0 or an elevated shell.
// Both calls verify the parent chain and reconnect intent. Failures are deliberately
// opaque: never forward local paths, credential fragments or raw shell diagnostics.
const verifyInstall=from=>[
  "$ProgressPreference='SilentlyContinue'",
  "$started=[Diagnostics.Stopwatch]::StartNew()",
  "$submitted=$false",
  "$pins=[Collections.Generic.List[IO.FileStream]]::new()",
  "try {",
  "  $local=[Environment]::GetFolderPath('LocalApplicationData')",
  "  if($local -ne $env:LOCALAPPDATA -or [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){throw 'user'}",
  "  $app=$local+'\\Programs\\CloudWork'",
  "  $node=$app+'\\node.exe'",
  "  $exe=$app+'\\CloudWork.exe'",
  "  $data=$local+'\\CloudWork\\data'",
  "  $key='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion'",
  "  function verify($file,$hash){",
  "    $pins.Add([IO.File]::OpenRead($file))",
  "    if((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $hash){throw 'identity'}",
  "  }",
  "  function parentOf($id){",
  "    $p=Get-CimInstance Win32_Process -Filter ('ProcessId='+$id)",
  "    Get-Process -Id $p.ParentProcessId",
  "  }",
  "  $session=(Get-Process -Id $PID).SessionId",
  "  $worker=parentOf $PID",
  "  $tray=parentOf $worker.Id",
  "  function checkSession {",
  "    if(!$session -or $worker.SessionId -ne $session -or $tray.SessionId -ne $session -or",
  "       $worker.Path -ne $node -or $tray.Path -ne $exe -or $tray.HasExited -or $worker.HasExited -or",
  "       (Get-ItemPropertyValue ($key+'\\Uninstall\\CloudWork') DisplayVersion) -ne '"+from+"' -or",
  "       (Get-ItemPropertyValue ($key+'\\Run') CloudWork) -ne ([string][char]34+$exe+[char]34+' --connect-cua')){throw 'session'}",
  "  }",
  "  checkSession",
  "  if($env:NODE_OPTIONS -or $env:NODE_EXTRA_CA_CERTS -or $env:NODE_TLS_REJECT_UNAUTHORIZED -or $env:NODE_USE_SYSTEM_CA -or $env:NODE_USE_ENV_PROXY){throw 'runtime'}",
  "  foreach($path in ($local+'\\Programs'),$app,($app+'\\package.json'),$node,$exe,($app+'\\packages'),($app+'\\packages\\update.mjs'),($local+'\\CloudWork'),$data){",
  "    if([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint){throw 'path'}",
  "  }",
  "  verify $node '86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6'",
  "  verify $exe '"+builds.get(from).tray+"'",
  "  verify ($app+'\\packages\\update.mjs') '589e04b6a02f97b24a93b8babf7b782b6e09a5a768b09367bc58bd6ce422f92b'",
  "  verify ($app+'\\package.json') '"+builds.get(from).meta+"'",
]

// Use the pinned updater's API. No administrator input can select a URL or digest.
// The downloaded file belongs to a fresh guard ticket, never a reusable filename.
const verifyRelease=from=>[
  "import * as fs from 'node:fs'",
  "import {join} from 'node:path'",
  "import {pathToFileURL} from 'node:url'",
  "const [local,target,id]=process.argv.slice(2)",
  "check(/^(?:0|[1-9][0-9]{0,7})(?:[.](?:0|[1-9][0-9]{0,7})){2}$/.test(target))",
  "check(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id))",
  "const app=join(local,'Programs','CloudWork'),root=join(local,'CloudWork','data')",
  "const device=join(root,'device'),updates=join(root,'updates')",
  "const dir=join(updates,'upgrade-'+id),setup=join(dir,'setup.exe')",
  "function check(ok){if(!ok)throw Error()}",
  "function file(path){",
  "  const stat=fs.lstatSync(path)",
  "  check(stat.isFile()&&stat.nlink===1)",
  "  return stat",
  "}",
  "function ready(){",
  "  check(fs.lstatSync(device).isDirectory())",
  "  file(join(device,'device.json'));file(join(device,'identity.pem'))",
  "  const prefs=join(root,'permissions.json')",
  "  check(!fs.existsSync(prefs+'.tmp'))",
  "  if(fs.existsSync(prefs)){",
  "    file(prefs)",
  "    const p=JSON.parse(fs.readFileSync(prefs))",
  "    check(p.policyV===2&&p.master===true&&p.ssh===true&&!p.manualOnly)",
  "  }",
  "  for(const name of fs.readdirSync(device))if(name.toLowerCase().startsWith('usb-recovery-')){",
  "    const path=join(device,name)",
  "    check(name.endsWith('.json')&&file(path).size<=32768)",
  "    const rows=JSON.parse(fs.readFileSync(path));check(Array.isArray(rows)&&rows.length<=256&&rows.every(r=>r?.done===true&&Object.keys(r).length===2&&typeof r.id==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(r.id)))",
  "  }",
  "}",
  "ready()",
  "const {stableRelease,windowsInstaller,newer,current}=await import(pathToFileURL(join(app,'packages','update.mjs')))",
  "check(current==='"+from+"'&&newer(target))",
  "const request=(url,opt)=>fetch(url,{...opt,signal:AbortSignal.any([opt.signal,deadline])})",
  "let r=await stableRelease(request)",
  ...(needsBridge(from)?["if(newer(r.tag_name,'0.5.8'))r=await stableRelease((u,o)=>request(u.replace(/latest$/,'tags/v0.5.8'),o))"]:[]),
  ...(needsBridge(from)?["check(target==='0.5.8'&&r.assets.find(a=>a.name==='CloudWork-Client-0.5.8-win-x64.exe')?.digest==='sha256:"+bridgeSha+"')"]:[]),
  "check(r.tag_name==='v'+target&&r.draft===false&&r.prerelease===false)",
]
const download=[
  "const bytes=await windowsInstaller(r,request)",
  "ready()",
  "if(!fs.existsSync(updates))fs.mkdirSync(updates)",
  "check(fs.lstatSync(updates).isDirectory())",
  "fs.mkdirSync(dir)",
  "fs.writeFileSync(setup,bytes,{flag:'wx',flush:true})",
  "console.log('verified')",
]
// Re-fetch the official metadata, then use the *same* size/hash/platform checks on
// the exact staged bytes. GuardUpdate independently hashes them under an open handle.
const recheck=[
  "import {createHash} from 'node:crypto'",
  "check(fs.lstatSync(updates).isDirectory()&&fs.lstatSync(dir).isDirectory())",
  "const stat=file(setup)",
  "check(stat.size<=200*1024*1024&&Math.abs(Date.now()-stat.mtimeMs)<12000)",
  "const bytes=await windowsInstaller(r,async()=>new Response(fs.readFileSync(setup)))",
  "ready()",
  "console.log(createHash('sha256').update(bytes).digest('hex'))",
]

// The old controller's launchInstaller waits for guard exit in node.exe. That would
// keep an installed binary locked and outlive SSH. Exit Node *before* handing off
// to the verified installer or original guard; the live tray must accept its own exit.
function handoff(bridge){
  const launcher=bridge?[
    "  $setup=$dir+'\\setup.exe'",
    "  if($result -cne '"+bridgeSha+"' -or $env:CW_GUARDED_SETUP){throw 'version'}",
    "  verify $setup $result",
    "  $start=[Diagnostics.ProcessStartInfo]::new($setup,'/S')",
  ]:[
    "  $guard=$dir+'\\Guard.exe'",
    "  [IO.File]::Copy($exe,$guard,$false)",
    "  verify $guard '"+builds.get('0.5.8').tray+"'",
    "  $start=[Diagnostics.ProcessStartInfo]::new($guard,('--guard-update '+$result))",
  ]
  return [
  "  if($result -cnotmatch '^[a-f0-9]{64}$'){throw 'validation'}",
  "  $dir=$data+'\\updates\\upgrade-'+$ticket",
  ...launcher,
  "  checkSession",
  "  if($started.ElapsedMilliseconds -gt 7500){throw 'late'}",
  "  $start.UseShellExecute=$false",
  "  $start.RedirectStandardInput=$true",
  "  $start.RedirectStandardOutput=$true",
  "  $start.RedirectStandardError=$true",
  "  $start.WorkingDirectory=$dir",
  "  $submitted=$true",
  "  $child=[Diagnostics.Process]::Start($start)",
  "  if(!$child -or $child.HasExited){throw 'guard'}",
  "  'handoff:'+$ticket",
  ]
}

function operation(from,target,ticket,commit){
  const timeoutMs=commit?10000:60000
  const command=[
    ...verifyInstall(from),
    "  $src=@'",
    'const deadline=AbortSignal.timeout('+(commit?3500:48000)+')',
    ...verifyRelease(from),...(commit?recheck:download),
    "'@",
    "  $ticket='"+ticket+"'",
    "  $result=$src | & $node --use-bundled-ca --input-type=module - $local '"+target+"' $ticket 2>$null",
    "  if($LASTEXITCODE -ne 0 -or $result -isnot [string]){throw 'validation'}",
    ...(commit?handoff(needsBridge(from)):["  if($result -cne 'verified'){throw 'download'}","  'staged:'+$ticket"]),
    '} catch {',
    "  if($submitted){'unknown'}else{'rejected'}",
    '} finally {',
    '  foreach($pin in $pins){$pin.Dispose()}',
    '}',
  ].join('\n')
  if(!validCommand({command,timeoutMs}))throw Error('兼容更新指令无效')
  return {name:'ssh_exec',arguments:{command,timeoutMs}}
}

function eligible(peer,from){
  return peer?.updateTransport==='legacy'&&peer.version===from&&peer.socket?.readyState===1&&
    peer.policyV===2&&peer.enabled===true&&peer.policy?.master===true&&peer.policy.ssh===true&&
    !peer.temporary&&!peer.paused&&!peer.restrict&&!peer.change&&!peer.ssh&&!peer.pending?.size&&
    !peer.preview?.watchers.size&&peer.tools?.some(t=>t.name==='ssh_exec')
}

async function run(peer,op,receipt,commit){
  let status
  try{
    const reply=await peer.call(op)
    if(reply.isError===false&&reply.content?.length===1&&reply.content[0]?.type==='text'){
      const value=JSON.parse(reply.content[0].text)
      if(value.exitCode===0&&value.timedOut===false&&value.truncated===false&&value.stderr===''&&typeof value.stdout==='string')
        status=value.stdout.replace(/\r?\n$/,'')
    }
  }catch{}
  if(status===receipt)return true
  if(commit&&status!=='rejected')throw Object.assign(Error('安装交接结果未知，请核实设备版本，勿重放'),{unknown:true})
  throw Error('兼容更新检查未通过，未交付安装')
}

// Invoked only by the admin's single-device confirmation. No request parameters
// are forwarded, except a strictly canonical numeric version as a literal argument.
export async function legacyUpdate(peer,options){
  const {from,target,beforeInstall}=options??{}
  if(!legacySupported(from)||!clientVersion(target)||!newer(target,from)||needsBridge(from)&&target!=='0.5.8'||
     typeof beforeInstall!=='function'||Object.keys(options).sort().join(',')!=='beforeInstall,from,target'||!eligible(peer,from))
    throw Error('当前设备、授权或目标版本不支持兼容更新')
  const ticket=randomUUID()
  const first=operation(from,target,ticket,false),second=operation(from,target,ticket,true)
  await run(peer,first,'staged:'+ticket,false)
  // No await between the Hub's occupancy/identity recheck and dispatch. A cancelled
  // download may remain in the normal cache; never recursively delete an unknown tree.
  if(!eligible(peer,from)||beforeInstall()!==true)throw Error('设备状态已改变，未交付安装')
  return run(peer,second,'handoff:'+ticket,true)
}
