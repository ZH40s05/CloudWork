import {spawn,execFileSync} from 'node:child_process'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'
import {makeFrame,maxPreviewFrame} from '../../packages/protocol/preview.mjs'
import {validInput} from '../../packages/client-core/preview.mjs'

function run(file,args,input){
  return execFileSync(file,args,{encoding:'utf8',timeout:file==='ffmpeg'?4000:1200,maxBuffer:512*1024,stdio:['pipe','pipe','ignore'],input})
}

export function screenTools(env=process.env,platform=process.platform,check=run){
  const unavailable={capture:false,input:false}
  if(platform!=='linux'||!env.DISPLAY||env.WAYLAND_DISPLAY||env.XDG_SESSION_TYPE==='wayland')return unavailable
  try{
    const [width,height]=check('xdotool',['getdisplaygeometry']).trim().split(/\s+/).map(Number)
    if(![width,height].every(v=>Number.isInteger(v)&&v>1&&v<=32768))return unavailable
    if(!/\bx11grab\b/.test(check('ffmpeg',['-hide_banner','-devices']))||
       !/\blibx264\b/.test(check('ffmpeg',['-hide_banner','-encoders'])))return unavailable
    return {width,height,capture:true,input:true}
  }catch{return unavailable}
}

export const previewLaunch=(_path,_args,options)=>spawn(process.execPath,[fileURLToPath(import.meta.url)],options)

// FFmpeg emits Annex B with one access-unit delimiter (AUD) per frame. Pipe reads
// can split even the delimiter. Hold only the current unit; never queue video on lag.
export function accessUnits(emit){
  let buf=Buffer.alloc(0),start=-1,pos=0,key=false
  return bytes=>{
    buf=Buffer.concat([buf,bytes])
    for(;pos+3<buf.length;pos++){
      if(buf[pos]||buf[pos+1]||buf[pos+2]!==1)continue
      const nal=buf[pos+3]&31
      if(nal===9){
        const next=pos&&buf[pos-1]===0?pos-1:pos
        if(start>=0)emit(buf.subarray(start,next),key)
        start=next;key=false
      }else if(nal===5)key=true
      pos+=2
    }
    if(start>0){buf=buf.subarray(start);pos-=start;start=0}
    if(buf.length>maxPreviewFrame)throw Error('画面帧过大')
  }
}

const keys={8:'BackSpace',9:'Tab',13:'Return',19:'Pause',20:'Caps_Lock',27:'Escape',32:'space',33:'Prior',34:'Next',
  35:'End',36:'Home',37:'Left',38:'Up',39:'Right',40:'Down',44:'Print',45:'Insert',46:'Delete',93:'Menu',
  106:'KP_Multiply',107:'KP_Add',109:'KP_Subtract',110:'KP_Decimal',111:'KP_Divide',144:'Num_Lock',145:'Scroll_Lock',
  186:'semicolon',187:'equal',188:'comma',189:'minus',190:'period',191:'slash',192:'grave',219:'bracketleft',
  220:'backslash',221:'bracketright',222:'apostrophe'}
function symbol(vk){
  if(vk>=48&&vk<=57||vk>=65&&vk<=90)return String.fromCharCode(vk).toLowerCase()
  if(vk>=112&&vk<=135)return 'F'+(vk-111)
  if(vk>=96&&vk<=105)return 'KP_'+(vk-96)
  return keys[vk]
}

