// Synthetic USB/IP 1.1.1 frames. No serial numbers, customer traffic or board contents.
export const reqImport=Buffer.alloc(40),repImport=Buffer.alloc(320)
reqImport.writeUInt32BE(0x01118003);reqImport.write('3-5',8)
repImport.writeUInt32BE(0x01110003);repImport.write('3-5',264)
repImport.writeUInt32BE(3,296);repImport.writeUInt32BE(5,300);repImport.writeUInt32BE(0x303a1001,308);repImport[319]=3
export const cfg=Buffer.from([9,2,0,0,3,1,0,128,50,
  9,4,0,0,1,2,2,1,0,5,36,6,0,1,7,5,130,3,8,0,16,
  9,4,1,0,2,10,0,0,0,7,5,1,2,64,0,0,7,5,129,2,64,0,0,
  9,4,2,0,0,255,0,0,0])
cfg.writeUInt16LE(cfg.length,2)
export const line=Buffer.from([0,194,1,0,0,0,8])
export function req(seq,op,len=0,value=0,data=null,index=0){
  const b=Buffer.alloc(48+(data?.length??0));b.writeUInt32BE(1);b.writeUInt32BE(seq,4);b.writeUInt32BE(0x30005,8)
  b.writeUInt32BE(op>>>15,12);b.writeUInt32BE(len,24);b.writeUInt16BE(op,40);b.writeUInt16LE(value,42);b.writeUInt16LE(index,44);b.writeUInt16LE(len,46);data?.copy(b,48)
  return b
}
export function rep(seq,n=0,data=null,status=0){
  const b=Buffer.alloc(48+(data?.length??0));b.writeUInt32BE(3);b.writeUInt32BE(seq,4);b.writeInt32BE(status,20);b.writeUInt32BE(n,24);data?.copy(b,48);return b
}
export function enumerate(bridge,config=cfg){
  bridge.request(reqImport);bridge.response(repImport)
  bridge.request(req(1,0x8006,config.length,512));bridge.response(rep(1,config.length,config))
  bridge.request(req(2,9,0,1));bridge.response(rep(2))
}
