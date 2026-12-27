import {createHash,randomBytes,randomUUID,scrypt,timingSafeEqual} from 'node:crypto'
import {promisify} from 'node:util'
import {readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'

const minute=60_000,day=1440*minute,pinLifetime=3*minute
const keyLimit=256,pendingLimit=64
const digest=value=>createHash('sha256').update(value).digest('hex')
const derive=promisify(scrypt)
const generated=value=>typeof value==='string'&&/^cw_join_[a-zA-Z0-9_-]{43}$/.test(value)
const validPassword=value=>typeof value==='string'&&value.length>=6&&value.length<=128&&value===value.trim()&&
  value.isWellFormed()&&!/[\x00-\x1f\x7f]/.test(value)
const integer=(n,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(n)&&n>=0&&n<=max
const validPin=pin=>typeof pin==='string'&&/^\d{6}$/.test(pin)
function label(value){
  if(typeof value!=='string'||!value.trim()||value.trim().length>40||/[\x00-\x1f\x7f]/.test(value))
    throw Error('接入密码名称需为 1–40 个字符，不含控制字符')
  return value.trim()
}

function load(file){
  try{
    const records=JSON.parse(readFileSync(file,'utf8'))
    if(!Array.isArray(records)||records.length>keyLimit)throw Error()
    const ids=new Set(),hashes=new Set()
    let salt
    for(const r of records){
      if(typeof r.id!=='string'||!r.id||ids.has(r.id)||typeof r.digest!=='string'||
         !/^[0-9a-f]{64}$/.test(r.digest)||hashes.has(r.digest)||label(r.name)!==r.name||
         !integer(r.createdAt)||!integer(r.expiresAt)||!integer(r.uses)||!integer(r.maxUses)||
         typeof r.enabled!=='boolean')throw Error()
      if(r.salt!==undefined){
        if(typeof r.salt!=='string'||!/^[0-9a-f]{32}$/.test(r.salt)||salt&&r.salt!==salt)throw Error()
        salt=r.salt
      }
      ids.add(r.id);hashes.add(r.digest)
    }
    return records
  }catch(e){
    if(e.code==='ENOENT')return []
    throw Error('无法读取接入密码配置，请检查文件和权限')
  }
}

// One owner per hub. Never put enrollment secrets or assistance requests in device records.
export function enrollment(dir,now=Date.now){
  const file=join(dir,'enrollment.json')
  let records=load(file),closed=false
  const attempts=new Map(),pending=new Map(),reserved=new Map()
  function save(next){
    const tmp=file+'.'+randomUUID()
    try{
      writeFileSync(tmp,JSON.stringify(next),{flag:'wx',mode:0o600,flush:true})
      renameSync(tmp,file)
      records=next
    }catch(e){
      if(e.code!=='EEXIST')try{unlinkSync(tmp)}catch{}
      throw Error('无法保存接入密码配置，请检查磁盘和目录权限')
    }
  }
  function ensureOpen(){if(closed)throw Error('接入服务已关闭')}
  // Clients submit only a password, not a key name. One random salt per registry lets
  // us look up a custom password with a single bounded scrypt operation, not one per key.
  const salt=records.find(r=>r.salt)?.salt??randomBytes(16).toString('hex')
  let deriving=0
  async function customDigest(value){
    if(deriving>=2)throw Error('请求过多，请稍后再试')
    deriving++
    try{return (await derive(value,salt,32,{N:32768,r:8,p:1,maxmem:64*1024*1024})).toString('hex')}
    finally{deriving--}
  }
  function keys(data,devices=[],valid=()=>true){
    ensureOpen()
    if(!data||typeof data!=='object'||Array.isArray(data))throw Error('接入密码请求无效')
    const counts=new Map()
    for(const d of devices)if(d.enrollmentId)counts.set(d.enrollmentId,(counts.get(d.enrollmentId)??0)+1)
    const view=({id,name,createdAt,expiresAt,maxUses,uses,enabled})=>
      ({id,name,createdAt,expiresAt,maxUses,uses,enabled,devices:counts.get(id)??0})
    if(!Object.keys(data).length)return records.map(view)
    const {action,id,days=0,maxUses=0}=data
    if(action==='create'){
      if(records.length>=keyLimit)throw Error('接入密码数量已达上限，请先撤销不再使用的密码')
      if(!integer(days,3650)||!integer(maxUses,1_000_000))throw Error('有效天数或使用次数无效')
      const name=label(data.name),custom=data.password!==undefined&&data.password!==''
      function issue(password,hash){
        ensureOpen()
        if(!valid())throw Error('登录已失效')
        if(records.length>=keyLimit)throw Error('接入密码数量已达上限，请先撤销不再使用的密码')
        if(records.some(r=>r.digest===hash))throw Error('接入密码已存在，请换一个')
        const createdAt=now()
        const entry={id:randomUUID(),name,digest:hash,...custom?{salt}:{},createdAt,
          expiresAt:days?createdAt+days*day:0,maxUses,uses:0,enabled:true}
        save([...records,entry])
        return {password,key:view(entry)}
      }
      if(custom){
        if(!validPassword(data.password))throw Error('密码需为 6–128 个字符，首尾不能有空白')
        if(generated(data.password))throw Error('请勿使用系统生成的密码格式')
        return customDigest(data.password).then(hash=>issue(data.password,hash))
      }
      const password='cw_join_'+randomBytes(32).toString('base64url')
      return issue(password,digest(password))
    }
    const entry=records.find(r=>r.id===id)
    if(!entry)throw Error('接入密码不存在或已撤销')
    if(action==='revoke')save(records.filter(r=>r!==entry))
    else {
      let patch
      if(action==='rename')patch={name:label(data.name)}
      else if(action==='enable'||action==='disable')patch={enabled:action==='enable'}
      else throw Error('接入密码操作无效')
      save(records.map(r=>r===entry?{...r,...patch}:r))
    }
    return {ok:true}
  }

  function sweep(){
    const t=now()
    for(const [key,row] of attempts)if(row.until<=t)attempts.delete(key)
    for(const [code,until] of reserved)if(until<=t)reserved.delete(code)
    for(const row of pending.values())if(row.expiresAt<=t)row.timeout()
  }
  const cleanup=setInterval(sweep,minute).unref()
  function limit(key,max){
    const t=now()
    let row=attempts.get(key)
    if(!row||row.until<=t){
      if(attempts.size>=2048){sweep();if(attempts.size>=2048)throw Error('请求过多，请稍后再试')}
      attempts.set(key,row={count:0,until:t+minute})
    }
    if(++row.count>max)throw Error('尝试次数过多，请稍后再试')
    return row
  }
  function consume(password,ip,valid=()=>true){
    ensureOpen()
    limit('join:'+ip,120)
    const failures=limit('bad:'+ip,8)
    if(generated(password))return commit(digest(password),false)
    if(validPassword(password)&&records.some(r=>r.salt))return customDigest(password).then(hash=>commit(hash,true))
    throw Error('接入密码无效、已停用、已过期或已达使用上限')
    function commit(hash,custom){
      ensureOpen()
      if(!valid())throw Error('连接已改变，请重新配对')
      const candidate=Buffer.from(hash,'hex')
      const entry=records.find(r=>!!r.salt===custom&&timingSafeEqual(Buffer.from(r.digest,'hex'),candidate))
      if(!entry?.enabled||(entry.expiresAt&&entry.expiresAt<=now())||(entry.maxUses&&entry.uses>=entry.maxUses))
        throw Error('接入密码无效、已停用、已过期或已达使用上限')
      failures.count--
      // Commit the use before granting enrollment. A failed disk write cannot grant a device.
      save(records.map(r=>r===entry?{...r,uses:r.uses+1}:r))
      return {id:entry.id,name:entry.name}
    }
  }
  function wait(pin,ip,approve,expire){
    ensureOpen()
    limit('wait:'+ip,12)
    if(!validPin(pin)||typeof approve!=='function'||typeof expire!=='function')throw Error('协助请求无效')
    sweep()
    const code=digest(pin)
    if(pending.has(code)||reserved.has(code))throw Error('协助码冲突，请重新生成')
    if(pending.size>=pendingLimit||reserved.size>=1024||[...pending.values()].filter(r=>r.ip===ip).length>=8)
      throw Error('等待协助的设备过多，请稍后再试')
    const expiresAt=now()+pinLifetime
    function cancel(){
      if(pending.get(code)!==row)return false
      pending.delete(code);clearTimeout(row.timer)
      return true
    }
    function finish(){
      try{expire()}catch{ /* A closed connection must not block other expirations. */ }
    }
    function timeout(){if(cancel())finish()}
    const row={ip,expiresAt,approve,cancel,timeout,finish,timer:setTimeout(timeout,pinLifetime).unref()}
    // A delayed approval of a disconnected request must not pair a different device.
    reserved.set(code,expiresAt)
    pending.set(code,row)
    return {cancel,expiresAt}
  }
  function approve(pin){
    ensureOpen()
    const failures=limit('approval',8)
    sweep()
    const row=validPin(pin)&&pending.get(digest(pin))
    if(!row)throw Error('协助码无效、已使用或已过期')
    failures.count--
    row.cancel()
    try{return row.approve()}catch{row.finish();throw Error('协助连接已失效，请重新申请')}
  }
  function close(){
    closed=true;clearInterval(cleanup)
    for(const row of pending.values())row.timeout()
    attempts.clear();reserved.clear()
  }
  return {keys,consume,wait,approve,close}
}
