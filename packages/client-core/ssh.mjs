import {spawn} from 'node:child_process'
import {Duplex} from 'node:stream'
import {homedir} from 'node:os'
import {join} from 'node:path'
import ssh2 from 'ssh2'
import {validCommand,validPublic,channelKeyPair,sendFrame,sendBytes,frameBytes} from '../protocol/ssh.mjs'

function capture(stream){
  let size=0;const chunks=[]
  stream.on('data',b=>{
    if(size<32768)chunks.push(b.subarray(0,32768-size))
    size+=b.length
  })
  return ()=>({text:Buffer.concat(chunks).toString('utf8'),truncated:size>32768})
}
function execute({command,timeoutMs=30000},signal){
  const win=process.platform==='win32'
  const program=win?join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'):'/bin/sh'
  const args=win?['-NoProfile','-NonInteractive','-Command',
    '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$ErrorActionPreference=\'Stop\';'+command]:['-c',command]
  return new Promise(resolve=>{
    const child=spawn(program,args,{cwd:homedir(),detached:!win,windowsHide:true,stdio:['ignore','pipe','pipe']})
    const stdout=capture(child.stdout),stderr=capture(child.stderr)
    let timedOut=false,finished=false
    const cancel=()=>{
      if(win&&child.pid&&child.exitCode===null){
        const kill=spawn(join(process.env.SystemRoot,'System32','taskkill.exe'),['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'})
        kill.on('error',()=>child.kill());kill.on('exit',()=>child.kill())
      }else if(!win&&child.pid){
        try{process.kill(-child.pid,'SIGKILL')}catch{}
      }
      child.stdout.destroy();child.stderr.destroy()
    }
    const timer=setTimeout(()=>{timedOut=true;cancel()},timeoutMs)
    signal.addEventListener('abort',cancel,{once:true})
    function finish(exitCode){
      if(finished)return
      finished=true;clearTimeout(timer);signal.removeEventListener('abort',cancel)
      const out=stdout(),err=stderr()
      resolve({exitCode,stdout:out.text,stderr:err.text,timedOut,truncated:out.truncated||err.truncated})
    }
    child.once('error',()=>finish(null)).once('close',finish)
  })
}

// No Windows listener or login account. Each accepted session is one exec, no PTY or forwarding.
export function sshEndpoint(ws,isActive,begin){
  let current
  function close(denied=false,reason){
    if(!current)return
    const old=current;current=undefined;clearTimeout(old.timer)
    old.controller.abort();old.stream.destroy();old.end?.();sendFrame(ws,old.id,reason?{end:true,denied,reason}:{end:true,denied})
  }
  ws.once('close',()=>close())
  async function open(id,key){
    if(current||!validPublic(key)||!isActive())return sendFrame(ws,id,{end:true,denied:true,reason:current?'busy':!validPublic(key)?'key':'inactive'})
    const pub=ssh2.utils.parseKey(key),host=channelKeyPair()
    const stream=new Duplex({read(){},write(b,_,cb){sendBytes(ws,id,b);cb()}})
    const op=current={id,stream,controller:new AbortController(),size:0}
    const fail=()=>{if(current===op)close()}
    op.timer=setTimeout(fail,75000)
    stream.on('error',fail)
    const end=await begin?.({name:'ssh_exec',arguments:{}})
    if(current!==op){end?.();return}
    op.end=end
    if(!isActive())return close(true,'inactive')
    const server=new ssh2.Server({hostKeys:[host.privateKey]},client=>{
      client.on('error',fail).on('authentication',ctx=>{
        if(ctx.method!=='publickey'||ctx.username!=='cloudwork'||!ctx.key.data.equals(pub.getPublicSSH())||
          (ctx.signature&&pub.verify(ctx.blob,ctx.signature,ctx.hashAlgo)!==true))return ctx.reject(['publickey'])
        ctx.accept()
      }).once('ready',()=>client.once('session',accept=>{
        accept().once('exec',(accept,reject,info)=>{
          if(info.command!=='cloudwork-exec'||op.started)return reject()
          op.started=true
          const channel=accept();let body=''
          channel.on('error',fail).on('data',b=>{body+=b.toString('binary');if(body.length>24576)fail()})
          channel.once('end',async()=>{
            try{
              const args=JSON.parse(Buffer.from(body,'binary').toString('utf8'))
              if(current!==op||!isActive()||!validCommand(args))return fail()
              const result=await execute(args,op.controller.signal)
              if(current===op){channel.write(JSON.stringify(result));channel.exit(0);channel.end()}
            }catch{fail()}
          })
        })
      }))
    })
    server.on('error',fail)
    sendFrame(ws,id,{host:host.publicKey});server.injectSocket(stream)
  }
  return {close,receive(msg){
    if(!/^[a-f0-9]{36}$/.test(msg.ssh))return
    if(msg.open)return open(msg.ssh,msg.open).catch(()=>close())
    if(!current||msg.ssh!==current.id)return
    if(msg.end||!isActive())return close()
    const b=frameBytes(msg.data)
    if((current.size+=b.length)>128000)return close()
    current.stream.push(b)
  }}
}
