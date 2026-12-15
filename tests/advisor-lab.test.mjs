import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {GrowthAdvisor} from '../server/growth-advisor.mjs';
import {keyOf} from '../server/growth-decisions.mjs';
import {reviewTemplate,labMarkup} from '../public/advisor-lab.js';

const now=Date.parse('2026-12-15T09:00:00+08:00');
const works=Array.from({length:6},(_,i)=>({
  workId:'781000000000000000'+i,title:'山路挑战 '+i,
  publishedAt:new Date(now-(i+4)*86400000).toISOString(),observedAt:new Date(now).toISOString(),visibility:'public'
}));
const assignments=works.map(({workId},i)=>({workId,group:i%2?'B':'A'}));
const rows=reviewTemplate(works).map((row,i)=>i?[...row.slice(0,4),row[2]===24?500:1000,
  [4,8,1,2][(i-1)%4],'赛车']:row);
const text=rows.map(r=>r.join('\t')).join('\n');
async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),'df-advisor-lab-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const f={account:'测试甲'};
  const autopilot={
    workspace:{read:async()=>({value:{account:f.account}})},store:{read:async()=>({value:{}})},
    snapshot:async()=>({account:f.account,config:{mode:'rules'},runs:[],scheduler:{},growth:f.growth||{}})
  };
  f.advisor=new GrowthAdvisor(root,{autopilot,now:()=>now,collect:async()=>({owner:keyOf('fixture'),works})});
  f.act=async(input,rev)=>f.advisor.act({account:f.account,...input},rev||(await f.advisor.store.read()).revision);
  f.live=await f.act({action:'configure',enabled:true,link:true,autoReduce:true,keyword:''});
  return f;
}
test('spreadsheet templates round-trip long IDs and preview is read only, revision-, account- and data-bound',async t=>{
  const f=await fixture(t);
  assert.equal(reviewTemplate(f.live.works).length,13);
  const {preview}=await f.act({action:'previewCreator',text});
  assert.deepEqual(preview.summary,{ready:12,skip:0,error:0,total:12});
  const apply={action:'importCreator',text,digest:preview.digest};
  assert.equal((await f.advisor.store.read()).revision,f.live.revision);
  await assert.rejects(f.act({...apply,text:text.replace('山路','新题')}),{status:409});
  f.account='测试乙';
  await assert.rejects(f.act(apply),{status:409});
  f.account='测试甲';
  const invalid=text.replace(works[0].workId,'98765');
  const bad=await f.act({action:'previewCreator',text:invalid});
  assert.ok(bad.preview.summary.error);
  await assert.rejects(f.act({...apply,text:invalid,digest:bad.preview.digest}),{status:400});
  assert.equal((await f.advisor.snapshot()).revision,f.live.revision);
  const saved=await f.act(apply);
  assert.equal(saved.signals.summary.paired72,6);
  assert.equal(saved.lastImport.ready,12);
  assert.equal(reviewTemplate(saved.works).length,1);
  await assert.rejects(f.act(apply,f.live.revision),{status:409});
  assert.equal((await f.act({action:'previewCreator',text})).preview.summary.skip,12);
  const persisted=(await f.advisor.store.read()).value.profiles[0];
  assert.equal(persisted.labels.length,6);
  assert.ok(!JSON.stringify(persisted).includes('www.douyin.com'));
  assert.ok((await f.act({action:'sync'})).works.every(w=>w.series==='赛车'&&w.h72.manual));
});
test('real review data drives a frozen experiment opening into one draft and respects existing scheduling gates',async t=>{
  const f=await fixture(t);
  const initial=await f.act({action:'experiment',change:{op:'create',topic:'决胜弯道',hookA:'这个弯怎么过？',hookB:'先看出弯的瞬间。'}});
  const id=initial.experiments[0].id,plan={action:'plan',experimentId:id,arm:'winner',text:'安排明天的内容'};
  await f.act({action:'experiment',change:{op:'group',id,assignments}});
  await assert.rejects(f.act(plan),{status:409});
  const {preview}=await f.act({action:'previewCreator',text});
  const ready=await f.act({action:'importCreator',text,digest:preview.digest});
  assert.equal(ready.experiments[0].winner,'A');
  assert.match(labMarkup(ready),/胜出开场排明天/);
  const saved=await f.act(plan);
  assert.equal(saved.plans[0].hook,'这个弯怎么过？');
  assert.equal(saved.plans[0].arm,'A');
  assert.equal(saved.plans[0].status,'review');
  assert.equal((await f.act(plan)).plans.length,1);
  await assert.rejects(f.act({...plan,arm:'B'}),{status:409});
  const ledger={runs:[]},tomorrow=now+86400000;
  assert.equal(await f.advisor.dailySlot(f.account,ledger,tomorrow),null);
  await f.act({action:'approve',id:saved.plans[0].id});
  const slot=await f.advisor.dailySlot(f.account,ledger,tomorrow);
  assert.equal(slot.plan.hook,saved.plans[0].hook);
  ledger.growth=[{account:f.account,coast:{selected:true}}];
  assert.match((await f.advisor.dailySlot(f.account,ledger,tomorrow)).skip,/连载/);
  const archived=await f.act({action:'experiment',change:{op:'archive',id}});
  assert.equal(archived.experiments[0].status,'archived');
  assert.equal(archived.plans[0].hook,saved.plans[0].hook);
  await assert.rejects(f.act(plan),{status:409});
  f.account='测试乙';
  assert.deepEqual((await f.advisor.snapshot()).experiments,[]);
});
test('the current episode offers two real alternatives without changing its vote or the workbench',async t=>{
  const f=await fixture(t);
  f.growth={enabled:true,series:{name:'造车'},coast:{selected:true,episode:1,stage:'review',options:['山城','沙漠']}};
  const s=await f.advisor.snapshot();
  for(const hook of [s.experimentDraft.hookA,s.experimentDraft.hookB])assert.match(hook,/山城.*沙漠/);
  assert.equal(s.experiments.length,0);
  assert.equal(s.plans.length,0);
  assert.match(labMarkup(s),/尚未创建/);
  await assert.rejects(f.act({action:'experiment',change:{op:'create',topic:'A',publish:true}}),{status:400});
});
