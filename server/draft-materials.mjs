import { requireResult } from './motion-guide.mjs';
import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, extname, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import { canExportMaterials, managedVideo, materialCopies, materialImages, materialPlatforms } from '../shared/draft-materials.mjs';
import { localVideoHash, publicationEvidence, workspaceVideoIndex, fileDeclaration } from '../shared/publish-target.mjs';
import { matchingLocalVideo, reservesPublication } from '../shared/automation-model.mjs';
import { coverName } from '../shared/video-covers.mjs';
import { crc32, storedZipWithFile } from '../shared/stored-zip.mjs';
import { videoDeclarations } from './distribution-preparation.mjs';
import { distributionCovers } from './distribution-covers.mjs';
import { ownsBilibiliVideo } from './bilibili-workflow.mjs';

const fail = (message,status=409) => Object.assign(new Error(message),{status,materials:true});
const stale = () => fail('草稿或投稿记录已变化，请刷新后重新核对。');
const badFile = () => fail('成片的位置或内容与原记录不符，请核对本机文件。');
const busy = new WeakSet();
const checksum = zlib.crc32 || crc32;
const hashPattern = /^[a-f0-9]{64}$/u;
// The original planner stored UUID-sanitizedName.ext. Keep reading those
// drafts, as well as the UUID-only fallback used on volumes without links.
const uploaded = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(?:-[a-zA-Z0-9\u4e00-\u9fa5_-]{1,80})?\.(?:mp4|mov|webm)$/u;
const platformKey = value => ['bilibili','B站','B 站','哔哩哔哩'].includes(value) ? 'bilibili'
  : !value || ['douyin','抖音'].includes(value) ? 'douyin' : '';

// A local export has no verified target account. Report a possible match,
// never assign a different platform's receipt or mark the video as published.
function recordedTargets(wb,draft,hash,index) {
  const blocked={};
  const owned=row=>row && (!row.account || row.account===wb.account);
  const drafts=wb.drafts.slice(), videos=[...(wb.videos||[])], metrics=[...(wb.metrics||[])];
  for (const entry of wb.trash||[]) if (owned(entry) && entry.item) {
    if (entry.collection==='drafts') drafts.push(entry.item);
    if (entry.collection==='metrics') metrics.push(entry.item);
    if (entry.collection==='videos') videos.push(entry.item);
  }
  const same=row=>owned(row) && (row.id===draft.id || row.asset===draft.asset || localVideoHash(row)===hash);
  if (videos.some(row=>same(row) && managedVideo(row)) || drafts.some(row=>same(row) && managedVideo(row)))
    throw fail('这条成片由原任务管理，请回到任务页核对。');
  const ids=new Set();
  for (const row of drafts) if (same(row)) {
    if (row.id) ids.add(row.id);
    const platform=platformKey(row.platform);
    if (platform && publicationEvidence(row)) blocked[platform]='本机已有这条视频的投稿或发布记录，请核对原稿与回收站。';
  }
  if (index.recorded.has(draft.id) || index.linkedHashes.has(hash))
    blocked.douyin='本机已有这条视频的抖音投稿记录，请核对原稿与回收站。';
  for (const row of metrics) if (owned(row) && ids.has(row.draftId) && row.platformWorkId && platformKey(row.platform))
    blocked[platformKey(row.platform)]='这条视频已关联平台作品，请先核对效果记录。';
  return {blocked,ids};
}

