import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash,X509Certificate} from 'node:crypto'
import {once} from 'node:events'
import {chmodSync,existsSync,mkdtempSync,readFileSync,readdirSync,realpathSync,renameSync,rmSync,statSync,writeFileSync} from 'node:fs'
import {get} from 'node:https'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {hub,settings} from './server/hub.mjs'
import {identityCode} from './server/identity.mjs'

function home(t){
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'cw-device-cert-'))
  t.after(()=>{assert.equal(realpathSync(dir),dir);rmSync(dir,{recursive:true})})
  return dir
}
const env=dir=>({CW_HOME:dir,CW_DEVICE_BIND:'100.64.0.20'})
const files=dir=>({CW_CERT:join(dir,'device-tls','cert.pem'),CW_KEY:join(dir,'device-tls','key.pem')})

test('默认回环不签发；外部设备入口、广播入口自动 HTTPS，身份持久且不扩大管理权限',t=>{
  const dir=home(t),opts=env(dir)
  assert.equal(settings({CW_HOME:dir,CW_DEVICE_BIND:'127.0.0.1'}).tls,null)
  assert.throws(()=>settings({...opts,CW_ADMIN_BIND:opts.CW_DEVICE_BIND}),/TLS/)
  assert.throws(()=>settings({...opts,CW_PUBLIC_URL:'wss://bad,IP:10.0.0.2:7576/device'}),/广播地址/)
  assert.deepEqual(readdirSync(dir),[])
  const first=settings(opts),x=new X509Certificate(first.tls.cert)
  assert.equal(first.management,null);assert.equal(first.webHost,'127.0.0.1')
  assert.equal(x.ca,false);assert.ok(x.verify(x.publicKey));assert.ok(x.checkIP(opts.CW_DEVICE_BIND))
  assert.equal(statSync(join(dir,'device-tls')).mode&0o777,0o700)
  for(const file of Object.values(files(dir)))assert.equal(statSync(file).mode&0o777,0o600)
  assert.deepEqual(settings(opts).tls,first.tls)
  const broadcast=settings({CW_HOME:dir,CW_PUBLIC_URL:'wss://server.example:7576/device'})
  assert.equal(broadcast.edgeHost,'0.0.0.0');assert.ok(new X509Certificate(broadcast.tls.cert).checkHost('server.example'))
  assert.ok(first.tls.key.equals(broadcast.tls.key));assert.equal(identityCode(first.tls.cert),identityCode(broadcast.tls.cert))
})

test('没有 OpenSSL 时拒绝公开入口，不留半套密钥或退回明文',t=>{
  const dir=home(t),before=process.env.PATH
  try{
    process.env.PATH=dir
    assert.throws(()=>settings({CW_HOME:dir,CW_DEVICE_BIND:'0.0.0.0'}),/OpenSSL/)
    assert.deepEqual(readdirSync(dir),[])
  }finally{process.env.PATH=before}
})

test('显式设备证书优先且不被续签；自动设备证书与显式管理证书互不复用',t=>{
  const dir=home(t),other=home(t),custom=settings(env(other)).tls
  const {CW_CERT,CW_KEY}=files(other)
  const auto=settings({...env(dir),CW_ADMIN_BIND:'100.64.0.20',CW_ADMIN_CERT:CW_CERT,CW_ADMIN_KEY:CW_KEY})
  assert.deepEqual(auto.management.tls,custom)
  assert.notEqual(identityCode(auto.tls.cert),identityCode(custom.cert))
  assert.equal(identityCode(Buffer.concat([custom.cert,auto.tls.cert])),identityCode(custom.cert))
  const selected=settings({...env(dir),CW_CERT,CW_KEY})
  assert.equal(selected.renew,undefined);assert.deepEqual(selected.tls,custom)
  assert.deepEqual(settings(env(dir)).tls,auto.tls)
  assert.throws(()=>settings({...env(dir),CW_CERT,CW_KEY:join(dir,'missing')}),/ENOENT/)
})

