import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdtemp, open, realpath, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import { mediaEncoder } from '../lib/media-encoder.mjs';
import { characterName, maxCharacterBytes } from '../workbuddy/connector/lib/character-image.mjs';
import { verifyCharacterPng } from './cover-image.mjs';
import { storedZipWithFiles, crc32 } from '../shared/stored-zip.mjs';
import { constantRate, motionPrompt, referenceFile, referenceRange, secondsText } from '../workbuddy/connector/lib/motion-reference.mjs';
import { scanMotion } from './motion-scan.mjs';
import { motionFailure } from './motion-reference.mjs';
import { renderMotionClip } from './motion-clip.mjs';

const limit=512*1024*1024;
const checksum=zlib.crc32 || crc32;
const text=value=>Buffer.from('\ufeff'+value+'\r\n','utf8');
const description=value=>{
  if (value==null) return '';
  if(typeof value!=='string' || value.length>5000 || /[\0\u0001-\u0008\u000b-\u000c\u000e-\u001f\u007f]/u.test(value))
    throw motionFailure('镜头描述过长或格式不正确。');
  return value;
};

export function planMotionPack({file,shots,subject,visualIdentity,selection},analyzed) {
  if(!Array.isArray(shots) || !shots.length || shots.length>12) throw motionFailure('请选择 1–12 段原动作。');
  const selected=new Map();
  if (selection!==undefined) {
    if (!Array.isArray(selection) || !selection.length || selection.length>shots.length)
      throw motionFailure('请选择本次需要的镜头。');
    for (const [i,item] of selection.entries()) {
      if (!Number.isSafeInteger(item?.index) || item.index<0 || item.index>=shots.length ||
          i && item.index<=selection[i-1].index || Object.keys(item).some(key=>!['index','fixes'].includes(key)))
        throw motionFailure('请选择有效的不重复分镜，按原片顺序导出。');
      selected.set(item.index,item);
    }
  }
  const {timesUs,width,height,estimatedEnd}=analyzed;
  const durationUs=timesUs.at(-1);
  const motionReference=referenceFile({...file,path:file.name,fileName:'reference.mp4',
    duration:durationUs/1e6,width,height,frames:timesUs.length-1,durationUs,estimatedEnd,frameRate:constantRate(timesUs,estimatedEnd)});
  const project={motionReference,subject:description(subject),visualIdentity:description(visualIdentity),shots:[]};
  return shots.map((shot,index)=>{
    if(!shot || typeof shot!=='object' || Object.keys(shot).some(key=>!['motion','startState','endState','camera','action','character'].includes(key)))
      throw motionFailure('仅允许导出分镜描述与原片选段。');
    const character=characterName(shot.character);
    if(shot.character!==undefined && !character)throw motionFailure('请选择存放在本机素材库中的角色图。');
    let motion;
    try { motion=referenceRange(shot.motion,motionReference); }
    catch { throw motionFailure('原片切点或动作标记有误，请重新打开原片。'); }
    if(!motion || index && motion.startFrame!==project.shots[index-1].motion.endFrame ||
        motion.startUs!==timesUs[motion.startFrame] || motion.endUs!==timesUs[motion.endFrame] ||
        motion.beats.some(beat=>beat.us!==timesUs[beat.frame]))
      throw motionFailure('分镜时间与原片不一致，请重新核对切点。',409);
    const {beats,frameRate,...range}=motion;
    project.shots.push({motion,camera:description(shot.camera),action:description(shot.action),
      startState:description(shot.startState),endState:description(shot.endState)});
    if (selected.size && !selected.has(index)) return;
    const fixes=selected.get(index)?.fixes;
    const number=String(index+1).padStart(2,'0');
    let prompt;
    try { prompt=motionPrompt(project,index,{fixes}); }
    catch (error) {
      if (fixes!==undefined && /修正/.test(error.message)) throw motionFailure(error.message);
      throw motionFailure('请检查分镜描述，不要在提示词中放入路径或链接。');
    }
    return {number,range,...(fixes?.length?{fixes}:{}),beats:beats.map(mark=>({...mark,offsetUs:mark.us-range.startUs})),prompt,character,
      video:'shot-'+number+'.mp4',guide:'shot-'+number+'.txt'};
  }).filter(Boolean);
}

export async function readCharacterCopy(folder,name,signal) {
  const expected=characterName(name);
  const invalid=()=>motionFailure('角色图缺失或内容有变化，请重新选择，或取消附带角色图。',409);
  if(!expected) throw invalid();
  const path=join(folder,name);
  let handle;
  try {
    signal?.throwIfAborted();
    const info=await lstat(path);
    if(!info.isFile() || info.size<45 || info.size>maxCharacterBytes || relative(path,await realpath(path))) throw invalid();
    handle=await open(path,'r');
    const current=await handle.stat();
    if(current.dev!==info.dev || current.ino!==info.ino || current.size!==info.size) throw invalid();
    const bytes=Buffer.alloc(info.size);
    let offset=0;
    while(offset<info.size) {
      signal?.throwIfAborted();
      const {bytesRead}=await handle.read(bytes,offset,info.size-offset,offset);
      if(!bytesRead)throw invalid();
      offset+=bytesRead;
    }
    if((await handle.stat()).size!==bytes.length || createHash('sha256').update(bytes).digest('hex')!==expected.sha256)
      throw invalid();
    await verifyCharacterPng(bytes);
    return bytes;
  } catch { signal?.throwIfAborted();throw invalid(); }
  finally { await handle?.close().catch(()=>{}); }
}

