import {windowsAsset,windowsInstaller} from '../packages/update.mjs'

// The Hub version is unrelated to the operating client version. Share at most one
// verified installer (including an in-flight download), without a public file server.
export function updateCache(){
  let entry
  function acquire(release,from){
    const asset=windowsAsset(release)
    const key=[release.tag_name,asset.size,asset.digest].join('/')
    if(entry&&entry.key!==key){
      if(entry.users)throw Error('another release is in use')
      clearTimeout(entry.expiry);entry=null
    }
    if(!entry){
      const abort=new AbortController()
      const item={key,abort,users:0,ready:false}
      entry=item
      item.bytes=windowsInstaller(release,fetch,abort.signal,from).then(bytes=>{
        item.ready=true;return bytes
      },error=>{
        if(entry===item)entry=null
        throw error
      })
    }
    const item=entry
    item.users++;clearTimeout(item.expiry)
    let released=false
    return {bytes:item.bytes,release(){
      if(released)return
      released=true
      if(--item.users||entry!==item)return
      if(!item.ready){entry=null;item.abort.abort();return}
      item.expiry=setTimeout(()=>{if(entry===item)entry=null},15*60000).unref()
    }}
  }
  return {acquire}
}
