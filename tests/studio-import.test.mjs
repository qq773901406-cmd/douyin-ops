import test from 'node:test';
import assert from 'node:assert/strict';
import { finishedVideo, priorVideoImport, projectDetails } from '../public/studio-import.js';
import { editDraft, saveDraft } from '../public/planner-model.js';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { videoAttachment, videoFileName, videoLabel } from '../shared/local-video.mjs';
import { plannerRows } from '../public/planner-model.js';
import { fileIssue } from '../public/local-video.js';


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
