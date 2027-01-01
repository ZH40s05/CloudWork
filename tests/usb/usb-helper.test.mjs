import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn,execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {existsSync,mkdtempSync,mkdirSync,readFileSync,readdirSync,readlinkSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createConnection,createServer} from 'node:net'
import {fileURLToPath} from 'node:url'
import {usbManager} from '../../packages/protocol/usb-endpoint.mjs'
import {unframe} from '../../packages/protocol/usb.mjs'

const helperFile=fileURLToPath(new URL('../../deploy/usbip/cloudwork-usbip-helper.py',import.meta.url))
const installFile=fileURLToPath(new URL('../../deploy/usbip/install.sh',import.meta.url))
const linux=process.platform==='linux'
const empty={code:0,out:'',err:''}
const jsonLine=argv=>Buffer.from(JSON.stringify({argv})+'\n')
const op=(code,status=0)=>{const header=Buffer.alloc(8);header.writeUInt16BE(0x0111);header.writeUInt16BE(code,2);header.writeUInt32BE(status,4);return header}
const request=busid=>Buffer.concat([op(0x8003),Buffer.from(busid.padEnd(32,'\0'))])
function descriptor(busid,speed=5){
  const descriptor=Buffer.alloc(312)
  descriptor.write(busid,256);descriptor.writeUInt32BE(3,288);descriptor.writeUInt32BE(7,292);descriptor.writeUInt32BE(speed,296)
  return descriptor
}

// Patch only the fake kernel ABI. All helper protocol and socket traffic is real.
const fakeKernel=[
  "import os, runpy, socket, sys, threading",
  "main = runpy.run_path(sys.argv.pop(1))['main']",
  "env = main.__globals__",
  "write = env['write_text']",
  "def raw_kernel(fd):",
  "    with socket.socket(fileno=os.dup(int(fd))) as peer:",
  "        peer.sendall(b'kernel')",
  "        while True:",
  "            data = peer.recv(4096)",
  "            if not data: break",
  "            peer.sendall(data[::-1])",
  "def fake_write(path, value):",
  "    write(path, value)",
  "    name = os.path.basename(path)",
  "    if name == 'usbip_sockfd':",
  "        peer = socket.socket(fileno=os.dup(int(value)))",
  "        def use_peer():",
  "            with peer: raw_kernel(peer.fileno())",
  "        threading.Thread(target=use_peer, daemon=True).start()",
  "    elif name == 'attach':",
  "        slot, fd, devid, speed = map(int, value.split())",
  "        rows = os.path.join(os.path.dirname(path), 'status')",
  "        lines = open(rows).read().splitlines()",
  "        with open(rows, 'w') as status:",
  "            status.write(chr(10).join(f'{r.split()[0]} {slot:04} 006 {speed:03} {devid:08x} {fd:06} 4-1' if r.split()[1].isdigit() and int(r.split()[1]) == slot else r for r in lines) + chr(10))",
  "    elif name in ('bind', 'rebind', 'unbind'):",
  "        device = env['device_path'](value)",
  "        link = os.path.join(device, 'driver')",
  "        if os.path.islink(link): os.unlink(link)",
  "        if name != 'unbind': os.symlink(env['path']('bus', 'usb', 'drivers', 'usbip-host' if name == 'bind' else 'usb'), link)",
  "        with open(os.path.join(env['SYS'], 'event-log'), 'a') as log: log.write(name+' '+value+chr(10))",
  "env['write_text'] = fake_write",
  "main()",
].join('\n')

function put(file,data=''){mkdirSync(join(file,'..'),{recursive:true});writeFileSync(file,data)}
function fixture(root,{vhci,hostReady}){
  const host=join(root,'bus/usb/drivers/usbip-host'),sysusb=join(root,'bus/usb/drivers/usb')
  for(const attr of ['match_busid','bind','unbind','rebind'])if(attr!=='match_busid'||hostReady)put(join(host,attr))
  put(join(sysusb,'unbind'));put(join(root,'bus/usb/drivers_probe'))
  for(const [busid,devnum,driver] of [['1-2','4','usbip-host'],['1-3','5','usb'],['1-4','6','usb']]){
    const device=join(root,'bus/usb/devices',busid)
    const attrs={busnum:'1',devnum,idVendor:'1234',idProduct:'5678',bcdDevice:'0100',speed:'480',bDeviceClass:busid==='1-4'?'09':'00',bDeviceSubClass:'00',bDeviceProtocol:'00',bConfigurationValue:'1',bNumConfigurations:'1',bNumInterfaces:'1',usbip_status:'1',usbip_sockfd:''}
    for(const [key,value] of Object.entries(attrs))put(join(device,key),value)
    symlinkSync(driver==='usb'?sysusb:host,join(device,'driver'))
  }
  const controller=join(root,'devices/platform/vhci_hcd.0')
  put(join(controller,'status'),'hub port sta spd dev sockfd local_busid\nhs 0000 006 003 00010001 000999 1-5\nss 0001 004 000 00000000 000000 0-0\nhs 0002 004 000 00000000 000000 0-0\n')
  if(vhci)put(join(controller,'attach'))
  put(join(controller,'detach'));put(join(root,'event-log'))
  return controller
}

