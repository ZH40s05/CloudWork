import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import {clientUpdates} from './server/client-update.mjs'

const html=readFileSync(new URL('./server/index.html',import.meta.url),'utf8')
function part(start,end){
  const i=html.indexOf(start),j=html.indexOf(end,i+start.length)
  assert.ok(i>=0&&j>i,start)
  return html.slice(i,j)
}
const metrics=readFileSync(new URL('./server/metrics.js',import.meta.url),'utf8')
const source=[metrics,part('async function api(','const paths='),part('function btn(',"el('#logout').onclick"),
  part('// Dialog content','function secret('),part('const updateStages=',"let selected=''"),
  part('const available=n=>','function resetFleet('),'({summarize,deviceCard,hostButton,fillHost,announceUpgrades})'].join('\n;\n')
const host={id:'dev-1',name:'<img src=x onerror=alert(1)>',health:{version:'1.9.8'},online:true,
  capabilities:['ssh'],access:{master:true,ssh:true},updateMode:'native'}
const plan={id:host.id,name:host.name,from:host.health.version,target:'1.10.0',mode:'native',confirmation:'private-ticket',reason:null}
const req={action:'preview',id:host.id}

// The panel runs in isolation: no live manager, GitHub lookup or installation.
function element(tag='div'){
  return {tag,children:[],dataset:{},style:{setProperty(){}},classList:{add(){},toggle(){}},
    get firstChild(){return this.children[0]},get lastChild(){return this.children.at(-1)},
    get childElementCount(){return this.children.length},set innerHTML(_){assert.fail('HTML insertion')},
    append(...items){this.children.push(...items)},replaceChildren(...items){this.children=items},
    focus(){},setAttribute(key,value){this[key]=value},
    querySelector(name){for(const child of this.children){
      const match=child.tag===name||'.'+child.className===name?child:child.querySelector?.(name)
      if(match)return match
    }}
  }
}
const text=e=>typeof e==='string'?e:[e.textContent,...e.children.map(text)].join(' ')
const find=(el,label)=>el?.tag==='button'&&el.textContent===label?el:el?.children?.map(c=>find(c,label)).find(Boolean)
function panel(reply,change={}){
  const nodes={},el=s=>nodes[s]??=element(),calls=[]
  const dialog=el('dialog'),form=el('form'),submit=el('#submit'),cancel=el('#cancel')
  const devices=[{...host,...change}]
  let now=1000,expire,clear,refreshes=0,card
  dialog.showModal=()=>{assert.ok(!dialog.open);dialog.open=true}
  dialog.addEventListener=(_,fn)=>{clear=fn}
  dialog.close=()=>{dialog.open=false;dialog.onclose();clear?.()}
  const page=runInNewContext(source,{el,dialog,form,notice:el('#notice'),remote:false,admin:'test',
    document:{createElement:element},icon:element,queueMicrotask,Date:class extends Date{static now(){return now}},
    FormData:class extends Array{},setTimeout(fn){expire=fn},clearTimeout(){expire=null},AbortSignal,
    view:'devices',selected:host.id,tab:'overview',devices,saving:false,synced:now,syncText(){},
    renderDetail(){card.showUpdate(devices[0])},refresh(){refreshes++},
    async fetch(path,{method,body,headers,redirect,signal}){
      assert.equal(path,change.dev?'/dev-access':'/client-update');assert.equal(method,'POST');assert.equal(redirect,'error')
      assert.equal(headers['X-CloudWork'],'test');assert.ok(signal)
      const data=JSON.parse(body);calls.push(data)
      const result=await reply?.(data)??(data.action==='preview'?plan:{ok:true})
      return {ok:!result.error,status:result.error?409:200,json:async()=>result}
    }
  })
  card=page.deviceCard(devices[0]);const button=find(card,'远程升级')
  return {...page,el,button,card,dialog,submit,calls,close:()=>cancel.onclick(),refreshes:()=>refreshes,
    preview:()=>button.onclick(),update:extra=>{
      const row={...devices[0],...extra};page.announceUpgrades(devices,[row]);devices[0]=row;card.showUpdate(row)
    },
    content:()=>text(el('#fields'))+' '+text(el('dialog output')),expire:()=>expire(),age:ms=>now+=ms,
    confirm:()=>form.onsubmit({preventDefault(){}})}
}

