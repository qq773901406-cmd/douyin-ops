import {analysisNav} from './workspace-navigation.js';
import { esc, request } from './workspace-ui.js';
import { displayTime } from './editorial-model.js';
import { icon } from './icons.js';

const n=value=>Number.isFinite(value)?value.toLocaleString('zh-CN'):'—';
const change=value=>value==null?'—':(value>0?'+':'')+n(value);
const period=at=>at?new Date(Date.parse(at)+28800000).toISOString().slice(0,10).replaceAll('-','.'):'未采集';
const no=i=>String(i).padStart(2,'0');
const mode=key=>key==='A'?'动作开场':'反差提问';
const button=(action,label,css='',value='')=>`<button type="button" class="df-btn ${css}" data-ap="${action}" data-value="${esc(value)}">${label}</button>`;
function spark(points){
  if(points.length<2)return '';
  const a=points.map(p=>p.count), lo=Math.min(...a), hi=Math.max(...a);
  const xy=a.map((v,i)=>[3+i*142/(a.length-1),hi===lo?22:39-34*(v-lo)/(hi-lo)]);
  return `<svg class="gf-spark" role="img" aria-label="最近 ${points.length} 次粉丝记录，从 ${a[0]} 到 ${a.at(-1)}" viewBox="0 0 148 44"><polyline points="${xy.map(p=>p.join(',')).join(' ')}" fill="none" stroke="#297453" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>${xy.map(([x,y],i)=>`<circle cx="${x}" cy="${y}" r="2.6" fill="#297453"><title>${esc(points[i].day)} · ${a[i]} 人</title></circle>`).join('')}</svg>`;
}
function variantCell(key,data){
  const v=data.variants[key],preferred=data.preferredVariant===key;
  return `<div class="gf-cell ${preferred?'lead':''}"><b><i>${key}</i> ${mode(key)} ${preferred?' · 优先复测':''}</b>
    <strong>${n(v.perK)}</strong><span>每千播放吸粉</span>
    <p>${v.works} 份样本 · ${n(v.plays)} 播放 · ${n(v.followers)} 吸粉</p></div>`;
}
function library(s){
  const g=s.growth,m=g.metrics;
  return `<section class="df-card gf-card gf-wide"><div class="df-between"><h2>作品吸粉明细</h2>${button('gf-result','补录作品效果')}</div>
    <p>工作区累计观测，按作品去重。播放与吸粉必须在同一时间采集。缺失项显示 —，不计入转粉率。</p>
    <div class="gf-table"><table><thead><tr><th>作品</th><th>采集日期</th><th>播放 / 浏览</th><th>吸粉</th><th>每千播放吸粉</th><th>来源</th></tr></thead><tbody>
    ${m.works.map(w=>`<tr><td>${esc(w.title)}${w.variant?' · '+esc(w.variant):''}</td><td>${period(w.observedAt)}</td><td>${n(w.plays)}</td><td>${n(w.followers)}</td><td>${n(w.perK)}</td><td>${({history:'历史回采',tracking:'效果追踪',post:'图文回执',manual:'手动补录'})[w.source]||'待核对'}</td></tr>`).join('')||'<tr><td colspan="6">还没有配对数据。可在发布后使用效果追踪，或按抖音作品 ID 补录。</td></tr>'}
    </tbody></table></div>
    ${g.tracked.length?`<details><summary>管理手动关联</summary>${[...new Map(g.tracked.map(t=>[t.runId,t])).values()].map(t=>`<div class="df-between"><span>${esc(s.runs.find(r=>r.id===t.runId)?.content?.title)} · ${esc(t.workId)}</span>${button('gf-remove','解除关联','',t.runId)}</div>`).join('')}</details>`:''}</section>`;
}

