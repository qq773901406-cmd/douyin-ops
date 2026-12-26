import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {creationState, editionLabel, homeNeedsRefresh, openApiState, publicationState, seriesHandoff} from '../public/editorial-model.js';
import {dashboard} from '../public/dashboard.js';
import {buildPulse} from '../public/pulse-model.js';
import {reviewedForSchedule, scheduleElapsed} from '../shared/automation-model.mjs';
import {deskQueue} from '../server/desk-queue.mjs';

function fixture(){
  const id=randomUUID(),draftId='ai-video-'+id;
  const ap={
    account:'工作区甲',enabled:true,time:'09:00',revision:'r',queueRevision:'q',workspaceRevision:'w',advice:{revision:'ad'},
    series:'测试系列 · 观众决定',coast:{stage:'bind',episode:2,runId:id},
    scheduler:{running:true,hold:'series',today:'2026-12-26'},runs:[{id,draftId,status:'accepted'}]
  };
  const queue={
    config:{enabled:true,reviewWorkspace:ap.account,publishChannel:'openapi',accountId:'123',openApiAccountKey:'fingerprint'},
    openApi:{ready:false},scheduler:{running:true},revision:'q',
    items:[{id:randomUUID(),status:'pending',sourceDraftId:draftId,contentDeclaration:'ai-generated'}]
  };
  const desk={
    stage:'review',daily:true,account:ap.account,time:'09:00',revision:'r',day:ap.scheduler.today,
    choices:[{id:randomUUID(),title:'线上挑战',producedDay:'2026-12-15',caption:'试一下',canQueue:true,video:true}]
  };
  return {ap,queue,desk,production:{config:{enabled:false}}};
}

function approved(queue,scheduledAt){
  const c=queue.config;
  c.verifiedAt='2026-12-16T00:00:00Z';
  c.openApiWorkspace=c.reviewWorkspace;
  return {id:randomUUID(),title:'本机排期',status:'approved',scheduledAt,
    createdAt:'2026-12-16T01:00:00Z',approvedAt:'2026-12-16T01:01:00Z',
    approval:{accountId:c.accountId,accountKey:c.openApiAccountKey,publishChannel:'openapi',fromWorkbench:true,
      reviewWorkspace:c.reviewWorkspace,openApiWorkspace:c.openApiWorkspace,scheduleMode:'daily-time'}};
}

test('the compact calendar preserves approval, handoff and duplicate protection without sending paths or receipts',()=>{
  const {ap,queue,production}=fixture(),now=Date.parse('2026-12-26T04:00:00Z');
  const marker='omit-in-overview';
  queue.config.folder=marker;
  queue.events=[{text:marker}];
  queue.capabilities={creatorPackage:true};
  const pending={...queue.items[0],createdAt:new Date(now).toISOString(),aiGenerated:true,
    title:'决定下一张地图',caption:'投票文案',sourcePath:marker};
  const clear=approved(queue,'2026-12-26T12:00:00Z');
  queue.openApi={ready:true,accountId:'123',accountKey:'fingerprint',expiresAt:'2099-01-01T00:00:00Z'};
  const project=automation=>({
    status:publicationState(automation,production,ap.account,now),
    handoff:seriesHandoff(ap,automation),
    pulse:buildPulse({autopilot:ap,automation,production,now,state:{account:ap.account,drafts:[],videos:[]}})
  });
  const blocked={...pending,status:'failed',approval:{accountId:'123',sha256:marker},caption:marker};
  const variants=[
    pending,{...pending,sourceIssue:'已有平台记录'},{...pending,receipt:{path:marker}},
    {...pending,observedSubmission:{intentId:marker}},{...pending,queueArchivedAt:new Date(now).toISOString()},
    {...pending,openApiSubmission:{data:marker}},{...pending,status:'published',publishedUrl:marker},
    {...pending,status:'submitted',submittedAt:new Date(now).toISOString()},
    {...blocked,browserUpload:{startedAt:'1',uploadedAt:'2',sha256:marker}},
    {...blocked,message:'浏览器步骤 fill 未完成'},{...blocked,submitStartedAt:'1'},
    {...blocked,browserUpload:{startedAt:'1',effectState:'none'}},
    {...blocked,platformReview:{state:'published',data:marker}},
    {...clear,sourceDraftId:pending.sourceDraftId},{...clear,approval:{...clear.approval,accountKey:'changed'}},
    {...clear,openApiAttempts:[{itemId:marker}]},{...clear,evidence:{id:marker}},
    {...clear,platformTrackingRef:marker},{...clear,boundWorkId:marker},{...clear,openApiReview:{data:marker}},
    {...pending,message:'浏览器步骤 fill 未完成 '+marker,approval:{accountId:'123'}},
    {...blocked,message:'浏览器步骤 upload 未完成 '+marker},{...blocked,uploadStartedAt:now}
  ];
  for(const entry of variants){
    queue.items=[entry];
    const next=structuredClone(queue);
    const compact=JSON.parse(JSON.stringify(deskQueue(queue)));
    assert(!JSON.stringify(compact).includes(marker));
    assert.deepEqual(project(compact),project(queue),entry.status);
    assert.deepEqual(queue,next);
  }
  queue.items=[variants[9]];
  assert.match(project(deskQueue(queue)).status,/待核实/);
  queue.config.reviewSince='2026-12-27';
  assert.doesNotMatch(project(deskQueue(queue)).status,/待核实/);
  queue.items=[{...variants[9],submittedAt:new Date(now).toISOString()}];
  assert.match(project(deskQueue(queue)).status,/待核实/);
});

