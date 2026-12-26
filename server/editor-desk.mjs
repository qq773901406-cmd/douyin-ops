import {createHash,randomUUID} from 'node:crypto';
import {deskReader} from './desk-reads.mjs';
import {editorEvidence} from './editor-evidence.mjs';
import {reviewProfile} from './growth-advisor.mjs';
import {refineDraft} from './editor-coach.mjs';
import {editedContent} from './autopilot-brain.mjs';
import {attachEpisode} from './growth.mjs';
import {checkComparisonCopy} from './coast-side-story.mjs';
import {validatePublishText} from '../shared/automation-model.mjs';

const fail=(message,status=409)=>{throw Object.assign(new Error(message),{status});};
const digest=data=>createHash('sha256').update(JSON.stringify(data)).digest('hex');
const sourceKey=(run,config)=>digest([run.account,run.id,run.format,run.topic,run.episode,run.comparison,run.content,config.mode,config.model]);
const ttl=20*60*1000;
const copyFields=['title','caption','hook','beats','cta','tags'];
const same=(x,y)=>JSON.stringify(x)===JSON.stringify(y);
const norm=s=>s.normalize('NFKC').replace(/[\p{P}\s]/gu,'').toLowerCase();

function validatedEdit(run,ledger,result){
  const edit=Object.fromEntries(copyFields.map(k=>[k,result.edit?.[k]]));
  const clean=editedContent(edit,run.topic);
  validatePublishText(clean.title,clean.caption);
  attachEpisode(clean,run.episode,[]);
  if(run.comparison)checkComparisonCopy(clean,run.comparison);
  if(!['model','rules'].includes(result.method)||copyFields.slice(2).some(k=>!same(clean[k],run.content[k])))
    fail('本次输出改变了原有分镜、互动或标签，未采纳。',422);
  if(norm(clean.caption)===norm(run.content.caption)&&norm(clean.title)===norm(run.content.title))
    fail('这次没有实质性改动，建议保留原稿。',422);
  if(ledger.runs.some(r=>r.account===run.account&&r.id!==run.id&&r.content?.caption&&norm(r.content.caption)===norm(clean.caption)&&norm(clean.caption)!==norm(run.content.caption)))
    fail('建议文案与其他批次重复，已保留原稿。',422);
  return clean;
}

