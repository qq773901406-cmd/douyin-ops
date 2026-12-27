import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { receiveMedia } from '../server/media-service.mjs';
import { isMotionGuide, markMotionGuide } from '../server/motion-guide.mjs';
import { readFile, appendFile, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { frameTimeline, frameDifference } from '../server/motion-scan.mjs';
import { checkClipTimes, clipRange } from '../server/motion-clip.mjs';
import { shotFixes, reworkPlan } from '../public/studio-rework.js';
import { planMotionPack } from '../server/motion-pack.mjs';
import { filmRhythm } from '../public/film-rhythm.js';
import { filmNote, prepareFilmNotes, saveFilmNotes, readFilmNotes, noteCacheKey, pendingFilmReviews } from '../public/film-notes.js';
import { comparisonTrack, filmComparison, filmShotAt, previousFilm } from '../public/film-comparison.js';
import { checkedReference, checkedRender, motionRequests, versionTarget } from '../server/motion-reference.mjs';
import { renderLocalEdit } from '../server/local-edit.mjs';
import { motionScan, suggestCuts, frameAt, nearestFrame, motionRanges, projectFromMotion, savedTimeline, reviseMotion } from '../public/motion-timeline.js';
import { referenceFile, referenceRange, referenceDuration, sameAsReference } from '../workbuddy/connector/lib/motion-reference.mjs';
import { newVideo, validateVideo, studioDraft, videoPrompt, shotPrompt, saveVideoEdit, videoQuality } from '../workbuddy/connector/lib/video-projects.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { storedZipWithFiles, storedZip, crc32 } from '../shared/stored-zip.mjs';
import { assemblyIssue } from '../shared/studio-assembly.mjs';
import { referenceStart } from '../public/video-compare.js';
import { editRates, shotRate, selectedDuration } from '../shared/local-video.mjs';
import { constantRate } from '../workbuddy/connector/lib/motion-reference.mjs';
import { reviewWindow, reviewNote } from '../public/studio-review.js';
import { trimSelection } from '../public/studio-trim.js';
import { readStudioCache, studioCache, studioKey } from '../public/studio-cache.js';
import { clipSlots, fillClips, namedShot, placement, clipPlan } from '../public/studio-clips.js';

const bytes=Buffer.from('synthetic sample for local tests only');
const hash=createHash('sha256').update(bytes).digest('hex');
const name='finished-'+hash+'.mp4';
const source={name,size:bytes.length,sha256:hash};
const attach={...source,path:join(tmpdir(),name),fileName:'仅本机参考.mp4'};
const frames=648;
const points=[0,255,472,648];
const notes=[{frame:255,note:'歪头'},{frame:300,note:'抬爪'},{frame:540,note:'收回'}];
test('静音用途标记经复制可识别，普通视频和同名文件不误判，仍可继续拆镜',async t=>{
  const folder=await directory(t),path=join(folder,'shot-02.mp4');
  await writeFile(path,Buffer.concat([Buffer.from('0000ftyp'),bytes]));
  assert.equal(await isMotionGuide(path),false);
  await markMotionGuide(path);
  const buffer=await readFile(path);
  const upload=options=>receiveMedia(Object.assign(Readable.from([buffer.subarray(0,10),buffer.subarray(10)]),
    {headers:{'content-length':String(buffer.length)}}),folder,'take.mp4',{inspectVideo:true,...options});
  for(const config of [{},{finishedVideo:true},{motionSource:true}])
    await assert.rejects(upload(config),/静音动作参考片/);
  assert.deepEqual(await readdir(folder),['shot-02.mp4']);
  const copy=await upload({finishedVideo:true,motionSource:true});
  assert.equal(await isMotionGuide(copy.path),true);
  await assert.rejects(renderLocalEdit({input:{clipPaths:[copy.path]},directory:folder,context:{}}),/静音动作参考片/);
  await appendFile(path,Buffer.from('unrelated'));
  assert.equal(await isMotionGuide(path),false);
});

function decode() {
  const timesUs=Array.from({length:frames+1},(_,i)=>Math.round(i*1e6/30));
  const differences=Array.from({length:frames},(_,i)=>[255,472,540,587].includes(i)?500:i%3+5);
  return {timesUs,differences,sha256:hash,width:720,height:1280};
}
function project() {
  return validateVideo({...projectFromMotion({scan:motionScan(attach,decode()),points,notes,title:'双猫动作',subject:'前景为橘猫',
    visualIdentity:'保留条纹'}),id:'storyboard-01'});
}
test('首次建立分镜沿用表单内容，脚本、单段角色图或素材有编辑时仍需确认',()=>{
  const brief={...newVideo(),title:'标题',characterReference:'cat.png',subject:'小猫',notes:'收尾看镜头',
    style:'暖光',ratio:'1:1',budget:'confirm',provider:'本机',cost:'0'};
  const options={scan:motionScan(attach,decode()),points,notes,title:'从文件名推断'};
  const {project:script,preservesBrief}=reviseMotion(brief,options);
  assert.equal(preservesBrief,true);
  for(const field of ['title','characterReference','subject','notes','style','ratio','budget','provider','cost'])
    assert.equal(script[field],brief[field],field);
  for(const differing of [{action:'跳起'},{seconds:4},{referenceImage:'cat.jpg'},{asset:'original.mp4'},{reviewNotes:'手臂'},{unrecognized:1}])
    assert.equal(reviseMotion({...brief,shots:[{...brief.shots[0],...differing}]},options).preservesBrief,false);
  assert.equal(reviseMotion({...brief,id:'a'},options).preservesBrief,false);
  assert.equal(reviseMotion({...brief,asset:'draft.mp4'},options).preservesBrief,false);
});

function archivedComparison() {
  const board=project();
  const sourceTimeline={sha256:hash,videoStartUs:0,ranges:board.shots.map(({motion:m})=>[m.startFrame,m.endFrame,m.startUs,m.endUs])};
  const output='b'.repeat(64);
  const file={path:'video.mp4',size:1745,width:720,height:1280,duration:21.6,fileName:'短片.mp4',sha256:output};
  const shots=[0,258,472].map((startFrame,i)=>{
    const sha256=String(i+1).repeat(64);
    const path='s'+i+'.mp4';
    Object.assign(board.shots[i],{asset:path,localVideo:{path,sha256},reviewStatus:'approved'});
    return {sha256,startFrame,frames:[258,214,176][i]};
  });
  const draft={id:'draft',sourceVideoId:'movie',format:'视频',asset:file.path,localVideo:file,sourceMediaTaskId:'task'};
  const movie={id:'movie',status:'completed',sourceMediaTaskId:'task',asset:file.path,localVideo:file,
    editVerification:{frames:648,frameRate:30,projectId:board.id,shots,sourceTimeline}};
  return {account:'测试',videos:[board,movie],drafts:[draft]};
}

test('对照上一版只认同工作区的唯一草稿、原录屏和固定切点，复核入点时不使用浏览器路径',()=>{
  const state=archivedComparison();
  const [board,movie]=state.videos;
  const [draft]=state.drafts;
  const prior=structuredClone(state);
  const [old,oldFilm]=prior.videos;
  const [oldDraft]=prior.drafts;
  old.id='old';board.revisionOf=old.id;
  oldFilm.editVerification.projectId=old.id;
  oldFilm.id=oldDraft.sourceVideoId='old-movie';
  oldFilm.sourceMediaTaskId=oldDraft.sourceMediaTaskId='old-task';
  oldDraft.id='prior';
  oldFilm.localVideo.sha256=oldDraft.localVideo.sha256='c'.repeat(64);
  oldFilm.asset=oldDraft.asset=oldFilm.localVideo.path=oldDraft.localVideo.path='old.mp4';
  oldFilm.editVerification.shots[1].sha256=old.shots[1].localVideo.sha256='d'.repeat(64);
  oldFilm.editVerification.shots[0].frames=255;
  Object.assign(oldFilm.editVerification.shots[1],{startFrame:255,frames:217});
  state.videos.push(old,oldFilm);
  state.drafts.push(oldDraft);
  board.shots[1].reviewNotes=[
    '内部文字 private.mp4',
    '[成片 10.1 秒 / 参考 10.047 秒 / 本镜素材 1.6 秒] 画面停滞',
    '[成片 10.1 秒 / 参考 10.047 秒 / 本镜素材 1.6 秒] 画面停滞',
    '[成片 10.1 秒 / 参考 10.047 秒 / 本镜素材 1.6 秒] 动作不符',
    '[成片 12 秒 / 参考 15.733333 秒 / 本镜素材 3.5 秒] 角色变化',
    '[成片 11 秒 / 参考 11 秒 / 本镜素材 2.5 秒] 脚本',
    '[原片 5 秒] 声音异常'
  ].join('\n');
  const film=filmComparison(state,draft);
  const previous=previousFilm(state,draft,film);
  assert.deepEqual(previous.changed,[0,1]);
  const {cut,motion}=film.segments[1];
  const query={file:source,result:{videoId:movie.id,taskId:movie.sourceMediaTaskId,sha256:movie.localVideo.sha256,size:movie.localVideo.size},
    version:{draftId:draft.id,previousId:oldDraft.id,index:1,sha256:oldFilm.localVideo.sha256},cut,range:motion};
  assert.equal(versionTarget(state,query).cut.startFrame,255);
  assert.deepEqual(versionTarget(state,query).marks,[{offsetUs:1547000,flags:['画面停滞','动作不符']}]);
  assert.doesNotMatch(JSON.stringify(versionTarget(state,query)),/private|脚本|声音异常/);
  assert.equal(cut.startFrame,258);
  for(const patch of [{index:0},{index:1.1},{draftId:'other'},{previousId:'movie'},{sha256:hash},{path:'local.mp4'}])
    assert.throws(()=>versionTarget(state,{...query,version:{...query.version,...patch}}),{status:409});
  for(const patch of [{file:null},{file:{...source,name:'other.mp4'}},{range:{...motion,startFrame:0}},
    {result:{...query.result,size:movie.localVideo.size+1}},{range:{...motion,beats:[]}},
    {range:{...motion,beats:motion.beats.map(b=>({...b,us:b.us+1}))}},
    {cut:{...cut,startFrame:255}},{result:{...query.result,taskId:'other'}}])
    assert.throws(()=>versionTarget(state,{...query,...patch}),{status:409});
  for(const change of [
    s=>s.drafts.push({...oldDraft,id:'copy'}),s=>s.drafts[1].account='另一工作区',
    s=>s.videos[0].revisionOf='',s=>delete s.videos[3].editVerification.sourceTimeline,
    s=>s.videos[3].editVerification.sourceTimeline.ranges[1][0]++,
    s=>s.videos[3].editVerification.shots[1].startFrame++,
    s=>s.videos[2].motionReference.sha256='e'.repeat(64)
  ]) {
    const copy=structuredClone(state);change(copy);
    assert.equal(previousFilm(copy,draft,film),undefined);
    assert.throws(()=>versionTarget(copy,query),{status:409});
  }
});

test('成片与原动作切点按成片实测帧序对照，片尾一致仍显示中间累计偏移',()=>{
  const state=archivedComparison(),draft=state.drafts[0];
  const plan=filmComparison(state,draft);
  assert.equal(plan.projectId,state.videos[0].id);
  assert.equal(filmShotAt(plan,0).shotId,state.videos[0].shots[0].id);
  assert.equal(filmShotAt(plan,257/30).index,0);
  assert.equal(filmShotAt(plan,258/30).index,1);
  assert.equal(filmShotAt(plan,472/30-.000001).index,2);
  assert.equal(filmShotAt(plan,21.6).index,2);
  for (const time of [-1,22,NaN]) assert.equal(filmShotAt(plan,time),undefined);
  assert.equal(plan.summary,'1 个切点有偏移 · 片尾对齐');
  assert.deepEqual(plan.segments.map(s=>s.deltaUs),[0,100000,0]);
  assert.equal(comparisonTrack(plan).cut.endFrame,648);
  assert.equal(comparisonTrack(plan,1).cut.startFrame,258);
  assert.equal(comparisonTrack(plan,1).motion.startFrame,255);
  assert.deepEqual(comparisonTrack(plan,1).motion.beats.map(b=>b.us),[8500000,10000000]);
  assert.equal(plan.legacy,false);
  assert.throws(()=>comparisonTrack(plan,4),/不存在/);
  delete state.videos[1].editVerification.sourceTimeline;
  assert.equal(filmComparison(state,draft).legacy,true);
  assert.equal(filmComparison(state,{...draft,format:'图文'}),null);
  assert.equal(filmComparison(state,{...draft,sourceMediaTaskId:''}),null);
});

test('整片节奏忽略切点处的突变，查出只在中间镜头出现的帧数偏移，拒绝错片与错误时间',()=>{
  const state=archivedComparison(),film=filmComparison(state,state.drafts[0]);
  const movie={...decode(),sha256:film.file.sha256,differences:Array(648).fill(0)};
  const original={...decode(),sha256:film.original.sha256,differences:Array(648).fill(0)};
  movie.differences[258]=640;
  original.differences[255]=750;
  const result=filmRhythm(film,{original,movie});
  assert.deepEqual(result.map(r=>r.kind),['quiet','quiet','quiet']);
  assert.deepEqual(result.map(r=>r.delta),[3,-3,0]);
  for (const change of [r=>r.original.sha256='x',r=>r.movie.timesUs[253]+=2,r=>r.movie.differences.pop(),
    r=>r.original.timesUs[255]--,r=>r.original.videoStartUs=100,r=>r.movie.videoStartUs=200]) {
    const input=structuredClone({original,movie});
    change(input);
    assert.throws(()=>filmRhythm(film,input));
  }
});

test('返工标记只暂存在相同账号、项目、草稿、镜头与成片下，不存路径和文案',()=>{
  const state=archivedComparison(),film=filmComparison(state,state.drafts[0]);
  const data=new Map();
  const storage={setItem:(k,v)=>data.set(k,v),getItem:k=>data.get(k),removeItem:k=>data.delete(k)};
  const rows=[filmNote(film,0,0,'角色变化'),filmNote(film,8.51,258/30,'衔接跳变')];
  assert.ok(saveFilmNotes(film,rows,storage));
  assert.deepEqual(readFilmNotes(film,storage),rows);
  const key=noteCacheKey(film);
  assert.doesNotMatch(key+data.get(key),/mp4|本镜素材|早先的记录/);
  for (const change of [f=>f.account='B',f=>f.projectId='other',f=>f.file.sha256=hash,f=>f.archive.videoId='other',
    f=>f.archive.taskId='other',f=>f.draftId='copy',f=>f.original.videoStartUs=1,
    f=>f.segments[1].shotId='new',f=>f.segments[1].sourceStart++,f=>f.segments[0].motion.endUs++]) {
    const other=structuredClone(film);
    change(other);
    assert.deepEqual(readFilmNotes(other,storage),[],String(change));
  }
  const raw=data.get(key);
  for (const patch of [p=>p[0][0]=1,p=>p[0][1]=-1,p=>p[1][2]=21600000,p=>p[0][3]='乱写',
    p=>p.push(p[0]),p=>p[0][1]=.5,p=>p[1].push('多余字段'),p=>p[1][2]=null]) {
    const bad=JSON.parse(raw);
    patch(bad.points);
    storage.setItem(key,JSON.stringify(bad));
    assert.deepEqual(readFilmNotes(film,storage),[]);
  }
  storage.setItem(key,'bad');
  assert.deepEqual(readFilmNotes(film,storage),[]);
  storage.setItem(key,raw);
  const denied={getItem(){throw new Error('blocked');},setItem(){throw new Error('full');}};
  assert.deepEqual(readFilmNotes(film,denied),[]);
  assert.equal(saveFilmNotes(film,rows,denied),false);
  assert.equal(saveFilmNotes(film,[],storage),true);
  assert.equal(data.size,0);
});

test('发布提醒区分未带回标记和未保存退回，只显示当前账号和相同剪辑，不泄漏备注',()=>{
  const state=archivedComparison(),film=filmComparison(state,state.drafts[0]);
  const data=new Map(),storage={getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)};
  const editing=structuredClone(state.videos[0]);
  const check=(ed=editing)=>pendingFilmReviews(state,ed,storage).get('draft');
  assert.equal(check(),undefined);
  assert.ok(saveFilmNotes(film,[filmNote(film,0,0,'角色变化'),filmNote(film,9,9,'动作不符')],storage));
  assert.equal(check(null).count,2);
  assert.equal(check().shotId,undefined);
  Object.assign(editing.shots[1],{reviewStatus:'rejected',reviewNotes:'private.mp4'});
  assert.match(check().notice,/2 处.*1 镜/);
  assert.equal(check().shotId,editing.shots[1].id);
  assert.doesNotMatch(JSON.stringify(check()),/mp4|角色变化|动作不符/);
  assert.ok(saveFilmNotes(film,[],storage));
  assert.equal(check().count,0);
  assert.equal(check({...editing,account:'其他账号'}),undefined);
  assert.equal(check({...editing,updatedAt:'新版'}),undefined);
  const recut=structuredClone(editing);
  recut.shots[1].motion.startUs+=1;
  assert.equal(check(recut),undefined);
  assert.equal(pendingFilmReviews(state,editing,{getItem(){throw new Error('blocked');}}).size,1);
  Object.assign(state.videos[0].shots[1],{reviewStatus:'rejected',reviewNotes:'private.mp4'});
  assert.equal(check(),undefined);
});

