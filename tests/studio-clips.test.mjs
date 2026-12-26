import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { trimSelection, secondsAt } from '../public/studio-trim.js';
import { selectedDuration, checkedCut, clipFrames } from '../shared/local-video.mjs';
import { readStudioCache, studioCache, studioKey } from '../public/studio-cache.js';
import { newVideo, newShot, validateVideo, copyVideo, resetChangedCuts, videoPrompt } from '../workbuddy/connector/lib/video-projects.mjs';
import { clipIssue, clipPlan, clipSlots, fillClips, sortedClips } from '../public/studio-clips.js';

test('截取按 24 fps 对齐，出点不含，首段和后段重新验收，原文件和计划保留',()=>{
  const original=fillClips(newVideo(),[row(1,9),row(2,6),row(3,7)]);
  const project=structuredClone(original);
  const file=project.shots[0].localVideo;
  assert.equal(clipFrames(file),216);
  assert.equal(trimSelection(file,0,9),undefined);
  const range=trimSelection(file,0,8.5);
  assert.deepEqual(range,{startFrame:0,endFrame:204,sha256:file.sha256});
  for (const shot of project.shots) shot.reviewStatus='approved';
  project.shots[0].cut=range;
  project.shots[0].reviewStatus='pending';
  assert.deepEqual(resetChangedCuts(original.shots,project.shots),[1]);
  assert.deepEqual(project.shots.map(s=>s.reviewStatus),['pending','pending','approved']);
  const validated=validateVideo(project);
  assert.equal(selectedDuration(validated.shots[0]),8.5);
  assert.equal(validated.shots[0].seconds,9);
  assert.equal(validated.shots[0].localVideo.duration,9);
  assert.match(videoPrompt(validated),/8\.500 秒/);
  assert.equal(copyVideo(validated).shots[0].cut,undefined);
  const copy=structuredClone(validated);
  copy.shots[0].asset='renamed.mov';
  assert.equal(validateVideo(copy).shots[0].cut,undefined);
  const cache=studioCache('workspace',validated);
  const restore=blob=>readStudioCache({account:'workspace',videos:[]},{getItem:key=>key===studioKey('workspace')?blob:null});
  assert.deepEqual(restore(cache).project.shots[0].cut,range);
  const altered=JSON.parse(cache);
  altered.project.shots[0].cut.sha256='c'.repeat(64);
  assert.ok(restore(JSON.stringify(altered)).problem);
});

test('拒绝倒置、越界、非数字、文件不符和不足一帧的选段',()=>{
  const project=fillClips(newVideo(),[row(1,9)]);
  const file=project.shots[0].localVideo;
  for (const [start,end] of [[0,0],[1,0.9],[NaN,1],[0,Infinity],[0,0.001],[-1,2],[1,9.1]])
    assert.throws(()=>trimSelection(file,start,end));
  for (let frame=1;frame<216;frame++) {
    const cut=trimSelection(file,secondsAt(frame-1),secondsAt(frame));
    assert.equal(cut.startFrame,frame-1);
    assert.equal(cut.endFrame,frame);
  }
  const range=trimSelection(file,0.5,8.5);
  for (const change of [{sha256:'a'.repeat(64)},{endFrame:220},{startFrame:2.1},{startFrame:NaN},{endFrame:'12'}])
    assert.throws(()=>checkedCut({...range,...change},file));
  project.shots[0].cut={...range,sha256:'0'.repeat(64)};
  assert.throws(()=>validateVideo(project),/校验/);
});

function row(n,duration=2.5) {
  const name='镜头'+n+'.mp4';
  return { file:{name,size:50}, details:{duration,width:320,height:180,ratio:'16:9'},
    result:{size:50,fileName:name,sha256:String(n).padStart(64,'0'),path:join(tmpdir(),name)} };
}

test('排序按数字而非字符串，素材选择最多补齐至 12 个分镜',()=>{
  const files=[row(12).file,row(2).file,row(1).file];
  assert.deepEqual(sortedClips(files),[files[2],files[1],files[0]]);
  const project=fillClips(newVideo(),[row(1),row(2)]);
  assert.equal(clipSlots(project).length,10);
  assert.match(clipPlan(project,Array(11).fill(row(3))),/还可放入 10/);
  assert.match(clipPlan(project,[row(3,116)]),/120/);
  assert.equal(clipPlan(project,[row(3,115)]),'');
  assert.match(clipPlan(project,[{file:files[0]}]),/正在读取/);
  assert.match(clipIssue({name:'视频.mp4',size:1024**3+1}),/1 GB/);
  assert.match(clipIssue({name:'视频.txt',size:10}),/MP4/);
});

test('批量放入仅填空位并追加，保留动作、备注与原有文件，更新衔接后只重置相关验收',()=>{
  const project=fillClips(newVideo(),[row(1),row(2),row(3)]);
  project.shots.forEach(s=>s.reviewStatus='approved');
  project.shots.splice(1,0,newShot({action:'转向左边',reviewNotes:'右爪收回'}));
  project.title='自定义标题';
  const before=structuredClone(project);
  const result=validateVideo(fillClips(project,[row(4),row(5)],{aiGenerated:true,adaptRatio:true}));
  assert.deepEqual(project,before);
  assert.deepEqual(result.shots.map(s=>s.localVideo.fileName),[1,4,2,3,5].map(n=>row(n).file.name));
  assert.deepEqual(result.shots.map(s=>s.reviewStatus),['approved','pending','pending','approved','pending']);
  assert.equal(result.shots[1].action,'转向左边');
  assert.equal(result.shots[1].reviewNotes,'右爪收回');
  assert.equal(result.ratio,'9:16');
  assert.equal(result.title,'自定义标题');
  assert.equal(result.aiGenerated,true);
  assert.equal(result.contentDeclaration,'ai-generated');
  assert.equal(result.asset,'');
  assert.equal(result.shots[4].localVideo.duration,2.5);
  assert.equal(result.shots[4].seconds,3);
});

test('批量导入遇到改名副本、已绑定原片或回执不匹配，整个编辑保持不变',()=>{
  const source=newVideo();
  const existing=fillClips(source,[row(1)],{aiGenerated:true,adaptRatio:true});
  assert.equal(existing.ratio,'16:9');
  assert.equal(existing.title,'镜头1');
  const before=structuredClone(existing);
  const duplicate=row(3);
  duplicate.result.sha256=row(2).result.sha256;
  assert.throws(()=>fillClips(existing,[row(2),duplicate]),/重复/);
  assert.throws(()=>fillClips(existing,[row(2),row(1)]),/已有镜头 1/);
  const invalid=row(4);
  invalid.result.fileName='其他.mp4';
  assert.throws(()=>fillClips(existing,[row(2),invalid]),/文件记录/);
  assert.deepEqual(existing,before);
  assert.equal(fillClips(existing,[row(2)]).aiGenerated,true);
});
