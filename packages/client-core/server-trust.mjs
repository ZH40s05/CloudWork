import http from 'node:http'
import https from 'node:https'
import {getCACertificates} from 'node:tls'
import {isIP} from 'node:net'
import {createHash,X509Certificate} from 'node:crypto'
import {displayName} from '../protocol/discovery.mjs'

const fingerprint=cert=>createHash('sha256').update(cert.publicKey.export({type:'spki',format:'der'})).digest('hex')
const changed=()=>Object.assign(Error('服务器身份已变化，已阻止连接'),{code:'CW_IDENTITY_CHANGED'})
const invalid={state:'incompatible',text:'未识别到 CloudWork 设备服务，请检查端口或升级服务器。'}

// Reject aliases that URL would silently rewrite (numeric IPv4, /../, encoded
// host names). An address is both the credential destination and a trust key.
export function deviceAddress(value,short=false){
  if(typeof value!=='string'||value.length>1024||/[\s\p{Cc}\p{Cf}\\?#@%]/u.test(value))throw Error('服务器地址无效')
  const match=/^(?:(wss?):\/\/)?(\[[0-9a-f:.]+\]|[^/:]+)(?::([0-9]{1,5}))?(\/.*)?$/i.exec(value)
  if(!match)throw Error('服务器地址无效')
  const [,scheme,host,port,path]=match
  if((!scheme&&!short)||(path!=='/device'&&!(short&&(!path||path==='/')))||Number(port)===0)throw Error('服务器地址无效')
  const url=new URL(scheme?value:'wss://'+value)
  if(url.protocol==='ws:'&&host!=='127.0.0.1')throw Error('非本机连接需要 WSS')
  const name=url.hostname
  if(isIP(name)===4){
    if(host!==name)throw Error('请使用完整 IPv4 地址')
  }else if(!name.startsWith('[')){
    const dns=name.replace(/\.$/,'')
    if(!dns||dns.length>253||dns.split('.').some(part=>!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)))throw Error('服务器名称无效')
  }
  if(!scheme&&!port)url.port='7576'
  url.pathname='/device'
  return url
}

// Supplying a custom ca to Node replaces all default roots. Old installations
// may still have their first server.pem even when adding a public PKI host.
const roots=ca=>ca===undefined?undefined:[...getCACertificates('default')].concat(ca)
const badAddress={state:'invalid',text:'请输入有效的服务器名称或 IP 地址。'}

// Only this anonymous, fixed-path request can inspect an unknown certificate.
// No redirects, WebSocket upgrade, shared agent, user credentials or device identifiers.
export async function inspectServer({endpoint,ca},pin,{timeout=5000}={}){
  let url
  try{url=new URL('/.well-known/cloudwork',deviceAddress(endpoint.href))}catch{return badAddress}
  const secure=url.protocol==='wss:'
  url.protocol=secure?'https:':'http:'
  const options={agent:false,signal:AbortSignal.timeout(timeout),maxHeaderSize:8192}
  if(secure)Object.assign(options,{ca:roots(ca),rejectUnauthorized:false})
  try{
    const res=await new Promise((resolve,reject)=>{
      const req=(secure?https:http).get(url,options,resolve)
      req.on('upgrade',(_,socket)=>{socket.destroy();reject(invalid)})
      req.on('error',reject)
    })
    try{
      const cert=secure?res.socket.getPeerX509Certificate():null
      if(secure&&!cert)return invalid
      const authorized=!secure||res.socket.authorized
      const hash=cert?fingerprint(cert):undefined
      if(pin!==undefined&&hash!==pin)return {state:'changed',text:'服务器身份与上次不同。已阻止连接，请先向管理员核实。'}
      if(cert&&!(Date.now()>=cert.validFromDate.getTime()&&Date.now()<cert.validToDate.getTime()))
        return {state:'expired',text:'证书已过期或尚未生效，请检查系统时间并联系管理员。'}
      if(res.statusCode!==200)return invalid
      let size=0;const chunks=[]
      for await(const chunk of res){
        size+=chunk.length;if(size>4096)return invalid
        chunks.push(chunk)
      }
      let info
      try{info=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{return invalid}
      if(info?.cloudwork!==1)return invalid
      const name=displayName(info.name)||''
      if(!authorized&&!pin){
        const code=hash.slice(0,24).toUpperCase().match(/.{4}/g).join(' ')
        return {state:'untrusted',name,code,hash,text:'请从可信的管理端核对服务器身份码。'}
      }
      return {state:'ready',name,hash,cert,text:'服务器可用'}
    }finally{res.destroy()}
  }catch(e){
    if(e===invalid||/^ERR_SSL|^HPE_|^EPROTO$/.test(e.code))return invalid
    return {state:'offline',text:['ENOTFOUND','EAI_AGAIN'].includes(e.code)?'无法解析服务器名称，请检查地址。':'暂时无法连接，请检查网络和设备端口。'}
  }
}

// A manually verified SPKI replaces DNS as the name proof for this exact address.
// Reacquire the leaf on renewal, then authenticate the actual WebSocket too.
export async function verifiedTransport(target,pin,checkService=false){
  const endpoint=deviceAddress(target.endpoint.href)
  const defaults={ca:roots(target.ca),rejectUnauthorized:true}
  if(pin===undefined&&!checkService)return defaults
  if(pin!==undefined&&(typeof pin!=='string'||!/^[a-f0-9]{64}$/.test(pin)||endpoint.protocol!=='wss:'))throw changed()
  const result=await inspectServer(target,pin)
  if(result.state!=='ready'){
    const codes={offline:'EHOSTUNREACH',expired:'CERT_HAS_EXPIRED',incompatible:'CW_INCOMPATIBLE',untrusted:'CW_CERT_UNTRUSTED'}
    if(codes[result.state])throw Object.assign(Error(result.text),{code:codes[result.state]})
    throw changed()
  }
  if(pin===undefined)return defaults
  return {ca:result.cert.toString(),allowPartialTrustChain:true,rejectUnauthorized:true,
    checkServerIdentity(_host,peer){
      if(!peer.raw||fingerprint(new X509Certificate(peer.raw))!==pin)return changed()
    }}
}