test('整片问题标到选用素材的实际帧，跨镜批注保留已有备注，失败不部分写入',()=>{
  const state=archivedComparison(),[board,movie]=state.videos;
  const first=board.shots[0];
  first.reviewNotes='早先的记录';
  first.cut={sha256:first.localVideo.sha256,startFrame:12,endFrame:270};
  movie.editVerification.shots[0].cut=first.cut;
  const film=filmComparison(state,state.drafts[0]);
  const start=filmNote(film,0,0,'角色变化'), boundary=filmNote(film,8.65,258/30,'衔接跳变');
  assert.equal(start.clipFrame,12);
  assert.equal(boundary.index,1);
  assert.equal(boundary.clipFrame,0);
  assert.match(start.text,/本镜素材 0\.4 秒/);
  assert.match(boundary.text,/成片 8\.6 秒.*参考 8\.65 秒/);
  const notes=[start,start,boundary], before=structuredClone(board);
  const updates=prepareFilmNotes(film,board,notes);
  assert.deepEqual([...updates],[[0,'早先的记录\n'+start.text],[1,boundary.text]]);
  assert.deepEqual(board,before);
  for (const change of [b=>b.id='other', b=>b.account='other', b=>b.shots.reverse(),
    b=>b.shots[1].id='other', b=>b.shots[1].localVideo.sha256=hash,
    b=>b.shots[1].motion.endFrame--, b=>b.shots[0].cut.startFrame++, b=>b.motionReference.videoStartUs=1,
    b=>b.shots[1].reviewNotes='x'.repeat(4980)]) {
    const other=structuredClone(board);
    change(other);
    const saved=structuredClone(other);
    assert.throws(()=>prepareFilmNotes(film,other,notes),/变化|5000/);
    assert.deepEqual(other,saved);
  }
  for (const args of [[0,-1,'动作不符'],[0,21.6,'动作不符'],[0,0,'乱写'],[Infinity,1,'节奏偏移']])
    assert.throws(()=>filmNote(film,...args),/有效/);
  assert.throws(()=>prepareFilmNotes(film,board,[{...boundary,frame:0}]),/变化/);
});

