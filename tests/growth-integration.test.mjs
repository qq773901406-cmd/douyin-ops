import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { AutopilotService } from '../server/autopilot-service.mjs';
import { gameSeries } from '../server/growth-editor.mjs';
import { createOriginalPosts } from '../server/original-posts.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';

const morning = Date.parse('2026-12-15T01:00:00Z');
const series = {name:'晚间小事',promise:'每晚讲一个简单生活窍门',audience:'刚搬家的读者',topics:['收纳','做饭','阅读']};
const plan = {action:'plan',enabled:true,series,goal:300};
const png = Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),Buffer.alloc(40,1)]);
const mp4 = Buffer.concat([Buffer.from([0,0,0,24]),Buffer.from('ftypisom'),Buffer.alloc(40,2)]);
const copy = n => ({title:'晚饭后的故事'+n,caption:'下班后在窗边写下第'+n+'条生活笔记。',hook:'我从抽屉里拿出笔。',beats:['拿出纸','写下三个字','收好纸笔'],cta:'你喜欢用什么笔？',tags:['生活'],method:'model',model:'mock'});

async function fixture(t,{readVotes}={}) {
  const temp=await realpath(tmpdir()), root=await mkdtemp(join(temp,'doufeng-growth-'));
  let clock=morning;
  const workspace=new JsonStore(join(root,'workspace.json'),{account:'测试空间',drafts:[],metrics:[],trash:[]});
  const calls={brain:[],render:[],publish:[]};
  const forbidden=async()=>{calls.publish.push(true);assert.fail('No queue or publish side effects allowed');};
  const options={
    workspace,originals:createOriginalPosts({runtimeDir:root,now:()=>clock}),now:()=>clock,
    automation:{store:{read:async()=>({value:{config:{},items:[]}})},importDraft:forbidden,publisher:{publish:forbidden}},
    plan:()=>({candidates:[{id:'custom',title:'已有选题'}],insights:[],sampleSize:0}),
    brain:async args=>{calls.brain.push(args);return copy(calls.brain.length);},
    render:async args=>{
      calls.render.push(args);
      const dir=join(root,'autopilot','media',args.runId);
      await mkdir(dir,{recursive:true});
      await writeFile(join(dir,'poster.png'),png);
      if(args.format==='both')await writeFile(join(dir,'video.mp4'),mp4);
    },
    feed:async()=>assert.fail('No network feeds in growth tests'),
  };
  const service=new AutopilotService(root,{...options,readVotes,renderRace:args=>options.render({...args,format:'both'})});
  t.after(async()=>{
    await service.stop();
    const actual=await realpath(root);
    assert.equal(dirname(actual),temp);assert.match(basename(actual),/^doufeng-growth-/);
    await rm(actual,{recursive:true,force:true});
    assert.deepEqual(calls.publish,[]);
  });
  const snapshot=()=>service.snapshot();
  const revision=async()=>(await snapshot()).revision;
  const growth=async input=>service.growth(input,await revision());
  const finish=async()=>{await service.inFlight?.done;return snapshot();};
  const produce=async(input={})=>{await service.run(input,await revision());return finish();};
  const accept=async id=>service.review({id,decision:'accept'},await revision());
  return {service,workspace,calls,snapshot,revision,growth,finish,produce,accept,setTime:time=>{clock=time;}};
}

test('growth configuration preserves the existing schedule, rejects stale input and isolates account settings',async t=>{
  const f=await fixture(t);
  const configured=await f.service.configure({time:'16:45',brief:'保留原有创作要求',format:'post'},await f.revision());
  const enabled=await f.service.enable(configured.revision);
  const first=await f.growth(plan);
  assert.deepEqual(first.config,enabled.config);
  assert.deepEqual(first.growth.series,series);
  assert.equal(first.growth.goal,300);assert.equal(first.growth.upcoming.length,6);
  assert.equal(first.growth.enabled,true);assert.equal(first.growth.index,0);
  await assert.rejects(f.service.growth({...plan,goal:200},enabled.revision),{status:409});
  for(const input of [{...plan,enabled:1},{...plan,goal:0},{...plan,publish:true},{...plan,series:{...series,topics:['一','二','一']}}]){
    await assert.rejects(f.growth(input),{status:400});
  }
  const paused=await f.growth({...plan,enabled:false});
  assert.deepEqual(paused.config,enabled.config);assert.equal(paused.growth.enabled,false);
  await f.workspace.update(state=>{state.account='新空间';});
  const changed=await f.snapshot();
  assert.equal(changed.growth.configured,false);assert.equal(changed.growth.goal,null);
  assert.equal(changed.scheduler.due,false);
});

