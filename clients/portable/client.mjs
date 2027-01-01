import {existsSync,lstatSync,mkdirSync,readFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {join,resolve} from 'node:path'
import {createInterface} from 'node:readline/promises'
import {Writable} from 'node:stream'
import {setTimeout as sleep} from 'node:timers/promises'
import {parseArgs} from 'node:util'
import metadata from '../../package.json' with {type:'json'}
import {startDevice,deviceEndpoint,chooseAddress} from '../../packages/client-core/device.mjs'
import {deviceAddress,inspectServer} from '../../packages/client-core/server-trust.mjs'
import {portableSession} from './session.mjs'

const help=[
  'cloudwork-client [主机名、IPv4 或 wss://主机:7576/device] [选项]',
  '首次接入：在本机输入接入密码。也可使用 CW_ENROLLMENT_PASSWORD 环境变量。',
  '  --trust-code 核对码  从可信管理页取得的六组服务器身份码，仅用于初次确认',
  '  --restore          仅重连已绑定的服务器，断线自动退避；不重放命令',
  '  --temporary        生成临时协助码，不绑定、不使用长期任务',
  '  --cua              开放后台桌面控制，需要本机图形会话和 Cua Driver',
  '  --foreground       同时允许前台输入（包含 --cua）',
  '  --usb / --usb-receive   Linux 本机共享 / 接收，需已配置 CW_USB_HELPER',
  '  --version / --help      显示版本或帮助',
  '默认包含 SSH 终端（当前用户 /bin/sh）、性能监测和本机声明的任务。Ctrl+C 断开。'
].join('\n')

export function options(args,platform=process.platform){
  const flags=['help','version','restore','temporary','cua','foreground','usb','usb-receive']
  const {values,positionals}=parseArgs({args,allowPositionals:true,options:{
    ...Object.fromEntries(flags.map(k=>[k,{type:'boolean'}])),'trust-code':{type:'string'}
  }})
  if(values.help||values.version)return values
  if(positionals.length>1||values.restore&&(values.temporary||values['trust-code']!==undefined))throw Error('请检查参数：--restore 只使用已有的本机绑定')
  if(platform!=='linux'&&(values.usb||values['usb-receive']))throw Error('本平台未提供 USB/IP 助手')
  const address=positionals.length?deviceAddress(positionals[0],true):undefined
  if(address&&address.protocol!=='wss:')throw Error('接入需要 WSS')
  return {manual:address?.href,code:values['trust-code'],restore:!!values.restore,temporary:!!values.temporary,
    cua:!!(values.cua||values.foreground),foreground:!!values.foreground,usb:!!values.usb,usbReceive:!!values['usb-receive']}
}

async function prompt(label,hidden=false){
  if(!process.stdin.isTTY||!process.stderr.isTTY)throw Error('请在本机交互终端运行，或提供完整接入参数')
  const output=hidden?new Writable({write(_chunk,_encoding,done){done()}}):process.stderr
  const rl=createInterface({input:process.stdin,output,terminal:true,historySize:0})
  const abort=new AbortController()
  const cancel=()=>abort.abort()
  rl.once('SIGINT',cancel);rl.once('close',cancel)
  try{
    if(hidden)process.stderr.write(label)
    return await rl.question(hidden?'':label,{signal:abort.signal})
  }finally{rl.close();if(hidden)process.stderr.write('\n')}
}

export async function approvedPin(info,code,ask=prompt){
  if(!['untrusted','ready'].includes(info.state))throw Error(info.text)
  if(info.state==='ready'&&code===undefined)return undefined
  const supplied=code??await ask('请在管理页核对服务器身份，输入六组核对码：')
  const entered=supplied.replaceAll(/[- ]/g,'').toLowerCase()
  if(!/^[0-9a-f]{24}$/.test(entered)||entered!==info.hash?.slice(0,24))throw Error('服务器身份核对码不匹配，请核实地址和身份')
  return info.hash
}

export function controls(initial,getSocket){
  const {cua,foreground,usb,usbReceive}=initial
  const available={cua,foreground,usb,usbReceive}
  const policy={master:true,ssh:true,...available}
  let epoch=0
  return {available,policy:()=>({...policy}),paused:()=>false,
    isActive:lane=>policy.master&&(lane==='usb'?policy.usb||policy.usbReceive:lane==='tasks'||policy[lane]===true),
    revision:lane=>lane==='cua'?epoch:0,foregroundAllowed:()=>policy.foreground,
    restrict(limit){
      for(const key of Object.keys(policy))if(limit[key]===false)policy[key]=false
      if(!policy.cua)policy.foreground=false
      if(limit.usb===false)policy.usbReceive=false
    },
    async setPermission(key,value){
      const socket=getSocket()
      if(key==='mode'&&['terminal','background','full'].includes(value)){
        const cua=value!=='terminal',foreground=value==='full'
        if(cua&&!available.cua||foreground&&!available.foreground)throw Error('本次未在设备上启用该桌面模式')
        if(!cua||policy.foreground&&!foreground){epoch++;socket.cancelCalls('cua')}
        await socket.setCua(cua)
        Object.assign(policy,{cua,foreground})
      }else if((key==='usb'||key==='usbReceive')&&typeof value==='boolean'&&(!value||available[key])){
        if(!value)policy[key]=false
        await (key==='usb'?socket.setUsb(value):socket.setUsbReceive(value))
        policy[key]=value;socket.refreshUsb()
      }else throw Error('此连接未在本机开放该能力')
    }
  }
}

export function privateHome(dir){
  mkdirSync(dir,{recursive:true,mode:0o700})
  for(const name of ['', 'identity.pem','device.json','tasks.json','server.pem']){
    const stat=lstatSync(join(dir,name),{throwIfNoEntry:false})
    if(!stat&&name)continue
    if(!(name?stat.isFile():stat.isDirectory())||stat.uid!==process.getuid()||(stat.mode&(name==='tasks.json'||name==='server.pem'?0o022:0o077)))
      throw Error('请使用仅当前用户可写的独立目录，目录权限 700、身份文件 600，不允许符号链接')
  }
}

export async function main(args){
  let password=process.env.CW_ENROLLMENT_PASSWORD
  delete process.env.CW_ENROLLMENT_PASSWORD
  const opt=options(args)
  if(opt.help)return console.log(help)
  if(opt.version)return console.log('CloudWork '+metadata.version+(metadata.build?'-'+metadata.build:'')+' '+process.platform+'-'+process.arch)
  process.umask(0o077)
  const dir=resolve(process.env.CW_HOME||join(homedir(),'.cloudwork-client'))
  if(!opt.temporary)privateHome(dir)
  const bound=!opt.temporary&&existsSync(join(dir,'device.json'))
  if(!bound&&opt.restore)throw Error('缺少本机设备身份，请先完成配对')
  if(bound){
    if(opt.code!==undefined)throw Error('已绑定设备不接受新的核对码')
    const {url}=JSON.parse(readFileSync(join(dir,'device.json'),'utf8'))
    if(deviceAddress(url).protocol!=='wss:')throw Error('恢复连接需要 WSS')
  }
  if((opt.usb||opt.usbReceive)&&!process.env.CW_USB_HELPER)throw Error('请先配置 Linux USB/IP 助手 CW_USB_HELPER')
  let serverPin
  if(!bound){
    opt.manual??=(await chooseAddress(null,null,prompt)).href
    const endpoint=deviceAddress(opt.manual)
    if(endpoint.protocol!=='wss:')throw Error('接入需要 WSS')
    const info=await inspectServer(deviceEndpoint(endpoint,join(dir,'server.pem')))
    serverPin=await approvedPin(info,opt.code)
    if(!opt.temporary){
      password??=await prompt('设备接入密码：',true)
      if(!password)throw Error('未提供接入密码')
    }
  }
  const abort=new AbortController(),{signal}=abort
  let socket,delay=1000
  const stop=()=>{
    abort.abort()
    if(!socket?.endAssistance?.())socket?.terminate()
  }
  const ui=controls(opt,()=>socket)
  process.once('SIGINT',stop);process.once('SIGTERM',stop)
  try{
    while(!signal.aborted){
      const done=Promise.withResolvers()
      let failed,online=false
      try{
        const policy=ui.policy()
        socket=await portableSession({dir,manual:opt.manual,restore:opt.restore,temporary:opt.temporary,
          password:bound||opt.temporary?undefined:password,serverPin,checkService:true,
          cua:policy.cua,usbEnabled:policy.usb,usbReceiveEnabled:policy.usbReceive,ui:{...ui,
            current:()=>!signal.aborted,failed:text=>{failed=text},
            waiting:pin=>console.log('临时协助码（仅交给可信管理员）：'+pin),
            paired:url=>{online=true;delay=1000;console.log('已连接 '+url+' · SSH /bin/sh · Ctrl+C 断开')},
            closed:(_paired,code)=>done.resolve(code)
          }},{start:startDevice,notice:text=>console.error(text)})
        password=undefined
        const reason=await done.promise
        socket=null
        if(signal.aborted)return
        if(failed)throw Error(failed)
        if(!online&&reason)throw Object.assign(Error('连接中断'),{code:reason})
        if(!opt.restore){if(!online)throw Error('连接失败，未完成配对');return}
      }catch(e){
        if(signal.aborted)return
        if(!opt.restore||!['EHOSTUNREACH','ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENETUNREACH','EAI_AGAIN','ENOTFOUND','EPIPE'].includes(e.code))throw e
      }
      console.error('连接已中断，'+delay/1000+' 秒后重连，未确认的命令不会重放。')
      await sleep(delay,null,{signal}).catch(()=>{});delay=Math.min(30000,delay*2)
    }
  }finally{process.off('SIGINT',stop);process.off('SIGTERM',stop)}
}

if(import.meta.main)main(process.argv.slice(2)).catch(e=>{console.error('CloudWork：'+e.message);process.exitCode=1})
