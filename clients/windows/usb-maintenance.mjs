import {readFileSync,existsSync} from 'node:fs'
import {windowsUsbState} from '../../packages/protocol/usb-endpoint.mjs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {spawn} from 'node:child_process'
import {once} from 'node:events'

// This is a tray-only action. The package pins the export-only maintenance executable;
// do not fall back to an earlier helper that also creates a virtual host controller.
async function runMaintenance(app,operation,start=spawn){
  if(!['install','remove'].includes(operation))throw Error('无效的 USB 组件操作')
  const file=join(app,'CloudWorkUsbHelper.exe')
  const {usbMaintenanceSha256}=JSON.parse(readFileSync(join(app,'package.json'),'utf8'))
  if(createHash('sha256').update(readFileSync(file)).digest('hex')!==usbMaintenanceSha256)
    throw Error('USB 系统服务版本与客户端不匹配，请使用完整安装包。')
  const args=operation==='install'?['--install','--app',app]:['--uninstall']
  const child=start(file,args,{cwd:app,windowsHide:true,stdio:'ignore',shell:false})
  const [code]=await once(child,'exit')
  return code
}

function maintenanceError(code){
  if(code===3)return '已取消管理员授权。'
  if(code===7)return 'USB 组件正在维护，请稍后再试。'
  return 'USB 组件维护失败（'+code+'）。'
}

export async function maintainUsb(app,operation,start){
  const code=await runMaintenance(app,operation,start)
  if(code!==0)return maintenanceError(code)
  return operation==='install'?'USB 系统服务已安装。':'USB 系统服务已移除。'
}

// Only explicit local enable or retry can provision a controller. A retry must not
// turn an unresponsive pipe into service installation or replace an existing controller.
export async function prepareReceiver(app,pipe,current,{inspect=windowsUsbState,start=spawn,install=runMaintenance,
  installed=()=>!process.env.ProgramFiles||existsSync(join(process.env.ProgramFiles,'CloudWork','CloudWorkUsbHelper.exe'))}={}){
  let state=await inspect(pipe)
  if(state==='missing'&&current()&&!installed()){
    const code=await install(app,'install')
    state=await inspect(pipe)
    if(state==='missing'&&code!==0)throw Error(maintenanceError(code))
  }
  if(state==='ready'||!current())return
  if(state!=='controller')throw Error('USB 系统服务未响应，请在托盘菜单中检查 USB 组件。')
  const child=start(join(app,'CloudWork.exe'),['--receiver-enable'],{cwd:app,windowsHide:true,stdio:'ignore',shell:false})
  const [code]=await once(child,'exit')
  if(code===3)throw Error('已取消管理员授权。')
  if(code===17)throw Error('请重启 Windows 后再开启接收。')
  if(code===11)throw Error('上次安装中断。请在设备管理器中检查 USB 接收主控。')
  if(code!==0&&code!==10)throw Error('接收主控安装失败（'+code+'）。')
  if(await inspect(pipe)!=='ready')throw Error('接收主控未就绪。请在设备管理器中检查主控状态。')
}
