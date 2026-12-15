import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { GrowthAdvisor } from '../server/growth-advisor.mjs';
import { buildChoices } from '../server/growth-decisions.mjs';
import { AutopilotService } from '../server/autopilot-service.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';

const day=86400000, due=Date.parse('2026-12-15T09:00:00+08:00'), iso=t=>new Date(t).toISOString();
const account='合成测试空间';
const demand={topic:'过弯技巧',count:3,workIds:['10234']};
const insightSamples=()=>Array.from({length:4},(_,i)=>({
  workId:String(10000+i),publishedAt:iso(due-(8-i)*day),observedAt:iso(due-(5-i)*day),
  title:i===3?'甩尾过弯':'参考练习 '+i,plays:1000,followers:i===3?14:3
}));

// Real scheduling, stores and review materialization, with no connection to
// the platform, model server, queue, browser, filesystem outside the fixture.
async function setup(t,{demands=[],works=[],model,enabled=true}={}){
  const base=await realpath(tmpdir()),root=await mkdtemp(join(base,'df-daily-strategy-'));
  const f={now:due,demands,works,topics:[],reads:0,attempts:0,external:[]};
  const now=()=>f.now;
  const workspace=new JsonStore(join(root,'state.json'),{account,drafts:[],trash:[],metrics:[]});
  const blocked=async()=>{f.external.push(1);assert.fail('unexpected external call');};
  const ap=new AutopilotService(root,{
    now,workspace,originals:{snapshot:async()=>({posts:[]}),importEdition:blocked},
    plan:({history})=>({insights:[],candidates:history.some(r=>r.topic?.id==='workspace')?[]:
      [{id:'workspace',title:'本地参考方向',url:'https://example.test/local',reason:'沿用可核对的研究材料'}]}),
    brain:async({topic})=>{
      f.topics.push(topic);
      return {title:'合成稿件',caption:topic.title+'的第 '+f.topics.length+' 次演示',beats:['选择','演示','对照'],
        hook:'先看转弯。',cta:'你想看哪一段？',tags:['演示'],method:'model'};
    },
    render:async({runId})=>{
      const dir=join(root,'autopilot','media',runId);
      await mkdir(dir,{recursive:true});
      await writeFile(join(dir,'poster.png'),Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),Buffer.alloc(48)]));
    },
    readVotes:blocked,feed:blocked,renderRace:blocked
  });
  const advisor=ap.advisor=new GrowthAdvisor(root,{autopilot:ap,now,
    collect:async()=>{f.reads++;return {owner:'c'.repeat(24),demands:f.demands,works:f.works};},
    brain:async args=>{f.attempts++;return model?.(args);}
  });
  t.after(async()=>{
    advisor.stop();await ap.stop();
    const path=await realpath(root);
    assert.equal(dirname(path),base);assert.match(basename(path),/^df-daily-strategy-/);
    await rm(path,{recursive:true,force:true});
    assert.deepEqual(f.external,[]);
  });
  const configured=await ap.configure({mode:model?'auto':'rules',time:'09:00',format:'post'},(await ap.snapshot()).revision);
  await ap.enable(configured.revision);
  const act=async input=>advisor.act({account,...input},(await advisor.store.read()).revision);
  const configure=enabled=>act({action:'configure',enabled,link:true,keyword:'',autoReduce:true});
  if(enabled)await configure(true);
  const slot=async()=>advisor.dailySlot(account,(await ap.store.read()).value,now());
  const tick=async()=>{await ap.tick();await ap.inFlight?.done;return ap.snapshot();};
  return Object.assign(f,{workspace,ap,advisor,act,slot,configure,tick});
}

