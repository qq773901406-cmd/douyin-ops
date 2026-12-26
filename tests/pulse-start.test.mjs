import test from 'node:test';
import assert from 'node:assert/strict';
import {buildPulse} from '../public/pulse-model.js';

const account='示例工作区', since='2026-12-15', now='2026-12-16T15:30:00+08:00';
const old='2026-12-14T15:59:59.999Z', first='2026-12-14T16:00:00.000Z', future='2026-12-17T19:30:00';
const empty=()=>({
  since,now,state:{account,drafts:[],videos:[]},automation:{items:[]},posts:[],
  production:{runs:[]},operations:{tasks:[],runs:[]},autopilot:{account,runs:[]}
});

test('an inclusive Beijing start keeps the original receipts and never rolls forward',()=>{
  const input=empty();
  input.state.drafts=[
    {id:'oct',date:'2026/10/12',status:'待审核'},
    {id:'prior',createdAt:old,status:'待检查'},
    {id:'midnight',createdAt:first,status:'待检查'},
    {id:'legacy',date:'2026/12/15',status:'待审核'},
    {id:'old-published',date:'2026/11/5',scheduledAt:'2026/11/5',publishedAt:'2026/11/5',status:'已发布'},
    {id:'current-published',publishedAt:first,status:'已发布'}
  ];
  input.production.runs=[
    {id:'preview',day:'2026-10-22',previewOnly:true,status:'preview'},
    {id:'unknown',day:'2026-10-26',status:'failed',generationState:'uncertain',previewOnly:true},
    {id:'failed',startedAt:old,status:'failed'},
    {id:'recent-failure',startedAt:old,finishedAt:first,status:'failed'}
  ];
  input.posts=[
    {key:'batch_20261206_test',status:'draft'},
    {key:'batch_20261214_old',status:'prepared',proposedAt:first},
    {key:'local_old',status:'draft',createdAt:'2026-10-30T04:34:26.9039804Z'},
    {key:'local_changed',status:'draft',createdAt:old,updatedAt:first}
  ];
  input.autopilot.runs=[{id:'old',status:'review',startedAt:old},{id:'new',status:'review',startedAt:first}];
  input.autopilot.issue={id:'old-issue',startedAt:old,status:'failed'};
  const initial=structuredClone(input);
  const view=buildPulse(input);
  assert.deepEqual(view.counts,{waiting:4,blocked:2,published:1,scheduled:0});
  assert.deepEqual(view.attention.map(r=>r.id).sort(),[
    'autopilot:new:review','posts:batch_20261214_old:overdue','posts:local_changed:review',
    'production:recent-failure:blocked','state:legacy:review','state:midnight:review'
  ]);
  assert.deepEqual(buildPulse({...input,now:'2026-12-22'}).counts,view.counts);
  const full=buildPulse({...input,since:undefined});
  assert.equal(full.attention.find(r=>r.productionId==='unknown').kind,'uncertain');
  assert.equal(full.counts.published,2);
  assert.deepEqual(input,initial);
});

test('an unknown timestamp, a partial snapshot or an invalid start cannot clear a warning',()=>{
  const input=empty();
  input.state.drafts=[{id:'legacy',status:'待检查',date:'2026/2/30'}];
  input.automation.items=[{id:'missing',status:'uncertain'},{id:'future',status:'pending',createdAt:old,scheduledAt:'bad'}];
  input.posts=[{key:'unknown',status:'scheduled'}];
  input.production=null;
  input.autopilot.issue={id:'unknown-failure'};
  const result=buildPulse(input);
  assert.equal(result.counts.blocked,4);
  assert.equal(result.counts.waiting,1);
  assert.equal(result.complete,false);
  assert.ok(result.attention.some(a=>a.kind==='unavailable'&&a.page==='production'));
  input.state.drafts.push({id:'old',date:'2026/10/12',status:'待检查'});
  for(const invalid of ['bad','2026-02-30','2026-12-19','2026/12/15',null]){
    assert.deepEqual(buildPulse({...input,since:invalid}),buildPulse({...input,since:undefined}));
  }
});

