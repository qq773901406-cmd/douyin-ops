import { createHash } from 'node:crypto';
import { growthMetrics } from './growth-metrics.mjs';
import { coastView, coastEpisode, coastCopy, changeCoast } from './coast-series.mjs';
import { petSeries, gameSeries, planEpisode, reviewEpisode, offlineEpisode } from './growth-editor.mjs';

const idFor = value=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,24);
const day = n=>new Date(n+28800000).toISOString().slice(0,10);
const DAY=86400000;
const invalid = (message,status=400)=>Object.assign(new Error(message),{status});
const active = row=>['running','delivering'].includes(row.status);
const integer = n=>Number.isSafeInteger(n)&&n>=0&&n<=1e12;
function fields(obj, names){
  if (!obj || typeof obj!=='object' || Array.isArray(obj) || Object.keys(obj).some(k=>!names.includes(k))) throw invalid('增长记录包含未知字段。');
}
function line(s,max){
  if(typeof s!=='string'||!s.trim()||s.length>max||/[\u0000-\u001f]|(?:https?|file):\/\//i.test(s)) throw invalid('请检查系列名称、受众、追更理由和选题，使用有效的纯文本。');
  return s.trim();
}
export function validateSeries(input){
  fields(input,['name','promise','audience','topics']);
  if(!Array.isArray(input.topics)||input.topics.length>24)throw invalid('请填写 3 至 24 个不同的选题。');
  const topics=[...new Set(input.topics.map(t=>line(t,45)))];
  if(topics.length<3)throw invalid('至少需要 3 个不同的选题，才能安排接下来的内容。');
  return {name:line(input.name,32),audience:line(input.audience,100),promise:line(input.promise,120),topics};
}
function profileFor(s,account){
  return s.growth?.find(row=>row.account===account) || {account,series:validateSeries(petSeries),enabled:false,counts:[],observations:[],sequence:{}};
}
function summarizeCounts(counts){
  const first=counts[0],last=counts.at(-1);
  const earlier=counts.filter(row=>row.day!==last?.day).at(-1);
  return {latest:last||null,baseline:first||null,previous:earlier||null,
    net:counts.length>=2?last.count-first.count:null,change:earlier?last.count-earlier.count:null,history:counts.slice(-30)};
}
function weeklySummary(rows=[]){
  if(!rows.length)return null;
  const latest=rows.at(-1);
  const prev=rows.find(t=>Date.parse(t.end)===Date.parse(latest.end)-7*DAY);
  const rate=latest.plays>0?Math.round(latest.visits/latest.plays*10000)/100:null;
  let advice='先用同一栏目连发几期，比较相同发布时长下的吸粉量。';
  if(!latest.plays)advice='先检查作品是否公开、统计是否更新，再调整内容。';
  else if(!latest.visits)advice='没有记录到主页访问。试一次先展示结果的开场，并在片尾展示下一期的具体问题。';
  else if(latest.net<=0)advice='有主页访问，净增还未转正。先检查主页能否看到同系列，再用下一集的具体看点给访客一个回来看的理由。';
  else if(prev&&prev.net>latest.net)advice='净增比上一个完整周期少。回看两期中单篇吸粉差距较大的作品，优先复测开场。';
  return {...latest,rate,advice,previousNet:prev?.net??null};
}
function weeklyRecord(input,now){
  const {end,plays,visits,net,likes,comments,shares}=input;
  const ms=Date.parse(end);
  if(typeof end!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(end)||!Number.isFinite(ms)||day(ms)!==end||end>=day(now))throw invalid('请选择已结束的完整七天周期。');
  if(![plays,visits,Math.abs(net)].every(integer)||typeof net!=='number'||[likes,comments,shares].some(v=>v!=null&&!integer(v)))throw invalid('请使用创作者中心的整数，净增粉丝可以为负。');
  return {start:day(ms-6*DAY),end,plays,visits,net,likes:likes??null,comments:comments??null,shares:shares??null,observedAt:new Date(now).toISOString()};
}
export function reviewEvidence(state,posts,since){
  if(!since)return {state,posts};
  const start=Date.parse(since+'T00:00:00+08:00');
  const recent=row=>{
    const stamp=row.platformPublishedAt||row.publishedAt||row.collectedAt||row.verifiedAt||row.createdAt||row.date;
    const date=/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(stamp);
    return date?date[1]+'-'+date[2].padStart(2,'0')+'-'+date[3].padStart(2,'0')>=since:Date.parse(stamp)>=start;
  };
  const filtered={...state};
  for(const key of ['metrics','ideas','research','videos'])filtered[key]=(state[key]||[]).filter(recent);
  return {state:filtered,posts:posts.filter(recent)};
}
export function growthView(s,state,posts,now,since=''){
  const profile=profileFor(s,state.account);
  const series=profile.series, seriesId=idFor([state.account,series]);
  const runs=s.runs.filter(r=>r.account===state.account);
  const counts=profile.counts.filter(row=>!since||row.day>=since);
  const weeks=(profile.weeks||[]).filter(row=>!since||row.start>=since);
  const start=Date.parse(since+'T00:00:00+08:00');
  const observations=(profile.observations||[]).filter(row=>!since||Date.parse(row.observedAt)>=start);
  const metrics=growthMetrics({...reviewEvidence(state,posts,since),runs:s.runs,now,seriesId,observations});
  const history=runs.filter(r=>r.episode?.seriesId===seriesId&&['review','accepted','delivering','uncertain'].includes(r.status));
  const index=Math.max(profile.sequence[seriesId]||0, ...history.map(r=>r.episode.episode));
  const coast=coastView(s,profile);
  const upcoming=coast.selected?[coastEpisode(coast,seriesId)]:[];
  for(let i=0;!coast.selected&&i<6;i++){
    const n=index+i;
    // Leave a regular comparison slot after a direction shows promise.
    const lead=metrics.preferredVariant;
    const preferredVariant=lead?(n%4===3?(lead==='A'?'B':'A'):lead):'';
    const episode=planEpisode({series,history:[...upcoming].reverse().concat(history),index:n,preferredVariant,now});
    upcoming.push({...episode,seriesId});
  }
  const openings=coast.selected?[]:['A','B'].map(preferredVariant=>{
    const {hook}=planEpisode({series,history,preferredVariant,index,now});
    return {variant:preferredVariant,hook};
  });
  return {series,seriesId,upcoming,openings,coast,enabled:profile.enabled,metrics,account:summarizeCounts(counts),
    weekly:weeklySummary(weeks),weeks,presets:[gameSeries,petSeries],game:series.name===gameSeries.name,
    sync:profile.sync||null,goal:profile.goal??null,index,configured:!!profile.configured,
    tracked:profile.observations.slice(-300).map(({runId,workId,plays,followers,observedAt})=>({runId,workId,plays,followers,observedAt}))};
}
export function completeEpisode(s,r){
  if(!r.episode||r.episode.coast)return;
  const profile=profileFor(s,r.account), {seriesId,episode}=r.episode;
  s.growth ||= [];
  if(!s.growth.includes(profile))s.growth.push(profile);
  profile.sequence[seriesId]=Math.max(episode,profile.sequence[seriesId]||0);
}
export function seriesTopic(e){
  return {id:'series-'+e.seriesId+'-'+e.episode,source:'涨粉系列',title:e.title,angle:e.angle,url:'',
    reason:`《${e.seriesName}》第 ${e.episode} 期 · ${e.coast?'评论共创':e.variant==='A'?'动作开场':'反差提问'}。${e.promise}`};
}
export async function episodeCopy({run,config,strategy,topic,brain,now,signal,runtimeDir}){
  const episode=run.episode;
  if(episode?.coast)return run.editedFrom?run.content:coastCopy(episode);
  const compose=()=>brain({runtimeDir,topic,strategy,config,now,signal});
  if(!episode||run.editedFrom)return run.editedFrom?run.content:compose();
  config.brief=[episode.brief,config.brief].filter(Boolean).join('\n');
  config.audience=episode.audience||config.audience;
  const offline=()=>offlineEpisode({episode});
  let copy;
  try{
    const prewritten=config.mode==='rules'||(episode.seriesName===gameSeries.name&&config.mode==='auto'&&!run.feedback)?offline():null;
    copy=prewritten||await compose();
    if(!prewritten && copy.method==='rules' && config.mode==='auto'){
      const alt=offline();
      if(alt)copy={...alt,notice:'模型未能生成合格稿件。'+alt.notice};
    }
  }catch(e){
    if(signal.aborted||config.mode!=='auto'||e.code!=='MODEL_TOPIC_MISMATCH')throw e;
    copy=offline();
    if(!copy)throw e;
    copy={...copy,notice:'模型稿偏题，已拦截。'+copy.notice};
  }
  // Use the actual planned opening in the rendered media. If a model rewrite
  // loses the anchors of a scripted scene, retain its original story in auto.
  const script=offline();
  if(script && config.mode==='auto' && copy.method==='model' && !run.feedback){
    const relevant=script.title.replace(/^橘猫/,'').match(/工牌|纸箱|沙发|衣服|衣架|灯|钥匙|快递|衣柜|被子/);
    if(relevant&&![copy.caption,...copy.beats].join('').includes(relevant[0])){
      copy={...script,notice:'模型偏离本集关键情节，已采用本地原创小剧场剧本。'};
    }
  }
  const preview='下集《'+episode.nextTitle+'》';
  const byline='《'+episode.seriesName+'》第'+episode.episode+'集';
  const parts=[copy.caption];
  if(!copy.caption.includes(episode.seriesName))parts.push(byline);
  if(!copy.caption.includes(episode.nextTitle))parts.push(preview);
  const caption=parts.join('\n\n');
  copy={...copy,hook:episode.hook,caption:[...caption].length<=1000?caption:copy.caption};
  return copy;
}
export function attachEpisode(content,episode,flags){
  if(!episode)return content;
  if(episode.coast){
    if(/番\s*外/.test(content.title.normalize('NFKC')))throw invalid('同一集的番外不计票，正片标题请勿标为番外。');
    if(!content.title.includes('落日海岸')||episode.coast.options.some(o=>!content.title.includes(o)||!content.caption.includes(o)))throw invalid('赛车投票稿的标题需保留“落日海岸”，标题和正文请保留本轮两项选项。');
    flags.push('采用实机画面。改稿只调整发布文案，请检查与片尾选项是否一致。');
    return {...content,series:{name:episode.seriesName,episode:episode.episode,nextTitle:episode.nextTitle}};
  }
  if(episode.seriesName===gameSeries.name&&episode.episode>1)flags.push('这是下一期的玩法构想。请先确认试玩版支持本集功能，并核对视频示意与实际玩法。');
  flags.push(...reviewEpisode({content,episode}));
  return {...content,series:{name:episode.seriesName,episode:episode.episode,variant:episode.variant,nextTitle:episode.nextTitle}};
}
async function readCount(cli){
  if(!cli)throw invalid('未配置本机查询服务。',503);
  const identity=async()=>{
    const {auth}=await cli.status();
    if(!auth?.loggedIn||!auth.openId)throw invalid('无法确认授权账号，请先到抖音官方工具检查登录状态。',409);
    return idFor(auth.openId);
  };
  const owner=await identity();
  const {count}=await cli.followerCount();
  if(!integer(count)||owner!==await identity())throw invalid('查询期间账号变化或结果无效，未写入粉丝数。',409);
  return {count,owner};
}
export async function updateGrowth(service,input,revision){
  const {value:state}=await service.workspace.read();
  if(!state.account?.trim())throw invalid('请设置工作区账号。');
  const {action}=input||{};
  const names={plan:['enabled','series','goal'],week:['end','plays','visits','net','likes','comments','shares'],count:['count'],sync:[],result:['runId','plays','followers','workId'],remove:['runId','workId']};
  Object.assign(names,{'coast-start':[],'coast-bind':['runId','workId'],'coast-unbind':['runId'],'coast-sync':['runId'],'coast-close':['runId']});
  if(!Object.hasOwn(names,action)) throw invalid('未知增长操作。');
  fields(input,['action',...names[action]]);
  if(action.startsWith('coast-')){
    await changeCoast(service,input,revision,state.account,profileFor);
    return service.snapshot();
  }
  let sync;
  if(action==='sync'){
    if(!revision||(await service.store.read()).revision!==revision)throw invalid('工作台已变化，请刷新后重试。',409);
    try{sync=await readCount(service.douyinOpen);}
    catch(e){
      if(e.code!=='CLI_FOLLOWER_OFFLINE')throw e;
      sync={offline:true};
    }
  }
  const now=service.now(), observedAt=new Date(now).toISOString();
  if((await service.workspace.read()).value.account!==state.account)throw invalid('工作区账号已切换，请刷新。',409);
  await service.change(revision,s=>{
    if(s.runs.some(active))throw invalid('请在当前批次完成后修改增长记录。',409);
    const p=profileFor(s,state.account);
    s.growth ||= [];
    if(!s.growth.includes(p))s.growth.push(p);
    if(action==='plan'){
      if(p.coast)p.coast.selected=false;
      if(typeof input.enabled!=='boolean'||(input.goal!=null&&(!integer(input.goal)||!input.goal)))throw invalid('请检查增长目标和开关。');
      p.series=validateSeries(input.series);p.enabled=input.enabled;p.configured=true;p.goal=input.goal??null;
    }else if(action==='week'){
      const row=weeklyRecord(input,now);
      p.weeks=[...(p.weeks||[]).filter(w=>w.end!==row.end),row].sort((a,b)=>a.end.localeCompare(b.end)).slice(-104);
    }else if(action==='sync'||action==='count'){
      if(sync?.offline){p.sync={offline:true,observedAt};return;}
      const count=sync?.count??input.count;
      if(!integer(count))throw invalid('粉丝总数必须是有效的非负整数。');
      if(sync){
        if(p.owner&&p.owner!==sync.owner)throw invalid('CLI 当前账号和此前绑定的账号不一致，本次未记录。',409);
        p.owner=sync.owner;p.sync={offline:false,observedAt};
      }
      const row={count,day:day(now),observedAt,source:sync?'cli':'manual'};
      if(p.counts.at(-1)?.day===row.day)p.counts.pop();
      p.counts.push(row);
      if(p.counts.length>730)p.counts.splice(1,1);
    }else{
      const {runId,workId,plays,followers}=input;
      if(typeof workId!=='string'||!/^[1-9]\d{5,22}$/.test(workId))throw invalid('请填写抖音作品数字 ID，勿填账号或标题。');
      const run=s.runs.find(r=>r.id===runId&&r.account===state.account);
      if(!run||run.status!=='accepted')throw invalid('仅允许为本账号已收稿的作品补录效果。',409);
      if(action==='remove'){
        p.observations=p.observations.filter(x=>x.workId!==workId||x.runId!==runId);
        return;
      }
      if(!integer(plays)||!integer(followers)||followers>plays)throw invalid('请填写同一时刻的播放和吸粉人数，吸粉不能大于播放。');
      const other=p.observations.some(x=>x.workId===workId&&x.runId!==runId || x.runId===runId&&x.workId!==workId);
      const mismatch=state.metrics?.some(x=>x.platformWorkId&&((String(x.platformWorkId)===workId&&(!run.draftId||x.draftId!==run.draftId))||(run.draftId&&x.draftId===run.draftId&&String(x.platformWorkId)!==workId)));
      const wrongPoll=(s.growth||[]).some(g=>[...(g.coast?.history||[]),g.coast?.poll].some(v=>v&&((v.workId===workId)!==(v.runId===runId))));
      if(other||mismatch||wrongPoll)throw invalid('作品 ID 和已关联的记录冲突，请先核对原作品。',409);
      p.observations=p.observations.filter(x=>x.runId!==runId||day(Date.parse(x.observedAt))!==day(now));
      p.observations.push({runId,workId,plays,followers,observedAt});
      p.observations=p.observations.slice(-1500);
    }
  });
  return service.snapshot();
}
