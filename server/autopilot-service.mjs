import { createHash, randomUUID } from 'node:crypto';
import {deskReader} from './desk-reads.mjs';
import { lstat, mkdir, realpath, readFile, writeFile } from 'node:fs/promises';
import { join, resolve, relative } from 'node:path';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { beijing, dayOf } from '../public/editorial-model.js';
import { collectNews, validateNewsSettings } from './news-source.mjs';
import { buildStrategy, composeContent, editedContent, inspectBrain } from './autopilot-brain.mjs';
import { renderEdition, inspectRenderer } from './autopilot-render.mjs';
import { distributionHandler } from './distribution-preparation.mjs';
import { canEditPublication, draftQueueIssue, validatePublishText } from '../shared/automation-model.mjs';
import { draftHandoff, verifyHandoff } from './draft-handoff.mjs';
import { publicationIndex } from './edition-publication.mjs';
import { growthView, reviewEvidence, updateGrowth, seriesTopic, episodeCopy, attachEpisode, completeEpisode } from './growth.mjs';
import { gateFor, checkCoastDaily } from './coast-series.mjs';
import { comparisonAction, comparisonOffer, comparisonTopic, comparisonCopy, checkComparisonCopy, checkComparisonSource } from './coast-side-story.mjs';
import { readCoastVotes } from './coast-votes.mjs';
import { renderCoast } from './coast-render.mjs';
import { reuseCoastMedia } from './coast-edit-reuse.mjs';
import { episodeKey } from './growth-decisions.mjs';
import { EditorDesk } from './editor-desk.mjs';

