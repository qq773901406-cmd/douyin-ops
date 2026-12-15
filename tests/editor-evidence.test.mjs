import test from 'node:test';
import assert from 'node:assert/strict';
import {editorEvidence} from '../server/editor-evidence.mjs';
import {changeExperiment} from '../server/hook-experiments.mjs';
import {updateWindows} from '../server/growth-signals.mjs';

const now=Date.parse('2026-12-16T00:05:00+08:00'),day=86400000;
const ago=days=>new Date(now-days*day).toISOString();
const account='account-do-not-send',series='episode-do-not-send';
const run={
  id:'draft-do-not-send',account,startedAt:ago(0),status:'review',episode:{seriesName:series},
  content:{title:'小学徒冲出最后一个弯',hook:'先松手，再加速。',caption:'第一圈过弯，车轮几乎擦到路沿。\n下集来试另一个弯。',
    beats:['小车起步','弯道减速','过桥以后加速']}
};
function evidence(fields={}){
  const data={now,run,...fields},copy=structuredClone(data);
  const result=editorEvidence(data);
  assert.deepEqual(data,copy);
  assert.ok(result.signals.length<=4);
  assert.ok(result.checks.length>=3&&result.checks.length<=4);
  for(const item of result.checks)assert.ok(item.label&&item.detail&&['info','warn','ok'].includes(item.tone));
  assert.ok(result.note&&result.note.length<=36&&result.next);
  assert.doesNotMatch(JSON.stringify(result),/do-not-send|https?:\/\/|@\w|raw-private|7788000|<script>/);
  return result;
}

function observations(){
  return updateWindows([],Array.from({length:6},(_,i)=>({
    series,workId:'7788000'+i,title:'raw-private',publishedAt:ago(i+4),observedAt:ago(i+1),
    plays:1000,followers:i<3?10:2
  })),now);
}
function experiment(works){
  const items=changeExperiment([],{op:'create',topic:'山路挑战',series,hookA:'试试第一圈？raw-private',hookB:'先看最后一圈。'},works,now-day*12);
  return changeExperiment(items,{op:'group',id:items[0].id,
    assignments:works.map((w,i)=>({group:i<3?'A':'B',workId:w.workId}))},works,now);
}

test('uses the public caption rather than the unchanged film hook to detect filler and a visual action',()=>{
  const data={...run,episode:undefined,content:{...run.content,title:'生活中的真实瞬间',
    caption:'在快节奏的生活中，人们总会错过细节。后面发生了什么？',beats:['街角的车站','松手后书本掉落','人群回头']}};
  const result=evidence({run:data});
  assert.match(result.note,/第 2 段.*松手/);
  assert.equal(result.checks.filter(x=>x.tone==='warn').length,2);
  assert.deepEqual(result.signals,[]);
  assert.match(evidence({run:{...data,content:{...data.content,caption:'一翻开就看到夹在书里的车票。让我们一起感受生活。'}}}).checks[1].label,/正文/);
  assert.match(evidence({run:{...data,content:{...data.content,caption:'窗外的车站总有人在来回走动而桌上原本紧闭的书被路过的人不小心打翻在地上。'}}}).checks[1].detail,/字/);
});

test('keeps the recorded ballot intact, checks the order, and never opens a new vote in the finale',()=>{
  const poll={...run,episode:{seriesName:series,coast:{options:['远山','海岛']}},
    content:{...run.content,title:'远山还是海岛',caption:'《风景》第 3 集\n\n我想试一次。\nA 远山 / B 海岛'}};
  const result=evidence({run:poll});
  assert.equal(result.checks[0].tone,'ok');
  assert.match(result.note,/二选一/);
  assert.match(result.checks[2].detail,/票规则/);
  assert.match(result.next,/片尾/);
  for(const caption of ['B 远山 / A 海岛','A 海岛 / B 远山','A 远山']){
    const changed={...poll,content:{...poll.content,caption}};
    assert.equal(evidence({run:changed}).checks[0].tone,'warn');
  }
  const final=evidence({run:{...poll,episode:{coast:{options:[]}}}});
  assert.match(final.checks[2].detail,/不新增投票/);
  assert.doesNotMatch(final.next,/计票/);
});

