import test from 'node:test'
import assert from 'node:assert/strict'
import {advertise} from './server/advertise.mjs'
import {discover} from './packages/client-core/discovery.mjs'

function mock(services = []) {
  const calls = []
  const client = {
    find(params) {
      calls.push(['find', params])
      return {services, stop: () => calls.push('stop')}
    },
    publish(params) {
      calls.push(['publish', params])
      return {stop(done) { calls.push('stop'); done() }}
    },
    destroy() { calls.push('destroy') }
  }
  return {calls, client, bonjour: () => client}
}

const lan = {type: 'cloudwork', protocol: 'tcp', port: 7576, host: 'Home.local.'}
const peer = {Online: true, Tags: ['tag:cloudwork'], DNSName: 'Work.example.ts.net.'}
const invalid = [null, 99, '', 'localhost', '.x', 'a..b', 'x-.a', '-x.a', '_srv', '127.0.0.1',
  '0x7f000001', '[::1]', 'x:80', 'user@x', 'x/y', 'x%20y', 'x?foo', 'x#x', 'a\nb',
  'x'.repeat(64)+'.local', 'a.'.repeat(127)+'t']

test('发现：只查一个服务和一次本地状态，按 DNS 去重并清理', async () => {
  const {calls, bonjour} = mock([lan, {...lan, host: 'work.EXAMPLE.ts.net'}, {...lan, port: 8080},
    {...lan, host: 'other.local', protocol: 'udp'}, {...lan, host: 'wrong.local', type: 'http'}])
  let cmd
  const exec = async (...args) => {
    cmd = args
    const Peer = {a: peer, b: {...peer, DNSName: 'backup.ts.net'},
      c: {...peer, DNSName: 'offline.ts.net', Online: false},
      d: {...peer, DNSName: 'other.ts.net', Tags: ['tag:cloudworker']},
      e: {...peer, DNSName: 'string.ts.net', Tags: 'tag:cloudwork'}}
    return {stdout: JSON.stringify({Peer, Self: {...peer, DNSName: 'self.ts.net'}})}
  }
  assert.deepEqual(await discover({bonjour, exec, timeoutMs: 5}), [
    'wss://backup.ts.net:7576/device', 'wss://home.local:7576/device', 'wss://work.example.ts.net:7576/device'
  ])
  assert.deepEqual(cmd.slice(0, 2), ['tailscale', ['status','--json']])
  assert.equal(cmd[2].timeout, 5)
  assert.deepEqual(calls, [['find', {type: 'cloudwork', protocol: 'tcp'}], 'stop', 'destroy'])
})

test('两类来源均拒绝非法名称；广播不接受其他路径、协议、端口或认证参数', async () => {
  const fake = mock(invalid.map(host => ({...lan, host})))
  const Peer = Object.fromEntries(invalid.map((DNSName,i) => [i,{...peer,DNSName}]))
  const exec = async () => ({stdout:JSON.stringify({Peer})})
  assert.deepEqual(await discover({...fake, exec, timeoutMs: 1}), [])
  for (const value of ['ws://x:7576/device', 'wss://x:1/device', 'wss://x:7576/device?q',
    'wss://x:7576/test', 'wss://user@x:7576/device', 'wss://127.0.0.1:7576/device']) {
    assert.throws(() => advertise(value, fake), TypeError)
  }
  assert.equal(fake.calls.length, 3)
})

test('任一发现方式失败不妨碍另一方式，异常销毁资源', async () => {
  const fake = mock([lan])
  const failed = () => {throw Error('unavailable')}
  assert.deepEqual(await discover({...fake,exec:failed,timeoutMs:1}), ['wss://home.local:7576/device'])
  fake.client.find = failed
  const exec = async () => ({stdout:JSON.stringify({Peer:{peer}})})
  assert.deepEqual(await discover({...fake,exec}), ['wss://work.example.ts.net:7576/device'])
  assert.deepEqual(await discover({bonjour:failed,exec:async()=>({stdout:'{'})}), [])
  assert.deepEqual(fake.calls.slice(-2), ['destroy','destroy'])
})

test('广播：只发布主机和固定端口，清理幂等，发布失败时回收', () => {
  const fake = mock()
  const url = 'wss://HOME.local:7576/device'
  const stop = advertise(url, fake)
  stop(); stop()
  assert.deepEqual(fake.calls, [['publish', {...lan, host:'home.local', name:'home.local'}], 'stop', 'destroy'])
  fake.client.publish = () => {throw Error('failed')}
  assert.throws(() => advertise(url, fake), /failed/)
  assert.deepEqual(fake.calls.slice(-2), ['destroy','destroy'])
})

test('广播停止未收到回执时仍能超时清理，迟到回执不重复销毁', async () => {
  const fake = mock()
  let done
  fake.client.publish = () => ({stop(cb) {done = cb}})
  advertise('wss://home.local:7576/device', fake)()
  await new Promise(resolve => setTimeout(resolve, 520))
  assert.deepEqual(fake.calls, ['destroy'])
  done()
  assert.deepEqual(fake.calls, ['destroy'])
})
test('自定义广播名只用于显示，不能替换地址',async()=>{
  const url='wss://home.local:7576/device', fake=mock()
  advertise(url,{...fake,label:'工作室'})()
  assert.equal(fake.calls[0][1].txt.label,'工作室')
  const names={}, sources=mock([{...lan,txt:{label:'工作室'}},{...lan,host:'invalid.local',txt:{label:'a\nb'}}])
  assert.deepEqual(await discover({...sources,names,timeoutMs:1,exec:async()=>({stdout:'{}'})}),[url,'wss://invalid.local:7576/device'])
  assert.deepEqual(names,{[url]:'工作室'})
})
test('Tailnet 列表按节点短名显示，连接仍使用完整地址',async()=>{
  const names={}, fake=mock()
  const exec=async()=>({stdout:JSON.stringify({Peer:{one:{...peer,HostName:'old-pc'}}})})
  const urls=await discover({...fake,names,exec,timeoutMs:1})
  assert.deepEqual(urls,['wss://work.example.ts.net:7576/device'])
  assert.equal(names[urls[0]],'work')
})
