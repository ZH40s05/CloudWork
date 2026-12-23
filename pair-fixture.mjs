import {generateKeyPairSync,sign} from 'node:crypto'
import {once} from 'node:events'

export const identity=()=>generateKeyPairSync('ed25519')
export const pub=pair=>pair.publicKey.export({format:'jwk'}).x
export const credential=async api=>(await api('keys',{action:'create',name:'测试'})).password

// Emulate the platform challenge, including the TLS channel binding, for mock peers.
export async function introduce(s,hello,pair=identity()){
  const next=()=>once(s,'message',{signal:AbortSignal.timeout(3000)}).then(([raw])=>JSON.parse(raw))
  s.send(JSON.stringify({...hello,publicKey:pub(pair)}))
  const {challenge}=await next()
  const binding=s._socket.encrypted?s._socket.exportKeyingMaterial(32,'EXPORTER-CloudWork-device').toString('hex'):''
  const payload=Buffer.from('CloudWork/device/v1:'+challenge+':'+binding)
  s.send(JSON.stringify({proof:sign(null,payload,pair.privateKey).toString('base64url')}))
  return next()
}
