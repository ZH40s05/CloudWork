import test from 'node:test'
import assert from 'node:assert/strict'
import {latest,newer} from './packages/update.mjs'
import {checkBatch} from './clients/windows/desktop-check.mjs'
import {validate} from './packages/protocol/policy.mjs'

test('按数字比较稳定版本，拒绝非版本标签',()=>{
  assert.equal(newer('v0.10.1','0.9.9'),true)
  assert.equal(newer('v0.1.0','0.1.0'),false)
  assert.equal(newer('v0.9.9','1.0.0'),false)
  assert.throws(()=>newer('v1.0.0-beta'))
})
test('私有仓库接口固定、禁止重定向，权限错误不能误报已是最新',async()=>{
  const tag=await latest('dummy',async(url,o)=>{
    assert.equal(url,'https://api.github.com/repos/ZH40s05/CloudWork/releases/latest')
    assert.equal(o.redirect,'error');assert.equal(o.headers.Authorization,'Bearer dummy')
    return Response.json({tag_name:'v0.2.0'})
  })
  assert.equal(tag,'v0.2.0')
  await assert.rejects(latest('dummy',async()=>new Response(null,{status:404})))
  assert.equal(await latest('',null,async()=>({stdout:'v1.2.3\n'})),'v1.2.3')
})
test('自检只向指定窗口写入合成值，不请求截图',()=>{
  const text='CW-'+'f'.repeat(20)
  const call=checkBatch(55,98,text)
  assert.ok(validate(call));assert.equal(call.arguments.pid,55);assert.equal(call.arguments.window_id,98)
  assert.equal(call.arguments.observe.include_screenshot,false)
  assert.deepEqual(call.arguments.steps,[{tool:'set_value',args:{name:'CloudWorkProbe',role:'textfield',value:text}}])
  assert.throws(()=>checkBatch(55,0,text))
})
