import test from 'node:test';
import assert from 'node:assert/strict';
import { studioResume, resumePanel } from '../public/studio-resume.js';
import { newShot, newVideo } from '../workbuddy/connector/lib/video-projects.mjs';

const file=i=>({path:'/tmp/'+i+'.mp4',fileName:i+'.mp4',size:100,duration:3,width:64,height:64,sha256:String(i).repeat(64)});
const shot=i=>newShot({action:'伸爪',asset:file(i).path,localVideo:file(i)});
const project=()=>({...newVideo(),id:'source',status:'producing',title:'待制作',shots:[shot(1),shot(2)],updatedAt:'2026-10-30'});
const state=(...videos)=>({videos,account:'A'});

test('首页只显示本工作区的本地制作进度，优先继续未保存的编辑和退回镜头',()=>{
  const p=project(),draft={...project(),title:'<video>',id:undefined};
  draft.shots[1].reviewStatus='rejected';
  const another={...project(),id:'recent',updatedAt:'2026-11-01'};
  const current=state(p,another,{...p,id:'old',account:'B'},{...p,id:'done',status:'completed'},
    {...p,id:'prod',sourceProductionId:'auto'},{...p,id:'receipt',sourceMediaTaskId:'task'},
    {...newVideo(),id:'outline'},null);
  const result=studioResume(current,draft);
  assert.deepEqual(result.map(item=>item.id),['','recent','source']);
  assert.equal(result[0].label,'返工第 2 镜');
  assert.equal(result[0].draft,true);
  assert.equal(result[0].shotId,draft.shots[1].id);
  assert.equal(result[1].kind,'review');
  const html=resumePanel(result);
  assert.match(html,/&lt;video&gt;/);
  assert.doesNotMatch(html,/<video>|\/tmp|传入|批准|data-go="publish"/);
  assert.equal(resumePanel([]),'');
});

test('缺前镜时跳过已单独看过的镜头，恢复后核对衔接，旧表单不会覆盖最新记录',()=>{
  const p=project();
  p.shots[0]=newShot();
  p.shots[1].reviewStatus='clipChecked';
  assert.equal(studioResume(state(p))[0].label,'补第 1 镜');
  p.shots[0]=shot(1);p.shots[0].reviewStatus='approved';
  assert.equal(studioResume(state(p))[0].label,'核对第 2 镜衔接');
  const [stale]=studioResume(state(p),{...p,updatedAt:'2026-10-01'});
  assert.equal(stale.kind,'conflict');
  assert.equal(studioResume(state(),p)[0].kind,'conflict');
  assert.equal(studioResume(state(p),p).length,1);
});

test('按相同项目、画幅、素材顺序、帧率和截取判断是否已经拼接',()=>{
  const p=project();
  p.shots.forEach(s=>s.reviewStatus='approved');
  const movie={...project(),id:'movie',asset:file(3).path,localVideo:file(3),status:'completed',sourceMediaTaskId:'task',
    editVerification:{projectId:p.id,frameRate:24,shots:p.shots.map((s,i)=>({sha256:s.localVideo.sha256,frames:72,startFrame:i*72}))}};
  assert.equal(studioResume(state(p))[0].kind,'assemble');
  assert.deepEqual(studioResume(state(p,movie)),[]);
  for (const change of [m=>m.account='other',m=>m.editVerification.shots.reverse(),m=>m.editVerification.projectId='other',
    m=>m.editVerification.frameRate=30,m=>m.ratio='1:1',m=>delete m.localVideo]) {
    const other=structuredClone(movie);
    change(other);
    assert.equal(studioResume(state(p,other))[0].kind,'assemble');
  }
  p.shots[0].cut={startFrame:2,endFrame:24,sha256:file(1).sha256};
  assert.equal(studioResume(state(p,movie))[0].kind,'assemble');
  movie.editVerification.shots[0].cut={startFrame:2,endFrame:24};
  assert.equal(studioResume(state(p,movie)).length,0);
  p.shots[1].reviewStatus='rejected';
  assert.equal(studioResume(state(p,movie))[0].kind,'rework');
});

test('整段转稿、单独剪辑和素材未绑定分别给出下一步',()=>{
  const p=project();
  p.shots=[{...shot(1),reviewStatus:'approved'}];
  assert.equal(studioResume(state(p))[0].kind,'whole');
  p.shots[0].cut={startFrame:2,endFrame:24,sha256:file(1).sha256};
  assert.equal(studioResume(state(p))[0].kind,'assemble');
  p.shots[0].reviewStatus='pending';
  delete p.shots[0].localVideo;
  assert.equal(studioResume(state(p))[0].kind,'check');
  p.status='blocked';
  assert.equal(studioResume(state(p))[0].kind,'blocked');
});
