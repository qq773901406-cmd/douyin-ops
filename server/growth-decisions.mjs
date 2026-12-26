import {createHash} from 'node:crypto';

const DAY=86400000;
export const dayOf=ms=>new Date(ms+8*3600000).toISOString().slice(0,10);
export const keyOf=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0,24);
export const problem=(message,status=400)=>Object.assign(new Error(message),{status});
const clean=(s,n=65)=>String(s||'').replace(/https?:\/\/\S+|@[\w\u3400-\u9fff]+|#[^#\s]+/gu,'').replace(/\s+/gu,' ').trim().slice(0,n);
export function sentence(text,now){
  if(typeof text!=='string'||text.length>120||/[\x00-\x1f]/.test(text))throw problem('请用一句话描述选题和日期。');
  const s=text.trim().normalize('NFKC');
  if(!s||/发布|发出|上架|投稿|删除|通过审核|开启|关闭|执行|登录|取消|免审|转账|上传|https?:|私信|回复|发到|发一条|自动发|发视频/.test(s))
    throw problem('这里仅生成本地待审计划。试试“帮我安排明天的内容”。');
  if(!/(安排|策划|规划|想个|计划|做一|出一|选题|准备|拍什么|做什么|明天|今天|后天|明日)/.test(s))
    throw problem('请说“安排明天的内容”或“明天安排一期雨夜漂移”。');
  const dates=new Set([...s.matchAll(/今天|今日|明天|明日|后天/g)].map(m=>m[0][0]));
  if(dates.size>1||/下周|星期|周[一二三四五六日天]|[0-9]月|[0-9]号|[0-9]日|[0-9]{1,2}[:点时]|昨天|每天|每周|\d{4}-\d/.test(s))
    throw problem('每次只安排今天、明天或后天的一份计划，具体时间沿用创作设置。');
  const shift=dates.has('今')?0:dates.has('后')?2:1;
  const subject=clean(s.replace(/^(?:请|你|内容[,：:]|主题是|主题为|帮我|给我|替我|想|要|为我|把|的|就|先|在|今天|今日|明日|明天|后天|安排|一下|策划|规划|做|出|想个|准备|个|一条|一个|一集|一期|关于|来|拍|份|一份|[:，,。!?？\s])+/g,'')
    .replace(/(?:的|视频|短视频|内容|计划|稿子|选题|创作|发什么|拍什么|做什么|吧|呢|[。!？?])+$/g,''),80);
  return {date:dayOf(now+shift*DAY),subject};
}

export function episodeKey(g){
  return g?.enabled?keyOf([g.seriesId,g.upcoming?.[0]?.episode,g.coast?.selected?g.coast.history:null]):'';
}
export function slowedToday(cooldowns,name,now){
  const row=cooldowns.find(c=>c.series===name&&Date.parse(c.until)>now);
  // The 7-day test window alternates on Beijing calendar days.
  return !!row && Math.round((Date.parse(dayOf(Date.parse(row.until)))-Date.parse(dayOf(now)))/DAY)%2===1;
}
function priorityTask(g){
  const c=g.coast;
  if(!c?.selected||c.stage==='ready')return;
  const title='《落日海岸》第 '+c.episode+' 集';
  const action={review:'审阅成片',bind:'核对作品并绑定',voting:c.canClose?'核对票数并结票':'收集评论',finished:'复盘四集表现',shelved:'查看暂存稿',uncertain:'核对本集状态'}[c.stage];
  return {kind:'task',source:'当前连载',title:title+' · '+action,reason:c.reason,
    hook:c.options?.length?c.options.join('还是')+'？下一集，你们来定。':c.question,
    options:c.options||[],
    test:c.stage==='review'?'先核对片尾选项和文案。发布后绑定本集，按同一时间窗口对比每千播放吸粉。':'保留投票结果，未完成结票前不提前生成下一集。',
    runId:['review','shelved','uncertain'].includes(c.stage)?c.runId:'',stage:c.stage,series:g.series.name};
}

export function buildChoices({growth:g,strategy={},signals,profile,now}){
  const list=[],seen=new Set(),hot=new Set(signals.cooldowns.map(row=>row.series));
  function add(row){
    const title=clean(row.title,76);
    if(!title||seen.has(title))return;
    seen.add(title);
    const item={kind:'topic',hook:'把“'+clean(title,26)+'”最意外的结果放在第一秒。',test:'只改变前三秒的开场，保持时长和题材接近，比较发布 24 小时的每千播放吸粉。',...row,title};
    item.key=keyOf([item.kind,item.title,item.series||'',item.stage||'',item.runId||'',item.episodeKey||'']);
    if(item.kind!=='task'&&hot.has(item.series))item.cool=true;
    list.push(item);
  }
  const task=priorityTask(g);
  if(task)add(task);
  if(!task&&g.enabled&&g.upcoming?.[0]){
    const e=g.upcoming[0];
    add({kind:'series',source:'系列续作',title:e.title,hook:e.hook,series:g.series.name,reason:'沿用「'+g.series.name+'」第 '+e.episode+' 集，兑现上集预告。',episodeKey:episodeKey(g)});
  }
  // Keep one angle per measured work. A large reach spike can overlap a
  // follower signal and the interaction sample from that very same video.
  const featured=new Set();
  for(const r of signals.recommendations.slice(0,3)){
    if(r.workId)featured.add(r.workId);
    add({source:'吸粉表现',title:'换个场景再试 · '+clean(r.title,42),series:r.series,reason:r.reason});
  }
  if(Date.parse(profile.commentsAt)>now-7*DAY)for(const r of profile.demands.slice(0,4))add({source:'评论需求',title:'回应观众 · '+r.topic,reason:'近期本人作品中有 '+r.count+' 位观众提出这个需求。',hook:'有人问到“'+clean(r.topic,25)+'”，这次直接演示。'});
  for(const r of signals.breakouts.filter(row=>!featured.has(row.workId)).slice(0,3)){
    if(r.workId)featured.add(r.workId);
    add({source:'播放突增',title:(r.conversionGap?'预告下一期':'拆解开场')+' · '+clean(r.title,45),series:r.series,reason:r.reason,
      ...(r.conversionGap?{focus:'ending',hook:'沿用原作开场节奏，直接展示看点。只改结尾，用一句话预告下期要解决的具体问题，不许诺日期或结果。',
        test:'只改片尾，明确下一期的内容和看点。发布后用同一时间窗口的每千播放吸粉对照原作，记录 24 和 72 小时的数据。'}:{})});
  }
  if(g.coast?.selected&&g.coast.options?.length===2){
    const [a,b]=g.coast.options;
    const compare=g.coast.comparisonAction||{label:'查看连载',detail:'正片收稿后，如果仍在等待投票，可以手动制作本集番外。'};
    add({source:'连载番外',title:a+'和'+b+'，差别在哪一秒？',series:g.series.name,
      reason:compare.detail,followup:compare,
      hook:'跑到同一里程，看看'+a+'和'+b+'差在哪。'});
    const making=g.coast.makingAction||{label:'查看连载',detail:'正片收稿后，可以用同一条赛道制作幕后短片。'};
    add({source:'制作幕后',title:'一条线，怎么变成能开的赛道？',series:g.series.name,
      reason:making.detail,followup:making,hook:'开头一半是线框，一半是游戏画面。'});
  }
  if(Date.parse(profile.trendsAt)>now-2*DAY)for(const r of profile.trends.slice(0,4)){
    const example=clean(r.topic,45);
    if(!example)continue;
    add({source:'公开搜索',title:clean(profile.keyword,20)+' · '+['先展示结果，再倒推过程','同一场景试两种做法','把最难的一步慢放','实测一个常见误区'][profile.trends.indexOf(r)%4],
      reason:'参考「'+example+'」的选题结构，使用自己的素材与实测。',exampleId:r.workId});
  }
  const interactions=(profile.works||[]).filter(w=>!featured.has(w.workId)&&w.title&&w.latest?.comments!=null&&w.latest?.shares!=null&&
    w.latest.comments+w.latest.shares>0&&now-Date.parse(w.latest.observedAt)<7*DAY)
    .sort((a,b)=>b.latest.comments+b.latest.shares-a.latest.comments-a.latest.shares);
  if(interactions.length){
    const w=interactions[0],title=clean(w.title,36).split(/[。！？]/)[0];
    if(title)add({source:'本人互动线索',title:'换个角度复测 · '+title,series:w.series,
      reason:'原作品累计 '+w.latest.comments+' 条评论、'+w.latest.shares+' 次分享。观察时长不同，仅作为线索，暂不能判断吸粉效果。'});
  }
  for(const r of (strategy.candidates||[]).slice(0,5))add({source:'工作区选题',topicId:r.id,title:r.title,reason:clean(r.reason||r.angle||'从已有素材中选取适合当前受众的题材。',100)});
  if(!list.length)add({source:'初次试验',title:'把一次失败和改进结果放在一起',reason:'暂无可比较的同窗口作品，先拍一条对照样本。'});
  // A blocked series remains visible. A slow series gives way to other angles.
  const priority=item=>item.kind==='task'?0:item.cool?4:item.kind==='series'?1:
    g.enabled&&item.series!==g.series.name?3:2;
  const ranked=list.sort((a,b)=>priority(a)-priority(b)).slice(0,14);
  // Cooling affects cadence. Keep the actual episode available on the next
  // production day even when there are many higher-ranked alternatives.
  const episode=list.find(r=>r.kind==='series');
  if(episode&&!ranked.includes(episode))ranked[ranked.length-1]=episode;
  return ranked;
}
export async function makeDecision({choices,growth,config,brain,now,signal}){
  const w=growth.weekly;
  const week=w?{end:w.end,plays:w.plays,visits:w.visits,net:w.net}:null;
  const pool=choices[0].kind==='task'||choices[0].kind==='series'?choices.slice(0,1):choices.filter(i=>!i.cool).slice(0,5);
  const sameSeries=r=>r.series===growth.series?.name||r.source==='评论需求'&&
    /游戏|赛道|地图|漂移|过弯|车型|改装|试玩|联机|挑战|制作教程|幕后/.test(r.title);
  const alternatives=choices.filter(r=>!r.cool&&r.kind==='topic'&&
    (!growth.coast?.selected||sameSeries(r))).slice(0,6);
  let pick;
  if(config.mode!=='rules'&&pool.length)try{
    pick=await brain({choices:pool.map(({title,reason,source,hook,test})=>({title,reason,source,hook,test})),
      alternatives:alternatives.map(({title,reason,source})=>({title,reason,source})),week,config,signal});
  }catch{ /* show a labelled local fallback, never synthetic observations */ }
  const model=pick&&pool[pick.index], row=model||choices[0];
  const hook=row.focus!=='ending'&&model&&!/审稿|发布计划|收稿|工作台|编辑|策划|预告片/.test(pick.hook)&&
    (row.options||[]).every(x=>pick.hook.includes(x))?pick.hook:row.hook;
  const test=row.focus!=='ending'&&model&&/吸粉|关注/.test(pick.test)&&/24|72/.test(pick.test)&&
    (!row.options?.length||!/[「“‘《]|改为|换成/.test(pick.test)||row.options.every(x=>pick.test.includes(x)))?
    pick.test:row.test;
  const followup=model&&alternatives[pick.next];
  const used=model&&(followup||pool.length>1||test!==row.test||hook!==row.hook);
  return {...row,day:dayOf(now),generatedAt:new Date(now).toISOString(),method:used?'model':'rules',nextKey:followup?.key,
    hook,test,weeklyAdvice:w?.advice||'先积累同时间窗口的样本，再判断哪一类作品值得继续做。'};
}
