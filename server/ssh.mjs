import ssh2 from 'ssh2'
import {Duplex} from 'node:stream'
import {randomBytes} from 'node:crypto'
import {validPublic,channelKeyPair,sendFrame,sendBytes,frameBytes} from '../packages/protocol/ssh.mjs'

const failure=text=>({isError:true,content:[{type:'text',text}]})
// A denial names its cause so a busy channel is never mistaken for a paused device.
const deniedText=reason=>reason==='busy'?'设备仍在清理上一条 SSH 通道，请稍后重试':reason==='key'?'SSH 通道密钥无效':'设备已暂停或未允许 SSH'

// The authenticated device socket carries this connection directly. No host ssh
// binary, temporary key files, SSH agent, TCP listener or system configuration.
export function sshCall(ws,args){
  const id=randomBytes(18).toString('hex'),keys=channelKeyPair()
  const {promise,resolve}=Promise.withResolvers()
  let wire,done=false,received=0
  const timer=setTimeout(()=>stop('SSH 连接或执行超时，结果未知，请勿重放'),(args.timeoutMs??30000)+12000)
  const fail=()=>stop()
  function stop(reason,result){
    if(done)return
    done=true;clearTimeout(timer);wire?.destroy()
    sendFrame(ws,id,{end:true})
    resolve(result??failure(reason||'SSH 已中断，结果未知，请勿重放'))
  }
  function start(host){
    if(wire||!validPublic(host))return stop('SSH 主机身份无效')
    const expected=Buffer.from(host.slice(12),'base64')
    wire=new Duplex({read(){},write(data,_encoding,cb){
      if(!done)sendBytes(ws,id,data)
      cb()
    }})
    wire.on('error',fail)
    const client=new ssh2.Client().on('error',fail).on('close',fail)
    client.once('ready',()=>{
      if(done)return
      client.exec('cloudwork-exec',(err,channel)=>{
        if(err||done)return fail()
        let body=''
        channel.setEncoding('utf8').on('data',part=>{
          body+=part;if(body.length>480000)stop('SSH 响应超限')
        }).on('error',fail).once('close',code=>{
          if(code!==0)return fail()
          try{
            const value=JSON.parse(body)
            stop(null,{isError:value.exitCode!==0||!!value.timedOut,content:[{type:'text',text:body}]})
          }catch{fail()}
        })
        channel.stderr.resume()
        channel.end(JSON.stringify(args))
      })
    })
    client.connect({sock:wire,username:'cloudwork',privateKey:keys.privateKey,readyTimeout:8000,
      algorithms:{serverHostKey:['ssh-ed25519']},hostVerifier:key=>expected.equals(key)})
  }
  sendFrame(ws,id,{open:keys.publicKey})
  return {promise,stop,receive(msg){
    if(done||msg.ssh!==id)return
    try{
      if(msg.end)return stop(msg.denied?deniedText(msg.reason):undefined)
      if(msg.host)return start(msg.host)
      const b=frameBytes(msg.data)
      if(!wire||(received+=b.length)>600000)return fail()
      wire.push(b)
    }catch{stop('无法建立 SSH 会话')}
  }}
}
