import {lstat,realpath,mkdir,readdir,open,link,unlink,rm,utimes} from 'node:fs/promises'
import {isAbsolute,join,dirname,relative,resolve,sep,basename,parse} from 'node:path'
import {createHash} from 'node:crypto'
import {homedir} from 'node:os'

export const maxFileBytes=1024**3,block=256*1024
export const hex=s=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s)
export const hash=s=>createHash('sha256').update(s).digest('hex')
export const transferRoot=(device,dev=false)=>resolve(process.env[device?'CW_DEVICE_FILE_ROOT':'CW_FILE_ROOT']||join(homedir(),'Downloads',dev?'CloudWorkDev':'CloudWork'))
export function validSize(n){return Number.isSafeInteger(n)&&n>=0&&n<=maxFileBytes}
const reserved='.cw-incomplete',expiry=3600000,writing=new Set()
export function fileName(s){
  return typeof s==='string'&&s.length>0&&Buffer.byteLength(s)<=240&&!/[<>:"/\\|?*\x00-\x1f]|[. ]$/u.test(s)&&
    !/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:[. ]|$)/i.test(s)&&!s.toLowerCase().startsWith('.cw-')
}
function local(root,path){
  if(typeof path!=='string'||!path||path.length>2048||/^[/\\]{2}/.test(path)||path.split(/[/\\]/).includes('..'))throw Error('文件路径无效')
  const parts=(isAbsolute(path)?relative(root,path):path).split(/[/\\]/)
  if(!parts.every(fileName)||parts.length>32)throw Error('只能访问文件交换目录内的普通文件')
  return join(root,...parts)
}
async function stat(p){try{return await lstat(p)}catch(e){if(e.code!=='ENOENT')throw e}}
// Check each component before descending or creating a directory. Never follow a junction.
export async function directory(path,create=true){
  const base=parse(path).root
  let p=base
  for(const name of path.slice(base.length).split(sep).filter(Boolean)){
    p=join(p,name)
    if(create)try{await mkdir(p,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
    if(!(await lstat(p)).isDirectory())throw Error('目录包含链接或非目录')
  }
  if(relative(path,await realpath(path)))throw Error('文件目录已更改')
}
async function regular(path,mode){
  const before=await lstat(path)
  if(!before.isFile()||before.nlink!==1||!validSize(before.size))throw Error('仅支持不超过 1 GiB 的普通文件')
  const f=await open(path,mode)
  try{
    const s=await f.stat()
    if(s.dev!==before.dev||s.ino!==before.ino||s.nlink!==1||!s.isFile()||!validSize(s.size))throw Error('文件已改变')
    return {f,size:s.size}
  }catch(e){await f.close();throw e}
}
async function digest(f,size,signal){
  const h=createHash('sha256'),buf=Buffer.allocUnsafe(block)
  for(let i=0;i<size;){
    signal?.throwIfAborted()
    const {bytesRead:n}=await f.read(buf,0,Math.min(block,size-i),i)
    if(!n)throw Error('文件读取不完整')
    h.update(buf.subarray(0,n));i+=n
  }
  signal?.throwIfAborted()
  if((await f.stat()).size!==size)throw Error('文件长度变化')
  return h.digest('hex')
}
export function fileStore(root,{now=Date.now}={}){
  root=resolve(root)
  const cache=join(root,reserved)
  async function source(path,signal){
    const file=local(root,path)
    await directory(dirname(file),false)
    const {f,size}=await regular(file,'r')
    try{
      const sha256=await digest(f,size,signal)
      return {name:basename(file),size,sha256,close:()=>f.close(),async read(offset,length){
        signal?.throwIfAborted()
        if(!validSize(offset)||!Number.isInteger(length)||length<=0||length>block||offset+length>size)throw Error('读取范围无效')
        const buf=Buffer.allocUnsafe(length)
        if((await f.read(buf,0,length,offset)).bytesRead!==length)throw Error('文件读取不完整')
        return buf
      }}
    }catch(e){await f.close();throw e}
  }
  async function sink(path,{size,sha256},owner,signal){
    if(!validSize(size)||!hex(owner)||!hex(sha256))throw Error('文件元数据无效')
    signal?.throwIfAborted()
    const dest=local(root,path),part=join(cache,owner+'-'+hash(JSON.stringify([dest,size,sha256])))
    if(writing.has(part))throw Error('文件正在接收')
    let f,offset=0,closed=false
    writing.add(part)
    async function close(){if(!closed){closed=true;try{await f?.close()}finally{writing.delete(part)}}}
    try{
      await directory(dirname(dest));await directory(cache)
      if(await stat(dest))throw Error('目标已存在，不覆盖')
      if(await stat(part)){
        const saved=await regular(part,'r+');f=saved.f;offset=saved.size
        if(offset>size)throw Error('断点无效')
      }else f=await open(part,'wx+',0o600)
      return {get offset(){return offset},close,async write(pos,buf){
        signal?.throwIfAborted()
        if(closed||pos!==offset||!Buffer.isBuffer(buf)||!buf.length||buf.length>block||offset+buf.length>size)throw Error('文件分块无效')
        if((await f.write(buf,0,buf.length,offset)).bytesWritten!==buf.length)throw Error('文件写入不完整')
        offset+=buf.length
      },async commit(){
        if(closed||offset!==size)throw Error('文件尚未传完')
        if(await digest(f,size,signal)!==sha256){await f.truncate(0);throw Error('文件摘要不一致，断点已重置')}
        await f.sync();await directory(dirname(dest),false);await directory(cache,false)
        const a=await f.stat(),b=await lstat(part)
        if(a.dev!==b.dev||a.ino!==b.ino||a.nlink!==1||!b.isFile()||a.size!==size)throw Error('接收文件已变化')
        await f.close();signal?.throwIfAborted()
        await link(part,dest) // create-if-absent, even when two sessions race
        await unlink(part);await close()
      }}
    }catch(e){await close();throw e}
  }
  async function clean(owner){
    if(!await stat(cache))return
    await directory(cache,false)
    for(const n of await readdir(cache)){
      if(!/^[a-f0-9]{64}-[a-f0-9]{64}$/.test(n)||owner&&!n.startsWith(owner+'-'))continue
      const p=join(cache,n),s=await stat(p)
      if(s?.isFile()&&!writing.has(p)&&(owner||now()-s.mtimeMs>expiry))await unlink(p)
    }
  }
  return {source,sink,discard:owner=>{if(!hex(owner))throw Error('会话无效');return clean(owner)},sweep:()=>clean()}
}

// Only random session directories below the private device data directory are disposable.
export function staging(base){
  const root=join(resolve(base),'upload-cache')
  async function prepare(owner){
    if(!hex(owner))throw Error('会话无效')
    const dir=join(root,owner);await directory(dir);const t=new Date();await utimes(dir,t,t)
    return dir
  }
  async function clean(owner){
    if(!await stat(root))return
    await directory(root,false)
    for(const n of await readdir(root)){
      if(!hex(n)||owner&&n!==owner)continue
      const dir=join(root,n),info=await stat(dir)
      if(info?.isDirectory()&&(owner||Date.now()-info.mtimeMs>expiry))await rm(dir,{recursive:true,force:true})
    }
  }
  return {prepare,sweep:()=>clean(),discard:owner=>{if(!hex(owner))throw Error('会话无效');return clean(owner)}}
}