test('the desk names the actual creation date and shows only a verified series action',()=>{
  const {ap,desk,queue,production}=fixture();
  const render=()=>dashboard({autopilot:ap,today:desk,automation:queue,production});
  const html=render();
  assert.match(html,/待审稿 · 12\/15/);
  assert.doesNotMatch(html,/今日首选|每日 09:00 创作|绑定作品/);
  assert.match(html,/连载 · 等待发布与绑定/);
  assert.match(html,/OpenAPI 待授权 · 暂不投稿/);
  assert.match(html,/须保留AI 生成声明/);
  assert.ok(html.includes('data-record="'+queue.items[0].id+'"'));
  assert.equal(editionLabel({producedDay:'2025-12-24'},desk.day,1),'备选 · 2025/12/24');
  assert.equal(editionLabel({producedDay:desk.day},desk.day,0),'今日首选');
  assert.equal(creationState({...ap,scheduler:{hold:'backlog'}},desk),'待审稿较多 · 暂停新建');
  desk.stage='idle';
  assert.match(render(),/查看本集/);
  queue.items[0].status='submitted';
  assert.match(render(),/核实回执/);
  assert.doesNotMatch(render(),/绑定作品/);
  queue.items[0].status='published';
  assert.match(render(),/绑定作品/);
});

test('home follows the current ballot on a quiet day, beside a review and after acceptance',()=>{
  const {ap,desk,queue,production}=fixture();
  Object.assign(ap.coast,{stage:'voting',options:['雪白拉力车','紫电超跑'],counts:[3,5],total:8,
    complete:true,leader:'紫电超跑',canClose:true,checkedAt:'2026-12-26T03:20:00Z'});
  for(const stage of ['review','done','idle']){
    const today={...desk,stage,done:{title:'本集',id:ap.coast.runId,status:'pending',entryId:queue.items[0].id,sourceIssue:'拦截提示'}};
    const html=dashboard({autopilot:ap,today,automation:queue,production});
    assert.match(html,/雪白拉力车 3 票 · 紫电超跑 5 票/);
    assert.match(html,/紫电超跑暂时领先/);
    assert.match(html,/12\/26 11:20/);
    assert.match(html,/核对票数/);
    assert.doesNotMatch(html,/拦截提示|等待发布审批|data-preview-revision|已胜出/);
  }
  const check=patch=>seriesHandoff({...ap,coast:{...ap.coast,...patch}},queue);
  for(const patch of [{complete:false},{counts:[3,3],total:6},{total:9},{counts:[3,-3],total:0},
      {checkFailed:true},{leader:'雪白拉力车'},{canClose:false},{counts:[2,'3'],total:5}]){
    const row=check(patch);
    assert.doesNotMatch(row.detail,/暂时领先|胜出/);
    assert.equal(row.page,'growth');
  }
  assert.match(check({complete:false}).detail,/尚未读全/);
  assert.match(check({counts:[4,4]}).detail,/平票/);
  assert.match(check({counts:[0,0],total:0}).detail,/暂无有效/);
  for(const status of ['uncertain','running','approved','submitted']){
    queue.items[0].status=status;
    assert.equal(check({}).page,'automation');
    assert.equal(check({}).automationId,queue.items[0].id);
  }
  queue.workspaceMismatch=true;
  assert.equal(check({}).automationId,undefined);
});

test('other workspaces, similar titles, duplicate links and changed owners never identify a queue record',()=>{
  const {ap,queue}=fixture();
  const item=queue.items[0];
  const handoff=()=>seriesHandoff(ap,queue);
  assert.equal(handoff().automationId,item.id);
  for(const status of ['running','uncertain','failed','approved','submitted']){
    item.status=status;
    assert.equal(handoff().page,'automation');
  }
  queue.config.reviewWorkspace='另外一个工作区';
  assert.equal(handoff().page,'autopilot');
  queue.config.reviewWorkspace=ap.account;
  item.approval={accountId:'456'};
  assert.equal(handoff().page,'autopilot');
  delete item.approval;
  queue.items.push({...item,id:randomUUID()});
  assert.equal(handoff().page,'autopilot');
  queue.items=[{...item,sourceDraftId:'other',title:ap.series}];
  assert.equal(handoff().page,'autopilot');
  ap.runs[0].accountChanged=true;
  assert.equal(handoff(),null);
});

