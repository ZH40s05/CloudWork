import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync,readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {relative} from 'node:path'

test('Both Hub builds ship the complete local module graph, with USB but without experimental mobile entry points',()=>{
  const root=new URL('../../',import.meta.url)
  const files=JSON.parse(execFileSync('python3',['-B','-c',
    'from server_payload import MODULES; import json; print(json.dumps(MODULES))'],
    {cwd:new URL('deploy/',root),encoding:'utf8'}))
  const manifest=new Set(files)
  assert.equal(manifest.size,files.length)
  for(const file of files)assert.ok(existsSync(new URL(file,root)),file)
  const seen=new Set()
  function visit(url){
    const name=relative(fileURLToPath(root),fileURLToPath(url)).replaceAll('\\','/')
    if(seen.has(name)||name==='package.json')return
    seen.add(name)
    assert.ok(manifest.has(name),`Missing runtime dependency: ${name}`)
    if(!name.endsWith('.mjs'))return
    const code=readFileSync(url,'utf8')
    for(const [,path] of code.matchAll(/(?:from\s*|import\s*\(?\s*)['"](\.[^'"]+)['"]/g))visit(new URL(path,url))
  }
  visit(new URL('server/hub.mjs',root))
  assert.ok(manifest.has('packages/protocol/usb-windows-names.mjs'))
  assert.ok(!manifest.has('server/android.mjs'))
  for(const build of ['build-server.py','build-windows-server.py']){
    const code=readFileSync(new URL('deploy/'+build,root),'utf8')
    assert.match(code,/from server_payload import MODULES/)
    assert.doesNotMatch(code,/^MODULES\s*=/m)
  }
})