test('点击后预览原生和兼容升级，确认设备、版本及重启动作',async()=>{
  for(const mode of ['native','legacy']){
    const p=panel(()=>({...plan,mode}),{updateMode:mode})
    assert.deepEqual(p.calls,[]);assert.equal(p.button.disabled,false)
    await p.preview();assert.deepEqual(p.calls,[req]);assert.ok(p.dialog.open&&!p.submit.hidden)
    assert.equal(p.el('#heading').textContent,'远程升级客户端')
    assert.equal(p.submit.textContent,'确认远程升级');assert.doesNotMatch(p.button.title,/静默/)
    assert.equal(p.el('#fields').querySelector('bdi').textContent,host.name)
    for(const expected of ['设备 ID：'+host.id,'v1.9.8 → v1.10.0',mode==='legacy'?'SSH':'安装后',
      '重启客户端'])assert.ok(p.content().includes(expected),expected)
    assert.ok(!p.content().includes(plan.confirmation));p.close();assert.deepEqual(p.calls,[req])
  }
})

test('不符合升级条件只禁用升级按钮，离线、临时协助和演示设备均不请求',async()=>{
  for(const [changes,hint] of [[{online:false},'上线'],[{paused:true},'暂停'],[{temporary:true},'临时协助'],
    [{access:null},'SSH'],[{access:{master:false,ssh:true}},'SSH'],[{access:{master:true,ssh:false}},'SSH'],
    [{updateMode:null},'设备上更新'],[{health:{version:'v2.1.0'}},'设备上更新']]){
    const p=panel(null,changes);assert.ok(p.button.disabled);assert.ok(p.button.title.includes(hint))
    assert.ok(find(p.card,'观看与控制'));assert.ok(find(p.card,'控制权限'));await p.preview();assert.deepEqual(p.calls,[])
  }
  const {updateMode,...demo}=host;assert.equal(find(panel().deviceCard(demo),'远程升级'),undefined)
})

test('仅接受相同主机、模式及起始版本的有效升级预览；忙碌或已最新不允许安装',async()=>{
  for(const [patch,hint] of [[{id:'other'},'状态已改变'],[{name:'other'},'状态已改变'],[{mode:'legacy'},'状态已改变'],
    [{from:'1.0.0'},'状态已改变'],[{target:'1.0.0'},'升级确认无效'],[{target:'01.2.3'},'核实目标版本'],[{confirmation:null},'升级确认无效'],
    [{reason:'USB 租约占用',confirmation:null},'USB 租约占用'],[{target:plan.from,reason:'已是最新版本',confirmation:null},'已是最新版本']]){
    const p=panel(()=>({...plan,...patch}));await p.preview()
    assert.ok(p.submit.hidden);assert.ok(p.content().includes(hint),hint);await p.confirm();assert.deepEqual(p.calls,[req])
  }
})

test('确认按机提交一次；只收到受理回执不能显示成功或再次提交',async()=>{
  const wait=Promise.withResolvers(),apply=Promise.withResolvers()
  const p=panel(({action})=>action==='preview'?wait.promise:apply.promise)
  const first=p.preview();await p.preview();assert.ok(p.submit.hidden);assert.deepEqual(p.calls,[req])
  wait.resolve(plan);await first;const saving=p.confirm();await p.confirm();assert.ok(p.submit.disabled)
  apply.resolve({ok:true});await saving;assert.ok(!p.dialog.open);assert.equal(p.refreshes(),1)
  assert.ok(p.button.disabled);assert.doesNotMatch(text(p.card),/升级成功/);await p.preview()
  assert.deepEqual(p.calls,[req,{action:'apply',id:host.id,confirmation:plan.confirmation}])
})