export function pointer({width,height},invoke=run){
  let down=false,timer
  const mouse=(x,y)=>['mousemove',String(Math.round(x*(width-1)/65535)),String(Math.round(y*(height-1)/65535))]
  const call=(...args)=>invoke('xdotool',args)
  function release(){
    clearTimeout(timer)
    if(down){down=false;try{call('mouseup','1')}catch{}}
  }
  function input(line){
    if(!validInput(line))return
    const [op,...args]=line.split(' '),[x,y,a,b]=args.map(Number)
    if(op==='touch'){
      if(x===3)return release()
      if(x!==0&&!down)return
      if(x===0)release()
      clearTimeout(timer);timer=setTimeout(release,900).unref()
      down=true
      call(...mouse(y,a),...(x===0?['mousedown','1']:[]))
      if(x===2)release()
      return
    }
    release()
    if(op==='text')return invoke('xdotool',['type','--delay','1','--file','-'],Buffer.from(args[0],'base64'))
    if(op==='key'){
      const name=symbol(x)
      if(name)call('key',[...['ctrl','alt','shift'].filter((_,i)=>y&(1<<i)),name].join('+'))
      return
    }
    const move=mouse(x,y)
    if(op==='drag'){
      down=true
      try{call(...move,'mousedown','1',...mouse(a,b))}finally{release()}
    }else if(op==='scroll')call(...move,'click','--repeat',String(Math.abs(a)),a>0?'4':'5')
    else call(...move,'click','--repeat',op==='double'?'2':'1',op==='right'?'3':'1')
  }
  return {input,release}
}

export function dimensions({width,height},edge){
  const ratio=Math.min(1,edge/Math.max(width,height))
  const scale=v=>Math.max(2,Math.round(v*ratio/2)*2)
  return {width:scale(width),height:scale(height)}
}

function main(){
  const screen=screenTools()
  if(!screen.capture)throw Error('需要 X11、FFmpeg 和 xdotool')
  const control=pointer(screen)
  let child,seq=0,maxEdge=1280,blocked=false,waitKey=true,ending=false
  const lines=createInterface({input:process.stdin})
  function stop(code=0){
    if(ending)return
    ending=true;control.release()
    const last=child;child=null;last?.kill('SIGKILL')
    process.exit(code)
  }
  function start(edge){
    const size=dimensions(screen,edge)
    const previous=child
    if(previous&&maxEdge===edge)return
    previous?.kill('SIGKILL');maxEdge=edge;waitKey=true
    const encoder=child=spawn('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-f','x11grab',
      '-video_size',`${screen.width}x${screen.height}`,'-framerate','8','-i',process.env.DISPLAY,
      '-an','-vf',`scale=${size.width}:${size.height}:flags=fast_bilinear`,'-pix_fmt','yuv420p',
      '-vcodec','libx264','-threads','2','-preset','ultrafast','-tune','zerolatency','-profile:v','baseline',
      '-maxrate','3500k','-bufsize','2500k','-x264-params','aud=1:keyint=8:scenecut=0:repeat-headers=1',
      '-f','h264','pipe:1'],{stdio:['ignore','pipe','ignore']})
    const fail=()=>{if(child===encoder)stop(1)}
    const parse=accessUnits((data,key)=>{
      if(blocked){waitKey=true;return}
      if(!key&&waitKey)return
      waitKey=false
      const bytes=makeFrame({...size,key,seq:++seq>>>0,timestamp:performance.now()>>>0,data})
      const prefix=Buffer.alloc(4);prefix.writeUInt32LE(bytes.length)
      if(!process.stdout.write(Buffer.concat([prefix,bytes])))blocked=true
    })
    encoder.on('error',fail);encoder.on('exit',fail)
    encoder.stdout.on('error',fail);encoder.stdout.on('data',bytes=>{if(child===encoder)try{parse(bytes)}catch{fail()}})
  }
  lines.on('line',line=>{
    if(line==='stop')return stop()
    if(/^(?:start|size) (640|960|1280|1600|1920)$/.test(line))return start(+line.split(' ')[1])
    if(line==='start')return start(1280)
    if(line==='slow'&&maxEdge>960)return start(960)
    // Each second begins with a fresh, independently decodable IDR.
    if(line==='key'){waitKey=true;return}
    if(child&&!blocked&&!waitKey||/^touch [23] /.test(line))try{control.input(line)}catch{control.release()}
  })
  process.stdout.on('drain',()=>{blocked=false});process.stdout.on('error',()=>stop())
  lines.once('close',()=>stop());process.once('SIGTERM',()=>stop());process.once('SIGINT',()=>stop())
}
if(import.meta.main)main()
