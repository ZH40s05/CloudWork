import {readFileSync,existsSync} from 'node:fs'
import {windowsUsbState} from '../../packages/protocol/usb-endpoint.mjs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {spawn} from 'node:child_process'
import {once} from 'node:events'

// This is a tray-only action. The package pins the export-only maintenance executable;
// do not fall back to an earlier helper that also creates a virtual host controller.
export async function maintainUsb(app,operation,start=spawn){
  if(!['install','remove'].includes(operation))throw Error('无效的 USB 组件操作')
  const file=join(app,'CloudWorkUsbHelper.exe')
  const {usbMaintenanceSha256}=JSON.parse(readFileSync(join(app,'package.json'),'utf8'))
  if(createHash('sha256').update(readFileSync(file)).digest('hex')!==usbMaintenanceSha256)
    throw Error('USB 助手版本与客户端不匹配，请使用完整安装包。')
  const args=operation==='install'?['--install','--app',app]:['--uninstall']
  const child=start(file,args,{cwd:app,windowsHide:true,stdio:'ignore',shell:false})
  const [code]=await once(child,'exit')
  if(code===3)return '已取消管理员授权，未执行 USB 维护。'
  if(code===7)return '已有 USB 维护任务，请稍后再试。'
  if(code!==0)return 'USB 维护未完成，请检查管理员授权、服务占用或随包文件。'
  return operation==='install'?'助手已安装。导出包已暂存；接收需要已有可用主控。':'助手服务已移除。保留系统驱动和用户数据。'
}

// A local off→on gesture is the only provisioning trigger. Never promote a transient
// pipe error to a service repair or replace an existing controller.
export async function prepareReceiver(app,pipe,current,{inspect=windowsUsbState,start=spawn,install=maintainUsb,
  installed=()=>!process.env.ProgramFiles||existsSync(join(process.env.ProgramFiles,'CloudWork','CloudWorkUsbHelper.exe'))}={}){
  let state=await inspect(pipe)
  if(state==='missing'&&current()&&!installed()){
    const result=await install(app,'install')
    state=await inspect(pipe)
    if(state==='missing')throw Error(result)
  }
  if(state==='ready'||!current())return
  if(state!=='controller')throw Error('USB 助手未响应，请先检查本机 USB 组件。')
  const child=start(join(app,'CloudWork.exe'),['--receiver-enable'],{cwd:app,windowsHide:true,stdio:'ignore',shell:false})
  const [code]=await once(child,'exit')
  if(code===3)throw Error('已取消管理员授权，未开启接收。')
  if(code===17)throw Error('Windows 要求重启后再开启接收。')
  if(code===11)throw Error('上次主控安装中断，不会重复绑定，请检查设备管理器。')
  if(code!==0&&code!==10)throw Error('接收主控安装未完成（'+code+'），不会自动重试。')
  if(await inspect(pipe)!=='ready')throw Error('接收主控已存在但尚未就绪，请检查 USB 组件。')
}
