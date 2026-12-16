import {randomUUID} from 'node:crypto'
import {createInterface} from 'node:readline'
import {join} from 'node:path'
import {existsSync, readFileSync, rmSync} from 'node:fs'
import {startDevice} from '../../packages/client-core/device.mjs'
import {discover} from '../../packages/client-core/discovery.mjs'
import {latest,newer} from '../../packages/update.mjs'

// Only the parent tray process owns these two anonymous pipes.
export function controller(root,send,{deadline=45000}={}){
  let session, closing=false
  const saved=()=>{
    const file=join(root,'device','device.json')
    return existsSync(file)?JSON.parse(readFileSync(file,'utf8')).url:''
  }
  const status=()=>send({type:'status',state:session?.state||'offline',host:session?.address||''})
  function answer(id,allow){
    const op=session?.pending
    if(!op||op.id!==id) return
    session.pending=null;clearTimeout(op.timer)
    op.resolve(allow===true && session.state==='online' && Date.now()<op.until)
    send({type:'dismiss',id})
  }
  function disconnect(){
    if(session?.pending) answer(session.pending.id,false)
    const old=session;session=null;old?.socket?.terminate();status()
  }
  async function connect({cua,url,invite}){
    if(session) throw Error('请先断开当前设备')
    const s={state:'connecting',address:''};session=s;status()
    try {
      const manual=url?.trim()
      if(!manual || (!saved()&&!invite?.trim())) throw Error('请填写地址和配对码')
      const ui={
        paired(address){
          if(session!==s) return
          s.address=address;s.state='online';status()
        },
        closed(paired){
          if(session!==s) return
          disconnect()
          if(!paired) send({type:'error',text:'连接失败，请检查地址、证书、配对码和已保存的设备身份。'})
        },
        confirm(params){
          if(session!==s||s.state!=='online'||s.pending) return false
          return new Promise(resolve=>{
            const id=randomUUID()
            s.pending={id,resolve,until:Date.now()+deadline,timer:setTimeout(()=>answer(id,false),deadline)}
            send({type:'request',id,host:s.address,tool:params.name,text:JSON.stringify(params.arguments,null,2).replace(/[\p{Cf}]/gu,'?')})
          })
        }
      }
      s.socket=await startDevice({dir:join(root,'device'),manual,cua:cua===true,pairCode:invite?.trim(),ui})
      if(session!==s) s.socket.terminate()
    }catch(e){if(session===s) disconnect();throw e}
  }
  async function command(m){
    if(closing)return
    switch(m.action){
      case 'forget':
        if(session) throw Error('请先断开设备')
        rmSync(join(root,'device','device.json'),{force:true})
        send({type:'forgot'});break
      case 'discover': {
        const url=saved();send({type:'servers',url,urls:url?[url]:await discover()});break
      }
      case 'connect':return connect(m)
      case 'reconnect':{
        const url=saved()
        if(!url) throw Error('请先配对服务器')
        return connect({url,cua:m.cua})
      }
      case 'decision':answer(m.id,m.allow);break
      case 'pause':
        if(session?.state==='online'){session.state='paused';if(session.pending)answer(session.pending.id,false);status()}
        break
      case 'resume':if(session?.state==='paused'){session.state='online';status()}break
      case 'disconnect':disconnect();break
      case 'update':{
        let text
        try{const tag=await latest();text=newer(tag)?'发现新版本 '+tag:'已是最新版本（'+tag+'）。'}
        catch{text='暂时无法查询私有仓库。请登录 GitHub CLI，或到发行页手动查看。'}
        send({type:'update',text});break
      }
      case 'quit':closing=true;disconnect();break
    }
  }
  return {command,status}
}

if(import.meta.main){
  process.env.CW_DRIVER=join(import.meta.dirname,'..','..','driver','cua-driver.exe')
  const send=m=>process.stdout.write(JSON.stringify(m)+'\n')
  const ctl=controller(join(process.env.LOCALAPPDATA,'CloudWork','data'),send)
  const input=createInterface({input:process.stdin,crlfDelay:Infinity})
  input.once('close',()=>{void ctl.command({action:'quit'});setTimeout(()=>process.exit(),1200).unref()})
  ctl.status()
  for await(const line of input){
    try{
      const msg=JSON.parse(line)
      if(['update','discover'].includes(msg.action)){
        void ctl.command(msg).catch(e=>send({type:'error',text:e.message}))
        continue
      }
      await ctl.command(msg);if(msg.action==='quit')break
    }
    catch(e){send({type:'error',text:e.message})}
  }
}
