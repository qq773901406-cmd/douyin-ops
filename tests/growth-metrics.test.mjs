import test from 'node:test';
import assert from 'node:assert/strict';
import { growthMetrics } from '../server/growth-metrics.mjs';

const time = day => `2026-12-${day}T00:00:00.000Z`;
const now = Date.parse(time(15));
const metric = patch => ({ platform:'douyin', source:'douyin-tracking', platformWorkId:'123',
  accountId:'private-key', collectedAt:time(10), mTitle:'标题', plays:100, followers:2, ...patch });
const run = (id, variant = 'A', seriesId = 's') => ({ id, account:'空间', draftId:'d-'+id,
  postKey:'p-'+id, content:{title:'标题'}, episode:{seriesId,variant,episode:1} });
const manual = (runId,workId,plays,followers,day=10) => ({runId,workId,plays,followers,observedAt:time(day)});
const read = (metrics, extra={}) => growthMetrics({now,state:{account:'空间',metrics},seriesId:'s',...extra});

test('empty and missing observations are unknown, explicit zero follows are retained', () => {
  const empty=read([]);
  assert.deepEqual([empty.plays,empty.followers,empty.perK,empty.asOf],[null,null,null,null]);
  assert.deepEqual(empty.variants.A,{works:0,plays:null,followers:null,perK:null});
  const value=read([metric({followers:0}),metric({platformWorkId:'124',followers:null,conversion:2}),
    metric({platformWorkId:'125',plays:0,followers:0})]);
  assert.deepEqual([value.paired,value.unknown,value.plays,value.followers,value.perK],[1,2,100,0,0]);
  assert.equal(value.works.find(row=>row.workId==='124').followers,null);
  assert.equal(value.works.find(row=>row.workId==='125').perK,null);
});

test('historical paired evidence is deduplicated by work, never by title, and excludes unknown photo follows', () => {
  const posts=[{status:'published',platformWorkId:'999',title:'标题',verifiedAt:time(14),metrics:{views:27,likes:1}},
    {status:'draft',platformWorkId:'911',metrics:{views:100,followers:5}},
    {status:'published',platform:'bilibili',platformWorkId:'912',metrics:{views:100,followers:5}}];
  const metrics=[metric({followers:0,plays:71,collectedAt:time(12)}),metric({}),
    metric({platformWorkId:'456',plays:55,followers:0}),
    metric({accountId:'other',platform:'bilibili'} )];
  const result=read(metrics,{posts});
  assert.deepEqual([result.paired,result.unknown,result.plays,result.followers,result.asOf],[2,1,126,0,time(12)]);
  assert.equal(result.works.filter(row=>row.source==='history').length,2);
  assert.match(result.reason,/历史/);
  assert(!JSON.stringify(result).includes('private-key'));
});

test('a published photo with a local-only key is listed once, never counted toward attributed follows', () => {
  const draft={key:'private/folder/path',title:'图文',status:'published',platformWorkId:'',metrics:{views:27,likes:1},verifiedAt:time(12)};
  const result=read([],{posts:[draft,{...draft,metrics:{...draft.metrics,followers:1}}]});
  assert.deepEqual([result.unknown,result.paired,result.plays,result.followers],[1,0,null,null]);
  assert.deepEqual([result.works[0].plays,result.works[0].followers,result.works[0].workId],[27,null,null]);
  assert(!JSON.stringify(result).includes('private/folder/path'));
});

test('newer partial measurements do not overwrite paired measurements, even on a single merged row', () => {
  const value=read([metric({}),metric({collectedAt:time(13),plays:200,followers:6,
    metricObservedAt:{plays:time(11),followers:time(13)}}),metric({collectedAt:time(12),plays:400,followers:null})]);
  assert.deepEqual([value.plays,value.followers,value.perK,value.asOf],[100,2,20,time(10)]);
  const unpaired=read([metric({metricObservedAt:{plays:time(10),followers:time(12)}})]);
  assert.deepEqual([unpaired.paired,unpaired.unknown,unpaired.works[0].plays,unpaired.works[0].followers],[0,1,null,2]);
});

test('opposite offsets refer to a single exact collection time, distinct timestamps never combine', () => {
  const value=read([metric({plays:null}),metric({followers:null,collectedAt:'2026-12-10T08:00:00+08:00',plays:'300'})]);
  assert.deepEqual([value.paired,value.perK,value.asOf],[1,6.67,time(10)]);
  assert.equal(read([metric({plays:null}),metric({followers:null,collectedAt:time(11)})]).paired,0);
});

