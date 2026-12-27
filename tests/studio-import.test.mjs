import test from 'node:test';
import assert from 'node:assert/strict';
import { approvedWholeClip, finishedVideo, priorVideoImport, projectDetails, wholeClipDraft } from '../public/studio-import.js';
import { editDraft, saveDraft } from '../public/planner-model.js';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { videoAttachment, videoFileName, videoLabel } from '../shared/local-video.mjs';
import { plannerRows } from '../public/planner-model.js';
import { fileIssue } from '../public/local-video.js';
import { bindFinishedClip, newVideo, trimFinishedClip, validateVideo } from '../workbuddy/connector/lib/video-projects.mjs';
import { assemblyIssue } from '../shared/studio-assembly.mjs';

test('整段验收后才可直接归档成稿，保留真实时长和原声明，禁止带裁剪或动作参考的项目跳过合成',()=>{
  const input=newVideo();
  input.title='片段标题';
  const file={...result,fileName:'片段.mp4',width:1080,height:1920,duration:5.06};
  const shot=input.shots[0];
  Object.assign(shot,{asset:file.path,localVideo:file,action:'跳舞'});
  assert.equal(approvedWholeClip(input),null);
  shot.reviewStatus='approved';
  const state={videos:[],drafts:[],trash:[{collection:'videos',item:{asset:file.path,localVideo:file,aiGenerated:true}}]};
  const {project,draft}=wholeClipDraft(input,state,now);
  assert.deepEqual(approvedWholeClip(input),file);
  assert.equal(input.asset,'');
  assert.equal(state.drafts.length,0);
  assert.equal(project.status,'completed');
  assert.equal(draft.status,'待检查');
  assert.equal(draft.localVideo.duration,5.06);
  assert.equal(draft.sourceVideoId,project.id);
  assert.equal(draft.aiGenerated,true);
  for (const row of [{...input,asset:'other.mp4'},{...input,status:'blocked'},{...input,sourceProductionId:'other'},
    {...input,shots:[shot,shot]},{...input,motionReference:{}},{...input,shots:[{...shot,cut:{}}]},
    {...input,shots:[{...shot,motion:{}}]}, {...input,shots:[{...shot,reviewStatus:'clipChecked'}]}])
    assert.equal(approvedWholeClip(row),null);
  state.videos.push(project);
  state.drafts.push({...draft,caption:'原文案',status:'已发布'});
  assert.equal(wholeClipDraft(project,state).existing,true);
  assert.equal(wholeClipDraft(input,state).project,undefined);
  assert.equal(wholeClipDraft(input,state).draft.caption,'原文案');
  assert.throws(()=>wholeClipDraft({...project,updatedAt:'stale'},state),/变化/);
  state.trash.push({collection:'drafts',item:state.drafts.pop()});
  assert.throws(()=>wholeClipDraft(input,state),/回收站/);
});


test('制作台按原始内容识别改名稿件，回收站、跨平台和已替换的本机路径分别处理',()=>{
  const old={id:'A',asset:'old.mp4',localVideo:{...result,path:'old.mp4'},contentDeclaration:'external-source'};
  const state={account:'current',drafts:[old],trash:[]};
  const check=()=>priorVideoImport(state,result);
  assert.equal(check().drafts[0],old);
  old.platform='bilibili';
  assert.equal(check().drafts.length,0);
  assert.equal(check().contentDeclaration,'external-source');
  const details=projectDetails({ videoWidth:360,videoHeight:640,duration:2 });
  const {project,draft}=finishedVideo({title:'复用',result,details,contentDeclaration:check().contentDeclaration});
  assert.equal(project.contentDeclaration,'external-source');
  assert.equal(draft.contentDeclaration,'external-source');
  old.platform='douyin';
  state.trash.push({collection:'drafts',item:state.drafts.pop()});
  assert.equal(check().recycled,true);
  old.account='elsewhere';
  assert.deepEqual(check(),{drafts:[],recycled:false,contentDeclaration:undefined});
  old.account='current';
  old.asset='different.mp4';
  assert.equal(check().recycled,false);
  assert.equal(check().contentDeclaration,undefined);
  assert.throws(()=>priorVideoImport(state,{sha256:''}),/校验/);
});
const result = { path:'local.mp4', size:123456, sha256:'d'.repeat(64) };
const now = '2026-02-01T10:12:00.000Z';

test('显示名称仅用于识别和搜索，上传回执绑定到实际文件路径', () => {
  const upload = { ...result, fileName:'猫咪🐈-左摆.MP4', extra:'ignored', duration:3, width:320, height:180 };
  assert.equal(videoFileName(upload.fileName),upload.fileName);
  assert.equal(fileIssue({ name:upload.fileName, size:3000 }), '');
  for (const name of ['.mp4','../secret.mp4','D:\\clip.mov','a\u202e.mp4','test.mp4\n','test.mp4.jpg','a:clip.mp4']) {
    assert.equal(videoFileName(name),'');
    assert.ok(fileIssue({ name, size:100 }));
  }
  const record = videoAttachment(result.path, upload);
  assert.ok(record && !Object.hasOwn(record,'extra'));
  for (const wrong of [{size:0},{size:Infinity},{sha256:'invalid'},{path:'wrong.mp4'},{fileName:'../old.mp4'}])
    assert.equal(videoAttachment(result.path,{...upload,...wrong}),null);
  const values = { ...editDraft({}), asset:result.path, pubTitle:'作品', localVideo:record };
  const draft = saveDraft({ values, id:'saved', now });
  assert.equal(videoLabel(draft),upload.fileName);
  assert.equal(videoLabel({...draft,asset:'换片.mp4'}),'换片.mp4');
  const edited = editDraft(draft);
  edited.localVideo.duration = 100;
  assert.equal(draft.localVideo.duration,3);
  assert.equal(plannerRows({drafts:[draft], metrics:[]},{query:'左摆'}).length,1);
  const changed = saveDraft({current:draft, values:{...edited,asset:'untitled.mp4'}, id:draft.id, now});
  assert.equal(changed.localVideo,undefined);
  const copy = saveDraft({current:draft, values:edited, queued:true, asNew:true, id:'clone', now});
  assert.equal(copy.localVideo,undefined);
  assert.equal(copy.asset,'');
});

