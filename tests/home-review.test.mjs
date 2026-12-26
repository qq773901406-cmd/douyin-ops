import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {AutopilotService} from '../server/autopilot-service.mjs';
import {buildPulse} from '../public/pulse-model.js';
import {dashboard,nextAction} from '../public/dashboard.js';
import {seriesHandoff} from '../public/editorial-model.js';
import {createEditorial} from '../public/editorial.js';

const item=()=>({id:randomUUID(),status:'review',title:'地图 <img onerror="bad">',poster:true,video:true});
function fixture(){
  const r=item();
  const autopilot={ok:true,account:'演示',enabled:true,time:'09:00',scheduler:{running:true},
    coast:{episode:1,kind:'地图',runId:r.id,stage:'review'},runs:[r],week:{end:'2026-12-14',net:0,visits:65}};
  return {autopilot,state:{account:'演示',drafts:[],videos:[]},automation:{items:[],config:{enabled:false}},
    operations:{tasks:[]},production:{runs:[]},posts:[],now:'2026-12-15T00:00:00Z'};
}
test('home includes AI inbox, shows current action without guessing account or results',()=>{
  const input=fixture(),ap=input.autopilot,r=ap.runs[0];
  ap.runs.push({...r},{...item(),accountChanged:true},{...item(),status:'shelved'},{...item(),status:'failed'});
  input.state.drafts.push({id:'draft1',status:'待检查',title:r.title});
  let pulse=buildPulse(input);
  assert.equal(pulse.counts.waiting,2);
  assert.equal(pulse.counts.published,0);
  assert.equal(pulse.counts.scheduled,0);
  assert.equal(pulse.attention.find(a=>a.runId===r.id).page,'autopilot');
  const html=dashboard({...input,pulse});
  assert.match(html,new RegExp('data-go="autopilot" data-run="'+r.id+'"'));
  assert.match(html,/自动发布已关闭/);
  assert.match(html,/含 1 份 AI 稿件/);
  assert.match(html,/七日净增粉丝/);
  assert.doesNotMatch(html,/<img onerror/);
  input.state.account='其他账号';
  pulse=buildPulse(input);
  assert.equal(pulse.counts.waiting,1);
  assert.deepEqual(pulse.missingSources,['autopilot']);
  input.autopilot=null;
  assert.equal(buildPulse(input).complete,false);
});
test('home has a single daily action, quick plan, inbox and calendar without the duplicate launcher or gallery',()=>{
  const input=fixture(),workspace=createEditorial({getState:()=>input.state});
  const header=workspace.start('home');
  assert.match(header,/data-refresh/);
  assert.match(header,/data-phone-pair/);
  assert.doesNotMatch(header,/data-create|data-go="(?:video|autopilot)"/);
  input.autopilot.advice={pending:2};
  input.posts=[{key:'local_image',title:'相册',status:'prepared',coverUrl:'https://img.douyincdn.com/example.jpg',imageAvailable:true}];
  const html=dashboard({...input,pulse:buildPulse(input)});
  assert.equal(html.match(/class="pulse-focus"/g)?.length,1);
  assert.equal(html.match(/data-quick-plan/g)?.length,1);
  assert.match(html,/data-go="growth" data-section="account"/);
  assert.match(html,/class="df-card pulse-review"/);
  assert.match(html,/class="df-card pulse-calendar"/);
  assert.match(html,/data-post="local_image"/);
  assert.doesNotMatch(html,/pulse-(?:stats|shortcuts|posts)|data-cover-src|img\.douyincdn\.com/);
});
test('compact home keeps the critical queue visible, with actionable, filtered and expanded views',()=>{
  const input=fixture();
  input.operations.tasks=[{id:'warning',status:'unknown',name:'核实操作'}];
  input.state.drafts=Array.from({length:5},(_,i)=>({id:'row'+i,title:'预览'+i,status:'待检查'}));
  const pulse=buildPulse(input),html=dashboard({...input,pulse});
  assert.match(html,/data-bucket="all" data-bucket-tab aria-pressed="true"/);
  assert.match(html,/data-go="operations" data-record="warning"/);
  assert.equal(html.match(/class="pulse-attention(?: |")/g)?.length,4);
  assert.match(html,/data-expand aria-expanded="false"/);
  const expanded=dashboard({...input,pulse,expanded:true});
  assert.match(expanded,/data-expand aria-expanded="true"/);
  assert.match(expanded,/data-plan="edit" data-id="row4"/);
  const filtered=dashboard({...input,pulse,bucket:'blocked'});
  assert.match(filtered,/data-record="warning"/);
  assert.doesNotMatch(filtered,/data-plan="edit"/);
});
test('compact calendar preserves local and confirmed schedule labels and avoids a false all-clear on failed reads',()=>{
  const input=fixture();
  input.posts=[{key:'scheduled',status:'scheduled',proposedAt:'2026-12-16T09:00:00+08:00',title:'排期图文'}];
  input.state.drafts=[{id:'local',status:'待检查',title:'本地计划',scheduledAt:'2026-12-16T09:30:00+08:00'}];
  const html=dashboard({...input,pulse:buildPulse(input),dayIndex:1});
  assert.match(html,/data-day-index="1"/);
  assert.match(html,/平台已排期/);
  assert.match(html,/本地拟排期/);
  input.autopilot=null;input.automation=null;
  const partial=dashboard({...input,pulse:buildPulse(input)});
  assert.match(partial,/class="pulse-partial"/);
  assert.match(partial,/自动发布状态未知/);
  assert.doesNotMatch(partial,/自动发布已关闭|data-quick-plan|pulse-weekly/);
});
test('review filters preserve unresolved records and distinguish delivery from publication',()=>{
  const input=fixture(),ap=input.autopilot;
  const u={...item(),status:'uncertain',title:'收稿未确认'};
  ap.runs.push(u);
  const pulse=buildPulse(input);
  assert.equal(nextAction(ap).runId,u.id);
  assert.equal(pulse.counts.blocked,1);
  assert.equal(pulse.counts.waiting,1);
  assert.equal(pulse.counts.published,0);
  const filtered=dashboard({...input,pulse,bucket:'review'});
  assert.match(filtered,/data-bucket="review" data-bucket-tab aria-pressed="true"/);
  assert.doesNotMatch(filtered,/本地收稿未确认。先核对已有草稿/);
  assert.match(dashboard({...input,pulse,bucket:'blocked'}),/本地收稿未确认。先核对已有草稿/);
});
test('accepted editions link local draft and poster by immutable IDs only',()=>{
  const input=fixture(),r=input.autopilot.runs[0];
  Object.assign(r,{status:'accepted',postKey:'local_'+r.id,draftId:'ai-video-'+r.id});
  input.state.drafts.push({id:r.draftId,status:'待检查',title:'影片',sourceEditionId:r.id});
  input.posts.push({key:r.postKey,status:'prepared',title:'同稿海报',imageAvailable:true});
  let pulse=buildPulse(input);
  assert.equal(pulse.counts.waiting,1);
  assert.equal(pulse.attention[0].draftId,r.draftId);
  assert.equal(pulse.attention[0].page,'publish');
  input.posts[0].status='draft';
  assert.equal(buildPulse(input).counts.waiting,1);
  input.posts[0].status='published';
  pulse=buildPulse(input);
  assert.equal(pulse.counts.published,1);
  assert.equal(pulse.counts.waiting,1);
  input.posts[0].status='prepared';
  input.state.drafts[0].sourceEditionId='unrelated';
  assert.equal(buildPulse(input).counts.waiting,2);
});
test('稿件关联有冲突时保留两条独立待办，其他账号和缺失来源也不自动合并',()=>{
  for (const issue of ['unknown-queue','wrong-draft','other-account','duplicate-poster','duplicate-draft']) {
    const input=fixture(),r=input.autopilot.runs[0];
    Object.assign(r,{status:'accepted',postKey:'local_'+r.id,draftId:'ai-video-'+r.id});
    const draft={id:r.draftId,status:'待检查',title:'影片',sourceEditionId:r.id};
    const post={key:r.postKey,status:'prepared',title:'海报',imageAvailable:true};
    input.state.drafts.push(draft);
    input.posts.push(post);
    if(issue==='unknown-queue')input.automation=null;
    if(issue==='wrong-draft')draft.accountChanged=true;
    if(issue==='other-account')post.account='其他';
    if(issue==='duplicate-poster')input.posts.push({...post});
    if(issue==='duplicate-draft')input.state.drafts.push({...draft});
    assert.equal(buildPulse(input).counts.waiting,2,issue);
  }
});

