import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AutomationService } from '../server/automation-service.mjs';
import { AutopilotService } from '../server/autopilot-service.mjs';
import { GrowthAdvisor } from '../server/growth-advisor.mjs';
import { createOriginalPosts } from '../server/original-posts.mjs';
import { TodayDesk } from '../server/today-desk.mjs';
import { desk, video } from './coast-desk.fixture.mjs';

const start=Date.parse('2026-12-15T23:59:00+08:00');
const input=({account,day,choices,queueRevision},action,id=choices[0].id)=>({
  account,day,id,action,...(action==='queue'?{queueRevision}:{})
});

// Real isolated work, original, review and queue stores. Only the synthetic
// renderer writes media. No scheduler starts and even a caught external call fails.
async function setup(t){
  const clock={time:start},now=()=>clock.time;
  const outside=t.mock.fn(()=>assert.fail('No remote requests, approvals or publication'));
  t.mock.method(globalThis,'fetch',outside);
  const f=await desk(t,{now,feed:outside,inspect:outside,renderer:outside});
  const {root,ap,workspace,first,dir}=f;
  const originals=ap.originals=createOriginalPosts({runtimeDir:root,now});
  const automation=ap.automation=new AutomationService(root);
  automation.publisher={publish:outside};
  automation.approve=outside;
  const queue=automation.store,folder=join(root,'pending-media');
  await mkdir(folder);
  await queue.update(s=>{s.config.folder=folder;});
  t.after(()=>{
    automation.stop();
    assert.equal(outside.mock.callCount(),0);
  });
  const connect=service=>{
    service.advisor=new GrowthAdvisor(root,{autopilot:service,now,brain:outside,collect:outside});
    return new TodayDesk(service);
  };
  const today=connect(ap);
  await ap.configure({mode:'rules',format:'post'},(await ap.snapshot()).revision);
  const restart=async()=>{
    const fresh=new AutopilotService(root,{workspace,automation,originals,now,plan:ap.plan,brain:outside,feed:outside});
    try{return await connect(fresh).view();}
    finally{await fresh.stop();}
  };
  const post=async subject=>{
    ap.brain=async()=>({title:subject,caption:subject+'，你注意到了吗？',method:'rules',
      hook:'看看窗台。',beats:['推开窗户','走到窗边','看见猫咪'],cta:'看到了吗？',tags:['日常']});
    ap.render=async({runId})=>{
      await mkdir(dir(runId),{recursive:true});
      await copyFile(join(dir(first.id),'poster.png'),join(dir(runId),'poster.png'));
    };
    const result=(await f.produce({subject})).runs[0];
    assert.equal(result.status,'review',result.error);
    return result.id;
  };
  const unchanged=async()=>{
    assert.equal((await ap.snapshot()).runs.find(r=>r.id===first.id).status,'review');
    assert.deepEqual((await workspace.read()).value.drafts,[]);
    assert.deepEqual((await originals.snapshot()).posts,[]);
    assert.deepEqual((await queue.read()).value.items,[]);
    assert.deepEqual(await readdir(folder),[]);
  };
  return {...f,clock,today,originals,queue,folder,post,restart,unchanged};
}

test('read-only shortlist keeps the ballot first and remembers a selected alternative until Beijing midnight',async t=>{
  const f=await setup(t);
  const second=await f.post('午后窗边的猫'),third=await f.post('雨天的脚印');
  const {today,queue,first,originals,workspace}=f;
  const view=await today.view();
  assert.equal(view.stage,'review');
  assert.equal(view.day,'2026-12-15');
  assert.equal(view.choices[0].id,first.id);
  assert.equal(view.choices[0].producedDay,view.day);
  assert.equal(view.choices[0].contentDeclaration,'ai-generated');
  assert.match(view.choices[0].reason,/投票|地图/);
  assert.deepEqual(new Set(view.choices.map(c=>c.id)),new Set([first.id,second,third]));
  assert.equal(view.choices.find(c=>c.id===second).canQueue,false);
  assert.deepEqual(await f.restart(),view);
  await assert.rejects(today.decide(input(view,'queue',second),view.revision),{status:409});
  await f.unchanged();
  const local=await today.decide(input(view,'draft',second),view.revision);
  assert.equal(local.stage,'saved');
  const receipt=await f.restart();
  assert.equal(receipt.stage,'done');
  assert.equal(receipt.done.id,second);
  assert.deepEqual(receipt.choices,[]);
  assert.deepEqual((await originals.snapshot()).posts.map(r=>r.key),['local_'+second]);
  assert.deepEqual((await workspace.read()).value.drafts,[]);
  assert.equal((await queue.read()).revision,view.queueRevision);
  await assert.rejects(today.decide(input(view,'draft'),receipt.revision),{status:409});
  f.clock.time+=60000;
  const tomorrow=await today.view();
  assert.equal(tomorrow.day,'2026-12-16');
  assert.equal(tomorrow.choices[0].producedDay,view.day);
  assert.equal(tomorrow.stage,'review');
  assert.deepEqual(tomorrow.choices.map(r=>r.id),[first.id,third]);
});

