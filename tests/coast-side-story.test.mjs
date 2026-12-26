import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {desk} from './coast-desk.fixture.mjs';
import {coastComparison,coastSeries,coastView} from '../server/coast-series.mjs';
import {GrowthAdvisor} from '../server/growth-advisor.mjs';
import {attachEpisode} from '../server/growth.mjs';
import {advisorMarkup} from '../public/advisor.js';
import {comparisonOffer,comparisonCopy,checkComparisonCopy} from '../server/coast-side-story.mjs';
import {comparisonVideo,comparisonShot} from '../server/coast-splitscreen.mjs';
import {makingShot} from '../server/coast-making.mjs';
import {growthClick,growthDesk} from '../public/growth.js';
import {TodayDesk} from '../server/today-desk.mjs';
import {dashboard} from '../public/dashboard.js';
import {canCompare,filmMeter,updateFilmMeter} from '../public/today-desk.js';
import {driver,grid,step,selectTrack,LENGTH,challenge} from '../public/coast-race.js';

const day=86400000;
async function ready(t){
  let now=Date.parse('2026-12-12T01:00:00Z');
  const no=()=>assert.fail('A comparison must not use a feed, model, platform or generic renderer');
  const f=await desk(t,{now:()=>now,brain:no,feed:no,render:no,readVotes:no});
  const {ap,first}=f;
  const accepted=[];
  ap.originals.importEdition=async data=>{accepted.push(data.id);};
  const review=async(id,decision='accept')=>ap.review({id,decision},(await ap.snapshot()).revision);
  const result=await review(first.id);
  assert.equal(result.runs[0].status,'accepted',result.runs[0].error);
  assert.equal(result.growth.coast.canCompare,undefined);
  now+=day;
  await ap.store.update(s=>{s.config.format='post';s.config.mode='rules';s.lastScheduledDay='2026-12-11';});
  const today=new TodayDesk(ap);
  const selected=await today.view();
  assert.equal(selected.comparisonFor,first.id);
  const start={id:first.id,account:selected.account,action:'compare',day:selected.day};
  const plan={comparisonFor:first.id};
  return {...f,accepted,review,today,selected,start,plan,advance:()=>{now+=day;}};
}

test('making-of is manual, bound to the existing real setup and independent of the A/B cut',async t=>{
  const {root,ap,first,produce,plan,today,selected,review,renders,advance}=await ready(t);
  const s=await ap.snapshot(),request={makingFor:first.id},rev=selected.revision;
  assert.equal(s.growth.coast.makingAction.ready,true);
  const html=growthDesk(s);
  assert.match(html,/gf-coast-making/);
  assert.match(html,/gf-coast-compare/);
  let submitted;
  growthClick({s,action:'gf-coast-making',submit:(method,body)=>{submitted=[method,body];}});
  assert.deepEqual(submitted,['run',request]);
  const advisor=new GrowthAdvisor(root,{autopilot:ap,now:ap.now});
  const before=await advisor.snapshot();
  const option=before.choices.find(r=>r.source==='制作幕后');
  assert(option.followup.ready);
  assert.match(advisorMarkup(before),/去做幕后短片/);
  await assert.rejects(advisor.act({action:'plan',key:option.key,account:before.account,text:'安排明天的内容'},before.revision),{status:409});
  for(const extra of [plan,{comparisonFor:undefined},{map:'rain'},{makingFor:[first.id]},{makingFor:null},{subject:'X'}])
    await assert.rejects(ap.run({...request,...extra},rev),{status:400});
  await assert.rejects(ap.run(request,rev,'daily'),{status:400});
  await assert.rejects(ap.run({makingFor:randomUUID()},rev),{status:409});
  const previous=(await ap.store.read()).value;
  const made=await produce(request),film=made.runs[0];
  assert.equal(film.status,'review',film.error);
  assert.equal(film.topic.source,'制作幕后');
  assert.equal(film.comparison.cut,'making');
  assert.deepEqual(film.comparison.setups,[{map:'coast',car:'gt',mode:'race'}]);
  assert.equal(film.episode,undefined);
  assert.equal(made.growth.coast.makingAction.runId,film.id);
  assert.equal(made.growth.coast.canCompare,true);
  assert.match(advisorMarkup(await advisor.snapshot()),/审阅幕后/);
  const pick=(await today.view()).choices[0];
  assert.equal(pick.id,film.id);
  assert.match(pick.series,/制作幕后/);
  assert.match(pick.reason,/实机试跑/);
  assert.match(film.content.caption,/本条不计票，投票请到第 1 集正片/);
  await assert.rejects(ap.run(request,made.revision),{status:409});
  const after=await review(film.id);
  assert.equal(after.runs[0].status,'accepted');
  assert.equal(after.growth.coast.canCompare,undefined);
  const saved=(await ap.store.read()).value;
  assert.deepEqual(saved.growth,previous.growth);
  assert.deepEqual(saved.config,previous.config);
  assert.equal(saved.lastScheduledDay,previous.lastScheduledDay);
  advance();
  const parallel=await produce(plan);
  assert.equal(parallel.runs[0].status,'review',parallel.runs[0].error);
  assert.equal(parallel.runs[0].comparison.cut,undefined);
  assert.equal(parallel.growth.coast.makingAction.runId,film.id);
  assert.equal(parallel.growth.coast.comparisonAction.runId,parallel.runs[0].id);
  assert.equal(renders.length,3);
});

