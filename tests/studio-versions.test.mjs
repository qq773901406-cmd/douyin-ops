import test from 'node:test';
import assert from 'node:assert/strict';
import { revisionTree, renderMatches, studioVersions } from '../shared/studio-versions.mjs';
import { studioResume } from '../public/studio-resume.js';
import { publicationIndex } from '../server/edition-publication.mjs';
import { reviewFields, reviewCopyMarkup } from '../public/review-draft-copy.js';
import { revisionCopy, versionPanel } from '../public/studio-versions.js';

const ref={sha256:'e'.repeat(64),frames:60,durationUs:2000000,frameRate:30,videoStartUs:500000};
const file=(id,token)=>({asset:'/tmp/'+id+'.mp4',localVideo:{sha256:token.repeat(64),duration:2,size:120,
  width:90,height:160,fileName:id+'.mp4',path:'/tmp/'+id+'.mp4'}});
const part={...file('shot','f'),id:'s',seconds:2,reviewStatus:'approved',motion:{sha256:ref.sha256,
  frameRate:30,startFrame:0,endFrame:60,startUs:0,endUs:2000000}};
const day=n=>'2026-10-0'+n+'T10:00:00.000Z';
function make(n,parent=n-1) {
  const id='v'+n, title=n===1?'两只猫':'两只猫（修订 '+n+'）';
  const project={id,title,createdAt:day(n),updatedAt:day(n),ratio:'9:16',status:'producing',
    motionReference:{...ref},shots:[structuredClone(part)],...(parent ? {revisionOf:'v'+parent}:{})};
  const movie={id:'m'+n,sourceMediaTaskId:'t'+n,title,createdAt:day(n),ratio:project.ratio,status:'completed',
    ...file('movie'+n,String(n)),editVerification:{projectId:id,frameRate:30,frames:60,
      shots:[{sha256:part.localVideo.sha256,startFrame:0,frames:60}],
      sourceTimeline:{sha256:ref.sha256,videoStartUs:500000,ranges:[[0,60,0,2000000]]}}};
  const draft={id:'d'+n,sourceVideoId:movie.id,sourceMediaTaskId:movie.sourceMediaTaskId,asset:movie.asset,
    localVideo:{...movie.localVideo},format:'视频',pubTitle:'两只猫',platform:'douyin'};
  return {project,movie,draft};
}
function state(...rows) {
  return {account:'A',videos:rows.flatMap(r=>[r.project,r.movie].filter(Boolean)),drafts:rows.map(r=>r.draft).filter(Boolean)};
}

test('有明确关联的第二版可双向跳转，核对真实原片范围、修订状态与提示转义',()=>{
  const a=make(1),b=make(2);
  const versions=studioVersions(state(b,a));
  assert.equal(versions.get('d2').original,'d1');
  assert.equal(versions.get('d2').label,'修订版');
  assert.equal(versions.get('d2').notice,'');
  assert.equal(versions.get('d1').next,'d2');
  assert.match(versions.get('d1').notice,/后续成片/);
  assert.equal(versions.get('d2').defaultTitle,'两只猫');
  assert.match(versionPanel(versions.get('d2')),/查看上一版/);
  const html=versionPanel({...versions.get('d1'),title:'<bad>',next:'"><i>'});
  assert.doesNotMatch(html,/<bad>|<i>/);
  a.project.shots[0].reviewStatus='rejected';
  assert.match(studioVersions(state(a)).get('d1').notice,/需返工/);
  assert.ok(renderMatches(b.project,b.movie));
  b.movie.editVerification.sourceTimeline.ranges[0][1]--;
  assert.equal(renderMatches(b.project,b.movie),false);
  assert.match(studioVersions(state(b,a)).get('d2').notice,/分镜已调整/);
});

test('跳过中途未合成的项目，拿到最近成片，跨三代提示投稿和队列记录',()=>{
  const a=make(1),b=make(2),c=make(3);
  const gap=state(c,{project:b.project},a);
  assert.equal(studioVersions(gap).get('d3').original,'d1');
  assert.equal(studioVersions(gap).get('d1').next,'d3');
  const all=state(c,b,a);
  assert.equal(studioVersions(all).get('d3').original,'d2');
  const queue=studioVersions(all,new Map([['d1',{}]]));
  assert.equal(queue.get('d3').linked,true);
  assert.equal(queue.get('d1').linked,false);
  assert.match(queue.get('d3').notice,/队列或投稿/);
  assert.ok(studioVersions({...all,metrics:[{draftId:'d1',platformWorkId:'1'}]}).get('d3').linked);
  assert.equal(studioVersions({...all,metrics:[{account:'B',draftId:'d1',platformWorkId:'1'}]}).get('d3').linked,false);
  a.draft.status='待核实';
  assert.equal(studioVersions(all).get('d3').linked,true);
});

