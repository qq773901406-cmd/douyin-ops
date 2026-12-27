import {test} from 'node:test';
import assert from 'node:assert/strict';
import {clipLibrary,libraryRow,checkLibrary} from '../public/studio-library.js';
import {fillClips} from '../public/studio-clips.js';
import {newVideo,newShot} from '../workbuddy/connector/lib/video-projects.mjs';

function asset(id,n,patch={}) {
  const fileName='视频'+n+'.mp4',path='D:/uploads/'+fileName;
  return {id,asset:path,title:'片段 '+n,status:'completed',shots:[],localVideo:{path,fileName,sha256:String(n).padStart(64,'0'),
    size:1297,width:720,height:1280,duration:3},...patch};
}

test('素材按文件去重，可通过旧文件名查找，已有来源和投稿状态不会在复用时丢失',()=>{
  const file=asset('source',1);
  const alias=asset('published',1,{status:'已发布',contentDeclaration:'external-source',pubTitle:'曾用标题'});
  alias.localVideo.fileName='旧文件名.mp4';
  const archive=asset('trash1',1,{aiGenerated:true});
  const state={account:'A',videos:[file],drafts:[alias],trash:[{item:archive,collection:'drafts'}]};
  const entries=clipLibrary(state,newVideo());
  assert.equal(entries.length,1);
  const [result]=entries;
  assert.equal(result.file.fileName,'视频1.mp4');
  assert.match(result.search,/旧文件名/);
  assert.match(result.search,/曾用标题/);
  assert.equal(result.submitted,true);
  assert.equal(result.declaration,'ai-generated');
  const next=fillClips(newVideo(),entries.map(libraryRow));
  assert.equal(next.shots[0].asset,file.asset);
  assert.equal(next.aiGenerated,true);
  assert.equal(next.contentDeclaration,'ai-generated');
  assert.equal(next.shots[0].reviewStatus,'pending');
  assert.equal(next.shots[0].submitted,undefined);
  assert.equal(next.status,'planned');
});

test('只展示当前工作区可核对的本机项目和视频稿件，不展示回收站、网址、临时输入和不相关账号',()=>{
  const video=asset('v1',1),draft=asset('d1',2,{format:'视频'});
  const wrong=asset('d2',3,{account:'B',aiGenerated:true});
  const absent=asset('bad',4);absent.asset='new-name.mp4';
  const external=asset('url',8);external.asset=external.localVideo.path='https://example.test/test.mp4';
  const other=asset('hidden',5,{account:'C',shots:[asset('child',6)]});
  const extra=asset('huge',7);extra.localVideo.size=1024**3+1;
  const state={account:'A',videos:[video,absent,other,external,extra],drafts:[draft,wrong,asset('d3',9,{format:'图文'})],
    trash:[{item:asset('t1',10),collection:'videos'}]};
  const entries=clipLibrary(state,newVideo());
  assert.deepEqual(entries.map(e=>e.file.fileName),['视频1.mp4','视频2.mp4']);
  assert.deepEqual(entries.map(e=>e.kind),['成片','草稿']);
});

test('保留目标项目动作和声明，复用时不导入其他镜头的验收、剪辑和路径备注',()=>{
  const old={...asset('x',1),reviewStatus:'approved',reviewNotes:'旧备注',cut:{startFrame:20,endFrame:27}};
  const project=newVideo('kitten');
  const state={account:'A',videos:[{title:'曾经的项目',contentDeclaration:'external-source',shots:[old]}]};
  const rows=clipLibrary(state,project).map(libraryRow);
  const next=fillClips(project,rows);
  assert.equal(next.shots[0].action,project.shots[0].action);
  assert.equal(next.shots[0].reviewNotes,'');
  assert.equal(next.shots[0].cut,undefined);
  assert.equal(next.contentDeclaration,'external-source');
  assert.equal(next.shots[0].reviewStatus,'pending');
  assert.match(clipLibrary(state,next)[0].blocked,/已使用/);
  const alias={...next,shots:[newShot({asset:'d:\\uploads\\视频1.mp4'})]};
  assert.match(clipLibrary(state,alias)[0].blocked,/已使用/);
  const ref={...project,motionReference:{...old.localVideo,path:'D:/reference/old.mp4'}};
  assert.match(clipLibrary(state,ref)[0].blocked,/参考片/);
  assert.throws(()=>checkLibrary(rows,clipLibrary(state,ref)),/变化/);
});

test('多选核对期间任何一份素材被移除、替换或改变声明，整批保持未应用',()=>{
  const state={videos:[asset('x',1),asset('y',2)]},project=newVideo();
  const rows=clipLibrary(state,project).map(libraryRow),before=structuredClone(project);
  checkLibrary(rows,clipLibrary(state,project));
  for(const change of [s=>s.videos.pop(),s=>s.videos[1].localVideo.size++,s=>s.videos[1].aiGenerated=true]) {
    const changed=structuredClone(state);change(changed);
    assert.throws(()=>checkLibrary(rows,clipLibrary(changed,project)),/变化/);
  }
  assert.deepEqual(project,before);
});