test('daily selection takes matched 72h data first, then a new comment direction, then the original workspace source',async t=>{
  const f=await setup(t,{demands:[demand],works:insightSamples()});
  let state=await f.tick();
  const first=state.runs[0];
  assert.equal(first.status,'review',first.error);
  assert.equal(first.dailyPick.source,'吸粉表现');
  assert.match(first.dailyPick.reason,/72 小时每千播放吸粉 14 人/);
  assert.equal(first.feedback,(await f.advisor.snapshot()).decision.hook);
  assert.equal(first.advisorPlanId,undefined);
  assert.equal((await f.tick()).runs.length,1);
  f.now+=day;
  state=await f.tick();
  assert.equal(state.runs[0].dailyPick.source,'评论需求');
  assert.match(state.runs[0].topic.title,/过弯技巧/);
  assert.match(state.runs[0].dailyPick.reason,/3 位观众/);
  f.now+=day;
  state=await f.tick();
  assert.equal(state.runs[0].dailyPick.source,'工作区选题');
  assert.equal(state.runs[0].topic.id,'workspace');
  assert.equal(state.runs[0].topic.url,'https://example.test/local');
  assert.equal(state.runs[0].status,'review',state.runs[0].error);
  assert.deepEqual((await f.advisor.snapshot()).plans,[]);
  assert.deepEqual((await f.workspace.read()).value.drafts,[]);
  assert.equal(f.reads,1);assert.equal(f.attempts,0);
});

test('reuse a current model choice, refresh it when newer evidence changes the pool and verify with advisor storage alone',async t=>{
  const f=await setup(t,{model:({choices})=>({index:0,hook:'先看'+choices[0].title,test:'24 小时比较吸粉。'})});
  await f.act({action:'analyze'});
  const old=await f.slot();
  assert.equal(old.plan.source,'工作区选题');assert.equal(f.attempts,1);
  f.demands=[demand];await f.act({action:'sync'});
  await assert.rejects(f.advisor.verifySlot(old),{status:409});
  const current=await f.slot();
  assert.equal(current.plan.method,'model');
  assert.equal(current.plan.source,'评论需求');
  assert.equal(f.attempts,2);
  const ap=await f.ap.snapshot();
  f.ap.snapshot=assert.fail;
  assert.equal((await f.advisor.snapshot(ap)).history.length,1);
  await f.advisor.verifySlot(current);
  await assert.rejects(f.advisor.verifySlot({...current,plan:{...current.plan,title:'其他题目'}}),{status:409});
  f.now+=day;
  await assert.rejects(f.advisor.verifySlot(current),{status:409});
});

test('a pending explicit plan defers the managed slot and an approved one overrides the existing pick',async t=>{
  const f=await setup(t,{demands:[demand]});
  const before=await f.slot();
  const {plans:[plan]}=await f.act({action:'plan',text:'今天安排一期山顶夜景'});
  await assert.rejects(f.advisor.verifySlot(before),{status:409});
  const wait=await f.tick();
  assert.equal(wait.runs.length,0);assert.equal(wait.scheduler.due,true);
  await f.act({action:'approve',id:plan.id});
  const [r]=(await f.tick()).runs;
  assert.equal(r.topic.title,'山顶夜景');assert.equal(r.advisorPlanId,plan.id);
  assert.equal(r.dailyPick,undefined);
});

test('only today’s accepted draft for the same account fills an automatic slot, never an explicit booking',async t=>{
  const f=await setup(t);
  const {value:s}=await f.ap.store.read();
  const get=runs=>f.advisor.dailySlot(account,{...s,runs},f.now);
  const done={account,status:'accepted',acceptedAt:'2026-12-14T16:00:00Z'};
  assert.match((await get([done])).skip,/今天已收稿/);
  assert.ok((await get([{...done,account:'另一账号'},{...done,acceptedAt:'2026-12-14T15:59:59Z'}])).automatic);
  const {plans:[plan]}=await f.act({action:'plan',text:'今天安排一期公园风景'});
  await f.act({action:'approve',id:plan.id});
  assert.equal((await get([done])).plan.id,plan.id);
});

test('unlinked, paused or changing accounts cannot use a managed choice',async t=>{
  const f=await setup(t,{enabled:false});
  assert.equal(await f.slot(),null);
  await f.configure(true);
  const pick=await f.slot();
  await f.configure(false);
  await assert.rejects(f.advisor.verifySlot(pick),{status:409});
  assert.equal(await f.slot(),null);
  await f.configure(true);
  await f.workspace.update(db=>{db.account='另一工作区';});
  await assert.rejects(f.slot(),{status:409});
  assert.equal((await f.tick()).runs.length,0);
});

test('a live series keeps its exact episode despite stronger off-series topics',async t=>{
  const f=await setup(t,{demands:[demand],works:insightSamples()});
  await f.ap.growth({action:'coast-start'},(await f.ap.snapshot()).revision);
  const slot=await f.slot();
  assert.equal(slot.plan.kind,'series');
  assert.match(slot.plan.title,/落日海岸/);
  assert.ok(slot.plan.episodeKey);
  await f.advisor.verifySlot(slot);
  assert.equal(f.reads,1);
});

