import test from 'node:test';
import assert from 'node:assert/strict';
import {analysisNav,findTools,navigation,navNames,primary,sectionFor,toolList} from '../public/workspace-navigation.js';
import {quickPlan} from '../public/advisor.js';

test('five daily destinations, only the current group expands and the old pages stay discoverable',()=>{
  assert.deepEqual(primary,['home','autopilot','publish','advisor','knowledge']);
  const rail=navigation('home');
  assert.equal(rail.match(/data-page=/g).length,5);
  assert.match(rail,/data-open-search/);
  const all=toolList();
  for(const id of ['home','advisor','growth','autopilot','shop','operations','douyin','account','research','ideas','video','remix',
    'publish','automation','production','comments','tracking','knowledge','superagent','data','settings','live','tools','insights']){
    assert.ok(navNames[id],id);
    if(id!=='home')assert.ok(all.includes('data-destination="'+id+'"'),id);
    assert.ok(findTools(navNames[id]).some(r=>r.page===id));
    assert.equal(navigation(id).match(/class="nav-item active"/g).length,1);
  }
  const publish=navigation('automation');
  assert.match(publish,/data-page="automation" aria-current="page"/);
  assert.doesNotMatch(publish,/data-page="video"/);
  assert.match(navigation('growth','account'),/class="nav-item active" type="button" data-page="advisor"/);
  assert.match(navigation('growth'),/data-page="growth" aria-current="page"/);
});
test('search recognizes former names and routes to real tabs without reflecting the search text',()=>{
  for(const [query,page,section] of [['涨粉决策','advisor',''],['AI 自主运营','autopilot',''],['抖音工作台','douyin',''],
    ['每日自动发布','automation',''],['内容计划','advisor','plans'],['账号数据','growth','account'],['A/B','advisor','experiments'],
    ['CSV','advisor','reviews'],['运营任务中心','operations',''],['CLI','tools','']]){
    const [hit]=findTools(query);
    assert.equal(hit.page,page);assert.equal(hit.section,section);
    assert.equal(sectionFor(page,section),section);
  }
  assert.equal(sectionFor('advisor','__proto__'),'');
  assert.equal(toolList('<img>'),'');
  assert.match(analysisNav('reviews'),/data-go="growth" data-section="account"/);
  assert.match(analysisNav('account'),/data-go="advisor" data-section="plans"/);
});
test('home links to existing plans without asking the operator to generate a duplicate',()=>{
  assert.match(quickPlan({pending:0}),/data-quick-plan/);
  const booked=quickPlan({pending:1,booking:{tomorrow:{title:'<img>',status:'review'}}});
  assert.match(booked,/待审计划/);
  assert.match(booked,/data-section="plans"/);
  assert.match(booked,/&lt;img&gt;/);
  assert.doesNotMatch(booked,/data-quick-plan|<img>/);
});
