import assert from 'node:assert/strict';
import test from 'node:test';
import { changedChecks, editDraft, indexDraftQueue, plannerRows, saveDraft } from '../public/planner-model.js';
import { publicationEvidence, publicationRecorded } from '../shared/publish-target.mjs';

test('仅清除被改动字段涉及的检查项，保留阶段和其他已核对项',()=>{
  const prev=editDraft(base);
  const checks=change=>changedChecks(prev,{...prev,...change});
  assert.deepEqual(checks({status:'可发布',ck3:true}),[]);
  assert.deepEqual(checks({scheduledAt:'2026-02-02T07:15'}),['ck3']);
  for(const field of ['pubTitle','caption','hashtags']) assert.deepEqual(checks({[field]:'新内容'}),['ck2']);
  assert.deepEqual(checks({cover:'另一张封面'}),['ck1','ck2']);
  assert.deepEqual(checks({platform:'bilibili'}),['ck1','ck2','ck3']);
  assert.deepEqual(checks({format:'图文'}),['ck1','ck2','ck3']);
  assert.deepEqual(checks({asset:'另一部视频'}),['ck1','ck2','ck3']);
});

const now = '2026-01-01T11:00:00.000Z';
const base = { id:'one', pubTitle:'双猫', format:'视频', asset:'cats.mp4', status:'待检查',
  caption:'举爪', hashtags:'宠物', scheduledAt:'2026-02-02T00:30:32.123Z', platform:'douyin' };
const revise = (current, patch, options) => saveDraft({
  current, values: { ...editDraft(current), ...patch }, now, id:current.id, ...options
});

test('手动更改阶段和删除链接保留原记录与精确计划时间，不推断平台审核通过', () => {
  const marked = revise(base, { status:'已发布', publishedUrl:'https://example.com/demo' });
  assert.equal(marked.publishedAt, now);
  const later = revise(marked, { status:'待检查', publishedUrl:'' }, { now:'2026-02-01T11:00:00.000Z' });
  assert.equal(later.publishedAt, now);
  assert.equal(later.scheduledAt, base.scheduledAt);
  assert.equal(later.priorPublishedUrl, marked.publishedUrl);
  assert.equal(publicationEvidence(later), 'manual');
  assert.equal(publicationRecorded(revise(later, { caption:'改文案' })), true);
  assert.equal(later.platformReview, undefined);
  assert.equal(revise(later, { status:'已发布' }, { now:'2026-03-01T00:00:00.000Z' }).publishedAt, now);
  assert.equal(publicationRecorded(base), false);
});

test('仅有链接、旧版已发布标记或提交状态的历史草稿重新保存也不会重新入队', () => {
  for (const status of ['submitted', 'submitting', 'uncertain', '发布中', 'platform-scheduled', 'unknown', '已提交待审核']) {
    const reopened = revise({ ...base, status }, { caption:'核对' });
    assert.equal(reopened.previousSubmission.status, status);
    assert.equal(publicationEvidence(reopened), 'submission');
    assert.equal(reopened.publishedAt, undefined);
  }
  const older = revise({ ...base, status:'已发布' }, { status:'待人工准备' });
  assert.equal(publicationEvidence(older), 'manual');
  assert.equal(older.publishedAt, undefined);
  assert.equal(publicationEvidence(revise({ ...base, publishedUrl:'https://example.com' }, { publishedUrl:'' })), 'manual');
  assert.equal(publicationEvidence({ ...base, submittedAt:now }), 'submission');
  assert.equal(publicationEvidence(base, new Set(['one'])), 'platform');
});

test('编辑页暂存值不能篡改平台字段，另存文案不会复制旧作品、排期、检查和生产记录', () => {
  const current = { ...base, platformWorkId:'123', platformReview:{state:'checking'}, platformTrackingRef:'queue:1',
    sourceEditionId:'one', sourceVideoId:'video', handoffManifestId:'old', aiGenerated:true,
    contentDeclaration:'ai-generated', generationReceipt:{ ref:'private' }, ck1:true, ck2:true, ck3:true };
  const before = structuredClone(current);
  const edited = revise(current, { platformWorkId:'other', platformReview:null, sourceEditionId:'', aiGenerated:false });
  assert.equal(edited.platformWorkId,'123');
  assert.deepEqual(edited.platformReview,current.platformReview);
  assert.equal(edited.sourceEditionId,current.sourceEditionId);
  assert.equal(edited.aiGenerated,true);
  const clone = revise(current, { status:'已发布' }, { asNew:true, id:'two' });
  assert.equal(clone.id,'two');
  assert.equal(clone.caption,current.caption);
  assert.equal(clone.contentDeclaration,'ai-generated');
  assert.equal(clone.aiGenerated,true);
  for (const key of ['platformWorkId','platformReview','platformTrackingRef','sourceEditionId','sourceVideoId',
    'handoffManifestId','generationReceipt']) assert.ok(!(key in clone), key);
  for (const key of ['asset','publishedUrl','ck1','ck2','ck3','scheduledAt']) assert.ok(!clone[key], key);
  assert.equal(publicationRecorded(clone),false);
  assert.deepEqual(current,before);
  assert.equal(revise(base, {}, { asNew:true, id:'two' }).asset, base.asset);
  assert.equal(revise(base, {}, { asNew:true, id:'two', metrics:[{draftId:'one',platformWorkId:'123'}] }).asset, '');
});

test('商品图文另存时保留图片顺序与来源，不共享图片列表', () => {
  const image = { ...base, format:'图文', asset:'p.jpg', sourceProductId:'p1', images:['p.jpg','b.jpg'] };
  const clone = revise(image, {}, { asNew:true, id:'two' });
  assert.equal(clone.sourceProductId,image.sourceProductId);
  assert.deepEqual(clone.images,image.images);
  assert.notEqual(clone.images,image.images);
});

