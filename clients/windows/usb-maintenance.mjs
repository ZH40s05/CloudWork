import {readFileSync} from 'node:fs'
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
