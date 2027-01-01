import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once,EventEmitter} from 'node:events'
import {controller} from '../../clients/windows/tray.mjs'

const url='wss://preview.lan:7576/device'
function fixture(t,overrides={}){
  const root=mkdtempSync(join(realpathSync(tmpdir()),'cw-preview-tray-'))
  const file=join(root,'permissions.json')
  const config=JSON.stringify({policyV:2,master:true,ssh:true,cua:false,foreground:false,usb:false,usbReceive:false,...overrides})
  writeFileSync(file,config)
  const sockets=[],events=new EventEmitter(),messages=[]
  const ctl=controller(root,m=>{messages.push(m);if(m.type==='status')events.emit('state',m)},{
    retryMs:1,async start({ui,manual,temporary}){
      const socket={ui,readyState:1,sent:[],fail:false,
        reportPolicy(){this.sent.push(ui.previewAllowed())},
        terminate(){this.readyState=3;ui.closed(true)}
      }
      sockets.push(socket)
      ui.paired(manual,'测试',temporary?Date.now()+60000:0)
      events.emit('started',socket)
      return socket
    }
  })
  t.after(async()=>{await ctl.command({action:'quit'});assert.equal(realpathSync(root),root);rmSync(root,{recursive:true})})
  const status=()=>messages.findLast(m=>m.type==='status')
  return {ctl,sockets,messages,status,events,
    unchanged:()=>assert.equal(readFileSync(file,'utf8'),config)}
}

test('签名连接自动可看，仅终端模式也无需单独开关，不落盘',async t=>{
  const {ctl,sockets,status,unchanged}=fixture(t)
  await ctl.command({action:'connect',url:'ws://127.0.0.1:7576/device'})
  sockets[0].ui.previewStatus({supported:true,viewers:1})
  assert.equal(status().preview,undefined)
  await ctl.command({action:'disconnect'})
  await ctl.command({action:'connect',url})
  const s=sockets.at(-1)
  assert.equal(s.ui.previewAllowed(),false)
  s.ui.previewStatus({supported:true,viewers:0})
  assert.equal(s.ui.previewAllowed(),true)
  assert.deepEqual(status().preview,{supported:true,viewers:0})
  assert.equal(status().mode,'terminal')
  await assert.rejects(s.ui.setPermission('preview',true),/无效/)
  s.ui.previewStatus({supported:true,viewers:2})
  assert.equal(status().preview.viewers,2)
  unchanged()
})

test('恢复、信任与重连自动可看，旧 socket 事件无效',{timeout:3000},async t=>{
  const {ctl,sockets,status,events}=fixture(t,{ssh:false})
  await ctl.command({action:'connect',url})
  const first=sockets[0]
  first.ui.previewStatus({supported:true,viewers:0})
  assert.equal(first.ui.previewAllowed(),false)
  await ctl.command({action:'acceptTrust'})
  await ctl.command({action:'pause'})
  assert.equal(status().preview,undefined)
  await ctl.command({action:'resume'})
  assert.deepEqual(first.sent,[true,false,true])
  const retry=once(events,'started')
  first.terminate()
  assert.equal(first.ui.previewAllowed(),false)
  const [second]=await retry
  second.ui.previewStatus({supported:true,viewers:0})
  first.ui.previewStatus({supported:false,viewers:1,error:'late'})
  assert.equal(second.ui.previewAllowed(),true)
  assert.equal(first.ui.previewAllowed(),false)
  await ctl.command({action:'disconnect'})
  assert.equal(second.ui.previewAllowed(),false)
  assert.equal(status().preview,undefined)
})

test('临时协助预览随会话可用，采集故障只清空观看状态',async t=>{
  const {ctl,sockets,status,messages,unchanged}=fixture(t)
  await ctl.command({action:'connect',url,temporary:true,mode:'terminal'})
  const s=sockets[0]
  s.ui.previewStatus({supported:true,viewers:0})
  assert.equal(s.ui.previewAllowed(),true)
  s.ui.previewStatus({supported:true,viewers:1,error:'internal details'})
  assert.equal(s.ui.previewAllowed(),true)
  assert.equal(status().preview.viewers,0)
  assert.doesNotMatch(JSON.stringify(messages),/internal details/)
  unchanged()
})

test('原生托盘显示观看状态，不提供单独授权开关',()=>{
  const code=readFileSync(new URL('../../clients/windows/Tray.cs',import.meta.url),'utf8')
  assert.doesNotMatch(code,/action="preview"|stopPreview/)
  assert.ok(code.includes('if(viewers>0 && !previewWatching)Tell('))
})
