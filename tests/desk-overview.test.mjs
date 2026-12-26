import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {desk} from './coast-desk.fixture.mjs';
import {TodayDesk} from '../server/today-desk.mjs';
import {GrowthAdvisor} from '../server/growth-advisor.mjs';
import {AutomationService} from '../server/automation-service.mjs';
import {editorialReads} from '../public/editorial.js';

const now=()=>Date.parse('2026-12-15T21:15:00+08:00');
async function setup(t){
  const blocked=()=>assert.fail('overview must not collect, approve, schedule or publish');
  const f=await desk(t,{now,feed:blocked,inspect:blocked,renderer:blocked});
  const {root,ap,workspace,first}=f;
  const automation=ap.automation=new AutomationService(root);
  automation.workspace=workspace;
  automation.editions=ap.store;
  automation.approve=blocked;
  automation.publisher={publish:blocked};
  ap.advisor=new GrowthAdvisor(root,{autopilot:ap,now,collect:blocked,brain:blocked});
  const today=new TodayDesk(ap);
  const publication=read=>automation.snapshot({read});
  const {account}=(await workspace.read()).value;
  await automation.store.update(q=>{
    Object.assign(q.config,{reviewSince:'2026-12-14',reviewWorkspace:account});
    q.items.push({id:randomUUID(),sourceDraftId:'ai-video-'+first.id,sourcePath:'sample',sourceSize:1,
      sourceMtime:1,fileName:'sample.mp4',status:'pending',title:'验收',caption:'演示',createdAt:new Date(now()).toISOString()});
  });
  return {...f,today,publication,automation};
}

test('one read per ledger per refresh, with a fresh account check and unchanged full views',async t=>{
  const {today,publication,ap,automation,workspace}=await setup(t);
  const summary=await today.summary(),shortlist=await today.view(),queue=await publication();
  const stores=[ap.store,ap.advisor.store,automation.store];
  const spies=[...stores.map(store=>t.mock.method(store,'read')),t.mock.method(ap.originals,'snapshot'),
    t.mock.method(workspace,'read')];
  const data=await today.overview(publication);
  assert.deepEqual(spies.map(fn=>fn.mock.callCount()),[1,1,1,1,2]);
  assert.deepEqual(data.home,{ok:true,...summary});
  assert.deepEqual(data.today,{ok:true,...shortlist});
  assert.equal(data.automation.items[0].sourceIssue,queue.items[0].sourceIssue);
  assert.equal(data.automation.items[0].caption,queue.items[0].caption);
  assert(!('sourcePath' in data.automation.items[0]));
  assert(!('events' in data.automation));
  assert.equal(data.automation.items.length,1);
  assert.equal(data.automation.revision,data.home.queueRevision);
  assert.equal(data.today.revision,data.home.revision);
  assert.deepEqual(data.posts,{ok:true,posts:[]});
  await automation.store.update(q=>{q.items[0].title='已修改';});
  const second=await today.overview(publication);
  assert.notEqual(second.home.queueRevision,data.home.queueRevision);
  assert.equal(second.automation.items[0].title,'已修改');
  assert.equal(data.automation.items[0].title,'验收');
});

test('slow panels cannot return a mixed account overview and the following refresh is independent',async t=>{
  const {today,publication,workspace,ap}=await setup(t);
  const changed=async read=>{
    await read(workspace);
    const queue=await publication(read);
    await workspace.update(w=>{w.account='另一个工作区';});
    return queue;
  };
  await assert.rejects(today.overview(changed),{status:409});
  const next=await today.overview(publication);
  assert.equal(next.today.account,'另一个工作区');
  assert.equal(next.home.account,next.today.account);
  assert.deepEqual(next.home.runs,[]);
  assert.equal(next.today.choices.length,0);
  assert.equal((await ap.store.read()).value.runs.length,1);
});

test('failed sources stay isolated with no raw exceptions, then recover without a restart',async t=>{
  const {today,publication,ap}=await setup(t);
  const error=()=>{throw Error('sensitive-source-detail');};
  const mock=t.mock.method(ap.originals,'snapshot',error);
  const partial=await today.overview(publication);
  assert.equal(mock.mock.callCount(),1);
  assert.equal(partial.posts,null);
  assert.equal(partial.today,null);
  assert.equal(partial.home.ok,true);
  assert.equal(partial.automation.ok,true);
  assert.doesNotMatch(JSON.stringify(partial),/sensitive-source-detail/);
  mock.mock.restore();
  const next=await today.overview(async()=>error());
  assert.equal(next.posts.ok,true);
  assert.equal(next.today.ok,true);
  assert.equal(next.automation,null);
  assert.doesNotMatch(JSON.stringify(next),/sensitive-source-detail/);
});

test('a cutoff hides old suggestions but retains uncertain work, active runs, fresh revisions and delivery links',async t=>{
  const {ap,source}=await setup(t);
  const rows=['review','accepted','running','delivering','uncertain','review'].map(status=>({
    id:randomUUID(),account:source.account,status,day:'2026-12-10',startedAt:'2026-12-10T00:00:00Z',
    finishedAt:'2026-12-10T00:05:00Z',content:{title:'历史稿'},topic:{title:'历史选题'}
  }));
  rows[1].draftId='ai-video-'+rows[1].id;
  rows.at(-1).finishedAt='2026-12-13T16:00:00Z';
  await ap.store.update(s=>{s.runs.push(...rows);});
  const home=await ap.home(),snapshot=await ap.snapshot();
  assert.deepEqual(home.runs.map(r=>r.id),[source.id,...rows.slice(1).map(r=>r.id)]);
  assert.deepEqual(snapshot.runs.map(r=>r.id),[source.id,...rows.slice(2).map(r=>r.id)]);
  assert.equal(home.runs[1].draftId,rows[1].draftId);
  assert.equal((await ap.store.read()).value.runs.length,7);
});

test('home loads three requests with partial results and falls back only on an absent endpoint',async()=>{
  const calls=[],headers=[];
  const request=async (path,view)=>{
    calls.push(path);headers.push(view);
    if(path==='autopilot/overview')return {ok:true,posts:{ok:true},home:{ok:true},today:null,automation:{ok:true}};
    return path;
  };
  const result=await Promise.allSettled(editorialReads('home',request));
  assert.deepEqual(calls,['autopilot/overview','daily-production','operations']);
  assert.deepEqual(headers,[undefined,{'X-Doufeng-Daily-View':'desk'},{'X-Doufeng-Operations-View':'desk'}]);
  assert.deepEqual(result.map(r=>r.status),['fulfilled','fulfilled','fulfilled','fulfilled','fulfilled','rejected']);
  for(const status of [404,403,409,500]){
    const paths=[];
    const legacy=await Promise.allSettled(editorialReads('home',async path=>{
      paths.push(path);
      if(path==='autopilot/overview')throw Object.assign(Error('missing'),{status});
      return path;
    }));
    if(status===404)assert.deepEqual(legacy.map(r=>r.value),
      ['original-posts','automation','daily-production','operations','autopilot/home','autopilot/today']);
    else assert.equal(legacy.filter(r=>r.status==='rejected').length,4);
    assert.equal(paths.length,status===404?7:3);
  }
  calls.length=0;
  await Promise.all(editorialReads('insights',request));
  await Promise.all(editorialReads('douyin',request));
  assert.deepEqual(calls,['original-posts','original-posts','automation']);
});