// Model output is a proposal. Only the existing /run revision path can make a
// new edition. Keep draft copy in process memory, outside the account ledger.
export class EditorDesk {
  constructor(service,refine=refineDraft){
    this.service=service;
    this.refine=refine;
    this.cache=new Map();
    this.current=null;
  }
  stop(){
    this.current?.abort();
    this.cache.clear();
  }
  // Only newly written automatic picks are eligible. No manual plan, existing
  // edition, retry or accepted content is rewritten in the background.
  async preflight({run,ledger,originals,signal}){
    if(!run.dailyPick||run.trigger!=='daily'||run.editedFrom||run.retryId||run.advisorPlanId)return null;
    const {account,content}=run;
    const draft={...run,status:'review'};
    const history=ledger.runs.filter(r=>r.account===account&&r.id!==run.id);
    const inspect=copy=>editorEvidence({run:{...draft,content:copy},history,now:this.service.now()}).checks.filter(c=>c.tone==='warn');
    const before=inspect(content);
    if(!before.length||before.some(c=>c.label==='投票选项'))return null;
    const keep={note:'预审发现可改进的地方，保留初稿供你核对。'};
    try{
      const {mode,model}=ledger.config;
      const result=await this.refine({run:draft,config:{mode,model},context:{note:before[0].detail,signals:[run.dailyPick.reason]},
        signal:AbortSignal.any([signal,AbortSignal.timeout(85000)])});
      signal.throwIfAborted();
      const clean=validatedEdit(draft,ledger,result);
      const remaining=inspect(clean);
      if(remaining.length>=before.length||remaining.some(x=>!before.some(y=>x.label===y.label))||
        originals.some(p=>norm(p.caption||'')===norm(clean.caption)||norm(p.title||'')===norm(clean.title))||
        history.some(r=>r.content?.title&&norm(r.content.title)===norm(clean.title)))return keep;
      const next={...content,title:clean.title,caption:clean.caption,refinedBy:result.method,
        notice:[content.notice,result.notice].filter(Boolean).join(' '),refinementReason:result.reason};
      return {next,note:'已根据预审调整标题和开头，分镜和结尾不变。',original:{title:content.title,caption:content.caption}};
    }catch{
      signal.throwIfAborted();
      return keep;
    }
  }
  async evidence(ledger,account,growth,{summary=false,reviewSince='',targets=ledger.runs,read=deskReader()}={}){
    const reviews=targets.filter(r=>r.account===account&&r.status==='review'&&r.content&&r.topic);
    if(!reviews.length||!account)return {};
    const history=ledger.runs.filter(r=>r.account===account);
    let profile={},missing=false;
    try{
      const db=summary?null:await read(this.service.advisor?.store);
      profile=reviewProfile(db?.value?.profiles?.find(r=>r.account===account)||{},reviewSince);
    }catch{missing=true;}
    const result={};
    for(const run of reviews){
      try{
        const record=editorEvidence({run,profile,growth,history,now:this.service.now()});
        if(summary){
          if(record.checks.some(x=>x.tone==='warn'))result[run.id]=record.note;
        }else result[run.id]=missing?{...record,signals:[],next:'复盘暂时不可用，本次只核对本地稿件。'}:record;
      }catch{
        // An incomplete historical draft must not break the review desk.
        if(!summary)result[run.id]={checks:[],signals:[],note:'只依据当前稿件调整开场，保留原意。',next:'暂无完整对照，先核对原稿。'};
      }
    }
    return result;
  }
  async source(id,account,revision){
    const ap=this.service;
    const [{value:ledger,revision:actual},{value:workspace}]=await Promise.all([ap.store.read(),ap.workspace.read()]);
    const run=ledger.runs.find(r=>r.id===id&&r.account===account);
    if(!account||workspace.account!==account||!revision||actual!==revision||run?.status!=='review'||!run.topic||!run.content)
      fail('稿件或账号已变化，请刷新后重新选稿。');
    if(ap.stopping||ledger.runs.some(r=>['running','delivering'].includes(r.status)))fail('请等当前创作完成再精修。');
    return {run,ledger};
  }
  async suggest(input,revision,outer){
    if(!input||typeof input.id!=='string'||typeof input.account!=='string'||Object.keys(input).some(k=>!['id','account'].includes(k)))
      fail('只接受当前待审稿和账号。',400);
    const {account,id}=input,ap=this.service;
    if(this.current)fail('本机正在精修另一篇，请稍后再试。');
    const controller=new AbortController();
    this.current=controller;
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(85000),...(outer?[outer]:[])]);
    try{
      signal.throwIfAborted();
      const {run,ledger}=await this.source(id,account,revision);
      const view=await ap.snapshot();
      if(view.revision!==revision||view.account!==account)fail('工作区已更新，请刷新。');
      const report=view.runs.find(r=>r.id===id)?.editor;
      if(!report)fail('这篇稿件的预审未就绪。');
      const context={note:report.note,signals:report.signals};
      const config={mode:ledger.config.mode,model:ledger.config.model};
      const source=sourceKey(run,config);
      const key=digest([source,context]);
      this.expire();
      const cached=this.cache.get(key);
      if(cached){
        await this.source(id,account,revision);
        return {...cached.result,report,cached:true};
      }
      const result=await this.refine({run,config,context,signal});
      signal.throwIfAborted();
      const clean=validatedEdit(run,ledger,result);
      await this.source(id,account,revision);
      signal.throwIfAborted();
      const packet={id,token:randomUUID(),method:result.method,notice:result.notice,reason:result.reason,
        edit:Object.fromEntries(copyFields.map(k=>[k,clean[k]]))};
      if(this.cache.size>=12)this.cache.delete(this.cache.keys().next().value);
      this.cache.set(key,{account,source,result:packet,expires:ap.now()+ttl});
      return {...packet,report,cached:false};
    }finally{this.current=null;}
  }
  expire(){
    const now=this.service.now();
    for(const [key,r] of this.cache)if(r.expires<=now)this.cache.delete(key);
  }
  // Bind the displayed proposal to the original draft and account. Never take
  // model names, review statuses or a purported edit history from the browser.
  resolve(token,parent,config){
    this.expire();
    const item=[...this.cache.values()].find(r=>r.account===parent.account&&r.result.id===parent.id&&r.result.token===token);
    if(!item||item.source!==sourceKey(parent,config))fail('精修预览已过期或与稿件不符，请重新生成。');
    return item.result;
  }
}