test('首页大批记录可分别翻页，短列表和收起状态照常显示',()=>{
  const data=fixture();
  data.autopilot.runs=[];
  data.state.drafts=Array.from({length:26},(_,i)=>({id:'row'+String(i).padStart(2,'0'),title:'样片 '+i,
    status:'待检查',scheduledAt:'2026-12-16T09:30:00+08:00'}));
  const pulse=buildPulse(data);
  const html=dashboard({...data,pulse,dayIndex:1,expanded:true,reviewPage:3,agendaPage:2});
  assert.equal(html.match(/class="pulse-attention(?: |")/g)?.length,2);
  assert.equal(html.match(/class="pulse-agenda-row"/g)?.length,12);
  assert.match(html,/data-pulse-jump="review"/);
  assert.match(html,/data-pulse-jump="agenda"/);
  assert.match(html,/data-plan="edit" data-id="row25"/);
  assert.doesNotMatch(html,/data-id="row01"/);
  const small=dashboard({...data,pulse,reviewPage:99,agendaPage:99,dayIndex:1});
  assert.equal(small.match(/class="pulse-attention(?: |")/g)?.length,4);
  assert.equal(small.match(/class="pulse-agenda-row"/g)?.length,2);
});

test('only a completed recovery clears its matching inactive Wan warnings, without changing the old receipts',()=>{
  const input=fixture();
  input.operations.tasks=[
    {id:'first',kind:'media.wan',status:'unknown',enabled:false},
    {id:'restore',kind:'media.wanRecover',input:{taskId:'first'},status:'requires_action',enabled:false},
    {id:'other',kind:'media.wan',status:'unknown',enabled:false}
  ];
  input.operations.runs=[{status:'failed',output:{originalTaskId:'first'}}];
  assert.equal(buildPulse(input).counts.blocked,3);
  const receipt=input.operations.runs[0];
  receipt.status='completed';
  assert.equal(buildPulse(input).counts.blocked,3);
  receipt.kind='media.wanRecover';
  receipt.output.remoteResubmitted=true;
  assert.equal(buildPulse(input).counts.blocked,3);
  receipt.output.remoteResubmitted=false;
  const before=structuredClone(input);
  const pulse=buildPulse(input);
  assert.equal(pulse.counts.blocked,1);
  assert.equal(pulse.attention.filter(a=>a.kind==='uncertain')[0].taskId,'other');
  assert.equal(pulse.counts.published,0);
  assert.deepEqual(before,input);
  input.operations.tasks[0].enabled=true;
  assert.equal(buildPulse(input).counts.blocked,2);
});
test('issue summary separates unverified results and expired plans, with exact record targets',()=>{
  const input=fixture();
  input.production.runs=[{id:'yesterday',status:'uncertain'}];
  input.automation.items=[{id:'old-plan',status:'pending',scheduledAt:'2026-12-13T06:00:00Z'}];
  input.operations.tasks=[{id:'op"42',status:'requires_action'}];
  const html=dashboard({...input,pulse:buildPulse(input),bucket:'blocked'});
  assert.match(html,/1 待核实 · 1 待重排/);
  assert.match(html,/data-go="production" data-record="yesterday"/);
  assert.match(html,/data-go="automation" data-record="old-plan"/);
  assert.match(html,/data-go="operations" data-record="op&quot;42"/);
});
test('series actions reflect binding, voting and finish without inventing a winner',()=>{
  const {autopilot:ap,automation}=fixture(),c=ap.coast;
  const action=()=>nextAction(ap,seriesHandoff(ap,automation));
  ap.runs[0].status='accepted';
  c.stage='bind';
  assert.equal(nextAction(ap).label,'绑定作品');
  Object.assign(c,{stage:'voting',canClose:false,reason:'票数相同'});
  // An unbound record or a copied reason alone cannot establish a tally.
  assert.match(action().detail,/核对当前账号/);
  ap.runs[0].draftId='ai-video-'+ap.runs[0].id;
  assert.match(action().detail,/需核对/);
  Object.assign(c,{complete:true,options:['沙漠拉力','雪山竞速'],counts:[4,4],total:8});
  assert.match(action().detail,/沙漠拉力 4 票 · 雪山竞速 4 票.*平票/);
  Object.assign(c,{canClose:true,leader:'沙漠拉力',counts:[5,4],total:9});
  assert.match(action().detail,/沙漠拉力 5 票 · 雪山竞速 4 票.*沙漠拉力暂时领先/);
  assert.doesNotMatch(action().detail,/胜出|获胜/);
  c.total=10;
  assert.doesNotMatch(action().detail,/领先|胜出/);
  c.total=9;
  ap.scheduler.hold='account';
  assert.doesNotMatch(action().detail,/5 票|领先|胜出/);
  delete ap.scheduler.hold;
  c.stage='finished';
  assert.equal(nextAction(ap).label,'复盘本季');
});
test('home service is local and excludes other accounts, text bodies, secrets and historical failures',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'doufeng-home-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const svc=new AutopilotService(dir,{workspace:{read:async()=>({value:{account:'演示'}})},
    originals:{snapshot:async()=>assert.fail('no full original scan')},inspect:()=>assert.fail('no model check')});
  const first=item(),other=item();
  await svc.store.update(s=>{
    s.runs.push({...first,account:'演示',content:{title:'焦点',caption:'不可导出正文'},owner:100,checksums:{poster:'不应暴露'}},
      {...other,account:'其他',content:{title:'其他账号'}},{...item(),account:'演示',status:'failed'});
  });
  const brief=await svc.home();
  assert.equal(brief.runs.length,1);assert.equal(brief.runs[0].id,first.id);assert.equal(brief.runs[0].poster,true);
  assert.equal(brief.issue,null);assert.doesNotMatch(JSON.stringify(brief),/不可导出|其他账号|不应暴露|owner/);
});