test('预览取消后的迟到结果、过期确认、状态变化均不能发起安装',async()=>{
  const late=Promise.withResolvers(),p=panel(()=>late.promise)
  const first=p.preview();p.close();late.resolve(plan);await first;assert.ok(!p.dialog.open)
  for(const mode of ['timer','expired','changed']){
    const q=panel();await q.preview()
    if(mode==='timer')q.expire();else if(mode==='expired')q.age(120000);else q.update({paused:true})
    await q.confirm();assert.match(q.content(),mode==='changed'?/状态已改变/:/过期/)
    assert.ok(q.submit.hidden);assert.deepEqual(q.calls,[req])
  }
})

test('查询失败或提交遇到冲突、超时和无效回执不重放，要求重新核实',async()=>{
  for(const mode of ['preview','conflict','lost','bad']){
    const p=panel(({action})=>{
      if(mode==='preview')throw Error('timeout')
      if(action==='preview')return plan
      if(mode==='lost')throw Error('offline')
      return mode==='conflict'?{error:'设备正在使用'}:{ok:false}
    })
    await p.preview();await p.confirm();await p.confirm();assert.ok(p.dialog.open&&p.submit.hidden)
    assert.match(p.content(),mode==='preview'?/未发送安装请求/:mode==='conflict'?/设备正在使用/:/无法确认/)
    if(mode==='conflict')assert.doesNotMatch(p.content(),/勿重复提交/)
    const applied=mode==='preview'?0:1
    assert.equal(p.calls.length,1+applied);assert.equal(p.refreshes(),applied)
  }
})

test('电量按设备和新鲜度显示，旧版未充电不推断为放电，手机不显示桌面功能',()=>{
  const p=panel(),card=p.hostButton(host.id),power=card.querySelector('.power')
  const monitor={ageMs:0,info:{battery:0,batteryState:'discharging',batteryWatts:3.5}}
  const show=extra=>p.fillHost(card,p.summarize({...host,monitor,...extra}))
  show({});assert.equal(power.textContent,'0% · 放电中 3.5 W')
  show({monitor:{ageMs:0,info:{battery:90,charging:false}}});assert.equal(power.textContent,'90% · 未充电')
  for(const extra of [{online:false},{paused:true},{monitor:null},{access:{master:true,ssh:false}},{monitor:{...monitor,ageMs:16000}}]){
    show(extra);assert.ok(power.hidden);assert.equal(power.textContent,'')
  }
  const phone={...host,platform:'android',access:{master:true,ssh:false},capabilities:['command'],monitor:null,power:{battery:46,batteryState:'charging'}}
  show(phone);assert.equal(power.textContent,'46% · 充电中');assert.ok(card.children[1].hidden&&card.children[2].hidden)
  const detail=p.deviceCard(phone);assert.match(text(detail),/46% · 充电中/)
  for(const action of ['性能','网络','USB 设备','观看与控制'])assert.equal(find(detail,action),undefined)
  show({});assert.ok(!card.children[1].hidden&&!card.children[2].hidden)
})