test('首页没有配置文件夹也能把本机成片送审，重启后可定位，原稿、声明和暂停状态保留', async t => {
  const {today,ap,queue,workspace,root,restart} = await setup(t);
  await queue.update(s => {s.config.folder='';});
  const before=await queue.read(), view=await today.view();
  assert.equal(view.choices[0].canQueue,true);
  assert.equal((await ap.snapshot()).queueReady,true);
  const result=await today.decide(input(view,'queue'),view.revision);
  assert.equal(result.stage,'pending',result.message);
  const {value:{items,config}}=await queue.read();
  assert.deepEqual(config,before.value.config);
  assert.equal(config.enabled,false);
  assert.equal(items.length,1);
  const [item]=items, [draft]=(await workspace.read()).value.drafts;
  assert.equal(item.sourceDraftId,draft.id);
  assert.equal(item.status,'pending');
  assert.equal(item.approval,null);
  assert.equal(item.contentDeclaration,'ai-generated');
  assert.equal(item.aiGenerated,true);
  assert.match(item.localDraftSha256,/^[a-f0-9]{64}$/);
  const preview=await ap.automation.preview(item.id);
  assert.equal(preview.directory,join(root,'automation','inbox'));
  assert.deepEqual(await readFile(preview.path),await readFile(draft.asset));
  assert.equal((await restart()).done.entryId,item.id);
  await assert.rejects(today.decide(input(view,'queue'),view.revision),{status:409});
});

test('首页遇到账号不符仍能收稿，不显示会失败的送审操作', async t => {
  const {today,ap,queue,unchanged}=await setup(t);
  await queue.update(s=>Object.assign(s.config,{folder:'',reviewSince:'2021-01-01',reviewWorkspace:'另一个工作区'}));
  const view=await today.view(), blocked=await ap.snapshot();
  assert.equal(blocked.queueReady,false);
  assert.match(blocked.queueIssue,/工作区/);
  assert.equal(view.choices[0].canQueue,false);
  assert.equal(view.queueRevision,'');
  await assert.rejects(today.decide({...input(view,'queue'),queueRevision:(await queue.read()).revision},view.revision),{status:409});
  await unchanged();
  assert.equal((await today.decide(input(view,'draft'),view.revision)).stage,'saved');
  assert.equal((await queue.read()).value.items.length,0);
});

test('a video saved as a local draft never changes the queue or approval state',async t=>{
  const {today,first,workspace,originals,queue,folder}=await setup(t);
  const before=await queue.read(),view=await today.view();
  const saved=await today.decide(input(view,'draft'),view.revision);
  assert.equal(saved.stage,'saved');
  assert.equal((await originals.snapshot()).posts.length,1);
  const drafts=(await workspace.read()).value.drafts;
  assert.equal(drafts.length,1);
  assert.equal(drafts[0].sourceEditionId,first.id);
  assert.equal(drafts[0].status,'待检查');
  const receipt=await today.view();
  assert.equal(receipt.done.draftId,drafts[0].id);
  assert.equal(receipt.done.entryId,'');
  assert.deepEqual(await queue.read(),before);
  assert.deepEqual(await readdir(folder),[]);
});