// The artwork represents the series, never a captured frame. When a draft is
// available, its actual cover and video open through the standard preview.
function coastArt(){
  return `<svg class="gf-coast-art" aria-hidden="true" viewBox="0 0 500 300" preserveAspectRatio="xMaxYMid slice">
    <defs>
      <linearGradient id="gf-sky" x2="0" y2="1"><stop stop-color="#2d255c"/><stop offset=".34" stop-color="#c45777"/><stop offset=".62" stop-color="#ffb05b"/><stop offset="1" stop-color="#3b2555"/></linearGradient>
      <linearGradient id="gf-sun" x2="0" y2="1"><stop stop-color="#fffac9"/><stop offset="1" stop-color="#ffb574"/></linearGradient>
      <path id="gf-palm" fill="#17162e" d="M0 0Q-4-91 31-152Q19-125 16-105Q8-65 12 0ZM31-151Q9-191-32-173Q-6-176 17-155Q-22-171-49-139Q-23-153 13-149Q-23-141-24-109Q-6-131 20-139Q1-119 14-91Q18-122 31-141Q62-128 72-100Q74-137 42-148Q75-151 99-133Q79-166 43-156Q60-172 89-175Q58-186 35-164Q38-183 57-199Q27-194 31-151Z"/>
    </defs>
    <path fill="url(#gf-sky)" d="M0 0H500V300H0Z"/>
    <circle fill="url(#gf-sun)" cx="367" cy="119" r="69"/>
    <path fill="#f68470" d="M287 132H447V134H287ZM283 143H451V146H283ZM287 154H447V158H287ZM287 166H447V171H287Z"/>
    <path fill="#603960" d="M180 182V104H204V122H211V111H229V72H244V90H248V146H256V129H269V155H277V117H290V151H298V142H310V156H322V179L404 163L450 151L506 178V202H180Z"/>
    <path fill="#2b2246" d="M0 187L205 136L321 178L361 184L419 176L500 157V300H0Z"/>
    <path fill="#17172c" d="M0 300L350 185H384L500 265V300Z"/>
    <path fill="#fb7657" d="M0 297L350 185L41 300H0ZM500 274L384 185L500 262Z"/>
    <path fill="#ffd3a5" d="M360 185L243 300H224ZM374 185L434 300H447Z"/>
    <use href="#gf-palm" transform="translate(451 197) scale(.79)"/>
    <use href="#gf-palm" transform="translate(298 190) scale(-.39 .39)"/>
    <use href="#gf-palm" transform="translate(405 187) scale(.28)"/>
  </svg>`;
}
const coastStage={ready:'待制作',review:'待审稿',bind:'待绑定作品',voting:'投票中',finished:'已收官',shelved:'已暂存',uncertain:'收稿待核对'};
const coastRules='同一作者一票，支持 A / B、1 / 2 或选项全名，冲突票不计。平票、零票或评论不完整时不能结票。';
const canClose=c=>c.stage==='voting'&&c.canClose&&c.complete&&c.total>0&&c.counts[0]!==c.counts[1]&&c.options.includes(c.leader);
function coastHero(c,run){
  const poster=run?.posterUrl, isFinal=c.kind==='收官',resume=c.runId||c.history.length;
  const preview=/^(?:\.?\/)?coast\.html(?:[?#][^\s]*)?$/.test(c.gameUrl)?c.gameUrl:'./coast.html';
  const title=c.selected?'落日海岸':'落日海岸 · 评论共创';
  const promise=!c.selected?'让观众在评论里选地图、赛车和玩法，第四集跑出大家选的组合。'
    :isFinal?'三轮投票的选择，都在这一场比赛里。':!c.history.length?'第一站从海岸出发，评论区选出下一张地图。'
    :`上轮选中「${c.history.at(-1).winner}」。这集请观众决定${c.kind}。`;
  return `<section class="gf-coast-hero ${c.selected?'':'gf-wide gf-coast-promo'}">
    ${coastArt()}
    <div class="gf-coast-copy">
      <span class="gf-coast-brand"><svg viewBox="0 0 40 18" aria-hidden="true"><path d="M0 18 10 0H19L9 18ZM14 18 24 0H30L20 18ZM25 18 35 0H39L29 18Z" fill="currentColor"/></svg>SUNSET COAST</span>
      <h2>${title}</h2>
      <p>${esc(promise)}</p>
      <div class="ap-actions">
        ${!c.selected?button('gf-coast-start',(resume?'返回赛车连载':'开启四集连载')+icon('arrow',15),'gf-coast-acid'):''}
        <a class="df-btn ${c.selected?'gf-coast-acid':'gf-coast-glass'}" href="${esc(preview)}" target="_blank" rel="noopener">${c.selected?'本集实机预览':'试玩赛车'} ${icon('external',15)}</a>
      </div>
      ${c.selected?'':'<small>保留现有稿件，不会开启发布。</small>'}
    </div>
    ${poster?`<button type="button" class="gf-coast-poster" data-ap="preview" data-value="${esc(run.id)}"><img src="${esc(poster)}" alt="第 ${c.episode} 集海报"><span>${icon(run.videoUrl?'video':'eye',15)} ${run.videoUrl?'预览视频':'预览海报'}</span></button>`:''}
  </section>`;
}
function coastActions(c,active){
  const open=(label,css='primary')=>button('open',label,css,c.runId);
  const link=c.comparisonAction;
  const compare=c.canCompare?button('gf-coast-compare',icon('plus',15)+'制作对比番外',''):
    link?.runId?button('open',esc(link.label),'',link.runId):'';
  const behind=c.makingAction;
  const comparison=compare+(behind?.ready?button('gf-coast-making',icon('plus',15)+'制作幕后',''):
    behind?.runId?button('open',esc(behind.label),'',behind.runId):'');
  switch(c.stage){
    case 'ready':return active?button('open','查看创作进度','primary',active.id)
      :button('gf-create',icon('plus',16)+'制作第 '+c.episode+' 集','primary');
    case 'review':return open('审阅本集'+icon('arrow',15));
    case 'shelved':return open('查看暂存稿');
    case 'uncertain':return open(active?.id===c.runId?'查看创作进度':'核对收稿记录');
    case 'bind':return button('gf-coast-bind','绑定抖音作品','primary')+open('查看本集','')+comparison;
    case 'voting':return button('gf-coast-sync',icon('refresh',15)+'刷新评论',canClose(c)?'':'primary')
      +(canClose(c)?button('gf-coast-close','确认结票','primary'):comparison);
    case 'finished':return c.runId?open('查看收官稿'):'';
    default:return '';
  }
}
function coastBallot(c){
  const voting=c.stage==='voting', checked=voting&&(!!c.checkedAt||c.complete||c.total>0);
  const stamp=checked&&Number.isFinite(Date.parse(c.checkedAt))?new Date(c.checkedAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}):'';
  const status=c.error?'上次统计':checked?(c.complete?'已读完评论':'评论未读全'):'等待首次读取';
  const share=c.total?Math.round(c.counts[0]*1000/c.total):0;
  return `<div class="gf-coast-options">
    ${c.options.map((name,i)=>{
      const votes=c.counts[i], percent=checked&&c.total?(i?1000-share:share)/10:null;
      const key=['map','car','mode'][c.episode-1];
      const url=c.codes?.[i]&&key?'./coast.html?'+new URLSearchParams({...c.setup,[key]:c.codes[i]}):'';
      return `<div class="gf-coast-choice"><i>${i?'B':'A'}</i><b>${esc(name)}</b>
        ${url?`<a class="gf-choice-play" href="${esc(url)}" target="_blank" rel="noopener" aria-label="试玩${esc(name)}，不计票">试玩 ${icon('external',12)}</a>`:''}
        ${checked?`<span>${n(votes)} 票</span>
        <progress aria-label="${esc(name)}得票占比" max="100" value="${percent??0}"></progress><small>${percent==null?'—':percent+'%'}</small>`:''}</div>`;
    }).join('')}
    </div>
    ${voting?`<div class="gf-coast-data">
      <b>${checked?`${c.complete?'有效':'已读到'} ${n(c.total)} 票`:'尚未统计'}</b>
      <span>${status}${stamp?' · '+esc(stamp):''}</span></div>
      ${checked?`<small>忽略 ${n(c.ignored)} 条 · 重复 ${n(c.duplicates)} 条${canClose(c)?' · 「'+esc(c.leader)+'」领先':''}</small>`:''}`:''}`;
}
function coastDesk(s,active){
  const c=s.growth.coast, run=s.runs.find(r=>r.id===c.runId&&!r.accountChanged);
  const final=c.kind==='收官', voting=c.stage==='voting';
  const heading=c.question||(final?'收官实测':'本集评论投票');
  const plan=c.stage==='finished'?'本季已结束':!s.config.enabled?'每日计划暂停，可手动操作'
    :'每日 '+s.config.time+(voting?' · 读取一次评论':c.stage==='ready'?' · 仅制作本地稿件':' · 等待本集处理');
  return `${coastHero(c,run)}
    <section class="df-card gf-card gf-coast-task">
      <div class="df-between"><b class="gf-coast-kicker">第 ${no(c.episode)} 集 · ${esc(c.kind)}</b><span class="gf-badge">${active?.id===c.runId?'处理中':coastStage[c.stage]||'请刷新'}</span></div>
      <h2>${esc(heading)}</h2>
      ${final?`<div class="gf-coast-picks">${c.history.map(h=>`<span>${icon('check',14)}${esc(h.winner)}</span>`).join('')}</div>`:coastBallot(c)}
      ${c.error?`<p class="gf-coast-error" role="alert">${esc(c.error)}</p>`:`<p>${esc(c.reason)}</p>`}
      <div class="ap-actions">${coastActions(c,active)}</div>
      ${voting?`<div class="df-between gf-coast-bound"><small>作品 ID · ${esc(c.workId)}</small>${button('gf-coast-unbind','解除绑定','ap-link')}</div>`:''}
      ${c.stage==='bind'?`<small>发到抖音时，请在作品标题中保留「落日海岸」「${esc(c.options[0])}」「${esc(c.options[1])}」，供豆蜂核对。</small>`:''}
    </section>
    <section class="df-card gf-card gf-wide gf-coast-path">
      <div class="df-between"><h2>四集连载</h2><span>${esc(plan)}</span></div>
      <ol>${c.rounds.map(r=>{
        const past=c.history.find(h=>h.episode===r.episode);
        const current=c.episode===r.episode, done=past||(c.stage==='finished'&&r.kind==='收官');
        const text=past?past.winner:r.kind==='收官'?'实测最终组合':r.options.join(' / ');
        return `<li class="${done?'done':current?'current':''}" ${current?'aria-current="step"':''}>
          <i>${done?icon('check',15):no(r.episode)}</i>
          <b>${r.kind==='收官'?'收官':'选'+esc(r.kind)}</b><span>${esc(text)}</span>
          ${past?`<details><summary>查看票数</summary><small>${past.options.map((v,i)=>esc(v)+' '+n(past.counts[i])+' 票').join('<br>')}<br>作品 ID · ${esc(past.workId)}</small></details>`:''}</li>`;
      }).join('')}</ol>
      ${!final?`<p>${coastRules} 结票由你确认。</p>`:''}
      ${c.caption?`<details><summary>查看本集文案</summary><p class="gf-coast-caption">${esc(c.caption)}</p></details>`:''}
      <details><summary>切换到其他系列</summary><div class="ap-actions gf-presets">${(s.growth.presets||[]).map((p,i)=>button('gf-preset',esc(p.name),'',String(i))).join('')}</div></details>
    </section>`;
}
export function growthDesk(s,accountOnly=false){
  const g=s.growth,m=g.metrics,a=g.account,ep=g.upcoming[0],coast=g.coast;
  const current=s.runs.find(r=>!r.accountChanged&&r.episode?.seriesId===g.seriesId&&r.posterUrl&&['review','accepted'].includes(r.status));
  const waiting=s.runs.filter(r=>r.status==='review'&&!r.accountChanged);
  const active=s.runs.find(r=>r.status==='running'||r.status==='delivering');
  const action=active?button('open','查看创作进度','',active.id):button('gf-create',icon('plus',16)+'制作第 '+ep?.episode+' 集','gf-create');
  const subtitle=s.config.enabled?('每日 '+s.config.time+' · '+(s.scheduler.reason&&s.scheduler.reason!=='等待下一次创作'?s.scheduler.reason:(g.enabled?'计划按系列创作':'计划仍用原策略'))):'每日计划暂停，可手动试做';
  const ready=!!m.preferredVariant;
  const stat=(label,value,detail)=>`<div><span>${label}</span><strong>${value}</strong><small>${detail}</small></div>`;
  const missing=!!m.unknown,w=g.weekly;
  const overview=`<section class="gf-stats df-card">
    ${stat('账号总粉丝',n(a.latest?.count),a.latest?esc(a.latest.day)+(a.latest.source==='cli'?' · 官方':' · 手录'):'从一次真实记录开始')}
    ${stat('记录期净增',change(a.net),a.net==null?'至少需要两天的记录':'自 '+esc(a.baseline.day)+' 起')}
    ${stat('作品吸粉',n(m.followers),m.paired+' 条作品 · '+n(m.plays)+' 播放')}
    ${stat('每千播放吸粉',n(m.perK),m.paired?'最近配对 '+period(m.asOf):'等待同次采集数据')}
    </section>`;
  if(accountOnly)return `<div class="gf">
    <header class="df-between df-top"><div class="df-inline"><h1>涨粉分析</h1><span class="df-account">${icon('user',14)}${esc(s.account)}</span></div>
      <div class="ap-actions">${button('refresh',icon('refresh',16)+' 刷新')}${button('gf-week','记录七日数据','primary')}</div></header>
    ${analysisNav('account')}
    ${w?`<section class="df-card gf-stats">
      ${stat('七日播放量',n(w.plays),esc(w.start)+' 至 '+esc(w.end.slice(5)))}
      ${stat('主页访问量',n(w.visits),w.rate==null?'同期访问总量':'每百次播放对应 '+n(w.rate)+' 次')}
      ${stat('作品分享',n(w.shares),n(w.likes)+' 赞 · '+n(w.comments)+' 评论')}
      ${stat('七日净增粉丝',change(w.net),w.previousNet==null?'账号口径 · 含取关':'上个周期 '+change(w.previousNet))}
    </section>`:overview}
    <div class="gf-layout">
    ${w?`<details class="df-card gf-card gf-wide gf-past"><summary>七日记录明细 · ${g.weeks.length} 期</summary>
      <p>按账号总览录入，各期单独展示，不叠加重合日期。主页访问量与播放量的比值不能代表独立访客转化，净增也不代表单篇吸粉。</p>
      <div class="gf-table"><table><thead><tr><th>周期</th><th>播放量</th><th>主页访问量</th><th>点赞</th><th>评论</th><th>分享</th><th>净增粉丝</th></tr></thead><tbody>
      ${g.weeks.slice().reverse().map(t=>`<tr><td>${esc(t.start)} 至 ${esc(t.end)}</td><td>${n(t.plays)}</td><td>${n(t.visits)}</td><td>${n(t.likes)}</td><td>${n(t.comments)}</td><td>${n(t.shares)}</td><td>${change(t.net)}</td></tr>`).join('')}</tbody></table></div></details>
      <div class="gf-wide">${overview}</div>`:''}
    ${library(s)}
    <section class="df-card gf-card gf-wide"><div class="df-between"><h2>账号粉丝记录</h2><div class="ap-actions">${button('gf-sync','尝试官方查询')}${button('gf-count','记录粉丝数')}</div></div>
      <p>账号净增包含取关影响，不能归因到某一篇。${missing?m.unknown+' 条作品缺少可配对数据。':''}${g.sync?.offline?'上次官方查询返回接口已下线，没有补零。':''}</p>
      <div class="gf-log">${a.history.slice().reverse().map(t=>`<span>${esc(t.day)} · ${n(t.count)} 人 · ${t.source==='cli'?'官方':'手动'}</span>`).join('')}</div></section>
    </div></div>`;
  return `<div class="gf">
    <header class="df-between df-top"><div class="df-inline"><h1>连载与投票</h1><span class="df-account">${icon('user',14)}${esc(s.account)}</span></div>
      <div class="ap-actions">${button('refresh',icon('refresh',16)+'刷新') }<button class="df-btn" data-go="growth" data-section="account">账号数据</button>${button('gf-plan',icon('settings',16)+(coast?.selected?'自定义新系列':'系列策略'),coast?.selected?'':'primary')}</div></header>
    <div class="gf-layout">
    ${coast?.selected?coastDesk(s,active):`${coast?coastHero(coast):''}
    <section class="gf-feature"><div class="gf-feature-copy"><div class="gf-kicker"><em>${g.enabled?'系列已启用':'系列提案'}</em> ${esc(g.series.audience)}</div>
      <h2>${esc(g.series.name)}</h2><p>${esc(g.series.promise)}</p>
      <div class="gf-next"><span>下一集 / ${no(ep.episode)} &nbsp; · &nbsp; ${ep.variant} ${mode(ep.variant)}</span>
      <b>${esc(ep.title)}</b><p>“${esc(ep.hook)}”</p></div>
      <div class="ap-actions">${action}${button('gf-preview','看两种开场','gf-compare')}</div>
      ${coast?'':'<a href="./coast.html" class="gf-play" target="_blank" rel="noopener">3D 赛车 · 落日海岸 ↗</a>'}
      ${g.game?' <a href="./growth-game.html" class="gf-play" target="_blank" rel="noopener">星光反弹 ↗</a>':''}
      <small>${esc(subtitle)}</small></div>
      ${current?`<button data-ap="preview" data-value="${current.id}" class="gf-cover"><img alt="${esc(current.content.title)}海报" src="${esc(current.posterUrl)}"><span>第 ${current.episode.episode} 集 · 预览 ${icon('eye',14)}</span></button>`:`<div class="gf-art" aria-hidden="true"><span>A</span><span>B</span></div>`}</section>
    <section class="df-card gf-card gf-now"><div class="df-between"><h2>今天先做什么</h2><span class="gf-badge">${s.counts.review} 待审</span></div>
      <ol><li><b>${waiting.length?'先审一条，给每日计划留位':'让目标读者认出这个系列'}</b>
      ${waiting.length?`<button class="ap-link" data-ap="open" data-value="${current?.status==='review'?current.id:waiting[0].id}">${esc((current?.status==='review'?current:waiting[0]).content.title)} ${icon('right',14)}</button>`:'<p>用具体动作或反差问题开头，结尾给出下一集的看点。</p>'}</li>
      <li><b>${w?'让访客知道下集能看到什么':a.latest?'更新今天的粉丝记录':'记下账号粉丝基线'}</b>
        ${w?`<p>${esc(w.advice)}</p>`:a.history.length>1?spark(a.history):`<p>${g.sync?.offline?'官方总数接口已下线，请从抖音个人主页抄录总粉丝数。':'记录同一账号的总粉丝数，跨日后比较净变化。'}</p>`}
        ${g.goal?`<p>阶段目标净增 ${n(g.goal)} 人 · ${a.net==null?'等待基线':(a.net>=g.goal?'已达标':'还差 '+n(g.goal-a.net)+' 人')}</p>`:''}</li>
      <li><b>发布后在相同时间点复盘</b><p>建议记录发布后 24 小时的播放和吸粉，72 小时再复查。只比较相近时长的作品。</p></li></ol>
      <button class="ap-link" data-go="autopilot">进入审稿工作台 ${icon('right',14)}</button></section>
    <section class="df-card gf-card"><div class="df-between"><h2>接下来六集</h2>${button('gf-plan','调整方向','ap-link')}</div>
      <div class="gf-episodes">${g.upcoming.map(e=>`<details><summary><span>${no(e.episode)}</span><b>${esc(e.title)}</b><i data-v="${e.variant}">${e.variant}</i>${icon('right',15)}</summary><p>${esc(e.hook)}</p><small>${esc(e.question)}</small></details>`).join('')}</div>
      <div class="ap-actions gf-presets">${(g.presets||[]).map((p,i)=>g.enabled&&g.series.name===p.name?'':button('gf-preset','试用《'+esc(p.name)+'》','ap-link',String(i))).join('')}</div>
    </section>
    <section class="df-card gf-card"><div class="df-between"><h2>连载自动选用的开场</h2><span class="gf-badge">${ready?'复测 '+m.preferredVariant:'收集样本'}</span></div>
      <div class="gf-test">${variantCell('A',m)}${variantCell('B',m)}</div>
      <p>${esc(m.reason)}</p>
      <details><summary>系统如何选择下一集</summary><p>同一系列两组各满 3 份独立稿件和 1,000 次播放，合计至少吸粉 10 人，每千播放吸粉差距至少 1 人且相对领先至少 20%，才优先复测。每四集留一集对照。不同选题和投放时间也会影响结果。</p></details>
    </section>`}
    </div></div>`;
}
function candidateTime(value){
  if(/^\d{1,13}$/.test(value))value=Number(value)*(Number(value)<1e12?1000:1);
  return displayTime(value||null);
}
// Only the video ID leaves this page. Do not follow pasted links or forward
// share parameters, short URLs, account URLs, or identifiers parsed as floats.
export function coastWorkId(value){
  if(typeof value!=='string'||value.length>2048)return '';
  const raw=value.trim();
  const id=/^[1-9]\d{5,18}$/.test(raw)?raw:
    /^https:\/\/(?:www\.)?douyin\.com\/video\/([1-9]\d{5,18})\/?(?:[?#][^\s\\]*)?$/i.exec(raw)?.[1];
  return id && BigInt(id)<=9223372036854775807n?id:'';
}
const workHelp='请填写作品数字 ID 或完整的抖音视频链接。短链接请改用上方查找。';
function wireCandidateSearch(dlg,runId,revision){
  const search=dlg.querySelector('[data-find-works]'),list=dlg.querySelector('[data-work-list]');
  const hint=dlg.querySelector('[data-work-hint]'),work=dlg.querySelector('[name="workId"]');
  const controller=new AbortController();
  dlg.addEventListener('close',()=>controller.abort(),{once:true});
  const parsed=dlg.querySelector('[data-episode-id]');
  const mark=()=>{
    const id=coastWorkId(work.value);
    const invalid=work.value.trim()&&!id;
    work.setCustomValidity?.(invalid?workHelp:'');
    if(parsed)parsed.textContent=invalid?workHelp:id?'将核对作品 '+id+'，请确认已公开。':'仅提取编号，不访问粘贴的链接。';
    for(const choice of list.querySelectorAll('[data-work]'))choice.setAttribute('aria-pressed',String(choice.dataset.work===id));
  };
  work.addEventListener('input',mark);
  list.onclick=event=>{
    const row=event.target.closest('button[data-work]');
    if(!row||row.disabled)return;
    work.value=row.dataset.work;
    work.dispatchEvent(new Event('input',{bubbles:true}));
    hint.textContent='已填入所选 ID。请核对后再点「核对并绑定」。';
  };
  search.onclick=async()=>{
    if(search.disabled)return;
    search.disabled=true;
    list.replaceChildren();
    hint.textContent='正在核对当前授权账号最近 3 页作品…';
    try{
      const data=await request('/api/autopilot/coast-candidates',{
        method:'POST',headers:{'If-Match':revision},body:JSON.stringify({runId}),
        signal:AbortSignal.any([controller.signal,AbortSignal.timeout(45000)])
      });
      if(!dlg.open)return;
      const choices=data.candidates;
      if(!choices.length){
        hint.textContent='最近作品中未找到可绑定项。请核对账号和标题，或手动填写 ID。';
        return;
      }
      hint.textContent='找到 '+choices.length+' 条匹配作品。点击填入 ID，时间为北京时间。'+(data.hasMore?'更早的作品可手动填写。':'');
      list.innerHTML=choices.map(row=>`<button type="button" data-work="${esc(row.workId)}" aria-pressed="false">
        <b>${esc(row.title)}</b><span>${esc(candidateTime(row.createdAt))}</span><span>ID ${esc(row.workId)}</span>
      </button>`).join('');
      mark();
    }catch(error){
      if(!dlg.open)return;
      hint.textContent=(error.name==='TimeoutError'?'查找超时。':error.message)+' 可手动填写 ID，确认绑定时仍会核验。';
    }finally{search.disabled=false;}
  };
}
function resultWorkId(g,runId){
  const sources=[g.coast,...(g.coast?.history||[]),...(g.tracked||[]),...(g.metrics?.works||[])];
  const ids=new Set(sources.filter(row=>row?.runId===runId&&typeof row.workId==='string'&&/^[1-9]\d{5,22}$/.test(row.workId)).map(row=>row.workId));
  return ids.size===1?[...ids][0]:'';
}
export function growthClick({action,value,s,formDialog,submit,dialog,notify}){
  const g=s.growth,ep=g.upcoming[0],series=g.series,c=g.coast;
  const input=(label,name,max,v='')=>`<label>${label}<input name="${name}" value="${esc(v)}" required maxlength="${max}"></label>`;
  const number=(label,name,val)=>`<label>${label}<input name="${name}" type="number" min="0" max="1000000000000" step="1" required value="${esc(val)}"></label>`;
  if(action.startsWith('gf-coast-')){
    if(!c)return;
    if(action==='gf-coast-start'&&!c.selected){
      void submit('growth',{action:'coast-start'},'已切换到《落日海岸》，发布设置不变');return;
    }
    if(!c.selected||!c.runId)return;
    const runId=c.runId;
    if(action==='gf-coast-making'&&c.makingAction?.ready){
      void submit('run',{makingFor:runId},'已开始录制本集制作幕后，仅生成本地待审稿');return;
    }
    if(action==='gf-coast-compare'&&c.canCompare){
      void submit('run',{comparisonFor:runId},'已开始制作本地番外，正片和计票保持不变');return;
    }
    if(action==='gf-coast-bind'&&c.stage==='bind'){
      const dlg=formDialog('绑定第 '+c.episode+' 集的抖音作品',`<p>请在「${esc(s.account)}」实际发布后查找作品，或手动填写 ID。作品标题应同时包含「落日海岸」「${esc(c.options[0])}」「${esc(c.options[1])}」。</p>
        <section class="gf-find-works">
          <button type="button" class="df-btn" data-find-works>${icon('search',16)}从抖音查找本集作品</button>
          <small data-work-hint role="status">只读查询最近 3 页作品，点选后仍需确认。</small>
          <div class="gf-work-list" data-work-list></div>
        </section>
        <label>抖音作品链接或数字 ID<input name="workId" type="text" autocomplete="off" spellcheck="false" maxlength="2048" required
          aria-describedby="episode-id-hint" placeholder="https://www.douyin.com/video/… 或作品 ID"></label>
        <small data-episode-id role="status" id="episode-id-hint">仅提取编号，不访问粘贴的链接。</small>
        <p>绑定后可读取这条作品的评论。不会投稿、回复评论或代替观众投票。</p>`,
        '核对并绑定',(d,dlg)=>{
          const workId=coastWorkId(d.get('workId'));
          if(!workId){
            const error=dlg.querySelector('[data-ap-error]');
            if(error)error.textContent=workHelp;
            return;
          }
          return submit('growth',{action:'coast-bind',runId,workId},'已绑定投票作品',dlg);
        });
      if(dlg)wireCandidateSearch(dlg,runId,s.revision);
      return;
    }
    if(c.stage!=='voting')return;
    if(action==='gf-coast-sync'){
      void submit('growth',{action:'coast-sync',runId},'已更新评论读取状态');
    }else if(action==='gf-coast-close'&&canClose(c)){
      formDialog('确认第 '+c.episode+' 集结票',`<p>${esc(c.question)}</p><b>${c.options.map((v,i)=>esc(v)+' '+n(c.counts[i])+' 票').join('　/　')}</b>
        <p>结票时会再次核对评论。票数不变则下一集采用「${esc(c.leader)}」，此后不再统计新评论。若票数有变，请刷新后重新确认。</p>`,
        '结票并确认选择',(d,dlg)=>submit('growth',{action:'coast-close',runId},'已结票，下一集采用「'+c.leader+'」',dlg));
    }else if(action==='gf-coast-unbind'){
      formDialog('解除投票作品绑定',`<p>确认不再读取作品 ${esc(c.workId)} 的评论？本轮统计将重置，重新绑定后才能继续投票。不会修改抖音上的作品或评论。</p>`,
        '确认解除绑定',(d,dlg)=>submit('growth',{action:'coast-unbind',runId},'已解除投票作品绑定',dlg));
    }
    return;
  }
  if(action==='gf-week'){
    const end=new Date(Date.now()-16*3600000).toISOString().slice(0,10);
    const optional=(name,label)=>number(label+'（可选）',name,'').replace(' required','');
    formDialog('记录创作者中心七日数据',`<p>请按抖音创作者中心「账号总览」的近 7 日周期录入。同一结束日期会更新原记录，不会改变发布状态。</p>
      <label>统计截止日期<input type="date" name="end" required max="${end}" value="${end}"></label>
      <div class="ap-grid">${number('播放量','plays','')}${number('主页访问量','visits','')}${number('净增粉丝（可为负）','net','').replace('min="0"','min="-1000000000000"')}
      ${optional('likes','作品点赞')}${optional('comments','作品评论')}${optional('shares','作品分享')}</div>`,
      '保存七日数据',(d,dlg)=>{
        const record=Object.fromEntries(d);
        for(const k of ['plays','visits','net','likes','comments','shares'])record[k]=record[k]===''?null:Number(record[k]);
        return submit('growth',{action:'week',...record},'已保存七日数据',dlg);
      });return;
  }
  if(action==='gf-preset'){
    const preset=g.presets[Number(value)];
    if(preset&&confirm('切换到《'+preset.name+'》并让本地计划优先按系列创作？现有稿件和各发布开关保持不变。'))void submit('growth',{action:'plan',series:preset,goal:g.goal,enabled:true},'已应用系列');
    return;
  }
  if(action==='gf-preview'&&!c?.selected){
    dialog('第 '+ep.episode+' 集 · '+ep.title,`<div class="df gf-alts">${g.openings.map(o=>`<article><i>${o.variant}</i><b>${mode(o.variant)}${o.variant===ep.variant?' · 本期采用':''}</b><p>${esc(o.hook)}</p></article>`).join('')}
    <p>两种开场用于比较写法。每次只生成其中一种，不会自动重复发布。</p><b>下集预告</b><p>${esc(ep.nextTitle)}</p></div>`);return;
  }
  if(action==='gf-plan'){
    const plan=c?.selected?{name:'',audience:'',promise:'',topics:[]}:series;
    formDialog(c?.selected?'切换到自定义系列':'系列与涨粉目标',`${c?.selected?'<p>保存后将暂停《落日海岸》连载，保留稿件和投票进度。可随时切回。</p>':''}
      ${input('系列名','name',32,plan.name)}
      ${input('这组内容给谁看','audience',100,plan.audience)}
      ${input('观众为什么值得追下一集','promise',120,plan.promise)}
      <label>选题方向（每行一个，至少三个）<textarea name="topics" rows="5" required>${esc(plan.topics.join('\n'))}</textarea></label>
      <label>阶段目标净增人数（选填）<input type="number" min="1" max="1000000000000" name="goal" value="${esc(g.goal)}"></label>
      <label class="ap-checkbox"><input name="enabled" type="checkbox" ${g.enabled?'checked':''}>立即创作和每日计划优先做这个系列</label>
      <p>更改系列信息会开启新对比。已有稿件保留。每日计划和发布开关维持原状。</p>`,'保存系列',(d,dlg)=>submit('growth',{action:'plan',series:{name:d.get('name'),audience:d.get('audience'),promise:d.get('promise'),topics:d.get('topics').split(/\r?\n/).map(t=>t.trim()).filter(Boolean)},goal:d.get('goal')?Number(d.get('goal')):null,enabled:d.has('enabled')},'已保存系列策略',dlg));return;
  }
  if(action==='gf-create'){
    if(c?.selected&&c.stage!=='ready')return;
    const waiting=s.runs.filter(r=>r.status==='review'&&!r.episode&&!r.accountChanged);
    if(s.counts.review<3){void submit('run',{series:true},'已开始制作系列稿件');return;}
    if(!waiting.length){notify('请先审阅现有稿件，给系列留出一个位置。');return;}
    formDialog('用一份旧稿的位置试做新系列',`<p>已有 3 份以上稿件待审。新稿成功后，所选旧稿转入创作记录，仍可预览。失败时原稿保持待审。</p><label>选择要替换的非系列稿件<select required name="replaceId"><option value="">请选择</option>${waiting.map(r=>`<option value="${r.id}">${esc(r.content.title)}</option>`).join('')}</select></label>`,'制作第 '+(c?.selected?c.episode:ep.episode)+' 集',(d,dlg)=>submit('run',{series:true,replaceId:d.get('replaceId')},'已开始制作，旧稿会保留',dlg));return;
  }
  if(action==='gf-sync'){void submit('growth',{action:'sync'},'已检查官方粉丝查询');return;}
  if(action==='gf-count'){
    formDialog('记录账号粉丝总数',`<p>请核对当前账号「${esc(s.account)}」。按北京时间每天保留最后一次记录，同日保存将更新当日数据。</p>${number('当前粉丝总数','count','')}`,'保存记录',(d,dlg)=>submit('growth',{action:'count',count:Number(d.get('count'))},'粉丝基线已更新',dlg));return;
  }
  if(action==='gf-result'){
    const accepted=s.runs.filter(r=>!r.accountChanged&&r.status==='accepted');
    if(!accepted.length){dialog('补录作品效果','<p>还没有已收稿的作品。先在审稿工作台收稿，实际发布后，再按作品 ID 录入同一时刻的累计播放和吸粉量。</p>');return;}
    const dlg=formDialog('补录抖音作品效果',`<label>已收稿的作品<select name="runId" required><option value="">请选择已在抖音发布的作品</option>${accepted.map(r=>`<option value="${esc(r.id)}">${esc(r.content.title)} · ${esc(r.id.slice(0,6))}</option>`).join('')}</select></label>
      ${input('抖音作品数字 ID','workId',23)}${number('累计播放','plays','')}${number('该作品累计吸粉','followers','')}
      <p>已关联的作品会预填 ID，请核对后录入创作者中心同一时刻的数据。数据缺失时暂不补录，不能用 0 代替未知。补录不会把作品标记为已发布。</p>`,'保存效果',(d,dlg)=>submit('growth',{action:'result',runId:d.get('runId'),workId:d.get('workId').trim(),plays:Number(d.get('plays')),followers:Number(d.get('followers'))},'作品效果已更新',dlg));
    if(dlg){
      const select=dlg.querySelector('[name="runId"]');
      select.onchange=()=>{
        const run=accepted.find(r=>r.id===select.value);
        dlg.querySelector('[name="workId"]').value=run?resultWorkId(g,run.id):'';
        for(const field of ['plays','followers'])dlg.querySelector('[name="'+field+'"]').value='';
      };
    }
    return;
  }
  if(action==='gf-remove'){
    const row=g.tracked.find(t=>t.runId===value);
    if(row&&confirm('解除此作品的手动关联并移除对应手动样本？不会改变平台作品或原始回采记录。'))void submit('growth',{action:'remove',workId:row.workId,runId:value},'已解除手动关联');
  }
}
