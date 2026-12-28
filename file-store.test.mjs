import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,writeFile,readFile,mkdir,symlink,link,readdir,utimes,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileName,fileStore,staging,hash,block} from './packages/protocol/file-store.mjs'
const owner=hash('session'),other=hash('other'),data=Buffer.from('完整的文件')
const spec={size:data.length,sha256:hash(data)}
async function setup(t){
  const tmp=await mkdtemp(join(tmpdir(),'cloudwork-store-')),dir=join(tmp,'exchange')
  t.after(()=>rm(tmp,{recursive:true,force:true}));await mkdir(dir)
  return {tmp,dir,store:fileStore(dir)}
}
test('resume from exact session prefix, atomically publish verified bytes without clobber',async t=>{
  const {store,dir}=await setup(t)
  const w=await store.sink('新文件/结果.txt',spec,owner)
  await w.write(0,data.subarray(0,6));await assert.rejects(w.write(0,data));await w.close()
  const alt=await store.sink('新文件/结果.txt',spec,other);assert.equal(alt.offset,0);await alt.close()
  const r=await store.sink('新文件/结果.txt',spec,owner);assert.equal(r.offset,6)
  await assert.rejects(store.sink('新文件/结果.txt',spec,owner))
  await assert.rejects(readFile(join(dir,'新文件/结果.txt')))
  await r.write(6,data.subarray(6));await r.commit();await r.close()
  assert.deepEqual(await readFile(join(dir,'新文件/结果.txt')),data)
  await assert.rejects(store.sink('新文件/结果.txt',spec,other))
  await store.discard(other);assert.deepEqual(await readdir(join(dir,'.cw-incomplete')),[])
  const src=await store.source(join(dir,'新文件/结果.txt'));assert.equal(src.sha256,spec.sha256)
  await assert.rejects(src.read(0,block+1));assert.deepEqual(await src.read(0,data.length),data);await src.close()
})
test('bad checksum resets partial; empty file, abort and raced destination',async t=>{
  const {dir,store}=await setup(t)
  const w=await store.sink('out',spec,owner);await w.write(0,Buffer.alloc(spec.size))
  await assert.rejects(w.commit(),/摘要/);await w.close()
  const a=await store.sink('out',spec,owner);assert.equal(a.offset,0);await a.write(0,data)
  await writeFile(join(dir,'out'),'do not replace');await assert.rejects(a.commit());await a.close()
  assert.equal(await readFile(join(dir,'out'),'utf8'),'do not replace')
  const e=await store.sink('empty',{size:0,sha256:hash('')},owner);await e.commit()
  assert.equal((await readFile(join(dir,'empty'))).length,0)
  await assert.rejects(store.source('out',AbortSignal.abort()))
  await assert.rejects(store.sink('huge',{...spec,size:2**31},owner))
})
test('block traversal, symlink, hard link, reserved paths and alternate streams',async t=>{
  const {dir,tmp,store}=await setup(t)
  for(const name of ['NUL.txt','cOn','aux','LPT1.b','x.','name:ads','..','bad\\sub','a/b','abc ','COM²','bad\0file','.CW-incomplete'])assert(!fileName(name),name)
  for(const p of ['../out','/outside','\\\\host\\share','C:foo','ok/../bad','xx/.cw-incomplete/x'])await assert.rejects(store.sink(p,spec,owner))
  await writeFile(join(tmp,'secret'),data);await link(join(tmp,'secret'),join(dir,'link'))
  await assert.rejects(store.source('link'))
  await symlink(tmp,join(dir,'away'),'junction')
  await assert.rejects(store.source('away/secret'));await assert.rejects(store.sink('away/out',spec,owner))
})
test('abandoned partial and selected upload data expire, permanent files never do',async t=>{
  const {dir,tmp,store}=await setup(t)
  await writeFile(join(dir,'keep'),data);const partial=await store.sink('x',spec,owner);await partial.close()
  await fileStore(dir,{now:()=>Date.now()+3600100}).sweep()
  assert.deepEqual(await readdir(join(dir,'.cw-incomplete')),[])
  const temp=staging(tmp),one=await temp.prepare(owner),two=await temp.prepare(other)
  await temp.discard(owner);await assert.rejects(readdir(one));assert.deepEqual(await readdir(two),[])
  await utimes(two,1,1);await temp.sweep();await assert.rejects(readdir(two))
  assert.deepEqual(await readFile(join(dir,'keep')),data)
})