test('official status distinguishes unconfigured, mismatched, expired, offline and actually scheduled',()=>{
  const {ap,queue,production}=fixture();
  const state=()=>publicationState(queue,production,ap.account);
  assert.match(state(),/待授权/);
  queue.openApi={ready:true,accountId:'000',accountKey:'fingerprint'};
  assert.match(state(),/账号不符/);
  Object.assign(queue.openApi,{accountId:'123',accountKey:'changed'});
  assert.match(state(),/待绑定/);
  Object.assign(queue.openApi,{accountKey:'fingerprint',expiresAt:'2000-01-01T00:00:00Z'});
  assert.equal(openApiState(queue).bound,false);
  assert.match(state(),/待授权/);
  Object.assign(queue.openApi,{needsRefresh:true,refreshExpiresAt:'2100-01-01T00:00:00Z'});
  assert.match(state(),/等待批准排期/);
  queue.scheduler.running=false;
  assert.match(state(),/调度未就绪/);
  queue.scheduler.running=true;
  queue.items=[approved(queue,'2098-01-03T18:00:00Z'),approved(queue,'2098-01-01T17:30:00Z')];
  assert.equal(state(),'已排期 · 01/02 01:30');
  queue.items.push({status:'uncertain'});
  assert.match(state(),/待核实/);
  queue.config.reviewWorkspace='不同工作区';
  assert.match(state(),/核对发布工作区/);
});

test('旧排期与已保存的上传或提交凭据矛盾，首页不宣称正常待发',()=>{
  const {ap,queue,production}=fixture();
  for(const evidence of [{submittedAt:'2026-12-14T03:00:00Z'},{browserUpload:{uploadedAt:'2026-12-16T03:00:00Z'}},{platformTrackingRef:'queue:item'}]){
    queue.items=[{...approved(queue,'2098-01-01T17:30:00Z'),...evidence}];
    assert.equal(reviewedForSchedule(queue.items[0],queue.config),false);
    for(const enabled of [false,true]){
      production.config.enabled=enabled;
      assert.match(publicationState(queue,production,ap.account),/核实/);
    }
  }
});

test('calendar, dashboard and scheduler use the same account binding and same-day execution window',()=>{
  const {ap,queue,production}=fixture();
  const created=approved(queue,'2026-12-27T10:00:00+08:00');
  queue.config.browserId='';
  queue.items=[created];
  queue.openApi={ready:true,accountId:'123',accountKey:'fingerprint'};
  const at=Date.parse(created.scheduledAt);
  const pulse=(now)=>buildPulse({now,automation:queue,state:{account:ap.account,drafts:[],videos:[]},posts:[],
    production:{...production,runs:[]},operations:{tasks:[],runs:[]}});
  assert.equal(reviewedForSchedule(created,queue.config),true);
  for (const offset of [-1,0,1,600000]){
    assert.equal(scheduleElapsed(at,at+offset),false);
    assert.equal(pulse(at+offset).counts.scheduled,1);
  }
  assert.equal(pulse(at+600001).counts.scheduled,0);
  assert.equal(scheduleElapsed(at,at+600001),true);
  assert.match(publicationState(queue,production,ap.account,at+600001),/原排期已过/);
  assert.match(publicationState(queue,production,ap.account,at+1),/等待执行/);
  const nearMidnight=Date.parse('2026-12-27T23:59:00+08:00');
  assert.equal(scheduleElapsed(nearMidnight,nearMidnight+59999),false);
  assert.equal(scheduleElapsed(nearMidnight,nearMidnight+60000),true);
  for (const change of [{accountKey:'other'},{openApiWorkspace:'other'},{fromWorkbench:false},
    {publishChannel:undefined},{reviewSince:'2027-01-01'},{scheduleMode:'when-ready'}]){
    queue.items=[{...created,approval:{...created.approval,...change}}];
    assert.equal(reviewedForSchedule(queue.items[0],queue.config),false);
    assert.equal(pulse(at-1).counts.scheduled,0);
    assert.match(publicationState(queue,production,ap.account,at-1),/需核对/);
  }
  queue.items=[created];
  queue.openApi.ready=false;
  assert.equal(pulse(at-1).counts.scheduled,0);
  assert.ok(pulse(at-1).attention.some(row=>/等待授权/.test(row.detail)));
});

test('read-only watcher notices cross-midnight, authorization and review changes without reloading a stable desk',()=>{
  const {ap,desk,queue}=fixture();
  assert.equal(homeNeedsRefresh(ap,structuredClone(ap),desk,queue),false);
  for(const patch of [
    {revision:'r2'},{account:'other'},{workspaceRevision:'w2'},{queueRevision:'q2'},{reviewSince:'2026-12-01'},
    {scheduler:{...ap.scheduler,today:'2026-12-27'}},{scheduler:{...ap.scheduler,hold:'backlog'}},
    {advice:{revision:'ad2'}},{advice:{...ap.advice,due:1}},{advice:{...ap.advice,error:true}}
  ]){
    assert.equal(homeNeedsRefresh(ap,{...ap,...patch},desk,queue),true,JSON.stringify(patch));
  }
  assert.equal(homeNeedsRefresh(ap,ap,null,queue),true);
  assert.equal(homeNeedsRefresh(ap,ap,desk,{revision:'stale'}),true);
  assert.equal(homeNeedsRefresh(ap,ap,{...desk,stage:'active'},queue),true);
});