async function startHelper(t,{vhci=true,hostReady=true}={}){
  const dir=mkdtempSync(join(tmpdir(),'cw-usb-helper-')),sys=join(dir,'sys'),path=join(dir,'helper.sock')
  const controller=fixture(sys,{vhci,hostReady})
  const modprobe=join(dir,'mock-modprobe')
  writeFileSync(modprobe,[
    '#!/bin/sh',
    'printf "%s\n" "$1" > "$CLOUDWORK_SYSFS/load-log"',
    'case "$1" in',
    '  vhci-hcd) : > "$CLOUDWORK_SYSFS/devices/platform/vhci_hcd.0/attach" ;;',
    '  usbip-host) : > "$CLOUDWORK_SYSFS/bus/usb/drivers/usbip-host/match_busid" ;;',
    '  *) exit 9 ;;',
    'esac',''
  ].join('\n'),{mode:0o755})
  const group=execFileSync('id',['-gn'],{encoding:'utf8'}).trim()
  const child=spawn('python3',['-c',fakeKernel,helperFile,path,group],{env:{...process.env,CLOUDWORK_SYSFS:sys,CLOUDWORK_MODPROBE:modprobe},stdio:['ignore','ignore','pipe']})
  let stderr='';child.stderr.on('data',chunk=>{stderr+=chunk})
  t.after(async()=>{if(child.exitCode===null){const closed=once(child,'close');child.kill();await closed}rmSync(dir,{recursive:true,force:true})})
  for(let i=0;i<100&&!existsSync(path)&&child.exitCode===null;i++)await new Promise(resolve=>setTimeout(resolve,10))
  assert.ok(existsSync(path),'助手未创建套接字：'+stderr)
  return {dir,controller,sys,path}
}

class Stream {
  constructor(socket){
    this.socket=socket;this.buffer=Buffer.alloc(0);this.ended=false
    socket.on('data',chunk=>{this.buffer=Buffer.concat([this.buffer,chunk]);this.wake?.()})
    socket.on('close',()=>{this.ended=true;this.wake?.()})
    socket.on('error',error=>{this.error=error;this.wake?.()})
  }
  async read(size){
    const count=()=>size??(this.buffer.indexOf(10)+1||undefined)
    const usable=()=>count()!==undefined&&this.buffer.length>=count()
    if(!usable()&&!this.ended&&!this.error)await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.socket.destroy();reject(Error('助手响应超时'))},3000)
      this.wake=()=>{if(usable()||this.ended||this.error){clearTimeout(timer);this.wake=null;resolve()}}
    })
    if(!usable())throw this.error??Error('助手连接提前关闭')
    const result=this.buffer.subarray(0,count());this.buffer=this.buffer.subarray(count());return result
  }
  async ack(){return JSON.parse(await this.read())}
}
function open(path,argv,remainder=Buffer.alloc(0)){
  const socket=createConnection(path),stream=new Stream(socket)
  socket.once('connect',()=>socket.write(Buffer.concat([jsonLine(argv),remainder])))
  return stream
}
async function ask(path,argv){const peer=open(path,argv);try{return await peer.ack()}finally{peer.socket.destroy()}}