test('成片对照保留未存文案，切换账号、重名草稿或草稿撤换素材后停用原对照',()=>{
  const state=archivedComparison();
  const form=structuredClone(state.drafts[0]);
  form.caption='本地未保存的文案';
  assert.equal(filmComparison(state,form).segments.length,3);
  assert.equal(filmComparison(state,{...form,account:'其他账号'}),null);
  for (const change of [
    s=>s.account='',s=>s.drafts.splice(0),s=>s.drafts.push(form),s=>s.drafts[0].account='别的账号',
    s=>s.drafts[0].asset='new.mp4',s=>s.drafts[0].format='图文',s=>s.drafts[0].localVideo.size++,
    s=>s.drafts[0].sourceVideoId='new',s=>s.drafts[0].sourceMediaTaskId='new-task',
    s=>s.drafts[0].localVideo.sha256='d'.repeat(64)
  ]) {
    const next=structuredClone(state);
    next.drafts[0]=structuredClone(next.drafts[0]);
    change(next);
    assert.ok(!filmComparison(next,form)?.segments,String(change));
  }
});

test('成片对照在切点、来源、草稿或工作区不符时停止，不从标题或文件名猜测',()=>{
  for (const change of [(b,m,d)=>d.asset='other.mp4',(b,m,d)=>d.sourceMediaTaskId='changed',
    b=>b.account='other', b=>b.shots[0].localVideo.sha256=hash, b=>b.shots.reverse(),
    (b,m)=>m.editVerification.shots[0].frames++, (b,m)=>m.editVerification.sourceTimeline.ranges[1][1]++,
    (b,m)=>m.editVerification.sourceTimeline.sha256='c'.repeat(64),
    (b,m)=>m.editVerification.sourceTimeline.videoStartUs++, (b,m)=>m.editVerification.frameRate=60,
    (b,m)=>m.editVerification.shots[1].cut={startFrame:1,endFrame:215},
    (b,m)=>m.editVerification.shots[0].startFrame=40, (b,m)=>m.editVerification.frames=0]){
    const state=archivedComparison(),draft=state.drafts[0];
    change(...state.videos,draft);
    assert.ok(!filmComparison(state,draft)?.segments,String(change));
  }
});

