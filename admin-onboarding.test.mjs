import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'

const html=readFileSync(new URL('./server/index.html',import.meta.url),'utf8')
function part(start,end){
  const i=html.indexOf(start),j=html.indexOf(end,i+start.length)
  assert.ok(i>=0&&j>i,start)
  return html.slice(i,j)
}
const source=[part('async function api(','const paths='),part('function btn(',"el('#logout').onclick"),
  part('// Dialog content','function healthText('),part('function card(','function empty('),
  part("el('#add').onclick",'function renderRail('),part('async function saveEnrollment(','const usbInputs='),
  part('let refreshError=',"el('#refresh').onclick"), "view='keys';({refresh,showName,keyCard})"].join('\n;\n')

const code='0123 ABCD 4567 89EF 0123 BEEF',identity={name:'',display:'研发机',identityCode:code}
const key={name:'办公电脑',id:'key-1',uses:0,maxUses:0,enabled:true,createdAt:1,expiresAt:0,devices:0}
const issued={key,password:'test-only-secret'}

// Run the actual panel handlers with a tiny DOM and an in-memory management API.
function element(tag='div'){
  return {tag,children:[],dataset:{},style:{},isConnected:true,
    setAttribute(k,v){this[k]=v},append(...items){this.children.push(...items)},
    replaceChildren(...items){this.children=items},select(){},focus(){},
    querySelector(s){for(const child of this.children){
      if(typeof child==='string')continue
      const found=s.split(',').includes(child.tag)?child:child.querySelector(s)
      if(found)return found
    }}
  }
}
function panel(reply=()=>{}){
  let now=10_000
  const nodes={},el=s=>nodes[s]??=element(),checks=[element(),element()],writes=[],copied=[],opened=[],navigation=[]
  const dialog=el('dialog'),form=el('form'),fields=el('#fields')
  dialog.showModal=()=>{assert.ok(!dialog.open);dialog.open=true}
  dialog.close=()=>{dialog.open=false;dialog.onclose()}
  const inputs=()=>fields.children.filter(c=>c.tag==='label').map(c=>c.querySelector('input'))
  const clipboard={writeText:async value=>{copied.push(value)}}
  const page=runInNewContext(source,{el,dialog,form,notice:el('#notice'),admin:'test',remote:false,
    document:{createElement:element,querySelectorAll:s=>s==='.server-check'?checks:[]},window:{getSelection(){}},
    navigator:{clipboard},Date:class extends Date{static now(){return now}},
    FormData:function(){return inputs().map(c=>[c.name,String(c.value??'')])},
    async fetch(path,{body}){
      const data=JSON.parse(body)
      if(path==='/assist'||data.action)writes.push([path,data])
      const result=await reply(path,data)??(path==='/server-name'?identity:[])
      return {ok:!result.error,status:result.error?400:200,json:async()=>result}
    },
    icon:element,replaceCards:(list,cards)=>list.replaceChildren(...cards),openDevice:id=>opened.push(id),
    switchView:v=>navigation.push(v),renderDevices(){},renderFleet(){},keysSynced:0,synced:0,selected:''
  })
  return {...page,el,dialog,fields,checks,clipboard,writes,copied,opened,navigation,age:ms=>now+=ms,
    click:id=>el('#'+id).onclick(),input:name=>inputs().find(i=>i.name===name),
    submit:()=>form.onsubmit({preventDefault(){}})}
}

test('接入设备先进入引导，核对码只复制已验证格式的服务端值，失败可手动复制',async()=>{
  const p=panel();p.click('add')
  assert.deepEqual(p.navigation,['keys']);assert.ok(!p.dialog.open);assert.equal(p.writes.length,0)
  const guide=part('<section id="keys"','<section id="settings"')
  assert.match(html,/data-view="keys"[^>]*>接入设备<\/button>/)
  assert.match(guide,/<h2>设备接入密码<\/h2>/)
  assert.match(guide,/添加并核对服务器[\s\S]+server-check[\s\S]+长期绑定[\s\S]+临时协助/)
  assert.doesNotMatch(guide,/https?:|wss?:|location[.]/)
  p.showName(identity)
  for(const box of p.checks)assert.equal(box.querySelector('code').textContent,code)
  const button=p.checks[0].querySelector('button');await button.onclick()
  assert.deepEqual(p.copied,[code]);assert.equal(button.textContent,'已复制')
  p.clipboard.writeText=async()=>{throw Error('denied')};await button.onclick();assert.equal(button.textContent,'请手动复制')
  button.onblur();assert.equal(button.textContent,'复制核对码')
  p.showName({...identity,identityCode:'012345'})
  for(const box of p.checks)assert.ok(!box.querySelector('code')&&!box.querySelector('button'))
})

test('服务身份刷新按最新请求生效；失败时立即移除旧码',async()=>{
  const slow=Promise.withResolvers();let round=0
  const p=panel(path=>{if(path==='/server-name'){
    if(!round++)return slow.promise
    if(round>2)throw Error('offline')
  }})
  const first=p.refresh(true);await p.refresh(true)
  slow.resolve({...identity,identityCode:'AAAA BBBB CCCC DDDD EEEE FFFF'});await first
  assert.equal(p.checks[0].querySelector('code').textContent,code)
  await p.refresh(true);assert.ok(!p.checks[0].querySelector('code'))
})