test('manual series replacement preserves original media on failure and supersedes only after successful render',async t=>{
  const f=await fixture(t);
  const original=(await f.produce({subject:'独立选题'})).runs[0];
  const render=f.service.render;
  f.service.render=async()=>{throw new Error('测试编码中断');};
  const input={series:true,replaceId:original.id};
  const failed=await f.produce(input);
  assert.equal(failed.runs[0].status,'failed');assert.equal(failed.growth.index,0);
  assert.equal(failed.runs[1].status,'review');assert.equal(failed.runs[1].supersededBy,undefined);
  assert.deepEqual((await f.service.media(original.id,'poster')).bytes,png);
  f.service.render=render;
  const replaced=await f.produce(input), current=replaced.runs[0];
  assert.equal(current.status,'review',current.error);assert.equal(current.episode.episode,1);
  assert.equal(replaced.counts.review,1);assert.equal(replaced.runs[1].status,'failed');
  assert.equal(replaced.runs[2].supersededBy,current.id);
  assert.equal(replaced.growth.index,1);assert.equal(replaced.growth.enabled,false);
  assert.deepEqual((await f.service.media(original.id,'poster')).bytes,png);
  await assert.rejects(f.produce(input),{status:409});
  await assert.rejects(f.produce({series:true,replaceId:current.id}),{status:409});
  await assert.rejects(f.produce({replaceId:current.id}),{status:400});
});

test('daily generation takes the next series installment once, manual topic overrides keep their own direction',async t=>{
  const f=await fixture(t);
  const profile=await f.growth(plan);
  await f.service.enable(profile.revision);
  f.setTime(morning-1);await f.service.tick();assert.equal(f.calls.brain.length,0);
  f.setTime(morning);await f.service.tick();
  const first=await f.finish(), row=first.runs[0];
  assert.equal(row.trigger,'daily');assert.equal(row.status,'review',row.error);
  assert.deepEqual(row.episode,profile.growth.upcoming[0]);
  assert.equal(first.growth.upcoming[0].title,row.episode.nextTitle);
  assert.equal(row.content.series.name,series.name);
  assert(row.content.caption.includes(row.episode.nextTitle));
  assert.equal(f.calls.brain[0].config.audience,series.audience);
  assert(f.calls.brain[0].config.brief.includes(series.promise));
  await f.service.tick();assert.equal(f.calls.brain.length,1);
  const custom=await f.produce({topicId:'custom'});
  assert.equal(custom.runs[0].topic.title,'已有选题');assert.equal(custom.runs[0].episode,undefined);
  const independent=await f.produce({subject:'手动主题'});
  assert.equal(independent.runs[0].topic.title,'手动主题');assert.equal(independent.runs[0].episode,undefined);
  assert.equal(independent.growth.index,1);
  await assert.rejects(f.produce({series:true,subject:'冲突'}),{status:400});
  f.setTime(morning+86400000);await f.service.tick();
  assert.equal((await f.finish()).runs.length,3);
});

