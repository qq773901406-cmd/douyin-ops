import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { desk, video } from './coast-desk.fixture.mjs';
import { AutomationService } from '../server/automation-service.mjs';
import { createOriginalPosts } from '../server/original-posts.mjs';
import { publicationIndex } from '../server/edition-publication.mjs';
import { canEditPublication, creatorPackageRun, needsPublicationReview, shanghaiDay } from '../shared/automation-model.mjs';
import { mergeQueueRows, queueItems } from '../public/automation-queue.js';
import { buildPulse } from '../public/pulse-model.js';
import { seriesHandoff } from '../public/editorial-model.js';

async function queued(t, official=false) {
  const f=await desk(t), {ap,workspace,root,first}=f;
  const outside=t.mock.fn(()=>assert.fail('test must not contact any service'));
  t.mock.method(globalThis,'fetch',outside);
  ap.originals=createOriginalPosts({runtimeDir:root});
  const queue=ap.automation=new AutomationService(root);
  Object.assign(queue,{workspace,editions:ap.store,publisher:{publish:outside},openApi:{check:async()=>{},publish:outside}});
  t.after(()=>{queue.stop();assert.equal(outside.mock.callCount(),0);});
  const folder=join(root,'queue'), account=(await workspace.read()).value.account;
  await mkdir(folder);
  const route=official?{publishChannel:'openapi',openApiAccountKey:'a'.repeat(64),openApiWorkspace:account}:{browserId:'demo'};
  await queue.store.update(s=>{
    Object.assign(s.config,{folder,accountId:'demo',verifiedAt:new Date().toISOString(),
      reviewWorkspace:account,reviewSince:shanghaiDay(Date.now()-86400000)},route);
  });
  await ap.review({decision:'accept',id:first.id},(await ap.store.read()).revision);
  await ap.handoff({action:'queue',id:first.id},(await ap.store.read()).revision);
  const initial=await queue.snapshot(), [item]=initial.items;
  assert.ok(!item.sourceIssue);
  const bind=async () => ap.store.update(s=>{
    s.growth[0].coast.poll={workId:'735000000000000001',runId:first.id};
  });
  const approve=async (row=item) => {
    const snap=await queue.snapshot();
    await queue.approve(row.id,{reviewed:true,accountId:'demo',scheduledAt:snap.suggestedAt,
      title:row.title,caption:row.caption,...(official?{publishChannel:'openapi',accountKey:route.openApiAccountKey}:{})},
    snap.revision,true);
    return (await queue.snapshot()).items.find(i=>i.id===row.id);
  };
  const tick=async approved=>{
    await queue.store.update(s=>{s.config.enabled=true;});
    const clock=t.mock.method(Date,'now',()=>Date.parse(approved.scheduledAt)+50);
    try {await queue.tick();await queue.tick();}
    finally {clock.mock.restore();}
    return queue.snapshot();
  };
  return {...f,queue,bind,item,approve,tick,initial,account,folder};
}

