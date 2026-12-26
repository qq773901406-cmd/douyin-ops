// Run offline with the locally installed FFmpeg. The fixture uses color bars
// and test tones only. No remote generation, publishing or schedule is started.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, readFile, writeFile, realpath, readdir, rm } from 'node:fs/promises';
import { mediaEncoder } from '../lib/media-encoder.mjs';
import { MediaAutomation } from '../server/media-automation.mjs';
import { renderLocalEdit, checkLocalEdit } from '../server/local-edit.mjs';
import { hashFile } from '../lib/fs-utils.mjs';
import { scanMotion } from '../server/motion-scan.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';

const ffmpeg = await mediaEncoder();
const temp = await realpath(tmpdir());
const dir = await mkdtemp(join(temp,'doufeng-edit-smoke-'));
const tool = args => execFileSync(ffmpeg,['-nostdin','-hide_banner','-v','error',...args],
  { cwd:dir, timeout:45000, windowsHide:true, maxBuffer:4*1024*1024 });
try {
  const source = (name,color,size,seconds,tone,rate = 24) => {
    const path = join(dir,name + '.mp4');
    const audio = tone ? ['-f','lavfi','-i','sine=frequency=480:sample_rate=44100:duration=' + tone,
      '-c:a','aac'] : [];
    tool(['-n','-f','lavfi','-i',`color=c=${color}:s=${size}:d=${seconds}:r=${rate}`,
      ...audio, '-c:v','libx264','-pix_fmt','yuv420p',path]);
    return path;
  };
  const clipPaths = [
    source("第一段 100% 'red'", 'red','320x180',2,0.5),
    source('竖向 无声', 'lime','180x320',1,0,30),
    source('尾巴', 'blue','320x320',1.5,2.5)
  ];
  const workspace = new JsonStore(join(dir,'workspace.json'),normalizeState(),normalizeState);
  await workspace.update(state => state.drafts.push({id:'local-source',aiGenerated:true,asset:clipPaths[1]}));
  const service = new MediaAutomation(dir,{ workspace,ffmpeg,ffprobe:join(dir,'unavailable-ffprobe') });
  const result = await service.execute('edit',{ clipPaths,ratio:'1:1',title:'不同轨道长度' },
    { task:{id:'local-verify'}, runId:'one' });
  const { asset,media,temporaryFiles } = result.output;
  assert.equal(temporaryFiles.removed,clipPaths.length);
  assert.equal(temporaryFiles.retained,0);
  assert.ok(temporaryFiles.bytes>0);
  assert.deepEqual((await readdir(dirname(asset))).sort(),['concat.txt','sources.json','video.mp4']);
  console.log('PASS · 归档后回收本次中间片段', temporaryFiles);
  const pixels = tool(['-i',asset,'-an','-vf','scale=12:12','-pix_fmt','rgb24','-f','rawvideo','-']);
  const frames = pixels.length/(12*12*3);
  const pcm = tool(['-i',asset,'-vn','-ac','1','-ar','48000','-f','s16le','-']);
  console.log('Observed', JSON.stringify({frames, videoSeconds:frames/24, audioSeconds:pcm.length/96000,
    containerSeconds:media.seconds, width:media.width, height:media.height}));
  assert.equal(frames,108);
  assert.equal(media.audioSamples,pcm.length/2);
  assert.equal(media.width,720);
  assert.equal(media.height,720);
  assert.ok(Math.abs(media.seconds - 4.5) <= 0.03);
  assert.ok(Math.abs(pcm.length / 2 - 216000) <= 1024);
  const pixel = (frame,x,y) => {
    const at = 3 * (12 * 12 * frame + 12 * y + x);
    return [...pixels.subarray(at, at+3)];
  };
  for (const [frame,channel] of [[0,0],[47,0],[48,1],[71,1],[72,2],[107,2]])
    assert.ok(pixel(frame,6,6)[channel] > 210,'Incorrect cut at frame ' + frame);
  assert.ok(Math.max(...pixel(0,6,0)) < 10,'Landscape clip must be contained');
  assert.ok(Math.max(...pixel(48,0,6)) < 10,'Portrait clip must be contained');
  const level = (start,samples=pcm) => {
    let sum = 0;
    for (let i=0;i<4800;i++) sum += Math.abs(samples.readInt16LE(2*(Math.round(start*48000)+i)));
    return sum/4800;
  };
  for (const at of [0.1,3.05,4.35]) assert.ok(level(at)>400,'Missing audio at ' + at);
  for (const at of [0.7,1.8,2.1,2.8]) assert.ok(level(at)<5,'Expected silence at ' + at);
  const {value} = await workspace.read();
  const video = value.videos[0], draft = value.drafts.find(row=>row.id===result.output.draftId);
  assert.equal(video.editVerification.frames,108);
  assert.equal(video.localVideo.sha256,media.sha256);
  assert.equal(draft.localVideo.sha256,media.sha256);
  assert.equal(draft.aiGenerated,true);
  assert.equal(draft.contentDeclaration,'ai-generated');
  assert.equal(draft.status,'待检查');
  const sources = JSON.parse(await readFile(join(dirname(asset),'sources.json'),'utf8'));
  assert.deepEqual(sources.map(s=>s.frames),[48,24,36]);
  assert.deepEqual(sources.map(s=>s.audio),[true,false,true]);
  console.log('PASS · 3 个不同画幅片段，短音轨、无音轨和超长音轨，108 帧的颜色、留边和声音位置均已核实。');
  // Preserve real stream placement. One recording starts its audio first,
  // another delays the audio relative to the first visible frame.
  const offsetClip = (name,videoOffset,audioOffset) => {
    const path=join(dir,name+'.mp4');
    tool(['-n','-itsoffset',String(videoOffset),'-f','lavfi','-i','color=c=magenta:s=240x320:d=1:r=24',
      '-itsoffset',String(audioOffset),'-f','lavfi','-i','sine=frequency=600:sample_rate=44100:duration=0.3',
      '-c:v','libx264','-fps_mode','passthrough','-pix_fmt','yuv420p','-c:a','aac',path]);
    return path;
  };
  const early=offsetClip('先有声音',0.5,0), late=offsetClip('先有画面',0,0.375);
  const offsets = await service.execute('edit',{clipPaths:[early,late],ratio:'16:9',title:'起始时间不同'},
    {task:{id:'offset-test'},runId:'offset'});
  const audio = tool(['-i',offsets.output.asset,'-vn','-ac','1','-ar','48000','-f','s16le','-']);
  const positions = JSON.parse(await readFile(join(dirname(offsets.output.asset),'sources.json'),'utf8'));
  console.log('Observed offsets', JSON.stringify({frames:offsets.output.media.frames,starts:positions.map(s=>s.videoStart),
    levels:[0.05,0.7,1.05,1.43,1.8].map(t=>Math.round(level(t,audio)))}));
  assert.deepEqual(positions.map(s=>s.frames),[24,24]);
  assert.ok(Math.abs(positions[0].videoStart - 0.5)<0.01);
  for (const at of [0.05,0.7,1.05,1.8]) assert.ok(level(at,audio)<5,'Unexpected audio at ' + at);
  assert.ok(level(1.43,audio)>400,'Audio should start after the second cut');
  console.log('PASS · 视频轨和音轨起点不同，保留首帧之后的声音位置，去掉画面之前的声音。');
  const dynamic=join(dir,'分段画面.mp4');
  tool(['-n','-f','lavfi','-i',
    'color=c=red:s=160x160:d=0.5:r=24[a];color=c=lime:s=160x160:d=1:r=24[b];color=c=blue:s=160x160:d=0.5:r=24[c];[a][b][c]concat=n=3:v=1:a=0',
    '-itsoffset','0.75','-f','lavfi','-i','sine=frequency=540:sample_rate=44100:duration=0.25','-c:a','aac','-c:v','libx264',dynamic]);
  const cutDir=await mkdtemp(join(dir,'cuts-')), cutAsset=join(cutDir,'video.mp4');
  const expected=await Promise.all([dynamic,clipPaths[0]].map(path=>hashFile(path)));
  const cuts=[{startFrame:12,endFrame:36,sha256:expected[0]},{startFrame:12,endFrame:25,sha256:expected[1]}];
  const edit=await renderLocalEdit({input:{clipPaths:[dynamic,clipPaths[0]],ratio:'1:1'},directory:cutDir,asset:cutAsset,
    context:{studio:{expected,cuts}},inspect:path=>service.inspectMedia(path,ffmpeg,{}),encode:args=>service.command(args,{},45000,ffmpeg)});
  const actual=await service.verifyMedia(cutAsset,ffmpeg,{}, {edit:true});
  const verified=checkLocalEdit(edit,actual);
  assert.deepEqual(verified.shots.map(s=>s.frames),[24,13]);
  assert.deepEqual(verified.shots.map(s=>s.startFrame),[0,24]);
  const sound=tool(['-i',cutAsset,'-vn','-ac','1','-ar','48000','-f','s16le','-']);
  const picture=tool(['-i',cutAsset,'-an','-vf','scale=12:12','-pix_fmt','rgb24','-f','rawvideo','-']);
  assert.equal(picture.length,37*12*12*3);
  for (let i=0;i<37;i++) {
    const channel=i<24?1:0;
    assert.ok(picture[3*(12*12*i+12*6+6)+channel]>210,'Wrong frame at trim '+i);
  }
  for (const at of [0.03,0.56,1.05,1.39]) assert.ok(level(at,sound)<5,'Unexpected sound after trim at '+at);
  assert.ok(level(0.315,sound)>400,'Delayed audio lost on trim');
  assert.equal(actual.audioSamples,sound.length/2);
  const replacement=join(cutDir,'segment-0.mp4');
  await writeFile(replacement,'another process');
  const cleanup=await edit.releaseSegments();
  assert.equal(cleanup.removed,1);
  assert.equal(cleanup.retained,1);
  assert.equal(await readFile(replacement,'utf8'),'another process');
  assert.equal(await hashFile(cutAsset),actual.sha256);
  assert.equal(await hashFile(dynamic),expected[0]);
  console.log('PASS · 截取首镜第 12–36 帧、次镜第 12–25 帧，出点不含。逐帧核实共 37 帧，声音同步截取。');
  for(const rate of [20,25,30,48,50,60]) {
    const folder=await mkdtemp(join(dir,'fps-'+rate+'-')),asset=join(folder,'video.mp4');
    const clips=[source('红-'+rate,'red','160x160',1.5,1.5,rate),source('蓝-'+rate,'blue','160x160',1,0,rate)];
    const expected=await Promise.all(clips.map(file=>hashFile(file)));
    const cuts=[{startFrame:2,endFrame:rate+1,frameRate:rate,sha256:expected[0]}];
    const edit=await renderLocalEdit({input:{clipPaths:clips,ratio:'1:1'},directory:folder,asset,
      context:{studio:{expected,cuts,rate}},inspect:path=>service.inspectMedia(path,ffmpeg,{}),encode:args=>service.command(args,{},45000,ffmpeg)});
    const media=await service.verifyMedia(asset,ffmpeg,{}, {edit:true});
    const result=checkLocalEdit(edit,media);
    assert.equal(result.frameRate,rate);
    assert.equal(result.frames,2*rate-1);
    assert.deepEqual(result.shots.map(s=>s.frames),[rate-1,rate]);
    const {timesUs,differences}=await scanMotion(asset,{encoder:async()=>ffmpeg});
    assert.equal(timesUs.length,2*rate);
    assert.equal(differences.findIndex(n=>n>160),rate-1);
    for(const [i,time] of timesUs.entries()) assert.ok(Math.abs(time-i*1e6/rate)<2,'Frame '+i+' at '+rate+' fps: '+time);
    const sound=tool(['-i',asset,'-vn','-ac','1','-ar','48000','-f','s16le','-']);
    assert.ok(level(0.7,sound)>400 && level(1.1,sound)<5);
    console.log('PASS',rate+' fps',result.frames,'frames, expected cut at',rate-1,'audio samples',result.audioSamples);
  }
} finally {
  assert.equal(dirname(dir),temp);
  assert.match(basename(dir),/^doufeng-edit-smoke-/);
  await rm(dir,{ recursive:true, force:true, maxRetries:3 });
}
