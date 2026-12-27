import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { newVideo, validateVideo, copyVideo } from '../workbuddy/connector/lib/video-projects.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { TaskRunner } from '../server/task-runner.mjs';
import { assemblyIssue } from '../shared/studio-assembly.mjs';
import { assemblyKind, assemblyStatus, studioHandler, startAssembly, checkedProject } from '../server/studio-assembly.mjs';
import { operationActions } from '../public/operations-form.js';
import { studioCache, studioKey, readStudioCache } from '../public/studio-cache.js';

test('调整同一文件的截取范围产生新的本机任务，整段还原仍定位已完成的原任务', async t=>{
  const f=await fixture(t);
  await f.start();
  await f.runner.inFlight;
  const initial=await f.current();
  const cut={startFrame:12,endFrame:48,sha256:f.project.shots[0].localVideo.sha256};
  await f.workspace.update(state=>{
    const shot=state.videos[0].shots[0];
    Object.assign(shot.localVideo,{width:360,height:640,duration:2.5});
    shot.cut=cut;
  });
  assert.equal((await f.current()).status,'ready');
  await f.start();
  await f.runner.inFlight;
  const next=await f.current();
  assert.equal(next.status,'completed');
  assert.notEqual(next.taskId,initial.taskId);
  assert.deepEqual(f.calls[1].context.studio.cuts,[cut,undefined]);
  await f.workspace.update(state=>{delete state.videos[0].shots[0].cut;});
  assert.equal((await f.current()).taskId,initial.taskId);
  assert.equal(f.calls.length,2);
});

const account = '本机工作区';
function makeProject() {
  const project = { ...newVideo('kitten'),id:'clip-series',title:'两只猫',aiGenerated:true };
  project.shots = project.shots.slice(0,2).map((shot,i) => {
    const asset = join(tmpdir(),'demo-' + i + '.mp4');
    return { ...shot, asset, reviewStatus:'approved',
      localVideo:{ path:asset, size:100, fileName:'猫咪'+i+'.mp4', sha256:String(i+1).repeat(64) } };
  });
  return validateVideo(project);
}

async function fixture(t,execute) {
  const temp = await realpath(tmpdir()),dir = await mkdtemp(join(temp, 'doufeng-studio-run-'));
  const project = makeProject(), workspace = new JsonStore(join(dir,'state.json'),normalizeState({account,videos:[project]}),normalizeState);
  const calls = [];
  const media = { async execute(kind,input,context) {
    calls.push({kind,input,context});
    await execute?.(context);
    return {status:'completed',output:{videoId:'video-result',draftId:'draft-result',publicationSubmitted:false,
      media:{decoded:true,audio:true,frames:120,seconds:5,sha256:'c'.repeat(64)}}};
  }};
  const runner = new TaskRunner(dir,{handlers:{[assemblyKind]:studioHandler(media,workspace)}});
  t.after(async () => {
    await runner.stop();
    assert.equal(dirname(dir),temp);
    assert.match(basename(dir),/^doufeng-studio-run-/);
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  });
  await runner.initialize();
  const ops = {runner,workspace};
  const start = async (input={},revision) => startAssembly(ops,{account,projectId:project.id,...input},
    revision ?? (await workspace.read()).revision);
  const current = () => assemblyStatus(ops,project.id);
  return { runner, workspace, calls, project, start, current };
}

test('拼接检查使用已有的视频和真实验收，提示词缺项不阻碍，拒绝旧素材、别名和重复内容', () => {
  const project = makeProject();
  assert.equal(assemblyIssue(project),null);
  assert.equal(project.characterReference,'');
  const testChange = patch => assemblyIssue({...project,shots:[project.shots[0],{...project.shots[1],...patch}]});
  assert.match(testChange({asset:'https://example.org/clip.mp4'}).message,/本机/);
  assert.match(testChange({asset:'\\\\server\\share\\clip.mp4'}).message,/本机/);
  assert.equal(testChange({asset:''}).index,1);
  assert.match(testChange({asset:project.shots[0].asset}).message,/重复/);
  assert.match(testChange({reviewStatus:'rejected'}).message,/退回/);
  assert.match(testChange({reviewStatus:'pending'}).message,/验收/);
  assert.match(testChange({reviewStatus:'clipChecked'}).message,/衔接/);
  assert.match(testChange({localVideo:{...project.shots[1].localVideo,sha256:project.shots[0].localVideo.sha256}}).message,/重复/);
  assert.match(assemblyIssue({...project,sourceProductionId:'owned'}).message,/每日生产/);
  const changed = structuredClone(project);
  changed.shots[0].asset = 'other.mov';
  assert.equal(validateVideo(changed).shots[0].localVideo,undefined);
  assert.ok(copyVideo(project).shots.every(shot => !shot.localVideo && !shot.asset));
  const cached = studioCache(account,project);
  const storage = {getItem:key=>key===studioKey(account)?cached:null};
  assert.deepEqual(readStudioCache({account,videos:[project]},storage).project.shots[0].localVideo,project.shots[0].localVideo);
});