test('a link created after handoff blocks the stale pending copy without rewriting the queue',async t=>{
  const {ap,queue,initial,item,workspace,approve,bind,account,first}=await queued(t,true);
  assert.equal(creatorPackageRun(item,initial.config),first.id);
  const before=await queue.store.read();
  await bind();
  const after=await queue.snapshot(), [row]=after.items;
  assert.match(row.sourceIssue,/作品关联/);
  assert.equal(row.status,'pending');
  assert.equal(canEditPublication(row),false);
  assert.equal(needsPublicationReview(row),false);
  assert.equal(creatorPackageRun(row,after.config),'');
  assert.deepEqual(queueItems(after.items,after.config,'review',''),[row]);
  const localDesk={account,runs:[{id:first.id,status:'accepted',draftId:row.sourceDraftId}],coast:{stage:'bind',runId:first.id,episode:1}};
  const handoff=seriesHandoff(localDesk,after);
  assert.equal(handoff.label,'核对原稿');
  assert.equal(handoff.previewRevision,undefined);
  const state=(await workspace.read()).value;
  const pulse=buildPulse({state,automation:after,posts:[],production:{runs:[]},operations:{runs:[]},autopilot:localDesk});
  assert.equal(pulse.counts.waiting,0);
  assert.equal(pulse.counts.blocked,1);
  assert.equal(pulse.counts.published,0);
  assert.equal(pulse.counts.scheduled,0);
  for(const action of [()=>queue.reviewAsset(item.id,initial.revision),()=>queue.edit(item.id,item,initial.revision),()=>approve()]){
    await assert.rejects(action(),e=>e.status===409 && /作品关联/.test(e.message));
  }
  assert.deepEqual(await queue.store.read(),before);
  const live={revision:initial.revision,reuseQueueRows:true};
  const blocked=mergeQueueRows(initial,{...live,sourceIssues:{[item.id]:row.sourceIssue}});
  assert.equal(blocked.items[0].sourceIssue,row.sourceIssue);
  assert.equal(item.sourceIssue,undefined);
  await ap.store.update(s=>{delete s.growth[0].coast.poll;});
  const restored=await queue.snapshot();
  assert.deepEqual(mergeQueueRows(blocked,live).items,restored.items);
  assert.equal(blocked.items[0].sourceIssue,row.sourceIssue);
  assert.equal(creatorPackageRun(restored.items[0],restored.config),first.id);
  assert.deepEqual(await queue.store.read(),before);
});

test('manual linkage during approval discards the uncommitted copy without issuing an approval',async t=>{
  const {queue,approve,bind}=await queued(t);
  const before=await queue.store.read();
  const original=queue.checkDailyProduction.bind(queue);
  t.mock.method(queue,'checkDailyProduction',async (...args)=>{await original(...args);await bind();});
  await assert.rejects(approve(),/作品关联/);
  assert.deepEqual(await queue.store.read(),before);
  assert.deepEqual(await readdir(queue.mediaDir),[]);
});

test('a rescan with different file name retains the association and AI declaration protections by content',async t=>{
  const {queue,initial,folder,bind,approve}=await queued(t);
  await writeFile(join(folder,'different-name.mp4'),video);
  await queue.scan(initial.revision);
  const snap=await queue.snapshot(), copy=snap.items.find(row=>!row.sourceDraftId);
  assert.ok(copy);
  await assert.rejects(queue.reviewAsset(copy.id,snap.revision),/AI 生成声明/);
  const preview=await queue.reviewAsset(copy.id,snap.revision,undefined,{suggestDeclaration:true});
  assert.equal(preview.requiredDeclaration,'ai-generated');
  assert.equal(preview.duplicate,false);
  await assert.rejects(approve(copy),/AI 生成声明/);
  await bind();
  await assert.rejects(queue.reviewAsset(copy.id,snap.revision),/作品关联/);
  await assert.rejects(queue.reviewAsset(copy.id,snap.revision,undefined,{suggestDeclaration:true}),/作品关联/);
  await assert.rejects(approve(copy),/作品关联/);
  assert.equal((await queue.store.read()).revision,snap.revision);
  assert.deepEqual(await readdir(queue.mediaDir),[]);
});

test('a manual link after approval blocks entry to the publisher and keeps the original approval',async t=>{
  const {queue,bind,approve,tick}=await queued(t);
  const approved=await approve();
  await bind();
  const projected=await queue.snapshot();
  assert.match(projected.items[0].sourceIssue,/作品关联/);
  const state=await tick(approved), row=state.items[0];
  assert.equal(row.status,'failed');
  assert.equal(row.submitStartedAt,undefined);
  assert.equal(row.browserUpload,undefined);
  assert.match(row.message,/作品关联/);
  assert.deepEqual(row.approval,approved.approval);
  assert.equal((await queue.store.read()).value.items[0].sourceIssue,undefined);
});

