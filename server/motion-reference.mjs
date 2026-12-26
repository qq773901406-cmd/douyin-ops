import { lstat, realpath } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { hashFile } from '../lib/fs-utils.mjs';
import { scanMotion } from './motion-scan.mjs';

export const motionFailure=(message,status=400)=>Object.assign(new Error(message),{motion:true,status});
const changed=()=>motionFailure('参考片已变化，请重新选择原片。',409);
const namePattern=/^(?:finished-([a-f0-9]{64})|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.(mp4|mov|webm)$/;
const stamp=info=>[info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':');

export async function checkedReference(uploadDir,file,signal) {
  signal?.throwIfAborted();
  const match=typeof file?.name==='string' && namePattern.exec(file.name);
  if (!match || basename(file.name)!==file.name || !Number.isSafeInteger(file.size) ||
      file.size<12 || file.size>1024**3 || typeof file.sha256!=='string' || !/^[a-f0-9]{64}$/.test(file.sha256) ||
      match[1] && match[1]!==file.sha256 || Object.keys(file).some(key=>!['name','sha256','size'].includes(key)))
    throw motionFailure('请选择已导入且不超过 1 GB 的本机参考片。');
  const path=join(uploadDir,file.name);
  const inspect=async()=>{
    const parent=await lstat(uploadDir);
    if (!parent.isDirectory() || relative(uploadDir,await realpath(uploadDir))) throw changed();
    const entry=await lstat(path,{bigint:true});
    if (!entry.isFile() || relative(path,await realpath(path)) || entry.size!==BigInt(file.size)) throw changed();
    return stamp(entry);
  };
  const initial=await inspect();
  async function unchanged() {
    signal?.throwIfAborted();
    if (await inspect()!==initial) throw changed();
  }
  async function confirm() {
    signal?.throwIfAborted();
    if (await inspect()!==initial || await hashFile(path,{signal})!==file.sha256 || await inspect()!==initial) throw changed();
  }
  await confirm();
  return {path,confirm,unchanged};
}

export function motionRequests(uploadDir,bodyJson,sendJson,{scan=scanMotion,download,pack,audit}={}) {
  let active=false;
  return async function handleMotion(req,res,url) {
    if(req.method!=='POST' || url.search || req.headers['sec-fetch-site']!=='same-origin' ||
        !req.headers.origin || !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||'') ||
        req.headers['x-doufeng-motion']!=='1')
      return sendJson(res,403,{ok:false,message:'请从本机制作台选择参考片。'});
    if(active) return sendJson(res,409,{ok:false,message:'正在处理另一段参考视频，请等它结束。'});
    const controller=new AbortController(),{signal}=controller;
    const abort=()=>controller.abort();
    res.once('close',abort);
    active=true;
    try {
      const batch=url.pathname==='/api/motion/pack' && pack;
      const single=url.pathname==='/api/motion/clip' && download;
      const comparing=url.pathname==='/api/motion/audit' && audit;
      const exporting=batch || single;
      if(!exporting && !comparing && url.pathname!=='/api/motion/scan') throw motionFailure('未找到本机参考片操作。',404);
      const allowed=comparing?['file','range','cut','result']:batch?['file','shots','subject','visualIdentity']:single?['file','range']:['file'];
      const input=await bodyJson(req,batch?512*1024:65536);
      if (!input || typeof input!=='object' || Array.isArray(input) ||
          Object.keys(input).some(field=>!allowed.includes(field)))
        throw motionFailure('参考片参数无效。');
      const source=await checkedReference(uploadDir,input.file,signal);
      if(comparing) {
        const target=await checkedReference(uploadDir,input.result,signal);
        const report=await comparing(source,target,input,signal);
        signal.throwIfAborted();
        sendJson(res,200,{ok:true,...report});return;
      }
      if(exporting) {
        await exporting(source,input,res,signal);return;
      }
      const info=await scan(source.path,{signal});
      await source.confirm();
      sendJson(res,200,{ok:true,sha256:input.file.sha256,...info});
    } catch(error) {
      if(signal.aborted || res.destroyed) return;
      if(res.headersSent) return res.destroy();
      const status=error.motion ? error.status : error.code==='ENOENT'?404:error.status===413?413:400;
      sendJson(res,status,{ok:false,message:error.motion?error.message:status===404?'找不到原参考片，请重新选择。':
        '无法处理参考片，请检查文件和本机制作环境。'});
    } finally {
      active=false;res.off('close',abort);
    }
  };
}