test('two concurrent explicit requests enqueue one verified pending copy with no approval or schedule',async t=>{
  const {today,workspace,queue,restart}=await setup(t);
  const before=await queue.read(),view=await today.view();
  const payload=input(view,'queue');
  const results=await Promise.allSettled([today.decide(payload,view.revision),today.decide(payload,view.revision)]);
  assert.deepEqual(results.filter(r=>r.status==='fulfilled').map(r=>r.value.stage),['pending']);
  assert.deepEqual(results.filter(r=>r.status==='rejected').map(r=>r.reason.status),[409]);
  const {value}=await queue.read();
  assert.deepEqual(value.config,before.value.config);
  assert.equal(value.items.length,1);
  const [entry]=value.items;
  const drafts=(await workspace.read()).value.drafts;
  assert.equal(drafts.length,1);
  assert.equal(entry.sourceDraftId,drafts[0].id);
  assert.equal(entry.status,'pending');
  assert.equal(entry.approval,null);
  assert.equal(entry.scheduledAt,'');
  assert.equal(entry.contentDeclaration,'ai-generated');
  assert.deepEqual(await readFile(entry.sourcePath),video);
  const receipt=await restart();
  assert.equal(receipt.done.entryId,entry.id);
  assert.equal(receipt.done.status,'pending');
  await assert.rejects(today.decide(payload,receipt.revision),{status:409});
  assert.equal((await queue.read()).value.items.length,1);
});

test('stale decisions, forbidden actions, wrong day, changed account or altered queue never collect',async t=>{
  const f=await setup(t);
  const {today,workspace,queue}=f;
  const view=await today.view(),payload=input(view,'draft');
  for(const patch of [{action:'approve'},{action:'publish'},{approval:true},{title:'改写'},{action:'queue'}]){
    await assert.rejects(today.decide({...payload,...patch},view.revision),{status:400});
  }
  await assert.rejects(today.decide(payload,'stale'),{status:409});
  await assert.rejects(today.decide({...payload,account:'其他空间'},view.revision),{status:409});
  await assert.rejects(today.decide(payload,view.revision,AbortSignal.abort()),{name:'AbortError'});
  await queue.update(s=>{s.config.folder='';});
  await assert.rejects(today.decide(input(view,'queue'),view.revision),{status:409});
  f.clock.time+=60000;
  await assert.rejects(today.decide(payload,view.revision),{status:409});
  f.clock.time=start;
  await workspace.update(w=>{w.account='其他空间';});
  assert.deepEqual((await today.view()).choices,[]);
  await assert.rejects(today.decide(payload,view.revision),{status:409});
  await f.unchanged();
});

test('queue changes during collection leave the local result intact without replay or delivery',async t=>{
  const {ap,today,workspace,queue,folder,restart}=await setup(t);
  const collect=ap.review.bind(ap);
  ap.review=async(...args)=>{
    const result=await collect(...args);
    await queue.update(s=>{s.config.dailyTime=s.config.dailyTime==='23:40'?'22:10':'23:40';});
    return result;
  };
  const view=await today.view(),payload=input(view,'queue');
  const result=await today.decide(payload,view.revision);
  assert.equal(result.stage,'check');
  const receipt=await restart();
  assert.equal(receipt.stage,'done');
  assert.equal(receipt.done.id,payload.id);
  assert.equal(receipt.done.entryId,'');
  await assert.rejects(today.decide(payload,receipt.revision),{status:409});
  assert.equal((await workspace.read()).value.drafts.length,1);
  assert.deepEqual((await queue.read()).value.items,[]);
  assert.deepEqual(await readdir(folder),[]);
});

test('media failure can return an uncertain collection and must not trigger a second attempt',async t=>{
  const {today,first,dir,workspace,queue,originals,restart}=await setup(t);
  const view=await today.view(),payload=input(view,'queue');
  await writeFile(join(dir(first.id),'video.mp4'),Buffer.concat([video,Buffer.from('changed')]));
  const result=await today.decide(payload,view.revision);
  assert.equal(result.stage,'uncertain');
  const receipt=await restart();
  assert.equal(receipt.stage,'uncertain');
  assert.equal(receipt.runId,first.id);
  await assert.rejects(today.decide(payload,receipt.revision),{status:409});
  assert.deepEqual((await originals.snapshot()).posts,[]);
  assert.deepEqual((await workspace.read()).value.drafts,[]);
  assert.equal((await queue.read()).revision,view.queueRevision);
});