test('direct edit preserves the episode, variant and preview without re-inference or advancing the series',async t=>{
  const f=await fixture(t);await f.growth(plan);
  const row=(await f.produce()).runs[0];
  const {title,hook,beats,cta,tags}=row.content;
  const result=await f.produce({editId:row.id,edit:{title,caption:'直接编辑新的正文。',hook,beats,cta,tags}});
  assert.equal(result.runs[0].status,'review',result.runs[0].error);
  assert.deepEqual(result.runs[0].episode,row.episode);
  assert.deepEqual(result.runs[0].content.series,row.content.series);
  assert.equal(result.growth.index,1);assert.equal(result.counts.review,1);
  assert.equal(f.calls.brain.length,1);assert.equal(f.calls.render.length,2);
});

test('weekly account overview stays separate from attributable follows and handles signed net and edits',async t=>{
  const f=await fixture(t);
  const week={action:'week',end:'2026-12-14',plays:2000,visits:42,net:-3,shares:7};
  const w=(await f.growth(week)).growth;
  assert.equal(w.weekly.start,'2026-12-08');
  assert.equal(w.weekly.rate,2.1);assert.equal(w.weekly.net,-3);
  assert.equal(w.weekly.likes,null);assert.equal(w.metrics.followers,null);
  assert.equal(w.account.latest,null);
  await f.growth({...week,end:'2026-12-07',net:4});
  const next=(await f.growth({...week,net:0})).growth;
  assert.equal(next.weeks.length,2);assert.equal(next.weekly.previousNet,4);assert.equal(next.weekly.net,0);
  assert.match(next.weekly.advice,/净增/);
  for(const values of [{end:'2026-12-15'},{end:'2026-11-31'},{net:null},{visits:-1},{shares:'2'},{net:0.1}]){
    await assert.rejects(f.growth({...week,...values}),{status:400});
  }
  await f.workspace.update(s=>{s.account='另一账号';});
  assert.equal((await f.snapshot()).growth.weekly,null);
});

test('scripted arcade episode uses the assigned opening and its own art without claiming inference',async t=>{
  const f=await fixture(t);
  const before=await f.growth({...plan,series:gameSeries});
  assert.equal(before.growth.openings.length,2);
  const first=await f.produce({series:true}), run=first.runs[0];
  assert.equal(run.status,'review',run.error);
  assert.equal(run.content.method,'rules');assert.equal(f.calls.brain.length,0);
  assert.doesNotMatch(run.content.notice,/未能生成|失败/);
  assert.equal(run.content.hook,before.growth.openings[0].hook);
  assert.equal(run.content.series.name,gameSeries.name);
  assert.equal(run.content.series.nextTitle,first.growth.upcoming[0].title);
  assert.equal(first.growth.weekly,null);assert.equal(first.growth.metrics.paired,0);
});

test('shelving preserves media, releases backlog and can be undone only by its own workspace',async t=>{
  const f=await fixture(t);
  const row=(await f.produce({subject:'临时演示'})).runs[0];
  await f.produce({subject:'保留一'});await f.produce({subject:'保留二'});
  await f.service.enable(await f.revision());
  const decide=async decision=>f.service.review({id:row.id,decision},await f.revision());
  assert.match((await f.snapshot()).scheduler.reason,/积压/);
  const shelved=await decide('shelve');
  assert.equal(shelved.counts.review,2);assert.equal(shelved.scheduler.due,true);
  assert.deepEqual((await f.service.media(row.id,'poster')).bytes,png);
  await assert.rejects(f.accept(row.id),{status:409});
  await f.workspace.update(s=>{s.account='其他工作区';});
  await assert.rejects(decide('restore'),{status:409});
  await f.workspace.update(s=>{s.account='测试空间';});
  assert.equal((await decide('restore')).counts.review,3);
});