test('两个标签页同时开始只记一条合成，关闭重开或修改备注可直接找回原回执', async t => {
  let release;
  const wait = new Promise(resolve=>{release=resolve;});
  const f = await fixture(t,async context=>{
    await context.reportProgress({message:'正在对齐剪辑'});
    await wait;
  });
  assert.equal((await f.current()).status,'ready');
  try {
    const both = await Promise.allSettled([f.start(),f.start()]);
    assert.ok(both.some(r=>r.status==='fulfilled' && r.value.status==='running'),JSON.stringify(both));
    assert.equal((await f.current()).status,'running');
    assert.equal((await f.start()).status,'running');
  } finally { release(); }
  await f.runner.inFlight;
  const [call] = f.calls;
  assert.equal(f.calls.length,1);
  assert.equal(call.kind,'edit');
  assert.equal(call.input.title,f.project.title);
  assert.deepEqual(call.input.clipPaths,f.project.shots.map(s=>s.asset));
  assert.deepEqual(call.context.studio.expected,f.project.shots.map(s=>s.localVideo.sha256));
  assert.equal(call.context.studio.declaration,'ai-generated');
  const result = await f.current();
  assert.equal(result.draftId,'draft-result');
  assert.equal(result.status,'completed');
  const {tasks,runs} = await f.runner.snapshot();
  assert.equal(tasks.length,1);
  assert.equal(tasks[0].enabled,false);
  assert.equal(runs.length,1);
  assert.deepEqual(operationActions(tasks[0],true),{run:false,resume:false,cancel:false});
  await f.runner.stop();
  await f.runner.initialize();
  assert.deepEqual(await f.start(),result);
  await f.workspace.update(state=>{state.videos[0].notes+='核对过';});
  assert.deepEqual(await f.start(),{...result,oldVersion:true});
  assert.throws(()=>checkedProject({account,videos:[]},call.context.studio.ref),/不存在/);
  assert.throws(()=>checkedProject({account:'另一工作区',videos:[f.project]},call.context.studio.ref),/工作区/);
  assert.equal(f.calls.length,1);
});

test('只接受已保存且匹配账号的项目，请求不能自行覆盖镜头输入、平台或启用排期', async t => {
  const f = await fixture(t);
  for (const input of [{account:'其他账号'},{projectId:'missing'},{enabled:true},{platform:'bilibili'},
    {clipPaths:['a.mov','b.mov']},{schedule:{type:'daily'}}]) await assert.rejects(f.start(input));
  await assert.rejects(f.start({},'outdated'),/同步/);
  await f.workspace.update(state=>{state.videos[0].shots[1].reviewStatus='pending';});
  await assert.rejects(f.start(),/验收/);
  assert.equal(f.calls.length,0);
  assert.equal((await f.runner.snapshot()).tasks.length,0);
});

test('任务已失败后只查原回执，修改素材并重新验收才会有新的制作任务', async t => {
  const f = await fixture(t,async ()=>{throw Object.assign(new Error('测试文件变更'),{code:'requires_action'});});
  await f.start();
  await f.runner.inFlight;
  assert.equal((await f.start()).status,'requires_action');
  assert.match((await f.current()).message,/文件变更/);
  assert.equal(f.calls.length,1);
  await f.workspace.update(state=>{
    const shot = state.videos[0].shots[0];
    shot.asset = join(tmpdir(),'corrected.mov'); delete shot.localVideo;
  });
  assert.equal((await f.current()).status,'ready');
  await f.start();
  await f.runner.inFlight;
  assert.equal(f.calls.length,2);
});