test('a making-of revision keeps only the validated film, and a returned cut cannot run again',async t=>{
  const {ap,first,produce,dir,today,review,renders}=await ready(t);
  const plan={makingFor:first.id};
  const {runs:[film],revision}=await produce(plan);
  const {account,day}=await today.view();
  const result=await today.decide({id:film.id,account,day,action:'revise'},revision);
  await ap.inFlight?.done;
  const next=(await ap.snapshot()).runs[0];
  assert.equal(result.id,next.id);
  assert.equal(next.status,'review',next.error);
  assert.notEqual(next.content.title,film.content.title);
  assert.equal(next.content.cta,film.content.cta);
  const receipt=JSON.parse(await readFile(join(dir(next.id),'render-receipt.json'),'utf8'));
  assert.equal(receipt.method,'threejs-making-reuse');
  assert.deepEqual(receipt.comparison,film.comparison);
  assert.equal(receipt.sourceRunId,film.id);
  const ended=await review(next.id,'reject');
  await assert.rejects(ap.run(plan,ended.revision),{status:409});
  await assert.rejects(ap.run({retryId:next.id},ended.revision),{status:409});
  assert.equal(ended.growth.coast.canCompare,true);
  assert.equal(renders.length,2);
});

test('a changed stage, vehicle or route makes the previous making-of ineligible for acceptance',async t=>{
  const {ap,first,produce,review,accepted}=await ready(t);
  const {runs:[film]}=await produce({makingFor:first.id});
  for(const key of ['map','car','mode']){
    await ap.store.update(s=>{s.runs[0].comparison.setups[0][key]='changed';});
    await assert.rejects(review(film.id),{status:409});
    await ap.store.update(s=>{s.runs[0].comparison.setups[0][key]=film.comparison.setups[0][key];});
  }
  await ap.store.update(s=>{s.growth[0].coast.selected=false;});
  await assert.rejects(review(film.id),{status:409});
  assert.deepEqual(accepted,[first.id]);
});

test('single decision makes a side story for review only and keeps the source, schedule and ballot intact',async t=>{
  const {ap,first,accepted,today,selected,start,plan,renders,workspace}=await ready(t);
  const before=await ap.store.read();
  const home=await ap.home();
  assert(canCompare(home,selected));
  assert.match(dashboard({autopilot:home,today:selected,pulse:{attention:[]}}),/制作对比番外/);
  for(const patch of [{account:'其他账号'},{revision:'stale'},{comparisonFor:randomUUID()},{stage:'done'}])
    assert(!canCompare(home,{...selected,...patch}));
  const result=await today.decide(start,selected.revision);
  assert.equal(result.stage,'creating');
  await ap.inFlight?.done;
  const {value:after,revision}=await ap.store.read();
  const [story,source]=after.runs;
  assert.equal(story.id,result.id);
  assert.equal(story.status,'review',story.error);
  assert.equal(story.format,'both');
  assert(!story.episode&&!story.advisorPlanId&&!story.dailyPick);
  assert.deepEqual(story.comparison.setups.map(x=>x.map),['rain','desert']);
  assert.deepEqual(story.comparison.options,['雨夜山城','沙漠拉力']);
  assert.match(story.content.title,/落日海岸番外/);
  assert.match(story.content.caption,/本条不计票/);
  assert.deepEqual(source,before.value.runs[0]);
  assert.equal(after.lastScheduledDay,before.value.lastScheduledDay);
  assert.deepEqual(after.growth,before.value.growth);
  assert.deepEqual(after.config,before.value.config);
  assert.deepEqual(renders,[first.id,story.id]);
  assert.deepEqual(accepted,[first.id]);
  assert.equal((await workspace.read()).value.drafts.length,1);
  const view=await today.view();
  assert.equal(view.choices[0].id,story.id);
  assert.equal(view.choices[0].series,'落日海岸 · 番外');
  assert.equal(view.choices[0].contentDeclaration,'ai-generated');
  assert.equal(view.comparisonFor,undefined);
  assert(!canCompare(await ap.home(),view));
  assert.equal((await ap.snapshot()).growth.coast.runId,first.id);
  await assert.rejects(ap.run(plan,revision),{status:409});
  await assert.rejects(today.decide(start,selected.revision),{status:409});
  assert.equal((await ap.store.read()).revision,revision);
});

