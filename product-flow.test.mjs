import test from 'node:test'
import assert from 'node:assert/strict'
import {createInterface} from 'node:readline'
import {PassThrough} from 'node:stream'
import {once} from 'node:events'
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomBytes,randomUUID} from 'node:crypto'
import {WebSocketServer} from 'ws'
import {controller,servePanel} from './clients/windows/tray.mjs'

const address='wss://test.lan:7576/device'
function fixture(t,options={}){
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'cw-product-')),events=[]
  let client
  const ctl=controller(dir,m=>events.push(m),{start:async({ui,manual})=>{
    client={readyState:1,ui,terminate(){ui.closed(true)}};ui.paired(manual);return client
  },...options})
  t.after(async()=>{await ctl.command({action:'quit'});assert.equal(realpathSync(dir),dir);rmSync(dir,{recursive:true})})
  return {dir,events,ctl,get ui(){return client.ui},status:()=>events.findLast(e=>e.type==='status')}
}

test('实际行管道：权限仍在等待 UAC 时可暂停、断开，迟到授权不会生效',{timeout:3000},async t=>{
  const waiting=Promise.withResolvers(),unlock=Promise.withResolvers(),denied=Promise.withResolvers()
  const f=fixture(t,{platform:'win32',prepare:async()=>{waiting.resolve();await unlock.promise}})
  const old=process.env.CW_USB_HELPER
  t.after(()=>{if(old===undefined)delete process.env.CW_USB_HELPER;else process.env.CW_USB_HELPER=old})
  await f.ctl.command({action:'connect',url:address})
  const pipe=new PassThrough(),input=createInterface({input:pipe}),send=m=>pipe.write(JSON.stringify(m)+'\n')
  const task=servePanel(input,f.ctl,m=>denied.resolve(m))
  send({action:'permissions',key:'usbReceive',value:true});await waiting.promise
  send({action:'pause'});send({action:'disconnect'});pipe.end();await task
  assert.equal(f.status().state,'offline');assert.ok(f.events.some(e=>e.state==='paused'))
  assert.equal(f.ui.isActive('ssh'),false)
  unlock.resolve();assert.match((await denied.promise).text,/未开启接收/)
  assert.equal(f.status().usbReceive,false);assert.equal(f.status().upgradeBusy,false)
})

test('完整控制和 USB 占用阻止更新接管，释放后才安装',{timeout:5000},async t=>{
  let installs=0
  const f=fixture(t,{platform:'win32',query:async()=>({tag_name:'v9.0.0'}),idle:()=>true,downloadInstaller:async()=>42,install:async()=>{installs++}})
  await f.ctl.command({action:'connect',url:address})
  f.ui.previewStatus({supported:true,viewers:1})
  assert.equal(f.status().upgradeBusy,true)
  const check=f.ctl.checkUpdates();await new Promise(resolve=>setImmediate(resolve))
  assert.equal(installs,0);assert.match(f.events.at(-1).text,/等待远程操作/)
  f.ui.usbBusy(true);f.ui.previewStatus({supported:true,viewers:0});assert.equal(f.status().upgradeBusy,true)
  await f.ctl.command({action:'disconnect'});assert.equal(f.status().upgradeBusy,true)
  f.ui.usbBusy(false);assert.equal(f.status().upgradeBusy,false);await check;assert.equal(installs,1)
})

test('断线清理失败的占用只可由原日志中的完整回执解除，不影响其他连接',async t=>{
  const f=fixture(t),first=randomUUID(),second=randomUUID(),other=randomUUID()
  await f.ctl.command({action:'connect',url:address})
  const a=f.ui,dir=join(f.dir,'device'),journal=join(dir,'usb-recovery-'+ 'a'.repeat(64)+'.json')
  mkdirSync(dir,{recursive:true});a.usbBusy(true)
  await f.ctl.command({action:'disconnect'});a.usbBusy(true,{journal,ids:[first,second]})
  await f.ctl.command({action:'connect',url:address})
  const cycle=()=>{f.ui.usbBusy(true);f.ui.usbBusy(false);return f.status().upgradeBusy}
  const done=id=>({id,done:true})
  writeFileSync(join(dir,'usb-recovery-'+ 'b'.repeat(64)+'.json'),JSON.stringify([done(first),done(second)]))
  assert.equal(cycle(),true,'同一标识出现在其他日志中不作数')
  for(const content of ['{','[]',JSON.stringify([done(first),done(other)]),JSON.stringify([done(first),done(first)]),
    JSON.stringify([done(first),{id:second,done:false}]),JSON.stringify([done(first),done(second),{id:other}])]){
    writeFileSync(journal,content);assert.equal(cycle(),true)
  }
  writeFileSync(journal,JSON.stringify([done(second),done(first)]))
  f.ui.usbBusy(true);assert.equal(f.status().upgradeBusy,true,'当前活动会话不能被历史回执解锁')
  f.ui.usbBusy(false);assert.equal(f.status().upgradeBusy,false)
})

test('原生托盘恢复不重放未完成的换服和首次绑定',()=>{
  const tray=readFileSync(new URL('./clients/windows/Tray.cs',import.meta.url),'utf8')
  const expr=tray.match(/bool resume=([^;]+);/)[1]
  assert.match(expr,/!temporary && !cancelRequested/);assert.doesNotMatch(expr,/connecting/)
  for(const mode of ['paused','online','retrying'])assert.ok(expr.includes('mode=="'+mode+'"'))
  assert.match(tray,/if[(]upgradeBusy[)]return;/)
})

for(const byHub of [false,true])test(`临时协助${byHub?'被撤销':'主动关闭'}后只处理释放请求，不响应控制或清单`,{timeout:6000},async t=>{
  const ws=new WebSocketServer({host:'127.0.0.1',port:0});await once(ws,'listening')
  const f=fixture(t,{start:(await import('./packages/client-core/device.mjs')).startDevice})
  t.after(()=>{for(const s of ws.clients)s.terminate();ws.close()})
  const paired=Promise.withResolvers(),stopped=Promise.withResolvers(),released=Promise.withResolvers(),seen=[]
  let target
  ws.on('connection',s=>{
    target=s;s.on('message',raw=>{
      const m=JSON.parse(raw)
      if(m.assistPin){assert.equal(m.assistEndV,1);s.send(JSON.stringify({challenge:randomBytes(24).toString('base64url')}))}
      if(m.proof){
        s.send(JSON.stringify({waiting:true,policyV:2,expiresAt:Date.now()+60000}))
        s.send(JSON.stringify({paired:'first',temporary:true,assistEndV:1,policyV:2,expiresAt:Date.now()+60000}))
      }
      if(m.policy&&!m.assistPin)paired.resolve()
      if(m.assistEnd)stopped.resolve()
      if(m.usb?.key){seen.push(m.usb);if(m.usb.key==='release')released.resolve()}
    })
  })
  await f.ctl.command({action:'connect',url:'ws://127.0.0.1:'+ws.address().port,temporary:true,mode:'terminal'})
  await paired.promise;assert.equal(f.status().state,'online')
  if(byHub)target.send(JSON.stringify({assistEnd:true}))
  else{await f.ctl.command({action:'disconnect'});await stopped.promise}
  target.send(JSON.stringify({usb:{op:'list',key:'list'}}))
  target.send(JSON.stringify({usb:{op:'release',verify:true,leaseId:randomUUID(),key:'release'}}))
  await released.promise;assert.equal(f.status().state,'offline');assert.equal(seen.length,1)
  assert.equal(seen[0].op,'error');assert.equal(seen[0].confirmed,undefined);assert.equal(seen[0].key,'release')
  target.terminate()
})
