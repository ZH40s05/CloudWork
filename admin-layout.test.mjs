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

test('短列表与空通知不再平分视口，主区和侧栏各自滚动',()=>{
  const body=part('body{--rail:','}'),main=part('main{','}'),rail=part('.railbody{','}')
  assert.ok(body.includes('grid-template-rows:minmax(0,1fr)')&&body.includes('height:100dvh'))
  // A :not(:empty) rule alone leaves an implicit second grid row between notifications.
  assert.ok(part('#update-toast{','}').includes('position:fixed'))
  for(const region of [main,rail])assert.ok(region.includes('overflow:auto')&&region.includes('min-height:0'))
  assert.ok(main.includes('scrollbar-gutter:stable'))
  assert.ok(part('@media(max-width:760px)','@media(max-width:470px)').includes('main{height:100%}'))
})

test('冷启动失败结束加载提示，重试时只放回占位，已有数据不因刷新被清空',async()=>{
  const elements={},requests=[]
  function list(){
    return {
      setAttribute(k,v){this[k]=v},
      querySelector(s){if(s==='.'+this.child?.className)return this.child},
      replaceChildren(child){this.child=child;child.remove=()=>delete this.child}
    }
  }
  const el=s=>elements[s]??=list(),notice={},message=text=>notice.textContent=text
  const lists=[el('#list'),el('#fleetRows')]
  const loading=()=>lists.map(item=>[item['aria-busy'],item.child?.className])
  const refresh=runInNewContext(part('let refreshError=',"el('#refresh').onclick")+';refresh',{
    el,notice,message,document:{hidden:false},node:(_,className)=>({className}),view:'devices',
    saving:false,epoch:0,synced:0,selected:'',devices:[],fleetRows:{classList:{contains:()=>false}},
    api(path){
      if(path==='server-name')return Promise.resolve({})
      assert.equal(path,'list')
      const request=Promise.withResolvers();requests.push(request);return request.promise
    },
    showName(){},announceUpgrades(){},renderFleet(){},syncUsb(){},
    renderDevices(){
      for(const item of lists){item.setAttribute('aria-busy','false');item.replaceChildren({className:'result'})}
    }
  })
  const first=refresh()
  assert.deepEqual(loading(),[['true','skeleton'],['true','skeleton']])
  requests.shift().reject(Error('offline'));await first
  assert.deepEqual(loading(),[['false',undefined],['false',undefined]])
  const retry=refresh()
  assert.deepEqual(loading(),[['true','skeleton'],['true','skeleton']])
  requests.shift().resolve([]);await retry
  assert.deepEqual(loading(),[['false','result'],['false','result']])
  const next=refresh();requests.shift().reject(Error('offline'));await next
  assert.deepEqual(loading(),[['false','result'],['false','result']])
})

test('详情在测量前挂载内容；更新电池、名称和备注不重启监控或丢失 USB，切换授权则重新挂载',()=>{
  const source=part("let detailKey=''",'// Requests are data')+part('function replaceCards(','// A lost response')+';renderDetail'
  for(const tab of ['network','usb']){
    const d={id:'pc',name:'测试',access:{master:true,ssh:true},monitor:{},online:true}
    const mounted=[],active={offsetLeft:0,offsetWidth:80,parentElement:{clientWidth:320}}
    const detail={children:[],replaceChildren(card){this.children=[card];this.firstChild=card},
      querySelector(){return this.firstChild?.pane.area},
      getClientRects(){assert.ok(this.firstChild.pane.area,'不能在仅有标题时强制布局');return []}}
    const other={classList:{toggle(){}},previousElementSibling:{toggleAttribute(){}}}
    function deviceCard(){
      const pane={append(area){this.area=area}}
      return {dataset:{device:d.id},pane,getBoundingClientRect:()=>({top:0}),
        querySelector:s=>s==='.pane'?pane:active}
    }
    const render=runInNewContext(source,{view:'devices',selected:d.id,tab,devices:[d],opened:null,
      document:{activeElement:{closest(){}}},node:()=>({}),deviceCard,deviceLabel:()=>d.name,showPower(){},
      el:s=>s==='#detail'?detail:s==='.pv-dialog[open]'?null:other,fleet:other,leaveCovers(){},
      renderMetrics:area=>mounted.push(area),renderUsb:area=>mounted.push(area)})
    render();const first=detail.querySelector()
    d.power={battery:42};render();d.name='新名称';d.note='备注';render()
    assert.equal(detail.querySelector(),first);assert.equal(mounted.length,1)
    d.access.master=false;render()
    assert.notEqual(detail.querySelector(),first);assert.equal(mounted.length,2)
  }
})