test('平台回执、关联效果、制作归档与已送审视频不能被手填路径或切换平台挪用',()=>{
  for (const [current,opts] of [
    [{...base,status:'submitted'}],[{...base,platformWorkId:'real'}],
    [{...base,sourceMediaTaskId:'media'}],[{...base,sourceProductionId:'run'}],
    [base,{queued:true}],[base,{metrics:[{draftId:base.id,platform:'bilibili',platformWorkId:'work'}]}]
  ]) {
    for(const change of [{asset:'new.mov'},{platform:'bilibili'},{format:'图文'}]) {
      assert.throws(()=>revise(current,change,opts),/另存新草稿/);
      const clone=revise(current,change,{...opts,id:'copy',asNew:true});
      assert.equal(clone.asset,'');
      assert.equal(clone.sourceMediaTaskId,undefined);
      assert.equal(clone.platformWorkId,undefined);
    }
    assert.equal(revise(current,{caption:'仍可修改文案'},opts).caption,'仍可修改文案');
  }
  const fromProject={...base,sourceVideoId:'project'};
  assert.equal(revise(fromProject,{asset:'new.mp4'}).sourceVideoId,undefined);
  assert.equal(revise(fromProject,{caption:'同一条视频'}).sourceVideoId,'project');
  assert.equal(revise(fromProject,{platform:'bilibili'}).platform,'bilibili');
});

test('同一路径重新导入可补齐缺失的本机副本信息，已存在的哈希不能被暂存覆盖',()=>{
  const localVideo={path:base.asset,fileName:'旧文件.mp4',size:42,sha256:'1'.repeat(64)};
  assert.deepEqual(revise(base,{localVideo}).localVideo,localVideo);
  const values={localVideo:{...localVideo,sha256:'2'.repeat(64)}};
  assert.deepEqual(revise({...base,localVideo},values).localVideo,localVideo);
  assert.equal(revise({...base,platformWorkId:'record'},values).localVideo,undefined);
});

test('草稿队列状态区分平台回执、存档、停用排期和待核对，拒绝跨账号或含混的跳转', () => {
  const row = { id:'a12411ca-021b-43d9-99f0-a141a1d790b0', sourceDraftId:'one', status:'approved', scheduledAt:'2026-02-02T20:30:00Z' };
  const data = { ok:true, revision:'v1', account:'甲', enabled:false, items:[row] };
  assert.throws(() => indexDraftQueue(data,'乙'), /切回/);
  assert.throws(() => indexDraftQueue({...data,workspaceMismatch:true},'甲'), /切回/);
  const receipt = indexDraftQueue(data, '甲').get('one');
  assert.equal(receipt.page,'automation?record='+row.id);
  assert.match(receipt.label,/已批准.*北京时间 2026-02-03 04:30.*调度已暂停/);
  const lookup = patch => indexDraftQueue({...data,items:[{...row,...patch}]},'甲').get('one');
  assert.equal(lookup({status:'submitted'}).label,'已提交待审核');
  assert.equal(lookup({status:'pending',archived:true}).label,'已归档 · 待审批');
  assert.equal(lookup({status:'failed',needsReview:true}).label,'结果待核实');
  assert.equal(lookup({status:'failed',id:'../../elsewhere'}).page,'automation');
  assert.equal(indexDraftQueue({...data,items:[row,row]},'甲').get('one').page,'automation');
  assert.equal(revise(base, {}, { asNew:true, id:'two', queued:true }).asset,'');
});

test('草稿搜索覆盖文件名、话题和队列状态，本地日期过滤不误标已发布内容，兼容无效时间', () => {
  const data = { drafts:[base, { ...base, id:'two' }, { ...base, id:'linked' },
    { ...base, id:'bad-date', scheduledAt:'invalid' }, { ...base, id:'posted', publishedAt:now }],
    metrics:[{ draftId:'linked', platformWorkId:'123' }] };
  const queue = new Map([['two',{label:'已归档 · 待审批'}]]);
  const options = { queue, now:Date.parse('2026-06-01') };
  const rows = plannerRows(data, options);
  assert.equal(rows.length, 5);
  assert.equal(rows.at(-1).key,'');
  assert.deepEqual(rows.filter(item=>item.late).map(item=>item.draft.id), ['one']);
  assert.deepEqual(plannerRows(data,{...options,query:' CＡTS.mp4  宠物 已归档 '}).map(item=>item.draft.id), ['two']);
  assert.equal(plannerRows(data,{...options,day:rows[0].key}).length,1);
});

test('同内容原稿在发布计划中可定位，回收站仅显示提示，跨平台不混用回执',()=>{
  const d = {id:'fresh',asset:'new.mp4',scheduledAt:'2023-01-01',localVideo:{sha256:'a'.repeat(64)}};
  const old = {...d,id:'original',asset:'old.mp4',aiGenerated:true,status:'已发布'};
  const state = {drafts:[d,old], account:'creator'};
  const fresh = () => plannerRows(state).find(row=>row.draft.id===d.id);
  assert.equal(fresh().duplicate.id,old.id);
  assert.equal(fresh().evidence,'');
  assert.equal(fresh().late,false);
  state.trash = [{collection:'drafts',item:state.drafts.pop()}];
  assert.deepEqual(fresh().duplicate,{id:''});
  old.platform='bilibili';
  assert.equal(fresh().duplicate,null);
  assert.equal(fresh().requiredDeclaration,'ai-generated');
  assert.equal(fresh().late,true);
});
