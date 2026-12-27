import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import test from 'node:test'
import {createMonitor,processRows,macCounters,linuxPower,macPower} from './packages/monitor/monitor.mjs'

test('电池：无电池与外设不显示，区分放电、接电限充、已满与未知',()=>{
  assert.deepEqual(linuxPower([{TYPE:'Battery',SCOPE:'Device'},{TYPE:'Battery',PRESENT:'0'}]),{})
  const bat={TYPE:'Battery',CAPACITY:'0',STATUS:'Discharging',POWER_NOW:'12000000'}
  assert.deepEqual(linuxPower([bat]),{battery:0,batteryState:'discharging',batteryWatts:12})
  assert.equal(linuxPower([{...bat,STATUS:'Not charging'},{TYPE:'Mains',ONLINE:'1'}]).batteryState,'plugged')
  assert.equal(linuxPower([{...bat,STATUS:'Not charging'}]).batteryState,'unknown')
  assert.equal(linuxPower([{...bat,STATUS:'Full'}]).batteryState,'full')
  assert.deepEqual(macPower('AC Power'),{})
  for(const [mode,state] of [['discharging','discharging'],['charging','charging'],['charged','full'],['not charging','plugged']]){
    assert.deepEqual(macPower('AC Power\n -InternalBattery-0 (id=22) 64%; '+mode+';'),{battery:64,batteryState:state})
  }
})

test('Unix 进程详情只保留短名称、规范数值并按驻留内存限制条数',()=>{
  const data=processRows(' 10 123 0.5 /Applications/App Name.app/run helper\nnot a row\n 12 1000 121.2 bash')
  assert.deepEqual(data,[{pid:12,name:'bash',mem:1024000,cpu:100},{pid:10,name:'run helper',mem:125952,cpu:0.5}])
  assert.equal(processRows('1 200 10.0 worker\n'.repeat(80)).length,20)
})
test('macOS 同网卡按链路行计数，忽略地址行和不识别的布局',()=>{
  const c=macCounters('Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll\nen0 1500 <Link#4> 01:02 1 0 202 4 0 888 0\nen0 1500 10/8 10.0.0.1 1 0 444 4 0 555 0')
  assert.deepEqual(c.get('en0'),{rx:202,tx:888});assert.equal(macCounters('oops').size,0)
})

// Deterministic counters and in-memory pipes only: no host queries or subprocesses.
function harness(t){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1700000000000})
  const children=[],frames=[],commands=[]
  const wire={bytesRead:100,bytesWritten:90,localAddress:'127.0.0.1',remoteAddress:'::1'}
  let spent=0
  const host={
    cpus:()=>[{model:'test chip',times:{user:spent,sys:0,nice:0,idle:3*spent,irq:0}}],
    totalmem:()=>1024,freemem:()=>324,uptime:()=>900,version:()=>'fixture',arch:()=>'x64',
    networkInterfaces:()=>({eth:[{internal:false,address:'127.0.0.2'}]})
  }
  function launch(exe,args,opts){
    const child=Object.assign(new EventEmitter(),{
      exe,args,opts,stdin:new PassThrough(),stdout:new PassThrough(),kills:0,kill(){this.kills++}
    })
    child.stdin.on('data',chunk=>commands.push(chunk.toString()))
    children.push(child);return child
  }
  const monitor=createMonitor({launch,host,platform:'win32',socket:()=>({_socket:wire}),now:Date.now,report:data=>frames.push(data)})
  async function tick(ms=0){spent+=ms;t.mock.timers.tick(ms);await Promise.resolve()}
  async function reply(data){
    const child=children.at(-1),raw=Buffer.from(JSON.stringify(data)+'\r\n')
    const split=Math.max(1,raw.indexOf('适')+1)
    child.stdout.write(raw.subarray(0,split));child.stdout.write(raw.subarray(split))
    await Promise.resolve()
  }
  t.after(()=>monitor.stop())
  return {children,frames,commands,wire,monitor,tick,reply}
}

