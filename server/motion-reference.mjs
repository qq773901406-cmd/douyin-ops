import { lstat, realpath } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { hashFile } from '../lib/fs-utils.mjs';
import { scanMotion } from './motion-scan.mjs';
import { requireResult } from './motion-guide.mjs';
import { filmComparison, previousFilm } from '../public/film-comparison.js';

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

// Archived renders live under their media job, never in the uploads folder.
// Resolve a task and video ID against the current workspace and its receipt.
// No path from an HTTP body is used to locate a file.
export async function checkedRender(workspace,media,file,signal) {
  const reject=()=>{throw motionFailure('成片、制作回执或工作区已变化，请重新打开草稿。',409);};
  if (!file || !Number.isSafeInteger(file.size) || file.size<12 || file.size>1024**3 ||
      ![file.videoId,file.taskId,file.sha256].every(key=>typeof key==='string' && key.length>0 && key.length<=128) ||
      !/^[a-f0-9]{64}$/u.test(file.sha256) || Object.keys(file).some(k=>!['videoId','taskId','sha256','size'].includes(k))) reject();
  let owner;
  async function resolve() {
    signal?.throwIfAborted();
    const {value:state}=await workspace.read();
    const rows=state.videos.filter(v=>v.id===file.videoId);
    const [movie]=rows;
    if (!state.account || owner && owner!==state.account || rows.length!==1 ||
        movie.account && movie.account!==state.account || movie.sourceMediaTaskId!==file.taskId ||
        movie.status!=='completed' || !movie.editVerification?.projectId || movie.localVideo?.sha256!==file.sha256 ||
        movie.asset!==movie.localVideo.path || movie.localVideo.size!==file.size) reject();
    owner=state.account;
    const saved=await media.archivedMedia(movie.asset,{taskId:file.taskId,account:owner});
    if (!saved || saved.sha256!==file.sha256 || saved.size!==file.size) reject();
    const stat=await lstat(saved.path,{bigint:true});
    if (!stat.isFile() || stat.size!==BigInt(file.size) || relative(saved.path,await realpath(saved.path))) reject();
    return {path:saved.path,stamp:stamp(stat)};
  }
  const first=await resolve();
  async function unchanged() {
    const current=await resolve();
    if (current.path!==first.path || current.stamp!==first.stamp) reject();
  }
  async function confirm() {
    await unchanged();
    if (await hashFile(first.path,{signal})!==file.sha256) reject();
    await unchanged();
  }
  await confirm();
  return {path:first.path,confirm,unchanged};
}

// Resolve both cuts from the saved drafts. Do not let a browser-supplied
// path, frame number, or inferred title choose the third video.
export function versionTarget(state,{file,range,cut,result,version}) {
  const fail=()=>{throw motionFailure('成片版本或切点已变化，请重新打开草稿。',409);};
  if (!state.account || !version || typeof version!=='object' || Array.isArray(version) ||
      Object.keys(version).some(k=>!['draftId','previousId','index','sha256'].includes(k)) ||
      ![version.draftId,version.previousId].every(x=>typeof x==='string' && x && x.length<=128) ||
      !Number.isInteger(version.index) || version.index<0 || version.index>=12) fail();
  const draft=state.drafts.find(d=>d.id===version.draftId && (!d.account || d.account===state.account));
  const film=filmComparison(state,draft);
  const row=film?.segments?.[version.index];
  if (!row || file?.sha256!==film.original.sha256 || file.size!==film.original.size ||
      file.name!==film.original.path.split(/[\\/]/u).at(-1) || result?.sha256!==film.file.sha256 ||
      result.size!==film.file.size || result.videoId!==film.archive.videoId || result.taskId!==film.archive.taskId ||
      ['sha256','startFrame','endFrame','frameRate'].some(k=>cut?.[k]!==row.cut[k]) ||
      ['sha256','startFrame','endFrame','startUs','endUs'].some(k=>range?.[k]!==row.motion[k]) ||
      !Array.isArray(range.beats) || range.beats.length!==row.motion.beats.length ||
      row.motion.beats.some(({frame,us},i)=>frame!==range.beats[i]?.frame || us!==range.beats[i]?.us)) fail();
  const old=previousFilm(state,draft,film);
  if (!old || old.draftId!==version.previousId || old.file.sha256!==version.sha256) fail();
  const {sha256,size}=old.file;
  return {file:{...old.archive,sha256,size},cut:old.segments[version.index].cut,account:state.account,
    marks:old.marks[version.index].slice(0,6)};
}

export async function checkedVersion(workspace,media,query,signal) {
  const resolve=async()=>versionTarget((await workspace.read()).value,query);
  const origin=await resolve();
  const target=await checkedRender(workspace,media,origin.file,signal);
  return {...target,cut:origin.cut,marks:origin.marks,async confirm(){
    await target.confirm();
    if (JSON.stringify(origin)!==JSON.stringify(await resolve()))
      throw motionFailure('版本关联已变化，请重新打开草稿。',409);
  }};
}

export function motionRequests(uploadDir,bodyJson,sendJson,{scan=scanMotion,download,pack,audit,render,prior}={}) {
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
      const rhythm=url.pathname==='/api/motion/rhythm' && render;
      const exporting=batch || single;
      if(!exporting && !comparing && !rhythm && url.pathname!=='/api/motion/scan') throw motionFailure('未找到本机参考片操作。',404);
      const allowed=rhythm?['file','result']:comparing?['file','range','cut','result','version']:batch?['file','shots','subject','visualIdentity','selection']:single?['file','range']:['file'];
      const input=await bodyJson(req,batch?512*1024:65536);
      if (!input || typeof input!=='object' || Array.isArray(input) ||
          Object.keys(input).some(field=>!allowed.includes(field)))
        throw motionFailure('参考片参数无效。');
      const source=await checkedReference(uploadDir,input.file,signal);
      if (rhythm) {
        if (!input.result?.videoId || input.file.sha256===input.result.sha256)
          throw motionFailure('请选择已归档且不同于原片的成片。');
        const target=await render(input.result,signal);
        await requireResult(target.path,motionFailure);
        // Scan each file exactly once even for a twelve-shot film. No pixels,
        // file names, paths or client-supplied ranges are returned.
        const data=async(file,sha256)=>{
          const {timesUs,differences,estimatedEnd,width,height,videoStartUs}=await scan(file.path,{signal});
          return {sha256,timesUs,differences,estimatedEnd,width,height,videoStartUs};
        };
        const original=await data(source,input.file.sha256);
        const movie=await data(target,input.result.sha256);
        await source.confirm();
        await target.confirm();
        signal.throwIfAborted();
        sendJson(res,200,{ok:true,original,movie});return;
      }
      if(comparing) {
        if(input.version!==undefined && (!prior || !render || !input.result?.videoId))
          throw motionFailure('请从有上一版的成片草稿中核对单镜。');
        const target=render && input.result?.videoId!==undefined ? await render(input.result,signal)
          : await checkedReference(uploadDir,input.result,signal);
        const previous=input.version!==undefined ? await prior(input,signal) : null;
        const report=await comparing(source,target,input,signal,previous);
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