async function* checkedClip(file,signal) {
  const hash=createHash('sha256');
  let count=0,crc=0;
  for await(const bytes of createReadStream(file.path,{signal})) {
    count+=bytes.length;
    if(count>file.length) throw motionFailure('片段在导出时变化。',409);
    hash.update(bytes);crc=checksum(bytes,crc);
    yield bytes;
  }
  if(count!==file.length || hash.digest('hex')!==file.sha256) throw motionFailure('片段校验失败。',409);
  file.crc=crc;
}

export async function exportMotionPack(source,input,res,signal) {
  const binary=await mediaEncoder({signal}),encoder=async()=>binary;
  const analyzed=await scanMotion(source.path,{signal,encoder});
  const plan=planMotionPack(input,analyzed);
  const temp=await mkdtemp(join(tmpdir(),'doufeng-storyboard-'));
  const paths=[],files=[],entries=[],rows=[];
  const list=['原动作分镜表','同一编号的 MP4 与 TXT 配套使用。先在视频编辑工具中选此片段和角色参考图，再核对提示词。'+
    '保留各平台要求的标识，逐段检查动作、机位和前后遮挡。','视频均为静音参考。帧序号从 0 开始，出点属于下一段。',''];
  try {
    let bytes=0;
    const images=new Map();
    for(const item of plan) {
      const ref=item.character;
      if(!ref || images.has(ref.sha256))continue;
      const png=await readCharacterCopy(dirname(source.path),ref.name,signal);
      bytes+=png.length;
      if(bytes>64*1024*1024)throw motionFailure('角色图合计超过 64 MB，请缩小图片或取消附带角色图。',413);
      const name='character-'+String(images.size+1).padStart(2,'0')+'.png';
      images.set(ref.sha256,name);entries.push([name,png]);
    }
    if(input.selection) list.push('仅含所选镜头。文件名沿用原片编号，请逐镜替换并重新验收。','');
    for(const {number,range,video,guide,beats,prompt,character,fixes} of plan) {
      signal.throwIfAborted();
      const path=join(temp,video);
      if (resolve(temp,video)===resolve(source.path)) throw motionFailure('临时路径冲突。');
      paths.push(path);
      const result=await renderMotionClip(source,{file:input.file,range},path,{signal,encoder,analyzed});
      bytes+=result.size;
      if(bytes>=limit) throw motionFailure('分镜包超过 512 MB，请分段导出。',413);
      const file={name:video,length:result.size,path,sha256:result.sha256};
      for await(const _ of checkedClip(file,signal)) { /* Compute CRC before writing the ZIP header. */ }
      files.push(file);
      const {startFrame,endFrame,startUs,endUs}=range;
      const image=images.get(character?.sha256);
      rows.push({video,guide,startFrame,endFrame,startUs,endUs,...result,beats,
        ...(input.selection?{shotNumber:Number(number),fixes:fixes || []}:{}),
        ...(image?{image,imageSha256:character.sha256}:{})});
      list.push(number+'　原片 '+secondsText(startUs)+'–'+secondsText(endUs)+' 秒　'+result.frames+
        ' 帧　'+secondsText(result.durationUs)+' 秒'+(result.estimatedEnd?'（末帧时长估算）':'')+
        '　'+(image?'角色图 '+image:'请另选角色图'));
      for(const mark of beats) list.push('    片段内 '+secondsText(mark.offsetUs)+' 秒　'+(mark.note||'匹配原动作'));
      for (const {flag,offsetUs} of fixes || []) {
        list.push('    复核 '+(offsetUs===undefined?'全段':'片段内 '+secondsText(offsetUs)+' 秒')+'　'+flag);
      }
      entries.push([guide,text(prompt)]);
    }
    const summary={version:1,sourceSha256:input.file.sha256,timeUnit:'microseconds',endExclusive:true,frameBase:0,silent:true,...(input.selection?{totalShots:input.shots.length}:{}),shots:rows};
    entries.unshift(['分镜表.txt',text(list.join('\r\n'))],['timeline.json',textJson(summary)]);
    const zip=storedZipWithFiles(entries,files,checksum);
    if(zip.length>limit) throw motionFailure('分镜包超过 512 MB，请分段导出。',413);
    await source.confirm();
    async function* bytesOfArchive() {
      for (const part of zip.before) {
        if (part instanceof Uint8Array) yield part;
        else yield* checkedClip(part,signal);
      }
      await source.unchanged();
      yield* zip.after;
    }
    res.writeHead(200,{'Content-Disposition':'attachment; filename="motion-kit.zip"',
      'Content-Type':'application/zip','Cache-Control':'no-store','Content-Length':zip.length,
      'X-Content-Type-Options':'nosniff','X-Doufeng-Motion-Shots':files.length});
    await pipeline(Readable.from(bytesOfArchive(),{objectMode:false}),res,{signal});
  } finally {
    for(const path of paths) await unlink(path).catch(()=>{});
    await rmdir(temp).catch(()=>{});
  }
}
function textJson(value) {return Buffer.from(JSON.stringify(value,null,2)+'\n','utf8');}