test('rejects supplied choices, stale dates, duplicate clicks, automatic runs and unrelated accounts',async t=>{
  const {ap,selected,plan,today,start,renders,workspace}=await ready(t);
  const rev=selected.revision;
  for(const patch of [{comparisonFor:'bad'},{comparisonFor:[start.id]},{options:['x']},{series:true},{subject:'topic'},{feedback:'加一票'}])
    await assert.rejects(ap.run({...plan,...patch},rev),{status:400});
  await assert.rejects(ap.run(plan,rev,'daily'),{status:400});
  await assert.rejects(ap.run({comparisonFor:randomUUID()},rev),{status:409});
  for(const patch of [{account:'其他'},{id:randomUUID()},{day:'2026-12-12'}])
    await assert.rejects(today.decide({...start,...patch},rev),{status:409});
  await workspace.update(w=>{w.account='其他';});
  await assert.rejects(ap.run(plan,rev),{status:409});
  await workspace.update(w=>{w.account=start.account;});
  const decisions=await Promise.allSettled([today.decide(start,rev),today.decide(start,rev)]);
  await ap.inFlight?.done;
  assert.equal(decisions.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(renders.length,2);
});

test('shelved, closed, out-of-range or mismatched plans cannot start another comparison',async t=>{
  const {ap,start,plan,produce,review}=await ready(t);
  const {value:s}=await ap.store.read(),account=start.account;
  const offer=(state,range='')=>comparisonOffer(state,account,ap.now(),range);
  const canonical=offer(s);
  assert(canonical);
  assert.equal(offer(s,'2026-12-13'),null);
  for(const mutate of [
    d=>d.runs.push({status:'uncertain'}), d=>d.runs.push({status:'running'}),
    d=>d.runs.push(...Array.from({length:3},()=>({account,status:'review'}))),
    d=>{d.runs[0].episode.coast.options.reverse();},
    d=>{d.runs[0].status='review';}, d=>{d.runs[0].checksums.video='';},
    d=>{d.growth[0].coast.poll={runId:start.id,counts:[2,1],complete:true};},
    d=>{d.growth[0].coast.selected=false;}
  ]){
    const d=structuredClone(s);mutate(d);assert.equal(offer(d),null);
  }
  const {runs:[story]}=await produce(plan);
  await review(story.id,'shelve');
  assert.equal(offer((await ap.store.read()).value),null);
  await review(story.id,'restore');
  await ap.store.update(d=>{d.growth[0].coast.selected=false;});
  await assert.rejects(review(story.id),{status:409});
  assert.equal((await ap.store.read()).value.runs[0].status,'review');
});

test('caption edit keeps both options and the CTA, and reuses the matching comparison only',async t=>{
  const {ap,produce,plan,dir,renders,today}=await ready(t);
  const {runs:[story],revision}=await produce(plan);
  const {title,caption,hook,tags,cta,beats}=story.content,edit={title,caption,hook,tags,cta,beats};
  for(const patch of [{title:'落日海岸正片'},{caption:caption.replace('沙漠拉力','其他')},{cta:'在这里投票'},
    {caption:caption.replace('A 雨夜山城','B 雨夜山城').replace('B 沙漠拉力','A 沙漠拉力')},
    {caption:caption+'\nA 沙漠拉力   /   B 雨夜山城'}])
    await assert.rejects(ap.run({editId:story.id,edit:{...edit,...patch}},revision),{status:409});
  const {day,account}=await today.view();
  const result=await today.decide({id:story.id,day,account,action:'revise'},revision);
  await ap.inFlight?.done;
  const next=(await ap.snapshot()).runs[0];
  assert.equal(next.id,result.id);
  assert.equal(next.status,'review',next.error);
  assert.deepEqual(next.comparison,story.comparison);
  assert.equal(next.content.cta,cta);
  assert.notEqual(next.content.title,title);
  assert.equal(renders.length,2);
  const receipt=JSON.parse(await readFile(join(dir(next.id),'render-receipt.json'),'utf8'));
  assert.equal(receipt.method,'threejs-comparison-reuse');
  assert.deepEqual(receipt.comparison,story.comparison);
  assert.equal(receipt.sourceRunId,story.id);
});

test('the advisor points to the exact existing side story, never a generic daily assignment',async t=>{
  const {ap,plan,produce,review,root,source}=await ready(t);
  const advisor=new GrowthAdvisor(root,{autopilot:ap,now:ap.now});
  const before=await advisor.snapshot();
  const option=before.choices.find(row=>row.source==='连载番外');
  assert.equal(option.followup.ready,true);
  const markup=advisorMarkup(before);
  assert.match(markup,/data-go="growth">去做对比番外/);
  assert(!markup.includes('data-key="'+option.key+'"'));
  await assert.rejects(advisor.act({action:'plan',account:before.account,key:option.key,text:'帮我安排明天的内容'},before.revision),/番外请在连载页/);
  const {runs:[story]}=await produce(plan);
  const after=await advisor.snapshot();
  assert.equal(after.plans.length,0);
  assert.equal(after.booking.next,'明天');
  assert.ok(advisorMarkup(after).includes('data-run="'+story.id+'">审阅番外'));
  await review(story.id,'shelve');
  assert.match(advisorMarkup(await advisor.snapshot()),/查看暂存稿/);
  assert.throws(()=>attachEpisode({...source.content,title:'落日海岸番 外｜雨夜山城还是沙漠拉力'},source.episode,[]),/正片标题/);
});

test('gameplay opens in a real drift at the same distance on both maps, looping into the same bend',()=>{
  try{
    for(const map of ['rain','desert']){
      selectTrack(map);
      const comparison={episode:3,setups:[{map}]};
      const start=comparisonShot(0,comparison),end=comparisonShot(899,comparison);
      assert.equal(start.camera,end.camera);
      assert.ok(start.metres>end.metres&&start.metres-end.metres<1);
      for(const mode of ['drift','sprint']){
        const r=grid();
        let best=0;
        for(let i=0;i<120;i++){
          const shot=comparisonShot(i,comparison);
          while(!r.finished&&r.s<shot.metres)step(r,driver(r,mode),1/120);
          if(!i&&mode==='drift')assert.ok(Math.abs(r.drift)>.55);
          best=Math.max(best,r.chain);
        }
        if(mode==='drift')assert.ok(best>=40);
        else assert.equal(best,0);
      }
    }
  }finally{selectTrack('coast');}
});

test('a comparison cannot be selected as the official poll even if both option names match',async t=>{
  const {ap,first}=await ready(t);
  ap.readVotes=async()=>({owner:'author',title:'落日海岸番外 雨夜山城 沙漠拉力',counts:[1,1],total:2});
  await assert.rejects(ap.growth({action:'coast-bind',runId:first.id,workId:'987654321'},(await ap.snapshot()).revision),{status:409});
  assert.equal((await ap.snapshot()).growth.coast.stage,'bind');
});

test('frame progress updates without ledger writes, stays local to the owner and ends on cancellation',async t=>{
  const {ap,plan,workspace,selected}=await ready(t);
  let progress;
  const waiting=Promise.withResolvers();
  ap.renderRace=({onProgress,signal})=>new Promise((resolve,reject)=>{
    progress=onProgress;
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    onProgress({phase:'prepare',frames:0,total:900});
    waiting.resolve();
  });
  await ap.run(plan,selected.revision);
  await waiting.promise;
  const before=await ap.home(),id=before.runs[0].id;
  assert.equal(before.runs[0].film.phase,'prepare');
  progress({phase:'frames',frames:218,total:900,ignored:'do not persist'});
  const current=await ap.home(),record=(await ap.snapshot()).runs[0];
  assert.deepEqual(current.runs[0].film,{phase:'frames',frames:218,total:900});
  assert.deepEqual(record.film,current.runs[0].film);
  assert.equal(current.revision,before.revision);
  assert(!Object.hasOwn((await ap.store.read()).value.runs[0],'film'));
  assert.match(filmMeter(record),/218 \/ 900 帧/);
  assert.equal(filmMeter({...record,status:'accepted'}),'');
  assert.doesNotMatch(filmMeter({...record,film:{phase:'<script>',frames:1,total:8}}),/script/);
  const label={},bar={},node={dataset:{film:id},querySelector:q=>q==='span'?label:bar};
  const root={querySelectorAll:()=>[node]};
  progress({phase:'audio',frames:900,total:900});
  updateFilmMeter(root,(await ap.home()).runs);
  assert.match(label.textContent,/合成引擎声/);assert.equal(bar.value,900);
  await workspace.update(w=>{w.account='另一空间';});
  updateFilmMeter(root,(await ap.home()).runs);
  assert(node.hidden);
  assert.equal((await ap.snapshot()).runs[0].film,undefined);
  await workspace.update(w=>{w.account=selected.account;});
  const work=ap.inFlight.done;
  await ap.cancel({id},current.revision);await work;
  progress({phase:'mux',frames:900,total:900});
  assert.equal((await ap.snapshot()).runs[0].status,'cancelled');
  assert(canCompare(await ap.home(),{...selected,revision:(await ap.home()).revision}));
});

test('round-specific setups carry only real winners, with matching cuts and an exact 15 s duration',()=>{
  const history=[],p={account:'qa',enabled:true,series:coastSeries,coast:{selected:true,history}};
  for(const option of ['沙漠拉力','紫电超跑','漂移挑战']){
    const view={...coastView({runs:[]},p),runId:randomUUID()};
    const plan=coastComparison(view);
    assert.equal(plan.options[1],option);
    const key=['map','car','mode'][history.length];
    assert.deepEqual(plan.setups.map(s=>s[key]),view.codes);
    assert.deepEqual(plan.setups[0],{...view.setup,[key]:view.codes[0]});
    assert.deepEqual(plan.setups[1],{...view.setup,[key]:view.codes[1]});
    const behind=coastComparison(view,'making');
    assert.deepEqual(behind.setups,[view.setup]);
    assert.deepEqual(behind.options,view.options);
    assert.throws(()=>coastComparison(view,'custom'));
    for(let i=0;i<3;i++){
      const data=comparisonCopy(behind,i);
      assert([...data.title].length<=20);
      checkComparisonCopy(data,behind);
      assert.throws(()=>checkComparisonCopy({...data,caption:data.caption.replace(data.cta,'在这里投票')},behind));
    }
    for(let i=0;i<3;i++)checkComparisonCopy(comparisonCopy(plan,i),plan);
    const {frames,fps,width,height}=comparisonVideo;
    assert.equal(frames/fps,15);assert.equal(width/height,9/16);
    const shown=[0,0];
    for(let i=0;i<frames;i++){
      const row=comparisonShot(i,plan);
      assert(row.metres>=0&&row.metres<LENGTH&&row.pan>=0&&row.pan<1);
      assert.equal(row.width,width);
      assert.equal(row.height,row.lane===undefined?height/2:height);
      if(row.lane!==undefined)shown[row.lane]++;
    }
    assert.deepEqual(shown,[2.5*fps,2.5*fps]);
    assert.throws(()=>comparisonShot(frames,plan));
    history.push({episode:view.episode,kind:view.kind,options:view.options,counts:[0,1],winner:option});
  }
  assert.throws(()=>coastComparison({...coastView({runs:[]},p),runId:randomUUID()}));
});

test('making-of cuts join the very same tracking shot and use the correct lane on each map',()=>{
  const {width,height,fps,frames}=comparisonVideo;
  for(const map of ['coast','rain','desert']){
    const shots=Array.from({length:frames},(_,index)=>makingShot(index,{map}));
    const last=shots.at(-1),first=shots[0];
    assert.equal(first.camera,map==='desert'?11:5);
    assert.equal(first.camera,last.camera);
    assert(Math.abs(first.metres-last.metres-.92)<1e-8);
    assert(Math.abs(first.pan-last.pan-1/258)<1e-8);
    assert(Math.abs(first.cut-last.cut)<.001);
    assert.deepEqual([...new Set(shots.map(s=>s.section))],['intro','line','model','light','run','vote']);
    assert(shots.every(s=>s.width===width&&s.height===height&&s.fps===fps&&s.cut>=0&&s.cut<=1&&
      s.pan>=0&&s.pan<1&&s.metres>=0&&s.metres<LENGTH));
    assert(shots.filter(s=>s.section==='model').every(s=>s.pass==='clay'&&s.build));
    assert.equal(shots.filter(s=>s.section==='vote').length,2.5*fps);
    for(const index of [-1,.5,frames])assert.throws(()=>makingShot(index,{map}));
  }
});

test('both gameplay modes complete their own challenge on either track using actual physics',()=>{
  try{
    for(const map of ['rain','desert'])for(const mode of ['sprint','drift']){
      selectTrack(map);
      const r=grid(),events=[];
      while(!r.finished&&r.time<60)events.push(...step(r,driver(r,mode),1/120));
      assert(r.finished);assert(challenge(mode,r).won);
      assert(!events.some(e=>['wall','bump'].includes(e)));
      if(mode==='sprint')assert.equal(r.bestDrift,0);
      else assert(r.bestDrift>=40);
    }
  }finally{selectTrack('coast');}
});