test('account snapshots replace within a Beijing day and distinguish baseline net from the last daily change',async t=>{
  const f=await fixture(t), count=n=>f.growth({action:'count',count:n});
  for(const invalid of [-1,'300',3.2,null])await assert.rejects(count(invalid),{status:400});
  const beforeMidnight=Date.parse('2026-12-15T15:59:59.999Z');
  await count(90);f.setTime(beforeMidnight);
  const today=(await count(100)).growth.account;
  assert.equal(today.history.length,1);assert.equal(today.baseline.count,100);assert.equal(today.net,null);
  f.setTime(beforeMidnight+1);const tomorrow=(await count(106)).growth.account;
  assert.equal(tomorrow.change,6);assert.equal(tomorrow.latest.day,'2026-12-16');
  f.setTime(beforeMidnight+86400001);const next=(await count(104)).growth.account;
  assert.equal(next.net,4);assert.equal(next.change,-2);assert.equal(next.history.length,3);
  await f.workspace.update(s=>{s.account='另一个工作区';});
  assert.equal((await f.snapshot()).growth.account.latest,null);
});

test('only accepted same-account runs can bind results, including cumulative replacements and retraction',async t=>{
  const f=await fixture(t);
  await f.growth(plan);
  const first=(await f.produce()).runs[0], second=(await f.produce()).runs[0];
  const result={action:'result',runId:first.id,workId:'9100201001300123401',plays:200,followers:5};
  await assert.rejects(f.growth(result),{status:409});
  await f.accept(first.id);await f.accept(second.id);
  assert.equal((await f.workspace.read()).value.drafts[0].status,'待检查');
  for(const patch of [{workId:'1'},{workId:1234567890},{plays:1},{followers:-1},{plays:1.5}]){
    await assert.rejects(f.growth({...result,...patch}),{status:400});
  }
  const measured=await f.growth(result);
  assert.equal(measured.growth.metrics.variants[first.episode.variant].perK,25);
  assert.equal(measured.growth.account.latest,null);
  await assert.rejects(f.growth({...result,runId:second.id}),{status:409});
  await assert.rejects(f.growth({...result,workId:'900001'}),{status:409});
  const revised=await f.growth({...result,plays:300,followers:6});
  assert.equal(revised.growth.tracked.length,1);assert.equal(revised.growth.metrics.perK,20);
  f.setTime(morning+86400000);
  const later=await f.growth({...result,plays:400,followers:7});
  assert.equal(later.growth.tracked.length,2);assert.equal(later.growth.metrics.followers,7);
  const removed=await f.growth({action:'remove',runId:first.id,workId:result.workId});
  assert.deepEqual(removed.growth.tracked,[]);assert.equal(removed.growth.metrics.paired,0);
  await f.workspace.update(s=>{s.metrics=[{platformWorkId:result.workId,draftId:'other'}];});
  await assert.rejects(f.growth(result),{status:409});
  await f.workspace.update(s=>{s.account='其他工作区';s.metrics=[];});
  await assert.rejects(f.growth(result),{status:409});
});

test('offline CLI keeps the known count, sync checks the account before and after reading and binds future reads',async t=>{
  const f=await fixture(t), sync=()=>f.growth({action:'sync'});
  await f.growth({action:'count',count:53});
  const identity=openId=>({auth:{loggedIn:true,openId}});
  f.service.douyinOpen={status:async()=>identity('private-1'),followerCount:async()=>{throw Object.assign(new Error('offline'),{code:'CLI_FOLLOWER_OFFLINE'});}};
  const offline=await sync();
  assert.equal(offline.growth.sync.offline,true);assert.equal(offline.growth.account.latest.count,53);
  f.service.douyinOpen.followerCount=async()=>({count:55});
  const confirmed=await sync();
  assert.equal(confirmed.growth.sync.offline,false);
  assert.equal(confirmed.growth.account.latest.source,'cli');
  assert.equal(confirmed.growth.account.latest.count,55);assert(!JSON.stringify(confirmed).includes('private-1'));
  let reads=0;
  f.service.douyinOpen.status=async()=>identity(++reads===1?'private-1':'private-2');
  await assert.rejects(sync(),{status:409});
  f.service.douyinOpen.status=async()=>identity('private-2');
  await assert.rejects(sync(),{status:409});
  f.service.douyinOpen.status=async()=>({auth:{loggedIn:false}});
  await assert.rejects(sync(),{status:409});
  assert.deepEqual((await f.snapshot()).growth.account,confirmed.growth.account);
});