test('USB helper install stages only built-in assets without touching the host',{skip:!linux},t=>{
  const root=mkdtempSync(join(tmpdir(),'cw-usb-stage-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  const out=execFileSync('sh',[installFile,'test-cloudwork'],{env:{...process.env,CLOUDWORK_ROOT:root},encoding:'utf8'})
  assert.match(out,/staged/)
  assert.deepEqual(readdirSync(join(root,'usr/local/libexec')),['cloudwork-usbip-helper.py'])
  assert.deepEqual(readdirSync(join(root,'etc/systemd/system')).sort(),['cloudwork-usbip-helper.service','cloudwork-usbip-helper.socket'])
  assert.match(readFileSync(join(root,'etc/systemd/system/cloudwork-usbip-helper.socket'),'utf8'),/^SocketGroup=test-cloudwork$/m)
})

test('USB helper keeps list/port commands, rejects obsolete setup and never preloads modules',{skip:!linux},async t=>{
  const {path,sys}=await startHelper(t,{vhci:false})
  assert.deepEqual(await ask(path,['list','--local']),{...empty,out:'- busid 1-2 (1234:5678)\n- busid 1-3 (1234:5678)\n'})
  assert.deepEqual(JSON.parse((await ask(path,['cloudwork-status'])).out),{helper:true,builtin:true,cleanupV:2,modules:{vhci:false,usbipHost:true}})
  assert.deepEqual(await ask(path,['port']),empty)
  assert.deepEqual(await ask(path,['detach','--port','0']),empty)
  assert.equal(existsSync(join(sys,'load-log')),false)
  for(const argv of [['list'],['list','--remote','example'],['bind','--busid=1-2'],['export','../bad','bind'],['export','1-2','auto'],['cloudwork-setup'],['detach','--port','256'],['--tcp-port','9999','attach','-r','192.0.2.5','-b','1-2']]){
    assert.equal((await ask(path,argv)).code,64,JSON.stringify(argv))
  }
})

test('USB helper attaches using the remote descriptor, tracks the exact link, and leaves foreign ports alone',{skip:!linux},async t=>{
  const {path,sys,controller}=await startHelper(t,{vhci:false}),sockets=new Set()
  let showBusid='9-10'
  const tcp=createServer(socket=>{
    sockets.add(socket);socket.once('close',()=>sockets.delete(socket))
    const stream=new Stream(socket)
    stream.read(40).then(data=>{assert.deepEqual(data,request('9-10'));socket.write(Buffer.concat([op(0x0003),descriptor(showBusid)]))})
  })
  tcp.listen(0,'127.0.0.1');await once(tcp,'listening')
  t.after(()=>{for(const socket of sockets)socket.destroy();return new Promise(resolve=>tcp.close(resolve))})
  const port=tcp.address().port,args=['--tcp-port',String(port),'attach','-r','127.0.0.1','-b','9-10']
  const free=readFileSync(join(controller,'status'),'utf8')
  assert.deepEqual(await ask(path,args),{...empty,out:'1'})
  assert.equal(readFileSync(join(sys,'load-log'),'utf8'),'vhci-hcd\n')
  assert.match(readFileSync(join(controller,'attach'),'utf8'),/^1 \d+ 196615 5$/)
  assert.match((await ask(path,['port'])).out,new RegExp('Port 01:.*\n.*-> usbip://127.0.0.1:'+port+'/9-10'))
  assert.deepEqual(await ask(path,['detach','--port','0']),empty);assert.equal(readFileSync(join(controller,'detach'),'utf8'),'')
  assert.deepEqual(await ask(path,['detach','--port','1']),empty);assert.equal(readFileSync(join(controller,'detach'),'utf8'),'1')
  // The simulated sysfs has no kernel to transition the detached slot back to free.
  writeFileSync(join(controller,'status'),free)
  const owner='123e4567-e89b-12d3-a456-426614174000'
  assert.deepEqual(await ask(path,[...args,owner]),{...empty,out:'1'})
  assert.notEqual((await ask(path,['detach','--port','1'])).code,0)
  assert.notEqual((await ask(path,['release-import',owner,String(port),'9-11'])).code,0)
  assert.match((await ask(path,['port'])).out,/9-10/)
  for(let i=0;i<2;i++)assert.deepEqual(await ask(path,['release-import',owner,String(port),'9-10']),empty)
  showBusid='9-11';assert.notEqual((await ask(path,args)).code,0)
  assert.deepEqual(await ask(path,['port']),empty)
})

test('USB helper exports only the nominated busid and bridges raw bytes for shared devices',{skip:!linux},async t=>{
  const {path,sys}=await startHelper(t)
  const invalid=open(path,['export','1-2','shared'],request('1-3'));t.after(()=>invalid.socket.destroy())
  assert.deepEqual(await invalid.ack(),empty)
  const notFound=await invalid.read(8);assert.deepEqual(notFound,op(0x0003,4))
  await once(invalid.socket,'close')
  assert.equal(readFileSync(join(sys,'bus/usb/devices/1-2/usbip_sockfd'),'utf8'),'')
  const shared=open(path,['export','1-2','shared'],request('1-2'));t.after(()=>shared.socket.destroy())
  assert.deepEqual(await shared.ack(),empty)
  assert.deepEqual(await shared.read(8),op(0x0003))
  const exported=await shared.read(312)
  assert.equal(exported.subarray(256,288).toString().replace(/\0+$/,''),'1-2')
  assert.equal(exported.readUInt32BE(288),1);assert.equal(exported.readUInt32BE(292),4)
  assert.equal(exported.readUInt32BE(296),3);assert.equal(exported.readUInt16BE(300),0x1234)
  assert.equal((await shared.read(6)).toString(),'kernel')
  assert.equal((await ask(path,['export','1-2','shared'])).code,1)
  shared.socket.write(Buffer.from([0x11,0x22,0x33]))
  assert.deepEqual(await shared.read(3),Buffer.from([0x33,0x22,0x11]))
  shared.socket.destroy();await once(shared.socket,'close')
  assert.equal(readFileSync(join(sys,'event-log'),'utf8'),'')
})

test('disconnect cleans only a matching helper-owned export, not another active lease',{skip:!linux},async t=>{
  const {path,sys}=await startHelper(t)
  assert.equal((await ask(path,['export','1-3','shared'])).code,1)
  const owned=open(path,['export','1-3','bind'],request('1-3'));t.after(()=>owned.socket.destroy())
  assert.deepEqual(await owned.ack(),empty);assert.deepEqual(await owned.read(8),op(0x0003));await owned.read(312+6)
  const shared=open(path,['export','1-2','bind'],request('1-2'));t.after(()=>shared.socket.destroy())
  assert.deepEqual(await shared.ack(),empty);assert.deepEqual(await shared.read(8),op(0x0003));await shared.read(312+6)
  owned.socket.end();await once(owned.socket,'close')
  assert.equal(readFileSync(join(sys,'event-log'),'utf8'),'unbind 1-3\nbind 1-3\nunbind 1-3\nrebind 1-3\n')
  shared.socket.write('ok');assert.equal((await shared.read(2)).toString(),'ko')
  shared.socket.end();await once(shared.socket,'close')
  assert.doesNotMatch(readFileSync(join(sys,'event-log'),'utf8'),/1-2/)
})

test('wrong import never binds, and a replacement at the same busid is not reclaimed',{skip:!linux},async t=>{
  const {path,sys}=await startHelper(t,{hostReady:false})
  const wrong=open(path,['export','1-3','bind'],request('1-2'));t.after(()=>wrong.socket.destroy())
  assert.deepEqual(await wrong.ack(),empty);assert.deepEqual(await wrong.read(8),op(0x0003,4))
  await once(wrong.socket,'close')
  assert.equal(existsSync(join(sys,'load-log')),false);assert.equal(readFileSync(join(sys,'event-log'),'utf8'),'')
  const owned=open(path,['export','1-3','bind'],request('1-3'));t.after(()=>owned.socket.destroy())
  assert.deepEqual(await owned.ack(),empty);assert.deepEqual(await owned.read(8),op(0x0003));await owned.read(312+6)
  assert.equal(readFileSync(join(sys,'load-log'),'utf8'),'usbip-host\n')
  const device=join(sys,'bus/usb/devices/1-3'),driver=readlinkSync(join(device,'driver'))
  renameSync(device,device+'-removed');put(join(device,'devnum'),'5');symlinkSync(driver,join(device,'driver'))
  owned.socket.end();await once(owned.socket,'close')
  assert.equal(readlinkSync(join(device,'driver')),driver)
  assert.equal(readFileSync(join(sys,'event-log'),'utf8'),'unbind 1-3\nbind 1-3\n')
})

test('Linux endpoints use built-in helper for discovery, list, status, and source/target lease relay',{skip:!linux},async t=>{
  const sourceHelper=await startHelper(t),targetHelper=await startHelper(t)
  const sourceMessages=[],targetMessages=[],wire=[]
  const id='123e4567-e89b-12d3-a456-426614174100',busid='1-3'
  const source=usbManager({enabled:true,receiveEnabled:false,helper:sourceHelper.path,send(message){
    if(message.binary){const data=unframe(message.binary);wire.push(data);target.receiveBinary(data)}
    else sourceMessages.push(message.usb)
  }})
  const target=usbManager({enabled:true,receiveEnabled:true,helper:targetHelper.path,send(message){
    if(message.binary){const data=unframe(message.binary);wire.push(data);source.receiveBinary(data)}
    else targetMessages.push(message.usb)
  }})
  assert.deepEqual(source.descriptor.components,{client:true,server:true})
  assert.equal(source.descriptor.builtin,true);assert.equal(source.descriptor.client,'builtin')
  assert.equal(source.rescan().canExport,true);assert.equal(source.descriptor.canImport,false)
  const bare=usbManager({enabled:true,helper:''})
  assert.deepEqual(bare.descriptor.components,{client:false,server:false})
  assert.equal(bare.descriptor.enabled,false);assert.equal(bare.descriptor.canExport,false);assert.equal(bare.descriptor.canImport,false)
  assert.deepEqual(await bare.list(),[])
  await source.receive({op:'status',key:'status'})
  assert.deepEqual(sourceMessages.at(-1),{op:'statusResult',key:'status',status:{helper:true,builtin:true,cleanupV:2,modules:{vhci:true,usbipHost:true}}})
  await source.receive({op:'setup',key:'setup'})
  assert.equal(sourceMessages.at(-1).op,'error')
  assert.deepEqual((await source.list()).map(x=>x.busid),['1-2','1-3'])
  await source.receive({op:'export',leaseId:id,busid,key:'source'})
  assert.equal(sourceMessages.at(-1).op,'ready')
  await target.receive({op:'import',leaseId:id,busid,key:'target'})
  assert.equal(targetMessages.at(-1).op,'attached')
  assert.ok(wire.some(frame=>frame.payload.equals(request(busid))))
  assert.match(readFileSync(join(targetHelper.controller,'attach'),'utf8'),/^2 \d+ 65541 3$/)
  await target.setReceive(false)
  assert.equal(target.descriptor.canImport,false);assert.equal(target.descriptor.canExport,true)
  assert.match(readFileSync(join(sourceHelper.sys,'event-log'),'utf8'),/^unbind 1-3\nbind 1-3\n$/)
  await source.receive({op:'release',leaseId:id,key:'release'})
  assert.equal(sourceMessages.at(-1).op,'released')
  assert.match(readFileSync(join(sourceHelper.sys,'event-log'),'utf8'),/^unbind 1-3\nbind 1-3\nunbind 1-3\nrebind 1-3\n$/)
})

test('Linux export tolerates split JSON with coalesced binary and waits for helper EOF',{skip:!linux},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'cw-usb-split-')),path=join(dir,'helper.sock')
  const raw=Buffer.from([0,255,0x80,10,0xc3,0xa9]),sent=[]
  let helperSocket,command,closed=false
  const server=createServer({allowHalfOpen:true},socket=>{
    helperSocket=socket
    socket.once('data',data=>{
      command=JSON.parse(data)
      if(command.argv[0]==='cloudwork-status')return socket.end(JSON.stringify({code:0,out:JSON.stringify({cleanupV:2})})+'\n')
      if(command.argv[0]==='cleanup-result'){
        assert.deepEqual(command.argv,['cleanup-result','1-2',leaseId])
        return socket.end(JSON.stringify({code:0,out:JSON.stringify({busid:'1-2',leaseId,cleaned:true,state:'not_owned'})})+'\n')
      }
      socket.write('{"co')
      setTimeout(()=>socket.write(Buffer.concat([Buffer.from('de":0,"out":"lease:'+leaseId+'","err":""}\n'),raw])),10)
    })
    socket.once('end',()=>setTimeout(()=>{closed=true;socket.end()},30))
  })
  server.listen(path);await once(server,'listening')
  t.after(async()=>{helperSocket?.destroy();await new Promise(resolve=>server.close(resolve));rmSync(dir,{recursive:true,force:true})})
  const bytes=Promise.withResolvers()
  const manager=usbManager({enabled:true,helper:path,send:message=>{if(message.binary)bytes.resolve(unframe(message.binary));else sent.push(message.usb)}})
  const leaseId='123e4567-e89b-12d3-a456-426614174200'
  await manager.receive({op:'export',leaseId,busid:'1-2',bind:false,key:'source'})
  assert.equal(sent[0].op,'ready');assert.deepEqual(command,{argv:['export','1-2','shared',leaseId]})
  assert.deepEqual((await bytes.promise).payload,raw)
  await manager.receive({op:'release',leaseId,key:'release'})
  assert.equal(sent.at(-1).op,'released');assert.equal(closed,true)
})
