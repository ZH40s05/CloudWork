import test from 'node:test'
import assert from 'node:assert/strict'
import ssh2 from 'ssh2'
import {sshCall} from './server/ssh.mjs'
import {sshEndpoint} from './packages/client-core/ssh.mjs'
import {validPublic,channelKeyPair} from './packages/protocol/ssh.mjs'

const head=Buffer.concat([Buffer.from([0,0,0,11]),Buffer.from('ssh-ed25519')])
const key='ssh-ed25519 '+Buffer.concat([head,Buffer.from([0,0,0,32]),Buffer.alloc(32,7)]).toString('base64'),id='a'.repeat(36)
const socket=()=>{const sent=[];return {readyState:1,sent,once(){},send:raw=>sent.push(JSON.parse(raw))}}
const hold=()=>new Promise(()=>{})

test('SSH 端点拒绝时标明原因：通道忙、已暂停、密钥无效',async()=>{
  const busy=socket(),endpoint=sshEndpoint(busy,()=>true,hold)
  endpoint.receive({ssh:id,open:key})
  endpoint.receive({ssh:id,open:key})
  assert.deepEqual(busy.sent.at(-1),{ssh:id,end:true,denied:true,reason:'busy'})
  endpoint.close()
  const paused=socket()
  sshEndpoint(paused,()=>false).receive({ssh:id,open:key})
  assert.deepEqual(paused.sent.at(-1),{ssh:id,end:true,denied:true,reason:'inactive'})
  const bad=socket()
  sshEndpoint(bad,()=>true).receive({ssh:id,open:'ssh-ed25519 short'})
  assert.deepEqual(bad.sent.at(-1),{ssh:id,end:true,denied:true,reason:'key'})
})

test('服务端把拒绝原因转成可区分的说明，未带原因时保持原文',async()=>{
  const denied=async reason=>{
    const ws=socket(),op=sshCall(ws,{command:'true'})
    op.receive({ssh:ws.sent.find(f=>f.open).ssh,end:true,denied:true,...(reason?{reason}:{})})
    return (await op.promise).content[0].text
  }
  assert.equal(await denied('busy'),'设备仍在清理上一条 SSH 通道，请稍后重试')
  assert.equal(await denied('key'),'SSH 通道密钥无效')
  assert.equal(await denied('inactive'),'设备已暂停或未允许 SSH')
  assert.equal(await denied(),'设备已暂停或未允许 SSH')
})

test('SSH 公钥只接受规范 ed25519 线格式，生成器对损坏密钥重试',()=>{
  assert.equal(validPublic(key),true)
  const truncated='ssh-ed25519 '+Buffer.concat([head,Buffer.from([0,0,0,31]),Buffer.alloc(31,7)]).toString('base64')
  assert.equal(validPublic(truncated),false)
  const misdeclared='ssh-ed25519 '+Buffer.concat([head,Buffer.from([0,0,0,31]),Buffer.alloc(32,7)]).toString('base64')
  assert.equal(validPublic(misdeclared),false)
  assert.equal(validPublic('ssh-ed25519 '+'A'.repeat(68)),false)
  assert.equal(validPublic(key.replace('ssh-ed25519','ssh-rsa')),false)
  for(let i=0;i<2000;i++){
    const {publicKey,privateKey}=channelKeyPair()
    assert.equal(validPublic(publicKey),true)
    assert.equal(ssh2.utils.parseKey(privateKey).getPublicSSH().equals(Buffer.from(publicKey.slice(12),'base64')),true)
  }
})

test('服务端发出的通道密钥始终合规',()=>{
  for(let i=0;i<500;i++){
    const ws=socket(),op=sshCall(ws,{command:'true'})
    assert.equal(validPublic(ws.sent.find(f=>f.open).open),true)
    op.stop()
  }
})

test('跨平台 SSH：仅内存传输，主机密钥必须与经认证通道的声明一致',{timeout:12000},async()=>{
  async function run(replace){
    let client,server
    const pipe=receive=>({readyState:1,once(){},send(raw){
      const m=JSON.parse(raw);queueMicrotask(()=>receive(m))
    }})
    server=sshEndpoint(pipe(m=>{if(replace&&m.host)m.host=channelKeyPair().publicKey;client.receive(m)}),()=>true)
    const command=process.platform==='win32'?"[Console]::Write('cloudwork')":'printf cloudwork'
    client=sshCall(pipe(m=>server.receive(m)),{command})
    try{return await client.promise}finally{server.close()}
  }
  const ok=await run(false);assert.equal(ok.isError,false)
  assert.equal(JSON.parse(ok.content[0].text).stdout,'cloudwork')
  assert.equal((await run(true)).isError,true)
})