test('sync rejects a stale revision before consulting CLI and ignores an account switch during a count read',async t=>{
  const f=await fixture(t);
  let calls=0;
  f.service.douyinOpen={
    status:async()=>{calls++;return {auth:{loggedIn:true,openId:'operator'}};},
    followerCount:async()=>{
      await f.workspace.update(wb=>{wb.account='已切换';});
      return {count:999};
    }
  };
  const stale=await f.revision();
  await f.growth({action:'count',count:9});
  await assert.rejects(f.service.growth({action:'sync'},stale),{status:409});
  assert.equal(calls,0);
  await assert.rejects(f.growth({action:'sync'}),{status:409});
  assert.equal((await f.snapshot()).growth.account.latest,null);
  await f.workspace.update(wb=>{wb.account='测试空间';});
  assert.equal((await f.snapshot()).growth.account.latest.count,9);
});

test('same-series evidence changes upcoming openings but leaves a comparison slot and resets on a different series',async t=>{
  const f=await fixture(t);
  await f.growth(plan);
  for(let n=0;n<6;n++){
    const row=(await f.produce()).runs[0];
    assert.equal(row.status,'review',row.error);
    await f.accept(row.id);
    const view=await f.growth({action:'result',runId:row.id,workId:String(123456+n),plays:1000,followers:row.episode.variant==='B'?16:2});
    if(n<5)assert.equal(view.growth.metrics.preferredVariant,'');
  }
  const growth=(await f.snapshot()).growth;
  assert.equal(growth.metrics.preferredVariant,'B');
  assert.equal(growth.upcoming.slice(0,4).filter(episode=>episode.variant==='B').length,3);
  assert.equal(growth.account.latest,null);
  const changed=await f.growth({...plan,series:{...series,name:'全新选题实验'}});
  assert.equal(changed.growth.metrics.preferredVariant,'');
  assert.equal(changed.growth.metrics.variants.B.works,0);
  assert.equal(changed.growth.metrics.paired,6);
  assert.equal(changed.growth.index,0);
});

