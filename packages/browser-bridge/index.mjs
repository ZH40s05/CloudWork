import {randomBytes,randomUUID} from 'node:crypto'
import {createServer} from 'node:net'
import {existsSync,readFileSync,unlinkSync} from 'node:fs'
import {join} from 'node:path'
import {packet,packets} from './native.mjs'
import {atomic,locations,browserInfo,validTarget,prepare,unregister,openLocal} from './install.mjs'
import {validBrowser,needsBrowserV2,needsBrowserFlow,validUpload} from '../protocol/browser.mjs'

// One client, one browser family and one explicitly selected profile. A disconnect never
// falls over to a different profile (even if it is the only other one still connected).
export function createBrowserBridge({root,dev=false,onChange=()=>{}}){
  const file=join(root,'browser','settings.json')
  let target='',enabled=false,selected='',server,location,active=false,closed=false,issue=''
  let pending,opening=Promise.resolve()
  const clients=new Set(),peers=new Map()
  const current=()=>enabled&&peers.get(selected)
  const status=()=>({type:'browser',target,enabled,selected,ready:!!current(),error:issue,
    actionsV:current()?.actionsV,
    flowV:current()?.flowV,
    profiles:Array.from(peers.keys(),id=>({id,name:browserInfo(target).label+' · '+id.slice(0,8)})),
    path:location?.extension||'',help:browserInfo(target).help})
  function emit(){if(!closed)onChange(status())}
  function save(){atomic(file,JSON.stringify({target,selected,enabled}))}
  function interrupt(){pending?.finish(null)}
  function announce(){
    for(const p of peers.values())p.write(packet({type:'state',enabled:active&&current()===p}))
  }
  function activate(allow){
    if(active===allow)return
    active=allow;if(!active)interrupt();announce()
  }
  function attach(socket,token){
    if(clients.size>=12)return socket.destroy()
    clients.add(socket)
    let profile,verified=false
    const timer=setTimeout(()=>socket.destroy(),6000).unref()
    socket.once('error',()=>socket.destroy())
    socket.once('close',()=>{
      clearTimeout(timer);clients.delete(socket)
      if(!profile||peers.get(profile)!==socket)return
      peers.delete(profile);if(selected===profile)interrupt();emit()
    })
    socket.pipe(packets()).on('error',()=>socket.destroy()).on('data',m=>{
      if(socket.destroyed||closed||!clients.has(socket))return
      if(!verified){if(m.token!==token)return socket.destroy();verified=true;return}
      if(!profile){
        if(m.type!=='hello'||m.v!==1||typeof m.profile!=='string'||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(m.profile)||peers.has(m.profile))return socket.destroy()
        clearTimeout(timer);profile=m.profile;socket.actionsV=m.actionsV===2?2:1;socket.flowV=m.flowV===1?1:undefined;peers.set(profile,socket)
        if(!selected){
          selected=profile
          try{save()}catch{selected='';issue='无法保存浏览器配置，请检查目录权限'}
        }
        announce();emit();return
      }
      if(m.type!=='reply'||pending?.socket!==socket||pending.id!==m.id)return
      const {content,isError}=m.result||{}
      if(!Array.isArray(content)||!content.length||!content.every(v=>v?.type==='text'?typeof v.text==='string':
        v?.type==='image'&&v.mimeType==='image/jpeg'&&typeof v.data==='string'))return socket.destroy()
      pending.finish({content,isError:!!isError})
    })
  }
  function stop(){
    activate(false);interrupt()
    for(const s of clients)s.destroy()
    clients.clear();peers.clear();server?.close();server=undefined
    if(location){try{unlinkSync(join(location.dir,'session.json'))}catch{}}
  }
  async function start(register){
    location=locations(root,target,dev)
    const origin=prepare(location,dev,register)
    const name='cloudwork-'+randomUUID(),token=randomBytes(32).toString('hex')
    const endpoint=process.platform==='win32'?"\\\\.\\pipe\\"+name:'/tmp/'+name+'.sock'
    const s=server=createServer(socket=>attach(socket,token))
    await new Promise((ok,fail)=>{s.once('error',fail);s.listen(endpoint,()=>{s.off('error',fail);ok()})})
    s.unref();s.on('error',()=>{if(server===s){stop();issue='浏览器本机通道已中断，请重新准备';emit()}})
    if(closed||server!==s)return s.close()
    atomic(join(location.dir,'session.json'),JSON.stringify({origin,endpoint,token}))
  }
  if(existsSync(file)){
    try{
      const saved=JSON.parse(readFileSync(file))
      if(validTarget(saved.target)){
        target=saved.target;enabled=saved.enabled===true;selected=saved.selected||''
        opening=start(false).then(emit).catch(()=>{stop();issue='本机连接启动失败，请重新准备';emit()})
      }
    }catch{issue='浏览器设置损坏，已停止共享'}
  }
  async function command(m){
    await opening;if(closed)return
    if(m.op==='status')return emit()
    issue=''
    try{
      if(m.op==='install'||m.op==='remove'){
        if(m.op==='install'&&!validTarget(m.target))throw Error('请选择浏览器')
        stop();enabled=false;emit()
        if(location&&(m.op==='remove'||target!==m.target))unregister(location)
        if(target!==m.target)selected=''
        target=m.op==='install'?m.target:'';location=undefined;save()
        if(target){opening=start(true);try{await opening}finally{opening=Promise.resolve()}}
      }else if(!target)throw Error('请先准备浏览器扩展')
      else if(m.op==='open'||m.op==='reveal')await openLocal(target,m.op==='reveal'?location.extension:null)
      else if(m.op==='profile'&&peers.has(m.id)){
        const previous=enabled;enabled=false;activate(false);emit()
        selected=m.id;enabled=previous;save()
      }else if(m.op==='enable'&&typeof m.value==='boolean'){
        enabled=m.value;if(!enabled)activate(false);save()
      }else throw Error('当前浏览器或配置不可用')
    }catch(e){
      if(!['open','reveal'].includes(m.op)){enabled=false;activate(false)}
      issue=/^[一-龥]/.test(e.message)?e.message:'无法完成操作，请核对浏览器和目录权限'
    }
    announce();emit()
  }
  async function callTool({name,arguments:args},{signal}={}){
    const socket=current()
    const internal=name==='upload_prepare'||name==='upload_commit'
    const valid=internal?typeof args.ticket==='string'&&Number.isSafeInteger(args.tab)&&args.tab>0&&
      Array.isArray(args.files)&&args.files.length>0&&args.files.length<=8&&args.files.every(f=>typeof f==='string'&&!!f)&&
      (name==='upload_prepare'?validUpload(Object.fromEntries(Object.entries(args).filter(([k])=>k!=='ticket'))):
        args.sizes?.length===args.files.length&&args.sizes.every(Number.isSafeInteger)):validBrowser(name,args)
    if(!active||!socket||pending||signal?.aborted||!valid)throw Error('浏览器未就绪')
    if(socket.flowV!==1&&(internal||needsBrowserFlow(name,args)))throw Error('请重新加载浏览器扩展，尚未执行')
    if(socket.actionsV!==2&&needsBrowserV2(name,args))throw Error('请重新加载浏览器扩展，尚未执行')
    const id=randomUUID(),data=packet({type:'call',id,name,arguments:args})
    if(data.length>256*1024)throw Error('浏览器请求过大')
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>socket.destroy(),35000).unref()
      const abort=()=>{interrupt();if(active){socket.write(packet({type:'state',enabled:false}));announce()}}
      pending={socket,id,finish(result){
        clearTimeout(timer);signal?.removeEventListener('abort',abort);pending=null
        if(result)resolve(result);else reject(Error('浏览器操作中断，可能已执行，请勿重放'))
      }}
      signal?.addEventListener('abort',abort,{once:true});socket.write(data)
    })
  }
  return {status,command,activate,callTool,close(){closed=true;stop()}}
}
