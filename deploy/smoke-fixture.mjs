// Local-only fixtures shared by the browser bridge, Hub and real-browser tests.
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'

export function sandbox(){
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'cw-platform-'))
  return {dir,remove(){assert.equal(realpathSync(dir),dir);rmSync(dir,{recursive:true})}}
}
export async function until(fn,label){
  const deadline=Date.now()+20000
  do{
    const result=await fn()
    if(result)return result
    await delay(125)
  }while(Date.now()<deadline)
  throw Error('Timeout: '+label)
}
export function testApi(base,secret){
  assert.ok(base.startsWith('http://127.0.0.1:')&&new URL(base).origin===base)
  return {base,async post(route,data={},status=200){
    const res=await fetch(base+'/'+route,{method:'POST',headers:{'x-cloudwork':secret},body:JSON.stringify(data),signal:AbortSignal.timeout(20000)})
    assert.equal(res.status,status,route+' HTTP '+res.status)
    return res.json()
  }}
}