for (const stage of ['before-upload','before-submit']) {
  test('a new link '+stage+' prevents another transfer or submit and preserves existing upload evidence',async t=>{
    const {queue,approve,tick,bind}=await queued(t);
    const approved=await approve();
    let uploads=0,submits=0;
    queue.publisher.publish=async (row,hooks)=>{
      if (stage==='before-upload') await bind();
      await hooks.beforeUpload();
      ++uploads;
      await hooks.uploaded();
      await bind();
      await hooks.beforeSubmit();
      ++submits;
      return {};
    };
    const state=await tick(approved), row=state.items[0];
    assert.equal(submits,0);
    assert.equal(uploads,stage==='before-submit'?1:0);
    assert.equal(!!row.browserUpload?.uploadedAt,!!uploads);
    assert.equal(needsPublicationReview(row),!!uploads);
    assert.equal(row.submitStartedAt,undefined);
    assert.equal(row.status,'failed');
    assert.equal(state.config.enabled,false);
  });
}

test('OpenAPI stops before creation if a draft gets a work ID during upload, without losing videoId',async t=>{
  const {queue,workspace,root,approve,tick}=await queued(t,true);
  const asset=join(root,'ordinary.mp4'),draftId='ordinary';
  await writeFile(asset,'a different ordinary local video');
  await workspace.update(w=>{w.drafts.push({id:draftId,status:'待检查',asset});});
  const {id}=await queue.importDraft({asset,draftId,title:'本地非 AI 样本'},(await queue.snapshot()).revision);
  const item=(await queue.snapshot()).items.find(r=>r.id===id);
  const approved=await approve(item);
  let submits=0;
  queue.openApi.publish=async(row,hooks)=>{
    await hooks.beforeUpload();
    await hooks.uploaded({videoId:'local-receipt',logId:'local-id'});
    await workspace.update(w=>{w.metrics.push({draftId,platformWorkId:'12345678',platform:'douyin'});});
    await hooks.beforeSubmit();
    ++submits;
    return {};
  };
  const result=await tick(approved), observed=result.items.find(r=>r.id===id);
  assert.equal(submits,0);
  assert.equal(observed.submitStartedAt,undefined);
  assert.equal(observed.status,'uncertain');
  assert.equal(needsPublicationReview(observed),true);
  assert.equal(observed.openApiAttempts[0].videoId,'local-receipt');
  assert.equal(observed.openApiAttempts[0].uploadLogId,'local-id');
  assert.equal(observed.sourceIssue,undefined);
  assert.equal(result.config.enabled,false);
});

test('unreadable edition ledger fails closed for posting, with no secrets in projections',async t=>{
  const {queue,item,initial,approve}=await queued(t);
  queue.editions={read:async()=>{throw Error('private-path-here');}};
  const snapshot=await queue.snapshot();
  assert.match(snapshot.items[0].sourceIssue,/暂时无法核对/);
  assert.doesNotMatch(JSON.stringify(snapshot),/private-path-here/);
  await assert.rejects(queue.reviewAsset(item.id,initial.revision),/暂时无法核对/);
  await assert.rejects(approve(),/暂时无法核对/);
  assert.equal(snapshot.revision,(await queue.store.read()).revision);
});

test('the link index respects account and platform boundaries, even with equal bytes',()=>{
  const sha256='b'.repeat(64), runId='run', draftId='draft';
  const wb={account:'current',drafts:[{id:draftId}],metrics:[{draftId,platformWorkId:'12345678',platform:'bilibili'}]};
  const ledger={runs:[{id:runId,draftId,account:'other',checksums:{video:sha256}}]};
  assert.equal(publicationIndex('.',wb,ledger)({sourceDraftId:draftId},sha256),'');
  for (const profile of [{observations:[{runId,workId:'12345678'}]}, {coast:{poll:{runId}}}, {coast:{history:[{runId}]}}]) {
    ledger.growth=[profile];
    assert.equal(publicationIndex('.',wb,ledger)({},sha256),'');
    assert.match(publicationIndex('.',wb,ledger)({sourceDraftId:draftId},sha256),/作品关联/);
    ledger.runs[0].account='current';
    assert.match(publicationIndex('.',wb,ledger)({},sha256),/作品关联/);
    ledger.runs[0].account='other';
  }
});

