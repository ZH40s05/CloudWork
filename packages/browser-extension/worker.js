'use strict'
importScripts('channel.js','page.js')
const groupName=CW_HOST.endsWith('_dev')?'CloudWork Dev':'CloudWork'
const grants=new Map(),attached=new Set()
const idle=new Map()
// A site popup is not a grant. Keep no URL or title for unshared children.
const children=new Map()
let port,enabled=false,epoch=0,queue=Promise.resolve(),profileLabel=''
const initial=chrome.storage.session.get('tabs').then(({tabs})=>{for(const [tab,group] of tabs||[])grants.set(tab,group)})
function save(){return chrome.storage.session.set({tabs:[...grants]})}
function badge(tabId){
  const shared=tabId&&grants.has(tabId),label=shared?'撤回当前网页':'共享当前网页'
  const where=tabId?{tabId}:{}
  void chrome.action.setBadgeText({...where,text:shared?'ON':enabled?'●':''}).catch(()=>{})
  void chrome.action.setBadgeBackgroundColor({...where,color:enabled?'#11664b':'#697286'}).catch(()=>{})
  void chrome.action.setTitle({...where,title:groupName+profileLabel+' · '+(enabled?label:'未连接或已暂停')}).catch(()=>{})
}
function detach(tabId){
  clearTimeout(idle.get(tabId));idle.delete(tabId)
  if(!attached.delete(tabId))return
  return chrome.debugger.detach({tabId}).catch(()=>{})
}
function state(active){
  if(active!==enabled)epoch++
  enabled=active
  if(!active){children.clear();for(const id of attached)void detach(id)}
  badge();for(const id of grants.keys())badge(id)
}
function forget(id){
  children.delete(id)
  for(const [child,parent] of children)if(parent===id)children.delete(child)
  if(!grants.delete(id))return
  void detach(id);badge(id);void save()
}
function web(url){
  try{const u=new URL(url);return ['http:','https:'].includes(u.protocol)&&!u.username&&!u.password}catch{return false}
}
async function member(id){
  const group=grants.get(id)
  if(group===undefined)throw Error('仅能使用 CloudWork 共享组中的标签')
  const t=await chrome.tabs.get(id).catch(()=>null)
  if(!t||t.incognito||group!==t.groupId||grants.get(id)!==group){forget(id);throw Error('该标签已撤回或关闭')}
  return t
}
function info(t){return {tab:t.id,title:(t.title||'').slice(0,256),url:(t.url||'').slice(0,2048),active:t.active,status:t.status,
  unsharedChild:[...children.values()].includes(t.id)||undefined}}
async function share(t,check=()=>{}){
  if(t.incognito||!web(t.pendingUrl||t.url))throw Error('仅支持普通 HTTP(S) 页面')
  let groupId
  for(const [id,g] of grants){
    const other=await member(id).catch(()=>null)
    if(other?.windowId===t.windowId){groupId=g;break}
  }
  // Group membership alone is not consent: keep an explicit per-tab grant as well.
  check()
  const group=await chrome.tabs.group({tabIds:[t.id],...groupId===undefined?{}:{groupId}})
  if(groupId===undefined)await chrome.tabGroups.update(group,{title:groupName,color:'blue'})
  const fresh=await chrome.tabs.get(t.id);check()
  if(fresh.incognito||fresh.groupId!==group||!web(fresh.pendingUrl||fresh.url))throw Error('标签分组或地址已改变，未授权')
  children.delete(t.id)
  grants.set(t.id,group);badge(t.id);await save()
}
async function release(id){forget(id);await chrome.tabs.ungroup(id).catch(()=>{})}
chrome.tabs.onCreated.addListener(t=>{
  if(enabled&&!t.incognito&&grants.has(t.openerTabId))children.set(t.id,t.openerTabId)
})
chrome.tabs.onReplaced.addListener((_,old)=>void initial.then(()=>forget(old)))
chrome.tabs.onRemoved.addListener(id=>void initial.then(()=>forget(id)))
chrome.debugger.onDetach.addListener(({tabId},reason)=>{
  attached.delete(tabId);clearTimeout(idle.get(tabId));idle.delete(tabId)
  if(reason==='canceled_by_user'&&grants.has(tabId))void release(tabId)
})
chrome.tabs.onUpdated.addListener((id,change,t)=>{
  if(change.groupId!==undefined||change.url!==undefined)void initial.then(()=>{
    if(!grants.has(id))return
    if(change.groupId!==undefined&&grants.get(id)!==t.groupId||change.url&&!web(change.url))forget(id)
  })
})
chrome.action.onClicked.addListener(async t=>{
  await initial
  if(grants.has(t.id))return release(t.id)
  if(!enabled){connect();return}
  try{await share(t)}catch{void chrome.action.setTitle({tabId:t.id,title:'仅支持普通网页'})}
})
function connect(){
  if(port)return
  const p=port=chrome.runtime.connectNative(CW_HOST)
  p.onDisconnect.addListener(()=>{
    void chrome.runtime.lastError
    if(port===p){port=null;state(false)}
  })
  p.onMessage.addListener(m=>{
    if(p!==port)return
    if(m.type==='state'){state(m.enabled===true);return}
    if(m.type!=='call'||!enabled)return
    const current=epoch
    queue=queue.then(async()=>{
      const check=()=>{if(!enabled||port!==p||epoch!==current)throw Error('会话已撤回')}
      let result
      try{await initial;check();result=await execute(m.name,m.arguments,check)}
      catch(e){result={isError:true,content:[{type:'text',text:String(e.message||'网页操作中断').slice(0,512)}]}}
      if(p===port&&epoch===current)p.postMessage({type:'reply',id:m.id,result})
    }).catch(()=>{})
  })
  void chrome.storage.local.get('profile').then(async({profile})=>{
    if(!profile){profile=crypto.randomUUID();await chrome.storage.local.set({profile})}
    if(port===p){profileLabel=' · '+profile.slice(0,8);badge();p.postMessage({type:'hello',v:1,profile,actionsV:2,flowV:1})}
  }).catch(()=>p.disconnect())
}
chrome.runtime.onStartup.addListener(connect)
chrome.runtime.onInstalled.addListener(connect)
chrome.alarms.onAlarm.addListener(a=>{if(a.name==='link')connect()})
void chrome.alarms.create('link',{periodInMinutes:0.5})
connect()