test('并行修订不猜后续版本，同一项目按成片时间关联，同时间多份草稿不猜文案',()=>{
  const a=make(1),b=make(2),c=make(3,1);
  const forks=studioVersions(state(a,b,c));
  assert.match(forks.get('d1').notice,/多份/);
  assert.equal(forks.get('d1').next,undefined);
  assert.equal(forks.get('d3').original,'d1');
  const reshoot=state(a,{movie:b.movie,draft:b.draft},{movie:c.movie,draft:c.draft});
  for (const movie of [b.movie,c.movie]) movie.editVerification.projectId='v1';
  assert.equal(studioVersions(reshoot).get('d2').next,'d3');
  assert.equal(studioVersions(reshoot).get('d3').original,'d2');
  b.movie.createdAt=a.movie.createdAt;
  assert.equal(studioVersions(reshoot).get('d3').original,undefined);
  assert.match(studioVersions(reshoot).get('d2').notice,/多份/);
});

test('同名项目、跨工作区、不一致的素材标识和区间、循环引用均不能建立关系',()=>{
  for (const change of [p=>delete p.project.revisionOf,p=>p.project.motionReference.videoStartUs=0,
    p=>p.project.shots[0].motion.endFrame--,p=>p.project.shots[0].motion.sha256='b'.repeat(64),
    p=>p.project.account='B',p=>p.draft.account='B',p=>p.movie.account='B',
    p=>p.draft.localVideo.sha256='d'.repeat(64),p=>p.movie.sourceMediaTaskId='wrong',p=>p.draft.asset='elsewhere.mp4']) {
    const a=make(1),b=make(2);
    change(b);
    const versions=studioVersions(state(a,b));
    assert.equal(versions.get('d2')?.original,undefined);
    assert.equal(versions.get('d1')?.next,undefined);
  }
  const loop=state(make(1,3),make(2),make(3));
  assert.equal(revisionTree(loop.videos).parents.size,0);
  for (const info of studioVersions(loop).values()) assert.ok(!info.next && !info.original);
  const a=make(1),b=make(2);
  assert.equal(revisionTree([a.project,a.project,b.project]).parents.size,0);
});

test('只接续待处理的修订项目，原项目有新修改或没保存时保留入口',()=>{
  const a=make(1),b=make(2);
  a.project.shots[0].reviewStatus=b.project.shots[0].reviewStatus='rejected';
  const current=state(a,{project:b.project});
  assert.deepEqual(studioResume(current).map(r=>r.id),['v2']);
  assert.equal(studioVersions(current).get('d1').projectId,'v2');
  assert.deepEqual(studioResume(current,a.project).map(r=>r.id),['v1','v2']);
  a.project.updatedAt=day(3);
  assert.deepEqual(studioResume(current).map(r=>r.id),['v1','v2']);
});

test('已入队的旧版在审批页可见后续版本提醒，页面只带入未改动的文字并转义内容',()=>{
  const a=make(1),b=make(2);
  const index=publicationIndex('tmp',state(a,b),{runs:[]});
  const item={sourceDraftId:a.draft.id,title:a.draft.pubTitle,caption:'',status:'pending',
    localDraftSha256:a.draft.localVideo.sha256};
  const review=index.draftReview(item,item.localDraftSha256,[item]);
  assert.match(review.notice,/后续成片/);
  assert.deepEqual(Object.keys(review),['notice']);
  assert.equal(index.draftReview({...item,status:'approved'},item.localDraftSha256,[item]),undefined);
  assert.equal(index.draftReview(item,'a'.repeat(64),[item]),undefined);
  assert.doesNotMatch(reviewCopyMarkup(review),/data-load-copy/);
  const both={title:'<标题>',caption:''};
  assert.deepEqual(reviewFields(both,{title:'旧',caption:'旧'},{title:'旧',caption:'手写'}),
    {available:['title'],protectedFields:['caption']});
  const html=reviewCopyMarkup(both);
  assert.match(html,/&lt;标题&gt;/);
  assert.match(html,/已清空/);
  assert.doesNotMatch(html,/<标题>/);
});

test('上一版只能带来同平台且未手写的文字，素材、封面、排期、声明、回执和商品不转移',()=>{
  const a=make(1),b=make(2);
  const info=studioVersions(state(a,b)).get('d2');
  const prior={...a.draft,pubTitle:'猫猫',caption:'看这一步',topics:['伸爪','#小猫'],ck1:true,
    status:'已发布',publishedAt:day(1),localCovers:[{}],publishTime:day(1),contentDeclaration:'external-source'};
  assert.deepEqual(revisionCopy(b.draft,info,prior),{pubTitle:'猫猫',caption:'看这一步',hashtags:'#伸爪 #小猫'});
  assert.deepEqual(revisionCopy({...b.draft,pubTitle:'改过',caption:'我的文案',hashtags:'#我的'},info,prior),{});
  for (const patch of [{platform:'bilibili'},{sourceProductId:'id'},{handoffManifestId:'id'},{format:'图文'}]) {
    assert.deepEqual(revisionCopy(b.draft,info,{...prior,...patch}),{});
    assert.deepEqual(revisionCopy({...b.draft,...patch},info,prior),{});
  }
  assert.deepEqual(revisionCopy(b.draft,{...info,original:'gone'},prior),{});
});