test('新密码默认一天一次；等待期间不可重入，复制、关闭和显式不限均不重复签发',async()=>{
  const pending=Promise.withResolvers(),p=panel((_,data)=>data.action&&pending.promise)
  p.click('create');p.input('name').value='  ';await p.submit();assert.equal(p.writes.length,0)
  p.input('name').value=' 办公电脑 ';const first=p.submit();p.click('assist');await p.submit()
  assert.deepEqual(p.writes,[['/keys',{action:'create',name:'办公电脑',days:1,maxUses:1}]])
  pending.resolve(issued);await first
  assert.equal(p.fields.querySelector('textarea').value,issued.password);assert.deepEqual(p.copied,[])
  await p.submit();assert.deepEqual(p.copied,[issued.password]);assert.equal(p.writes.length,1)
  p.click('cancel');assert.equal(p.fields.children.length,0)
  p.click('create');p.input('name').value=key.name;p.input('days').value=p.input('maxUses').value='0';await p.submit()
  assert.deepEqual(p.writes[1],['/keys',{action:'create',name:key.name,days:0,maxUses:0}])
})

test('配对密码可自定义，保留中文和中间空格；无效值不发送，关闭即清空',async()=>{
  const password='我的 工作站 42',p=panel((path,data)=>data.action?{key,password}:undefined)
  p.click('create');p.input('name').value=key.name
  const input=p.input('password');assert.equal(input.type,'password');assert.equal(input.required,false)
  for(const invalid of [' x12345','12345','123456 ','123\n456']){input.value=invalid;await p.submit();assert.deepEqual(p.writes,[])}
  input.value=password;await p.submit()
  assert.deepEqual(p.writes,[['/keys',{action:'create',name:key.name,password,days:1,maxUses:1}]])
  assert.equal(p.fields.querySelector('textarea').value,password)
  p.dialog.close();assert.equal(p.fields.children.length,0)
})

test('页面离开后迟到的明文不回填；密码或协助回执丢失时只能刷新而不重放提交',async()=>{
  const pending=Promise.withResolvers(),late=panel(()=>pending.promise)
  late.click('create');late.input('name').value=key.name;const first=late.submit();late.dialog.close()
  pending.resolve(issued);await first;assert.equal(late.fields.children.length,0)
  for(const id of ['create','assist']){
    const p=panel((path,data)=>{if(path==='/assist'||data.action)throw Error('offline')})
    p.click(id);(p.input('name')||p.input('pin')).value='012345';await p.submit()
    assert.equal(p.el('#submit').textContent,'刷新状态');assert.ok(!p.fields.querySelector('input'))
    await p.submit();assert.equal(p.writes.length,1);assert.ok(!p.dialog.open)
  }
})

test('临时协助保留粘贴的前导零，失效清空，滞留三分钟的码不再提交',async()=>{
  const p=panel((path,{pin})=>path==='/assist'&&(pin==='012345'?{error:'协助码已过期'}:{id:'guest'}))
  p.click('join-assist');const input=p.input('pin')
  const paste=value=>{input.value=value;input.oninput({target:input})}
  paste(code);await p.submit();assert.equal(p.writes.length,0)
  paste(' 012 345 ');await p.submit();assert.deepEqual(p.writes,[['/assist',{pin:'012345'}]])
  assert.equal(input.value,'');assert.ok(!input.readOnly);assert.match(p.el('dialog output').textContent,/已过期/)
  paste('123 456');p.age(180000);await p.submit();assert.equal(p.writes.length,1);assert.equal(input.value,'')
  paste('001 234');await p.submit();assert.deepEqual(p.opened,['guest']);assert.ok(!p.dialog.open)
})

test('密码列表刷新失败不保留可点击的旧状态，恢复和跨越到期时间都重绘',async()=>{
  let offline=false
  const p=panel(path=>{if(path==='/keys'){
    if(offline)throw Error('offline')
    return [{...key,expiresAt:10050}]
  }})
  const list=p.el('#key-list')
  await p.refresh();const first=list.querySelector('article');assert.ok(first)
  await p.refresh();assert.equal(list.querySelector('article'),first)
  offline=true;await p.refresh();assert.ok(!list.querySelector('button'))
  offline=false;await p.refresh();const renewed=list.querySelector('article');assert.ok(renewed)
  p.age(50);await p.refresh();assert.notEqual(list.querySelector('article'),renewed)
})

test('已有密码操作不改变期限和次数；过期或用尽后不再提供启停按钮',async()=>{
  const p=panel((_,data)=>data.action?{ok:true}:undefined)
  const actions=data=>p.keyCard({...key,...data}).children[0].children[1].children
  for(const state of [{expiresAt:1},{uses:1,maxUses:1}])assert.deepEqual(actions(state).map(b=>b.textContent),['重命名','撤销'])
  for(const [name,action] of [['重命名','rename'],['停用','disable'],['启用','enable'],['撤销','revoke']]){
    actions({enabled:action!=='enable'}).find(b=>b.textContent===name).onclick()
    if(action==='rename')p.input('name').value=' 新标签 '
    await p.submit();assert.ok(!p.dialog.open)
    assert.deepEqual(p.writes.at(-1),['/keys',{action,id:key.id,...action==='rename'?{name:'新标签'}:{}}])
  }
})
