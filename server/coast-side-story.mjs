import {isDeepStrictEqual} from 'node:util';
import {coastComparison,gateFor,reversedBallot} from './coast-series.mjs';

const titles=[
  ['落日海岸番外｜雨夜还是黄沙','落日海岸番外｜霓虹桥对红岩门','落日海岸番外｜下一站去哪条路'],
  ['落日海岸番外｜两辆车同弯亮相','落日海岸番外｜这次只换车','落日海岸番外｜拉力车还是超跑'],
  ['落日海岸番外｜冲线还是甩尾','落日海岸番外｜同一个弯两种过法','落日海岸番外｜限时还是漂移']
];
const openings=[
  ['同一辆车，一边穿过霓虹桥，一边冲进红岩石门。','盯住第一个弯。上面往左，下面往右。','同一脚氮气，冲进雨里还是沙漠里？'],
  ['路不变，把两辆车放在同一个弯，看车身和尾翼。','先看离地高度，再看转过来时的车头。','看车尾你就能认出这两辆车吗？'],
  ['同一辆车进同一个弯，上面抢时间，下面拉长漂移距离。','一个要赶在倒数前冲线，一个要守住漂移距离。','进弯这一刻，你想抢时间还是甩车尾？']
];
const fail=message=>{throw Object.assign(new Error(message),{status:409});};
const closed=new Set(['failed','interrupted','cancelled']);
const day=t=>new Date(t+28800000).toISOString().slice(0,10);
const validTime=time=>Number.isFinite(Date.parse(time));
const matches=(row,account)=>!row.account||row.account===account;
const recent=(row,since)=>!since||!row.day||row.day>=since||
  Date.parse(row.acceptedAt||row.finishedAt)>=Date.parse(since+'T00:00:00+08:00');
const sameCut=(row,id,cut)=>row.comparison?.sourceRunId===id&&(row.comparison.cut||'compare')===cut;

// Recomputed under the ledger lock. The request carries only the source ID,
// never a choice, winner, counter, asset path or arbitrary render settings.
export function comparisonOffer(state,account,now,since='',cut='compare'){
  if(!account?.trim()||state.runs.some(r=>['running','delivering','uncertain'].includes(r.status)))return null;
  const view=gateFor(state,account);
  if(!view||!['bind','voting'].includes(view.stage)||view.canClose||view.error)return null;
  const source=state.runs.find(r=>r.id===view.runId);
  if(!source?.draftId||source.status!=='accepted'||source.format!=='both'||!recent(source,since)||
    !source.checksums?.video||!source.checksums.poster)return null;
  const runs=state.runs.filter(r=>matches(r,account));
  if(runs.some(r=>sameCut(r,source.id,cut)&&!closed.has(r.status))||
    runs.some(r=>r.status==='accepted'&&validTime(r.acceptedAt)&&day(Date.parse(r.acceptedAt))===day(now))||
    runs.filter(r=>r.status==='review'&&recent(r,since)).length>=3)return null;
  const {setup,options,history}=source.episode.coast;
  if(!isDeepStrictEqual(setup,view.setup)||!isDeepStrictEqual(options,view.options)||
    !isDeepStrictEqual(history,view.history))return null;
  return coastComparison(view,cut);
}

// A suggestion about a pending poll is a shortcut, never an ordinary topic
// for tomorrow's automatic run. Use the existing cut when one is available.
export function comparisonAction(state,account,now,since='',view=gateFor(state,account),cut='compare'){
  if(!view?.runId||!['bind','voting'].includes(view.stage))return;
  const making=cut==='making';
  const prior=state.runs.find(r=>sameCut(r,view.runId,cut)&&r.account===account&&
    recent(r,since)&&!closed.has(r.status)&&!r.supersededBy);
  if(prior){
    const label={review:'审阅番外',accepted:'查看番外',shelved:'查看暂存稿',running:'查看制作进度',
      delivering:'查看收稿进度',uncertain:'核对番外',rejected:'查看退稿记录'}[prior.status];
    if(label)return {label:making?label.replace('番外','幕后'):label,runId:prior.id,detail:{
      review:making?'已有一版制作幕后待审，打开即可查看成片和文案。':'已有一版对比番外待审，打开即可查看成片和文案。',
      accepted:'这集已有番外收稿记录。计票仍以正片为准。',
      shelved:'番外已暂存，可从原记录恢复待审。',
      rejected:'本集番外已退回，不重复制作相同版本。'
    }[prior.status]||'已有番外创作记录，请先查看进度。'};
  }
  if(view.canClose)return {label:'查看票数',detail:'票数已可核对，结票后再制作下一集。'};
  if(comparisonOffer(state,account,now,since,cut))
    return making?{ready:true,label:'去做幕后短片',detail:'用本集赛道录制 15 秒幕后，从线框、白模切到实机试跑。只生成待审稿。'}:
      {ready:true,label:'去做对比番外',detail:'从连载页手动制作 15 秒对比片，只生成待审稿，投票留在正片。'};
  const rows=state.runs.filter(r=>matches(r,account));
  const reason=rows.some(r=>r.status==='accepted'&&validTime(r.acceptedAt)&&day(Date.parse(r.acceptedAt))===day(now))
    ?'今天已收稿，明天仍在等投票时可以再看番外选项。'
    :rows.filter(r=>r.status==='review'&&recent(r,since)).length>=3?'已有 3 份待审稿，先处理现有稿件。'
      :'请核对本集进度与素材，暂时无法制作番外。';
  return {label:'查看连载',detail:reason};
}

