import {join} from 'node:path';
import {deskReader} from './desk-reads.mjs';
import {randomUUID} from 'node:crypto';
import {JsonStore} from '../workbuddy/connector/lib/json-store.mjs';
import {collectGrowthSource,inReviewWindow} from './growth-source.mjs';
import {adviseGrowth} from './autopilot-brain.mjs';
import {growthSignals,updateWindows} from './growth-signals.mjs';
import {previewCreatorImport} from './creator-import.mjs';
import {changeExperiment,experimentViews,suggestHooks} from './hook-experiments.mjs';
import {dayOf,problem,keyOf,buildChoices,makeDecision,episodeKey,sentence,slowedToday} from './growth-decisions.mjs';

const hour=3600000, stamp=now=>new Date(now).toISOString();
const blank=account=>({account,enabled:false,owner:'',keyword:'',works:[],demands:[],trends:[],sampledComments:0,
  warnings:[],plans:[],decision:null,history:[],checkedAt:'',attemptAt:'',error:'',autoReduce:true,labels:[],experiments:[]});
const profile=(db,account)=>db.profiles.find(p=>p.account===account)||blank(account);
// Filter the evidence, never the ledger. Plans, ownership and past work IDs
// remain available for approvals, series continuity and duplicate checks.
export function reviewProfile(p,since){
  if(!since)return p;
  const recent=row=>inReviewWindow(row.publishedAt,since);
  const works=(p.works||[]).filter(recent),ids=new Set(works.map(w=>w.workId));
  const demands=inReviewWindow(p.commentsAt,since)?(p.demands||[]).filter(d=>
    d.workIds?.length&&d.workIds.every(id=>ids.has(id))):[];
  // A legacy aggregate cannot be split reliably across a new cutoff.
  const sampledComments=p.commentsSince===since&&inReviewWindow(p.commentsAt,since)?p.sampledComments:0;
  const experiments=(p.experiments||[]).map(e=>{
    const assignments=e.assignments.filter(recent);
    return assignments.length===e.assignments.length?e:{...e,assignments,snapshot:undefined};
  });
  return {...p,works,demands,sampledComments,experiments,trends:(p.trends||[]).filter(recent),
    decision:p.decision?.reviewSince===since?p.decision:null,
    history:(p.history||[]).filter(d=>d.day>=since&&d.reviewSince===since)};
}
function verify(db){
  if(db?.version!==1||!Array.isArray(db.profiles)||new Set(db.profiles.map(p=>p.account)).size!==db.profiles.length||
    db.profiles.some(p=>!p.account||typeof p.enabled!=='boolean'||typeof p.autoReduce!=='boolean'||p.experiments!==undefined&&!Array.isArray(p.experiments)||
    p.owner&&!/^[a-f0-9]{24}$/.test(p.owner)||['works','plans','trends','demands','history','labels'].some(k=>!Array.isArray(p[k])))){
    throw problem('涨粉决策记录格式有误，原记录已保留。',503);
  }
  return db;
}
function safeLine(value,max){
  if(typeof value!=='string'||value.length>max||/[\x00-\x1f<>]/.test(value))throw problem('请检查输入长度和格式。');
  return value.trim();
}
function selectedChoices(ap,p,now){
  const signals=growthSignals(p.works,now);
  const choices=buildChoices({growth:ap.growth,strategy:ap.strategy,signals,profile:p,now});
  const basis=keyOf([choices,ap.growth.weekly,ap.config.mode,ap.config.model]);
  const stored=p.decision;
  const current=stored?.day===dayOf(now)&&(!p.decisionBasis||p.decisionBasis===basis)&&choices.some(r=>r.key===stored.key)&&
    (choices[0].kind!=='task'||choices[0].key===stored.key);
  const decision=current?stored:{...choices[0],day:dayOf(now),method:'rules',weeklyAdvice:ap.growth.weekly?.advice};
  return {signals,choices,decision,basis};
}
function rememberDecision(p,decision,basis,since){
  if(since)decision={...decision,reviewSince:since};
  p.decision=decision;
  p.decisionBasis=basis;
  p.history=[decision,...p.history.filter(d=>d.day!==decision.day)].slice(0,30);
}
// Evidence can suggest a second angle on the same work under another label.
// Deduplicate that source as well as the exact recommendation for seven days.
const topicName=value=>String(value||'').normalize('NFKC')
  .replace(/^(换个场景再试|换个角度复测|拆解开场|预告下一期|回应观众)\s*·\s*/u,'')
  .replace(/[\p{P}\s]/gu,'').toLowerCase();
