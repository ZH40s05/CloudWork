import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,readdirSync,renameSync,rmSync,statSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {enrollment} from './server/enrollment.mjs'

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'cw-join-'))
  const clock={time:1_800_000_000_000},now=()=>clock.time
  const service=enrollment(dir,now)
  t.after(()=>{service.close();rmSync(dir,{recursive:true,force:true})})
  return {...service,dir,clock,now,file:join(dir,'enrollment.json')}
}
const create={action:'create',name:'  测试设备  ',days:1,maxUses:2}
test('具名密码只显示一次，按稳定标识计数，轮换不撤销设备',t=>{
  const s=fixture(t)
  assert.deepEqual(s.keys({}),[])
  const {password,key}=s.keys(create),other=s.keys({...create,days:0,maxUses:0})
  assert.match(password,/^cw_join_[a-zA-Z0-9_-]{43}$/)
  assert.notEqual(other.password,password);assert.notEqual(other.key.id,key.id)
  assert.deepEqual(key,{id:key.id,name:'测试设备',createdAt:s.now(),expiresAt:s.now()+86400000,maxUses:2,uses:0,enabled:true,devices:0})
  const raw=readFileSync(s.file,'utf8')
  assert(!raw.includes(password));assert(!raw.includes(other.password))
  if(process.platform!=='win32')assert.equal(statSync(s.file).mode&0o777,0o600)
  const devices=Object.freeze([{enrollmentId:key.id},{enrollmentId:key.id},{id:'legacy'}])
  assert.deepEqual(s.keys({},devices),[{...key,devices:2},other.key])
  const change=(action,name)=>s.keys({action,id:key.id,name},devices)
  assert.deepEqual(change('rename','新名称'),{ok:true})
  assert.deepEqual(change('disable'),{ok:true})
  assert.throws(()=>s.consume(password,'a'),/无效/)
  change('enable')
  assert.deepEqual(s.consume(password,'a'),{id:key.id,name:'新名称'})
  s.close()
  const restarted=enrollment(s.dir,s.now);t.after(()=>restarted.close())
  assert.equal(restarted.keys({})[0].uses,1)
  restarted.consume(password,'a')
  assert.throws(()=>restarted.consume(password,'b'),/上限/)
  assert.deepEqual(restarted.keys({action:'revoke',id:key.id},devices),{ok:true})
  assert.throws(()=>restarted.keys({action:'enable',id:key.id}),/撤销/)
  assert.deepEqual(restarted.keys({},devices),[other.key])
  assert.equal(devices[0].enrollmentId,key.id)
  s.clock.time+=366*86400000
  assert.equal(restarted.consume(other.password,'a').id,other.key.id)
})

test('自定义接入密码：兼容随机密码，拒绝重复，不落明文，重启后仍按次数和期限生效',async t=>{
  const s=fixture(t),password='星港 5072!',other=s.keys({...create,password:''})
  assert.match(other.password,/^cw_join_/)
  for(const input of [null,42,{},'short','      ',' space6','space6 ','line\nbreak','1'.repeat(129),'\uD80012345'])
    assert.throws(()=>s.keys({...create,password:input}),/密码需/)
  const custom=await s.keys({...create,password})
  assert.equal(custom.password,password)
  await assert.rejects(s.keys({...create,password}),/已存在/)
  const raw=readFileSync(s.file,'utf8')
  assert(!raw.includes(password));assert(!JSON.stringify(s.keys({})).includes(password))
  const stored=JSON.parse(raw)[1];assert.match(stored.salt,/^[a-f0-9]{32}$/)
  assert(!('salt' in custom.key));assert(!('digest' in custom.key))
  const restarted=enrollment(s.dir,s.now);t.after(()=>restarted.close())
  const id=custom.key.id
  assert.equal(restarted.consume(other.password,'a').id,other.key.id)
  await assert.rejects(restarted.consume(password+'X','a'),/无效/)
  const pending=restarted.consume(password,'a');restarted.keys({action:'disable',id})
  await assert.rejects(pending,/停用/);assert.equal(restarted.keys({})[1].uses,0)
  restarted.keys({action:'enable',id})
  assert.equal((await restarted.consume(password,'a')).id,id)
  const race=await Promise.allSettled([restarted.consume(password,'b'),restarted.consume(password,'c')])
  assert.equal(race.filter(r=>r.status==='fulfilled').length,1);assert.equal(restarted.keys({})[1].uses,2)
  restarted.keys({action:'revoke',id});assert.throws(()=>restarted.consume(password,'a'),/无效/)
  await restarted.keys({...create,password});s.clock.time+=86400000
  await assert.rejects(restarted.consume(password,'z'),/过期/)
})