export function comparisonTopic(plan){
  if(plan.cut==='making'){
    const {title,hook}=makingCopy(plan,0);
    return {id:'coast-making-'+plan.sourceRunId,source:'制作幕后',url:'',title,angle:hook,
      reason:'展示第 '+plan.episode+' 集的赛道建模和试跑过程，本条不单独计票。'};
  }
  return {id:'coast-compare-'+plan.sourceRunId,source:'连载番外',url:'',
    title:titles[plan.episode-1][0],angle:openings[plan.episode-1][0],
    reason:'第 '+plan.episode+' 集的两项选择放在同一里程对比，番外不单独计票。'};
}

function makingCopy(plan,i){
  const {map,car}=plan.setups[0];
  const place={coast:'海岸公路',rain:'雨夜山城',desert:'沙漠峡谷'}[map];
  const model={gt:'红色跑车',rally:'雪白拉力车',phantom:'紫电超跑'}[car];
  const title='落日海岸番外｜'+[place+'是怎么搭的',place+'从一条线开始',model+'开上线框赛道'][i];
  const hook=['暂停看第一帧。左边是线框，右边是能开的'+place+'。',
    '先画一个弯，再把路铺到 16 米宽。最后才轮到光线和车漆。',
    '看这辆'+model+'。从一条线到一条路，镜头一直跟着它。'][i];
  const cta='本条不计票，投票请到第 '+plan.episode+' 集正片。';
  const [a,b]=plan.options;
  const caption=[hook,'用本集的三维场景还原了铺路、搭景和试跑。下一集选'+plan.kind+'。','A '+a+'   /   B '+b,
    cta,'#AI做游戏 #落日海岸 #游戏开发'].join('\n\n');
  return {title,hook,caption,cta,beats:['从线框车身切到实际赛道','沿中心线铺路，再搭起白模','切回实机并指向正片投票'],
    tags:['AI做游戏','落日海岸','游戏开发'],method:'rules',model:'',notice:'从本集游戏场景录制，使用已确定的赛道与车辆。'};
}

export function comparisonCopy(plan,i=0){
  if(plan.cut==='making')return makingCopy(plan,i);
  const n=plan.episode-1,[a,b]=plan.options;
  const title=titles[n][i],hook=openings[n][i];
  const cta='本条不计票，投票请到第 '+plan.episode+' 集正片。';
  const caption=[hook,'《落日海岸》番外 · '+plan.kind+'实机对比','A '+a+'   /   B '+b,cta,'#AI做游戏 #落日海岸 #赛车游戏'].join('\n\n');
  return {title,hook,caption,cta,beats:['同屏试跑，对齐路程',a+'与'+b+'分别特写','回到双画面，提示正片投票'],
    tags:['AI做游戏','落日海岸','赛车游戏'],method:'rules',model:'',notice:'使用本机实机画面，番外不改变正片和票数。'};
}

export function checkComparisonCopy(content,plan){
  const {cta}=comparisonCopy(plan);
  const [a,b]=plan.options;
  const lines=String(content.caption||'').normalize('NFKC').split(/\r?\n/).map(s=>s.replace(/\s/g,''));
  const options='A'+a+'/B'+b;
  if(!content.title?.includes('落日海岸番外')||content.cta!==cta||!lines.includes(cta.normalize('NFKC').replace(/\s/g,''))||
      !lines.includes(options)||reversedBallot(content.title,plan.options)||reversedBallot(content.caption,plan.options))
    fail('番外标题须保留“落日海岸番外”，正文请保留原 A/B 选项顺序和正片投票提示。');
  return content;
}

export function checkComparisonSource(state,account,comparison){
  const view=gateFor(state,account);
  if(!view||!['bind','voting'].includes(view.stage)||view.runId!==comparison.sourceRunId||
    !isDeepStrictEqual(comparison,coastComparison(view,comparison.cut)))fail('正片或投票轮次已变化，请核对番外对应的选项。');
}
