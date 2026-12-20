import {execFile} from 'node:child_process'
import {existsSync} from 'node:fs'
import {promisify} from 'node:util'

const run=promisify(execFile)
const signature=Buffer.from('89504e470d0a1a0a','hex')
const trailer=Buffer.from('0000000049454e44ae426082','hex')

// The helper writes two little-endian screen dimensions, then one PNG, never a file.
export function desktopReader(exe,execute=run){
  let unavailable=!existsSync(exe), retryAt=0
  return {
    accepts(args){
      const cap=args.max_image_dimension??0
      return !unavailable && Date.now()>=retryAt && !('screenshot_out_file' in args) &&
        Number.isSafeInteger(cap) && cap>=0 && cap<=2147483647
    },
    async read(hwnd,cap,signal){
      if(!Number.isSafeInteger(hwnd)||hwnd<=0)return null
      try{
        const {stdout}=await execute(exe,[String(hwnd),String(process.ppid),String(cap)],{
          encoding:'buffer',windowsHide:true,timeout:1800,maxBuffer:8*1024*1024,signal
        })
        const png=stdout.subarray(8)
        if(png.length<45||!png.subarray(0,8).equals(signature)||!png.subarray(-12).equals(trailer))return null
        return {width:stdout.readInt32LE(0),height:stdout.readInt32LE(4),png}
      }catch(e){
        // Metadata may be present even when the actual display session rejects QI.
        if(e.code===2||e.code==='ENOENT')unavailable=true
        else if(!signal.aborted)retryAt=Date.now()+60000
        return null
      }
    }
  }
}

// Keep the driver as the sole owner of capture IDs, pixel transforms and permissions.
// Never splice together pixels from different frames or replace a mismatched capture.
export function withDesktopFrame(result,{width,height,png}){
  const s=result?.structuredContent
  if(result?.isError||s?.display!=='primary'||s.platform!=='windows'||!s.capture_id||
     s.screen_width!==width||s.screen_height!==height||
     s.screenshot_width!==png.readUInt32BE(16)||s.screenshot_height!==png.readUInt32BE(20)||
     s.screenshot_mime_type!=='image/png'||!Array.isArray(result.content))return result
  const images=result.content.filter(c=>c.type==='image')
  if(images.length!==1||images[0].mimeType!=='image/png')return result
  const content=result.content.map(c=>c===images[0]?{...c,data:png.toString('base64')}:c)
  return {...result,content}
}
