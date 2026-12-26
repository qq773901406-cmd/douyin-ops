import { requireResult } from './motion-guide.mjs';
import { lstat, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { hashFile } from '../lib/fs-utils.mjs';

import { clipRate, editRates } from '../shared/local-video.mjs';
const sampleRate = 48000;
const invalid = message => Object.assign(new Error(message), { code:'requires_action', status:400 });
const localPath = path => isAbsolute(path) && !/^[\\/]{2}/u.test(path) &&
  (process.platform !== 'win32' || /^[a-z]:[\\/][^:]+$/iu.test(path));
const pathKey = path => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
const encoding = ['-nostdin','-n','-v','error','-xerror'];
export const progressOptions = ['-nostats','-progress','pipe:1'];
export const localInput = ['-protocol_whitelist','file','-format_whitelist','mov,mp4,m4a,3gp,3g2,mj2,matroska,webm'];

export function frameCount(result) {
  const final = String(result.stdout || '').trim().split(/progress=continue\s*/u).at(-1);
  const frames = Number(final.match(/^frame=\s*(\d+)\s*$/mu)?.[1]);
  if (!/^progress=end$/mu.test(final) || !Number.isSafeInteger(frames) || frames <= 0)
    throw invalid('未能核实视频实际解码帧数，请检查镜头或本机 FFmpeg。');
  return frames;
}

function checkSignal(signal) {
  if (signal?.aborted) throw Object.assign(invalid('制作已取消。'),{ code:'cancelled' });
}

// A clip can be renamed, re-imported, or moved to the recycle bin. Any known
// declaration must follow its content into the render and the review draft.
export function sourceDeclaration(sources, workspace, jobs) {
  const hashes = new Set(sources.map(s=>s.sha256));
  const paths = new Set(sources.map(s=>pathKey(s.path)));
  const rows = [...(workspace?.videos || []), ...(workspace?.drafts || [])];
  for (const entry of workspace?.trash || [])
    if (['videos','drafts'].includes(entry.collection)) rows.push(entry.item);
  for (const job of jobs || []) {
    if (job.status !== 'completed') continue;
    rows.push({ ...job, aiGenerated:job.aiGenerated || ['wan','wanRecover'].includes(job.kind) });
  }
  let external = false;
  for (const row of rows) {
    const hash = row.media?.sha256 || row.localVideo?.sha256;
    const pathMatches = typeof row.asset === 'string' && localPath(row.asset) && paths.has(pathKey(row.asset));
    if (!hashes.has(hash) && !pathMatches) continue;
    if (row.aiGenerated || row.contentDeclaration === 'ai-generated') return 'ai-generated';
    if (row.contentDeclaration === 'external-source') external = true;
  }
  return external ? 'external-source' : '';
}

async function readSource(path,index,signal) {
  checkSignal(signal);
  if (!localPath(path)) throw invalid('剪辑仅接受本机完整视频路径。');
  const actual = await realpath(path).catch(() => null);
  if (!actual || !localPath(actual)) throw invalid('无法读取镜头 ' + (index + 1) + '，请选择本机文件。');
  const info = await stat(actual);
  if (!info.isFile() || !info.size || info.size > 1024 ** 3) throw invalid('镜头文件无效或超过 1GB。');
  await requireResult(actual,invalid);
  const sha256 = await hashFile(actual,{signal}).catch(error => { checkSignal(signal); throw error; });
  return { path:actual, sha256, bytes:info.size, mtimeMs:info.mtimeMs };
}

// The video timeline is authoritative. Do not cut it to match an audio track
// or use a container duration that might include a long audio-only tail.
function contain(width,height,cut,rate) {
  const wide = 'gte(dar,' + width + '/' + height + ')';
  const w = "if(" + wide + "," + width + ",max(2,trunc(" + height + "*dar/2)*2))";
  const h = "if(" + wide + ",max(2,trunc(" + width + "/dar/2)*2)," + height + ")";
  const trim=cut ? ['trim=start_frame='+cut.startFrame+':end_frame='+cut.endFrame,'setpts=PTS-STARTPTS'] : [];
  return ["setpts=PTS-STARTPTS", "fps=" + rate, ...trim, "scale=w='" + w + "':h='" + h + "'",
    "setsar=1", "pad=" + width + ":" + height + ":(ow-iw)/2:(oh-ih)/2:black", "format=yuv420p"].join(',');
}

// Normalize the audio in one pass with an integral sample count per output
// frame. Encoding AAC once avoids cumulative encoder delay between clips.
function muxArguments(sources,manifest,asset,rate) {
  const args = [...encoding,'-protocol_whitelist','file','-f','concat','-safe','1','-i',manifest];
  const filters = [];
  let channel = 0;
  for (const [index,source] of sources.entries()) {
    let audio = 'anullsrc=r=48000:cl=stereo';
    if (source.audio) {
      args.push(...localInput,'-i',source.path);
      const start = Math.round(source.videoStart * sampleRate) + (source.cut?.startFrame || 0)*(sampleRate/rate);
      // Align in seconds before resampling. Input tracks may use 44.1 kHz
      // while the output is always 48 kHz.
      audio = '[' + (++channel) + ':a:0]asetpts=PTS-' + start + '/(48000*TB),aresample=48000:async=1:first_pts=0' +
        ',aformat=sample_rates=48000:channel_layouts=stereo,apad';
    }
    filters.push(audio + ',atrim=end_sample=' + source.frames * (sampleRate/rate) + ',asetpts=N/SR/TB[a' + index + ']');
  }
  filters.push(sources.map((_,index) => '[a' + index + ']').join('') +
    'concat=n=' + sources.length + ':v=0:a=1[sound]');
  return [...args,'-filter_complex',filters.join(';'),'-map','0:V:0','-map','[sound]',
    '-map_metadata','-1','-map_chapters','-1','-c:v','copy','-c:a','aac','-b:a','160k',
    '-ar','48000','-ac','2','-movflags','+faststart',asset];
}

// Never scan a job directory for files to delete. Retain the identities of
// just the temporary segments created by this invocation, in memory only.
async function segmentInfo(path) {
  const info = await lstat(path,{bigint:true});
  if (!info.isFile() || info.nlink !== 1n || !info.size || (await realpath(path)) !== path)
    throw invalid('临时镜头路径或文件异常，请核对本机素材目录。');
  return { dev:info.dev, ino:info.ino, size:info.size, mtime:info.mtimeNs, ctime:info.ctimeNs };
}

async function unchangedSegment(segment) {
  const now=await segmentInfo(segment.path);
  return Object.keys(now).every(key=>now[key]===segment.info[key]);
}

async function releaseSegments(segments,sources) {
  let bytes=0, removed=0;
  for (const segment of segments) {
    try {
      if (sources.some(source=>pathKey(source.path)===pathKey(segment.path)) || !await unchangedSegment(segment)) continue;
      await unlink(segment.path);
      bytes+=Number(segment.info.size);
      removed++;
    } catch { /* Locked or moved intermediates must not invalidate an archived video. */ }
  }
  return { removed, retained:segments.length-removed, bytes };
}

export async function renderLocalEdit({ input, directory, asset, context, inspect, encode }) {
  const rate=context.studio?.rate ?? clipRate;
  if (!editRates.includes(rate)) throw invalid('不支持此项目的拼接帧率。');
  const limit=rate*120;
  const [width,height] = input.ratio === '16:9' ? [1280,720] : input.ratio === '1:1' ? [720,720] : [720,1280];
  const sources = [], segments = [];
  const canonical=await realpath(directory);
  let frames = 0;
  for (const [index,path] of input.clipPaths.entries()) {
    const source = await readSource(path,index,context.signal);
    if (context.studio) {
      if(context.studio.referenceSha256===source.sha256)
        throw invalid('镜头 ' + (index+1) + ' 与原动作参考片内容相同，不能作为生成结果。');
      const expected = context.studio.expected[index];
      if (expected && expected !== source.sha256) throw invalid('镜头 ' + (index+1) + ' 与验收时的文件不同，请重新选择和验收。');
      const cut=context.studio.cuts?.[index];
      if (cut!==undefined) {
        if ((cut?.frameRate ?? clipRate)!==rate || cut?.sha256!==source.sha256 || !Number.isSafeInteger(cut.startFrame) || !Number.isSafeInteger(cut.endFrame) ||
            cut.startFrame<0 || cut.endFrame<=cut.startFrame || cut.endFrame>limit)
          throw invalid('镜头 ' + (index+1) + ' 截取范围与验收素材不符。');
        source.cut = {startFrame:cut.startFrame,endFrame:cut.endFrame};
      }
      if (sources.some(other=>other.sha256===source.sha256))
        throw invalid('镜头 ' + (index+1) + ' 与之前的镜头内容重复，请核对后合成。');
    }
    const probe = await inspect(source.path);
    const video = probe.streams?.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
    if (!video || !Number.isInteger(video.width) || !Number.isInteger(video.height) ||
        video.width < 2 || video.height < 2 || video.width*video.height > 4096*4096*2)
      throw invalid('镜头 ' + (index + 1) + ' 缺少有效的视频轨或尺寸过大。');
    const start = Number(video.start_time) - Number(probe.format?.start_time);
    if (Number.isFinite(start) && Math.abs(start)>120) throw invalid('镜头 ' + (index+1) + ' 音画起点相差过大，请先检查原片。');
    source.videoStart = Number.isFinite(start) && start>0 ? start : 0;
    source.audio = probe.streams.some(s => s.codec_type === 'audio');
    await context.reportProgress?.({phase:'rendering',message:'正在统一画幅和帧率，镜头 ' + (index+1) + ' / ' + input.clipPaths.length});
    const file = 'segment-' + index + '.mp4', segment = join(canonical,file);
    if (await lstat(segment).catch(error=>{ if (error.code !== 'ENOENT') throw error; return null; }))
      throw invalid('镜头中间文件已存在，未覆盖。请核对原任务。');
    const result = await encode([...encoding,...progressOptions,...localInput,'-i',source.path,
      '-map','0:V:0','-map_metadata','-1','-map_chapters','-1','-an','-vf',contain(width,height,source.cut,rate),
      '-c:v','libx264','-preset','veryfast','-threads','3','-pix_fmt','yuv420p','-fps_mode','passthrough',
      '-enc_time_base','1:'+rate,'-video_track_timescale',String(rate*1000),'-movie_timescale',String(rate*1000),'-frames:v',String(limit-frames+1),
      join(directory,file)]);
    source.frames = frameCount(result);
    if(rate!==clipRate)source.frameRate=rate;
    if (source.cut && source.frames!==source.cut.endFrame-source.cut.startFrame)
      throw invalid('镜头 ' + (index+1) + ' 实际画面未覆盖完整选段，请核对视频时长和出点。');
    source.startFrame = frames;
    source.seconds = source.frames / rate;
    frames += source.frames;
    if (frames > limit) throw invalid('剪辑镜头总时长最多 120 秒。');
    segments.push({ path:segment, info:await segmentInfo(segment) });
    sources.push(source);
  }
  checkSignal(context.signal);
  const manifest = join(directory,'concat.txt');
  // A source may be trimmed before its natural EOF. The final packet duration
  // in the container is not the next cut. Anchor each cut at a frame boundary.
  const lines=sources.flatMap((source,index)=>{
    const at=frame=>Math.round(1e6*frame/rate);
    const us=at(source.startFrame+source.frames)-at(source.startFrame);
    return ["file 'segment-"+index+".mp4'",'duration '+(us/1e6).toFixed(6)];
  });
  await writeFile(manifest,lines.join('\n')+'\n',{flag:'wx'});
  await context.reportProgress?.({phase:'rendering',message:'正在拼接画面并对齐声音，共 ' + frames + ' 帧。'});
  for (const segment of segments) if (!await unchangedSegment(segment))
    throw invalid('临时镜头发生变化，已停止拼接。');
  await encode(muxArguments(sources,manifest,asset,rate));
  for (const [index,source] of sources.entries()) {
    if (!await unchangedSegment(segments[index])) throw invalid('临时镜头在拼接期间发生变化，未归档成片。');
    const latest = await readSource(input.clipPaths[index],index,context.signal);
    if (latest.path !== source.path || latest.bytes !== source.bytes || latest.mtimeMs !== source.mtimeMs ||
        latest.sha256 !== source.sha256) throw invalid('镜头 ' + (index + 1) + ' 在拼接期间发生变化，未归档成片。');
  }
  await writeFile(join(directory,'sources.json'),JSON.stringify(sources,null,2),{flag:'wx'});
  return { width,height,frames,rate,sampleRate,sources,releaseSegments:()=>releaseSegments(segments,sources) };
}

export function checkLocalEdit(edit,media) {
  const duration = edit.frames/edit.rate;
  if (media.width !== edit.width || media.height !== edit.height || !Number.isFinite(media.seconds) || Math.abs(media.seconds-duration) > 0.04 ||
      media.frames !== edit.frames || !media.audio || !media.decoded)
    throw invalid('成片的画幅、帧数、时长或音轨与镜头清单不符，已保留输出待核对。');
  // A final AAC packet may contain up to 1023 padding samples.
  const samples = edit.frames * (edit.sampleRate/edit.rate);
  if (!Number.isSafeInteger(media.audioSamples) || media.audioSamples<=0 || Math.abs(media.audioSamples-samples) >= 1024)
    throw invalid('成片音轨长度与实际画面不一致，已保留输出待核对。');
  return { frames:edit.frames, frameRate:edit.rate, sampleRate:edit.sampleRate, audio:true, audioSamples:media.audioSamples,
    shots:edit.sources.map(({sha256,frames,startFrame,audio,cut}) => ({sha256,frames,startFrame,audio,...(cut ? {cut} : {})})) };
}
