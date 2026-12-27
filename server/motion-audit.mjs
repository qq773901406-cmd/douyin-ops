import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mediaEncoder } from '../lib/media-encoder.mjs';
import { clipRate, editRates } from '../shared/local-video.mjs';
import { localInput } from './local-edit.mjs';
import { clipRange } from './motion-clip.mjs';
import { motionFailure } from './motion-reference.mjs';
import { scanMotion } from './motion-scan.mjs';
import { requireResult } from './motion-guide.mjs';

const execute=promisify(execFile);
const maxSide=384;
const changed=()=>motionFailure('分镜和本机视频时间不符，请核对切点与原文件。',409);
const fields=(obj,allowed)=>obj && typeof obj==='object' && !Array.isArray(obj) &&
  Object.keys(obj).every(k=>allowed.includes(k));

export function auditRequest({file,range,cut,result}) {
  if(!file?.sha256 || !result?.sha256 || file.sha256===result.sha256)
    throw motionFailure('请分别选择原动作片与本镜的生成结果。');
  if(!fields(range,['startFrame','endFrame','startUs','endUs','sha256','beats'])) throw changed();
  const {beats=[],...raw}=range;
  clipRange(raw,file.sha256);
  if(!Array.isArray(beats) || beats.length>12 || beats.some((beat,i)=>
    !fields(beat,['frame','us']) || !Number.isSafeInteger(beat.frame) || !Number.isSafeInteger(beat.us) ||
    beat.frame<raw.startFrame || beat.frame>=raw.endFrame || beat.us<raw.startUs || beat.us>=raw.endUs ||
    i>0 && (beat.frame<=beats[i-1].frame || beat.us<=beats[i-1].us))) throw changed();
  let trim=null;
  if(cut!=null) {
    const {startFrame,endFrame,frameRate=clipRate}=cut;
    if(!fields(cut,['startFrame','endFrame','sha256','frameRate']) || cut.sha256!==result.sha256 ||
        !editRates.includes(frameRate) || !Number.isSafeInteger(startFrame) || !Number.isSafeInteger(endFrame) ||
        startFrame<0 || endFrame<=startFrame || endFrame>120*frameRate) throw changed();
    trim={from:Math.round(startFrame*1e6/frameRate),to:Math.round(endFrame*1e6/frameRate)};
  }
  return {original:{...raw,beats},trim};
}

// The time domain of each input starts at its first displayed video frame.
// No time stretching and no repeat of the final frame past a shorter clip.
// Independently rounded microsecond timestamps may differ by one at a cut.
function shown(track,offsetUs) {
  if(offsetUs<0 || offsetUs>=track.durationUs) return null;
  const value=track.from+offsetUs;
  let low=0,high=track.timesUs.length-1;
  while(low+1<high) {
    const mid=(low+high)>>1;
    if(track.timesUs[mid]<=value) low=mid;
    else high=mid;
  }
  if(track.timesUs[high]===value+1 && track.timesUs[high]<track.to && track.timesUs[high]-track.timesUs[low]>2)
    low=high;
  return {frame:low,us:track.timesUs[low]};
}

function trackData(scan,from,to) {
  const end=scan.timesUs.at(-1);
  if(from<0 || from>=end || to<=from) throw changed();
  const stop=Math.min(end,to);
  return {...scan,from,to:stop,durationUs:stop-from,estimatedEnd:scan.estimatedEnd && stop===end};
}

function movement(track,duration) {
  const values=Array(48).fill(0);
  let peak=0,at=null;
  for(let frame=1;frame<track.differences.length;frame++) {
    const offset=track.timesUs[frame]-track.from;
    if(offset<=0 || offset>=track.durationUs) continue;
    const delta=track.differences[frame];
    values[Math.floor(48*offset/duration)]+=delta;
    if(delta>peak) { peak=delta;at=offset; }
  }
  return {peak,at,values};
}