test('读取成片对照只接受当前工作区的归档任务，拒绝客户端提供的路径、伪造摘要和后续变动',async t=>{
  const dir=await directory(t),path=join(dir,'video.mp4');
  await writeFile(path,bytes);
  const state=archivedComparison();
  Object.assign(state.videos[1],{asset:path,localVideo:{path,size:bytes.length,sha256:hash}});
  const workspace={read:async()=>({value:state})};
  const media={archivedMedia:async (input,options)=>{
    assert.equal(input,path);
    assert.deepEqual(options,{account:'测试',taskId:'task'});
    return {path,size:bytes.length,sha256:hash};
  }};
  const input={videoId:'movie',taskId:'task',size:bytes.length,sha256:hash};
  for (const patch of [{videoId:'ID'},{taskId:'ID'},{size:1},{path},{name:'video.mp4'},{sha256:'e'.repeat(64)}])
    await assert.rejects(checkedRender(workspace,media,{...input,...patch}),{status:409});
  const verified=await checkedRender(workspace,media,input);
  assert.equal(verified.path,path);
  await verified.confirm();
  state.account='新工作区';
  await assert.rejects(verified.unchanged(),{status:409});
  state.account='测试';
  await writeFile(path,Buffer.alloc(bytes.length));
  await assert.rejects(verified.confirm(),{status:409});
  await assert.rejects(checkedRender(workspace,media,input),{status:409});
});

async function directory(t) {
  const root=await realpath(tmpdir());
  const folder=await mkdtemp(join(root,'motion-fixture-'));
  t.after(async()=>{
    if(dirname(folder)===root && /^motion-fixture-[A-Za-z0-9]+$/u.test(basename(folder))) await rm(folder,{recursive:true,force:true,maxRetries:3});
  });
  return folder;
}

