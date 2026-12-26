import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {GrowthAdvisor,creatorSamples} from '../server/growth-advisor.mjs';
import {sentence,keyOf,buildChoices,makeDecision} from '../server/growth-decisions.mjs';
import {advisorMarkup} from '../public/advisor.js';
const hour=3600000,start=Date.parse('2026-12-11T09:00:00+08:00');
const iso=ms=>new Date(ms).toISOString();
const account='演示',owner=keyOf('demo-user'),workId='7812345678901234567';
async function desk(t){
  const dir=await mkdtemp(join(tmpdir(),'df-decide-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const f={time:start+hour,calls:[],modelCalls:0,account,reads:[],records:[]};
  const ap={workspace:{read:async()=>({value:{account:f.account}})},store:{read:async()=>({value:{growth:[]}})},
    snapshot:async()=>({account:f.account,config:{mode:'auto',time:'09:00'},runs:[],strategy:{candidates:[{title:'拍一段完整演示',angle:'展示过程'}]},
      scheduler:{},growth:{coast:{selected:false},weekly:{end:'2026-12-10',plays:550,net:2,visits:11},...f.growth}})};
  const advisor=new GrowthAdvisor(dir,{autopilot:ap,now:()=>f.time,
    brain:async()=>{f.modelCalls++;return {index:0,next:0,hook:'看看这次能过弯吗？',test:'对比 24 小时每千播放吸粉。'};},
    collect:async opts=>{
      f.calls.push(opts);
      if(f.error)throw Object.assign(Error('临时受限'),{status:502});
      if(f.switch)f.account='新账号';
      return {owner:f.owner||owner,works:[{workId,title:'原创 <img src=x onerror=bad>',publishedAt:iso(start),plays:Math.floor((f.time-start)/hour*10),observedAt:iso(f.time)}],
        warnings:[],sampledComments:3,demands:[{topic:'漂移过弯技巧',count:2,workIds:[workId]}],trends:[]};
    },tracking:{snapshot:async()=>({records:f.records}),collectWindow:async ids=>f.reads.push(ids)}});
  const act=async data=>advisor.act({account:f.account,...data},(await advisor.store.read()).revision);
  return Object.assign(f,{advisor,act,link:()=>act({action:'configure',enabled:true,keyword:'',autoReduce:true})});
}
function observation(at,plays,followers){
  return {target:{title:'原稿',accountId:'author'},observation:{accountId:'author',workId,publishedAt:iso(start),observedAt:iso(at),reviewState:'published',metrics:{plays,followers}}};
}
test('daily analysis and due-window reads are distinct, persistent, and coalesce repeated ticks',async t=>{
  const f=await desk(t);await f.link();
  await Promise.all([f.advisor.tick(),f.advisor.tick()]);
  assert.equal(f.modelCalls,1);
  assert.equal(f.calls.length,1);
  f.time=start+24*hour;
  await f.advisor.tick();
  assert.equal(f.calls.length,2);assert.equal(f.modelCalls,2);
  assert.deepEqual(f.calls[1].workIds,[workId]);
  assert.deepEqual(f.reads,[[workId]]);
  let s=await f.advisor.snapshot();
  assert.equal(s.works[0].h24.plays,240);assert.equal(s.works[0].h24.followers,null);
  assert.equal(s.signals.summary.paired24,0);assert.equal(s.scheduler.nextAt,iso(f.time+15*60000));
  f.time+=hour/4;
  f.records.push(observation(f.time,242,2));
  await f.advisor.tick();
  s=await f.advisor.snapshot();
  assert.equal(s.signals.summary.paired24,1);
  assert.equal(s.works[0].h24.plays,242);
  f.time=start+72*hour;f.records.push(observation(f.time,720,6));
  await f.advisor.tick();
  s=await f.advisor.snapshot();
  assert.equal(s.works[0].h72.followers,6);
  assert.equal(s.works[0].delta.followers,4);
  assert.equal(s.works[0].delta.plays,478);
  assert.equal(s.history.length,3);
  assert.equal(s.works[0].workId,workId);
});
test('a plays-only window uses saved pairs without repeated list requests or opening a browser',async t=>{
  const f=await desk(t);
  f.advisor.tracking.snapshot=async()=>({config:{enabled:true,allowReviewWindows:false},records:f.records});
  await f.link();
  await f.advisor.store.update(s=>{s.profiles[0].creatorOwner=keyOf('author');});
  f.time=start+24*hour;
  await f.advisor.tick();
  const first=await f.advisor.snapshot();
  assert.equal(first.works[0].h24.followers,null);
  assert.equal(f.calls.length,2);
  assert.deepEqual(f.reads,[]);
  f.time+=hour/4;
  const wrong=observation(f.time,241,10),split=observation(f.time,241,10),extra=observation(f.time,241,10);
  wrong.target.accountId=wrong.observation.accountId='other';
  split.observation.metricObservedAt={plays:iso(f.time),followers:iso(f.time-1000)};
  extra.observation.workId='987654321';
  f.records.push(wrong,split,extra);
  await f.advisor.tick();
  const partial=await f.advisor.snapshot();
  assert.equal(partial.works.length,1);
  assert.equal(partial.works[0].h24.followers,null);
  assert.equal(partial.scheduler.nextAt,iso(f.time+hour/4));
  assert.equal(partial.checkedAt,first.checkedAt);
  assert.equal(partial.attemptAt,first.attemptAt);
  assert.equal(f.calls.length,2);
  await f.advisor.tick();
  assert.equal((await f.advisor.snapshot()).revision,partial.revision);
  f.time+=hour/4;
  f.records.push(observation(f.time,245,3));
  await f.advisor.tick();
  const paired=await f.advisor.snapshot();
  assert.equal(paired.works.length,1);
  assert.equal(paired.works[0].h24.followers,3);
  assert.equal(paired.works[0].h24.plays,245);
  assert.equal(paired.signals.summary.paired24,1);
  assert.equal(paired.checkedAt,first.checkedAt);
  assert.equal(paired.attemptAt,first.attemptAt);
  assert.equal(paired.scheduler.nextAt,iso(start+30*hour));
  assert.equal(f.calls.length,2);
  assert.deepEqual(f.reads,[]);
  f.time=start+30*hour;
  await f.advisor.tick();
  assert.equal(f.calls.length,3);
  const regular=await f.advisor.snapshot();
  assert.equal(regular.checkedAt,iso(f.time));
  // Only the regular sync may discover a second published work from the
  // verified creator account. The local 15-minute check did not add it.
  assert.equal(regular.works.length,2);
  f.time=start+72*hour;
  await f.advisor.tick();
  assert.equal(f.calls.length,4);
  assert.deepEqual(f.calls.at(-1).workIds,[workId,extra.observation.workId]);
  assert.deepEqual(f.reads,[]);
});

test('a changed review boundary stops a local-only capture and an explicit sync still checks the platform',async t=>{
  const f=await desk(t);
  let since='2026-12-01';
  f.advisor.autopilot.reviewSince=async()=>since;
  f.advisor.tracking.snapshot=async()=>({config:{enabled:false},records:f.records});
  await f.link();f.time=start+24*hour;
  await f.advisor.tick();
  const current=await f.advisor.snapshot();
  f.time+=hour/4;
  f.advisor.tracking.snapshot=async()=>{
    since='2026-12-02';
    return {config:{enabled:false},records:[observation(f.time,242,2)]};
  };
  await f.advisor.tick();
  assert.equal((await f.advisor.snapshot()).revision,current.revision);
  assert.equal(f.calls.length,2);
  await f.act({action:'sync'});
  assert.equal(f.calls.length,3);
  assert.deepEqual(f.reads,[]);
});

test('an early recommendation and its later reach spike share one card with explicit missing follower data',async t=>{
  const f=await desk(t);await f.link();
  f.time=start+24*hour;
  await f.advisor.tick();
  const state=await f.advisor.snapshot();
  const work=state.works[0];
  const row={workId:work.workId,title:'同一来源只显示一次'};
  state.signals.recommendations=[{...row,earlyOnly:true,reason:'只使用早期吸粉。'}];
  state.signals.breakouts=[{...row,window:72,multiple:3,reason:'播放突增。'},
    {workId:'222',title:'另一个作品',reason:'试试结尾。',conversionGap:{baseline:4,samples:3}}];
  const html=advisorMarkup(state,'reviews');
  assert.equal(html.split(row.title).length,2);
  assert.match(html,/72 小时播放达到同期中位数的 3 倍。只使用早期吸粉/);
  assert.match(html,/早期吸粉线索/);
  assert.match(html,/缺单篇吸粉/);
  assert.match(html,/播放高，吸粉偏低/);
});

test('creator data needs matching account or a known work, never mix timestamps',()=>{
  const r=observation(start+24*hour,200,3);
  r.samples=[{metricObservedAt:{plays:iso(start+24*hour),followers:iso(start+25*hour)},metrics:{plays:200,followers:9}}];
  assert.deepEqual(creatorSamples([],[r]),[]);
  assert.deepEqual(creatorSamples([],[r],keyOf('other')),[]);
  const rows=creatorSamples([],[r],keyOf('author'));
  assert.equal(rows.at(-2).followers,null);assert.equal(rows.at(-1).followers,3);
  assert.equal(rows.at(-1).workId,workId);
  r.target.accountId='changed';assert.deepEqual(creatorSamples([{workId}],[r]),[]);
});
test('wrong owner or unavailable API preserves observations, failed sync is disclosed',async t=>{
  const f=await desk(t),s=await f.link();f.owner=keyOf('other');
  const wrong=await f.act({action:'sync'});assert.match(wrong.error,/账号/);
  assert.deepEqual(wrong.works,s.works);
  f.owner=owner;f.error=true;f.time+=hour;
  const failed=await f.act({action:'sync'});assert.ok(failed.error);assert.equal(failed.checkedAt,s.checkedAt);
  assert.equal(failed.sampledComments,3);
  f.error=false;f.switch=true;
  await assert.rejects(f.act({action:'sync'}),{status:409});
  assert.equal((await f.advisor.snapshot()).works.length,0);
});
test('new plan parses a Beijing date, is idempotent, revision locked and unpublished',async t=>{
  const f=await desk(t);
  const s=await f.link();
  await f.advisor.tick();
  await assert.rejects(f.advisor.act({action:'plan',account,text:'安排明天'},s.revision),{status:409});
  const draft={action:'plan',text:'帮我安排明天的内容：主题是雨夜漂移'};
  const p=(await f.act(draft)).plans[0];
  assert.equal(p.title,'雨夜漂移');assert.equal(p.date,'2026-12-12');assert.equal(p.status,'review');
  assert.equal((await f.act(draft)).plans.length,1);
  await assert.rejects(f.act({action:'plan',text:'明天安排一期教程'}),{status:409});
  await f.act({action:'discard',id:p.id});
  assert.equal((await f.act({action:'plan',text:'明天安排一期教程'})).plans[0].title,'教程');
  assert.deepEqual(sentence('帮我安排明天的内容',Date.parse('2026-12-31T16:01:00Z')),{date:'2027-01-02',subject:''});
  for(const text of ['明天帮我直接发布','今天和明天都安排','下周三帮我安排','删除今天的稿'])assert.throws(()=>sentence(text,start));
});
test('unverified, invalid and future manual readings are rejected, missing windows stay missing',async t=>{
  const f=await desk(t);await f.link();
  const sample={action:'record',workId,window:24,plays:500,followers:5};
  await assert.rejects(f.act(sample));
  f.time=start+90*hour;
  await assert.rejects(f.act({...sample,workId:'456'}));
  await assert.rejects(f.act({...sample,followers:null}));
  const s=await f.act(sample);
  assert.equal(s.works[0].h24.perK,10);assert.equal(s.works[0].status72,'missed');
  const marked=await f.act({action:'label',workId,series:'《测试》'});
  assert.equal(marked.works[0].series,'《测试》');
  for(const k of ['today','reviews','plans','topics'])assert.doesNotMatch(advisorMarkup(marked,k),/<img src=x onerror/);
});
test('when AI is unavailable the vote gate stays in place and stale comments do not become topics',async()=>{
  const growth={enabled:true,series:{name:'落日海岸'},coast:{selected:true,options:['一','二'],episode:2,stage:'voting',reason:'等待投票',kind:'车'}};
  const choices=buildChoices({growth,profile:{commentsAt:iso(start-200*hour),demands:[{topic:'过时的信息',count:7}]},
    signals:{cooldowns:[],recommendations:[],breakouts:[]},now:start});
  assert.equal(choices[0].kind,'task');assert.ok(!choices.some(r=>r.title.includes('过时的信息')));
  const result=await makeDecision({growth,choices,now:start,config:{mode:'auto'},brain:async()=>{throw Error('offline');}});
  assert.equal(result.method,'rules');assert.match(result.hook,/一还是二/);
});
test('a disabled collection setting leaves other account state and stored work unchanged',async t=>{
  const f=await desk(t);await f.link();
  const s=await f.act({action:'configure',enabled:false,keyword:'',autoReduce:false});
  assert.equal(s.scheduler.nextAt,'');
  f.time+=24*hour;await f.advisor.tick();assert.equal(f.calls.length,1);
  f.account='另一工作区';
  assert.equal((await f.advisor.snapshot()).demands.length,0);
});

test('window collection honors the daily tracking switch and only projects authorized bound targets',async t=>{
  const {DouyinTracking}=await import('../server/douyin-tracking.mjs');
  const {JsonStore}=await import('../workbuddy/connector/lib/json-store.mjs');
  const dir=await mkdtemp(join(tmpdir(),'df-windows-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const binding={accountId:'author',browserId:'owned',verifiedAt:iso(start)};
  const store=new JsonStore(join(dir,'mock.json'),{config:binding}),events=[];
  const service=new DouyinTracking(dir,{automation:{store,lease:async()=>Object.assign(async()=>events.push('released'),{verify:async()=>{}})},
    dailyProduction:{store},collectBatch:async rows=>{events.push(rows.map(x=>x.ref));return rows.map(t=>({ref:t.ref,error:'fixture incomplete'}));}});
  service.targets=async()=>[{...binding,ref:'daily:1',boundWorkId:workId},{...binding,ref:'daily:2',boundWorkId:'998'},
    {...binding,ref:'queue:1',boundWorkId:'',status:'submitted'}];
  service.projectPending=async refs=>{events.push('projection '+[...refs].join(','));return [];};
  service.store=new JsonStore(join(dir,'switch.json'),{config:{enabled:false}});
  await service.collectWindow([workId]);
  assert.deepEqual(events,[]);
  await service.store.update(x=>{x.config.enabled=true;});
  await service.collectWindow([workId]);
  assert.deepEqual(events,[]);
  await service.store.update(x=>{x.config.allowReviewWindows=true;});
  await service.collectWindow([workId]);
  assert.deepEqual(events,[['daily:1'],'projection daily:1','released']);
  assert.equal(service.busy,false);
});
test('daily AI chooses only grounded directions while preserving the first unclosed vote',async()=>{
  const growth={enabled:true,series:{name:'落日海岸'},coast:{selected:true,options:['雨夜山城','沙漠拉力'],episode:1,stage:'review',reason:'待审',kind:'地图'}};
  const choices=buildChoices({growth,profile:{},signals:{cooldowns:[],recommendations:[{title:'亲子出游',series:'周末'}],breakouts:[]},now:start});
  assert.ok(choices.some(r=>r.title.includes('亲子出游')));
  let offered;
  const result=await makeDecision({growth,choices,now:start,config:{mode:'auto'},brain:async input=>{
    offered=input.alternatives;
    return {index:0,next:1,hook:'擅自宣布山城已胜出',test:'改为亲子游开场，对比24小时吸粉。'};
  }});
  assert.ok(!offered.some(r=>r.title.includes('亲子出游')));
  assert.equal(result.nextKey,choices[2].key);
  assert.equal(result.kind,'task');
  assert.match(result.hook,/雨夜山城还是沙漠拉力/);
  assert.equal(result.test,choices[0].test);
});

test('homepage and recommendations agree about the next free Beijing day, including after a cancellation',async t=>{
  const f=await desk(t);
  assert.equal((await f.advisor.brief(f.account)).booking.next,'明天');
  const first=await f.act({action:'plan',text:'安排明天的内容'});
  assert.deepEqual(first.booking,(await f.advisor.brief(f.account)).booking);
  assert.equal(first.booking.next,'后天');
  assert.match(advisorMarkup(first,'today'),/查看明天的计划/);
  assert.match(advisorMarkup(first,'plans'),/帮我安排后天的内容/);
  const full=await f.act({action:'plan',text:'后天安排一期山城'});
  assert.equal(full.booking.next,'');
  assert.doesNotMatch(advisorMarkup(full,'today'),/data-adv="plan"/);
  const restored=await f.act({action:'discard',id:first.plans[0].id});
  assert.deepEqual(restored.booking,{tomorrow:null,next:'明天'});
  assert.equal((await f.advisor.brief('other')).booking.tomorrow,null);
});