const reject = (message, status=400) => Object.assign(new Error(message),{status});
const conflict = message => reject(message,409);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const terminal = new Set(['cancelled','rejected','failed','interrupted']);
const live = run => ['running','delivering'].includes(run.status);
const defaults = { enabled:false, time:'09:00', format:'both', mode:'auto', model:'', brief:'', audience:'', topics:[], refreshNews:false, feedUrl:'', keywords:'', account:'' };
const initial = () => ({version:1,config:{...defaults},runs:[],events:[],lastScheduledDay:''});
const warning = e => String(e?.message||'本地任务异常').replace(/https?:\/\/[^\s]+/g,'订阅地址').replace(/[a-z]:[\\/][^\s]+/ig,'本机路径').slice(0,220);
function keys(input, allowed) {
  if (!input || typeof input!=='object' || Array.isArray(input) || Object.keys(input).some(k=>!allowed.includes(k))) throw reject('操作参数不正确。');
}
function text(value, max) {
  if (typeof value!=='string' || value.length>max || /[\0-\x08\x0b\x0c\x0e-\x1f]/.test(value)) throw reject('内容过长或包含无效字符。');
  return value.trim();
}
export function validatePlan(input) {
  keys(input,['brief','topics','audience','time','format','mode','model','refreshNews','feedUrl','keywords']);
  const plan={...defaults,...input};
  for(const field of ['brief','audience','model','feedUrl','keywords']) plan[field]=text(plan[field],{brief:500,audience:200,model:120,feedUrl:500,keywords:200}[field]);
  if (!Array.isArray(plan.topics)||plan.topics.length>30) throw reject('请填写不超过 30 个选题。');
  plan.topics=[...new Set(plan.topics.map(t=>text(t,80)).filter(Boolean))];
  if(typeof plan.time!=='string'|| !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(plan.time))throw reject('请设置有效的北京时间。');
  if(!['auto','model','rules'].includes(plan.mode)||!['post','both'].includes(plan.format)||typeof plan.refreshNews!=='boolean') throw reject('请选择有效的创作模式和成品类型。');
  if(plan.model && (!/^[\w.\/:-]+$/.test(plan.model)||/cloud/i.test(plan.model))) throw reject('请选择本机已安装的模型。');
  if(plan.refreshNews && !plan.feedUrl) throw reject('请先指定公开的 RSS 或 Atom 源。');
  if(plan.feedUrl){
    if(/[?#]/.test(plan.feedUrl))throw reject('请使用无令牌、无查询参数的公开订阅地址。');
    Object.assign(plan,validateNewsSettings(plan));
  }
  return plan;
}
function validateLedger(state) {
  if(state?.version!==1 || !Array.isArray(state.runs) || !Array.isArray(state.events) || typeof state.config?.enabled!=='boolean'||typeof state.config.account!=='string')throw reject('自主运营账本无法读取，请检查备份。',503);
  const {enabled,account,...config}=state.config;
  validatePlan(config);
  const seen=new Set();
  for(const r of state.runs){
    if(!idPattern.test(r?.id)||seen.has(r.id)||!['running','delivering','review','shelved','accepted','rejected','failed','cancelled','interrupted','uncertain'].includes(r.status)) throw reject('批次记录无效。',503);
    seen.add(r.id);
  }
  return state;
}
const stamp = now=>new Date(now).toISOString();
const find = (s,id) => {
  const r=s.runs.find(r=>r.id===id);
  if(!r)throw reject('没有找到该批次。',404);
  return r;
};
const log = (s,at,message,id='')=>{
  s.events.unshift({id,at:stamp(at),message});
  s.events.length=Math.min(s.events.length,100);
};
const alive = pid=>{
  if(!Number.isSafeInteger(pid)||pid<=0)return false;
  try {process.kill(pid,0);return true;}catch(e){return e.code!=='ESRCH';}
};
function workspaceStart(queue,account) {
  const c=queue?.value?.config;
  return c?.reviewWorkspace===account && c?.reviewSince || '';
}
function currentRun(r,since){
  return !since || live(r) || r.status==='uncertain' || !r.day || r.day>=since ||
    Date.parse(r.acceptedAt||r.finishedAt)>=Date.parse(since+'T00:00:00+08:00');
}
export function agenda(state, now, account, since='') {
  const {config:c,runs}=state;
  const today=dayOf(now), current=beijing(now).slice(-5);
  const due=state.lastScheduledDay!==today && current>=c.time;
  const coast=gateFor(state,account);
  const waiting=runs.filter(r=>r.status==='review'&&(!r.account||r.account===account)&&currentRun(r,since)).length;
  // Waiting for a series vote is different from waiting for the clock. Never
  // show a past slot as the next scheduled creation while a prerequisite holds.
  const [hold,reason]=!c.enabled?['paused','每日创作已暂停']:
    c.account!==account?['account','当前工作区账号已变化，请重新启用计划']:
    runs.some(live)?['active','有批次正在执行']:
    runs.some(r=>r.status==='uncertain')?['uncertain','请先核对未完成的收稿记录']:
    coast&&coast.stage!=='ready'?['series',coast.reason]:
    waiting>=3?['backlog','有 3 份以上稿件待审，先处理积压']:
    !due?['clock','等待下一次创作']:['',''];
  const nextDay=state.lastScheduledDay===today ? dayOf(now+86400000) : today;
  const nextAt=!hold||hold==='clock'?nextDay+'T'+c.time+':00+08:00':'';
  return {due:!hold,nextAt,reason,today,hold};
}

export class AutopilotService {
  constructor(runtimeDir,{workspace,originals,automation,dailyProduction,douyinOpen,now=Date.now,brain=composeContent,render=renderEdition,renderRace=renderCoast,readVotes=readCoastVotes,plan=buildStrategy,feed=collectNews,inspect=inspectBrain,renderer=inspectRenderer,interval=30000,refine}={}) {
    Object.assign(this,{renderRace,readVotes});
    this.douyinOpen=douyinOpen;
    Object.assign(this,{workspace,originals,automation,dailyProduction,brain,render,plan,feed,inspect,renderer,now,interval});
    this.runtimeDir=resolve(runtimeDir);
    this.root=join(this.runtimeDir,'autopilot');
    this.store=new JsonStore(join(this.root,'ledger.json'),initial(),validateLedger);
    this.editor=new EditorDesk(this,refine);
    this.timer=null; this.inFlight=null; this.lastError=''; this.stopping=false;
  }
  async reviewSince(account) {
    return workspaceStart(await this.automation?.store?.read(),account);
  }
  // Frame updates stay in memory. Polling them cannot invalidate an open form
  // or create hundreds of ledger revisions for one recording.
  filmProgress(run,account) {
    const task=this.inFlight;
    return run.account===account&&run.status==='running'&&task?.id===run.id&&task.film
      ? {film:{...task.film}} : {};
  }
  async context(s, extra=[], queue, read=deskReader()) {
    const [{value:state},originals,production]=await Promise.all([
      read(this.workspace),read(this.originals,'snapshot'),read(this.dailyProduction?.store).catch(()=>null)
    ]);
    const recent=(production?.value.newsItems||[]).filter(row=>Date.parse(row.publishedAt)>=this.now()-48*3600000 && Date.parse(row.publishedAt)<=this.now());
    const config={...s.config,audience:s.config.audience||state.audience};
    const reviewSince=queue===undefined?await this.reviewSince(state.account):workspaceStart(queue,state.account);
    const start=Date.parse(reviewSince+'T00:00:00+08:00');
    const newsItems=[...extra,...recent].filter(row=>!reviewSince||Date.parse(row.publishedAt)>=start);
    const strategy=this.plan({...reviewEvidence(state,originals.posts,reviewSince),newsItems,history:s.runs,config,now:this.now()});
    return {state,originals,strategy,config,reviewSince};
  }
  // Only lightweight local ledgers. No topic ranking, render or remote reads.
  async home(read=deskReader()) {
    const [{value:s,revision},{value:{account},revision:workspaceRevision},queue]=await Promise.all([
      read(this.store),read(this.workspace),read(this.automation?.store)
    ]);
    const now=this.now(),p=s.growth?.find(row=>row.account===account);
    const coast=gateFor(s,account);
    const reviewSince=workspaceStart(queue,account);
    const offer=coast&&comparisonOffer(s,account,now,reviewSince);
    const week=p?.weeks?.filter(w=>!reviewSince||w.start>=reviewSince).at(-1);
    // Retain acceptance links for duplicate checks, even across the cutoff.
    const targets=s.runs.filter(r=>r.account===account&&(r.status==='accepted'||live(r)||r.status==='uncertain'||
      r.status==='review'&&currentRun(r,reviewSince)));
    const hints=await this.editor.evidence(s,account,{}, {summary:true,targets});
    const runs=targets.map(r=>r.status==='accepted'?{id:r.id,status:r.status,postKey:r.postKey,draftId:r.draftId}
        :{id:r.id,status:r.status,title:r.content?.title||r.topic?.title||'本地创作',startedAt:r.startedAt,
          ...this.filmProgress(r,account),
          video:!!r.checksums?.video,poster:!!r.checksums?.poster,episode:r.episode?.episode,series:r.episode?.seriesName,
          ...(hints[r.id]?{editorHint:hints[r.id]}:{})});
    const latest=s.runs.find(r=>r.account===account);
    const issue=['failed','interrupted'].includes(latest?.status)&&currentRun(latest,reviewSince)?{id:latest.id,title:latest.content?.title||latest.topic?.title||'本地创作',status:latest.status,startedAt:latest.startedAt,finishedAt:latest.finishedAt}:null;
    return {revision,account,runs,issue,reviewSince,workspaceRevision,queueRevision:queue?.revision,
      enabled:s.config.enabled,time:s.config.time,
      scheduler:{...agenda(s,now,account,reviewSince),running:!!this.timer,error:this.lastError},
      week:week?{end:week.end,net:week.net,visits:week.visits,plays:week.plays}:null,
      series:p?.enabled?p.series.name:'',
      coast:coast?{stage:coast.stage,runId:coast.runId,episode:coast.episode,kind:coast.kind,
        ...(offer?{comparisonOptions:offer.options}:{}),
        ...(coast.stage==='voting'?{counts:coast.counts,options:coast.options,complete:coast.complete,
          checkedAt:coast.checkedAt,checkFailed:!!coast.error}:{}),
        reason:coast.reason,canClose:coast.canClose,total:coast.total,leader:coast.leader,question:coast.question}:null};
  }
  async snapshot(read=deskReader()) {
    const [{value:s,revision},queue]=await Promise.all([read(this.store),read(this.automation?.store).catch(()=>null)]);
    const {state,originals,strategy,reviewSince}=await this.context(s,[],queue,read);
    const growth=growthView(s,state,originals.posts,this.now(),reviewSince);
    if(growth.coast?.selected){
      const action=comparisonAction(s,state.account,this.now(),reviewSince,growth.coast);
      if(action)growth.coast.comparisonAction=action;
      if(action?.ready)growth.coast.canCompare=true;
      const making=comparisonAction(s,state.account,this.now(),reviewSince,growth.coast,'making');
      if(making)growth.coast.makingAction=making;
    }
    const targets=s.runs.filter(r=>currentRun(r,reviewSince));
    const reviews=await this.editor.evidence(s,state.account,growth,{reviewSince,targets,read});
    const check=publicationIndex(this.runtimeDir,state,s);
    const entries=new Map(), drafts=new Map((state.drafts||[]).map(d=>[d.id,d]));
    for(const entry of queue?.value?.items||[]) {
      if(entry.sourceDraftId&&!entries.has(entry.sourceDraftId))entries.set(entry.sourceDraftId,entry);
    }
    const active=targets.map(row=>{
      const {owner,checksums,account,...r}=row;
      const entry=entries.get(r.draftId);
      const handoffBlocked=row.status==='accepted' && row.draftId && !entry
        ? this.editionQueueIssue(s,state,drafts.get(row.draftId),row,true,check)
        : entry && (canEditPublication(entry)||entry.status==='approved') ? check(entry) : '';
      return {...r,...this.filmProgress(row,state.account),...(reviews[r.id]?{editor:reviews[r.id]}:{}),accountChanged:!account||account!==state.account,
        handoffBlocked,
        queueStatus:entry?.queueArchivedAt && entry.status!=='published'?'archived':entry?.status||'',posterUrl:checksums?.poster?'/api/autopilot/media/'+r.id+'/poster':'',
        videoUrl:checksums?.video?'/api/autopilot/media/'+r.id+'/video':''};
    });
    const queueIssue=draftQueueIssue(queue?.value,state.account);
    return {revision,config:s.config,runs:active,events:s.events.slice(0,25),strategy,growth,reviewSince,
      scheduler:{...agenda(s,this.now(),state.account,reviewSince),running:!!this.timer,error:this.lastError},
      account:state.account,persona:state.persona,audience:state.audience,queueReady:!queueIssue,queueIssue,
      warnings:originals.warnings||[],counts:{review:active.filter(r=>r.status==='review').length,accepted:active.filter(r=>r.status==='accepted').length,issues:active.filter(r=>['failed','interrupted','uncertain'].includes(r.status)).length}};
  }
  async readiness() {
    const opts={runtimeDir:this.runtimeDir,signal:AbortSignal.timeout(12000)};
    const [brain,renderer]=await Promise.all([this.inspect(opts),this.renderer(opts)]);
    return {brain,renderer};
  }
  async change(revision, update) {
    if(typeof revision!=='string' || !revision)throw reject('请先加载最新运营版本。',428);
    return this.store.update(update,revision);
  }
  async growth(input,revision) { return updateGrowth(this,input,revision); }
  async configure(input,revision) {
    const config=validatePlan(input);
    await this.change(revision,s=>{
      if(s.runs.some(live))throw conflict('请在当前批次结束后更改策略。');
      s.config={...config,enabled:s.config.enabled,account:s.config.account};
      log(s,this.now(),'已保存运营策略');
    });
    return this.snapshot();
  }
  async enable(revision) {
    const {value:state}=await this.workspace.read();
    await this.change(revision,s=>{
      if(!state.account || !state.account.trim()) throw reject('请先设置工作区账号。');
      s.config.enabled=true;s.config.account=state.account;
      log(s,this.now(),'已开启每日本地创作 · '+s.config.time);
    });
    return this.snapshot();
  }
  async pause(revision) {
    await this.change(revision,s=>{s.config.enabled=false;log(s,this.now(),'已暂停每日创作，已开始的批次不受影响');});
    return this.snapshot();
  }
  async recover() {
    const {value:s}=await this.store.read();
    if(!s.runs.some(r=>live(r)&&!alive(r.owner)))return;
    await this.store.update(current=>{
      for(const r of current.runs) if(live(r)&&!alive(r.owner)) {
        r.status=r.status==='delivering'?'uncertain':'interrupted';
        r.error=r.status==='uncertain'?'收稿中断，请核对已生成的草稿。':'生成进程中断，未自动重试。';
        r.finishedAt=stamp(this.now());log(current,this.now(),r.error,r.id);
      }
    });
  }
  async start() {
    if(this.timer)return;
    this.stopping=false;
    await this.recover();
    if(this.stopping)return;
    this.timer=setInterval(()=>void this.tick(),this.interval);this.timer.unref?.();
    void this.tick();
  }
  async tick() {
    if(this.stopping||this.ticking||this.inFlight)return;
    this.ticking=true;
    try {
      await this.recover();
      const {value:s,revision}=await this.store.read();
      this.lastError='';
      if(s.config.enabled&&beijing(this.now()).slice(-5)>=s.config.time&&gateFor(s,s.config.account)?.stage==='voting'){
        await checkCoastDaily(this,s,revision);
        return;
      }
      if(!s.config.enabled)return;
      const since=await this.reviewSince(s.config.account);
      if(!agenda(s,this.now(),s.config.account,since).due)return;
      if(this.advisor&&(await this.workspace.read()).value.account!==s.config.account)return;
      const slot=await this.advisor?.dailySlot(s.config.account,s,this.now());
      if(slot?.skip){
        await this.change(revision,async current=>{
          if((await this.workspace.read()).value.account!==s.config.account)return;
          const next=agenda(current,this.now(),s.config.account,since);
          if(!next.due)return;
          current.lastScheduledDay=next.today;
          log(current,this.now(),slot.skip);
        });
        return;
      }
      const topic=slot?.automatic&&slot.plan.topicId?{topicId:slot.plan.topicId,feedback:slot.plan.hook}:
        slot?.plan.kind==='topic'?{subject:slot.plan.title,feedback:slot.plan.hook}:{};
      if(!this.stopping) await this.run(topic,revision,'daily',slot);
    }catch(e){if(e.status!==409)this.lastError=warning(e);}
    finally{this.ticking=false;}
  }
  async stop() {
    this.stopping=true;clearInterval(this.timer);this.timer=null;
    this.editor.stop();
    this.inFlight?.controller.abort();
    await this.inFlight?.done;
  }
  async run(input,revision,trigger='manual',scheduled=null) {
    keys(input,['topicId','retryId','feedback','subject','editId','edit','series','replaceId','proposal','comparisonFor','makingFor']);
    const sourceKey=Object.hasOwn(input,'makingFor')?'makingFor':'comparisonFor';
    const requested=Object.hasOwn(input,sourceKey);
    if(requested&&(trigger!=='manual'||scheduled||typeof input[sourceKey]!=='string'||
       !idPattern.test(input[sourceKey])||Object.keys(input).length!==1))
      throw reject('请单独选择当前正片来制作番外。');
    const topicId=text(input.topicId??'',180), retryId=text(input.retryId??'',64), feedback=text(input.feedback??'',500);
    const subject=text(input.subject??'',80);
    const editId=text(input.editId??'',64);
    const replaceId=text(input.replaceId??'',64);
    if(input.series!==undefined && (input.series!==true||subject||topicId||retryId||editId||trigger!=='manual'))throw reject('系列创作不能同时指定其他来源。');
    if(replaceId&&!input.series)throw reject('仅手动系列创作可选择要更新的稿件。');
    if([subject,topicId,retryId,editId].filter(Boolean).length>1)throw reject('请选择一个来源。');
    const assisted=Object.hasOwn(input,'proposal');
    if(assisted&&(!editId||typeof input.proposal!=='string'||!idPattern.test(input.proposal)||Object.keys(input).some(k=>!['editId','proposal'].includes(k))))
      throw reject('精修版本只能应用到对应的原始稿件。');
    if(!!editId!==(assisted||Object.hasOwn(input,'edit')) || editId && (feedback || trigger!=='manual'))throw reject('直接改稿必须选择原始待审稿。');
    if(editId&&!assisted)keys(input.edit,['title','caption','hook','beats','tags','cta']);
    if(this.inFlight||this.stopping)throw conflict('当前无法启动新批次。');
    const id=randomUUID(), now=this.now();
    const {value:wb}=await this.workspace.read();
    const seriesPosts=!requested&&!subject&&!retryId&&!editId&&!topicId?(await this.originals.snapshot()).posts:[];
    const since=await this.reviewSince(wb.account);
    const claimed=await this.change(revision,async s=>{
      if(scheduled){
        if(trigger!=='daily'||scheduled.account!==wb.account||scheduled.plan.date!==dayOf(now)||
          (!scheduled.automatic&&s.runs.some(r=>r.advisorPlanId===scheduled.plan.id)))throw conflict('待执行计划已变化。');
        await this.advisor.verifySlot(scheduled,s);
        if((await this.workspace.read()).value.account!==wb.account||dayOf(this.now())!==scheduled.plan.date)throw conflict('待执行计划已变化。');
        if(scheduled.plan.kind==='series'&&scheduled.plan.episodeKey!==episodeKey(growthView(s,wb,seriesPosts,now,since)))throw conflict('系列进度已更新，请重新核对计划。');
      }
      const slot=agenda(s,now,wb.account,since);
      if(this.stopping||s.runs.some(live))throw conflict('已有批次正在执行。');
      if(trigger==='daily' && !slot.due)throw conflict(slot.reason);
      const prior=retryId?find(s,retryId):null;
      if(prior && (!terminal.has(prior.status)||prior.account!==wb.account))throw conflict('该批次不能重新创作。');
      const parent=editId?find(s,editId):null;
      if(parent && (parent.status!=='review'||parent.account!==wb.account))throw conflict('只能编辑当前账号的待审稿。');
      const replaced=replaceId?find(s,replaceId):null;
      if(replaced && (replaced.status!=='review'||replaced.account!==wb.account||replaced.episode||replaced.comparison))throw conflict('请指定本工作区的非系列待审稿。');
      const sourceId=requested?input[sourceKey]:prior?.comparison?.sourceRunId;
      let comparison=parent?.comparison;
      if(sourceId){
        if(trigger!=='manual'||scheduled||feedback||prior?.status==='rejected')throw conflict('本集番外只能由你单独发起，已退回的版本不会重复制作。');
        const cut=sourceKey==='makingFor'?'making':prior?.comparison?.cut;
        comparison=comparisonOffer(s,wb.account,now,since,cut);
        if(comparison?.sourceRunId!==sourceId)throw conflict('本集已变化、已有番外或待审稿已满，请先刷新核对。');
      }
      if(comparison){
        checkComparisonSource(s,wb.account,comparison);
        if((await this.workspace.read()).value.account!==wb.account||since!==await this.reviewSince(wb.account))
          throw conflict('工作区或记录范围已变化，请刷新后再试。');
      }
      const proposal=assisted?this.editor.resolve(input.proposal,parent,s.config):null;
      const fields=proposal?.edit||input.edit;
      const edit=parent && editedContent(fields,parent.topic);
      if(edit){
        validatePublishText(edit.title,edit.caption);
        if(comparison)checkComparisonCopy(edit,comparison);
        if(Object.keys(fields).every(k=>JSON.stringify(edit[k])===JSON.stringify(parent.content[k])))throw reject('请先修改稿件内容。');
        if(proposal){
          edit.refinedBy=proposal.method;
          edit.notice=proposal.notice;
          edit.refinementReason=proposal.reason;
        }
      }
      if(s.runs.length>=300){
        const idx=s.runs.findLastIndex(r=>terminal.has(r.status)||r.status==='accepted'&&!r.episode?.coast&&!r.comparison);
        if(idx<0)throw conflict('请先处理积压的待审批次。');
        s.runs.splice(idx,1);
      }
      const row={id,day:slot.today,account:wb.account,trigger,owner:process.pid,status:'running',stage:'select',format:s.config.format,
        startedAt:stamp(now),retryId,feedback:feedback||prior?.note||prior?.feedback||'',topic:subject?{
          id:'brief-'+hash(subject).slice(0,24),title:subject,source:'指定选题',url:'',angle:feedback||'用具体的细节展开，不编造事实。',reason:'本轮指定的创作方向，不参与自动排序。'
        }:prior?.topic||null};
      if(scheduled?.automatic){
        const {key,method,title,reason,source,kind}=scheduled.plan;
        row.dailyPick={key,method,title,reason,source,kind};
        if(row.topic)Object.assign(row.topic,{source,reason});
      }else if(scheduled)row.advisorPlanId=scheduled.plan.id;
      if(edit) Object.assign(row,{editedFrom:parent.id,format:parent.format,topic:parent.topic,content:edit,stage:'render'});
      if(comparison)Object.assign(row,{comparison,format:'both',topic:comparisonTopic(comparison)});
      if((parent||prior)?.episode)row.episode=(parent||prior).episode;
      if(!row.topic&&!topicId&&!retryId){
        const growth=growthView(s,wb,seriesPosts,now,since);
        if(input.series||growth.enabled){
          if(!wb.account?.trim())throw reject('请先设置工作区账号。');
          row.episode=growth.upcoming[0];
          row.topic=seriesTopic(row.episode);
          if(replaceId)row.replaces=replaceId;
        }
      }
      if(row.episode?.coast){
        const coast=gateFor(s,wb.account);
        if(!coast||coast.episode!==row.episode.episode||(!edit&&coast.stage!=='ready')||(edit&&coast.runId!==parent.id))throw conflict(coast?.reason||'请先切回当前赛车系列。');
        row.format='both';
      }
      s.runs.unshift(row);
      if(trigger==='daily')s.lastScheduledDay=slot.today;
      log(s,now,trigger==='daily'?'每日计划已启动':'已启动本地创作',id);
    });
    const controller=new AbortController();
    if(this.stopping)controller.abort();
    const work={id,controller};
    this.inFlight=work;
    work.done=this.produce(claimed.value,id,topicId,controller.signal)
      .catch(e=>{this.lastError=warning(e);})
      .finally(()=>{if(this.inFlight===work)this.inFlight=null;});
    return this.snapshot();
  }
  async cancel(input,revision) {
    keys(input,['id']);
    await this.change(revision,s=>{
      const run=find(s,input.id);
      if(run.status!=='running'||run.id!==this.inFlight?.id)throw conflict('该批次已结束或由其他服务执行。');
      run.status='cancelled';run.finishedAt=stamp(this.now());log(s,this.now(),'批次已停止',run.id);
    });
    if(this.inFlight?.id===input.id)this.inFlight.controller.abort();
    return this.snapshot();
  }

  async produce(state,id,topicId,outer) {
    const signal=AbortSignal.any([outer,AbortSignal.timeout(7*60000)]);
    const step=async (patch,message)=>{
      signal.throwIfAborted();
      await this.store.update(s=>{
        const r=find(s,id);
        signal.throwIfAborted();
        if(r.status!=='running')throw conflict('已停止当前任务。');
        if(r.comparison&&patch.status==='review')checkComparisonSource(s,r.account,r.comparison);
        if((r.editedFrom||r.replaces) && patch.status==='review'){
          const parent=find(s,r.editedFrom||r.replaces);
          if(parent.status!=='review'||parent.account!==r.account)throw conflict('原稿状态已变化，请重新核对。');
          if(r.editedFrom&&parent.advisorPlanId)r.advisorPlanId=parent.advisorPlanId;
          if(r.editedFrom&&parent.dailyPick)r.dailyPick=parent.dailyPick;
          Object.assign(parent,{status:'rejected',supersededBy:id,note:r.replaces?'旧稿保留，已改为系列新稿。':'保留旧版，已生成修订稿。',reviewedAt:stamp(this.now())});
        }
        if(patch.status==='review')completeEpisode(s,r);
        Object.assign(r,patch);
        log(s,this.now(),message,id);
      });
    };
    try {
      const run=find(state,id);
      let fresh=[],feedNotice='';
      if(state.config.refreshNews && !topicId && !run.topic) {
        try {
          const result=await this.feed({feedUrl:state.config.feedUrl,keywords:state.config.keywords},join(this.root,'feeds'));
          fresh=result.items;
          feedNotice='订阅源返回 '+fresh.length+' 条近期资讯';
        }catch{feedNotice='本次订阅读取失败，改用本地已有素材';}
      }
      signal.throwIfAborted();
      const {state:wb,strategy,config,originals}=await this.context(state,fresh);
      if(run.account!==wb.account)throw conflict('账号已变化，请在目标工作区重新启动。');
      const topic=run.topic || (topicId?strategy.candidates.find(row=>row.id===topicId):strategy.candidates[0]);
      if(!topic)throw reject('没有可用的新选题，请更新方向或加入新的研究素材。');
      if(!run.editedFrom)await step({stage:'write',topic,feedNotice,insight:strategy.insights[0]?.detail||''},'选中「'+topic.title+'」');
      else config.format=run.format;
      if(run.feedback)config.brief=[config.brief,(run.retryId?'上轮编辑意见 ':'本次创作要求 ')+run.feedback].filter(Boolean).join('\n');
      if(run.retryId){
        const rejected=state.runs.filter(r=>r.account===run.account && r.status==='rejected' && r.topic?.id===topic.id && r.content);
        config.rewriteIndex=rejected.length;
        const prior=rejected.find(r=>r.id===run.retryId) || rejected[0];
        if(prior)config.previousDraft={title:prior.content.title,caption:prior.content.caption};
      }
      const flags=[];
      const initial=run.comparison?(run.editedFrom?run.content:comparisonCopy(run.comparison)):
        await episodeCopy({run,brain:this.brain,runtimeDir:this.runtimeDir,topic,strategy,config,now:this.now(),signal});
      const check=await this.editor.preflight({run:{...run,topic,content:initial},ledger:state,originals:originals.posts,signal});
      if(check){
        const {note,original}=check;
        await step({preflight:{note,original}},note);
      }
      const content=attachEpisode(check?.next||initial,run.episode,flags);
      if(run.comparison){
        checkComparisonCopy(content,run.comparison);
        flags.push((run.comparison.cut==='making'?'幕后片只展示制作过程。':'番外只做实机对比。')+
          '发布前请核对第 '+run.comparison.episode+' 集正片和投票状态。');
      }
      const {title,caption}=validatePublishText(content.title,content.caption);
      if([...title].length>20 || !caption || !['model','rules','edited'].includes(content.method)||!Array.isArray(content.beats)||content.beats.length!==3)throw reject('文案未通过标题、正文或分镜结构校验。');
      const norm=s=>String(s||'').normalize('NFKC').replace(/[\p{P}\s]/gu,'').toLowerCase();
      const exempt=new Set([id]);
      for(let editId=run.editedFrom;editId&&!exempt.has(editId);editId=state.runs.find(r=>r.id===editId)?.editedFrom)exempt.add(editId);
      const previous=[...originals.posts,...state.runs.filter(r=>r.content && !exempt.has(r.id) && (!terminal.has(r.status)||r.status==='rejected'&&!(run.episode?.coast&&r.topic?.id===topic.id))).map(r=>r.content)];
      if(previous.some(p=>norm(p.caption)===norm(caption)))throw reject('文案与已有作品重复，已停止渲染。请更换角度。');
      if(content.method==='rules' && run.feedback)flags.push('离线规则无法理解文字意见。请核对改动，或用本机模型按要求重写。');
      if(previous.some(p=>norm(p.title)===norm(title)))flags.push('标题与已有作品相同，建议换一个角度。');
      if(/第一名|百分之百|100%|保证|稳赚|立刻见效|全网最好|绝对有效/.test(title+caption))flags.push('文案包含绝对化表达，请核实或改写。');
      if(topic.url)flags.push('涉及外部素材，收稿前请核对原始出处。');
      await step({content,flags,stage:'render'},(run.editedFrom?'已校验修订稿':content.method==='model'?'本机模型完成写稿':'已生成规则稿')+'，开始排版');
      let reused;
      if(run.episode?.coast||run.comparison){
        config.format='both';
        if(run.editedFrom)reused=await reuseCoastMedia(this,run,find(state,run.editedFrom),signal);
        if(!reused){
          const onProgress=({phase,frames,total})=>{
            if(!signal.aborted&&this.inFlight?.id===id)this.inFlight.film={phase,frames,total};
          };
          await this.renderRace({runtimeDir:this.runtimeDir,runId:id,...(run.comparison?{comparison:run.comparison}:{episode:run.episode}),signal,onProgress});
        }
      }else await this.render({runtimeDir:this.runtimeDir,runId:id,content,topic,day:run.day,format:config.format,signal});
      const checksums={};
      for(const kind of config.format==='both'?['poster','video']:['poster']){
        signal.throwIfAborted();
        const {bytes}=await this.file(id,kind,reused?.[kind]);
        checksums[kind]=reused?.[kind]??hash(bytes);
      }
      if(run.comparison&&(await this.workspace.read()).value.account!==run.account)throw conflict('制作期间账号已变化，请在原工作区核对番外。');
      await step({checksums,status:'review',stage:'review',finishedAt:stamp(this.now())},'成品已校验，等待审稿');
    }catch(e){
      await this.store.update(s=>{
        const r=find(s,id);
        if(r.status!=='running')return;
        r.status=outer.aborted?'interrupted':'failed';r.finishedAt=stamp(this.now());
        r.error=outer.aborted?'服务停止，批次已中断。':signal.aborted?'生成超时，请检查本地模型与渲染器。':warning(e);
        log(s,this.now(),r.error,id);
      });
    }
  }
  async file(id,kind,expected) {
    if(!idPattern.test(id)||!['poster','video'].includes(kind))throw reject('无效的素材。',404);
    const video=kind==='video';
    const path=join(this.root,'media',id,video?'video.mp4':'poster.png');
    const info=await lstat(path).catch(()=>null);
    if(!info?.isFile() || info.nlink!==1 || info.size<12 || info.size>(video?96:20)*1024*1024 || relative(path,await realpath(path))!=='')throw reject('成品不存在或无法安全读取。',404);
    const bytes=await readFile(path);
    if(video?bytes.toString('ascii',4,8)!=='ftyp':!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw reject('成品编码无效。',422);
    if(expected && hash(bytes)!==expected)throw conflict('成品与审稿时的版本不一致，已停止操作。');
    return {bytes,path};
  }
  async media(id,kind) {
    const {value:s}=await this.store.read(), r=find(s,id);
    if(!['review','shelved','accepted','rejected','delivering','uncertain'].includes(r.status)||!r.checksums?.[kind])throw reject('当前没有可预览的成品。',404);
    return this.file(id,kind,r.checksums[kind]);
  }
  async review(input,revision) {
    keys(input,['id','decision','note']);
    const note=text(input.note||'',500);
    if(['shelve','restore'].includes(input.decision)){
      const shelve=input.decision==='shelve';
      const {value:workspace}=await this.workspace.read();
      await this.change(revision,s=>{
        const r=find(s,input.id);
        if(workspace.account!==r.account||s.runs.some(live)||r.status!==(shelve?'review':'shelved'))throw conflict('请检查稿件状态与当前账号，稍后重试。');
        r.status=shelve?'shelved':'review';
        if(shelve)r.shelvedAt=stamp(this.now());else delete r.shelvedAt;
        log(s,this.now(),shelve?'已暂存到创作记录，可恢复待审':'已恢复至待审',r.id);
      });
      return this.snapshot();
    }
    if(!['accept','reject','reconcile'].includes(input.decision))throw reject('请选择收稿、退回或核对。');
    const accepting=input.decision!=='reject';
    const {value:workspace}=await this.workspace.read();
    const {value:s}=await this.change(revision,s=>{
      const r=find(s,input.id);
      if(r.status!==(input.decision==='reconcile'?'uncertain':'review') || s.runs.some(live))throw conflict('请在当前任务结束后核对批次状态。');
      if(workspace.account!==r.account)throw conflict('工作区账号已变化，不能跨账号收稿。');
      if(input.decision==='accept'&&r.comparison){
        checkComparisonSource(s,r.account,r.comparison);
        checkComparisonCopy(r.content,r.comparison);
      }
      r.note=note||r.note||'';r.reviewedAt=stamp(this.now());r.owner=process.pid;
      r.status=accepting?'delivering':'rejected';
      log(s,this.now(),accepting?'开始核对本机稿件':'已退回，可按意见重新创作',r.id);
    });
    if(!accepting)return this.snapshot();
    const r=find(s,input.id);
    try{
      const postKey='local_'+r.id, draftId=r.format==='both'?'ai-video-'+r.id:'';
      const {title,caption}=r.content;
      const {bytes:poster}=await this.media(r.id,'poster');
      const video=draftId?await this.media(r.id,'video'):null;
      const originals=await this.originals.snapshot();
      const checkAccount=async()=>{
        if((await this.workspace.read()).value.account!==r.account)throw conflict('收稿时账号已变化，请切回原工作区核对。');
      };
      await checkAccount();
      const existing=originals.posts.find(p=>p.key===postKey);
      if(existing){
        if(existing.title!==title || existing.caption!==caption || existing.account!==r.account || !existing.aiGenerated || hash((await this.originals.image(postKey)).bytes)!==r.checksums.poster)throw conflict('同编号的图文已发生变化，不能覆盖。');
      }else{
        await this.originals.importEdition({id:r.id,bytes:poster,title,caption,account:r.account},originals.revision);
      }
      if(draftId){
        const folder=join(this.runtimeDir,'uploads'),asset=join(folder,r.id+'-edition.mp4');
        await mkdir(folder,{recursive:true});
        if(relative(folder,await realpath(folder))!=='')throw conflict('请核对本地素材目录。');
        try {await writeFile(asset,video.bytes,{flag:'wx',mode:0o600});}
        catch(e){if(e.code!=='EEXIST')throw e;}
        await this.checkVideo(asset,r);
        await this.workspace.update(wb=>{
          if(wb.account!==r.account)throw conflict('请切换回原工作区。');
          const prior=wb.drafts.find(d=>d.id===draftId);
          if(prior){
            if(prior.asset!==asset||prior.title!==title||prior.caption!==caption||prior.sourceEditionId!==r.id)throw conflict('发现同编号的其他草稿，不覆盖。');
            return;
          }
          if(wb.trash?.some(d=>d.item?.id===draftId))throw conflict('该草稿已移入回收站，请先检查。');
          wb.drafts.push({id:draftId,sourceEditionId:r.id,title,pubTitle:title,caption,asset,platform:'douyin',format:'视频',status:'待检查',hashtags:'',
            contentDeclaration:'ai-generated',aiGenerated:true,createdAt:stamp(this.now()),updatedAt:stamp(this.now())});
        });
      }
      await this.store.update(async s=>{
        await checkAccount();
        const item=find(s,r.id);
        Object.assign(item,{status:'accepted',postKey,draftId,error:'',acceptedAt:stamp(this.now())});
        log(s,this.now(),draftId?'已收至图文库与视频草稿，尚未投稿':'已收至图文库，尚未投稿',r.id);
      });
    }catch(e){
      await this.store.update(s=>{
        const item=find(s,r.id);
        item.status='uncertain';item.error=warning(e);log(s,this.now(),'本机收稿需核对 · '+item.error,r.id);
      });
    }
    return this.snapshot();
  }
  async checkVideo(asset,r) {
    const info=await lstat(asset).catch(()=>null);
    if(!info?.isFile() || info.nlink!==1 || info.size>96*1024*1024 || relative(asset,await realpath(asset))!=='' || hash(await readFile(asset))!==r.checksums.video)throw conflict('视频素材已变化，请在发布计划里核对。');
  }
  editionQueueIssue(s,wb,d,r,fromEdition,check=publicationIndex(this.runtimeDir,wb,s)) {
    if(!r || r.status!=='accepted' || !d || d.id!==r.draftId || d.sourceEditionId!==r.id || d.sourceProductionId)
      return '原视频草稿与收稿批次不一致，请核对发布计划。';
    const issue=check({sourceDraftId:d.id,aiGenerated:d.aiGenerated,contentDeclaration:d.contentDeclaration},r.checksums?.video);
    if(issue)return issue;
    // Edits must be sent from the planner, where the operator sees the edited copy.
    if(fromEdition && (d.status!=='待检查' || d.pubTitle!==r.content?.title || d.caption!==r.content?.caption || d.hashtags || d.topics))
      return '原稿状态或文案已变化，请在发布计划里核对后送审。';
    return '';
  }
  async queueWorkspaceDraft(wb,d,queueRevision,editionRevision) {
    const handoff=draftHandoff(wb,d);
    let edition,version;
    if(editionRevision || d.sourceEditionId || /^ai-video-[\da-f-]{36}$/i.test(d.id) || /[\\\/][\da-f-]{36}-edition\.mp4$/i.test(d.asset)){
      const {value:s,revision}=await this.store.read();
      if(editionRevision && editionRevision!==revision)throw conflict('批次已变化，请刷新后操作。');
      version=revision;
      edition=s.runs.find(r=>r.id===d.sourceEditionId);
      const issue=this.editionQueueIssue(s,wb,d,edition,!!editionRevision);
      if(issue)throw conflict(issue);
      await this.checkVideo(d.asset,edition);
    }
    return this.automation.importDraft(handoff,queueRevision,async target=>{
      if(edition)await this.checkVideo(target,edition);
      const {value:fresh}=await this.workspace.read();
      verifyHandoff(fresh,wb.account,d,handoff);
      if(edition && (await this.store.read()).revision!==version)
        throw conflict('送审时账号、草稿或批次已变化，请刷新核对。');
    });
  }
  async handoff(input,revision,expectedQueueVersion) {
    keys(input,['id','action','platforms']);
    const {value:s,revision:current}=await this.store.read();
    if(!revision||current!==revision)throw conflict('批次已变化，请刷新后操作。');
    const r=find(s,input.id);
    if(r.status!=='accepted'||!r.draftId)throw conflict('请先收取视频稿件。');
    const {value:wb}=await this.workspace.read(), d=wb.drafts.find(x=>x.id===r.draftId);
    if(!d||wb.account!==r.account ||d.sourceEditionId!==r.id||d.asset!==join(this.runtimeDir,'uploads',r.id+'-edition.mp4')||
      d.status!=='待检查'||d.pubTitle!==r.content.title||d.caption!==r.content.caption||d.format!=='视频'||d.platform!=='douyin'||!d.aiGenerated)throw conflict('原稿状态或内容已变化，请直接在发布计划里操作。');
    let message;
    if(input.action==='queue'){
      if(input.platforms!==undefined)throw reject('队列操作只支持抖音。');
      const {revision:queueVersion}=await this.automation.store.read();
      if(expectedQueueVersion!==undefined&&expectedQueueVersion!==queueVersion)throw conflict('发布队列有变化，请核对后再送审。');
      await this.queueWorkspaceDraft(wb,d,queueVersion,current);
      message='视频已进入抖音待审批队列，未投稿';
    }else if(input.action==='package'){
      await this.checkVideo(d.asset,r);
      const {output}=await distributionHandler(this.runtimeDir,this.workspace).execute({draftId:d.id,platforms:input.platforms},
        {expectedSource:{account:r.account,draft:d,sha256:r.checksums.video}});
      message=output.summary;
      await this.store.update(value=>{
        find(value,r.id).bundle={id:output.id,platforms:output.packages.map(x=>x.label),path:output.artifacts[0]};
      });
    }else throw reject('未知的交付操作。');
    await this.store.update(value=>log(value,this.now(),message,r.id));
    return this.snapshot();
  }
}