async function resolveMaterials(ctx,id,revision) {
  const {value:wb,revision:current}=await ctx.workspace.read();
  if (current!==revision) throw stale();
  const rows=wb.drafts.filter(row=>row?.id===id), draft=rows[0];
  if (rows.length!==1 || !wb.account || draft.account && draft.account!==wb.account) throw stale();
  if (!canExportMaterials(draft)) throw fail('请选择已保存的本机视频草稿，任务稿件请在原流程中核对。');
  const hash=draft.localVideo.sha256, index=workspaceVideoIndex(wb);
  const {blocked,ids}=recordedTargets(wb,draft,hash,index);
  const [queue,jobs]=await Promise.all([
    ctx.automation.store.read().then(result=>result.value).catch(()=>null),
    ctx.bilibili.workflow.list().catch(()=>null)
  ]);
  if (!jobs) blocked.bilibili='暂时无法核对 B 站投稿清单。';
  else if (jobs.some(job=>ownsBilibiliVideo(job,hash))) blocked.bilibili='B 站投稿清单已收录相同视频，请回到原记录核对。';
  let declaration, copies;
  try {
    declaration=videoDeclarations(wb,draft,hash,index).contentDeclaration;
    copies=materialCopies(draft);
  } catch (error) { throw fail(error.message); }
  if (!queue) blocked.douyin='暂时无法核对抖音队列。';
  else {
    const bound=queue.config.openApiWorkspace || queue.config.reviewWorkspace;
    if (bound && bound!==wb.account) blocked.douyin='抖音队列绑定在其他工作区。';
    else for (const row of queue.items) {
      const byHash=matchingLocalVideo([row],hash,queue.config.accountId) ||
        reservesPublication(row) && row.approval?.sha256===hash;
      if (byHash || ids.has(row.sourceDraftId) || row.sourcePath===draft.asset)
        blocked.douyin='抖音队列已有同稿或同片，请核对审批、排期和回执。';
      if (!byHash) continue;
      const linked=fileDeclaration(row);
      if (linked && declaration && linked!==declaration) throw fail('队列中的相同视频有不同的内容声明，请先核对原稿。');
      declaration ||= linked;
    }
  }
  const disclosure=declaration==='ai-generated' ? '含 AI 生成内容，投稿时请勾选平台的 AI 声明。'
    : declaration==='external-source' ? '含站外来源，投稿前请核实授权并保留来源。'
    : '投稿前请核实素材来源、授权和 AI 生成情况。';
  for (const platform of Object.keys(blocked)) delete copies[platform];
  const summary={copies,blocked,disclosure,sha256:hash,bytes:draft.localVideo.size,extension:extname(draft.asset).toLowerCase()};
  return {draft,account:wb.account,summary};
}

async function resolveVideo(ctx,draft,account) {
  const {asset,localVideo:file}=draft;
  if (draft.sourceMediaTaskId) {
    const record=await ctx.media.archivedMedia(asset,{taskId:draft.sourceMediaTaskId,account});
    if (!record || record.sha256!==file.sha256 || record.size!==file.size) throw badFile();
    return record.path;
  }
  const name=basename(asset), extension=extname(name);
  if (asset!==join(resolve(ctx.runtimeDir,'uploads'),name) || !['.mp4','.mov','.webm'].includes(extension) ||
      /^[\da-f-]{36}-edition\.mp4$/iu.test(name) ||
      name!=='finished-'+file.sha256+extension && !uploaded.test(name)) throw badFile();
  return asset;
}

async function inspect(path,file,video) {
  const stat=await lstat(path);
  if (!stat.isFile() || stat.size!==video.size || relative(path,await realpath(path))) throw badFile();
  if (file) {
    const info=await file.stat();
    if (info.size!==video.size || info.dev!==stat.dev || info.ino!==stat.ino) throw badFile();
  }
}

async function* fileBytes(file,path,video,signal,receipt) {
  const sha=createHash('sha256');
  let offset=0, crc=0;
  while(offset<video.size) {
    signal.throwIfAborted();
    const buf=Buffer.allocUnsafe(Math.min(1024*1024,video.size-offset));
    const {bytesRead}=await file.read(buf,0,buf.length,offset);
    if (!bytesRead) throw badFile();
    const chunk=buf.subarray(0,bytesRead);
    sha.update(chunk);
    offset+=bytesRead;
    if (receipt) crc=checksum(chunk,crc);
    else yield chunk;
  }
  if (sha.digest('hex')!==video.sha256) throw badFile();
  await inspect(path,file,video);
  if (receipt) receipt.crc=crc;
}

function textBytes(lines) {
  return Buffer.from('\ufeff'+lines.join('\n').replace(/\r?\n/gu,'\r\n')+'\r\n');
}
function packageEntries(summary,images,target) {
  const entries=[], platforms=materialPlatforms(target);
  const readme=['豆蜂本地投稿资料','仅用于整理素材。导出不会审批、上传、排期或发布。','提交前核对账号、作品管理与本机投稿记录，请勿重复投稿。',
    summary.disclosure,'请保留原片水印和必要署名。','', '视频 SHA-256  '+summary.sha256];
  for (const platform of platforms) {
    const copy=summary.copies[platform], bili=platform==='bilibili', label=bili ? 'B 站' : '抖音';
    const files=materialImages(images,platform).map(img=>coverName(img.ratio));
    readme.push('',label,files.length ? '封面  '+files.join('、') : '未附封面，请在投稿前选帧。',...copy.notes);
    if (bili) readme.push('请在投稿页核对分区、标签和声明。');
    entries.push([label+'-标题.txt',textBytes([copy.title])]);
    if (copy.body) entries.push([label+(bili ? '-简介.txt' : '-文案.txt'),textBytes([copy.body])]);
    if (copy.tags?.length) entries.push([label+'-标签.txt',textBytes(copy.tags)]);
  }
  entries.unshift(['投稿说明.txt',textBytes(readme)]);
  for (const image of materialImages(images,target)) entries.push([coverName(image.ratio),image.data]);
  return entries;
}

