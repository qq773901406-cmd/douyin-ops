import {dayOf,problem} from './growth-decisions.mjs';
import {deskReader} from './desk-reads.mjs';
import {deskQueue} from './desk-queue.mjs';
import {todayPicks} from './today-picks.mjs';
import {draftQueueIssue} from '../shared/automation-model.mjs';

const conflict=message=>{throw problem(message,409);};
const live=r=>['running','delivering'].includes(r.status);
const acceptedToday=(r,day)=>r.status==='accepted'&&Number.isFinite(Date.parse(r.acceptedAt))&&dayOf(Date.parse(r.acceptedAt))===day;
const exact=(input,keys)=>input&&typeof input==='object'&&!Array.isArray(input)&&
  Object.keys(input).length===keys.length&&keys.every(k=>Object.hasOwn(input,k)&&typeof input[k]==='string'&&input[k]);

// A read is deliberately side-effect free. It never runs the model, polls the
// platform, imports a file or creates a plan. Only the current shortlist leaves
// the server. An accepted edition is itself the receipt, even after a restart.
export class TodayDesk {
  constructor(ap){this.ap=ap;}
  async summary(read=deskReader()){
    const home=await this.ap.home(read);
    const advice=await this.ap.advisor?.brief(home.account,read,home.reviewSince).catch(()=>({error:true}));
    return {...home,advice};
  }
  async overview(publication){
    const read=deskReader();
    // Preserve independent panels if a ledger is damaged. Raw store values,
    // file paths in exceptions and failures from other panels never leak out.
    const panels={posts:read(this.ap.originals,'snapshot'),automation:Promise.resolve().then(()=>publication(read)).then(deskQueue),
      home:this.summary(read),today:this.#shortlist(read)};
    const results=await Promise.allSettled(Object.values(panels));
    const overview=Object.fromEntries(Object.keys(panels).map((key,i)=>{
      const value=results[i].status==='fulfilled'&&results[i].value;
      return [key,value?{ok:true,...value}:null];
    }));
    const account=overview.home?.account??overview.today?.account;
    if(account!==undefined)await this.#verifyAccount(account);
    return overview;
  }
  async #verifyAccount(account){
    if((await this.ap.workspace.read()).value.account!==account)
      conflict('工作区账号已变化，请刷新后再试。');
  }
  async view(){
    const view=await this.#shortlist(deskReader());
    await this.#verifyAccount(view.account);
    return view;
  }
  async #shortlist(read){
    const svc=this.ap;
    const ap=await svc.snapshot(read);
    const {account,revision}=ap;
    const [advisor,queue]=await Promise.all([
      svc.advisor?.snapshot(ap,read).catch(()=>null),
      read(svc.automation?.store).catch(()=>null)
    ]);
    const now=svc.now(),day=dayOf(now),runs=ap.runs.filter(r=>!r.accountChanged);
    if(!account||advisor&&account!==advisor.account)
      conflict('工作区账号已变化，请刷新后再试。');
    const todayPlan=advisor?.plans?.find(p=>p.date===day&&p.status==='review');
    const daily=!!(ap.config.enabled&&ap.config.account===account);
    const review=!!(advisor?.enabled&&advisor.linked);
    const info={account,revision,day,choices:[],
      daily,time:ap.config.time,review,linked:!!advisor?.linked,needsCheck:!advisor||!!advisor.error,
      automatic:daily&&review,checkedAt:advisor?.checkedAt||'',due:advisor?.signals?.summary?.due||0,
      plan:todayPlan?.title||'',decision:advisor?.decision?.title||'',
      summary:advisor?.signals?.summary?{at24:advisor.signals.summary.captured24,at72:advisor.signals.summary.captured72,
        paired24:advisor.signals.summary.paired24,paired72:advisor.signals.summary.paired72}:null};
    const blocked=runs.find(r=>r.status==='uncertain')||runs.find(live);
    if(blocked)return {...info,stage:live(blocked)?'active':'uncertain',runId:blocked.id};
    const done=runs.filter(r=>acceptedToday(r,day)).sort((a,b)=>Date.parse(b.acceptedAt)-Date.parse(a.acceptedAt))[0];
    if(done){
      const item=done.draftId&&queue?.value.items.find(r=>r.sourceDraftId===done.draftId);
      return {...info,stage:'done',done:{id:done.id,title:done.content?.title,draftId:done.draftId,
        poster:!!done.posterUrl,entryId:item?.id||'',status:item?.queueArchivedAt && item.status!=='published'?'archived':item?.status||'',
        needsCheck:!!done.handoffBlocked,...(done.handoffBlocked?{sourceIssue:done.handoffBlocked}:{})}};
    }
    const shortlist=todayPicks({ap,advisor:advisor||{},now});
    const coast=ap.growth?.coast;
    if(coast?.selected&&coast.canCompare&&coast.runId)info.comparisonFor=coast.runId;
    const eligible=new Map(runs.filter(r=>r.status==='review'&&r.content&&r.posterUrl&&(r.format!=='both'||r.videoUrl)).map(r=>[r.id,r]));
    const choices=[];
    const queueIssue=draftQueueIssue(queue?.value,account);
    for(const {id,reason} of shortlist){
      const r=eligible.get(id);
      if(!r)continue;
      const previous=runs.find(p=>p.id===r.editedFrom&&p.supersededBy===r.id&&p.content);
      const ballot=r.editor?.checks?.find(c=>c.label==='投票选项'&&c.tone==='warn');
      const caution=ballot?.detail||r.flags?.find(flag=>/绝对化表达|核对原始出处/.test(flag))||'';
      const canQueue=!!(!caution&&r.format==='both'&&queue?.revision&&!queueIssue);
      const stamp=Date.parse(r.finishedAt||r.startedAt);
      const producedDay=Number.isFinite(stamp)?dayOf(stamp):r.day;
      choices.push({id,title:r.content.title,caption:r.content.caption,video:r.format==='both',
        producedDay,contentDeclaration:'ai-generated',...(r.format==='both'&&queueIssue?{queueIssue}:{}),
        series:r.comparison?.cut==='making'?'落日海岸 · 制作幕后':r.comparison?'落日海岸 · 番外':r.episode?.seriesName||'',
        episode:r.episode?.episode,reason,
        suggestion:r.editor?.note||'',signals:r.editor?.signals?.filter(text=>text!==reason).slice(0,2)||[],flags:r.flags?.slice(0,3)||[],
        source:r.dailyPick?.source||'',preflight:r.preflight,caution,canQueue,canRevise:!!r.editor,
        edition:r.content.refinedBy||'',previous:previous?{title:previous.content.title,caption:previous.content.caption}:null});
    }
    const failed=runs.find(r=>r.editedFrom&&['interrupted','failed'].includes(r.status)&&eligible.has(r.editedFrom));
    return {...info,stage:choices.length?'review':'idle',choices,
      queueRevision:choices.some(r=>r.canQueue)?queue.revision:'',
      failed:failed&&runs.find(r=>r.editedFrom===failed.editedFrom)?.id===failed.id?failed.editedFrom:''};
  }

  // A single explicit decision can collect this exact edition and, for a
  // video, request a pending review. There is no approve or publish operation.
  async decide(input,revision,signal){
    const keys=['action','id','account','day'];
    if(input?.action==='queue')keys.push('queueRevision');
    if(!exact(input,keys)||!['draft','queue','revise','compare'].includes(input.action))throw problem('请选择一份当前稿件。');
    const {id,account,action}=input,svc=this.ap;
    const view=await this.view();
    const selected=view.choices.find(r=>r.id===id);
    if(!revision||view.revision!==revision||view.account!==account||view.day!==input.day||
       (action==='compare'?view.comparisonFor!==id:!selected))
      conflict('稿件、日期或账号已变化，请刷新后重新选择。');
    if(action==='queue'&&(!selected.canQueue||input.queueRevision!==view.queueRevision))
      conflict('发布设置或队列有变化，请刷新核对后再送审。');
    signal?.throwIfAborted();
    if(action==='compare'){
      if(dayOf(svc.now())!==view.day)conflict('日期已变化，请重新选择。');
      const next=await svc.run({comparisonFor:id},revision);
      const story=next.runs.find(r=>r.comparison?.sourceRunId===id&&!r.accountChanged);
      return {stage:'creating',id:story?.id,message:'正在本机制作实机番外，完成后会出现在待审稿中。'};
    }
    if(action==='revise'){
      const proposal=await svc.editor.suggest({id,account},revision,signal);
      signal?.throwIfAborted();
      if(view.day!==dayOf(svc.now()))conflict('日期已变化，请重新选择。');
      const next=await svc.run({editId:id,proposal:proposal.token},revision);
      const edition=next.runs.find(r=>r.editedFrom===id);
      return {stage:'revising',id:edition?.id,method:proposal.method};
    }
    const result=await svc.review({id,decision:'accept'},revision);
    const accepted=result.runs.find(r=>r.id===id);
    if(accepted?.status!=='accepted'||accepted.accountChanged||result.account!==account)
      return {stage:'uncertain',id,message:'收稿结果需要核对，请查看原稿记录。'};
    if(action==='draft')return {stage:'saved',id,message:'已收至本地，未投稿。'};
    // Never replay collection after a partial success. The queue has its own
    // revision, account, source identity, content and media checks.
    try{
      await svc.handoff({id,action:'queue'},result.revision,input.queueRevision);
      return {stage:'pending',id,message:'已送到本机待审批队列，尚未投稿。'};
    }catch{
      return {stage:'check',id,message:'原稿已保存，送审结果需核对。请查看原稿和发布队列。'};
    }
  }
}
