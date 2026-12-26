import {esc,dialog,request} from './workspace-ui.js';
import {icon} from './icons.js';
import {labInsight,labMarkup,importBar,handleLab} from './advisor-lab.js';
import {analysisNav,analysisTabs} from './workspace-navigation.js';

const stamp=value=>value&&Number.isFinite(Date.parse(value))?new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23',timeZone:'Asia/Shanghai'}).format(new Date(value)):'—';
const n=x=>Number.isFinite(x)?x.toLocaleString('zh-CN',{maximumFractionDigits:2}):'—';
const delta=x=>x>0?'+'+n(x):n(x);
// The rendered race ending is immutable. Use the caption for the experiment.
const testCopy=row=>row.kind==='task'&&row.stage==='review'?
  '保留已录好的片尾，只把问题放到发布文案第一行。记录发布后 24 小时和 72 小时的每千播放吸粉，供后续同系列对照。':row.test;
const tag=text=>`<span class="ad-tag">${esc(text)}</span>`;
const btn=(action,label,id='',primary=false)=>`<button type="button" class="df-btn${primary?' primary':''}" data-adv="${action}" data-key="${esc(id)}">${label}</button>`;
const go=row=>row.runId?`<button class="df-btn" data-go="autopilot" data-run="${esc(row.runId)}">查看稿件 ${icon('arrow',14)}</button>`:
  `<button class="df-btn" data-go="${row.kind==='task'||row.kind==='series'?'growth':'autopilot'}">${row.kind==='task'||row.kind==='series'?'查看连载':'创作工作台'} ${icon('arrow',14)}</button>`;
const empty=(title,detail)=>`<div class="ad-empty"><b>${esc(title)}</b><p>${esc(detail)}</p></div>`;
const header=(title,aside='')=>`<header class="ad-row"><h3>${title}</h3>${aside}</header>`;
const card=(title,body,aside='')=>`<section class="df-card ad-card">${header(title,aside)}${body}</section>`;
const post=(s,input)=>request('/api/advisor',{method:'POST',headers:{'If-Match':s.revision},body:JSON.stringify({...input,account:s.account}),signal:AbortSignal.timeout(180000)});
export function quickPlan(advice){
  if(!advice)return '';
  const booked=advice.booking?.tomorrow;
  if(booked)return `<div class="ad-booked df-card"><div><small>${icon('publish',16)} 明天 · ${booked.status==='review'?'待审计划':'已采纳计划'}</small>
    <strong>${esc(booked.title)}</strong></div>
    <button class="df-btn" data-go="advisor" data-section="plans">查看计划 ${icon('arrow',15)}</button></div>`;
  const section=advice.pending?'plans':advice.due||advice.error?'reviews':'plans';
  const detail=advice.pending?advice.pending+' 份计划待审':advice.due?advice.due+' 个窗口待采集':advice.error?'查看采集状态':'查看计划';
  return `<form class="ad-quick" data-quick-plan><label for="home-plan">${icon('autopilot',18)} 安排内容</label>
    <input id="home-plan" name="instruction" aria-label="一句话运营" maxlength="120" required value="帮我安排明天的内容">
    <button class="df-btn primary" type="submit">生成待审计划 ${icon('arrow',15)}</button>
    <button type="button" data-go="advisor" data-section="${section}">${esc(detail)} ${icon('right',15)}</button></form>`;
}

