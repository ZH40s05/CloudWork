import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'

test('管理页区分授权、系统服务与接收主控，提示不写状态或触发维护',()=>{
  const html=readFileSync(new URL('../../server/index.html',import.meta.url),'utf8')
  const start=html.indexOf('const usbInputs='),end=html.indexOf('for(const [key,input] of Object.entries(usbInputs))input.onchange',start)
  assert.ok(start>0&&end>start)
  const elements={}
  const render=runInNewContext(html.slice(start,end)+';showUsb',{el:name=>elements[name]??={}})
  const hint=elements['#server-usb-state']
  const show=(available,canImport)=>render({enabled:false,receive:true,available,descriptor:{platform:'win32',canImport}})
  show(false,false);assert.match(hint.textContent,/组件未响应/)
  show(true,false);assert.match(hint.textContent,/接收主控未就绪/)
  assert.equal(elements['#server-usb-enabled'].checked,false)
  assert.equal(elements['#server-usb-receive'].checked,true)
  show(true,true);assert.equal(hint.textContent,'接收已就绪')
  render({enabled:false,receive:false,available:true,descriptor:{platform:'linux'}})
  assert.equal(hint.hidden,true)
})

test('服务端本机维护只出现在本机原生界面；网页消息不能进入安装流程',()=>{
  const read=file=>readFileSync(new URL('../../'+file,import.meta.url),'utf8')
  const host=read('apps/windows-server/ServerApp.cs')
  assert.match(host,/安装或修复共享组件….*PrepareUsb[(]false[)]/)
  assert.match(host,/启用接收主控….*PrepareUsb[(]true[)]/)
  assert.ok(host.includes('usbMaintenanceSha256'))
  const web=host.slice(host.indexOf('void WebState('),host.indexOf('void WebCommand('))
  assert.ok(web.includes('WebMessageAsJson'))
  assert.doesNotMatch(web,/PrepareUsb|InstallUsb|EnableReceiver|HandleAction|retryUsb|retryReceiver/)
  assert.match(host,/case "retryUsb":if\(!showWeb&&Visible\)PrepareUsb\(false\)/)
  assert.match(host,/case "retryReceiver":if\(!showWeb&&Visible&&receiverFailed\)PrepareUsb\(true\)/)
  for(const file of ['server/local-usb.mjs','apps/windows-server/setup.ps1','deploy/windows-server.ps1'])
    assert.doesNotMatch(read(file),/--install|--receiver-|Start-Process.*RunAs/i)
})
