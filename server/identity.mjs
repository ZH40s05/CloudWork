import {execFileSync} from 'node:child_process'
import {createHash,createPrivateKey,generateKeyPairSync,randomUUID,X509Certificate} from 'node:crypto'
import {lstatSync,mkdirSync,mkdtempSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'

const windows=process.platform==='win32'
function windowsIdentity(data){
  const program=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  const code=readFileSync(new URL('./identity-win.ps1',import.meta.url),'utf8')
  return execFileSync(program,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(code,'utf16le').toString('base64')],{
    input:JSON.stringify(data),timeout:20000,windowsHide:true,stdio:'pipe',encoding:'utf8'
  })
}

export function prepareHome(path){
  if(!windows)return mkdirSync(path,{recursive:true,mode:0o700})
  try{
    windowsIdentity({action:'protect',folder:resolve(path)})
    if(!lstatSync(path).isDirectory())throw Error()
  }catch{throw Error('无法验证 Windows 服务端数据目录，请指定仅当前用户可访问的独立 CW_HOME 目录。')}
}

function issueLeaf(folder,key,san){
  if(windows){
    const der=createPrivateKey(key).export({type:'pkcs8',format:'der'}).toString('base64')
    const raw=windowsIdentity({action:'issue',der,san})
    return Buffer.from(new X509Certificate(Buffer.from(raw,'base64')).toString())
  }
  // macOS ships LibreSSL; an explicit config works even without -addext.
  const config=['[req]','distinguished_name=subject','[subject]','[leaf]',
    'basicConstraints=critical,CA:FALSE','keyUsage=critical,digitalSignature',
    'extendedKeyUsage=serverAuth','subjectAltName='+san.join(','),''].join('\n')
  const openssl=process.platform==='darwin'?'/usr/bin/openssl':'openssl'
  const file=join(folder,randomUUID()+'.cnf')
  writeFileSync(file,config,{mode:0o600,flag:'wx'})
  try{
    return execFileSync(openssl,['req','-new','-x509','-sha256','-days','365','-config',file,'-extensions','leaf',
      '-key',join(folder,'key.pem'),'-passin','pass:','-subj','/CN=CloudWork'],{stdio:'pipe',timeout:10000})
  }finally{rmSync(file,{force:true})}
}

function digest(cert){
  const spki=cert.publicKey.export({type:'spki',format:'der'})
  return createHash('sha256').update(spki).digest('hex')
}

// Only the comparison code is abbreviated. Clients pin the full SPKI digest.
export function identityCode(pem){
  return digest(new X509Certificate(pem)).slice(0,24).toUpperCase().match(/.{4}/g).join(' ')
}

const renewBefore=30*86400000
export function automaticTLS(home,bind,dns){
  const dir=join(home,'device-tls'),marker=join(home,'device-tls.spki')
  const ip=bind!=='0.0.0.0'&&bind!=='127.0.0.1'?bind:null
  const san=['DNS:localhost','IP:127.0.0.1',...(ip?['IP:'+ip]:[]),...(dns?['DNS:'+dns]:[])]
  function check(cert,key){
    const x=new X509Certificate(cert)
    if(!x.checkPrivateKey(createPrivateKey(key))||!x.verify(x.publicKey)||x.ca)
      throw Error('自动设备证书与私钥不匹配或证书无效，请恢复 device-tls 备份')
    return x
  }
  function issue(folder,key){
    let cert
    try{
      if(san.some(name=>!/^(?:IP|DNS):[a-z0-9.-]+$/i.test(name)))throw Error('设备证书名称无效')
      cert=issueLeaf(folder,key,san)
    }catch{throw Error('自动签发设备证书失败，请检查'+(windows?' Windows PowerShell 5.1 和 .NET Framework 4.8':' OpenSSL / LibreSSL')+' 或指定 CW_CERT 和 CW_KEY')}
    check(cert,key)
    const tmp=join(folder,randomUUID()+'.tmp')
    writeFileSync(tmp,cert,{flag:'wx',mode:0o600,flush:true})
    renameSync(tmp,join(folder,'cert.pem'))
    return cert
  }

  // Publish the initial pair together. Never replace a partial or unreadable identity.
  prepareHome(home)
  const remembered=lstatSync(marker,{throwIfNoEntry:false})
  if(!lstatSync(dir,{throwIfNoEntry:false})){
    if(remembered)throw Error('自动设备身份目录丢失，请恢复 device-tls 备份')
    const stage=mkdtempSync(join(home,'.device-tls-'))
    try{
      const {privateKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'})
      const key=privateKey.export({type:'pkcs8',format:'pem'})
      writeFileSync(join(stage,'key.pem'),key,{flag:'wx',mode:0o600,flush:true})
      issue(stage,key)
      renameSync(stage,dir)
    }catch(e){rmSync(stage,{recursive:true,force:true});throw e}
  }

  function secure(path,directory=false){
    const stat=lstatSync(path)
    if(!(directory?stat.isDirectory():stat.isFile())||(!windows&&((stat.mode&0o077)||stat.uid!==process.getuid())))
      throw Error('自动设备证书目录必须归当前用户所有，目录权限 700、文件权限 600，不能使用符号链接')
    return path
  }
  secure(dir,true)
  const key=readFileSync(secure(join(dir,'key.pem')))
  let cert=readFileSync(secure(join(dir,'cert.pem')))
  const x=check(cert,key)
  if(remembered){
    if(readFileSync(secure(marker),'utf8')!==digest(x))throw Error('自动设备公钥已更换，请恢复 device-tls 备份')
  }else writeFileSync(marker,digest(x),{flag:'wx',mode:0o600,flush:true})
  if(Date.parse(x.validFrom)>Date.now())throw Error('自动设备证书尚未生效，请检查系统时间')
  if(Date.parse(x.validTo)<=Date.now()+renewBefore||(ip&&!x.checkIP(ip))||(dns&&!x.checkHost(dns)))
    cert=issue(dir,key)
  const tls={key,cert}
  function renew(edge){
    if(Date.parse(new X509Certificate(tls.cert).validTo)>Date.now()+renewBefore)return
    // Never adopt a changed key from disk during an in-process renewal.
    if(windows)prepareHome(home)
    secure(dir,true)
    if(!readFileSync(secure(join(dir,'key.pem'))).equals(key))throw Error('自动设备私钥已更换')
    const next=issue(dir,key)
    edge.setSecureContext({key,cert:next})
    tls.cert=next
  }
  return {tls,renew}
}