test('frame timestamps use the actual input time base, including offsets and VFR',()=>{
  const row=(pts,index)=>({index,pts,num:1,den:1000,width:100,height:80,duration:50});
  const rows=[120,130,170,200].map(row);
  const output=()=>frameTimeline(rows,[0,1,2,3]);
  assert.equal(output().videoStartUs,120000);
  assert.equal(motionScan(attach,{...decode(),videoStartUs:500000}).reference.videoStartUs,500000);
  for (const videoStartUs of [-1,1.1,120000001]) assert.throws(()=>motionScan(attach,{...decode(),videoStartUs}),/起点/);
  assert.deepEqual(output().timesUs,[0,10000,50000,80000,130000]);
  delete rows[3].duration;
  assert.equal(output().estimatedEnd,true);
  assert.deepEqual(output().timesUs,[0,10000,50000,80000,110000]);
  rows[3].pts=170;assert.throws(output,/时间戳/);
  rows[3].pts=121000;assert.throws(output,/120 秒/);
  rows[3].pts=200;rows[2].den=24000;assert.throws(output,/时间戳/);
  assert.throws(()=>frameTimeline(rows,[]),/帧数/);
  const vfr=[0,10000,50000,80000,130000];
  assert.equal(frameAt(vfr,40000),1);assert.equal(nearestFrame(vfr,40000),2);
  assert.equal(frameAt(vfr,50000),2);assert.equal(frameAt(vfr,130000),3);
  assert.equal(nearestFrame(vfr,129500,true),4);
  assert.equal(nearestFrame(vfr,-25),0);
});

test('auto cuts rank isolated changes and suppress a flash or sustained movement',()=>{
  const info=decode(),scan=motionScan(attach,info);
  assert.deepEqual(suggestCuts(scan),[255,472,540,587]);
  const dark=Buffer.alloc(64*48*1.5);
  assert.equal(frameDifference(dark,dark),0);
  const bright=Buffer.alloc(dark.length,180);
  assert.ok(frameDifference(dark,bright)>600);
  const color=Buffer.from(dark);color.fill(128,64*48);
  assert.ok(frameDifference(dark,color)>100);
  info.differences.fill(160);
  info.differences[101]=480;info.differences[102]=460;
  assert.deepEqual(suggestCuts(scan),[]);
  info.differences.fill(2);info.differences[50]=85;info.differences[80]=400;
  assert.deepEqual(suggestCuts(scan),[80]);
  assert.deepEqual(suggestCuts(scan,'more'),[50,80]);
  for(let i=30;i<600;i+=30)info.differences[i]=700;
  assert.equal(suggestCuts(scan).length,11);
});

test('a confirmed frame rate follows a cut through save, preview and playback without reinterpreting old edits',()=>{
  for(const rate of editRates) {
    const times=Array.from({length:rate*2+1},(_,i)=>Math.round(i*1e6/rate));
    assert.equal(constantRate(times),rate);assert.equal(constantRate(times,true),undefined);
    times[1]+=1;assert.equal(constantRate(times),undefined);
  }
  const obj=project(),shot=obj.shots[1];
  assert.equal(shotRate(shot),30);
  const file={...attach,path:join(tmpdir(),'test.mp4'),duration:8,width:720,height:1280,sha256:'c'.repeat(64)};
  Object.assign(shot,{asset:file.path,localVideo:file,cut:trimSelection(file,0,7.233333,30)});
  const saved=validateVideo(obj);
  assert.equal(saved.shots[1].cut.frameRate,30);
  assert.equal(saved.shots[1].cut.endFrame,217);
  assert.equal(selectedDuration(saved.shots[1]),217/30);
  assert.equal(reviewWindow(saved.shots[1]).end,217);
  assert.equal(reviewNote('','动作不符',150,30),'[原片 5 秒] 动作不符');
  assert.match(videoPrompt(saved),/7\.233 秒，按 30 帧/);
  delete shot.cut.frameRate;
  assert.throws(()=>validateVideo(obj),/截取范围/);
  delete obj.motionReference.frameRate;
  for(const row of obj.shots)delete row.motion.frameRate;
  shot.cut=trimSelection(file,0,7.25);
  const old=reviseMotion(obj,{scan:motionScan(attach,decode()),points,notes});
  assert.equal(old.asNew,false);
  assert.equal(shotRate(old.project.shots[1]),24);
  assert.equal(selectedDuration(validateVideo(old.project).shots[1]),7.25);
});

test('frame ranges enforce identity, half-open ends and source bounds',()=>{
  const scan=motionScan(attach,decode());
  const [a,b,c]=motionRanges(scan,points,notes);
  assert.equal(a.endUs,b.startUs);
  assert.equal(a.beats.length,0);
  assert.equal(b.beats[0].frame,255);
  assert.equal(referenceDuration({motion:b,seconds:9}),7.233333);
  assert.equal(c.endUs,21600000);
  for(const input of [[],[0],[0,0],[2,1],[0,649],[-1,4],[0,1.5],Array.from({length:14},(_,i)=>i)])
    assert.throws(()=>motionRanges(scan,input));
  for(const marks of [[{frame:648,note:'尾'}],[notes[0],notes[0]],[{frame:301,note:'X'.repeat(161)}],
    Array.from({length:13},(_,frame)=>({frame,note:''}))]) assert.throws(()=>motionRanges(scan,points,marks));
  for(const bad of [{sha256:'a'.repeat(64)},{endFrame:648},{startUs:0},{endUs:21600000},
    {beats:[{frame:300,us:8500000,note:''}]}]) assert.throws(()=>referenceRange({...b,...bad},scan.reference));
  assert.throws(()=>motionScan(attach,{...decode(),sha256:'x'}));
  assert.throws(()=>motionScan(attach,{...decode(),timesUs:[0]}));
  assert.throws(()=>referenceFile({...scan.reference,path:'finished-'+'b'.repeat(64)+'.mp4'}));
  assert.throws(()=>referenceFile({...scan.reference,height:31000}));
});

