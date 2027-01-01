import desktop from './cua-0.59.3.json' with {type:'json'}
import {sshTool} from '../packages/protocol/ssh.mjs'

// Shell protocol is a signed device RPC, never an SSH server or an adb connection.
export const androidTool={name:'android_exec',description:'仅 Android 受控端：在应用 UID 下用 /system/bin/sh 执行一条命令；无 root、adb 或交互终端。参数 command、timeoutMs；返回退出码与有界输出，超时不重放。',inputSchema:sshTool.inputSchema}
export function androidProfile(m,tls){
  if(m.platform!=='android'&&m.mobileV===undefined&&m.policyV!==3)return null
  const p=m.policy
  if(!tls||m.mobileV!==1||m.policyV!==3||m.platform!=='android'||!m.publicKey||m.assistPin!==undefined||m.dev||
     m.sshExec||m.usb||m.monitorV||m.previewV||!Array.isArray(m.tools)||m.tools.length||
     !p||p.master!==true||p.ssh!==false||p.usb!==false||p.usbReceive!==false||
     !['command','screen','cua','foreground'].every(k=>typeof p[k]==='boolean')||
     p.foreground!==p.cua||p.cua&&!p.screen||!p.command&&!p.screen)throw Error('Android 授权不符合要求')
  const names=['get_guide']
  if(p.screen)names.push('get_desktop_state')
  if(p.cua)names.push('run_steps')
  return {policy:{master:true,ssh:false,usb:false,usbReceive:false,cua:p.cua,foreground:p.cua,command:p.command,screen:p.screen},
    traits:{platform:'android',shell:p.command?'/system/bin/sh (app UID)':null,screen:p.screen,input:p.cua},
    tools:[...p.command?[androidTool]:[],...desktop.filter(t=>names.includes(t.name))]}
}
