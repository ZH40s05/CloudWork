import {createHash,randomUUID} from 'node:crypto'
import {execFileSync,spawn} from 'node:child_process'
import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync,unlinkSync} from 'node:fs'
import {join,dirname,resolve} from 'node:path'
import {homedir} from 'node:os'

const targets={
  chrome:['Google/Chrome','google-chrome','Google Chrome','chrome.exe','chrome'],
  edge:['Microsoft/Edge','microsoft-edge','Microsoft Edge','msedge.exe','edge'],
  chromium:['Chromium','chromium','Chromium','chromium.exe','chrome'],
  brave:['BraveSoftware/Brave-Browser','BraveSoftware/Brave-Browser','Brave Browser','brave.exe','brave']
}
const devKey='MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAnREuYCd17B2r+vDb78PU82tzutuwtLFhe4yOy6KzF8X+3fUe/mz0kDGHuIO+Wbg8k5PcAdNjN0iGFeuvKK5Yt4WDqEK2QKa11C5G5JB4WgfHYgxuK8VIkxRfBdEZ2lIOnoybfIfcl89l+3mZ0bb5Q5asAtGSgiF6n90R1nSvENtqUSfAnU5p4N3geeKdEMcCR+fhTRD3QHdzYOpa5TEdxRyjMs9UcvH5IjVMnFzBmo3QIMzwzGvzRr3q+KeHUeoU1ZGV8ItmNeBD+2v/fOr9F4m1Rd3zn2wX6ET3yZq8qorbzx3W46/dnD8qwEN63S4DphI4qxzgVRfz64gPeBjbuwIDAQAB'
const source=join(import.meta.dirname,'../browser-extension')
export const validTarget=id=>Object.hasOwn(targets,id)
export function browserInfo(target){
  return {label:targets[target]?.[2],help:validTarget(target)?targets[target][4]+'://extensions/':''}
}
export function locations(root,target,dev,platform=process.platform){
  if(!validTarget(target))throw Error('请选择支持的浏览器')
  const [family,linux,mac]=targets[target],host='io.cloudwork.browser'+(dev?'_dev':'')
  const dir=resolve(root,'browser',target),extension=join(dir,'extension')
  const win=platform==='win32',darwin=platform==='darwin'
  const base=darwin?join(homedir(),'Library','Application Support',target==='chrome'?family:target==='brave'?family:mac):
    join(process.env.CHROME_CONFIG_HOME||process.env.XDG_CONFIG_HOME||join(homedir(),'.config'),linux)
  const registry='HKCU\\Software\\'+family.replaceAll('/','\\')+'\\NativeMessagingHosts\\'+host
  const manifest=join(win?dir:join(base,'NativeMessagingHosts'),host+'.json')
  const launcher=join(dir,win?'cloudwork-host.cmd':'cloudwork-host')
  return {dir,extension,host,registry,manifest,launcher,win}
}
export function atomic(file,data,mode=0o600){
  mkdirSync(dirname(file),{recursive:true,mode:0o700})
  const tmp=file+'.'+randomUUID()
  writeFileSync(tmp,data,{mode,flag:'wx',flush:true});renameSync(tmp,file)
}
const reg=args=>execFileSync(join(process.env.SystemRoot,'System32','reg.exe'),args,{encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','ignore'],timeout:4500})
function registered(key){
  try{return reg(['query',key,'/ve']).split('REG_SZ').at(-1).trim()}catch{return ''}
}
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'"
export function prepare(loc,dev,register){
  const {dir,extension,host,manifest,registry,launcher,win}=loc
  if(register&&existsSync(manifest)&&JSON.parse(readFileSync(manifest)).path!==launcher)throw Error('该浏览器已有另一处 CloudWork 注册，请先从原客户端移除')
  if(register&&win){const old=registered(registry);if(old&&old!==manifest)throw Error('已存在其他 CloudWork 浏览器注册')}
  const meta=JSON.parse(readFileSync(join(source,'manifest.json')))
  if(dev){meta.key=devKey;meta.name+=' Dev'}
  const id=createHash('sha256').update(Buffer.from(meta.key,'base64')).digest('hex').slice(0,32).replace(/./g,c=>String.fromCharCode(97+parseInt(c,16)))
  const origin='chrome-extension://'+id+'/'
  const child=join(dir,'native.mjs')
  const wrapper=win?'@echo off\r\nsetlocal DisableDelayedExpansion\r\nchcp 65001 >nul\r\n"'+process.execPath.replaceAll('%','%%')+'" "%~dp0native.mjs" "%~1"\r\n':
    '#!/bin/sh\nexec '+quote(process.execPath)+' '+quote(child)+' "$1"\n'
  atomic(child,readFileSync(join(import.meta.dirname,'native.mjs')))
  atomic(launcher,wrapper,0o700)
  for(const file of ['worker.js','page.js'])atomic(join(extension,file),readFileSync(join(source,file)))
  atomic(join(extension,'channel.js'),`globalThis.CW_HOST=${JSON.stringify(host)}\n`)
  atomic(join(extension,'manifest.json'),JSON.stringify(meta,null,2))
  if(register){
    atomic(manifest,JSON.stringify({name:host,description:meta.name,path:launcher,type:'stdio',allowed_origins:[origin]}))
    if(win)reg(['add',registry,'/ve','/t','REG_SZ','/d',manifest,'/f'])
  }
  return origin
}
export function unregister(loc){
  const {manifest,registry,win,launcher}=loc
  if(win&&registered(registry)===manifest)reg(['delete',registry,'/ve','/f'])
  if(existsSync(manifest)&&JSON.parse(readFileSync(manifest)).path===launcher)unlinkSync(manifest)
}
export async function openLocal(target,folder){
  const [,,mac,exe]=targets[target],url=browserInfo(target).help
  let app,args
  if(process.platform==='win32'){
    const system=process.env.SystemRoot
    app=join(system,'explorer.exe');args=[folder]
    if(!folder){
      const key='Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\'+exe
      app=registered('HKCU\\'+key)||registered('HKLM\\'+key)
      if(!app||!existsSync(app))throw Error('请手动在所选浏览器地址栏打开扩展页')
      args=[url]
    }
  }else if(process.platform==='darwin'){app='/usr/bin/open';args=folder?[folder]:['-a',mac,url]}
  else{app=folder?'xdg-open':target==='brave'?'brave-browser':targets[target][1];args=[folder||url]}
  await new Promise((ok,fail)=>{
    const child=spawn(app,args,{detached:true,stdio:'ignore',windowsHide:true})
    child.once('error',()=>fail(Error('无法自动打开，请使用下方地址和目录手动安装')))
    child.once('spawn',()=>{child.unref();ok()})
  })
}
