import {createServer} from 'node:net'
import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {mkdtempSync,writeFileSync,unlinkSync,rmdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {validPublic,channelKeyPair,sendFrame,sendBytes,frameBytes} from '../packages/protocol/ssh.mjs'

const failure=text=>({isError:true,content:[{type:'text',text}]})
// A denial names its cause so a busy channel is never mistaken for a paused device.
const deniedText=reason=>reason==='busy'?'设备仍在清理上一条 SSH 通道，请稍后重试':reason==='key'?'SSH 通道密钥无效':'设备已暂停或未允许 SSH'
// The host key comes from the authenticated device connection, never from the TCP listener.
export function sshCall(ws,args){
  const id=randomBytes(18).toString('hex'),keys=channelKeyPair()
  const {promise,resolve}=Promise.withResolvers()
  const early=[]
  let dir,listener,local,proc,done=false,received=0
  const timeout=setTimeout(()=>stop('SSH 连接或执行超时，结果未知，请勿重放'),(args.timeoutMs??30000)+12000)
  function stop(reason,result){
    if(done)return
    done=true;clearTimeout(timeout)
    if(listener?.listening)listener.close()
    local?.destroy();proc?.kill();sendFrame(ws,id,{end:true})
    if(dir){
      for(const name of ['identity','hosts'])try{unlinkSync(join(dir,name))}catch{}
      try{rmdirSync(dir)}catch{}
    }
    resolve(result??failure(reason||'SSH 已中断，结果未知，请勿重放'))
  }
  function start(host){
    if(listener||!validPublic(host))return stop('SSH 主机身份无效')
    dir=mkdtempSync(join(tmpdir(),'cw-ssh-'))
    writeFileSync(join(dir,'identity'),keys.privateKey,{mode:0o600,flag:'wx'})
    writeFileSync(join(dir,'hosts'),'paired '+host+'\n',{mode:0o600,flag:'wx'})
    listener=createServer(socket=>{
      if(done||local)return socket.destroy()
      local=socket;listener.close()
      for(const b of early)socket.write(b);early.length=0
      socket.on('data',b=>sendBytes(ws,id,b)).on('error',()=>stop())
    })
    listener.on('error',()=>stop('SSH 本地通道不可用'))
    listener.listen(0,'127.0.0.1',()=>{
      if(done)return listener.close()
      const opts=['BatchMode=yes','HostKeyAlias=paired','StrictHostKeyChecking=yes','UpdateHostKeys=no',
        'GlobalKnownHostsFile=/dev/null','UserKnownHostsFile='+join(dir,'hosts'),'IdentityAgent=none',
        'IdentitiesOnly=yes','ClearAllForwardings=yes','ConnectTimeout=8','HostKeyAlgorithms=ssh-ed25519']
      proc=spawn('/usr/bin/ssh',['-F','/dev/null','-T','-i',join(dir,'identity'),...opts.flatMap(s=>['-o',s]),
        '-p',String(listener.address().port),'cloudwork@127.0.0.1','cloudwork-exec'],{env:{PATH:'/usr/bin:/bin',LANG:'C'}})
      let body=''
      proc.stdout.setEncoding('utf8').on('data',s=>{body+=s;if(body.length>480000)stop('SSH 响应超限')})
      proc.stderr.resume();proc.stdin.on('error',()=>{})
      proc.on('error',()=>stop('无法启动系统 OpenSSH 客户端'))
      proc.on('close',code=>{
        if(code!==0)return stop()
        try{
          const value=JSON.parse(body)
          stop(null,{isError:value.exitCode!==0||!!value.timedOut,content:[{type:'text',text:body}]})
        }catch{stop()}
      })
      proc.stdin.end(JSON.stringify(args))
    })
  }
  sendFrame(ws,id,{open:keys.publicKey})
  return {promise,stop,receive(msg){
    if(done||msg.ssh!==id)return
    try{
      if(msg.end)return stop(msg.denied?deniedText(msg.reason):undefined)
      if(msg.host)return start(msg.host)
      const b=frameBytes(msg.data)
      if(!listener||(received+=b.length)>600000)return stop()
      if(local)local.write(b);else early.push(b)
    }catch{stop('无法建立 SSH 会话')}
  }}
}