test('监控：单持久进程、UTF-8 分帧、容量及独立网卡和连接速率',async t=>{
  const {children,frames,commands,wire,monitor,tick,reply}=harness(t)
  monitor.start();monitor.start()
  assert.equal(children.length,1);assert.deepEqual(commands,['sample\n'])
  const [{exe,args,opts}]=children
  assert.match(exe,/powershell\.exe$/i);assert.match(args.at(-1),/monitor\.ps1$/)
  assert.equal(opts.windowsHide,true);assert.equal(opts.shell,false)
  const data={info:{os:'Windows 11',cores:1,charging:false,battery:60,batteryState:'discharging',batteryWatts:7.839,disks:[{name:'C:',total:200,free:80},{name:'D:',total:400,free:220}],serial:'private'},
    interfaces:[{name:'适配器',rx:5,tx:20,addresses:['::1'],up:true,speed:1000,type:'Ethernet'}],read:5,write:10}
  await reply(data)
  const first=frames[0]
  assert.equal(first.info.os,'Windows 11');assert.equal(first.info.remoteAddress,'::1')
  assert.equal(first.info.interfaces[0].name,'适配器');assert.equal(first.info.charging,false)
  assert.equal(first.info.serial,undefined);assert.equal(first.sample.memUsed,700)
  assert.equal(first.info.batteryState,'discharging');assert.equal(first.info.batteryWatts,7.8)
  assert.equal(first.sample.diskTotal,600);assert.equal(first.sample.diskUsed,300)
  assert.equal(first.sample.rx,undefined);assert.equal(first.sample.cpu,undefined)
  await tick(4999);assert.equal(commands.length,1);await tick(1)
  wire.bytesRead+=500;wire.bytesWritten+=5;data.interfaces[0].rx+=5000;data.interfaces[0].tx+=4000
  await reply({...data,read:105,write:85,gpu:17.34})
  const {info,sample}=frames[1]
  assert.equal(info,undefined);assert.equal(sample.cpu,25);assert.equal(sample.gpu,17.3)
  assert.deepEqual([sample.cwRx,sample.cwTx,sample.read,sample.write],[100,1,20,15])
  assert.equal(sample.rx,1000);assert.equal(sample.tx,800)
  assert.deepEqual(sample.interfaces,[{name:'适配器',rx:1000,tx:800}])
  await tick(5000);data.interfaces[0].rx=5;await reply(data)
  assert.equal(frames[2].sample.rx,undefined);assert.equal(frames[2].sample.read,undefined)
  assert.equal(children.length,1)
})

test('监控：详情短时提频，进程按需且去除额外字段，退回基础周期',async t=>{
  const {commands,frames,monitor,tick,reply}=harness(t)
  const data={processes:[{name:'编辑器',pid:55,cpu:23,mem:1200,command:'secret'},{name:'',pid:-1}]}
  monitor.detail(true);monitor.start();await reply(data);assert.equal(frames[0].processes,undefined)
  for(let n=0;n<100;n++)monitor.detail(true)
  await tick(1499);assert.equal(commands.length,1);await tick(1);await reply(data)
  assert.equal(commands[1],'processes\n');assert.deepEqual(frames[1].processes,[{name:'编辑器',pid:55,cpu:23,mem:1200}])
  monitor.detail(true);monitor.detail('not a command')
  for(let n=0;n<5;n++){await tick(1500);await reply(data)}
  assert.equal(commands.filter(x=>x==='processes\n').length,1)
  const count=commands.length;await tick(4999);assert.equal(commands.length,count);await tick(1);assert.equal(commands.length,count+1)
})

test('监控：暂停终止占用且丢弃迟到回复；恢复重新建立基线',async t=>{
  const {monitor,commands,children,frames,tick,reply}=harness(t)
  monitor.start();const [first]=children
  await tick(3000);monitor.stop();monitor.stop();assert.equal(first.kills,1)
  monitor.detail(true);await tick(40000);assert.equal(commands.length,1)
  monitor.start();first.stdout.emit('data','{}\n');first.emit('close')
  await reply({});assert.equal(frames.length,1);assert.ok(frames[0].info)
  assert.equal(frames[0].sample.read,undefined);assert.equal(children[1].kills,0)
  assert.equal(commands[1],'sample\n')
})

test('监控：无响应或坏帧可降级，忙时不叠加请求，不循环拉起',async t=>{
  const {monitor,children,commands,frames,tick}=harness(t)
  monitor.start();monitor.detail(true)
  await tick(11000);assert.equal(commands.length,1);await tick(1000)
  assert.equal(children[0].kills,1);assert.equal(frames[0].sample.memUsed,700)
  await tick(5000);assert.equal(children.length,1)
  await tick(60000);assert.equal(children.length,2)
  children[1].stdout.write('{bad json}\n');await Promise.resolve()
  assert.equal(children[1].kills,1);assert.equal(frames.at(-1).sample.gpu,undefined)
  await tick(5000);assert.equal(children.length,2)
})

test('监控：多虚拟网卡不超过帧配额，慢查询不会追发或覆盖新会话',async t=>{
  const {monitor,children,frames,commands,tick,reply}=harness(t)
  const row={name:'适配器'.repeat(30),addresses:Array(10).fill('2001:db8::'.repeat(9))}
  monitor.start();monitor.detail(true);await tick(3500)
  await reply({interfaces:Array(100).fill(row)})
  assert.ok(Buffer.byteLength(JSON.stringify({monitor:frames[0]}))<65536)
  assert.ok(frames[0].info.interfaces.length<=24)
  await tick(1000);assert.equal(commands.length,1)
  await tick(50);assert.equal(commands.length,2)
  children[0].stdout.write('x'.repeat(131073));await Promise.resolve()
  assert.equal(children[0].kills,1);assert.equal(frames[1].sample.memUsed,700)
})
