import ssh2 from 'ssh2'
// Single bounded exec channel, carried only by an existing authenticated device socket.
export const sshTool={name:'ssh_exec',description:'通过 SSH 后台执行一条命令：Windows 使用 PowerShell，Linux 和 macOS 使用 /bin/sh（见所选设备 shell），不操作桌面。返回退出码、标准输出和错误。禁止交互，超时不自动重试。',
  inputSchema:{type:'object',properties:{command:{type:'string',minLength:1,maxLength:6000},timeoutMs:{type:'integer',minimum:1000,maximum:60000}},required:['command'],additionalProperties:false}}
export const validCommand=a=>typeof a?.command==='string'&&a.command.trim().length>0&&a.command.length<=6000&&!a.command.includes('\0')&&
  Object.keys(a).every(k=>k==='command'||k==='timeoutMs')&&(a.timeoutMs===undefined||Number.isInteger(a.timeoutMs)&&a.timeoutMs>=1000&&a.timeoutMs<=60000)
// ssh2 sometimes serialises a truncated ed25519 blob; accept only the canonical 51-byte wire form.
export const validPublic=s=>{
  const m=typeof s==='string'&&/^ssh-ed25519 ([A-Za-z0-9+/]{68})$/.exec(s)
  if(!m)return false
  const raw=Buffer.from(m[1],'base64')
  return raw.length===51&&raw.readUInt32BE(0)===11&&raw.subarray(4,15).toString()==='ssh-ed25519'&&raw.readUInt32BE(15)===32
}
// Never hand a malformed key to the peer: regenerate until the public blob and the private key agree.
export function channelKeyPair(){
  for(let attempt=0;attempt<8;attempt++){
    const pair=ssh2.utils.generateKeyPairSync('ed25519'),publicKey=pair.public.trim()
    if(!validPublic(publicKey))continue
    try{
      const parsed=ssh2.utils.parseKey(pair.private)
      if(parsed?.type==='ssh-ed25519'&&typeof parsed.getPublicSSH==='function'&&parsed.getPublicSSH().equals(Buffer.from(publicKey.slice(12),'base64')))return {publicKey,privateKey:pair.private}
    }catch{}
  }
  throw Error('无法生成合规的 SSH 通道密钥')
}
export function sendFrame(ws,ssh,fields){
  if(ws.readyState===1)ws.send(JSON.stringify({ssh,...fields}))
}
export function sendBytes(ws,id,bytes){
  for(let i=0;i<bytes.length;i+=24000)sendFrame(ws,id,{data:bytes.subarray(i,i+24000).toString('base64')})
}
export function frameBytes(data){
  if(typeof data!=='string'||!data.length||data.length>32000)throw Error('SSH 数据帧无效')
  return Buffer.from(data,'base64')
}
