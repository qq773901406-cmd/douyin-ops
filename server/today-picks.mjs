import {audienceSignal} from './editor-evidence.mjs';
import {dayOf,slowedToday} from './growth-decisions.mjs';

const rows=value=>Array.isArray(value)?value.filter(row=>row&&typeof row==='object'):[];
const text=value=>typeof value==='string'?value.trim():'';
const sameAccount=(row,account)=>!row.accountChanged&&(row.account===undefined||row.account===account);
const copyKey=r=>text(r.content?.caption).normalize('NFKC').replace(/[\p{P}\s]/gu,'').toLowerCase();
const preview=r=>r.format==='both'?text(r.posterUrl)&&text(r.videoUrl):text(r.posterUrl)||text(r.videoUrl);

// Bind evidence to a single unambiguous published work. Never attribute the
// account's net followers, or another series' observations, to a draft.
function recentWorks(advisor,now){
  const index=new Map();
  for(const w of rows(advisor.works)){
    const at=Date.parse(w.publishedAt);
    if(!text(w.workId)||!sameAccount(w,advisor.account)||!(at<=now&&at>=now-30*86400000)||
      (w.visibility&&!['public','unknown'].includes(w.visibility))||(w.platform&&!['douyin','抖音'].includes(w.platform)))continue;
    index.set(w.workId,index.has(w.workId)?null:w);
  }
  return [...index.values()].filter(Boolean);
}

function performance(series,advisor,works){
  if(!series)return;
  // GrowthAdvisor has already compared each observation with earlier works
  // in the same window. A 24 h lift never outranks a mature 72 h lift.
  for(const hours of [72,24]){
    const hit=rows(advisor.signals?.recommendations).find(row=>{
      if(row.window!==hours||row.series!==series||!sameAccount(row,advisor.account)||
        !Number.isInteger(row.samples)||row.samples<3||!Number.isFinite(row.baseline))return false;
      const point=works.find(w=>w.workId===row.workId&&w.series===series)?.['h'+hours];
      return point?.plays>=500&&point.followers>=3&&Number.isFinite(point.perK)&&point.perK===row.perK&&point.perK>row.baseline;
    });
    if(hit)return {hours,reason:`同栏目有一篇 ${hours} 小时每千播放吸粉 ${hit.perK} 人，历史同期中位数为 ${hit.baseline} 人。`+
      (hours===24?'仅作早期参考。':'')};
  }
}

function coastReason(run){
  const kind=run.episode.coast.kind;
  if(kind==='收官')return '按前三轮投票组合完成收官，这篇可以回应一路参与的观众。';
  const next={地图:'下一张地图',赛车:'下一辆车',玩法:'下一种玩法'}[kind]||'下一集的内容';
  return '本集让观众投票决定'+next+'，下集可以直接回应这次选择。';
}

function priority(run,{ap,advisor,works,plans,now,day}){
  const series=text(run.episode?.seriesName)||text(run.content.series?.name);
  const checks=rows(run.editor?.checks).filter(c=>c.tone==='warn');
  const rank=(tier,reason)=>({id:run.id,tier,reason,warnings:checks.length,created:Date.parse(run.startedAt)||0});
  const coast=run.episode?.coast;
  if(coast&&checks.some(c=>c.label==='投票选项'))return rank(9,'正文或标题中的投票选项需要先和片尾核对。');
  if(plans.some(p=>p.runId===run.id&&(p.kind==='task'?p.stage==='review'&&p.status==='approved':
    p.status==='produced'&&p.id&&p.id===run.advisorPlanId))){
    return rank(0,'这是今天已采纳的计划对应的待审稿，优先核对成品。');
  }
  if(coast)return rank(1,coastReason(run));
  if(run.comparison){
    const intro=run.comparison.cut==='making'?'用本集赛道展示铺路、搭景和实机试跑。':
      '把'+run.comparison.options.join('和')+'放在同一里程对比。';
    return rank(1,intro+'番外不计票，投票留在第 '+run.comparison.episode+' 集正片。');
  }
  if(checks.some(c=>c.label==='近期相似稿'))return rank(8,'和近期稿件相似，先核对这期独有的看点。');
  if(series&&advisor.autoReduce&&slowedToday(rows(advisor.signals?.cooldowns).filter(r=>sameAccount(r,ap.account)),series,now))
    return rank(7,'同栏目连续三篇吸粉较低，今天在降频期，建议先看其他稿件。');
  const history=performance(series,advisor,works);
  if(history?.hours===72)return rank(2,history.reason);
  const demand=audienceSignal(advisor,run,works,now);
  if(demand)return rank(3,demand);
  if(history)return rank(4,history.reason);
  if(run.dailyPick?.key&&advisor.decision?.day===day&&run.dailyPick.key===advisor.decision.key)
    return rank(5,'这篇对应今天的选题建议，先看成品是否回应了原题。');
  if(run.episode?.seriesId&&ap.growth?.enabled&&ap.growth.seriesId===run.episode.seriesId)
    return rank(5,'这篇延续当前连载，先核对本集与上集预告是否衔接。');
  if(checks.length)return rank(6,'可比数据不足，建议先核对预审指出的文案问题。');
  if(run.episode?.nextTitle)return rank(6,'这篇留有下集预告，可以先试连载。吸粉效果还需验证。');
  return rank(6,'暂无足够的吸粉对照，先看成品是否符合账号方向。');
}

/** Read-only ordering of completed editions. The service owns all review,
 * media integrity and delivery checks, including the final revision guard. */
export function todayPicks({ap,advisor,now}={}){
  if(!text(ap?.account)||!Number.isSafeInteger(now))return [];
  const own=row=>sameAccount(row,ap.account),day=dayOf(now);
  const runs=rows(ap.runs).filter(own);
  const context=advisor?.account===ap.account&&own(advisor)?{...advisor,demands:rows(advisor.demands).filter(own)}:{};
  const plans=rows(context.plans).filter(p=>own(p)&&p.date===day);
  const works=recentWorks(context,now);
  const coast=ap.growth?.coast;
  const tracked=new Set(rows(ap.growth?.tracked).filter(own).map(w=>w.runId));
  const seen=new Set(runs.filter(r=>['accepted','uncertain','delivering'].includes(r.status)).map(copyKey).filter(Boolean));
  const candidates=[];
  for(const r of runs){
    if(!text(r.id)||r.status!=='review'||r.draftId||r.postKey||r.queueStatus||r.supersededBy||tracked.has(r.id)||
      !text(r.content?.title)||!text(r.content.caption)||!preview(r))continue;
    if(r.episode?.coast&&(!coast?.selected||coast.stage!=='review'||coast.runId!==r.id||coast.episode!==r.episode.episode))continue;
    if(r.comparison&&(!coast?.selected||!['bind','voting'].includes(coast.stage)||r.comparison.sourceRunId!==coast.runId||
      r.comparison.episode!==coast.episode||!Array.isArray(r.comparison.options)||r.comparison.options.length!==2||
      r.comparison.options.some((o,i)=>o!==coast.options?.[i])))continue;
    const key=copyKey(r);
    if(!key||seen.has(key))continue;
    candidates.push({...priority(r,{ap,advisor:context,works,plans,now,day}),key});
  }
  candidates.sort((a,b)=>a.tier-b.tier||a.warnings-b.warnings||b.created-a.created||a.id.localeCompare(b.id));
  const picks=[];
  for(const {id,reason,key} of candidates){
    if(seen.has(key))continue;
    picks.push({id,reason});
    if(picks.length===3)break;
    seen.add(key);
  }
  return picks;
}
