import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {GrowthAdvisor,reviewProfile} from '../server/growth-advisor.mjs';
import {collectGrowthSource} from '../server/growth-source.mjs';
import {keyOf} from '../server/growth-decisions.mjs';
import {growthSignals,updateWindows} from '../server/growth-signals.mjs';

const account='工作区',openId='demo',owner=keyOf(openId),since='2026-12-15';
const start=Date.parse(since+'T00:00:00+08:00'),hour=3600000,now=start+24*hour;
const iso=ms=>new Date(ms).toISOString();
const old={workId:'101',publishedAt:iso(start-1),title:'旧作品',observedAt:iso(start),plays:100,comments:90,shares:30};
const current={workId:'102',publishedAt:iso(start),title:'新作品',observedAt:iso(start),plays:20};

test('Beijing midnight scopes decisions, due windows and creator rereads while retaining the ledger',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'df-since-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const calls=[],targets=[];
  let cutoff='',clock=now;
  const autopilot={
    workspace:{read:async()=>({value:{account}})},store:{read:async()=>({value:{growth:[]}})},
    reviewSince:async name=>name===account?cutoff:'',
    snapshot:async()=>({account,reviewSince:cutoff,config:{mode:'rules'},strategy:{},scheduler:{},runs:[],growth:{}}),
  };
  const advisor=new GrowthAdvisor(dir,{autopilot,now:()=>clock,
    tracking:{snapshot:async()=>({records:[]}),collectWindow:async ids=>targets.push(ids)},
    collect:async opts=>{
      calls.push(opts);
      return {owner,works:[old,current].map(w=>({...w,observedAt:iso(now),plays:701})),
        demands:[{topic:'演示教程',count:1,workIds:[current.workId]}],sampledComments:1};
    }});
  const works=updateWindows([],[old,current],now);
  const plan={id:'today',date:'2026-12-16',kind:'topic',status:'approved',title:'用户已决定'};
  const oldPick={day:'2026-12-16',title:'旧推荐'};
  await advisor.write(account,(await advisor.store.read()).revision,p=>Object.assign(p,{
    enabled:true,owner,works,decision:oldPick,history:[oldPick],plans:[plan],
    commentsAt:iso(now),sampledComments:99,demands:[{topic:'旧需求',count:8,workIds:['101','102']}],
    trendsAt:iso(now),trends:[{...old,topic:'旧热点'}],
    experiments:[{id:'test',assignments:[{workId:'101',group:'A',publishedAt:old.publishedAt}]}]
  }));
  assert.equal((await advisor.brief(account)).due,2);
  assert.equal((await advisor.snapshot()).signals.summary.works,2);
  cutoff=since;
  assert.equal((await advisor.brief(account)).decision,null);
  assert.equal((await advisor.brief(account)).due,1);
  const scoped=await advisor.snapshot();
  assert.deepEqual(scoped.works.map(w=>w.workId),['102']);
  assert.deepEqual(scoped.experiments[0].assignments,[]);
  assert.deepEqual(scoped.demands,[]);
  assert.deepEqual(scoped.trends,[]);
  assert.equal(scoped.sampledComments,0);
  assert.doesNotMatch(JSON.stringify(scoped.choices),/旧/);
  assert.deepEqual((await advisor.dailySlot(account,{runs:[]},now)).plan,plan);
  await advisor.tick();
  assert.equal(calls[0].reviewSince,since);
  assert.deepEqual(calls[0].workIds,['102']);
  assert.deepEqual(targets,[['102']]);
  clock+=6*hour;
  await advisor.tick();
  const after=await advisor.snapshot();
  assert.equal(after.sampledComments,1);
  assert.equal(after.decision.title,'回应观众 · 演示教程');
  assert.equal(after.history.length,1);
  await advisor.act({action:'experiment',account,change:{op:'group',id:'test',assignments:[]}},after.revision);
  const stored=(await advisor.store.read()).value.profiles[0];
  assert.deepEqual(stored.works.find(w=>w.workId==='101'),works.find(w=>w.workId==='101'));
  assert.equal(stored.experiments[0].assignments[0].workId,'101');
  assert.deepEqual(stored.plans,[plan]);
  assert.equal(stored.owner,owner);
  assert.equal(reviewProfile(stored,''),stored);
});

