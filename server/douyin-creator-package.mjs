import { lstat, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { relative } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import { hashFile } from '../lib/fs-utils.mjs';
import { storedZip } from '../shared/stored-zip.mjs';
import { coastPublishNotes, notesForFile } from './coast-publish-notes.mjs';
import { creatorPackageRun, reservesPublication, validatePublishText } from '../shared/automation-model.mjs';

const problem = (message, status=409) => Object.assign(new Error(message), {status});
const busy = new WeakSet();
const idPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
const text = value => Buffer.from('\ufeff'+value.replace(/\r?\n/g,'\r\n')+'\r\n','utf8');

async function snapshot(ap) {
  return Promise.all([ap.automation.store.read(), ap.workspace.read(), ap.store.read()]);
}

// Only originals minted by this workbench can be packaged. No paths, text,
// credentials, account details or proposed schedule are accepted from the UI.
async function prepare(ap, id, revision, signal, notesOnly, pickup) {
  if (!idPattern.test(id)) throw problem('无效的送审记录。',400);
  if (!revision) throw problem('请刷新后再下载当前版本。',428);
  const records = await snapshot(ap);
  const [{value:queue, revision:current}, {value:wb}, {value:editions}] = records;
  if (current !== revision) throw problem('队列已更新，请重新打开当前作品。');
  const { config, items } = queue;
  const matching = items.filter(row=>row.id===id);
  if (matching.length !== 1) throw problem('无法核对这条送审记录。');
  const [item] = matching;
  const runId=creatorPackageRun(item,config);
  if (!runId) throw problem('仅能整理本期未批准、未提交且保留 AI 声明的本机送审稿。');
  if (!wb.account || (pickup && wb.account!==pickup.account) ||
      [config.openApiWorkspace,config.reviewWorkspace].some(name=>name && name!==wb.account))
    throw problem('工作区与原送审账号不符，请切回原账号。');
  const drafts=wb.drafts.filter(d=>d.id===item.sourceDraftId);
  const runs=editions.runs.filter(r=>r.id===runId);
  if (drafts.length!==1 || runs.length!==1) throw problem('原始稿件缺失或重复，请查看收稿记录。');
  const [draft]=drafts, [run]=runs;
  const issue=ap.editionQueueIssue(editions,wb,draft,run,false);
  if (issue) throw problem(issue);
  if (!run.checksums?.poster || !run.checksums.video || items.some(row=>row.id!==id &&
      (row.sourceDraftId===draft.id || row.sourcePath===item.sourcePath ||
        (reservesPublication(row) && row.approval?.sha256===run.checksums.video))))
    throw problem('缺少原始成片或已有同一素材的投稿记录，请先核对。');
  const {title,caption}=validatePublishText(item.title,item.caption);
  signal?.throwIfAborted();
  const source=await ap.automation.sourceFile(item,config.folder);
  // Read only verified originals into the download. The pending copy and
  // accepted draft must independently agree, including after a text edit.
  for (const path of new Set([item.sourcePath,draft.asset])) {
    const info=await lstat(path);
    if (!info.isFile() || info.nlink!==1 || info.size!==item.sourceSize || info.size>96*1024*1024 ||
        relative(path,await realpath(path))!=='' || await hashFile(path)!==run.checksums.video)
      throw problem('本机成片与原稿不一致，请核对素材。');
    signal?.throwIfAborted();
  }
  const video=await ap.file(runId,'video',run.checksums.video);
  const poster=await ap.file(runId,'poster',run.checksums.poster);
  const note=coastPublishNotes(editions,run,{title,caption});
  signal?.throwIfAborted();
  const after=await snapshot(ap);
  if (after.some((read,i)=>read.revision!==records[i].revision) ||
      source!==await ap.automation.sourceFile(item,config.folder))
    throw problem('整理期间账号、稿件或队列发生变化，请刷新后再试。');
  if(pickup){
    const info={title,caption,note,videoSize:video.bytes.length,posterSize:poster.bytes.length};
    const stamp=createHash('sha256').update(JSON.stringify([
      revision,id,run.id,run.account,run.checksums.video,run.checksums.poster,info
    ])).digest('hex');
    if(pickup.stamp!==undefined&&stamp!==pickup.stamp)throw problem('取件内容已变更，请在工作台重新核对。');
    const bytes=pickup.kind==='video'?video.bytes:pickup.kind==='poster'?poster.bytes:undefined;
    return {stamp,info,bytes};
  }
  if(notesOnly)return {title,caption,note};
  const instructions=[
    '豆蜂本地素材包','',
    '本包只保存已送审版本，未批准、未排期、未投稿。下载不会更改队列。',
    '发布前核对成片、封面、标题、正文、素材权利和目标账号。请先排查是否已发布或已存入平台草稿箱。',
    '本作品包含 AI 生成内容。发布时请按平台要求标明 AI 生成，无法保留声明时请勿发布。',
    '如已发布，请核实公开作品并在豆蜂关联原稿，避免重复投稿。',
    ...notesForFile(note),
    '', '成片 SHA-256  '+run.checksums.video, '封面 SHA-256  '+run.checksums.poster
  ];
  return storedZip([
    ['成片.mp4',video.bytes], ['封面.png',poster.bytes],
    ['标题.txt',text(title)], ['正文与话题.txt',text(caption)],
    ['发布前请读.txt',text(instructions.join('\n'))]
  ], zlib.crc32);
}

// Called only by the paired single-item session. Never keep the video or
// the text in that session, and never resolve file names from a phone.
export async function readCreatorPickup(ap,ticket,signal) {
  if(busy.has(ap))throw problem('素材正在核对，请稍后再试。',429);
  busy.add(ap);
  try{
    return await prepare(ap,ticket.id,ticket.revision,signal,false,ticket);
  }finally{busy.delete(ap);}
}

export async function serveCreatorPackage(ap, req, res, id, {notesOnly=false}={}) {
  if (req.headers['sec-fetch-site']!=='same-origin' || req.headers['x-doufeng-package']!=='1')
    throw problem('请从本机工作台下载当前送审稿。',403);
  if (busy.has(ap)) throw problem('另一个素材包正在整理，请稍后再试。',429);
  busy.add(ap);
  const controller=new AbortController();
  const stop=()=>controller.abort();
  res.once('close',stop);
  try {
    const result=await prepare(ap,id,req.headers['if-match'],controller.signal,notesOnly);
    if (controller.signal.aborted) return;
    const headers={'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff',
      'Cross-Origin-Resource-Policy':'same-origin','Referrer-Policy':'no-referrer'};
    if(notesOnly){
      const body=Buffer.from(JSON.stringify(result));
      res.writeHead(200,{...headers,'Content-Type':'application/json; charset=utf-8','Content-Length':body.length});
      res.end(body);
      return;
    }
    res.writeHead(200,{...headers,'Content-Type':'application/zip','Content-Length':result.length,
      'Content-Disposition':'attachment; filename="doufeng-materials.zip"'});
    await pipeline(Readable.from(result.parts,{objectMode:false}),res);
  } catch(error) {
    if (error.status && !error.code) throw error;
    throw problem('无法核对原始成片或封面，已停止下载。');
  } finally {
    res.off('close',stop);
    busy.delete(ap);
  }
}