export function auditTimeline(query,source,target,prior) {
  const {original,trim}=auditRequest(query);
  if(source.timesUs[original.startFrame]!==original.startUs ||
      source.timesUs[original.endFrame]!==original.endUs ||
      original.beats.some(b=>source.timesUs[b.frame]!==b.us)) throw changed();
  const a=trackData(source,original.startUs,original.endUs);
  const b=trackData(target,trim?.from ?? 0,trim?.to ?? target.timesUs.at(-1));
  let c;
  if(prior) {
    const {scan,cut}=prior;
    const {startFrame:first,endFrame:end,frameRate:fps,sha256}=cut;
    if (!editRates.includes(fps) || !Number.isSafeInteger(first) || !Number.isSafeInteger(end) ||
        first<0 || first>=end || end>=scan.timesUs.length || sha256!==query.version?.sha256 ||
        !sha256 || [query.file.sha256,query.result.sha256].includes(sha256) || scan.videoStartUs ||
        scan.timesUs.some((v,i)=>Math.abs(v-Math.round(i*1e6/fps))>1)) throw changed();
    c=trackData(scan,scan.timesUs[first],scan.timesUs[end]);
  }
  const max=Math.max(a.durationUs,b.durationUs),min=Math.min(a.durationUs,b.durationUs);
  const duration=Math.max(max,c?.durationUs || 0);
  const left=movement(a,duration),right=movement(b,duration);
  const samples=new Map();
  function add(offsetUs,reason,index) {
    const item=samples.get(offsetUs)||{offsetUs,reasons:[]};
    item.reasons.push(reason);
    if(index!==undefined) item.beat=index;
    samples.set(offsetUs,item);
  }
  add(0,'start');
  for(const q of [1,2,3]) add(Math.floor(min*q/4),'sample');
  add(a.timesUs[original.endFrame-1]-a.from,'last');
  if(left.peak>=8) add(left.at,'source-peak');
  if(right.peak>=8) add(right.at,'result-peak');
  if(max-min>1000) add(min+Math.floor((max-min)/2),'extra');
  if(c && (c.durationUs>max+1000 || c.durationUs<min-1000)) {
    const edge=c.durationUs>max?max:min;
    add(Math.floor((edge+c.durationUs)/2),'extra');
  }
  original.beats.forEach(({us},i)=>add(us-a.from,'beat',i));
  for(const {offsetUs,flags} of prior?.marks || []) {
    add(offsetUs,'review');
    samples.get(offsetUs).review=flags;
  }
  const rows=[];
  for(const item of [...samples.values()].sort((x,y)=>x.offsetUs-y.offsetUs)) {
    const source=shown(a,item.offsetUs),result=shown(b,item.offsetUs);
    const previous=rows.at(-1),old=c && shown(c,item.offsetUs);
    // Keep a marked moment at its exact time, even when it shares a frame
    // pair with a regular sample in a low-frame-rate recording.
    if(previous && !previous.review && !item.review &&
        previous.source?.frame===source?.frame && previous.result?.frame===result?.frame &&
        previous.previous?.frame===old?.frame) {
      if(previous.beat===undefined && item.beat!==undefined) {
        previous.offsetUs=item.offsetUs;previous.beat=item.beat;
      }
      previous.reasons=[...new Set([...previous.reasons,...item.reasons])];
    } else rows.push({...item,source,result,...(c?{previous:old}:{})});
  }
  const describe=(track,changes,sha256)=>({sha256,from:track.from,to:track.to,estimatedEnd:!!track.estimatedEnd,
    durationUs:track.durationUs,activity:changes.values});
  return {source:describe(a,left,query.file.sha256),result:describe(b,right,query.result.sha256),
    ...(c?{previous:describe(c,movement(c,duration),prior.cut.sha256)}:{}),
    requestedEndUs:trim?.to??b.to,rows};
}

// Split the trusted encoder's bounded PNG stream at chunk boundaries.
// A sequence of IEND bytes inside compressed image data is not a delimiter.
export function splitFrames(data,frames) {
  const output={},signature=Buffer.from([137,80,78,71,13,10,26,10]);
  const invalid=()=>motionFailure('提取到的画面不完整，请重新生成对照图。',422);
  let offset=0;
  for(const frame of frames) {
    const start=offset;
    if(!data.subarray(start,start+8).equals(signature)) throw invalid();
    offset+=8;
    for(;;) {
      if(offset+12>data.length) throw invalid();
      const length=data.readUInt32BE(offset),tag=data.toString('latin1',offset+4,offset+8);
      if(length>data.length-offset-12) throw invalid();
      if(offset===start+8 && (tag!=='IHDR' || length!==13 ||
        [offset+8,offset+12].some(i=>!data.readUInt32BE(i)||data.readUInt32BE(i)>maxSide))) throw invalid();
      offset+=length+12;
      if(tag==='IEND') {
        if(length) throw invalid();
        break;
      }
    }
    output[frame]=data.toString('base64',start,offset);
  }
  if(offset!==data.length) throw invalid();
  return output;
}

async function extract(path,frames,signal) {
  signal?.throwIfAborted();
  const ffmpeg=await mediaEncoder({signal});
  const select=frames.map(n=>'eq(n,'+n+')').join('+');
  const width="if(gte(dar,1),384,max(1,round(384*dar)))";
  const height="if(gte(dar,1),max(1,round(384/dar)),384)";
  const args=['-nostdin','-hide_banner','-nostats','-v','error','-xerror','-threads','2',
    ...localInput,'-i',path,'-map','0:V:0','-an','-sn','-dn','-map_metadata','-1',
    '-vf',"select='"+select+"',scale=w='"+width+"':h='"+height+"':flags=lanczos,setsar=1,format=rgb24",
    '-fps_mode','passthrough','-threads','1','-frames:v',String(frames.length),
    '-c:v','png','-compression_level','3','-f','image2pipe','pipe:1'];
  let data;
  try {
    const {stdout}=await execute(ffmpeg,args,{windowsHide:true,signal,timeout:120000,maxBuffer:12*1024*1024,encoding:'buffer'});
    data=stdout;
  } catch(error) {
    signal?.throwIfAborted();
    throw motionFailure('未能完整提取画面，请确认视频可解码或改用较短选段。',422);
  }
  return splitFrames(data,frames);
}

export async function motionAudit(source,target,query,signal,previous) {
  auditRequest(query);
  await requireResult(target.path,motionFailure);
  if (previous) await requireResult(previous.path,motionFailure);
  const first=await scanMotion(source.path,{signal});
  const second=await scanMotion(target.path,{signal});
  const prior=previous && {scan:await scanMotion(previous.path,{signal}),cut:previous.cut,marks:previous.marks};
  const report=auditTimeline(query,first,second,prior);
  const tracks=[['source',source],['result',target]];
  if(previous) tracks.push(['previous',previous]);
  for(const [key,file] of tracks) {
    await file.unchanged();
    const frames=[...new Set(report.rows.map(row=>row[key]?.frame).filter(Number.isInteger))].sort((a,b)=>a-b);
    report[key].images=await extract(file.path,frames,signal);
  }
  await source.confirm();
  await target.confirm();
  await previous?.confirm();
  return report;
}