function availableToday(ap,p,ledger,choices,signals,now){
  const {growth:g}=ap;
  if(g.coast?.selected&&g.coast.stage!=='ready')throw problem('先完成当前连载的审核和投票。',409);
  if(g.enabled)return choices.filter(c=>c.kind==='series');
  const used=new Set(),cutoff=dayOf(now-6*24*hour);
  for(const run of ledger.runs){
    if(run.account!==ap.account||['cancelled','interrupted','failed'].includes(run.status))continue;
    if(!['review','shelved'].includes(run.status)&&!(run.day>=cutoff&&run.day<=dayOf(now)))continue;
    if(run.dailyPick?.key)used.add(run.dailyPick.key);
    used.add(topicName(run.dailyPick?.title||run.topic?.title));
  }
  return choices.filter(c=>c.kind==='topic'&&!used.has(c.key)&&!used.has(topicName(c.title))&&
    (!p.autoReduce||!c.series||!slowedToday(signals.cooldowns,c.series,now))&&
    (!c.topicId||typeof c.topicId==='string'&&c.topicId.length<=180&&ap.strategy.candidates.some(t=>t.id===c.topicId)));
}
function automaticPlan(account,pick){
  const {day,key,method,kind,title,hook,reason,source,topicId,episodeKey}=pick;
  return {id:'daily-'+keyOf([account,day,key]),date:day,key,method,kind,title,reason,source,topicId,episodeKey,
    hook:typeof hook==='string'&&hook.length<=500?hook:''};
}
function knownSeries(ap,id){
  const c=ap.growth.coast;
  if([...(c?.history||[]),c].some(row=>row?.workId===id))return '落日海岸 · 评论区造车计划';
  const runId=ap.growth.tracked?.find(r=>r.workId===id)?.runId||ap.growth.metrics?.works?.find(r=>r.workId===id)?.runId;
  return ap.runs.find(r=>r.id===runId&&!r.accountChanged)?.episode?.seriesName||'';
}
// Only the same authorized work may contribute creator-center observations.
// Each metric pair belongs to a single timestamp, even within a daily sample.
export function creatorSamples(works,records,creatorOwner){
  const map=new Map(works.map(w=>[w.workId,w])), result=[];
  for(const {target,observation:o,samples=[]} of records){
    const w=map.get(o?.workId);
    if(!o?.workId||o.reviewState!=='published'||!o.accountId||target?.accountId!==o.accountId)continue;
    if(creatorOwner&&keyOf(o.accountId)!==creatorOwner)continue;
    if(!w&&(!creatorOwner||!o.publishedAt))continue;
    const identity={workId:o.workId,publishedAt:w?.publishedAt||o.publishedAt,title:w?.title||target.title||'已发布作品'};
    if(!w)result.push({...identity,observedAt:o.observedAt});
    for(const row of [...samples,o]){
      const m=row.metrics,t=row.metricObservedAt,at=t?.plays||row.observedAt;
      if(m?.plays==null||!at||t&&!t.plays)continue;
      result.push({...identity,observedAt:at,plays:m.plays,
        likes:(!t||t.likes===at)?m.likes:null,comments:(!t||t.mComments===at)?m.mComments:null,shares:(!t||t.shares===at)?m.shares:null,
        followers:(!t||t.followers===at)?m.followers:null});
    }
  }
  return result;
}
// A review reminder follows verified revisions of the same episode, never a
// newly generated episode or a replacement that merely has the same title.
function reviewTarget(plan,ap){
  if(plan.kind!=='task'||plan.stage!=='review'||!plan.runId)return plan.runId;
  const seen=new Set(),runs=new Map(ap.runs.filter(r=>!r.accountChanged).map(r=>[r.id,r]));
  let row=runs.get(plan.runId);
  while(row?.episode?.coast&&row.status==='rejected'&&row.supersededBy&&!seen.has(row.id)){
    seen.add(row.id);
    const newer=runs.get(row.supersededBy);
    if(!newer?.episode?.coast||newer.editedFrom!==row.id||newer.episode.seriesId!==row.episode.seriesId||
      newer.episode.episode!==row.episode.episode||keyOf(newer.episode.coast)!==keyOf(row.episode.coast))break;
    row=newer;
  }
  return row?.id||plan.runId;
}
// An early acceptance also completes a planned "review this edition" task.
// Derive this from the receipt, without changing the operator's approval record.
function finishedReview(plan,ap){
  if(plan.kind!=='task'||plan.stage!=='review'||!plan.runId||plan.status==='discarded')return;
  const id=reviewTarget(plan,ap);
  return ap.runs.find(r=>!r.accountChanged&&r.id===id&&r.episode?.coast&&r.status==='accepted');
}
const accountRuns=(ledger,account)=>({runs:(ledger?.runs||[]).filter(r=>r.account===account)});
const openPlans=(p,ap)=>p.plans.filter(r=>r.status!=='discarded'&&!finishedReview(r,ap));
const projection=(p,ap)=>p.plans.map(plan=>{
  if(plan.kind==='task'){
    const done=finishedReview(plan,ap);
    return done?{...plan,runId:done.id,status:'produced',runStatus:'accepted'}:{...plan,runId:reviewTarget(plan,ap)};
  }
  const run=ap.runs.find(r=>!r.accountChanged&&r.advisorPlanId===plan.id);
  return run?{...plan,status:'produced',runId:run.id,runStatus:run.status}:plan;
});
function validateOwner(p,owner){
  if(!/^[a-f0-9]{24}$/.test(owner)||p.owner&&owner!==p.owner)throw problem('授权账号发生变化，复盘已暂停写入。',409);
}
// Keep date suggestions consistent with the one-plan-per-day write guard.
function booking(p,now){
  const at=days=>p.plans.find(r=>r.date===dayOf(now+days*24*hour)&&r.status!=='discarded');
  const first=at(1);
  return {tomorrow:first?{title:first.title,status:first.status}:null,next:!first?'明天':at(2)?'':'后天'};
}
function schedule(p,now,signals=growthSignals(p.works,now)){
  const due=new Set(signals.dueIds);
  // Allow a later, complete creator-center pair to improve a plays-only window.
  for(const work of p.works)for(const h of [24,72]){
    const elapsed=now-Date.parse(work.publishedAt)-h*hour;
    if(elapsed>=0&&elapsed<2*hour&&work['h'+h]?.followers==null)due.add(work.workId);
  }
  const last=Date.parse(p.attemptAt)||0;
  const scan=last+(p.error?hour:6*hour);
  const target=signals.nextDue?Date.parse(signals.nextDue):Infinity;
  const partial=due.size>0&&!signals.dueIds.length&&!p.error;
  const windowCheck=Date.parse(p.windowCheckedAt);
  const latest=partial&&windowCheck<=now?Math.max(last,windowCheck):last;
  const next=due.size?Math.min(scan,latest+15*60000):Math.min(scan,target);
  return {ids:[...due],localFirst:partial&&now<scan,nextAt:p.enabled?stamp(Math.max(now,next)):'',due:p.enabled&&now>=next};
}
const localOnly=config=>!!config&&(config.enabled!==true||config.allowReviewWindows!==true);
function experimentDraft(d){
  const series=d.series?.length<=32?d.series:'';
  if(d.kind==='task'&&d.options?.length===2){
    const [a,b]=d.options;
    return {topic:('下一集怎么选 · '+a+' / '+b).slice(0,80),series,
      hookA:('下一站，'+a+'还是'+b+'？你来选。').slice(0,96),
      hookB:('你的选择会改变下一集。去'+a+'，还是去'+b+'？').slice(0,96),
      hypothesis:'保留同样的投票选项，比较直接提问和先说明观众决定权，哪种写法带来更多关注。'};
  }
  const title=d.title.replace(/[<>\p{Cc}\u2028\u2029]/gu,'').slice(0,80);
  const topic=/[\p{L}\p{N}]/u.test(title)?title:'同一题材的两种开场';
  return {topic,series,...suggestHooks(topic)};
}
function importBatch(p,revision,text,now){
  if(typeof text!=='string')throw problem('请提交 CSV 或表格文本。');
  const {works,rows,summary}=previewCreatorImport({works:p.works,text,now});
  return {works,preview:{rows,summary,digest:keyOf([p.account,revision,text,rows])}};
}
function experimentPlan(p,input,now){
  const e=experimentViews(p.experiments||[],p.works,now).find(x=>x.id===input.experimentId&&x.status==='active');
  if(!e||!['A','B','winner'].includes(input.arm))throw problem('实验或分组已变化，请刷新。',409);
  const winning=input.arm==='winner',arm=winning?e.winner:input.arm;
  if(!arm)throw problem('尚未满足胜出条件。',409);
  return {kind:'topic',title:e.topic,hook:e['hook'+arm],series:e.series,experimentId:e.id,arm,
    source:'开场实验 · '+arm+' 组'+(winning?'复测':''),
    test:'保持题材、时长和发布时间接近。发布并同步后，将作品归入 '+arm+' 组，核对 24 和 72 小时每千播放吸粉。',
    reason:winning?e.reason:e.hypothesis};
}
const actions={configure:['enabled','keyword','autoReduce','link'],sync:[],analyze:[],plan:['text','key','experimentId','arm'],approve:['id'],discard:['id'],
  previewCreator:['text'],importCreator:['text','digest'],experiment:['change'],
  label:['workId','series'],record:['workId','window','plays','followers']};

