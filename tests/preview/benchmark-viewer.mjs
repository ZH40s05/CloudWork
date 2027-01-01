// From a clean working directory on Windows. Only streams Bench.exe synthetic output.
import {spawn} from 'node:child_process'
import {readFileSync,mkdtempSync} from 'node:fs'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {WebSocketServer} from 'ws'

async function watch(){
  const {openPreview}=await import('/sdk/preview.mjs')
  for(const scene of ['scroll','drag'])for(const fps of [8,12]){
    const canvas=document.createElement('canvas')
    document.body.replaceChildren(canvas)
    const ctx=canvas.getContext('2d',{willReadFrequently:true}),draw=ctx.drawImage.bind(ctx)
    const marks=[];let last=false,frames=0
    ctx.drawImage=(...args)=>{
      draw(...args)
      const now=Date.now(),pixels=ctx.getImageData(1220,0,1,96).data
      let marker=0
      for(let i=0;i<4;i++)if(pixels[(i*24+12)*4]>160)marker|=1<<i
      if(marker&&marker!==last){marks.push({now,marker});last=marker}
    }
    const done=Promise.withResolvers()
    const stream=openPreview({canvas,url:`ws://${location.host}/${scene}/${fps}`,ticket:'synthetic',onError:done.reject,
      connectSocket(url){
        const ws=new WebSocket(url)
        ws.addEventListener('message',e=>{
          if(typeof e.data!=="string"&&++frames===3*fps)done.resolve()
        })
        return ws
      }
    })
    await done.promise
    await new Promise(finish=>setTimeout(finish,300))
    const stats=stream.diagnostics();stream.close()
    await fetch('/result',{method:'POST',body:JSON.stringify({scene,fps,marks,stats})})
  }
}

const files=new Map(['/sdk/preview.mjs','/protocol/preview.mjs'].map((name,i)=>[name,readFileSync(new URL(i?'../../packages/protocol/preview.mjs':'../../packages/preview-sdk/preview.mjs',import.meta.url))]))
const finished=Promise.withResolvers(),runs=new Map()
const server=createServer(async(req,res)=>{
  if(req.headers.host!==host)return res.writeHead(403).end()
  if(req.url==='/')return res.writeHead(200,{'Content-Type':'text/html'}).end(`<body><script type=module>(${watch})().catch(e=>fetch('/error',{method:'POST',body:String(e)}))</script>`)
  if(files.has(req.url))return res.writeHead(200,{'Content-Type':'text/javascript'}).end(files.get(req.url))
  if(req.method!=='POST'||req.headers.origin!==origin)return res.writeHead(404).end()
  let body='';for await(const chunk of req){body+=chunk;if(body.length>4096)return res.writeHead(413).end()}
  res.end()
  if(req.url==='/error')return finished.reject(Error(body))
  const {scene,fps,marks,stats}=JSON.parse(body)
  const run=runs.get(`/${scene}/${fps}`)
  const ms=marks.filter(m=>m.marker>=5).map(m=>m.now-run.start-m.marker*207)
  console.log(JSON.stringify({scene,fps,ms,stats}))
  if(ms.length<7||ms.some(v=>v<0||v>500)||stats.receivedFrames!==3*fps)return finished.reject(Error('invalid marker sequence'))
  if(++results===4)finished.resolve()
})
server.listen(0,'127.0.0.1');await once(server,'listening')
const host=`127.0.0.1:${server.address().port}`,origin=`http://${host}`
let results=0
const up=new WebSocketServer({server,maxPayload:512,verifyClient:info=>info.origin===origin&&info.req.headers.host===host})
up.on('connection',(ws,req)=>{
  if(!/^[/](scroll|drag)[/](8|12)$/.test(req.url)||runs.has(req.url))return ws.terminate()
  const [,scene,fps]=req.url.split('/')
  const run={};runs.set(req.url,run)
  ws.once('message',()=>{
    ws.send(JSON.stringify({ready:true}))
    const child=spawn('./Bench.exe',[fps,scene],{windowsHide:true})
    ws.on('close',()=>{if(child.exitCode===null)child.kill()})
    let log='',buf=Buffer.alloc(0)
    child.stderr.on('data',chunk=>{log+=chunk;run.start=parseInt(log,10)})
    child.stdout.on('data',chunk=>{
      buf=Buffer.concat([buf,chunk])
      while(buf.length>=4&&buf.length>=4+buf.readUInt32LE()){
        const end=4+buf.readUInt32LE();ws.send(buf.subarray(4,end));buf=buf.subarray(end)
      }
    })
    child.on('close',code=>{if(code)finished.reject(Error(`bench ${code}`))})
  })
})
const profile=mkdtempSync(join(process.cwd(),'isolated-edge-'))
const edge=spawn(process.argv[2],['--headless=new','--no-first-run','--no-default-browser-check','--disable-background-networking','--user-data-dir='+profile,origin],{windowsHide:true,stdio:'ignore'})
const timeout=setTimeout(()=>finished.reject(Error('timeout')),30000)
try{await finished.promise}finally{
  clearTimeout(timeout);edge.kill();for(const s of up.clients)s.terminate();up.close();server.closeAllConnections();server.close()
}
