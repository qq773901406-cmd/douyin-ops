import test from 'node:test';
import assert from 'node:assert/strict';
import {todayPicks} from '../server/today-picks.mjs';
import {growthSignals,updateWindows} from '../server/growth-signals.mjs';
import {desk} from './coast-desk.fixture.mjs';

const now=Date.parse('2026-12-15T00:05:00+08:00'),day='2026-12-15',hour=3600000;
const ago=hours=>new Date(now-hours*hour).toISOString(),account='测试空间';
const draft=(id,patch={})=>({id,status:'review',accountChanged:false,posterUrl:'/poster/'+id,startedAt:ago(1),
  content:{title:'选题'+id,caption:'本期演示'+id},...patch});
const pick=(runs,advisor={},growth={})=>todayPicks({ap:{account,runs,growth},advisor:{account,...advisor},now});
const ids=result=>result.map(r=>r.id);
const warn=label=>({checks:[{tone:'warn',label}]});

test('today picks only previewable, uncollected editions from the active account without mutating snapshots',()=>{
  const runs=[
    ...['running','failed','accepted','uncertain','rejected','cancelled','shelved','delivering'].map(status=>draft(status,{status})),
    draft('foreign',{accountChanged:true}),draft('foreign2',{account:'其他空间'}),
    draft('queued',{queueStatus:'pending'}),draft('saved',{draftId:'saved'}),draft('tracked'),
    draft('obsolete',{supersededBy:'new'}),draft('missing',{posterUrl:''}),draft('empty',{content:null}),
    draft('partial',{format:'both'}),draft('video',{posterUrl:'',videoUrl:'/film',startedAt:ago(5)}),
    draft('taken',{content:{title:'新标题',caption:'本期演示 accepted！'}}),
    draft('good',{content:{title:'新标题',caption:'本期演示foreign'}})
  ];
  const options={ap:{account,runs,growth:{tracked:[{runId:'tracked'}]}},now};
  const saved=structuredClone(options),result=todayPicks(options);
  assert.deepEqual(ids(result),['good','video']);
  assert.deepEqual(options,saved);
  assert.deepEqual(todayPicks({...options,ap:{account:'',runs}}),[]);
  assert.deepEqual(Object.keys(result[0]).sort(),['id','reason']);
  assert.match(result[0].reason,/暂无足够/);
});

test('review order respects current ballot and verified plans for the Beijing date, not merely matching titles',async t=>{
  const {ap}=await desk(t,{now:()=>now});
  const view=await ap.snapshot(),race=view.runs[0];
  const manual=draft('planned',{advisorPlanId:'plan',startedAt:ago(1)});
  const plan={kind:'topic',date:day,id:'plan',status:'produced',runId:manual.id,title:race.content.title};
  const rank=(p,other={})=>todayPicks({ap:{...view,runs:[manual,race]},now,advisor:{account:view.account,plans:[p],...other}});
  assert.deepEqual(ids(rank(plan)),[manual.id,race.id]);
  assert.match(rank(plan)[0].reason,/已采纳/);
  for(const changes of [{date:'2026-12-14'},{date:'2026-12-16'},{status:'review'},{id:'other'},{status:'discarded'}]){
    const [top]=rank({...plan,...changes});
    assert.equal(top.id,race.id);
    assert.match(top.reason,/下一张地图/);
  }
  assert.equal(rank(plan,{account:'其他空间'})[0].id,race.id);
  assert.match(rank({kind:'task',stage:'review',status:'approved',date:day,runId:race.id})[0].reason,/已采纳/);
  assert.deepEqual(todayPicks({ap:{...view,growth:{coast:{...view.growth.coast,stage:'voting'}}},now}),[]);
  assert.deepEqual(todayPicks({ap:{...view,growth:{coast:{...view.growth.coast,runId:'other'}}},now}),[]);
  const broken={...race,editor:warn('投票选项')};
  assert.equal(todayPicks({ap:{...view,runs:[broken,manual]},now})[0].id,manual.id);
  const finale={...race,episode:{...race.episode,episode:4,coast:{kind:'收官',options:[]}}};
  const [final]=todayPicks({ap:{...view,runs:[finale],growth:{coast:{...view.growth.coast,episode:4}}},now});
  assert.match(final.reason,/收官/);
  assert.doesNotMatch(final.reason,/下一集|下集/);
});