function headline(s){
  const d=s.decision,w=s.weekly;
  const day=s.booking?.next??'明天';
  const booked=s.booking?.tomorrow;
  return `<div class="ad-lead">
    <article class="ad-decision">
      <div class="ad-row"><div class="ad-kicker">${icon('autopilot',17)} 今日优先 · ${esc(d.source)}</div>
        <small>${d.method==='model'?'本机 AI 建议':'本地规则建议'} · ${esc(s.day)}</small></div>
      <h2>${esc(d.title)}</h2>
      <p>${esc(d.reason)}</p>
      <div class="ad-opening"><small>开场试一句</small><b>${esc(d.hook)}</b></div>
      <details><summary>怎么验证效果</summary><p>${esc(testCopy(d))}</p></details>
      <div class="ad-actions">${!day||booked?.title===d.title?btn('tab','查看明天的计划','plans',true):btn('plan','安排到'+day+' '+icon('plus',15),d.key,true)}${go(d)}</div>
    </article>
    <section class="df-card ad-card ad-week">${header('七日净增粉丝',`<button class="ad-link" data-go="growth" data-section="account">${w?'看明细':'记录数据'} ${icon('right',14)}</button>`)}
      <strong>${delta(w?.net)} <small>${w?'截至 '+esc(w.end):'待记录'}</small></strong>
      <div class="ad-nums"><span>播放 <b>${n(w?.plays)}</b></span><span>主页访问 <b>${n(w?.visits)}</b></span><span>分享 <b>${n(w?.shares)}</b></span></div>
      <p>${esc(d.weeklyAdvice||'在账号数据中记录最近七天的表现。')}</p>
    </section>
  </div>`;
}
function compose(s){
  const day=s.booking?.next??'明天';
  return `<form data-ad-plan class="ad-compose"><div class="ad-row"><h3>一句话运营</h3><small>仅生成待审计划</small></div>
  <div class="ad-entry"><input aria-label="告诉豆蜂想安排的内容" maxlength="120" name="instruction" required placeholder="填写日期与内容" value="${day?'帮我安排'+day+'的内容':''}">
  <button class="df-btn primary">生成计划 ${icon('arrow',16)}</button></div>
  <small>${day?'也可以说「'+day+'安排一期雨夜漂移」':'明天和后天都有计划了，可先查看已有安排。'}</small></form>`;
}
function planCards(s){
  const rows=s.plans.filter(p=>p.status!=='discarded');
  if(!rows.length)return empty('还没有待办计划','用上方输入框创建，或从选题列表选一个方向。');
  return rows.map(p=>{
    const expired=p.date<s.day,task=p.kind==='task',started=p.status==='produced';
    const state=started?({review:'已出稿 · 待审',failed:'创作失败',interrupted:'已中断',accepted:'已收稿',rejected:'已退回',shelved:'已暂存',cancelled:'已取消'}[p.runStatus]||'已启动创作'):expired?'已过期':p.status==='approved'?(task?'已采纳 · 手动跟进':'已采纳'):'待审计划';
    const note=task?'跟进已有连载，采纳后仍需手动处理，不会重复做片。':
      p.kind==='topic'&&s.choices.some(c=>c.kind==='task'&&c.source==='当前连载')?'评论共创连载优先。独立选题仅供手动跟进，不会替换观众选出的下一集。':
      '采纳后交给原有每日创作计划。当日时段已用、账号不一致、连载未就绪或待审已满时不会补跑。';
    return `<article class="ad-plan"><div class="ad-row"><small>${esc(p.date)} · ${esc(p.source)}</small>${tag(state)}</div>
      <h4>${esc(p.title)}</h4><p>${esc(p.hook)}</p><p>${esc(testCopy(p))}</p>
      ${!expired&&!started?`<small>${esc(note)}</small>`:''}
      <div class="ad-actions">${p.status==='review'&&!expired?btn('approve','采纳计划',p.id,true):''}${go(p)}
      ${started?'':btn('discard',p.status==='approved'?'撤销采纳':'放弃计划',p.id)}</div></article>`;
  }).join('');
}
function choices(s){
  const day=s.booking?.next??'明天';
  const picks=s.choices.filter(r=>r.key!==s.decision.key).sort((a,b)=>Number(b.key===s.decision.nextKey)-Number(a.key===s.decision.nextKey));
  const items=picks.map((r,i)=>`<article class="ad-choice">
    <span class="ad-index">${String(i+1).padStart(2,'0')}</span>
    <div><small>${r.key===s.decision.nextKey?'优先推荐 · ':''}${esc(r.source)}${r.cool?' · 降频中':''}</small><h4>${esc(r.title)}</h4>
      <p>${esc(r.reason)}</p></div>
    ${r.followup?`<button type="button" class="df-btn" data-go="${r.followup.runId?'autopilot':'growth'}"${r.followup.runId?` data-run="${esc(r.followup.runId)}"`:''}>${esc(r.followup.label)}</button>`:day?btn('plan','排'+day,r.key):''}</article>`);
  return items.slice(0,3).join('')+(items.length>3?`<details class="ad-more"><summary>还有 ${items.length-3} 个方向</summary>${items.slice(3).join('')}</details>`:'');
}
function signals(s){
  const {cooldowns,breakouts,recommendations}=s.signals;
  const spikes=new Map(breakouts.map(row=>[row.workId,row]));
  const rows=recommendations.map(r=>{
    const spike=r.workId&&spikes.get(r.workId);
    if(spike)spikes.delete(r.workId);
    const reach=spike?`${spike.window} 小时播放达到同期中位数的 ${spike.multiple} 倍。`:'';
    return {...r,badge:r.earlyOnly?'早期吸粉线索':spike?'吸粉与播放均突出':'吸粉复测',reason:reach+r.reason};
  });
  for(const row of spikes.values())rows.push({...row,badge:row.conversionGap?'播放高，吸粉偏低':'播放突增'});
  return `<div class="ad-pair">
    ${card('值得复测',rows.length?rows.map(r=>`<div class="ad-item">${tag(r.badge)}<h4>${esc(r.title)}</h4><p>${esc(r.reason)}</p></div>`).join(''):
      empty('暂无达标作品','比较同窗口的历史中位数。播放至少 500 且达到中位数 2 倍，才标为播放突增。'))}
    ${card('栏目降频',cooldowns.length?cooldowns.map(r=>`<div class="ad-item"><h4>${esc(r.series)}</h4><p>${esc(r.reason)}</p><small>${s.autoReduce?'隔日创作至':'建议降频至'} ${stamp(r.until)}</small></div>`).join(''):
      empty('当前没有需要降频的栏目','连续三篇 72 小时每千吸粉低于其他栏目中位数的一半，且样本达标时，隔日创作一周。可在复盘中标记栏目。'),btn('settings',s.autoReduce?'自动降频已开':'仅建议'))}
  </div>`;
}
function topics(s){
  const demands=s.demands.map(r=>`<article class="ad-item"><div class="ad-row"><h4>${esc(r.topic)}</h4>${tag(n(r.count)+' 人')}</div><small>来自 ${n(r.workIds?.length)} 条作品</small></article>`).join('');
  const trends=s.trends.map(r=>`<article class="ad-item"><h4>${esc(r.topic)}</h4><small>${stamp(r.publishedAt)} · 赞 ${n(r.likes)} · 评论 ${n(r.comments)} · 分享 ${n(r.shares)}</small>
    ${/^\d+$/.test(r.workId)?`<a class="ad-link" target="_blank" rel="noopener noreferrer" href="https://www.douyin.com/video/${r.workId}">查看来源 ↗</a>`:''}</article>`).join('');
  const picks=choices(s);
  const proof=`<details class="ad-more" ${demands?'open':''}><summary>观众想看什么 · ${n(s.sampledComments)} 条评论</summary>
    <p>按评论作者去重。${s.commentsAt?'最近分析于 '+stamp(s.commentsAt):''}</p>${demands||'<p>暂无明确需求，先同步本人作品。</p>'}</details>
    <details class="ad-more" ${trends?'open':''}><summary>热门参考 · ${s.trends.length} 条</summary>
      <p>${s.keyword?'「'+esc(s.keyword)+'」近七日的公开视频搜索样本，按点赞排列。':'先在设置里填写搜索词，再同步作品。'}</p>
      ${trends}${btn('settings','调整搜索方向')}</details>`;
  return `<div class="ad-columns">${card('备选方向',picks||'<p>暂时没有其他选题。</p>',btn('tab','看内容计划','plans'))}
    <div class="ad-stack">${card('评论与热门参考',proof,btn('sync',icon('refresh',14)+' 同步作品'))}
    ${s.experiments?.some(e=>e.status==='active'&&e.winner)?labInsight(s):''}</div></div>`;
}