test('启动和运行中临期自动证书同密钥续签，拒绝在热续签时采用另一密钥',t=>{
  const dir=home(t),first=settings(env(dir)),{CW_KEY,CW_CERT}=files(dir)
  const short=execFileSync('openssl',['req','-new','-x509','-days','1','-config','/dev/null','-key',CW_KEY,'-subj','/CN=CloudWork','-addext','subjectAltName=IP:100.64.0.20'])
  writeFileSync(CW_CERT,short)
  const renewed=settings(env(dir))
  assert.ok(Date.parse(new X509Certificate(renewed.tls.cert).validTo)>Date.now()+300*86400000)
  assert.ok(renewed.tls.key.equals(first.tls.key))
  const old=renewed.tls.cert,edge={setSecureContext(next){this.current=next}}
  renewed.renew(edge);assert.equal(edge.current,undefined)
  const clock=t.mock.method(Date,'now',()=>Date.parse(new X509Certificate(old).validTo)-86400000)
  renewed.renew(edge)
  assert.notDeepEqual(edge.current.cert,old);assert.equal(identityCode(edge.current.cert),identityCode(old))
  assert.deepEqual(edge.current.cert,readFileSync(CW_CERT))
  writeFileSync(CW_KEY,'broken')
  assert.throws(()=>renewed.renew(edge),/私钥已更换/)
  clock.mock.restore()
})

test('私钥权限不安全、密钥不匹配、整对替换或身份目录丢失均拒绝静默重建',t=>{
  const dir=home(t),opts=env(dir),{CW_KEY,CW_CERT}=files(dir)
  const original=settings(opts).tls,other=settings(env(home(t))).tls
  chmodSync(CW_KEY,0o644);assert.throws(()=>settings(opts),/权限/);chmodSync(CW_KEY,0o600)
  writeFileSync(CW_KEY,other.key);assert.throws(()=>settings(opts),/不匹配/)
  assert.deepEqual(readFileSync(CW_CERT),original.cert)
  writeFileSync(CW_CERT,other.cert);assert.throws(()=>settings(opts),/公钥已更换/)
  renameSync(CW_KEY,join(dir,'saved.pem'));assert.throws(()=>settings(opts),/ENOENT/)
  assert.equal(existsSync(CW_KEY),false)
  renameSync(join(dir,'device-tls'),join(dir,'old'));assert.throws(()=>settings(opts),/身份目录丢失/)
  assert.equal(existsSync(join(dir,'device-tls')),false)
})

test('设备 HTTPS 探针只给非敏感名称；管理端经认证后显示设备叶证书 SPKI 核对码',async t=>{
  const dir=home(t),{tls,renew}=settings(env(dir)),app=hub(dir,tls)
  t.after(()=>{app.ws.close();app.edge.close();app.web.close()})
  for(const s of [app.edge,app.web]){s.listen(0,'127.0.0.1');await once(s,'listening')}
  const url='https://127.0.0.1:'+app.edge.address().port
  const probe=(path='/.well-known/cloudwork',method='GET')=>new Promise((resolve,reject)=>{
    get(url+path,{method,ca:tls.cert,agent:false},res=>{
      const cert=res.socket.getPeerX509Certificate()
      let data='';res.setEncoding('utf8').on('data',chunk=>data+=chunk)
      res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(data),cert:cert.raw}))
    }).on('error',reject)
  })
  const result=await probe();assert.equal(result.status,200)
  assert.deepEqual(result.body,{cloudwork:1,name:'CloudWork'})
  assert.equal((await probe('/server-name')).status,404)
  assert.equal((await probe('/.well-known/cloudwork','POST')).status,404)
  const base='http://127.0.0.1:'+app.web.address().port
  const rename=key=>fetch(base+'/server-name',{method:'POST',headers:{'X-CloudWork':key},body:JSON.stringify({name:'书房'})})
  assert.equal((await rename('invalid')).status,403)
  const pub=execFileSync('openssl',['x509','-inform','DER','-pubkey','-noout'],{input:result.cert})
  const spki=execFileSync('openssl',['pkey','-pubin','-outform','DER'],{input:pub})
  const digest=createHash('sha256').update(spki).digest('hex')
  const expected=digest.slice(0,24).toUpperCase().match(/.{4}/g).join(' ')
  const info=await (await rename(app.admin)).json()
  assert.equal(info.identityCode,expected)
  assert.equal(readFileSync(join(dir,'device-tls.spki'),'utf8'),digest)
  assert.deepEqual((await probe()).body,{cloudwork:1,name:'书房'})
  const page=await (await fetch(base+'/')).text()
  assert.match(page,/服务器核对码/);assert.match(page,/复制核对码/);assert.ok(!page.includes(expected))
  const clock=t.mock.method(Date,'now',()=>Date.parse(new X509Certificate(result.cert).validTo)-86400000)
  renew(app.edge);clock.mock.restore()
  const refreshed=await probe()
  assert.notDeepEqual(refreshed.cert,result.cert);assert.equal(identityCode(refreshed.cert),expected)
})