const text=value=>({type:'text',text:JSON.stringify(value)})
const output=value=>({content:[text(value)]})
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))
async function settled(id,check){
  for(let i=0;i<65;i++){
    check();const t=await member(id)
    if(!t.pendingUrl&&t.status==='complete')return info(t)
    await delay(120)
  }
  return info(await member(id))
}
async function openShared(url,active,check,source){
  if(!web(url))throw Error('仅支持普通 HTTP(S) 地址')
  const win=source?{windowId:(await member(source)).windowId}:{}
  const valid=()=>{check();if(source&&!grants.has(source))throw Error('原标签已撤回')}
  valid()
  const t=await chrome.tabs.create({url,active,...win});valid()
  await share(t,valid)
  return t.id
}
async function tabs({action,tab:id,url,active=true},check){
  if(action==='list'){
    const tabs=[]
    for(const key of grants.keys()){const t=await member(key).catch(()=>null);if(t)tabs.push(info(t))}
    return output(tabs.length?{tabs}:{tabs,hint:'共享列表为空不代表未登录。已知网址时先用 browser_tabs open（active:false）在当前浏览器配置中新开共享页，可复用已有登录态，不必切换桌面。',next:{action:'open',active:false}})
  }
  if(action==='open')return output(await settled(await openShared(url,active,check),check))
  await member(id);check()
  switch(action){
    case 'close':await chrome.tabs.remove(id);forget(id);return output({closed:id})
    case 'release':await release(id);return output({released:id})
    case 'activate':await chrome.tabs.update(id,{active:true});break
    case 'back':await chrome.tabs.goBack(id);break
    case 'forward':await chrome.tabs.goForward(id);break
    case 'reload':await chrome.tabs.reload(id);break
    case 'navigate':if(!web(url))throw Error('仅支持普通 HTTP(S) 地址');await chrome.tabs.update(id,{url});break
    default:throw Error('未知标签操作')
  }
  await delay(100);return output(await settled(id,check))
}
async function execute(name,a,check){
  if(name==='browser_tabs')return tabs(a,check)
  const id=a.tab,target={tabId:id}
  async function guard(wait=false){
    let t=await member(id);check()
    for(let i=0;wait&&t.pendingUrl&&web(t.pendingUrl)&&i<25;i++){
      await delay(80);t=await member(id);check()
    }
    if(!web(t.url)||t.pendingUrl)throw Error('当前网页暂不可操作')
  }
  await guard(true)
  // References live in this tab's isolated execution world; detaching destroys it.
  clearTimeout(idle.get(id))
  if(!attached.has(id)){await chrome.debugger.attach(target,'1.3');attached.add(id)}
  try{
    // Never accept method names, scripts, targets or CDP parameters over the wire.
    const send=async(method,args={})=>{await guard(method==='Page.getFrameTree');return chrome.debugger.sendCommand(target,method,args)}
    const result=await pageCommand(name,a,send,url=>openShared(url,false,check,id))
    await member(id);check()
    if(name==='browser_act'&&[...children.values()].includes(id)){
      const receipt=JSON.parse(result.content[0].text)
      result.content[0]=text({...receipt,unsharedChild:true,hint:'检测到未共享的新标签。如需接管，请用户在新页点击扩展图标。'})
    }
    return result
  }finally{
    if(attached.has(id)){
      if(!enabled||!grants.has(id))await detach(id)
      else idle.set(id,setTimeout(()=>void detach(id),120000))
    }
  }
}