test('并发设置相同密码只创建一份，登录失效或设备断开时不写入',async t=>{
  const s=fixture(t),data={...create,password:'piano678'}
  await assert.rejects(s.keys(data,[],()=>false),/登录已失效/)
  const results=await Promise.allSettled([s.keys(data),s.keys(data)])
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  await assert.rejects(s.consume(data.password,'ip',()=>false),/连接已改变/)
  assert.equal(s.keys({}).length,1);assert.equal(s.keys({})[0].uses,0)
})

test('接入校验输入、失败限频和毫秒到期；失败不损耗使用次数',t=>{
  const s=fixture(t)
  for(const data of [{name:''},{name:'x'.repeat(41)},{name:'a\nb'},{name:[]},{days:-1},{days:1.2},{maxUses:'3'},{maxUses:null}])
    assert.throws(()=>s.keys({...create,...data}))
  const {password}=s.keys(create)
  for(let n=0;n<8;n++)assert.throws(()=>s.consume(password+'!','a'),/无效/)
  assert.throws(()=>s.consume(password,'a'),/次数过多/)
  assert.equal(s.keys({})[0].uses,0)
  s.consume(password,'b')
  s.clock.time+=60000
  const {password:second}=s.keys(create)
  s.consume(second,'a')
  s.clock.time+=86400000-60000
  assert.throws(()=>s.consume(password,'a'),/过期/)
  s.consume(second,'a')
})

test('写入失败不授权、不改变内存，损坏的持久化记录拒绝启动',t=>{
  const s=fixture(t),{password,key}=s.keys(create)
  const moved=s.dir+'-renamed'
  renameSync(s.dir,moved)
  try{
    assert.throws(()=>s.consume(password,'a'),{message:'无法保存接入密码配置，请检查磁盘和目录权限'})
    assert.throws(()=>s.keys({action:'revoke',id:key.id}),/无法保存/)
    assert.deepEqual(s.keys({}),[key])
  }finally{renameSync(moved,s.dir)}
  assert.deepEqual(readdirSync(s.dir),['enrollment.json'])
  s.close()
  writeFileSync(s.file,'[{"password":"bad"}]')
  assert.throws(()=>enrollment(s.dir),/无法读取接入密码配置/)
})

test('协助码绑定一次请求，碰撞、重复、断开和迟到取消不会串到其他设备',t=>{
  const s=fixture(t),pin='012345',approve=()=>({id:'device'}),expire=()=>assert.fail()
  const req=s.wait(pin,'a',approve,expire)
  assert.equal(req.expiresAt,s.now()+180000)
  assert.throws(()=>s.wait(pin,'b',approve,expire),/冲突/)
  assert.deepEqual(s.approve(pin),{id:'device'})
  assert.throws(()=>s.approve(pin),/已使用/)
  assert.throws(()=>s.wait(pin,'a',approve,expire),/冲突/)
  s.clock.time+=180000
  const second=s.wait(pin,'b',approve,expire)
  req.cancel();assert.equal(second.cancel(),true)
  assert.throws(()=>s.approve(pin),/无效/)
  assert.deepEqual(readdirSync(s.dir),[])
})

test('协助码在截止时失效，定时清理与关闭只调用一次回收',t=>{
  t.mock.timers.enable({apis:['setTimeout','setInterval']})
  const s=fixture(t),expired=[],add=pin=>s.wait(pin,'a',()=>assert.fail(),()=>expired.push(pin))
  add('000001');s.clock.time+=180000
  assert.throws(()=>s.approve('000001'),/过期/)
  add('000002');s.clock.time+=180000;t.mock.timers.tick(180000)
  assert.deepEqual(expired,['000001','000002'])
  add('000003');add('000004').cancel();s.close();s.close();t.mock.timers.tick(180000)
  assert.deepEqual(expired,['000001','000002','000003'])
  assert.throws(()=>add('000005'),/关闭/)
})

test('批准回调失败不泄漏内部信息，清理后不可重试',t=>{
  const s=fixture(t),pin='654321'
  let expired=0
  s.wait(pin,'a',()=>{throw Error('internal')},()=>expired++)
  assert.throws(()=>s.approve(pin),{message:'协助连接已失效，请重新申请'})
  assert.throws(()=>s.approve(pin),/已使用/)
  assert.equal(expired,1)
})

test('协助码校验格式、等待上限和尝试次数',t=>{
  const s=fixture(t),add=(pin,ip='a')=>s.wait(pin,ip,()=>({id:'ok'}),()=>{})
  for(const pin of [123456,'12345','abcd12','1234567'])assert.throws(()=>add(pin,'z'),/无效/)
  for(let i=0;i<8;i++)add(String(800000+i))
  assert.throws(()=>add('900000'),/过多/)
  add('900000','b')
  for(let i=0;i<8;i++)assert.throws(()=>s.approve('100001'),/无效/)
  assert.throws(()=>s.approve('900000'),/次数过多/)
  s.clock.time+=60000
  assert.deepEqual(s.approve('900000'),{id:'ok'})
})
