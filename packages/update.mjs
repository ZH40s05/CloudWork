import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'

const repo='ZH40s05/CloudWork'
const page='https://github.com/'+repo+'/releases'
const endpoint='/repos/'+repo+'/releases/latest'
export const current=JSON.parse(readFileSync(new URL('../package.json',import.meta.url))).version
// Device reports never include a v prefix, padding or a development label.
export const clientVersion=x=>typeof x==='string'&&/^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/.test(x)?x:null
const version=v=>{
  if(typeof v!=='string'||!/^v?\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(v)) throw Error('无效发行版本')
  return v.replace(/^v/,'').split('.').map(Number)
}
export function newer(tag,installed=current){
  const next=version(tag), prev=version(installed)
  for(let i=0;i<3;i++) if(next[i]!==prev[i]) return next[i]>prev[i]
  return false
}

export async function stableRelease(request=fetch){
  const res=await request('https://api.github.com'+endpoint,{redirect:'error',signal:AbortSignal.timeout(9000),
    headers:{Accept:'application/vnd.github+json','User-Agent':'CloudWork/'+current}})
  if(!res.ok)throw Error('GitHub '+res.status)
  const release=await res.json()
  if(release.draft||release.prerelease)throw Error('不是稳定发行版')
  version(release.tag_name)
  return release
}

export async function latest(request=fetch){return (await stableRelease(request)).tag_name}

// Trust the digest from the official GitHub API, not a checksum adjacent to the download.
export const validWindowsPayload=a=>Number.isSafeInteger(a?.size)&&a.size>0&&a.size<=200*1024*1024&&
  typeof a.digest==='string'&&/^sha256:[0-9a-f]{64}$/.test(a.digest)
export function windowsAsset(release){
  const tag=release.tag_name
  if(typeof tag!=='string'||!tag.startsWith('v')||!clientVersion(tag.slice(1))||release.draft||release.prerelease)throw Error('不是有效的正式发行')
  const name=`CloudWork-Client-${tag.replace(/^v/,'')}-win-x64.exe`
  const asset=release.assets?.find(a=>a.name===name)
  const url=`https://github.com/${repo}/releases/download/${tag}/${name}`
  if(asset?.browser_download_url!==url||asset.state!=='uploaded'||!validWindowsPayload(asset))throw Error('缺少可信安装包')
  return asset
}

export async function windowsInstaller(release,request=fetch,cancel,installed=current){
  if(!clientVersion(installed)||!newer(release.tag_name,installed))throw Error('不是新版正式发行')
  const asset=windowsAsset(release)
  const timeout=AbortSignal.timeout(300000)
  const options={signal:cancel?AbortSignal.any([timeout,cancel]):timeout,redirect:'manual'}
  let res=await request(asset.browser_download_url,options)
  if(res.status===302){
    const next=new URL(res.headers.get('location'))
    await res.body?.cancel()
    if(next.origin!=='https://release-assets.githubusercontent.com'||next.username||next.password)throw Error('下载来源异常')
    res=await request(next,{...options,redirect:'error'})
  }
  if(res.status!==200||!res.body)throw Error('安装包下载失败')
  const chunks=[],hash=createHash('sha256')
  let size=0
  for await(const chunk of res.body){
    size+=chunk.length
    if(size>asset.size)throw Error('安装包超长')
    hash.update(chunk);chunks.push(chunk)
  }
  if(size!==asset.size||'sha256:'+hash.digest('hex')!==asset.digest)throw Error('安装包校验失败')
  return Buffer.concat(chunks)
}


export function updateMessage(tag,installed=current){
  if(newer(tag,installed))return `发现新版本 ${tag}（当前 ${installed}）`
  if(newer(installed,tag))return `当前 ${installed} 高于最新正式版 ${tag}。`
  return `已是最新正式版（${tag}）。`
}

if(import.meta.main){
  try{console.log(updateMessage(await latest()))}
  catch{console.error('无法确认最新版本，请检查网络或稍后重试。');process.exitCode=1}
  console.log(page)
}
