// CloudWork Preview v1: one complete Annex B access unit per binary message.
// All integers are unsigned and big-endian. Shared by Node and the browser.
export const maxPreviewFrame=1024*1024
const header=20,magic=0x43575631
function requireFrame(ok){if(!ok)throw new TypeError("Invalid CWV1 video frame")}

// Structural validation only. Pixel data is decoded exclusively by the viewer.
function checkUnit(data,key){
  let start=-1,zeros=0,sps=false,pps=false,idr=false,delta=false,count=0
  for(let i=0;i<data.length;i++){
    if(data[i]===0){zeros++;continue}
    if(data[i]===1&&zeros>=2){
      requireFrame(++count<=256&&(start<0?i===zeros:i-zeros>=start+2))
      start=i+1
      const type=data[start]&31
      requireFrame((data[start]&128)===0&&type>=1&&type<=23)
      if(type===7)sps=true
      if(type===8)pps=true
      if(type===5){requireFrame(sps&&pps);idr=true}
      if(type===1)delta=true
    }
    zeros=0
  }
  requireFrame(start>=0&&data.length>=start+2&&(key?idr&&!delta:delta&&!idr))
}

export function parseFrame(bytes){
  if(bytes instanceof ArrayBuffer)bytes=new Uint8Array(bytes)
  requireFrame(bytes instanceof Uint8Array&&bytes.length>header&&bytes.length<=maxPreviewFrame)
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.length)
  requireFrame(view.getUint32(0)===magic&&bytes[4]<=1&&bytes[5]===0&&view.getUint16(10)===0)
  const key=bytes[4]===1,width=view.getUint16(6),height=view.getUint16(8)
  requireFrame(width>0&&height>0&&width<=1920&&height<=1920&&!(width%2||height%2))
  const data=bytes.subarray(header)
  checkUnit(data,key)
  return {key,width,height,seq:view.getUint32(12),timestamp:view.getUint32(16),data}
}

export function makeFrame({key,width,height,seq,timestamp,data}){
  requireFrame(typeof key==="boolean"&&data instanceof Uint8Array&&data.length<=maxPreviewFrame-header)
  requireFrame([width,height,seq,timestamp].every(x=>Number.isInteger(x)&&x>=0&&x<=0xffffffff))
  requireFrame(width<=1920&&height<=1920)
  const bytes=new Uint8Array(header+data.length),view=new DataView(bytes.buffer)
  view.setUint32(0,magic);bytes[4]=Number(key)
  view.setUint16(6,width);view.setUint16(8,height)
  view.setUint32(12,seq);view.setUint32(16,timestamp);bytes.set(data,header)
  parseFrame(bytes)
  return bytes
}
