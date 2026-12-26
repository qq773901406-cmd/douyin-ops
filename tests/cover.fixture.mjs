import { deflateSync } from 'node:zlib';
import { crc32 } from '../shared/stored-zip.mjs';
import { coverSizes } from '../shared/video-covers.mjs';

export function pngChunk(tag, data=Buffer.alloc(0)) {
  const chunk=Buffer.alloc(12+data.length);
  chunk.writeUInt32BE(data.length); chunk.write(tag,4,'ascii'); data.copy(chunk,8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4,-4)),8+data.length);
  return chunk;
}

// Minimal RGB or RGBA test pattern, generated locally without video or network.
export function samplePng(ratio='3:4', {alpha=false,filter=0,delta=0,aux=[],tail,paint=120}={}) {
  const {width,height}=coverSizes.find(row=>row.ratio===ratio);
  const header=Buffer.alloc(13);
  header.writeUInt32BE(width);header.writeUInt32BE(height,4);
  header[8]=8; header[9]=alpha ? 6 : 2;
  const stride=width*(alpha?4:3)+1;
  const raw=Buffer.alloc(stride*height+delta,paint);
  for(let i=0;i<raw.length;i+=stride) raw[i]=filter;
  const compressed=deflateSync(raw);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),pngChunk('IHDR',header),
    ...aux,pngChunk('IDAT',compressed.subarray(0,16)),pngChunk('IDAT',compressed.subarray(16)),
    ...(tail ? [pngChunk('IDAT',tail)]:[]),pngChunk('IEND')]);
}
