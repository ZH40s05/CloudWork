import {execFile} from 'node:child_process'
import {join} from 'node:path'
import {promisify} from 'node:util'

// Run only on the sharing PC, as the signed-in user. The query is constant;
// no peer, device or hardware-provided text is interpolated into commands.
const query=[
  "$ErrorActionPreference='Stop'",
  "$ProgressPreference='SilentlyContinue'",
  "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
  "$keys=[string[]]@('DEVPKEY_Device_Parent','DEVPKEY_Device_BusReportedDeviceDesc','DEVPKEY_Device_FriendlyName')",
  "$nodes=Get-CimInstance -ClassName Win32_PnPEntity -Filter \"DeviceID LIKE 'USB%VID_%' AND Present = TRUE\"",
  "$rows=@(foreach($d in $nodes){",
  "  if($d.DeviceID -notlike 'USB\\VID_*'){continue}",
  "  $dev=@{}",
  "  try{",
  "    $p=Invoke-CimMethod -InputObject $d -MethodName GetDeviceProperties -Arguments @{devicePropertyKeys=$keys}",
  "    foreach($field in $p.DeviceProperties){$dev[$field.KeyName]=$field.Data}",
  "  }catch{}",
  "  [pscustomobject]@{id=$d.DeviceID;parent=$dev.DEVPKEY_Device_Parent;name=$d.Name;friendly=$dev.DEVPKEY_Device_FriendlyName;product=$dev.DEVPKEY_Device_BusReportedDeviceDesc}",
  "})",
  "ConvertTo-Json -InputObject $rows -Compress -Depth 3",
].join('\n')
const run=promisify(execFile)
async function snapshot(){
  const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  const {stdout}=await run(shell,['-NoLogo','-NoProfile','-NonInteractive','-Command',query],
    {windowsHide:true,timeout:6000,maxBuffer:512*1024,encoding:'utf8'})
  return JSON.parse(stdout.replace(/^\uFEFF/,''))
}

const generic=/^(?:USB (?:Composite Device|Input Device|Mass Storage Device|Device|Video Device|Audio Device|Printing Support)|Generic USB Hub|USB ?(?:复合设备|输入设备|大容量存储设备|视频设备|音频设备|设备)|通用 USB 集线器)$/i
function label(value){
  if(typeof value!=='string')return ''
  const name=value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/\s+/g,' ').trim()
  if(!name||generic.test(name)||/(?:USB|HID|ROOT|SWD|PCI)\\|VID_[0-9a-f]{4}&PID_/i.test(name))return ''
  return name.slice(0,120)
}
const key=v=>typeof v==='string'?v.toUpperCase():''
const nodeName=node=>label(node.friendly)||label(node.name)

// Match the full local PnP parent, never just VID/PID: two identical models
// on different ports can have different names. Keep instance IDs off the wire.
export function displayNames(nodes){
  const names=new Map(),functions=new Map()
  for(const n of nodes){
    const parent=key(n?.parent),id=key(n?.id)
    if(!parent||!id||!id.includes('&MI_'))continue
    const name=nodeName(n)
    if(!name)continue
    if(!functions.has(parent))functions.set(parent,new Set())
    functions.get(parent).add(name)
  }
  for(const n of nodes){
    const id=key(n?.id)
    if(!id||id.includes('&MI_'))continue
    const product=label(n.product),children=[...(functions.get(id)??[])].sort()
    let title=nodeName(n)
    if(!title&&children.length){
      // Many debug adapters register separate “Model (JTAG)” and “Model (Console)” functions.
      const stems=children.map(x=>x.replace(/\s+[(（][^()（）]+[)）]$/u,'').trim())
      if(product&&children.includes(product))title=product
      else if(stems.length>1&&stems[0]&&stems.every(x=>x===stems[0]))title=label(stems[0])
      else title=children.length===1?children[0]:product||children.slice(0,2).join(' / ')
    }
    title||=product
    if(title&&product&&children.length>1&&title!==product&&!title.toLowerCase().includes(product.toLowerCase()))title+=' · '+product
    if(title)names.set(id,title.slice(0,180))
  }
  return names
}

// The live helper remains authoritative for port, ownership and driver state.
// Only labels are cached; an inventory change invalidates the snapshot immediately.
export function nameResolver(read=snapshot,now=Date.now){
  let cached
  return async devices=>{
    const ids=devices.map(d=>d.Stub?'':key(d.InstanceId))
    if(!ids.some(Boolean))return []
    const fingerprint=JSON.stringify([...ids].sort())
    if(!cached||cached.fingerprint!==fingerprint||cached.until<=now()){
      const entry={fingerprint,until:Infinity}
      entry.pending=Promise.resolve().then(read).then(displayNames).then(names=>{
        entry.until=now()+30000;return names
      }).catch(()=>{entry.until=now()+5000;return new Map()})
      cached=entry
    }
    const names=await cached.pending
    return ids.map(id=>names.get(id))
  }
}
export const windowsDeviceNames=nameResolver()
