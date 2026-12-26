import { markMotionGuide } from './motion-guide.mjs';
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, rmdir, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { hashFile } from '../lib/fs-utils.mjs';
import { mediaEncoder } from '../lib/media-encoder.mjs';
import { localInput } from './local-edit.mjs';
import { motionFailure } from './motion-reference.mjs';
import { scanMotion } from './motion-scan.mjs';

const execute=promisify(execFile);
const limit=512*1024*1024;

export function clipRange(range,sha256) {
  if (!range || typeof range!=='object' || Array.isArray(range) || !sha256 || range.sha256!==sha256 ||
      Object.keys(range).some(key=>!['startFrame','endFrame','startUs','endUs','sha256'].includes(key)))
    throw motionFailure('请按本次参考片的帧号导出。');
  const {startFrame,endFrame,startUs,endUs}=range;
  if (![startFrame,endFrame,startUs,endUs].every(Number.isSafeInteger) ||
      startFrame<0 || endFrame<=startFrame || endFrame>14400 || startUs<0 || endUs<=startUs || endUs>120000000)
    throw motionFailure('原片入点或出点无效。');
  return range;
}

export function checkClipTimes(actual,expected) {
  // Each boundary was rounded to a microsecond before subtraction.
  if(actual.length!==expected.length || actual.some((time,i)=>!Number.isSafeInteger(time) || Math.abs(time-expected[i])>2))
    throw motionFailure('导出片段与原片的逐帧时间不符，已停止下载。',422);
}

export async function renderMotionClip(source,input,output,{signal,encoder=mediaEncoder,analyzed}={}) {
  const {startFrame,endFrame,startUs,endUs}=clipRange(input.range,input.file.sha256);
  const binary=await encoder({signal});
  const scan=path=>scanMotion(path,{signal,encoder:async()=>binary});
  const {timesUs,estimatedEnd}=analyzed || await scan(source.path);
  if(analyzed) await source.unchanged();
  if(timesUs[startFrame]!==startUs || timesUs[endFrame]!==endUs)
    throw motionFailure('本次解码与选段时间不一致，请重新分析原片。',409);
  const expected=timesUs.slice(startFrame,endFrame+1).map(value=>value-startUs);
  const frames=endFrame-startFrame, lastDuration=expected.at(-1)-expected.at(-2);
  // MP4 normally derives packet duration from the next DTS. Supply an
  // explicit duration for the last packet, even when the next source frame
  // would have been in a slower or faster section of a screen recording.
  const filters=['trim=start_frame='+startFrame+':end_frame='+endFrame,'setpts=PTS-STARTPTS',
    'scale=ceil(iw/2)*2:ceil(ih/2)*2:flags=lanczos','format=yuv420p'];
  const args=['-nostdin','-v','error','-xerror','-n','-threads','2',...localInput,'-i',source.path,
    '-map','0:V:0','-an','-sn','-dn','-map_metadata','-1','-map_chapters','-1',
    '-vf',filters.join(','),'-fps_mode','passthrough','-enc_time_base:v','1:1000000',
    '-c:v','libx264','-preset','veryfast','-threads','2','-bf','0','-crf','18',
    '-bsf:v',"setts=duration='if(eq(N,"+(frames-1)+"),"+lastDuration+",DURATION)'",
    '-video_track_timescale','1000000','-movflags','+faststart','-fs',String(limit),output];
  try {
    await execute(binary,args,{windowsHide:true,maxBuffer:256*1024,timeout:120000,signal});
  } catch(error) {
    signal?.throwIfAborted();
    if(error.killed) throw motionFailure('导出超时，请缩短选段。',408);
    throw motionFailure('本机无法导出这段静音视频，请检查 FFmpeg 与可用磁盘空间。',422);
  }
  await markMotionGuide(output);
  const {size}=await stat(output);
  if(size>=limit) throw motionFailure('导出片段超过 512 MB，请缩短选段。',413);
  const actual=await scan(output);
  checkClipTimes(actual.timesUs,expected);
  if(analyzed) await source.unchanged();
  else await source.confirm();
  const sha256=await hashFile(output,{signal});
  return {frames,durationUs:endUs-startUs,sha256,size,estimatedEnd:estimatedEnd && endFrame===timesUs.length-1};
}

export async function exportMotionClip(source,input,res,signal) {
  const temp=await mkdtemp(join(tmpdir(),'doufeng-motion-'));
  const path=join(temp,'clip.mp4');
  try {
    const result=await renderMotionClip(source,input,path,{signal});
    const {startFrame,endFrame}=input.range;
    signal.throwIfAborted();
    res.writeHead(200,{
      'Content-Type':'video/mp4','Content-Length':result.size,
      'Content-Disposition':'attachment; filename="motion-'+startFrame+'-'+endFrame+'.mp4"',
      'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
      'X-Doufeng-Motion-Frames':result.frames,'X-Doufeng-Motion-Sha256':result.sha256,
      'X-Doufeng-Motion-Duration':result.durationUs,
    });
    await pipeline(createReadStream(path),res,{signal});
  } finally {
    await unlink(path).catch(()=>{});
    await rmdir(temp).catch(()=>{});
  }
}
