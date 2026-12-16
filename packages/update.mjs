import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {readFileSync} from 'node:fs'

const repo='ZH40s05/CloudWork'
const page='https://github.com/'+repo+'/releases'
const endpoint='/repos/'+repo+'/releases/latest'
const current=JSON.parse(readFileSync(new URL('../package.json',import.meta.url))).version
const version=v=>{
  if(typeof v!=='string'||!/^v?\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(v)) throw Error('无效发行版本')
  return v.replace(/^v/,'').split('.').map(Number)
}
export function newer(tag,installed=current){
  const next=version(tag), prev=version(installed)
  for(let i=0;i<3;i++) if(next[i]!==prev[i]) return next[i]>prev[i]
  return false
}

export async function latest(token=process.env.CW_GITHUB_TOKEN,request=fetch,run=promisify(execFile)){
  if(token){
    const res=await request('https://api.github.com'+endpoint,{redirect:'error',signal:AbortSignal.timeout(9000),
      headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json'}})
    if(!res.ok) throw Error('GitHub '+res.status)
    return (await res.json()).tag_name
  }
  const {stdout}=await run('gh',['api','--hostname','github.com',endpoint,'--jq','.tag_name'],
    {timeout:10000,windowsHide:true,maxBuffer:4096})
  return stdout.trim()
}

if(import.meta.main){
  console.log('CloudWork '+current)
  try {
    const tag=await latest()
    console.log(newer(tag)?'发现新版本 '+tag+'，请核对发布页后手动安装。':'当前版本已是最新或更高。')
  }catch{
    console.log('无法确认最新版本。私有仓库需要已登录的 GitHub CLI 或只读 CW_GITHUB_TOKEN；也可用浏览器登录后查看。')
  }
  console.log(page)
}