test('导入成片从浏览器实际尺寸和时长建项目与待检查草稿，保留精确时长，不自动验收', () => {
  const details = projectDetails({ videoWidth:720, videoHeight:1286, duration:8.502 });
  assert.equal(details.ratio,'9:16');
  const { project, draft } = finishedVideo({ details, result, title:'  双猫  ', aiGenerated:true, now });
  assert.equal(project.title,'双猫');
  assert.equal(project.status,'completed');
  assert.equal(project.asset,'local.mp4');
  assert.equal(project.shots.length,1);
  assert.equal(project.shots[0].seconds,9);
  assert.equal(project.shots[0].reviewStatus,'pending');
  assert.equal(project.localVideo.duration,8.502);
  assert.equal(draft.sourceVideoId,project.id);
  assert.equal(draft.asset,project.asset);
  assert.equal(draft.status,'待检查');
  assert.equal(draft.contentDeclaration,'ai-generated');
  assert.equal(draft.aiGenerated,true);
  assert.equal(draft.localVideo.sha256,result.sha256);
  const restored = normalizeState(JSON.parse(JSON.stringify({ drafts:[draft],videos:[project] })));
  assert.deepEqual(restored.videos[0],project);
  const edited = saveDraft({ values:{...editDraft(draft),asset:'new.mp4'}, current:draft, id:draft.id, now });
  assert.equal(edited.localVideo,undefined);
  assert.equal(edited.contentDeclaration,'ai-generated');
});

test('整片可直接验收和剪短，新项目不继承成片凭据、草稿关联或验收结论',()=>{
  const details=projectDetails({videoWidth:360,videoHeight:640,duration:2});
  const file={...result,fileName:'小猫.mp4',path:'/data/kitten.mp4'};
  const {project}=finishedVideo({details,result:file,title:'双猫',aiGenerated:true});
  project.sourceMediaTaskId='old';
  project.shots[0].reviewStatus='approved';
  const before=structuredClone(project);
  assert.deepEqual(project.shots[0].localVideo,project.localVideo);
  assert.match(assemblyIssue(project).message,/截取/);
  const cut={startFrame:6,endFrame:36,sha256:file.sha256};
  const edited=validateVideo(trimFinishedClip(project,cut));
  assert.equal(edited.id,undefined);
  assert.equal(edited.asset,'');
  assert.equal(edited.sourceMediaTaskId,undefined);
  assert.equal(edited.localVideo,undefined);
  assert.equal(edited.contentDeclaration,'ai-generated');
  assert.equal(edited.shots[0].reviewStatus,'pending');
  assert.notEqual(edited.shots[0].id,project.shots[0].id);
  assert.deepEqual(edited.shots[0].cut,cut);
  assert.match(assemblyIssue(edited).message,/验收/);
  edited.shots[0].reviewStatus='approved';
  assert.equal(assemblyIssue(edited),null);
  edited.shots[0].cut={...cut,startFrame:0,endFrame:48};
  assert.match(assemblyIssue(edited).message,/截取/);
  assert.deepEqual(before,project);
  assert.throws(()=>trimFinishedClip({...project,sourceProductionId:'owned'},cut),/片段/);
  assert.throws(()=>trimFinishedClip(project,{...cut,sha256:'b'.repeat(64)}),/校验/);
});

test('旧整片只在路径和上传回执匹配时绑定，拒绝超限、丢失尺寸、每日任务与过期文件',()=>{
  const localVideo={...result,fileName:'片段.mp4',width:360,height:640,duration:2};
  const shot={asset:result.path},base={localVideo,asset:result.path,shots:[shot],status:'completed'};
  assert.deepEqual(bindFinishedClip(base).shots[0].localVideo,localVideo);
  assert.equal(base.shots[0].localVideo,undefined);
  for (const patch of [{size:1024**3+1},{sha256:''},{width:0},{duration:121},{path:'other.mp4'}]) {
    const project={...base,localVideo:{...localVideo,...patch}};
    assert.equal(bindFinishedClip(project),project);
  }
  for(const patch of [{shots:[shot,shot]},{shots:[{asset:'other.mp4'}]},{status:'planned'},{sourceProductionId:'ongoing'}]) {
    const project={...base,...patch};
    assert.equal(bindFinishedClip(project),project);
  }
});

test('超出制作台画幅或时长限制时只保留实际草稿，不凑整数或拆分镜头', () => {
  for (const [width,height,duration,ratio] of [[1920,1080,1.2,'16:9'],[360,360,120,'1:1'],[800,600,8,''],[360,640,121.6,'9:16']]) {
    const details = projectDetails({videoWidth:width, videoHeight:height, duration});
    assert.equal(details.ratio,ratio);
    const {project,draft} = finishedVideo({ details, title:'导入视频', result, now });
    assert.equal(!!project,!!ratio && duration <= 120);
    assert.equal(draft.localVideo.duration,duration);
    assert.equal(draft.aiGenerated,undefined);
    assert.equal(draft.status,'待检查');
  }
  for (const duration of [0,NaN,-2,Infinity]) assert.throws(() =>
    projectDetails({videoWidth:720,videoHeight:1280,duration}),/视频尺寸或时长/);
});