test('a saved script, scoped cache and prompt keep exact timings without leaking filenames in generator text',()=>{
  const obj=project(),scan=motionScan(attach,decode());
  const state=normalizeState({account:'本机',videos:[obj]});
  const cache=studioCache(state.account,obj);
  const read=readStudioCache(state,{getItem:key=>key===studioKey(state.account)?cache:null});
  for(const item of [state.videos[0],read.project]) {
    assert.deepEqual(savedTimeline(item,scan),{points,notes});
    assert.equal(item.contentDeclaration,'ai-generated');
    assert.equal(referenceStart(item,1),8.5);
    assert.equal(referenceStart(item,2),15.733333);
    const prompt=shotPrompt(item,1);
    assert.match(prompt,/前景为橘猫/);assert.match(prompt,/7\.233333 秒/);
    assert.match(prompt,/片段内 0 秒，歪头。片段内 1.5 秒，抬爪。/);
    for(const field of [hash,name,attach.fileName,obj.id]) assert.ok(!prompt.includes(field));
    assert.match(videoPrompt(item),/目标总时长：21.6 秒/);
    assert.match(videoPrompt(item),/分镜 3｜15.733333–21.6 秒/);
  }
  assert.throws(()=>shotPrompt({...obj,subject:'见 https://example.test/private'},1),/路径/);
  scan.timesUs[300]+=2;assert.equal(savedTimeline(obj,scan),undefined);
});

test('changing marks retains files and resets only affected reviews, changed boundaries fork a fresh project',()=>{
  const obj=project(),scan=motionScan(attach,decode());
  obj.shots.forEach((s,i)=>{s.reviewStatus='approved';s.asset='render-'+i+'.mp4';});
  const next=reviseMotion(obj,{scan,points,notes:[...notes,{frame:13,note:'起始'}]});
  assert.equal(next.asNew,false);assert.equal(next.project.id,obj.id);
  assert.deepEqual(next.project.shots.map(s=>s.reviewStatus),['pending','approved','approved']);
  assert.equal(next.project.shots[0].asset,'render-0.mp4');
  const fork=reviseMotion(obj,{scan,points:[255,472,648],title:'新片段',notes});
  assert.equal(fork.asNew,true);assert.equal(fork.project.id,undefined);
  assert.equal(referenceStart(fork.project,0),8.5);
  assert.ok(fork.project.shots.every(s=>!s.asset && s.reviewStatus==='pending'));
  const patched=structuredClone(obj);patched.shots[1].motion.beats=[];
  assert.equal(saveVideoEdit(patched,obj).shots[1].reviewStatus,'pending');
  assert.equal(obj.shots[0].reviewStatus,'approved');
});

test('source file or a renamed copy cannot become a render in a motion project',async t=>{
  const obj=project();
  assert.deepEqual(clipSlots(obj),[0,1,2]);
  const details={width:720,height:1280,duration:21.6};
  const row={result:attach,file:{name:attach.fileName,size:source.size},details};
  assert.throws(()=>fillClips(obj,[row]),/原动作参考片/);
  const root=await directory(t),copy=join(root,'renamed.mp4');
  await writeFile(copy,bytes,{flag:'wx'});
  const wrong={asset:copy,localVideo:{...attach,...details,path:copy}};
  assert.ok(sameAsReference(obj.motionReference,wrong));
  assert.throws(()=>studioDraft({...obj,status:'completed',...wrong},{drafts:[]}),/参考片/);
  Object.assign(obj.shots[0],wrong);
  assert.match(assemblyIssue(obj).message,/原片/);
  assert.ok(videoQuality(obj).issues.some(issue=>issue.code==='motion-source'));
  obj.shots.reverse();assert.match(assemblyIssue(obj).message,/顺序/);
  await assert.rejects(renderLocalEdit({input:{clipPaths:[copy]},directory:root,context:{studio:{expected:[],referenceSha256:hash}}}),/参考片/);
});

test('numbered rendered clips populate sparse empty slots and never overwrite a previous take',()=>{
  const obj=project();
  for(const name of ['shot-02.mp4','镜头002-新结果.mov','分镜 2.webm','第２段.mp4','新片_SHOT_02_DONE.mp4'])
    assert.equal(namedShot({name}),1,name);
  for(const name of ['20261227.mp4','shot-30123778.mp4','26_002.mov']) assert.equal(namedShot({name}),undefined);
  const row=(name,i)=>({file:{name,size:128},result:{path:join(tmpdir(),name),fileName:name,size:128,sha256:String(i).repeat(64)},
    details:{duration:7.5,width:720,height:1280}});
  const files=[row('shot-03.mp4',1),row('01.mov',2),row('镜头2.mp4',3)];
  assert.deepEqual(placement(obj,files),[2,0,1]);
  const added=fillClips(obj,[files[0],files[2]]);
  assert.deepEqual(clipSlots(added),[0]);assert.equal(added.shots[1].seconds,8);
  assert.equal(added.shots[2].localVideo.sha256,files[0].result.sha256);
  assert.match(clipPlan(added,[files[0]]),/空镜头/);
  assert.match(clipPlan(obj,[files[0],files[0]]),/同一镜头/);
  assert.match(clipPlan(obj,[row('shot-05.mp4',4)]),/空镜头/);
  assert.equal(clipPlan(added,[{...row('shot-02.mp4',4),slot:0}]),'');
});