export class GrowthAdvisor{
  constructor(runtimeDir,{autopilot,douyinOpen,tracking,collect=collectGrowthSource,brain=adviseGrowth,now=Date.now,interval=60000}={}){
    Object.assign(this,{autopilot,douyinOpen,tracking,collect,brain,now,interval});
    this.store=new JsonStore(join(runtimeDir,'growth-advisor','ledger.json'),{version:1,profiles:[]},verify);
    this.lastError='';this.busy='';this.timer=null;
  }
  async ensure(account){
    if(!account||account!==(await this.autopilot.workspace.read()).value.account)throw problem('工作区账号已变化，请刷新后重试。',409);
  }
  async write(account,revision,change){
    return this.store.update(async db=>{
      await this.ensure(account);
      const p=profile(db,account);
      if(!db.profiles.includes(p))db.profiles.push(p);
      await change(p);
    },revision);
  }
  async snapshot(current,read=deskReader()){
    const [ap,{value,revision}]=await Promise.all([current??this.autopilot.snapshot(read),read(this.store)]);
    const now=this.now(),p=reviewProfile(profile(value,ap.account),ap.reviewSince),{choices,signals,decision}=selectedChoices(ap,p,now);
    return {account:ap.account,revision,day:dayOf(now),tomorrow:dayOf(now+24*hour),enabled:p.enabled,linked:!!p.owner,autoReduce:p.autoReduce,
      keyword:p.keyword,checkedAt:p.checkedAt,attemptAt:p.attemptAt,error:p.error||this.lastError,warnings:p.warnings,
      scheduler:{running:!!this.timer,busy:this.busy,nextAt:schedule(p,now,signals).nextAt},decision,choices,history:p.history.slice(0,7),
      weekly:ap.growth.weekly,works:signals.reviews,signals:{...signals,reviews:undefined},
      experiments:experimentViews(p.experiments||[],p.works,now),experimentDraft:experimentDraft(decision),lastImport:p.lastImport,
      trends:p.trends,trendsAt:p.trendsAt,demands:p.demands,commentsAt:p.commentsAt,sampledComments:p.sampledComments,
      plans:projection(p,ap).filter(r=>!ap.reviewSince||r.date>=ap.reviewSince||r.runId&&r.runId===ap.growth.coast?.runId),
      booking:booking({plans:openPlans(p,ap)},now),series:ap.growth.enabled?ap.growth.series.name:'',
      daily:{enabled:ap.config.enabled&&ap.config.account===ap.account,time:ap.config.time,reason:ap.scheduler.reason}};
  }
  async boundOwner(account){
    return profile((await this.store.read()).value,account).owner||'';
  }
  async brief(account,read=deskReader(),since){
    const {value,revision}=await read(this.store),p=reviewProfile(profile(value,account),since??await this.autopilot.reviewSince?.(account)),now=this.now();
    const hasReviews=p.plans.some(r=>r.kind==='task'&&r.stage==='review'&&r.date>=dayOf(now));
    const plans=hasReviews?openPlans(p,accountRuns((await read(this.autopilot.store)).value,account)):p.plans;
    return {revision,booking:booking({plans},now),decision:p.decision?.day===dayOf(now)?{title:p.decision.title,method:p.decision.method}:null,
      pending:plans.filter(r=>r.status==='review'&&r.date>=dayOf(now)).length,due:growthSignals(p.works,now).summary.due,
      error:!!p.error};
  }
  async exclusive(name,work){
    if(this.busy)throw problem('正在'+this.busy+'，请稍后再试。',409);
    this.busy=name;this.lastError='';
    try{return await work();}finally{this.busy='';}
  }
  // The official work list supplies plays, not single-work follows. Between
  // full scans a plays-only window can still be completed from a saved pair.
  // Only improve an existing active work, never discover or bind one here.
  async checkSavedWindows(account,revision,p,scan,since){
    if(!scan.localFirst||!p.owner||!this.tracking?.snapshot)return false;
    const snapshot=await this.tracking.snapshot().catch(()=>null);
    if(!localOnly(snapshot?.config)||!Array.isArray(snapshot.records))return false;
    const now=this.now(),ids=new Set(scan.ids);
    const current=p.works.filter(w=>ids.has(w.workId));
    const pairs=creatorSamples(current,snapshot.records,p.creatorOwner)
      .filter(row=>ids.has(row.workId)&&row.followers!=null&&row.plays!=null);
    const byId=new Map(updateWindows(current,pairs,now).map(w=>[w.workId,w]));
    if(this.stopping)return true;
    if(await this.autopilot.reviewSince?.(account)!==since)
      throw problem('复盘起始日已变化，请刷新。',409);
    await this.write(account,revision,db=>{
      for(const work of db.works){
        const candidate=byId.get(work.workId);
        if(!candidate||candidate.publishedAt!==work.publishedAt)continue;
        for(const field of ['h24','h72']){
          const point=candidate[field];
          if(work[field]?.followers!=null||point?.followers==null)continue;
          work[field]=point;
          if(!work.latest||Date.parse(point.observedAt)>=Date.parse(work.latest.observedAt))work.latest=point;
        }
      }
      // This did not contact the platform. Preserve checkedAt and attemptAt.
      db.windowCheckedAt=stamp(now);
    });
    return true;
  }
  async sync(account,revision,{allowLink=false,full=false}={}){
    const {value,revision:version}=await this.store.read();
    if(version!==revision)throw problem('采集记录已更新，请刷新。',409);
    const now=this.now(),p=profile(value,account);
    const {value:s}=await this.autopilot.store.read();
    const g=s.growth?.find(r=>r.account===account);
    const owners=[p.owner,g?.owner,g?.coast?.owner].filter(Boolean);
    if(new Set(owners).size>1)throw problem('复盘与连载账号不一致，请核对已绑定的抖音账号。',409);
    const reviewSince=await this.autopilot.reviewSince?.(account);
    const active=reviewProfile(p,reviewSince);
    const {ids}=schedule(active,now);
    full=full||!p.sampleAttemptAt||!inReviewWindow(p.sampleAttemptAt,reviewSince)||now-Date.parse(p.sampleAttemptAt)>=6*hour;
    let data,failed=false;
    try{
      data=await this.collect({douyinOpen:this.douyinOpen,account,expectedOwner:owners[0]||'',allowLink,
        now,reviewSince,workIds:ids,includeComments:full,keyword:full?p.keyword:''});
      validateOwner(p,data.owner);
    }catch(e){
      failed=true;
      const message=typeof e.status==='number'&&e.status<600?String(e.message).slice(0,160):'暂时无法读取抖音。请检查授权，已保留历史样本。';
      if(!p.owner&&!p.enabled)throw problem(message,409);
      await this.write(account,revision,x=>{x.error=message;x.attemptAt=stamp(this.now());});
    }
    if(failed)return;
    const ap=await this.autopilot.snapshot();
    if(ap.account!==account)throw problem('采集过程中工作区已切换，已放弃这次更新。',409);
    const warnings=[...(data.warnings||[])];
    const archived=p.works.filter(w=>!inReviewWindow(w.publishedAt,reviewSince));
    const archivedIds=new Set(archived.map(w=>w.workId));
    const recent=w=>!archivedIds.has(w.workId)&&inReviewWindow(w.publishedAt,reviewSince);
    let works=updateWindows(active.works,data.works.filter(recent).map(w=>({...w,observedAt:w.observedAt||stamp(now),
      series:p.labels.find(l=>l.id===w.workId)?.series??knownSeries(ap,w.workId)})),this.now());
    if(this.tracking){
      try{
        const merge=async()=>{
          const {records,config}=await this.tracking.snapshot();
          const rows=creatorSamples(works,records,p.creatorOwner||data.creatorOwner).filter(recent);
          for(const row of rows)row.series=p.labels.find(l=>l.id===row.workId)?.series??knownSeries(ap,row.workId);
          works=updateWindows(works,rows,this.now());
          return config;
        };
        const config=await merge();
        const targets=schedule({...p,works},this.now()).ids;
        if(p.enabled&&targets.length&&this.tracking.collectWindow&&!localOnly(config)){
          const result=await this.tracking.collectWindow(targets);
          if(result?.failed)warnings.push('部分创作者中心回采未完成，未填入缺少的数据。');
          await merge();
        }
      }catch{warnings.push('创作者中心回采暂不可用，先保留官方查询结果。');}
    }
    await this.write(account,revision,x=>{
      x.owner=data.owner;
      if(data.creatorOwner)x.creatorOwner=data.creatorOwner;
      x.works=[...works.slice(0,500),...archived];x.error='';x.warnings=warnings.slice(0,8);
      x.attemptAt=x.checkedAt=stamp(this.now());
      if(full){
        x.sampleAttemptAt=x.checkedAt;
        if(data.commentsAvailable!==false){
          x.commentsAt=x.checkedAt;x.commentsSince=reviewSince;x.demands=data.demands||[];x.sampledComments=data.sampledComments||0;
        }
        if(x.keyword&&data.trendsAvailable!==false){x.trendsAt=x.checkedAt;x.trends=data.trends||[];}
      }
    });
  }
  async analyze(account,revision){
    const [ap,{value}]=await Promise.all([this.autopilot.snapshot(),this.store.read()]);
    if(ap.account!==account)throw problem('工作区账号已变化。',409);
    const now=this.now(),p=reviewProfile(profile(value,account),ap.reviewSince),{choices,basis}=selectedChoices(ap,p,now);
    const decision=await makeDecision({choices,growth:ap.growth,config:ap.config,brain:this.brain,now,signal:AbortSignal.timeout(75000)});
    await this.write(account,revision,x=>rememberDecision(x,decision,basis,ap.reviewSince));
  }
  async act(input,revision){
    const {action,account}=input;
    if(typeof action!=='string'||!Object.hasOwn(actions,action)||Object.keys(input).some(k=>!['action','account',...actions[action]].includes(k)))throw problem('不支持的决策操作。');
    await this.ensure(account);
    const current=await this.store.read();
    if(!revision||revision!==current.revision)throw problem('记录已更新，请先刷新。',409);
    if(action==='previewCreator'){
      const {preview}=importBatch(profile(current.value,account),revision,input.text,this.now());
      await this.ensure(account);
      return {preview};
    }
    await this.exclusive(action==='analyze'?'生成今日建议':action==='sync'?'复盘作品':'保存',async()=>{
      if(action==='analyze')return this.analyze(account,revision);
      if(action==='sync')return this.sync(account,revision,{full:true});
      if(action==='configure'){
        if(typeof input.enabled!=='boolean'||typeof input.autoReduce!=='boolean'||input.link!=null&&typeof input.link!=='boolean')throw problem('开关参数不正确。');
        const keyword=safeLine(input.keyword,30);
        if(keyword&&(!/^[\p{L}\p{N}#][\p{L}\p{N} #·+_-]{0,29}$/u.test(keyword)||keyword.includes('--')))throw problem('搜索方向只能填写公开关键词。');
        const current=profile((await this.store.read()).value,account);
        if(input.enabled&&!current.owner){
          await this.sync(account,revision,{allowLink:input.link===true,full:true});
          revision=(await this.store.read()).revision;
        }
        await this.write(account,revision,p=>{
          if(input.enabled&&!p.owner)throw problem('请先确认抖音授权账号。',409);
          if(p.keyword!==keyword){p.trends=[];p.trendsAt='';p.sampleAttemptAt='';p.attemptAt='';}
          p.keyword=keyword;p.autoReduce=input.autoReduce;p.enabled=input.enabled;
        });
        return;
      }
      const ap=await this.autopilot.snapshot();
      if(ap.account!==account)throw problem('当前工作区已变化。',409);
      const now=this.now();
      await this.write(account,revision,p=>{
        if(action==='importCreator'){
          const {works,preview}=importBatch(p,revision,input.text,now);
          if(input.digest!==preview.digest)throw problem('表格或预览已变化，请重新核对。',409);
          if(preview.summary.error||!preview.summary.ready)throw problem('请先修正整张表，没有可写入的数据。');
          const before=new Map(p.works.map(w=>[w.workId,w.series]));
          const labels=new Map(p.labels.map(r=>[r.id,r.series]));
          for(const w of works)if(w.series&&!before.get(w.workId)){labels.delete(w.workId);labels.set(w.workId,w.series);}
          p.labels=Array.from(labels,([id,series])=>({id,series})).slice(-500);
          p.works=works;p.lastImport={at:stamp(now),...preview.summary};
          return;
        }
        if(action==='experiment'){
          let change=input.change;
          // The grouping form only sends visible works. Preserve hidden links.
          if(ap.reviewSince&&change?.op==='group'&&Array.isArray(change.assignments)){
            const trial=p.experiments?.find(e=>e.id===change.id);
            const hidden=trial?.assignments.filter(a=>!inReviewWindow(a.publishedAt,ap.reviewSince))||[];
            change={...change,assignments:[...hidden.map(({workId,group})=>({workId,group})),...change.assignments]};
          }
          p.experiments=changeExperiment(p.experiments||[],change,p.works,now);
          return;
        }
        if(action==='label'||action==='record'){
          const w=p.works.find(row=>row.workId===input.workId);
          if(!w)throw problem('请先从本人作品同步该视频。');
          if(action==='record'){
            if(![24,72].includes(input.window)||![input.plays,input.followers].every(n=>Number.isSafeInteger(n)&&n>=0))throw problem('请填写窗口内的播放量和单篇吸粉数。');
            p.works=updateWindows(p.works,[{manual:true,workId:w.workId,window:input.window,plays:input.plays,followers:input.followers}],now);
          }else{
            const series=safeLine(input.series,32);
            w.series=series;
            p.labels=[...p.labels.filter(l=>l.id!==w.workId),{id:w.workId,series}].slice(-500);
          }
          return;
        }
        if(action==='plan'){
          const {subject,date}=sentence(input.text,now);
          const active=reviewProfile(p,ap.reviewSince);
          const {choices,decision}=selectedChoices(ap,active,now);
          const pick=input.key&&input.key!==decision.key?choices.find(c=>c.key===input.key):decision;
          if(!pick)throw problem('选题已更新，请重新选择。',409);
          if(input.key&&pick.followup)throw problem('本集番外请在连载页查看或制作，不会占用每日创作计划。',409);
          const lab='experimentId' in input||'arm' in input;
          if(lab&&(subject||input.key))throw problem('实验计划请单独安排。');
          const item=lab?experimentPlan(active,input,now):subject?{title:subject,kind:'topic',source:'指定选题',hook:'先展示“'+subject.slice(0,28)+'”的结果，再还原关键一步。',
            test:'用一次完整演示回应观众。24 小时看播放与单篇吸粉，72 小时核对是否持续。',reason:'你指定的方向，制作前请核对素材。'}:pick;
          const prior=openPlans(p,ap).find(row=>row.date===date);
          if(prior){
            if(prior.status==='review'&&prior.title===item.title&&prior.kind===item.kind&&prior.experimentId===item.experimentId&&prior.arm===item.arm)return;
            throw problem(date+' 已有一份计划。请先处理原计划，避免重复安排。',409);
          }
          p.plans.unshift({id:randomUUID(),date,status:'review',title:item.title,kind:item.kind,
            ...(lab?{experimentId:item.experimentId,arm:item.arm}:{}),
            source:item.source,series:item.series||'',runId:item.runId||'',stage:item.stage||'',episodeKey:item.episodeKey||'',
            reason:item.reason,hook:item.hook,test:item.test,createdAt:stamp(now)});
          p.plans=p.plans.slice(0,100);
          return;
        }
        const plan=p.plans.find(x=>x.id===input.id);
        if(!plan||finishedReview(plan,ap)||ap.runs.some(r=>r.advisorPlanId===plan.id))throw problem('计划已执行或不存在，请刷新。',409);
        if(action==='discard'){
          if(plan.status!=='review'&&plan.status!=='approved')throw problem('计划已处理。',409);
          plan.status='discarded';return;
        }
        if(plan.status!=='review'||plan.date<dayOf(now))throw problem('计划不在有效待审状态。',409);
        if(plan.kind==='series'&&episodeKey(ap.growth)!==plan.episodeKey)throw problem('连载已更新，请根据最新集数重新安排。',409);
        if(plan.kind==='task'&&(ap.growth.coast.stage!==plan.stage||plan.runId&&ap.growth.coast.runId!==reviewTarget(plan,ap)))throw problem('任务进度已变化，请更新计划。',409);
        plan.status='approved';plan.approvedAt=stamp(now);
      });
    });
    return this.snapshot();
  }
  // Existing daily creation is the only executor. Never start a separate
  // publishing job, change its schedule, or replace an episode chosen by votes.
  async dailySlot(account,ledger,now){
    const {value,revision}=await this.store.read(),p=reviewProfile(profile(value,account),await this.autopilot.reviewSince?.(account));
    const day=dayOf(now),plans=openPlans(p,accountRuns(ledger,account)),plan=plans.find(r=>r.date===day&&r.status==='approved');
    const automatic=ledger.config?.enabled&&ledger.config.account===account&&p.enabled&&!!p.owner;
    if(plan&&ledger.runs.some(r=>r.advisorPlanId===plan.id))return {skip:'该计划已有创作批次'};
    const g=ledger.growth?.find(r=>r.account===account), series=g?.enabled?g.series.name:'';
    if(plan?.kind==='task')return automatic?{skip:'今日已安排跟进现有连载，不另开创作批次'}:null;
    if(plan){
      if(g?.coast?.selected&&plan.kind!=='series')return {skip:'已有观众共创连载，独立选题请手动制作'};
      return {plan,revision,account};
    }
    if(automatic){
      if(ledger.runs.some(r=>r.account===account&&r.status==='accepted'&&Number.isFinite(Date.parse(r.acceptedAt))&&dayOf(Date.parse(r.acceptedAt))===day))
        return {skip:'今天已收稿，不再自动补位'};
      if(this.busy||this.stopping)throw problem('复盘与选题正更新，稍后再试。',409);
      if(plans.some(r=>r.date===day&&r.status==='review'))throw problem('今日计划待审，请先采纳或放弃。',409);
      if([g?.owner,g?.coast?.owner].some(owner=>owner&&owner!==p.owner))throw problem('请核对复盘与连载账号。',409);
    }
    if(p.autoReduce&&series&&slowedToday(growthSignals(p.works,now).cooldowns,series,now))
      return {skip:'「'+series+'」处于降频期，今天留出对照日'};
    if(!automatic)return null;
    return this.exclusive('选择今日创作方向',async()=>{
      const ap=await this.autopilot.snapshot();
      if(this.stopping||ap.account!==account||!ap.config.enabled||ap.config.account!==account)
        throw problem('工作区或创作设置已变化，请稍后重试。',409);
      const {choices,signals,basis}=selectedChoices(ap,p,now);
      const eligible=availableToday(ap,p,ledger,choices,signals,now);
      if(!eligible.length)return {skip:'待审稿、近期选题或降频栏目已覆盖当前建议，今天不重复制作'};
      let choice=p.decision,version=revision;
      if(choice?.day!==day||p.decisionBasis!==basis||!eligible.some(c=>c.key===choice.key)){
        choice=await makeDecision({choices:eligible,growth:ap.growth,config:ap.config,brain:this.brain,now,signal:AbortSignal.timeout(75000)});
        if(this.stopping||dayOf(this.now())!==day)throw problem('今日创作已停止或跨日。',409);
        const saved=await this.write(account,revision,x=>rememberDecision(x,choice,basis,ap.reviewSince));
        version=saved.revision;
      }
      return {plan:automaticPlan(account,choice),revision:version,account,automatic:true};
    });
  }
  async verifySlot(slot,ledger){
    const {value,revision}=await this.store.read();
    const p=profile(value,slot.account);
    if(revision===slot.revision){
      if(slot.automatic){
        // AP already holds its own ledger lock here. Recheck only the saved
        // decision and its approval-free slot; never call back into AP.
        const day=dayOf(this.now());
        if(!this.stopping&&!this.busy&&p.enabled&&p.owner&&p.decision?.day===day&&!openPlans(p,accountRuns(ledger,slot.account)).some(r=>r.date===day)&&
          keyOf(automaticPlan(slot.account,p.decision))===keyOf(slot.plan))return;
      }else if(p.plans.some(r=>r.id===slot.plan.id&&r.status==='approved'))return;
    }
    throw problem('计划已更新，稍后重试。',409);
  }
  async tick(){
    if(this.busy||this.stopping)return;
    try{
      await this.exclusive('检查复盘时间',async()=>{
        const {value:wb}=await this.autopilot.workspace.read(),account=wb.account;
        if(!account?.trim())return;
        let {value,revision}=await this.store.read();
        const since=await this.autopilot.reviewSince?.(account);
        const p=reviewProfile(profile(value,account),since),now=this.now();
        const scan=schedule(p,now);
        if(scan.due){
          this.busy='自动复盘';
          if(!await this.checkSavedWindows(account,revision,p,scan,since))
            await this.sync(account,revision,{full:false});
          ({value,revision}=await this.store.read());
        }
        if(this.stopping)return;
        const current=reviewProfile(profile(value,account),since);
        if(current.decision?.day!==dayOf(now)&&new Date(now+8*hour).getUTCHours()>=6){
          this.busy='分析今日选题';
          await this.analyze(account,revision);
        }
      });
    }catch(e){this.lastError=e.status===409?'记录有变化，下次自动重试。':'自动复盘未完成，请检查本地数据和授权。';}
  }
  start(){
    if(this.timer)return;
    this.stopping=false;
    this.timer=setInterval(()=>void this.tick(),this.interval);
    this.timer.unref?.();
    void this.tick();
  }
  stop(){this.stopping=true;clearInterval(this.timer);this.timer=null;}
}
