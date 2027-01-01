// Windows, Node 24. Run inside a scratch directory with Bench.exe and CloudWorkPreview.exe.
import {spawnSync} from 'node:child_process'
import {writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {parseFrame} from '../../packages/protocol/preview.mjs'

function sample(program,args){
  const {status,stdout,stderr}=spawnSync(program,args,{timeout:15000,maxBuffer:16000000})
  assert.equal(status,0,stderr.toString())
  const frames=[]
  for(let pos=0;pos<stdout.length;){
    const len=stdout.readUInt32LE(pos);pos+=4
    assert.ok(pos+len<=stdout.length)
    const frame=parseFrame(stdout.subarray(pos,pos+len))
    assert.equal(frame.seq,frames.length+1)
    if(!frames.length)assert.equal(frame.key,true)
    frames.push(frame);pos+=len
  }
  assert.ok(frames.length)
  return {frames,origin:Number(stderr.toString().trim().split('\n').at(-1)),bytes:stdout.length-4*frames.length}
}
for(const mode of ['--self-test','--hd-test']){
  const {frames}=sample('./CloudWorkPreview.exe',[mode])
  assert.equal(frames.length,5)
  if(mode==='--hd-test')assert.deepEqual([...new Set(frames.map(f=>f.width))],[1920,1280])
}
for(const scene of ['still','scroll','drag'])for(const fps of [8,12]){
  const {frames,origin,bytes}=sample('./Bench.exe',[String(fps),scene])
  const times=frames.map(frame=>frame.timestamp-origin)
  const intervals=times.slice(1).map((t,i)=>t-times[i]).sort((a,b)=>a-b)
  const result={scene,fps,frames:frames.length,bytes,firstMs:times[0],endMs:times.at(-1),medianIntervalMs:intervals[Math.floor(intervals.length/2)],times}
  assert.ok(scene==='still'?frames.length===1:frames.length>=3*fps-2)
  writeFileSync(`${scene}-${fps}.h264`,Buffer.concat(frames.map(f=>f.data)),{flag:'wx'})
  console.log(JSON.stringify(result))
}