test('revision produces a fresh review of the same vote, retaining comparison and never accepting on its own',async t=>{
  const {ap,today,first,renders,workspace,queue,restart}=await setup(t);
  const view=await today.view(),payload=input(view,'revise');
  const result=await today.decide(payload,view.revision);
  assert.equal(result.stage,'revising');
  assert.equal(result.method,'rules');
  await ap.inFlight?.done;
  const changed=await restart();
  assert.equal(changed.stage,'review');
  assert.equal(changed.choices.length,1);
  const [pick]=changed.choices;
  assert.equal(pick.id,result.id);
  assert.notEqual(pick.id,first.id);
  assert.equal(pick.edition,'rules');
  assert.deepEqual(pick.previous,{title:first.content.title,caption:first.content.caption});
  assert.ok(pick.caption.includes(first.content.cta));
  assert.deepEqual(renders,[first.id]);
  await assert.rejects(today.decide(payload,changed.revision),{status:409});
  assert.deepEqual((await workspace.read()).value.drafts,[]);
  assert.equal((await queue.read()).revision,view.queueRevision);
});

test('midnight during a revision proposal does not spend a new day on the old decision',async t=>{
  const f=await setup(t);
  const view=await f.today.view(),suggest=f.ap.editor.suggest.bind(f.ap.editor);
  f.ap.editor.suggest=async(...args)=>{
    const result=await suggest(...args);
    f.clock.time+=60000;
    return result;
  };
  await assert.rejects(f.today.decide(input(view,'revise'),view.revision),{status:409});
  assert.equal((await f.today.view()).revision,view.revision);
  await f.unchanged();
});

test('failed revision keeps the original visible for review and signals the failed attempt',async t=>{
  const f=await setup(t);
  const {today,first,dir,ap}=f;
  const view=await today.view();
  await writeFile(join(dir(first.id),'video.mp4'),Buffer.from('changed'));
  const result=await today.decide(input(view,'revise'),view.revision);
  await ap.inFlight?.done;
  const retry=await f.restart();
  assert.equal(retry.stage,'review');
  assert.equal(retry.failed,first.id);
  assert.deepEqual(retry.choices.map(r=>r.id),[first.id]);
  assert.equal((await ap.snapshot()).runs.find(r=>r.id===result.id).status,'failed');
  await f.unchanged();
});

test('a ballot conflict keeps the draft visible but prevents direct queue handoff',async t=>{
  const {today,ap,queue}=await setup(t);
  await ap.store.update(db=>{
    const c=db.runs[0].content;
    c.caption=c.caption.replace('A 雨夜山城   /   B 沙漠拉力','A 沙漠拉力   /   B 雨夜山城');
  });
  const v=await today.view();
  assert.match(v.choices[0].caution,/顺序/);
  assert.equal(v.choices[0].canQueue,false);
  await assert.rejects(today.decide({...input(v,'queue'),queueRevision:(await queue.read()).revision},v.revision),{status:409});
  assert.equal((await queue.read()).value.items.length,0);
  assert.equal((await ap.snapshot()).counts.review,1);
});

test('early collection of a revised edition completes its future review task without granting approval or blocking a new plan',async t=>{
  const {today,ap,queue}=await setup(t);
  const advisor=ap.advisor;
  const act=async data=>{
    const {account,revision}=await advisor.snapshot();
    return advisor.act({account,...data},revision);
  };
  const original=(await act({action:'plan',text:'安排明天的内容'})).plans[0];
  assert.equal(original.stage,'review');
  let view=await today.view();
  await today.decide(input(view,'revise'),view.revision);
  await ap.inFlight?.done;
  view=await today.view();
  const target=view.choices[0].id;
  assert.notEqual(target,original.runId);
  assert.equal((await today.decide(input(view,'draft'),view.revision)).stage,'saved');
  const next=await advisor.snapshot(),brief=await advisor.brief(view.account);
  assert.equal(next.plans[0].runStatus,'accepted');
  assert.equal(next.plans[0].runId,target);
  assert.equal(brief.pending,0);
  assert.equal(next.booking.next,'明天');
  assert.deepEqual(brief.booking,next.booking);
  const originalReceipt=(await advisor.store.read()).value.profiles[0].plans[0];
  assert.equal(originalReceipt.status,'review');
  assert.equal(originalReceipt.approvedAt,undefined);
  await assert.rejects(act({action:'approve',id:original.id}),{status:409});
  const planned=await act({action:'plan',text:'明天安排一期过弯技巧'});
  assert.equal(planned.plans[0].status,'review');
  assert.equal(planned.plans[0].date,original.date);
  assert.equal((await queue.read()).value.items.length,0);
});
