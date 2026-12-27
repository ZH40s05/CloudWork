// Chromium's native messaging stream uses one little-endian length per JSON object.
// This tiny child talks only to the running, same-channel client. Never log to stdout.
import {connect} from 'node:net'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {Transform} from 'node:stream'

export function packet(msg){
  const bytes=Buffer.from(JSON.stringify(msg)),length=Buffer.alloc(4)
  length.writeUInt32LE(bytes.length);return Buffer.concat([length,bytes])
}
export function packets(max=8*1024*1024){
  let head=Buffer.alloc(4),buf=head,n=0
  return new Transform({readableObjectMode:true,transform(chunk,enc,next){
    try{
      for(let offset=0;offset<chunk.length;){
        const take=Math.min(buf.length-n,chunk.length-offset)
        chunk.copy(buf,n,offset,offset+take);n+=take;offset+=take
        if(n!==buf.length)continue
        if(buf===head){
          const size=head.readUInt32LE()
          if(!size||size>max)throw Error('原生消息长度无效')
          buf=Buffer.alloc(size)
        }else{
          const value=JSON.parse(buf.toString())
          if(!value||typeof value!=='object'||Array.isArray(value))throw Error('原生消息不是对象')
          this.push(value);buf=head
        }
        n=0
      }
      next()
    }catch(e){next(e)}
  }})
}
if(import.meta.main){
  const {origin,endpoint,token}=JSON.parse(readFileSync(join(import.meta.dirname,'session.json'),'utf8'))
  if(!origin||process.argv[2]!==origin||!token||!endpoint)process.exit(1)
  const local=connect(endpoint)
  const stop=()=>process.exit(0)
  process.stdin.once('end',stop).once('error',stop);process.stdout.once('error',stop)
  local.once('close',stop).once('error',stop).once('connect',()=>{
    local.write(packet({token}))
    local.pipe(process.stdout);process.stdin.pipe(local)
  })
}
