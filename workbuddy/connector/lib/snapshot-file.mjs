import { lstat, open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, dirname, join, relative } from 'node:path';

export const digestBytes=bytes=>createHash('sha256').update(bytes).digest('hex');
const changed=()=>Object.assign(new Error('文件正在变化或位置异常，请重新核对。'),{status:409});
const stamp=info=>[info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':');
const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
export const decodeBytes=bytes=>decoder.decode(bytes);
// Keep the byte-for-byte BOM for digests and .bak writes. Strip it only
// when interpreting a JSON document saved by a Windows editor.
export const parseDocument=raw=>JSON.parse((typeof raw==='string'?raw:decodeBytes(raw)).replace(/^\uFEFF/u,''));

// An invalid primary is evidence, not a JSON string. Keep the exact bytes,
// including undecodable sequences. Read only flat, regular snapshots.
export async function inspectSnapshot(path) {
  const directory=dirname(path);
  const [parent,entry]=await Promise.all([lstat(directory),lstat(path,{bigint:true})]);
  if (!parent.isDirectory() || !entry.isFile()) throw changed();
  const [actual,root]=await Promise.all([realpath(path),realpath(directory)]);
  if (relative(join(root,basename(path)),actual)!=='') throw changed();
  return {stamp:stamp(entry),bytes:Number(entry.size),mtime:new Date(Number(entry.mtimeMs)).toISOString()};
}

export async function snapshotBytes(path,maxBytes=Infinity,info) {
  const first=info || await inspectSnapshot(path);
  if (first.bytes>maxBytes) throw Object.assign(new Error('文件太大，请先保留原文件。'),{status:413});
  const file=await open(path,'r');
  try {
    if (stamp(await file.stat({bigint:true}))!==first.stamp) throw changed();
    const bytes=Buffer.allocUnsafe(first.bytes);
    let offset=0;
    while(offset<bytes.length) {
      const {bytesRead}=await file.read(bytes,offset,bytes.length-offset,offset);
      if (!bytesRead) throw changed();
      offset+=bytesRead;
    }
    if (stamp(await file.stat({bigint:true}))!==first.stamp ||
        (await inspectSnapshot(path)).stamp!==first.stamp) throw changed();
    return {raw:bytes,revision:digestBytes(bytes),info:first};
  } finally { await file.close(); }
}
