import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { coverName, coverForPlatform, linkedCovers } from '../shared/video-covers.mjs';
import { verifyCoverPng } from './cover-image.mjs';

const fail = () => Object.assign(new Error('本机封面已变化、缺失或与视频不匹配。请重新选帧或取消封面关联。'),
  { status:400, code:'requires_action' });

export async function distributionCovers(runtimeDir, draft, videoHash, platforms, signal, { includeBytes=false }={}) {
  if (draft.localCovers == null) return null;
  const covers = linkedCovers(draft);
  if (!covers || covers.videoSha256 !== videoHash) throw fail();
  const uploads = resolve(runtimeDir,'uploads');
  const images = [];
  for (const {path,ratio,width,height,sha256,size} of covers.images) {
    signal?.throwIfAborted();
    // Accept only the application's content-addressed file and its local
    // fallback name for filesystems without hard links. Never follow a link.
    const name = basename(path);
    if (path !== join(uploads,name) || (name !== 'cover-'+sha256+'.png' &&
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.png$/u.test(name))) throw fail();
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.size!==size || relative(path,await realpath(path))!=='') throw fail();
      const bytes = await readFile(path,{signal});
      if (bytes.length!==size || createHash('sha256').update(bytes).digest('hex')!==sha256) throw fail();
      await verifyCoverPng(bytes,ratio);
      if (platforms.some(p=>coverForPlatform(ratio,p)))
        images.push({source:path,ratio,width,height,sha256,bytes:size,...(includeBytes ? {data:bytes} : {})});
    } catch {
      signal?.throwIfAborted();
      throw fail();
    }
  }
  return {atMs:covers.atMs,images};
}

export function packageCovers(covers, directory, platform) {
  if (!covers) return {};
  const selected = covers.images.filter(img=>coverForPlatform(img.ratio,platform));
  const coverFiles = selected.map(({ratio,width,height,sha256,bytes})=>({
    ratio,width,height,sha256,bytes,path:join(directory,coverName(ratio))
  }));
  const fields = Object.fromEntries(coverFiles.map(({ratio,path})=>['cover'+ratio.replace(':','')+'Path',path]));
  return { coverFrameSeconds:covers.atMs/1000, coverFiles, ...fields };
}