test('coast season: a published ID, complete author votes and explicit close are required at every step',async t=>{
  let counts=[0,0],complete=true,owner='owner',checks=0,offline=false,wrong=false;
  const f=await fixture(t,{readVotes:async(_cli,{options})=>{
    checks++;
    if(offline)throw Error('transient');
    return {title:wrong?'其他作品':'落日海岸 '+options.join('还是'),counts,complete,total:counts[0]+counts[1],
      owner,duplicates:0,ignored:0,checkedAt:new Date(morning).toISOString()};
  }});
  await f.service.enable(await f.revision());
  const initial=await f.growth({action:'coast-start'});
  assert.equal(initial.growth.coast.stage,'ready');
  let s=await f.produce();
  const id=s.growth.coast.runId;
  assert.equal(s.growth.coast.stage,'review');
  assert.equal(s.runs[0].format,'both');
  assert.equal(s.runs[0].episode.variant,'poll');
  assert.equal(s.scheduler.due,false);
  await assert.rejects(f.produce(),{status:409});
  const bind={action:'coast-bind',runId:id,workId:'7210000000000000100'};
  const sync={action:'coast-sync',runId:id};
  const close={action:'coast-close',runId:id};
  await assert.rejects(f.growth(bind),{status:409});
  assert.equal(checks,0);
  await f.accept(id);
  wrong=true;
  await assert.rejects(f.growth(bind),{status:409});
  wrong=false;
  const v=(await f.growth(bind)).growth.coast;
  assert.equal(v.canClose,false);assert.equal(v.stage,'voting');
  await assert.rejects(f.growth(close),{status:409});
  counts=[2,2];await f.growth(sync);
  await assert.rejects(f.growth(close),{status:409});
  counts=[3,2];complete=false;
  await f.growth(sync);await assert.rejects(f.growth(close),{status:409});
  const tally=(await f.service.home()).coast;
  assert.deepEqual(tally.counts,[3,2]);
  assert.deepEqual(tally.options,['雨夜山城','沙漠拉力']);
  assert.equal(tally.complete,false);
  assert.equal(tally.canClose,false);
  assert.equal(tally.leader,'');
  for(const field of ['workId','owner','comments','authors'])assert(!Object.hasOwn(tally,field));
  complete=true;await f.growth(sync);
  counts=[2,4];
  await assert.rejects(f.growth(close),{status:409});
  assert.equal((await f.snapshot()).growth.coast.leader,'沙漠拉力');
  owner='other';
  await assert.rejects(f.growth(close),{status:409});
  assert.equal((await f.snapshot()).growth.coast.canClose,false);
  owner='owner';offline=true;f.setTime(morning+86400000);
  const before=checks;
  await f.service.tick();await f.service.tick();
  assert.equal(checks,before+1);
  assert.equal((await f.snapshot()).growth.coast.stage,'voting');
  offline=false;
  await f.growth(sync);
  const oldRev=await f.revision();
  s=await f.growth(close);
  await assert.rejects(f.service.growth(close,oldRev),{status:409});
  assert.equal(s.growth.coast.episode,2);assert.equal(s.growth.coast.setup.map,'desert');
  await f.service.tick();
  s=await f.finish();
  assert.equal(s.growth.coast.stage,'review');
  assert.match(s.runs[0].content.caption,/沙漠拉力 4 票/);
  assert.equal(s.runs[0].trigger,'daily');
  for(const episode of [2,3]){
    const runId=s.growth.coast.runId;
    assert.equal(s.runs[0].episode.episode,episode);
    await f.accept(runId);
    await assert.rejects(f.growth({...bind,runId}),{status:409});
    counts=episode===2?[1,0]:[0,1];
    await f.growth({...bind,runId,workId:'721000000000000010'+episode});
    await f.growth({...close,runId});
    s=await f.produce();
  }
  assert.deepEqual(s.runs[0].episode.coast.setup,{map:'desert',car:'rally',mode:'drift'});
  assert.equal(s.runs[0].episode.episode,4);
  s=await f.accept(s.runs[0].id);
  assert.equal(s.growth.coast.stage,'finished');
  assert.equal(s.growth.coast.history.length,3);
  assert.equal(s.counts.accepted,4);
  assert.equal(s.runs.length,4);
  assert.equal(f.calls.brain.length,0);
  await assert.rejects(f.produce(),{status:409});
  await f.growth(plan);
  assert.equal((await f.snapshot()).growth.coast.selected,false);
  assert.equal((await f.growth({action:'coast-start'})).growth.coast.stage,'finished');
});
test('coast shelve, restore and revision handling keep the same episode and block unrelated ID changes',async t=>{
  const f=await fixture(t,{readVotes:async(_cli,{options})=>({title:'落日海岸'+options.join(' '),owner:'me',total:1,counts:[1,0],complete:true})});
  await f.growth({action:'coast-start'});
  const r=(await f.produce()).runs[0];
  await f.service.review({id:r.id,decision:'shelve'},await f.revision());
  await assert.rejects(f.produce(),{status:409});
  await f.service.review({id:r.id,decision:'restore'},await f.revision());
  await f.service.review({id:r.id,decision:'reject'},await f.revision());
  const retry=(await f.produce({retryId:r.id})).runs[0];
  assert.equal(retry.status,'review');assert.equal(retry.episode.episode,1);
  await f.accept(retry.id);
  await f.growth({action:'coast-bind',runId:retry.id,workId:'7211111111111111111'});
  await assert.rejects(f.growth({action:'result',runId:retry.id,workId:'7222222222222222222',plays:8,followers:1}),{status:409});
  await assert.rejects(f.growth({action:'coast-unbind',runId:r.id}),{status:409});
  const unbound=await f.growth({action:'coast-unbind',runId:retry.id});
  assert.equal(unbound.growth.coast.stage,'bind');
  assert.equal(unbound.growth.coast.canClose,false);
  assert.equal(unbound.growth.coast.total,0);
});