test('升级进度保持在线状态和操作入口，安装掉线后要等待重连核验，失败显示原因',async()=>{
  const p=panel()
  for(const [state,label] of Object.entries({queued:'等待升级',checking:'正在检查',downloading:'正在下载',waiting:'等待安装',
    installing:'正在安装',reconnecting:'等待重连',succeeded:'升级成功',failed:'升级失败',unknown:'结果待核实'})){
    const job={from:plan.from,target:plan.target,state,mode:'native'}
    if(state==='failed')job.reason='<b>安装包校验失败</b>'
    const row={...host,clientUpdate:job},summary=p.summarize(row),card=p.hostButton(row.id);p.fillHost(card,summary)
    assert.equal(summary.state,'live');assert.match(text(card),/在线.*SSH/)
    p.update(row);assert.equal(p.button.disabled,!['succeeded','failed','unknown'].includes(state))
    if(state==='succeeded'){
      assert.doesNotMatch(text(card)+text(p.card),/升级成功/);assert.match(text(p.el('#update-toast')),/升级成功/)
    }else assert.ok(text(card).includes(label)&&text(p.card).includes(label))
    if(state==='failed')assert.ok(text(p.card).includes(job.reason))
    if(p.button.disabled)await p.preview()
    for(const action of ['观看与控制','控制权限','USB 设备','性能','编辑','单机令牌'])assert.ok(find(p.card,action),action)
    if(state==='reconnecting')assert.match(text(p.deviceCard({...row,online:false})),/离线.*等待重连/)
  }
  assert.deepEqual(p.calls,[])
})

test('只在新成功时短暂提示，刷新、重绘和历史回执不再显示',()=>{
  const finished={...host,clientUpdate:{state:'succeeded',from:plan.from,target:plan.target},health:{version:plan.target}}
  const p=panel(undefined,finished),toast=p.el('#update-toast')
  const card=p.hostButton(host.id);p.fillHost(card,p.summarize(finished))
  assert.doesNotMatch(text(card)+text(p.card),/升级成功/)
  assert.equal(p.card.querySelector('.update-status').hidden,true)
  p.announceUpgrades([], [finished]);p.announceUpgrades([finished],[{...finished}])
  assert.equal(toast.children.length,0)
  const reconnect={...finished,online:false,clientUpdate:{...finished.clientUpdate,state:'reconnecting'}}
  p.announceUpgrades([reconnect],[finished]);assert.ok(text(toast).includes(host.name))
  assert.match(text(toast),/升级成功 · v1[.]10[.]0/)
  p.expire();p.announceUpgrades([finished],[finished]);assert.equal(toast.children.length,0)
  const next={...finished,clientUpdate:{state:'succeeded',from:plan.target,target:'1.11.0'}}
  p.announceUpgrades([finished],[next]);assert.match(text(toast),/升级成功 · v1[.]11[.]0/)
})

test('同轮完成的多台设备合并提示，保留失败信息，不覆盖页面错误',()=>{
  const p=panel(),toast=p.el('#update-toast'),notice=p.el('#notice')
  notice.textContent='同步失败'
  const before=['one','two','three'].map(id=>({...host,id,clientUpdate:{state:'installing',target:plan.target}}))
  const after=before.map(row=>({...row,clientUpdate:{...row.clientUpdate,state:row.id==='two'?'failed':'succeeded'}}))
  p.announceUpgrades(before,after);assert.match(text(toast),/2 台设备升级成功/)
  p.expire();assert.equal(toast.children.length,0);assert.equal(notice.textContent,'同步失败')
  p.announceUpgrades(after,after.slice().reverse());assert.equal(toast.children.length,0)
})

test('服务端直传：明确来源和大小、分发进度与有效终态；客户端自取提示兼容来源',async()=>{
  const push={...plan,mode:'push',size:52428800}
  const p=panel(()=>push,{updateMode:'push'})
  await p.preview();assert.match(p.content(),/服务器直传 · 50.0 MB/);assert.ok(!p.submit.hidden);p.close()
  const job={from:plan.from,target:plan.target,mode:'push',size:1000}
  for(const [state,label] of [['fetching','服务器取包'],['sending','正在分发 45%'],['verifying','已校验']]){
    const clientUpdate={...job,state,received:457};p.update({clientUpdate})
    const card=p.hostButton(host.id);p.fillHost(card,p.summarize({...host,clientUpdate}))
    assert.ok(text(card).includes(label)&&text(p.card).includes(label)&&p.button.disabled)
  }
  p.update({clientUpdate:{...job,state:'failed',reason:'网络错误'},health:{version:plan.target}})
  assert.match(text(p.card),/已更新至目标版本/);assert.doesNotMatch(text(p.card),/升级失败|网络错误/)
  const v1=panel();await v1.preview();assert.match(v1.content(),/客户端从 GitHub 下载/)
})