function evidence(){
  const raw=[];
  for(const window of [72,24]){
    for(let n=0;n<4;n++){
      const age=24*(4+n);
      raw.push({workId:String(window*100+n),publishedAt:ago(age),observedAt:ago(age-window),
        title:'拍摄分镜',series:n?'历史':'样本'+window,plays:1000,followers:n?2:(window===72?7:13)});
    }
  }
  const signals=growthSignals(updateWindows([],raw,now),now);
  assert.equal(signals.recommendations.length,2);
  return {signals,works:signals.reviews};
}

test('a mature recommendation precedes a larger early signal, without leaking account totals or unlinked observations',()=>{
  const data=evidence(),early=draft('24',{episode:{seriesName:'样本24'}}),mature=draft('72',{episode:{seriesName:'样本72'}});
  const result=pick([early,mature],data);
  assert.deepEqual(ids(result),['72','24']);
  assert.match(result[0].reason,/72 小时每千播放吸粉 7 人.*中位数为 2/);
  assert.match(result[1].reason,/24 小时每千播放吸粉 13 人.*早期/);
  for(const broken of [{account:'其他空间'},{works:[]},{works:data.works.map(w=>({...w,publishedAt:ago(31*24)}))},
      {works:data.works.map(w=>({...w,accountChanged:true}))},{works:[...data.works,...data.works]},
      {works:data.works.map(w=>({...w,series:'同名作品的另一栏目'}))}]){
    const [fallback]=pick([mature],{...data,...broken,weekly:{net:999}});
    assert.doesNotMatch(fallback.reason,/每千|中位数|999/);
  }
});

test('only recent linked audience aggregates promote a matching draft, never raw comments or mixed sources',()=>{
  const series='山路周记',run=draft('漂移',{episode:{seriesName:series},startedAt:ago(36)});
  const work={series,workId:'1975',publishedAt:ago(66),visibility:'public'};
  const demand={topic:'漂移过弯技巧',count:3,workIds:['1975'],comment:'私人留言'};
  const profile={works:[work],commentsAt:ago(2),demands:[demand],sampledComments:5};
  const compare=extra=>pick([draft('new'),run],{...profile,...extra});
  const [top]=compare({});
  assert.equal(top.id,run.id);
  assert.match(top.reason,/3 位观众.*漂移过弯/);
  assert.doesNotMatch(top.reason,/私人留言|1975/);
  for(const missing of [{commentsAt:ago(169)},{commentsAt:ago(-1)},{sampledComments:2},
    {demands:[{...demand,accountChanged:true}]},{demands:[{...demand,topic:'漂移私信'}]},
    {works:[{...work,series:'别的栏目'}]},{works:[{...work,platform:'bilibili'}]},
    {demands:[{...demand,workIds:['1975','1976']}]}])assert.equal(compare(missing)[0].id,'new');
});

test('cooldown only lowers the automatic priority and never removes a candidate or overrides a plan',()=>{
  const series='对照栏目',school=draft('new',{episode:{seriesName:series,seriesId:'series'},advisorPlanId:'slot'});
  const other=draft('other',{startedAt:ago(2)});
  const advisor={autoReduce:true,signals:{cooldowns:[{series,until:ago(-24*3)}]}};
  const rank=patch=>pick([other,school],{...advisor,...patch},{enabled:true,seriesId:'series'});
  assert.deepEqual(ids(rank({})),['other','new']);
  assert.match(rank({})[1].reason,/降频/);
  assert.equal(rank({autoReduce:false})[0].id,'new');
  assert.equal(rank({plans:[{id:'slot',date:day,kind:'series',status:'produced',runId:'new'}]})[0].id,'new');
});

test('the shortlist is stable, capped at three and avoids duplicate editions and warnings',()=>{
  const prepared=draft('prepared',{dailyPick:{key:'K'},startedAt:ago(72)});
  const runs=[draft('duplicate',{content:{...prepared.content,title:'另一个标题'}}),
    draft('w',{editor:warn('标题偏泛')}),draft('recent',{editor:warn('近期相似稿')}),
    draft('b'),prepared,draft('a')];
  const current={decision:{key:'K',day}};
  assert.deepEqual(ids(pick(runs,current)),['prepared','a','b']);
  assert.deepEqual(pick([...runs].reverse(),current),pick(runs,current));
  assert.equal(pick(runs,{decision:{key:'K',day:'2026-12-14'}})[0].id,'a');
});