const headers={'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff',
  'Cross-Origin-Resource-Policy':'same-origin','Referrer-Policy':'no-referrer'};

export async function serveDraftMaterials(ctx,req,res,url) {
  if (req.headers['sec-fetch-site']!=='same-origin' || req.headers['x-doufeng-materials']!=='1')
    throw fail('请在本机工作台导出投稿资料。',403);
  const revision=req.headers['if-match'], params=url.searchParams;
  const id=params.get('draft'), target=params.get('target'), preview=target===null;
  if (typeof revision!=='string' || !hashPattern.test(revision)) throw fail('导出需要已保存的工作区版本。',428);
  if (!id || id.length>256 || /[\x00-\x1f]/u.test(id) || params.size!==(preview ? 1 : 2) ||
      !preview && !materialPlatforms(target).length) throw fail('请选择草稿和导出平台。',400);
  if (busy.has(ctx.workspace)) throw fail('正在整理另一份投稿资料，请稍后再试。',429);
  busy.add(ctx.workspace);
  const controller=new AbortController(), signal=controller.signal, stop=()=>{if (!res.writableFinished) controller.abort();};
  res.once('close',stop);
  let file;
  try {
    const {draft,account,summary}=await resolveMaterials(ctx,id,revision);
    const selected=preview ? Object.keys(summary.copies) : materialPlatforms(target);
    for (const key of selected) if (summary.blocked[key]) throw fail(summary.blocked[key]);
    const video=draft.localVideo;
    const path=await resolveVideo(ctx,draft,account);
    await inspect(path,null,video);
    await requireResult(path,fail);
    const covers=await distributionCovers(ctx.runtimeDir,draft,video.sha256,selected,signal,{includeBytes:!preview})
      .catch(()=>{throw fail('关联的封面已变化或缺失，请重新选帧或取消关联。');});
    signal.throwIfAborted();
    if (preview) {
      const images=(covers?.images || []).map(({ratio,width,height,bytes})=>({ratio,width,height,bytes}));
      const body=Buffer.from(JSON.stringify({ok:true,...summary,images,atMs:covers?.atMs ?? null}));
      res.writeHead(200,{...headers,'Content-Type':'application/json; charset=utf-8','Content-Length':body.length});
      res.end(body);
      return;
    }
    const recheck=async()=>{
      signal.throwIfAborted();
      const now=await resolveMaterials(ctx,id,revision);
      if (selected.some(key=>now.summary.blocked[key]) || now.summary.disclosure!==summary.disclosure ||
          await resolveVideo(ctx,draft,account)!==path) throw stale();
      signal.throwIfAborted();
    };
    const receipt={};
    file=await open(path,'r');
    await inspect(path,file,video);
    for await (const unused of fileBytes(file,path,video,signal,receipt)) { /* hash pass only */ }
    await recheck();
    const entries=packageEntries(summary,covers?.images || [],target);
    const zip=storedZipWithFile(entries,{name:'video'+summary.extension,length:video.size,crc:receipt.crc},checksum);
    async function* bytes() {
      yield* zip.before;
      yield* fileBytes(file,path,video,signal);
      await recheck();
      yield* zip.after;
    }
    res.writeHead(200,{...headers,'Content-Type':'application/zip','Content-Length':zip.length,
      'Content-Disposition':'attachment; filename="doufeng-'+target+'.zip"'});
    await pipeline(Readable.from(bytes(),{objectMode:false}),res,{signal});
  } catch (error) {
    if (error.materials) throw error;
    throw Object.assign(fail('无法核对本机视频、封面或投稿记录，导出已停止。'),{cause:error});
  } finally {
    res.off('close',stop);
    await file?.close().catch(()=>{});
    busy.delete(ctx.workspace);
  }
}