test('返工批量换入仅接受明确匹配的退回镜头，核对重复与总长，保留旧项目',()=>{
  const row=(name,i,duration=8)=>({file:{name,size:128},details:{duration,width:720,height:1280},
    result:{path:join(tmpdir(),name),fileName:name,size:128,sha256:String(i).repeat(64)}});
  const files=[row('shot-01.mp4',1,55),row('shot-02.mp4',2,50),row('shot-03.mp4',3,5)];
  const original=fillClips(project(),files);
  original.shots.forEach(s=>s.reviewStatus='approved');
  Object.assign(original.shots[0],{reviewStatus:'rejected',reviewNotes:'保留原有观察',cut:{startFrame:2,endFrame:1550,frameRate:30,sha256:files[0].result.sha256}});
  original.aiGenerated=true;original.contentDeclaration='ai-generated';
  const before=structuredClone(original);
  const file=row('修订_shot-01.mp4',4,40),unnamed=row('1234.mp4',4);
  assert.deepEqual(clipSlots(original,true),[0]);
  assert.deepEqual(clipSlots({...original,status:'completed'},true),[]);
  assert.match(clipPlan(original,[file]),/还可放入 0/);
  assert.match(clipPlan(original,[unnamed],true),/手动对应/);
  assert.match(clipPlan(original,[row('shot-03-result.mp4',5)],true),/需返工/);
  assert.equal(clipPlan(original,[{...unnamed,slot:0}],true),'');
  assert.match(clipPlan(original,[row('shot-01-result.mp4',5,75)],true),/120/);
  assert.throws(()=>fillClips(original,[files[0]],{rework:true}),/重复/);
  const next=fillClips(original,[file],{rework:true,titles:[original.title+'（修订 2）']});
  assert.deepEqual(original,before);
  assert.equal(next.id,undefined);
  assert.match(next.title,/修订 3/);
  assert.equal(next.asset,'');
  assert.equal(next.aiGenerated,true);
  assert.equal(next.status,'producing');
  assert.deepEqual(next.shots.map(s=>s.reviewStatus),['pending','pending','approved']);
  assert.equal(next.shots[0].cut,undefined);
  assert.equal(next.shots[0].reviewNotes,'保留原有观察');
  assert.notEqual(next.shots[0].id,original.shots[0].id);
  assert.deepEqual(next.shots[0].motion,original.shots[0].motion);
  assert.equal(next.shots[0].localVideo.sha256,file.result.sha256);
  assert.deepEqual(next.shots[1].localVideo,original.shots[1].localVideo);
  assert.equal(validateVideo(next).contentDeclaration,'ai-generated');
});

test('export range and output verification reject drift and extra parameters',()=>{
  const {beats,frameRate,...range}=project().shots[1].motion;
  assert.deepEqual(clipRange(range,hash),range);
  for (const invalid of [{...range,startFrame:1.2},{...range,endUs:range.startUs},{...range,path:'anything'},{...range,beats}])
    assert.throws(()=>clipRange(invalid,hash));
  checkClipTimes([0,33334,66666],[0,33333,66667]);
  assert.throws(()=>checkClipTimes([0,33337,66666],[0,33333,66667]),/不符/);
  assert.throws(()=>checkClipTimes([0,33333],[0,33333,66667]),/不符/);
});

test('返工只打包勾选的原动作，沿用原编号和实际入点，不复制旧视频或自由备注',()=>{
  const board=project();
  board.shots[0].reviewStatus='rejected';
  board.shots[1].reviewStatus='approved';
  board.shots[2].reviewStatus='rejected';
  board.shots[0].cut={startFrame:2,frameRate:30};
  board.shots[0].reviewNotes='private.mp4\n[原片 0.067 秒] 角色变化\n[原片 0.067 秒] 角色变化\n[原片 1 秒] 自定义内容';
  board.shots[2].reviewNotes='[成片 18 秒 / 参考 18 秒 / 本镜素材 2.4 秒] 动作不符';
  const rows=reworkPlan(board);
  assert.deepEqual(rows.map(row=>row.number),['01','03']);
  const selection=rows.map(({index,fixes})=>({index,fixes}));
  assert.deepEqual(selection[0].fixes,[{offsetUs:0,flag:'角色变化'}]);
  assert.deepEqual(selection[1].fixes,[{offsetUs:2266667,flag:'动作不符'}]);
  const shots=board.shots.map(({action,motion})=>({action,motion})),input={file:source,shots,selection};
  const result=planMotionPack(input,decode());
  assert.deepEqual(result.map(row=>row.video),['shot-01.mp4','shot-03.mp4']);
  assert.match(result[0].prompt,/片段内 0 秒，按参考图锁定/);
  assert.match(result[1].prompt,/片段内 2.266667 秒，逐帧对准/);
  assert.doesNotMatch(JSON.stringify(result),/private|自定义/);
  assert.deepEqual(shotFixes({...board.shots[0],reviewNotes:'[原片 100 秒] 画面异常'}),[{flag:'画面异常'}]);
  assert.deepEqual(shotFixes({...board.shots[0],reviewNotes:'[原片 0.067 秒] 角色变化 请重做'}),[]);
  shots[1].motion.startFrame++;
  assert.throws(()=>planMotionPack(input,decode()),/切点/);
});

test('返工拒绝未知问题、重复编号、越界时间和附加字段',()=>{
  const shots=project().shots.map(({action,motion})=>({action,motion}));
  const first={index:0},fix={flag:'动作不符',offsetUs:10};
  for (const selection of [null,[],[null],[{index:3}],[{index:-1}],[first,first],[{index:1},first],[{index:0,path:'private'}],
    ...[null,{},[null],[{flag:'其他'}],[{...fix,offsetUs:8500000}],[{...fix,offsetUs:-1}],
      [{...fix,note:'extra'}],Array(25).fill(fix)].map(fixes=>[{index:0,fixes}])]) {
    assert.throws(()=>planMotionPack({shots,file:source,selection},decode()),/选择|修正/);
  }
});

