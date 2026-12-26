import { appendFile, open } from 'node:fs/promises';

// A terminal ISO BMFF free-space box is ignored by MP4 players. Its fixed,
// non-personal payload survives a rename or ZIP round trip. Only mark our own
// finalized exports, before decoding them again and computing their hash.
// This is an accidental-use guard, not a detector of re-encoded references.
const payload=Buffer.from('Doufeng / motion guide only / v1','ascii');
const box=Buffer.alloc(8+payload.length);
box.writeUInt32BE(box.length,0);
box.write('free',4,'ascii');
payload.copy(box,8);

export async function markMotionGuide(file) {
  await appendFile(file,box);
}

export async function isMotionGuide(path) {
  const file=await open(path,'r');
  try {
    const {size}=await file.stat();
    if(size<=box.length) return false;
    const tail=Buffer.alloc(box.length);
    let offset=0;
    while(offset<tail.length) {
      const {bytesRead}=await file.read(tail,offset,tail.length-offset,size-tail.length+offset);
      if(!bytesRead) return false;
      offset+=bytesRead;
    }
    return tail.equals(box);
  } finally { await file.close(); }
}

export async function requireResult(path,fail) {
  if(await isMotionGuide(path))
    throw fail('这是工作台导出的静音动作参考片，请换成生成结果。可在「按原片拆镜」中继续用作参考。',400);
}
