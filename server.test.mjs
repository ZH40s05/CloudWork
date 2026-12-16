import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {settings} from './server/hub.mjs'

test('原生服务默认回环；公开设备入口必须有完整 TLS 配置',()=>{
  const s=settings({})
  assert.throws(()=>settings({CW_DEVICE_BIND:'0.0.0.0'}),/需要/)
  assert.throws(()=>settings({CW_DEVICE_BIND:'localhost'}),/IPv4/)
  assert.equal(settings({CW_DEVICE_BIND:'100.64.0.1',CW_CERT:'package.json',CW_KEY:'package.json'}).edgeHost,'100.64.0.1')
  assert.equal(s.webHost,'127.0.0.1');assert.equal(s.edgeHost,'127.0.0.1')
  assert.throws(()=>settings({CW_CERT:'a'}),/CW_KEY/)
  assert.throws(()=>settings({CW_KEY:'a'}),/CW_CERT/)
  assert.throws(()=>settings({CW_PUBLIC_URL:'wss://example.org:7576/device'}),/需要/)
  assert.equal(settings({CW_WEB_PORT:'8000',CW_DEVICE_PORT:'8001'}).edgeHost,'127.0.0.1')
  assert.equal(settings({CW_WEB_PORT:'17575'}).webPort,17575)
  assert.throws(()=>settings({CW_DEVICE_PORT:'7575'}),/端口/)
  assert.throws(()=>settings({CW_WEB_PORT:'0'}),/端口/)
})

test('两侧运行时的本地依赖保持单向，客户不引用服务端，服务端不引用设备',()=>{
  function visit(url,exclude,seen=new Set()){
    if(seen.has(url.href))return
    seen.add(url.href)
    assert.doesNotMatch(url.pathname,exclude)
    const code=readFileSync(url,'utf8')
    for(const [,file] of code.matchAll(/from ['"](\.[^'"]+)['"]/g)) visit(new URL(file,url),exclude,seen)
  }
  for(const f of ['tray','desktop-check']) visit(new URL('./clients/windows/'+f+'.mjs',import.meta.url),/\/server\//)
  visit(new URL('./server/hub.mjs',import.meta.url),/\/(clients|client-core)\//)
})