test('do not consume a slot while an observation is still being saved',async t=>{
  const f=await setup(t);
  const proposed=await f.slot();
  await f.advisor.exclusive('自动复盘',async()=>{
    await assert.rejects(f.advisor.verifySlot(proposed),{status:409});
    await assert.rejects(f.slot(),{status:409});
    const s=await f.tick();
    assert.equal(s.runs.length,0);
    assert.equal(s.scheduler.due,true);
  });
  assert.equal((await f.tick()).runs[0].status,'review');
});

test('even a crowded shortlist keeps a cooling series available on its production day',()=>{
  const rows=prefix=>Array.from({length:5},(_,i)=>({title:prefix+i,topic:prefix+i,count:1}));
  const picks=buildChoices({now:due,
    growth:{enabled:true,series:{name:'演示'},upcoming:[{episode:3,title:'第三集'}]},
    profile:{demands:rows('留言'),commentsAt:iso(due),trends:rows('参考'),trendsAt:iso(due)},
    signals:{recommendations:rows('吸粉'),breakouts:rows('突增'),cooldowns:[{series:'演示'}]},
    strategy:{candidates:rows('素材')}});
  assert.equal(picks.length,14);
  assert.equal(picks.at(-1).kind,'series');
  assert.equal(picks.at(-1).title,'第三集');
});

const weakCopy=()=>({
  method:'model',title:'生活中的真实瞬间',caption:'窗边的小猫跃上桌子。\n\n看一眼杯沿。\n\n发现了吗？',
  beats:['猫从窗边跳上桌子','猫的目光落在杯沿','尾巴摆了两下'],hook:'窗边的小猫跃上桌子。',cta:'发现了吗？',tags:['日常']
});

test('an automatic weak opening is improved before a single render with original copy retained',async t=>{
  const f=await setup(t);
  const original=weakCopy();
  f.ap.brain=async()=>original;
  const render=f.ap.render,rendered=[];
  f.ap.render=async args=>{rendered.push(args.content);return render(args);};
  const view=await f.tick(),r=view.runs[0];
  assert.equal(r.status,'review',r.error);
  assert.notEqual(r.content.title,original.title);
  assert.equal(r.content.refinedBy,'rules');
  assert.deepEqual(r.preflight.original,{title:original.title,caption:original.caption});
  assert.deepEqual(r.content.beats,original.beats);
  assert.equal(r.content.cta,original.cta);
  assert.equal(rendered.length,1);
  assert.equal(rendered[0].caption,r.content.caption);
  assert.equal(r.editor.checks.some(x=>x.tone==='warn'),false);
});
test('failure, a new warning or an edited storyboard never override the valid first edition',async t=>{
  for(const failure of ['model','new-warning','beat']){
    const f=await setup(t);
    f.ap.brain=async()=>weakCopy();
    let calls=0;
    f.ap.editor.refine=async()=>{
      calls++;
      if(failure==='model')throw Error('unavailable');
      const edit={...weakCopy(),title:'追着猫看杯沿',caption:'小猫跳上桌子。\n\n发现了吗？'};
      if(failure==='new-warning')edit.caption='大家好，看看这只猫。';
      if(failure==='beat')edit.beats[0]='换一个场景';
      return {edit,method:'rules'};
    };
    const r=(await f.tick()).runs[0];
    assert.equal(r.status,'review',r.error);
    assert.equal(calls,1);
    assert.equal(r.content.title,weakCopy().title);
    assert.equal(r.preflight.original,undefined);
  }
});
test('an explicitly approved plan does not enter automatic rewriting',async t=>{
  const f=await setup(t);
  const plan=(await f.act({action:'plan',text:'今天安排一期猫咪观察'})).plans[0];
  await f.act({action:'approve',id:plan.id});
  f.ap.brain=async()=>weakCopy();
  let calls=0;
  f.ap.editor.refine=async()=>{calls++;throw Error('unexpected refinement');};
  const r=(await f.tick()).runs[0];
  assert.equal(r.status,'review',r.error);
  assert.equal(r.advisorPlanId,plan.id);
  assert.equal(calls,0);
  assert.equal(r.preflight,undefined);
});
