import { inflate } from 'node:zlib';
import { promisify } from 'node:util';
import { coverSizes, maxCoverSize } from '../shared/video-covers.mjs';
import { crc32 } from '../shared/stored-zip.mjs';
import { maxCharacterBytes, maxCharacterSide } from '../workbuddy/connector/lib/character-image.mjs';

const decode = promisify(inflate);
const signature = Buffer.from([137,80,78,71,13,10,26,10]);
const invalid = () => Object.assign(new Error('封面 PNG 内容不完整或画幅不匹配，请重新选择视频画面。'),
  { status:400, code:'requires_action' });

// Covers come from the local canvas: one non-interlaced, 8-bit RGB(A)
// picture. Validate the exact expected size before decompressing any data.
export async function verifyCoverPng(bytes,ratio) {
  const size = coverSizes.find(row=>row.ratio === ratio);
  return verifyCanvasPng(bytes,size,maxCoverSize,invalid);
}

export async function verifyCharacterPng(bytes) {
  const error=()=>Object.assign(new Error('角色图文件损坏或尺寸过大，请重新选择。'),{status:400,code:'requires_action'});
  if(!Buffer.isBuffer(bytes) || bytes.length<45) throw error();
  const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20);
  if(!width || !height || Math.max(width,height)>maxCharacterSide)throw error();
  return verifyCanvasPng(bytes,{width,height},maxCharacterBytes,error);
}

async function verifyCanvasPng(bytes,size,maxBytes,invalid) {
  if (!size || !Buffer.isBuffer(bytes) || bytes.length<45 || bytes.length>maxBytes ||
      !bytes.subarray(0,8).equals(signature)) throw invalid();
  const {width,height}=size;
  const chunks=[];
  let stride, done=false;
  const metadata=new Set();
  for (let offset=8; offset<bytes.length;) {
    if (offset+12>bytes.length) throw invalid();
    const count=bytes.readUInt32BE(offset), end=offset+8+count;
    if (end+4>bytes.length || bytes.readUInt32BE(end)!==crc32(bytes.subarray(offset+4,end))) throw invalid();
    const data=bytes.subarray(offset+8,end), name=bytes.toString('latin1',offset+4,offset+8);
    if (offset===8 && name!=='IHDR') throw invalid();
    if (name==='IHDR') {
      if (offset!==8 || count!==13 || data.readUInt32BE(0)!==width || data.readUInt32BE(4)!==height ||
          data[8]!==8 || ![2,6].includes(data[9]) || data[10] || data[11] || data[12]) throw invalid();
      stride=1+width*(data[9]===2 ? 3 : 4);
    } else if (name==='IDAT') {
      if (count) chunks.push(data);
      if (chunks.length>16384) throw invalid();
    }
    else if (name==='IEND') {
      if (count || end+4!==bytes.length) throw invalid();
      done=true;
    } else {
      if (chunks.length || metadata.has(name) ||
          !['sRGB','gAMA','cHRM','pHYs','sBIT','iCCP'].includes(name)) throw invalid();
      metadata.add(name);
    }
    offset=end+4;
  }
  if (!done || !chunks.length) throw invalid();
  const expected=height*stride;
  let pixels;
  try {
    const compressed=Buffer.concat(chunks);
    const {buffer,engine}=await decode(compressed,{info:true,maxOutputLength:expected});
    if (engine.bytesWritten!==compressed.length) throw invalid();
    pixels=buffer;
  }
  catch { throw invalid(); }
  if (pixels.length!==expected) throw invalid();
  for (let y=0;y<height;y++) if (pixels[y*stride]>4) throw invalid();
  return {width,height};
}
