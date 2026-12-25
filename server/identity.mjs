import {execFileSync} from 'node:child_process'
import {createHash,createPrivateKey,generateKeyPairSync,randomUUID,X509Certificate} from 'node:crypto'
import {lstatSync,mkdirSync,mkdtempSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'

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
      cert=execFileSync('openssl',['req','-new','-x509','-sha256','-days','365','-config','/dev/null',
        '-key',join(folder,'key.pem'),'-passin','pass:','-subj','/CN=CloudWork',
        '-addext','basicConstraints=critical,CA:FALSE','-addext','keyUsage=critical,digitalSignature',
        '-addext','extendedKeyUsage=serverAuth','-addext','subjectAltName='+san.join(',')],
        {stdio:'pipe',timeout:10000})
    }catch{throw Error('自动签发设备证书失败，请检查 OpenSSL 1.1.1+ 或指定 CW_CERT 和 CW_KEY')}
    check(cert,key)
    const tmp=join(folder,randomUUID()+'.tmp')
    writeFileSync(tmp,cert,{flag:'wx',mode:0o600,flush:true})
    renameSync(tmp,join(folder,'cert.pem'))
    return cert
  }

  // Publish the initial pair together. Never replace a partial or unreadable identity.
  mkdirSync(home,{recursive:true,mode:0o700})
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
    if(!(directory?stat.isDirectory():stat.isFile())||(stat.mode&0o077)||stat.uid!==process.getuid())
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
    secure(dir,true)
    if(!readFileSync(secure(join(dir,'key.pem'))).equals(key))throw Error('自动设备私钥已更换')
    const next=issue(dir,key)
    edge.setSecureContext({key,cert:next})
    tls.cert=next
  }
  return {tls,renew}
}
