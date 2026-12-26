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
import { planMotionPack } from '../server/motion-pack.mjs';
import { checkedReference, motionRequests } from '../server/motion-reference.mjs';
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

test('export range and output verification reject drift and extra parameters',()=>{
  const {beats,frameRate,...range}=project().shots[1].motion;
  assert.deepEqual(clipRange(range,hash),range);
  for (const invalid of [{...range,startFrame:1.2},{...range,endUs:range.startUs},{...range,path:'anything'},{...range,beats}])
    assert.throws(()=>clipRange(invalid,hash));
  checkClipTimes([0,33334,66666],[0,33333,66667]);
  assert.throws(()=>checkClipTimes([0,33337,66666],[0,33333,66667]),/不符/);
  assert.throws(()=>checkClipTimes([0,33333],[0,33333,66667]),/不符/);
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
