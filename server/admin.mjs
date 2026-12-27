import metadata from '../package.json' with {type:'json'}
import {createHash,randomBytes,scrypt,timingSafeEqual,X509Certificate} from 'node:crypto'
import {existsSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tailIP} from '../packages/protocol/discovery.mjs'
import {promisify} from 'node:util'

const derive=promisify(scrypt)
const token=()=>randomBytes(32).toString('base64url')
const digest=value=>createHash('sha256').update(value).digest('hex')
const ttl=30*24*3600
const cookieName='__Host-CloudWorkAdmin'

export function adminSettings(env,tls,ports,automatic=false){
  const bind=env.CW_ADMIN_BIND
  if(!bind)return null
  const port=Number(env.CW_ADMIN_PORT??7577),dns=env.CW_ADMIN_DNS?.toLowerCase().replace(/\.$/,'')
  // An automatically issued device identity is never a browser trust anchor.
  if(!tailIP(bind)||(!tls&&!(automatic&&env.CW_ADMIN_CERT)))throw Error('远程管理必须使用 Tailnet IPv4 和显式配置的 TLS 证书')
  if(!Number.isInteger(port)||port<1||port>65535||ports.includes(port))throw Error('管理 HTTPS 端口无效或冲突')
  const {CW_ADMIN_CERT:file,CW_ADMIN_KEY:key}=env
  if(Boolean(file)!==Boolean(key))throw Error('CW_ADMIN_CERT 和 CW_ADMIN_KEY 必须同时设置')
  const adminTLS=file?{cert:readFileSync(file),key:readFileSync(key)}:tls
  const cert=new X509Certificate(adminTLS.cert)
  if(!cert.checkIP(bind)||(dns&&(!/^[a-z0-9.-]+$/.test(dns)||!cert.checkHost(dns))))throw Error('管理地址与 TLS 证书不符')
  const short=dns?.split('.')[0]
  // Never accept a suffix supplied by the request or enable an unverified alias.
  const alias=short&&short!==dns&&/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(short)&&cert.checkHost(short,{subject:'never',wildcards:false})?short:undefined
  return {bind,port,dns,alias,tls:adminTLS}
}

export function page(res,file,mode=''){
  const source=name=>readFileSync(new URL(name,import.meta.url),'utf8')
  let html=source(file)
  if(file==='./index.html'){
    // Keep the admin views under the same authentication and CSP as the page.
    const frames=source('../packages/protocol/preview.mjs').replace(/^export /gm,'')
    const sdk=source('../packages/preview-sdk/preview.mjs').replace(/^import .+preview\.mjs['"];?$/gm,'').replace(/^export /gm,'')
    const preview=`const startViewer=(()=>{${frames}\n;${sdk}\n;return Object.assign(openPreview,{parseFrame,avcCodec})})()`
    html=html.replace('/*%%VIEW_STYLES%%*/',()=>[source('./metrics.css'),source('./usb-view.css'),source('./preview-view.css')].join('\n'))
      .replace('/*%%VIEW_SCRIPTS%%*/',()=>[source('./metrics.js'),source('./usb-view.js'),preview,source('./preview-view.js')].join('\n;\n'))
  }
  res.writeHead(200,{'Content-Type':'text/html;charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer',
    'X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"})
  res.end(html.replace('%%MODE%%',mode).replace('%%VERSION%%',metadata.version))
}

// Only digests of session cookies reach disk.
export function adminAuth(dir,config,now,json){
  const file=join(dir,'admin-auth.json')
  let state=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):null
  const save=next=>{
    writeFileSync(file+'.new',JSON.stringify(next),{mode:0o600})
    renameSync(file+'.new',file);state=next
  }
  const hosts=new Set([config.bind,config.dns,config.alias].filter(Boolean).map(h=>h+(config.port===443?'':':'+config.port)))
  const attempts=new Map()
  let hashing=false
  const key=(password,salt)=>derive(password,salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024})
  function cookie(res,value){
    res.setHeader('Set-Cookie',`${cookieName}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${value?ttl:0}`)
  }
  function grant(res,base){
    const value=token(),sessions=base.sessions.filter(s=>s.until>now()).slice(-15)
    sessions.push({id:digest(value),until:now()+ttl*1000})
    save({...base,sessions});cookie(res,value)
  }
  return async function authorize(req,res,action){
    const ip=req.socket.remoteAddress,host=req.headers.host?.toLowerCase()
    if(!tailIP(ip)||!hosts.has(host)||req.headers['sec-fetch-site']==='cross-site'&&req.method!=='GET')return json(res,{},403)
    if(req.url==='/mcp')return json(res,{},404)
    const raw=(req.headers.cookie||'').split(/;\s*/).find(c=>c.startsWith(cookieName+'='))?.slice(cookieName.length+1)
    const id=raw&&digest(raw)
    const valid=()=>!!id&&state?.sessions.some(s=>s.id===id&&s.until>now())
    if(req.method==='GET' && (req.url==='/'||req.url==='/password')){
      if(!valid())return page(res,'./login.html',state?'login':'setup')
      return req.url==='/'?page(res,'./index.html'):page(res,'./login.html','password')
    }
    if(req.method!=='POST'||req.headers.origin!=='https://'+host||req.headers['x-cloudwork']!=='panel')return json(res,{},403)
    let body='';req.setEncoding('utf8')
    for await(const part of req){body+=part;if(body.length>4096)return json(res,{},413)}
    const data=JSON.parse(body)
    if(req.url==='/logout'){
      if(valid())save({...state,sessions:state.sessions.filter(s=>s.id!==id)})
      cookie(res,'');return json(res,{ok:true})
    }
    if(!['/login','/setup','/password'].includes(req.url)){
      if(!valid())return json(res,{},401)
      return action(data,valid,id)
    }
    const first=req.url==='/setup',change=req.url==='/password'
    if(first!==!state||(change&&!valid()))return json(res,{error:'状态已变更，请刷新页面'},403)
    const {password,current}=data
    if(typeof password!=='string'||password.length>128||password.length<6||!password.trim())return json(res,{error:'密码需为 6–128 个字符'},400)
    for(const [addr,row] of attempts)if(row.until<=now())attempts.delete(addr)
    const row=attempts.get(ip)??{until:now()+60000,count:0}
    if(row.count>=6||hashing)return json(res,{error:'请稍后再试'},429)
    row.count++;attempts.set(ip,row);hashing=true
    try{
      if(!first){
        const candidate=change?current:password
        if(typeof candidate!=='string'||candidate.length>128||!timingSafeEqual(await key(candidate,state.salt),Buffer.from(state.hash,'hex')))return json(res,{error:'密码不正确'},401)
      }
      let next=state
      if(first||change){
        const salt=token(),hash=(await key(password,salt)).toString('hex')
        next={salt,hash,sessions:[]}
      }
      if(change&&!valid())return json(res,{},401)
      grant(res,next);attempts.delete(ip)
      return json(res,{ok:true})
    }finally{hashing=false}
  }
}