test('all linked sources are inspected before filtering; new scheduling survives and prior publication remains authoritative',()=>{
  const input=empty();
  input.state.drafts=[
    {id:'first',sourceVideoId:'v1',createdAt:old,status:'待检查'},
    {id:'second',sourceVideoId:'v2',createdAt:old,status:'待检查'},
    {id:'third',createdAt:first,status:'待检查'}
  ];
  input.state.videos=[{id:'v1',status:'completed',createdAt:old},{id:'v2',status:'completed',createdAt:old}];
  input.automation.items=[
    {id:'expired',sourceDraftId:'first',status:'failed',scheduledAt:old},
    {id:'new-plan',sourceDraftId:'second',createdAt:old,status:'pending',scheduledAt:future},
    {id:'submitted',sourceDraftId:'third',status:'submitted',submittedAt:old}
  ];
  const v=buildPulse(input);
  assert.deepEqual(v.counts,{waiting:1,scheduled:1,published:0,blocked:0});
  assert.equal(v.attention[0].automationId,'new-plan');
  assert.equal(v.days[1].items[0].draftId,'second');
  assert.equal(v.days[1].items[0].videoId,'v2');
  input.automation.items[2].status='uncertain';
  assert.equal(buildPulse(input).attention.find(a=>a.automationId==='submitted').kind,'uncertain');
});

test('a disabled old operation leaves the inbox unless it has a current receipt; active schedules stay visible',()=>{
  const input=empty();
  input.operations.tasks=[
    {id:'old',enabled:false,status:'failed',createdAt:old},
    {id:'recent',enabled:false,status:'unknown',createdAt:old},
    {id:'active',enabled:true,status:'scheduled',createdAt:old,nextRunAt:future},
    {id:'missing',enabled:true,status:'scheduled',createdAt:old}
  ];
  input.operations.runs=[
    {id:'first',taskId:'old',status:'failed',finishedAt:old},
    {id:'last',taskId:'recent',status:'unknown',startedAt:first}
  ];
  const view=buildPulse(input);
  assert.deepEqual(view.attention.map(a=>a.taskId),['recent','missing']);
  assert.equal(view.days[1].items[0].taskId,'active');
  assert.equal(view.counts.scheduled,1);
});

function paired(){
  const data=empty();
  const id='demo',draftId='ai-video-'+id,postKey='local_'+id;
  const shared={title:'试拍',caption:'看看这一幕。',createdAt:first,aiGenerated:true};
  data.autopilot.runs.push({id,status:'accepted',draftId,postKey});
  data.state.drafts.push({...shared,id:draftId,pubTitle:shared.title,sourceEditionId:id,status:'待检查'});
  data.posts.push({...shared,key:postKey,account,status:'draft',imageAvailable:true,modified:false});
  data.automation.items.push({...shared,id:'queued',sourceDraftId:draftId,status:'pending'});
  return data;
}
test('only the unchanged local poster and matching pending edition share a single actionable queue target',()=>{
  const fixture=paired(), view=buildPulse(fixture);
  assert.equal(view.counts.waiting,1);
  assert.equal(view.attention.length,1);
  const r=view.attention[0];
  assert.equal(r.page,'automation');
  assert.equal(r.postKey,'local_demo');
  assert.equal(r.draftId,'ai-video-demo');
  assert.equal(r.automationId,'queued');
  for(const patch of [
    {modified:true},{caption:'已编辑'},{title:'独立图文'},{proposedAt:future},{account:'另一个工作区'},
    {editable:false},{platformWorkId:'external'},{aiGenerated:false},{scheduledAt:future},{approved:true}
  ]){
    const input=paired();
    Object.assign(input.posts[0],patch);
    assert.equal(buildPulse(input).counts.waiting,2,JSON.stringify(patch));
  }
  for(const patch of [{sourceEditionId:'other'},{account:'别的账号'},{pubTitle:'新标题'},{caption:'另一个结尾'}]){
    const input=paired();
    Object.assign(input.state.drafts[0],patch);
    assert.equal(buildPulse(input).counts.waiting,2);
  }
  for(const patch of [{title:'新标题'},{caption:'已改'},{scheduledAt:future},{account:'其它'},{approval:{}}]){
    const input=paired();
    Object.assign(input.automation.items[0],patch);
    assert.equal(buildPulse(input).counts.waiting,2);
  }
});
test('a submission, media problem or publishing receipt must not be inferred for the other format',()=>{
  for(const side of ['poster','video']){
    for(const status of ['published','submitted','uncertain','failed']){
      const input=paired();
      const [target,expected]=side==='poster'?[input.posts[0],'automation']:[input.automation.items[0],'douyin'];
      target.status=status;
      const v=buildPulse(input);
      assert.equal(v.counts.waiting,1);
      assert.equal(v.attention.find(r=>r.kind==='review').page,expected);
      assert.equal(v.counts.published,Number(status==='published'));
      assert.equal(v.counts.blocked,Number(['uncertain','failed'].includes(status)));
    }
  }
  const input=paired();
  input.posts[0].imageAvailable=false;
  const view=buildPulse(input);
  assert.equal(view.counts.waiting,1);
  assert.equal(view.attention.find(a=>a.kind==='missing-media').page,'douyin');
});
