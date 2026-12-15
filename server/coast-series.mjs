import { recentCoastVideos } from './coast-votes.mjs';

export const coastSeries={
  name:'落日海岸 · 评论区造车计划',
  audience:'想亲自改一款赛车游戏的玩家和 AI 创作者',
  promise:'你来定下一张地图、下一辆车和下一种玩法。每一期都把上次投出的结果跑给你看。',
  topics:['下一站去哪','下一辆开什么','下一局怎么玩','评论区选出的最终挑战']
};
const rounds=[
  {episode:1,kind:'地图',question:'下一站，你选哪条路？',options:['雨夜山城','沙漠拉力'],codes:['rain','desert']},
  {episode:2,kind:'赛车',question:'给这条路换辆车，你选哪辆？',options:['雪白拉力车','紫电超跑'],codes:['rally','phantom']},
  {episode:3,kind:'玩法',question:'最后一场，拼时间还是拼漂移？',options:['限时冲刺','漂移挑战'],codes:['sprint','drift']},
  {episode:4,kind:'收官',question:'这套组合跑下来，你还想改哪一处？',options:[],codes:[]}
];
const reject=(message,status=409)=>Object.assign(new Error(message),{status});
const day=t=>new Date(t+28800000).toISOString().slice(0,10);
const active=r=>r.status==='running'||r.status==='delivering';
export const coastSelected=p=>!!(p?.coast?.selected&&p.enabled&&p.series?.name===coastSeries.name);
function build(history){
  const setup={map:'coast',car:'gt',mode:'race'};
  history.forEach(({winner},i)=>{
    const round=rounds[i],code=round?.codes[round.options.indexOf(winner)];
    if(!code)throw reject('请检查赛车连载的结票记录。');
    setup[['map','car','mode'][i]]=code;
  });
  return setup;
}
function script(history){
  const round=rounds[history.length],{episode,question,options}=round;
  const choices=history.map(x=>x.winner);
  const hook=[
    '我用 AI 做了条海岸公路。开过这座桥，下一站听你们的。',
    '上集选出的'+choices[0]+'，今天真的能开了。',
    choices[1]+'开进'+choices[0]+'，这次换你来定规则。',
    '三轮评论，定了今天这一局。我把你们选的组合放在了一起。'
  ][history.length];
  const title=options.length?'落日海岸'+['①','②','③'][history.length]+options.join('还是'):'落日海岸④评论区选出的最终挑战';
  const last=history.at(-1);
  const result=last?'上次计票 · '+last.options.map((v,i)=>v+' '+last.counts[i]+' 票').join('，')+'。':'';
  const cta=options.length?question+'\nA '+options[0]+'   /   B '+options[1]+'\n在这条视频下直接留 A 或 B。每人一票，两边都选不计。下集实机见。':question;
  const beats=['从最后一位起步，穿过车群','压低视角，沿弯道追车','打开氮气冲过终点'];
  const caption=['《落日海岸》第 '+episode+' 集',hook,result,choices.length>1?'本局组合 · '+choices.join(' × '):'',cta,'#AI做游戏 #落日海岸 #赛车游戏'].filter(Boolean).join('\n\n');
  return {title,hook,caption,cta,beats,tags:['AI做游戏','落日海岸','赛车游戏'],method:'rules',model:'',notice:'本机原创实机剪辑，发布前核对本集画面、投票选项和 AI 标识。'};
}
export function coastCopy(e){
  return script(e.coast.history);
}
export function coastView(s,p){
  const state=p.coast||{},selected=coastSelected(p),history=state.history||[];
  const round=rounds[history.length],setup=build(history);
  const run=s.runs.find(r=>r.account===p.account&&r.episode?.coast?.season===1&&r.episode.episode===round.episode&&!['failed','rejected','interrupted','cancelled'].includes(r.status));
  const poll=state.poll?.runId===run?.id?state.poll:null;
  const stage=!run?'ready':run.status==='accepted'?(round.episode===4?'finished':poll?'voting':'bind')
    :run.status==='review'?'review':run.status==='shelved'?'shelved':'uncertain';
  const counts=poll?.counts||[0,0],complete=!!poll?.complete&&!poll?.error;
  const leader=complete&&counts[0]!==counts[1]?round.options[Number(counts[1]>counts[0])]:'';
  const reasons={ready:'可以制作本集实机视频',review:'实机视频等待审稿',bind:'实际发布后绑定本集作品，开始计票',
    voting:poll?.error||(!complete?'评论未取完整，暂不结票':leader?'等待确认结票':'暂无有效票或票数相同，继续等评论'),
    finished:'本季四集已完成，已停止续做',shelved:'本集已暂存，恢复后继续',uncertain:active(run||{})?'正在处理本集':'请核对本集收稿情况'};
  return {...round,selected,stage,reason:reasons[stage],history,rounds,runId:run?.id||'',workId:poll?.workId||'',
    counts,total:poll?.total||0,ignored:poll?.ignored||0,duplicates:poll?.duplicates||0,checkedAt:poll?.checkedAt||'',
    gameUrl:'./coast.html?'+new URLSearchParams(setup),setup,caption:run?.content?.caption||script(history).caption,
    complete,leader,canClose:!!leader&&stage==='voting',error:poll?.error||''};
}
export function coastEpisode(view,seriesId){
  const copy=script(view.history);
  return {seriesId,seriesName:coastSeries.name,episode:view.episode,variant:'poll',
    audience:coastSeries.audience,promise:coastSeries.promise,title:copy.title,hook:copy.hook,question:view.question,
    angle:'实机连载 · '+view.kind,brief:copy.caption,nextTitle:coastSeries.topics[view.episode]||'第一季回顾',
    coast:{season:1,history:view.history,setup:view.setup,options:view.options,kind:view.kind,question:view.question}};
}
export function gateFor(s,account){
  const p=s.growth?.find(g=>g.account===account);
  if(!coastSelected(p))return null;
  return coastView(s,p);
}
function guard(action,view,input){
  if(action==='coast-start')return;
  if(!view.selected||view.runId!==input.runId||!input.runId)throw reject('本集已变化，请刷新。');
  if((action==='coast-bind'?'bind':'voting')!==view.stage)throw reject('本集当前不能进行这项操作。');
  if(action==='coast-close'&&!view.canClose)throw reject('需要完整票数和明确领先项才能结票。');
}
function conflictingWork(s,wb,p,view,workId){
  const run=s.runs.find(r=>r.id===view.runId);
  return s.growth.some(g=>g.coast?.history?.some(x=>x.workId===workId)||g!==p&&g.coast?.poll?.workId===workId||
    g.observations?.some(x=>(x.workId===workId)!==(x.runId===run.id)))||
    wb.metrics?.some(x=>x.platformWorkId&&((String(x.platformWorkId)===workId)!==(x.draftId===run.draftId)));
}
function verifyWork(s,wb,p,view,workId){
  if(typeof workId!=='string'||!/^[1-9]\d{5,18}$/.test(workId)||BigInt(workId)>9223372036854775807n)throw reject('请填写真实抖音作品数字 ID。',400);
  if(conflictingWork(s,wb,p,view,workId)){
    throw reject('该作品或稿件已关联到其他记录，请核对后再绑定。');
  }
}
function matchesTitle(title,view){
  return typeof title==='string'&&title.includes('落日海岸')&&view.options.every(option=>title.includes(option));
}
export async function listCoastCandidates(service,input,revision){
  if(!input||typeof input.runId!=='string'||!input.runId.trim()||Object.keys(input).length!==1)throw reject('请仅指定本集稿件。',400);
  if(typeof revision!=='string'||!revision)throw reject('请先加载最新运营版本。',428);
  const read=()=>Promise.all([service.store.read(),service.workspace.read()]);
  const [{value:s,revision:current},{value:wb,revision:workspaceVersion}]=await read();
  if(current!==revision||s.runs.some(active))throw reject('工作台已变化或任务执行中，请稍后刷新。');
  const profile=s.growth?.find(row=>row.account===wb.account);
  if(!wb.account?.trim()||!coastSelected(profile)||profile.coast.poll)throw reject('仅可为当前账号已收稿、未绑定的赛车连载查找作品。');
  const view=coastView(s,profile);
  guard('coast-bind',view,input);
  const result=await recentCoastVideos(service.douyinOpen,profile.coast.owner||profile.owner,
    row=>matchesTitle(row.title,view)&&!conflictingWork(s,wb,profile,view,row.id));
  const [latest,workspace]=await read();
  if(latest.revision!==current||workspace.revision!==workspaceVersion||workspace.value.account!==wb.account){
    throw reject('查找期间工作区已变化，请刷新后重新查找。');
  }
  return result;
}
function verifyTally(votes,view){
  if(!matchesTitle(votes?.title,view))throw reject('作品标题须含“落日海岸”和本轮两个选项，请核对作品。');
  const n=votes.counts;
  if(!Array.isArray(n)||n.length!==2||!n.every(v=>Number.isSafeInteger(v)&&v>=0)||votes.total!==n[0]+n[1]||!votes.owner)throw reject('计票结果异常，请重试。');
}
export async function changeCoast(service,input,revision,account,getProfile,{daily=false}={}){
  const {action,runId}=input;
  const {value:s,revision:current}=await service.store.read();
  if(!revision||revision!==current||s.runs.some(active))throw reject('工作台已变化或任务执行中，请稍后刷新。');
  const p=getProfile(s,account),v=coastView(s,p);
  guard(action,v,input);
  const workId=action==='coast-bind'?input.workId:v.workId;
  const expectedOwner=p.coast?.owner||p.owner;
  let result,error;
  if(!['coast-start','coast-unbind'].includes(action)){
    const wb=(await service.workspace.read()).value;
    if(wb.account!==account)throw reject('账号已变化。');
    verifyWork(s,wb,p,v,workId);
    try{
      result=await service.readVotes(service.douyinOpen,{workId,options:v.options,expectedOwner});
      if(expectedOwner&&expectedOwner!==result.owner)throw reject('授权账号已切换，请核对账号。');
      verifyTally(result,v);
    }catch(e){
      if(action==='coast-bind')throw e;
      error='评论读取失败，保留上次统计，请检查授权账号、作品和登录状态。';
    }
  }
  if((await service.workspace.read()).value.account!==account)throw reject('账号已变化。');
  const now=service.now();
  let changed=false;
  await service.change(revision,state=>{
    const profile=getProfile(state,account);
    state.growth||=[];
    if(!state.growth.includes(profile))state.growth.push(profile);
    const c=profile.coast||={history:[]};
    if(action==='coast-start'){
      profile.series=coastSeries;profile.enabled=true;profile.configured=true;c.selected=true;
      return;
    }
    if(action==='coast-unbind'){delete c.poll;return;}
    if(error){
      c.poll.error=error;
      if(daily)c.poll.lastCheckDay=day(now);
      return;
    }
    const {owner,counts,total,ignored,duplicates,complete,checkedAt}=result;
    c.owner=owner;
    c.poll={workId,runId,counts,total,ignored,duplicates,complete,checkedAt,lastCheckDay:day(now)};
    if(action==='coast-close'){
      if(!complete||counts.some((n,i)=>v.counts[i]!==n)){changed=true;return;}
      c.history.push({episode:v.episode,kind:v.kind,options:v.options,counts,winner:v.leader,runId,workId,checkedAt,closedAt:new Date(now).toISOString()});
      delete c.poll;
    }
  });
  if(error&&!daily)throw reject(error);
  if(changed)throw reject('评论票数已更新，本轮没有结票。请刷新后查看最新结果。');
}
export async function checkCoastDaily(service,s,revision){
  const account=s.config.account,p=s.growth?.find(g=>g.account===account);
  if(!coastSelected(p)||!p.coast.poll||p.coast.poll.lastCheckDay===day(service.now())||s.runs.some(active))return;
  const wb=(await service.workspace.read()).value;
  if(wb.account!==account)return;
  const input={action:'coast-sync',runId:p.coast.poll.runId};
  await changeCoast(service,input,revision,account,state=>state.growth.find(g=>g.account===account),{daily:true});
}