function windowBox(row,h){
  const point=row['h'+h],status=row['status'+h];
  const statusLabel={pending:'等待采集',due:'已到采集时间',missed:'错过采集'};
  const at=new Date(Date.parse(row.publishedAt)+h*3600000).toISOString();
  return `<div class="ad-window"><small>${h} 小时 · ${point?(point.manual?'人工补录':'自动采集')+' '+stamp(point.observedAt):stamp(at)}</small>
    ${point?`<b>${point.followers==null?'缺单篇吸粉':point.plays===0?'暂无播放':n(point.perK)+' <small>人 / 千播放</small>'}</b><span>播放 ${n(point.plays)} · 吸粉 ${n(point.followers)}</span>`:`<p>${statusLabel[status]}</p>`}
    ${point?.followers==null&&status!=='pending'?btn('record','补录 '+h+' 小时',row.workId+'-'+h):''}</div>`;
}
function reviews(s){
  const t=s.signals.summary;
  const top=`<div class="ad-stats">${[['本人作品',t.works],['24 小时有效对照',t.paired24],['72 小时有效对照',t.paired72],['错过窗口',t.missed]].map(([k,v])=>`<div><small>${k}</small><b>${n(v)}</b></div>`).join('')}</div>`;
  const list=s.works.map(w=>`<article class="df-card ad-card ad-work"><div>
      <small>${stamp(w.publishedAt)} 发布 · ${w.visibility==='public'?'公开':'可见范围未确认'}</small>
      <h4>${esc(w.title||'未命名作品')}</h4><small>作品 ID ${esc(w.workId)}</small>
      <p>最近 · ${stamp(w.latest?.observedAt)}<br>播放 ${n(w.latest?.plays)}　吸粉 ${n(w.latest?.followers)}<br>赞 ${n(w.latest?.likes)}　评论 ${n(w.latest?.comments)}　分享 ${n(w.latest?.shares)}</p>
      ${btn('label',esc(w.series||'标记栏目')+' '+icon('edit',13),w.workId)}
    </div>${windowBox(w,24)}${windowBox(w,72)}
    <div class="ad-window ad-change"><small>24 → 72 小时</small>
      ${w.delta.plays!=null?`<b>${delta(w.delta.perK)} <small>人 / 千播放</small></b>
      <span>播放 ${delta(w.delta.plays)} · 吸粉 ${delta(w.delta.followers)}</span><small>区间每千播放吸粉 ${n(w.delta.intervalPerK)}</small>`:'<p>待两个窗口均有读数</p>'}
    </div></article>`).join('');
  return top+importBar(s)+`<p class="ad-note">时间均为北京时间。自作品发布时间起，第 24、72 小时各留 2 小时采集。有效对照要求同次播放与单篇吸粉。缺失显示为 —，补录只用当时保存的原始读数。</p>`
    +(list||empty('暂未同步本人作品','先核对抖音授权，然后点击“同步作品”。'))+signals(s)
    +`<details class="ad-more"><summary>其他复盘记录</summary><div class="ad-actions"><button class="df-btn" data-go="insights">查看作品曲线</button><button class="df-btn" data-go="tracking">回采与手动记录</button></div></details>`;
}
function main(s,tab){
  if(tab==='experiments')return labMarkup(s);
  if(tab==='reviews')return reviews(s);
  if(tab==='plans')return `<div class="ad-columns"><div class="ad-stack">${compose(s)}${card('我的计划',planCards(s))}</div>
    <div class="ad-stack">${card('执行条件',`<h4>${s.daily.enabled?'每日 '+esc(s.daily.time)+' 本地创作':'每日创作未开启'}</h4><p>${esc(s.daily.reason)}</p><p>只使用已开启的创作计划，采纳计划不会开启发布或自动审批。未采纳时继续原创作策略。</p><button class="df-btn" data-go="autopilot">查看创作设置</button>`)}
    ${card('近七次决策',s.history.map(r=>`<div class="ad-item"><small>${esc(r.day)} · ${r.method==='model'?'本机 AI':'本地规则'}</small><h4>${esc(r.title)}</h4></div>`).join('')||empty('暂无历史','每天保留一条建议。'))}</div></div>`;
  return headline(s)+topics(s);
}
export function advisorMarkup(s,tab='today'){
  if(!Object.hasOwn(analysisTabs,tab)||tab==='account')tab='today';
  const warnings=[s.error,...s.warnings].filter(Boolean);
  const pending=s.plans.filter(p=>p.status==='review'&&p.date>=s.day).length;
  const report=`<button type="button" class="df-btn" data-adv="lab" data-action="report">${icon('download',15)} 导出周报</button>`;
  const primary=tab==='today'?btn('analyze',icon('autopilot',16)+' 重新分析','',true):
    tab==='reviews'?btn('sync',icon('refresh',15)+' 同步作品','',true):'';
  return `<div class="ad-row ad-head"><div><h1>涨粉分析</h1><small>${esc(s.account)}　·　${s.enabled&&s.scheduler.running?'自动复盘已开启':'自动复盘已暂停'}${s.checkedAt?'　·　同步于 '+stamp(s.checkedAt):''}</small></div>
    <div class="ad-actions">${btn('settings',icon('settings',16)+' 设置')}${report}${primary}</div>
    </div>${analysisNav(tab,pending)}
    <div class="ad-status" role="status">${s.scheduler.busy?'正在'+esc(s.scheduler.busy)+'…':''}</div>
    ${warnings.length?`<details class="ad-alert" ${s.error?'open':''}><summary>${icon('warning',15)} ${s.error?'同步需要处理':'部分数据不可用，保留已有读数'} · ${warnings.length} 条说明</summary>${warnings.map(msg=>`<p>${esc(msg)}</p>`).join('')}</details>`:''}
    ${main(s,tab)}`;
}
function editForm(s,action,id){
  if(action==='settings')return ['采集与降频',`<label><input name="enabled" type="checkbox" ${s.enabled?'checked':''}> 自动复盘本人作品</label>
    <p>服务每 6 小时查找作品，采样时使用官方接口和已保存的回采数据。需要额外打开创作者中心时，可在「抖音审核与自动回采」单独勾选。</p>
    ${!s.linked?'<label><input type="checkbox" name="link"> 确认将当前授权的抖音账号与本工作区绑定</label>':''}
    <label>公开搜索词<input type="text" name="keyword" maxlength="30" value="${esc(s.keyword)}" placeholder="如 AI 做游戏"></label>
    <p>只将上方关键词用于抖音公开搜索，留空关闭。评论只保存匿名需求汇总。</p>
    <label><input type="checkbox" name="autoReduce" ${s.autoReduce?'checked':''}> 样本达标的低效栏目隔日创作一周</label>
    <p>影响原有每日创作。不会删除稿件、改动已排队视频或开启投稿。</p>`,
    values=>({action:'configure',enabled:values.has('enabled'),autoReduce:values.has('autoReduce'),keyword:values.get('keyword'),link:values.has('link')})];
  const [workId,h]=id.split('-'),w=s.works.find(r=>r.workId===workId);
  if(!w)return;
  if(action==='label')return ['标记栏目',`<p>${esc(w.title||workId)}</p><label>栏目名称<input type="text" maxlength="32" name="series" value="${esc(w.series||s.series)}"></label>
    <p>相同名称的作品一起评估。留空不参与栏目降频。</p>`,v=>({action,workId,series:v.get('series')})];
  return ['补录 '+h+' 小时数据',`<p>${esc(w.title||workId)}</p><p>填写 ${stamp(new Date(Date.parse(w.publishedAt)+Number(h)*3600000).toISOString())} 起两小时内同次记录的累计值。不要使用当前值、账号净增或推算数据。</p>
    <label>累计播放<input type="number" required min="0" name="plays" value="${w['h'+h]?.plays??''}"></label>
    <label>单篇累计吸粉<input type="number" required min="0" name="followers"></label>`,v=>({action,workId,window:Number(h),plays:Number(v.get('plays')),followers:Number(v.get('followers'))})];
}
export function createAdvisor({notify,getAccount}){
  let host,s,tab='today',timer,serial=0,busy=false,landing;
  async function quick(form,go){
    if(form.dataset.busy)return;
    const submit=form.querySelector('button[type=submit]'),account=getAccount(),text=form.elements.instruction.value;
    submit.disabled=true;form.dataset.busy='1';
    try{
      const current=await request('/api/advisor');
      if(!form.isConnected||current.account!==account||account!==getAccount())throw Error('工作区已变化，请刷新。');
      await post(current,{action:'plan',text});
      if(form.isConnected){landing='plans';go('advisor');notify('本地待审计划已就绪。');}
    }catch(e){notify(e.message);}
    finally{submit.disabled=false;delete form.dataset.busy;}
  }
  function unmount(){clearTimeout(timer);host=null;serial++;busy=false;}
  function paint(){
    if(!host?.isConnected)return;
    host.innerHTML=advisorMarkup(s,tab);
    if(s.scheduler.busy)timer=setTimeout(function poll(){
      if(!host?.isConnected||busy)return;
      if(document.querySelector('dialog[open]')||host.querySelector('input:focus')||host.querySelector('input')?.value!==host.querySelector('input')?.defaultValue)
        timer=setTimeout(poll,4500);
      else void load();
    },4500);
  }
  async function load(){
    const id=++serial;
    try{
      const data=await request('/api/advisor');
      if(id!==serial||!host?.isConnected)return;
      if(data.account!==getAccount())throw Error('账号已变化，请刷新工作台。');
      s=data;paint();
    }catch(e){if(id===serial&&host)host.innerHTML=`<p role="alert">${esc(e.message)}</p>${btn('retry','重试')}`;}
  }
  function selectTab(name){
    tab=name;
    history.replaceState(history.state,'',name==='today'?'#advisor':'#advisor?tab='+name);
  }
  async function save(data,dlg){
    if(busy||!host?.isConnected)return;
    const id=++serial,el=host;
    busy=true;clearTimeout(timer);
    const note=(dlg||el).querySelector('[role=status]');
    note.textContent=data.action==='sync'?'正在核对本人作品、评论和公开选题…':data.action==='analyze'?'本机正在分析，请稍候…':'正在保存…';
    if(dlg)dlg.querySelector('button[type=submit]').disabled=true;
    try{
      const result=await post(s,data);
      if(!el.isConnected||id!==serial)return;
      if(result.account!==getAccount()||result.account!==s.account)throw Error('工作区已变化，请刷新。');
      s=result;dlg?.close();
      if(data.action==='plan')selectTab('plans');
      paint();
      if(data.action==='plan')el.scrollIntoView({block:'start'});
      notify((data.action==='sync'&&s.error)||({importCreator:'已导入 '+s.lastImport?.ready+' 行复盘数据',experiment:'开场实验已更新',sync:'已同步可用数据',analyze:'已更新今日建议',approve:'已采纳，未投稿',plan:'待审计划已就绪'}[data.action]||'已保存'));
    }catch(e){if(id===serial)note.textContent=e.message;}
    finally{if(dlg)dlg.querySelector('button[type=submit]').disabled=false;if(id===serial)busy=false;}
  }
  function click(e){
    const button=e.target.closest('[data-adv]');
    if(!button||busy)return;
    const {adv:action,key:id}=button.dataset;
    if(action==='retry')return void load();
    if(action==='lab')return handleLab(s,button.dataset,save,post,notify);
    if(action==='tab'){selectTab(id);clearTimeout(timer);paint();host.querySelector('.ad-tabs').scrollIntoView({block:'nearest'});return;}
    if(['settings','label','record'].includes(action)){
      const [title,fields,build]=editForm(s,action,id);
      const dlg=dialog(title,`<form class="df ad-modal">${fields}<p role="status"></p><button class="df-btn primary" type="submit">保存</button></form>`,{guard:true});
      dlg.querySelector('form').onsubmit=event=>{event.preventDefault();event.stopPropagation();void save(build(new FormData(event.target)),dlg);};
      return;
    }
    if(action==='approve'&&!confirm('采纳这份计划？创作类计划仅在原有每日计划开启且当日可执行时生成本地待审稿。不会投稿。'))return;
    if(action==='discard'&&!confirm('放弃这份计划？将保留计划记录。'))return;
    void save(action==='plan'?{action,text:'安排'+(s.booking?.next??'明天')+'的内容',key:id}:id?{action,id}:{action});
  }
  return {render:()=>'<div id="ad-root" class="df ad-root"><p role="status">正在读取本地决策…</p></div>',unmount,quick,
    mount(){
      host=document.querySelector('#ad-root');
      const requested=new URLSearchParams(location.hash.split('?')[1]).get('tab');
      tab=landing||(Object.hasOwn(analysisTabs,requested)&&requested!=='account'?requested:'today');landing='';
      if(!host)return;
      if(tab!=='today')selectTab(tab);
      host.onclick=click;
      host.onsubmit=e=>{e.preventDefault();e.stopPropagation();void save({action:'plan',text:e.target.elements.instruction.value});};
      host.onfocusin=e=>{if(e.target.name==='instruction'&&e.target.value===e.target.defaultValue)e.target.select();};
      void load();
    }};
}