test('an earlier losing streak no longer slows the active series or recommends older winners',()=>{
  const samples=Array.from({length:6},(_,n)=>{
    const published=now-(72+n)*hour;
    return {workId:String(200+n),publishedAt:iso(published),series:n<3?'连载':'对照',title:'旧样本'+n,
      observedAt:iso(published+72*hour),plays:1000,followers:n<3?1:20};
  });
  const p={works:updateWindows([],[...samples,current],now)};
  assert.equal(growthSignals(p.works,now).cooldowns[0].series,'连载');
  const scoped=growthSignals(reviewProfile(p,since).works,now);
  assert.deepEqual(scoped.cooldowns,[]);
  assert.deepEqual(scoped.recommendations,[]);
});

test('old posts are excluded before CLI detail and comment lookups',async()=>{
  const detail=[],comments=[];
  const cli={
    status:async()=>({auth:{loggedIn:true,openId}}),
    videos:async()=>({hasMore:false,videos:[old,current].map(w=>({id:w.workId,createdAt:w.publishedAt}))}),
    growthVideo:async id=>{detail.push(id);return {};},
    comments:async({videoId})=>{comments.push(videoId);return {hasMore:false,comments:[]};},
    growthSearch:async()=>({video_list:[{id:'103',title:'旧热点',create_time:old.publishedAt,digg_count:500}]})
  };
  const result=await collectGrowthSource({douyinOpen:cli,account,expectedOwner:owner,reviewSince:since,now,keyword:'实测'});
  assert.deepEqual(result.works.map(w=>w.workId),['102']);
  assert.deepEqual(detail,['102']);
  assert.deepEqual(comments,['102']);
  assert.deepEqual(result.trends,[]);
});

test('one read can renew a bound expired CLI token even if profile returns an error',async()=>{
  const calls=[];
  const cli={
    status:async()=>{calls.push('status');return {busy:false,auth:{openId,loggedIn:calls.length>1,tokenExpired:calls.length===1}};},
    profile:async()=>{calls.push('profile');throw Error('资料不可用');},
    videos:async()=>{calls.push('videos');return {videos:[],hasMore:false};}
  };
  const result=await collectGrowthSource({douyinOpen:cli,account,expectedOwner:owner,now});
  assert.equal(result.owner,owner);
  assert.deepEqual(calls,['status','profile','status','videos','status']);
});

test('no renewal for an unbound, mismatched, busy or non-expired identity and no reads after a switch',async()=>{
  const expired={openId,loggedIn:false,credentialStatus:'token_expired'};
  for(const [initial,expectedOwner,renewed,expectedReads] of [
    [{auth:expired},'',null,0],
    [{auth:expired},keyOf('other'),null,0],
    [{auth:expired,busy:true},owner,null,0],
    [{auth:expired,login:{status:'pending'}},owner,null,0],
    [{auth:{openId,loggedIn:false}},owner,null,0],
    [{auth:expired},owner,{auth:expired},1],
    [{auth:expired},owner,{auth:{openId:'switched',loggedIn:true}},1],
    [{auth:expired},owner,{busy:true,auth:{openId,loggedIn:true}},1]
  ]){
    let reads=0,videos=0;
    const cli={status:async()=>reads?renewed:initial,profile:async()=>{reads++;},
      videos:async()=>{videos++;return {videos:[],hasMore:false};}};
    await assert.rejects(collectGrowthSource({douyinOpen:cli,account,expectedOwner,now,allowLink:true}),/账号/);
    assert.equal(reads,expectedReads);
    assert.equal(videos,0);
  }
});