test('motion pack uses verified boundaries and per-shot prompts only',()=>{
  const shots=project().shots.map(({action,motion})=>({action,motion}));
  const input={file:source,shots};
  const plan=planMotionPack(input,decode());
  assert.equal(plan[1].beats[1].offsetUs,1500000);
  assert.equal(plan[1].video,'shot-02.mp4');
  assert.ok(!plan[1].prompt.includes(hash));
  assert.throws(()=>planMotionPack({...input,visualIdentity:'C:/local/item.mov'},decode()),/路径/);
  assert.throws(()=>planMotionPack({...input,shots:[shots[0],shots[2]]},decode()),/切点/);
  shots[1].motion.beats[1].us++;
  assert.throws(()=>planMotionPack(input,decode()),/切点/);
  shots[0].asset='private.mp4';
  assert.throws(()=>planMotionPack(input,decode()),/描述/);
});

test('ZIP streaming file placeholders produce the same bytes as ordinary multi-file ZIP',()=>{
  const text=[['分镜.txt',Buffer.from('动作')]];
  const images=[['one.mp4',Buffer.from('abc')],['two.mp4',Buffer.from('defg')]];
  const files=images.map(([name,bytes])=>({name,length:bytes.length,crc:crc32(bytes),bytes}));
  const zip=storedZipWithFiles(text,files),expected=storedZip([...text,...images]);
  assert.equal(zip.length,expected.length);
  const packed=Buffer.concat([...zip.before.map(part=>part.bytes || part),...zip.after]);
  assert.deepEqual(packed,Buffer.concat(expected.parts));
  assert.throws(()=>storedZipWithFiles([],[]));
  assert.throws(()=>storedZipWithFiles(text,[files[0],files[0]]));
  assert.throws(()=>storedZipWithFiles([],[{...files[0],length:2**32},files[1]]));
});

test('整片节奏只允许读取归档结果，取消后停止、复核时文件变化时不交付旧数据',async t=>{
  const dir=await directory(t),input=join(dir,name),file=join(dir,'archive.mp4');
  const raw=Buffer.from('a separate archived movie test file');
  await writeFile(input,bytes);
  await writeFile(file,raw);
  const result={videoId:'movie',taskId:'task',sha256:createHash('sha256').update(raw).digest('hex'),size:raw.length};
  const state=archivedComparison();
  Object.assign(state.videos[1],{asset:file,localVideo:{path:file,size:raw.length,sha256:result.sha256}});
  const workspace={read:async()=>({value:state})};
  const media={archivedMedia:async()=>({path:file,size:raw.length,sha256:result.sha256})};
  const request={method:'POST',headers:{origin:'http://localhost','sec-fetch-site':'same-origin',
    'x-doufeng-motion':'1','content-type':'application/json'}};
  const url=new URL('/api/motion/rhythm','http://localhost');
  const body={file:source,result};
  let operation=async()=>{}, count=0;
  const route=motionRequests(dir,async()=>body,(res,status,data)=>Object.assign(res,{status,data}),{
    render:(query,signal)=>checkedRender(workspace,media,query,signal),
    scan:async(path,{signal})=>{
      count++;
      await operation(path,signal);
      return {...decode(),path,privateData:'drop me'};
    }
  });
  const run=async(res=new EventEmitter())=>{await route(request,res,url);return res;};
  for (const invalid of [{...result,path:file},{...result,sha256:source.sha256},{...result,videoId:''},{...result,taskId:'stale'}]) {
    body.result=invalid;
    assert.ok((await run()).status>=400);
  }
  assert.equal(count,0);
  body.result=result;
  const stop=new EventEmitter();
  operation=async(path,signal)=>{
    assert.equal(path,input);
    stop.emit('close');
    signal.throwIfAborted();
  };
  await run(stop);
  assert.equal(stop.data,undefined);
  assert.equal(count,1);
  operation=async()=>{};
  const ok=await run();
  assert.equal(count,3);
  assert.equal(ok.status,200);
  assert.equal(ok.data.movie.sha256,result.sha256);
  assert.equal(ok.data.original.sha256,hash);
  assert.equal(ok.data.movie.path,undefined);
  assert.equal(ok.data.original.privateData,undefined);
  operation=async path=>{if (path===file) await writeFile(file,Buffer.alloc(raw.length));};
  const lost=await run();
  assert.equal(lost.status,409);assert.equal(lost.data.movie,undefined);
  assert.ok(!lost.data.message.includes(dir));
});

test('server checks local name, request origin, aborts and changes after scanning',async t=>{
  const dir=await directory(t),path=join(dir,name);
  await writeFile(path,bytes,{flag:'wx'});
  const proof=await checkedReference(dir,source);
  await proof.confirm();
  for (const bad of [{name:'../'+name},{size:1},{sha256:[hash]},{name:'a.mp4'}, {path}])
    await assert.rejects(checkedReference(dir,{...source,...bad}));
  const request={method:'POST',headers:{origin:'http://localhost','sec-fetch-site':'same-origin',
    'x-doufeng-motion':'1','content-type':'application/json'}};
  const reply=(res,status,data)=>Object.assign(res,{status,data});
  const url=new URL('/api/motion/scan','http://localhost');
  let entered;
  const started=new Promise(resolve=>entered=resolve);
  const route=motionRequests(dir,async()=>({file:source}),reply,{scan:async(_,{signal})=>{
    entered();
    await new Promise(resolve=>{signal.addEventListener('abort',resolve,{once:true});});
    return decode();
  }});
  const rejected=new EventEmitter();
  await route({...request,headers:{}},rejected,url);assert.equal(rejected.status,403);
  const aborted=new EventEmitter(),running=route(request,aborted,url);
  await started;
  const busy=new EventEmitter();await route(request,busy,url);assert.equal(busy.status,409);
  aborted.emit('close');await running;assert.equal(aborted.data,undefined);
  const changed=new EventEmitter();
  const scan=motionRequests(dir,async()=>({file:source}),reply,{scan:async()=>{
    await writeFile(path,Buffer.alloc(bytes.length,91));return decode();
  }});
  await scan(request,changed,url);
  assert.equal(changed.status,409);assert.ok(!changed.data.message.includes(dir));
  await assert.rejects(proof.confirm(),/变化/);
});