test('multiple owners are kept apart and only the explicit binding can select one', () => {
  const metrics=[metric({}),metric({accountId:'second',plays:2000,followers:7})];
  const unknown=read(metrics);
  assert.equal(unknown.paired,0);assert.match(unknown.reason,/多个账号/);
  const bound=read(metrics,{state:{account:'空间',douyinAccountId:'second',metrics}});
  assert.deepEqual([bound.paired,bound.plays,bound.followers,bound.works[0].source],[1,2000,7,'tracking']);
  assert(!JSON.stringify(bound).includes('second'));
});

test('draft edition IDs and published post keys identify runs, mismatched workspace and stale draft IDs cannot', () => {
  const runs=[{...run('r1'),draftId:''},run('r2','B'),{...run('r3'),account:'旧空间'}];
  const drafts=[{id:'d1',sourceEditionId:'r1',platformWorkId:'123'},{id:'d3',sourceEditionId:'r3'}];
  const metrics=[metric({draftId:'d1'}),metric({draftId:'d1',platformWorkId:'555'}),
    metric({draftId:'d3',platformWorkId:'777'}),metric({draftId:'d-r3',platformWorkId:'888'})];
  const posts=[{key:'p-r2',status:'published',platformWorkId:'124',verifiedAt:time(11),metrics:{views:40,followers:1}}];
  const value=read([],{runs,posts,state:{metrics,drafts,account:'空间'}});
  assert.deepEqual(value.works.map(row=>row.runId),['r2','r1']);
  assert.deepEqual([value.variants.A.works,value.variants.B.works],[1,1]);
  assert.equal(value.preferredVariant,'');
});

test('latest paired cumulative values replace repeated work observations and manual records never double-count tracking', () => {
  const runs=[run('r1'),run('r2','B'),{...run('r3'),account:'旧空间'}];
  const observations=[manual('r1','123',250,3,11),manual('r1','123',200,2,10),manual('r1','123',450,null,14),
    manual('r2','9988776655443322110',120,8),manual('r3','777',1200,99),manual('removed','555',100,2)];
  const before=structuredClone({runs,observations});
  const result=read([metric({draftId:'d-r1'})],{runs,observations});
  assert.deepEqual([result.paired,result.plays,result.followers,result.perK],[2,370,11,29.73]);
  assert.equal(result.works[0].source,'manual');
  assert.equal(result.works[1].workId,'9988776655443322110');
  assert.deepEqual({runs,observations},before);
});

test('ambiguous run bindings count a work only once and do not credit either variant', () => {
  const result=read([],{runs:[run('a'),run('b','B')],observations:[manual('a','333',100,1),manual('b','333',180,2,12)]});
  assert.equal(result.paired,1);
  assert.deepEqual([result.works[0].runId,result.works[0].variant,result.works[0].seriesId],[null,null,null]);
});

test('malformed values, inaccurate numeric work IDs and future dates cannot drive growth', () => {
  const observations=[...['',false,-1,Number.MAX_SAFE_INTEGER+1,'1.5','2e3',NaN].map((v,i)=>manual('a',String(i+1),30,v)),
    manual('a','88',500,30,20),manual('a','not-a-number',90,20),manual('a',1e19,90,20)];
  const result=read([],{observations,runs:[run('a')]});
  assert.equal(result.paired,0);assert.equal(result.unknown,7);
});

test('variant choice is gated by distinct runs, plays, follows and meaningful margins within one series', () => {
  const sample=(a,b,plays=1000,repeated=false)=>{
    const runs=[run('extra','B','older')],observations=[manual('extra','999',10000,900)];
    for (const [key,n] of [['A',a],['B',b]]) for (let i=0;i<3;i++){
      const id=key+i;
      runs.push(run(id,key));
      observations.push(manual(repeated ? key+'0' : id,String(100+runs.length),plays,n));
    }
    return read([],{runs,observations});
  };
  assert.equal(sample(9,2).preferredVariant,'A');
  assert.equal(sample(2,9).preferredVariant,'B');
  assert.equal(sample(0,1).preferredVariant,'');
  assert.equal(sample(9,2,100).preferredVariant,'');
  assert.equal(sample(20,21).preferredVariant,'');
  assert.equal(sample(2,1,2000).preferredVariant,'');
  assert.equal(sample(9,2,1000,true).preferredVariant,'');
  assert.deepEqual(sample(9,2).variants.A,{works:3,plays:3000,followers:27,perK:9});
});