test('similarity covers only separate recent manuscripts and collapses edits, retries and punctuation',()=>{
  const revision={...run,editedFrom:'prior'};
  const ignored=[
    {...run,id:'prior',editedFrom:'original'},{...run,id:'original'},
    {...run,id:'sibling',retryId:'original'},{...run,id:'child',editedFrom:run.id},
    {...run,id:'outside',episode:{seriesName:'其他栏目'}},{...run,id:'other-account',account:'乙'},
    {...run,id:'foreign',accountChanged:true},{...run,id:'old',startedAt:ago(31)},
    {...run,id:'future',startedAt:ago(-1)},{...run,id:'bad',status:'failed'}
  ];
  assert.ok(!evidence({run:revision,history:ignored}).checks.some(c=>c.label==='近期相似稿'));
  const match={...run,id:'independent',status:'accepted',startedAt:ago(1),content:{...run.content,title:run.content.title+'！'}};
  const result=evidence({run:revision,history:[...ignored,match,{...match,id:'other-edition',editedFrom:match.id}]});
  assert.match(result.checks[3].detail,/标题与 1 份接近，首句与 1 份接近/);
  assert.match(result.note,/本期独有/);
});

test('audience evidence accepts only relevant recent canonical aggregates with unambiguous linked works',()=>{
  const works=observations(),source=works[0].workId;
  const demand={topic:'漂移过弯技巧',count:3,workIds:[source],comment:'raw-private @follower'};
  const profile={account,works,commentsAt:ago(1),sampledComments:10,demands:[demand]};
  assert.match(evidence({profile}).signals.join(''),/3 位观众.*过弯/);
  for(const changed of [
    {account:'外部账号'},{commentsAt:ago(9)},{commentsAt:ago(-1)},{sampledComments:2},
    {works:[...works,works[0]]},{works:[{...works[0],visibility:'restricted'}]},
    {works:[{...works[0],series:'其他栏目'}]},{works:[{...works[0],publishedAt:ago(31)}]},
    {demands:[{...demand,topic:'猫咪日常续集'}]},{demands:[{...demand,topic:'过弯 @somebody https://example.com'}]},
    {demands:[{...demand,workIds:[source,'not-synced']}]}
  ])assert.doesNotMatch(evidence({profile:{...profile,...changed}}).signals.join(''),/位观众/);
});

test('recomputes a same-series 72 h winner and ignores stale, partial and archived experiments',()=>{
  const works=observations(),experiments=experiment(works);
  const profile={account,works,experiments};
  const signals=evidence({profile}).signals.join('');
  assert.match(signals,/72 小时对照中，A 组每千播放多吸粉 8 人/);
  assert.match(signals,/提问/);
  assert.match(signals,/合计播放计算，每千播放吸粉 6 人/);
  const [e]=experiments;
  for(const changed of [
    {experiments:[{...e,archivedAt:ago(1)}]},{experiments:[{...e,series:'其他栏目'}]},
    {experiments:[{...e,createdAt:ago(31)}]},{experiments:[{...e,createdAt:ago(-1)}]},
    {experiments:[{...e,assignments:[...e.assignments,e.assignments[0]]}]},
    {works:works.slice(1)},{works:[...works.slice(1),{...works[0],h72:null}]},{works:[]}
  ])assert.doesNotMatch(evidence({profile:{...profile,...changed}}).signals.join(''),/对照中/);
});

test('Beijing account totals are contextual only, never attributed to this video or extrapolated from missing counts',()=>{
  const weekly={end:'2026-12-15',plays:3000,net:0,visits:50,advice:'<script>raw-private'};
  assert.match(evidence({growth:{weekly}}).signals.join(''),/账号.*未转正/);
  for(const changed of [{end:'2026-12-16'},{end:'2026-12-08'},{visits:null},{net:null},{plays:0}])
    assert.doesNotMatch(evidence({growth:{weekly:{...weekly,...changed}}}).signals.join(''),/账号/);
  assert.doesNotMatch(evidence({profile:{account:'其他'},growth:{weekly}}).signals.join(''),/账号/);
  assert.doesNotMatch(evidence({run:{...run,accountChanged:true},growth:{weekly}}).signals.join(''),/账号/);
});

test('24 h fallback stays separate from mature data and rounds after summing exact counters',()=>{
  const works=updateWindows([],[
    {series,workId:'121',publishedAt:ago(2),observedAt:ago(1),plays:1000,followers:2},
    {series,workId:'122',publishedAt:ago(2),observedAt:ago(1),plays:199000,followers:199},
    {series,workId:'123',publishedAt:ago(2),observedAt:ago(1),plays:1000,followers:null}
  ],now);
  assert.match(evidence({profile:{works}}).signals.join(''),/2 条有效的 24 小时.*1\.01 人。仅为早期/);
  const mixed=evidence({profile:{works:[...works,...observations()]}}).signals.join('');
  assert.match(mixed,/6 条有效的 72 小时.*6 人/);
  assert.doesNotMatch(mixed,/早期/);
});