test('管理页与真实任务管理器联调：在用仅提示，提交与安装不算成功，重连后才能通过核验',async()=>{
  const id=host.id,from='0.5.8',target='0.6.0',name='CloudWork-Client-'+target+'-win-x64.exe'
  const query=async()=>({tag_name:'v'+target,draft:false,prerelease:false,assets:[{name,state:'uploaded',size:42,
    digest:'sha256:'+'a'.repeat(64),browser_download_url:`https://github.com/ZH40s05/CloudWork/releases/download/v${target}/${name}`}]})
  for(const updateTransport of ['native','legacy']){
    const sent=[],peer={updateTransport,version:from,enabled:true,policy:host.access,tools:[{name:'ssh_exec'}],
      pending:new Map(),socket:{readyState:1,send:message=>sent.push(JSON.parse(message))}}
    const live=new Map([[id,peer]]),leases=new Map([['usb',{source:id}]])
    const tasks=clientUpdates({live,leases,record:()=>host,query,runLegacy:async(_,{beforeInstall})=>beforeInstall()})
    const p=panel(data=>tasks.manage(data,()=>true,result=>result,'test-session'),{health:{version:from},updateMode:tasks.mode(peer)})
    await p.preview();assert.match(p.content(),/USB/);assert.ok(p.submit.hidden);p.close()
    leases.clear();await p.preview();assert.match(p.content(),/v0.5.8 → v0.6.0/);assert.ok(!p.submit.hidden)
    await p.confirm();assert.ok(!p.dialog.open);assert.equal(p.calls.length,3)
    if(updateTransport==='native'){
      const job=sent[0].managedUpdate;assert.equal(job.target,target)
      for(const stage of ['checking','downloading','ready'])tasks.progress(id,peer,{id:job.id,stage})
    }
    assert.equal(tasks.describe(id).state,'installing');p.update({awaitingUpdate:false,clientUpdate:tasks.describe(id)})
    assert.match(text(p.card),/正在安装/);assert.doesNotMatch(text(p.card),/升级成功/)
    tasks.disconnected(id,peer);live.delete(id)
    p.update({online:false,clientUpdate:tasks.describe(id)});assert.match(text(p.card),/等待重连/)
    const fresh={...peer,version:target,updateTransport:'native'};live.set(id,fresh);tasks.connected(id,fresh)
    p.update({online:true,health:{version:target},clientUpdate:tasks.describe(id)})
    assert.match(text(p.el('#update-toast')),/升级成功/);assert.doesNotMatch(text(p.card),/升级成功/)
    p.expire();p.update({clientUpdate:tasks.describe(id)});assert.equal(p.el('#update-toast').children.length,0)
  }
})

test('Dev 开放和隐藏都需要管理员确认，隐藏时不签发单机令牌',async()=>{
  for(const visible of [false,true]){
    const p=panel(undefined,{dev:true,devVisible:visible,devBuild:'dev-test',updateMode:null})
    assert.match(text(p.card),/开发版/);assert.match(text(p.card),/dev-test/)
    assert.equal(p.button,undefined);assert.equal(find(p.card,'USB 设备'),undefined)
    assert.equal(!!find(p.card,'单机令牌'),visible)
    const button=find(p.card,visible?'对 MCP 隐藏':'向 MCP 开放')
    button.onclick();assert.ok(p.dialog.open);p.close();assert.deepEqual(p.calls,[])
    button.onclick();await p.confirm()
    assert.deepEqual(p.calls,[{id:host.id,visible:!visible}]);assert.equal(p.refreshes(),1)
  }
})