test('local work links survive trash and renames without mixing accounts or crossing publishing platforms',()=>{
  const sha256='c'.repeat(64), asset='local.mp4', other='d'.repeat(64);
  const d={id:'d',asset,localVideo:{path:asset,sha256},platform:'douyin',format:'视频'};
  const wb={account:'A',drafts:[d],trash:[]};
  const inspect=(item={},sha=sha256)=>publicationIndex('.',wb,{runs:[]})(item,sha);
  assert.equal(inspect(),'');
  assert.match(inspect({sourceDraftId:d.id},other),/原稿/);
  d.platform='bilibili'; d.status='已发布';
  assert.equal(inspect(),'');
  assert.match(inspect({sourceDraftId:d.id}),/原稿/);
  d.aiGenerated=true;
  assert.match(inspect(),/AI 生成声明/);
  assert.equal(inspect({contentDeclaration:'ai-generated'}),'');
  d.account='B'; d.platform='douyin';
  assert.equal(inspect(),'');
  d.account='A';
  assert.match(inspect(),/作品关联/);
  d.asset='moved.mp4';
  assert.equal(inspect(),'');
  d.asset=asset; d.status='待检查'; d.aiGenerated=false;
  wb.trash.push({collection:'drafts',item:wb.drafts.pop()},
    {collection:'metrics',item:{draftId:'d',platform:'douyin',platformWorkId:'12345678'}});
  assert.match(inspect(),/作品关联/);
  wb.trash[1].item.platform='bilibili';
  assert.equal(inspect(),'');
  d.previousSubmission={};
  assert.match(inspect(),/作品关联/);
});

for (const requiredDeclaration of ['external-source','ai-generated']) {
  test('review of a renamed clip suggests '+requiredDeclaration+' without writing or silently approving',async t=>{
    const {queue,initial,folder,approve,workspace}=await queued(t);
    const bytes=Buffer.from('another clip'), sha256=createHash('sha256').update(bytes).digest('hex');
    const path=join(folder,'renamed.mp4');
    await writeFile(path,bytes);
    await workspace.update(w=>{
      w.trash.push({collection:'videos',item:{id:'orig',localVideo:{sha256},asset:'old.mp4',contentDeclaration:requiredDeclaration}});
    });
    await queue.scan(initial.revision);
    const snap=await queue.snapshot(), copy=snap.items.find(row=>!row.sourceDraftId);
    const before=await queue.store.read();
    assert.deepEqual(await queue.reviewAsset(copy.id,snap.revision,undefined,{suggestDeclaration:true}),
      {sha256,duplicate:false,requiredDeclaration});
    await assert.rejects(approve(copy),/声明/);
    await assert.rejects(queue.edit(copy.id,{title:copy.title,caption:copy.caption,
      contentDeclaration:requiredDeclaration==='ai-generated'?'external-source':'ai-generated'},snap.revision),/声明/);
    await assert.rejects(queue.edit(copy.id,{title:copy.title,caption:copy.caption,
      contentDeclaration:requiredDeclaration,expectedSha256:'a'.repeat(64)},snap.revision),/预览版本/);
    assert.deepEqual(await queue.store.read(),before);
    await queue.edit(copy.id,{title:copy.title,caption:copy.caption,contentDeclaration:requiredDeclaration},snap.revision);
    const approved=await approve(copy);
    assert.equal(approved.approval.contentDeclaration,requiredDeclaration);
    await workspace.update(w=>{
      w.drafts.push({id:'another',localVideo:{sha256},asset:'old.mp4',status:'已发布'});
    });
    assert.match((await queue.snapshot()).items.find(i=>i.id===copy.id).sourceIssue,/作品关联/);
  });
}
