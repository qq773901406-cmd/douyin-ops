import {dialog,esc,request} from './workspace-ui.js';
import {icon} from './icons.js';
import {displayTime} from './editorial-model.js';
import {filmMeter,updateFilmMeter} from './today-desk.js';
import {growthDesk,growthClick} from './growth.js';

const endpoint='/api/autopilot';
const panes={today:'审稿台',strategy:'选题池',history:'创作记录'};
const labels={running:'创作中',review:'等待审稿',shelved:'已暂存',delivering:'正在收稿',accepted:'已收稿',rejected:'已退回',failed:'生成失败',interrupted:'已中断',uncertain:'核对收稿',cancelled:'已停止'};
const steps={select:'分析素材、选择角度',write:'编写标题与脚本',render:'绘制海报、渲染成品',review:'等待审阅'};
const states={archived:'已归档',pending:'等待审批',approved:'已审批',running:'执行中',submitted:'已提交',published:'已发布',uncertain:'待核实',cancelled:'已取消',failed:'未成功'};
const running=r=>['running','delivering'].includes(r?.status);
const when=v=>displayTime(v).slice(5);
const attr=s=>esc(s||'');
const b=(action,label,glyph='',style='',value='')=>`<button type="button" class="df-btn ${style}" data-ap="${action}" data-value="${attr(value)}">${glyph?icon(glyph,16):''}${label}</button>`;
const link=(page,label)=>`<button class="ap-link" data-go="${page}">${label} ${icon('arrow',14)}</button>`;
const status=r=>`<span class="df-tag ${r.status==='accepted'?'green':running(r)?'blue':['uncertain','failed','interrupted'].includes(r.status)?'red':'amber'}">${labels[r.status]}</span>`;
const method=r=>!r.content?'':r.content.refinedBy==='model'?'本机 AI 精修':r.content.refinedBy==='rules'?'本地规则精修':
  r.content.method==='edited'?'直接改稿':r.content.method==='model'?esc(r.content.model):'本地规则稿';
const badge=(ok,label,detail)=>`<span class="ap-check ${ok?'ok':''}" title="${attr(detail)}"><i></i>${esc(label)}</span>`;
const ownRun=r=>!!r&&!r.accountChanged;
const waiting=s=>s.runs.filter(r=>ownRun(r)&&r.status==='review');
const handoffs=s=>JSON.stringify(s?.runs.filter(r=>ownRun(r)&&(r.draftId||r.editor)).map(r=>[r.id,r.queueStatus,r.handoffBlocked,r.editor]));
function missingTopics(c) {
  const key=value=>value.normalize('NFKC').toLowerCase();
  const present=new Set([...`${c.title} ${c.caption}`.matchAll(/[#＃]([^\s#＃，。！？、,.!?:：；;]+)/gu)].map(m=>key(m[1])));
  const extra=[];
  for(const raw of c.tags||[]){
    const tag=raw.trim().replace(/^[#＃]+/u,'');
    if(!tag||present.has(key(tag)))continue;
    present.add(key(tag));extra.push('#'+tag);
  }
  return extra;
}
export function publishCopy(c) {
  const title=c.title?.trim(),caption=c.caption?.trim();
  const heading=caption?.split(/\r?\n/,1)[0]===title?'':title;
  return [heading,caption,missingTopics(c).join(' ')].filter(Boolean).join('\n\n');
}
function inbox(runs,current) {
  if(!runs.length)return '';
  return `<nav class="ap-inbox" aria-label="本账号待审稿件">${runs.map((run,i)=>{
    const title=run.content?.title||run.topic?.title||'未命名稿件';
    return `<button type="button" data-ap="open" data-value="${attr(run.id)}" title="${esc(title)}" aria-pressed="${run.id===current?.id}">
      <span>${icon(run.videoUrl?'video':'image',14)}待审 ${String(i+1).padStart(2,'0')} · ${esc(when(run.startedAt))}</span><b>${esc(title)}</b>
    </button>`;
  }).join('')}</nav>`;
}
function mainAction(s,active,current) {
  const c=s.growth?.coast;
  if(active&&ownRun(active))return active.id===current?.id?'':b('open','查看进度','production','primary',active.id);
  if(c?.selected&&c.stage!=='ready'){
    if(c.runId&&['review','shelved','uncertain'].includes(c.stage)){
      if(c.runId===current?.id)return link('growth','连载与投票');
      return b('open',c.stage==='review'?'审阅本集':c.stage==='shelved'?'查看暂存稿':'核对收稿','eye','primary',c.runId);
    }
    const label=c.stage==='bind'?'绑定已发布作品':c.stage==='voting'?'查看投票':'查看连载';
    return `<button type="button" class="df-btn primary" data-go="growth">${icon('growth',16)}${label}</button>`;
  }
  return b('run','立即创作','plus','primary');
}
const modelReady=(c,env)=>env.brain.ready && (!c.model || env.brain.models.includes(c.model));
function readinessNote(s,env) {
  const c=s.config;
  if(!env)return '检查中…';
  if(!env.brain||!env.renderer)return '未读取';
  if(!env.renderer.poster||((s.growth?.coast?.selected||c.format==='both')&&!env.renderer.video))return '媒体依赖需检查';
  if(c.mode!=='rules'&&!modelReady(c,env))return '模型不可用';
  return s.queueReady?'':s.queueIssue||'请检查发布队列';
}
function capability(c,env) {
  if(!env)return '<p role="status">正在检查本机模型与媒体依赖…</p>';
  if(!env.brain||!env.renderer)return '<p>本机能力暂未读取，请重新检查。</p>';
  const ready=modelReady(c,env);
  return `<div>${badge(c.mode==='rules'||ready,c.mode==='rules'?'离线规则':ready?'本机模型可用':'模型不可用',env.brain.message)}<small>${esc(c.mode==='rules'?'未请求模型':c.model||env.brain.models[0]||'未检测到')}</small></div>
    <div>${badge(env.renderer.poster,'海报排版',env.renderer.message)}${badge(env.renderer.video,'视频编码',env.renderer.message)}</div>`;
}
const stepsBar=r=>{
  const index=r?.status==='accepted'?4:r?.status==='review'||r?.status==='delivering'?3:({select:0,write:1,render:2})[r?.stage]??0;
  return `<div class="ap-track">${['选题','写稿','制作','审阅','收稿'].map((t,i)=>`<span class="${i<index||r?.status==='accepted'?'done':i===index?'here':''}"><i>${i<index||r?.status==='accepted'?icon('check',12):i+1}</i>${t}</span>`).join('')}</div>`;
};
function planCard(s,env,expanded) {
  const c=s.config, next=s.scheduler.nextAt;
  const coast=s.growth?.coast;
  const waiting=s.scheduler.due || s.scheduler.reason==='等待下一次创作';
  return `<aside class="ap-rail">
    <section class="ap-plan"><div class="df-between"><b>每日创作</b><span class="ap-power ${c.enabled?'on':''}">${c.enabled?'已开启':'已暂停'}</span></div>
      <div class="ap-time">${esc(c.time)} <small>北京时间</small></div>
      <p>${coast?.selected?'赛车连载 · 视频与海报':c.format==='both'?'单图海报 + 15 秒竖版视频':'单图海报'} · 仅生成本地稿件</p>
      <p>${c.enabled?waiting?(s.scheduler.due?'正在等候本轮调度':'下次创作 '+when(next)):esc(s.scheduler.reason):'可手动创作，审稿后存入本地草稿。'}</p>
      <div class="ap-actions">${b('settings','创作策略','settings')}${b(c.enabled?'pause':'enable',c.enabled?'暂停计划':'开启计划',c.enabled?'pause':'automation','ap-link')}</div>
    </section>
    <details class="df-card ap-box ap-system" ${expanded?'open':''}>
      <summary>环境与接入 <small data-readiness-note>${esc(readinessNote(s,env))}</small></summary>
      <section class="ap-readiness">${capability(c,env)}</section>
      <div>${badge(s.queueReady,s.queueReady?'本机队列可送审':'请检查发布队列',s.queueIssue)}${link('automation','视频队列')}</div>
      <p>${s.config.refreshNews?'每批读取公开订阅与本地资料。':'使用工作区资料，未启用外部订阅。'}</p>
      <div class="ap-actions">${b('check-env','重新检查','refresh','ap-link')}${b('ding','钉钉指令预览','right','ap-link')}</div>
    </details>
  </aside>`;
}
function topics(s) {
  return `<section class="df-card ap-box ap-topics"><div class="df-between"><h2>候选选题</h2><div class="ap-actions">${b('custom','指定选题','edit')}${b('settings','创作策略','','ap-link')}</div></div>
  <small>近七天已避开 ${s.strategy.repeatExcluded||0} 个重复选题</small>
  ${s.strategy.candidates.slice(0,6).map((t,i)=>`<article>
    <div class="ap-index">${String(i+1).padStart(2,'0')}</div><div><strong>${esc(t.title)}</strong>
    <div class="ap-meta"><span>${esc(t.source)}</span> · 优先级 ${esc(t.score)} ${t.url && /^https:\/\//i.test(t.url)?`<a href="${attr(t.url)}" target="_blank" rel="noopener noreferrer">原始来源 ${icon('external',13)}</a>`:''}</div>
    <p>${esc(t.angle)}</p><small>${esc(t.reason)}</small></div>
    ${b('topic','创作','plus','',t.id)}</article>`).join('')||'<p>暂无新选题，请在创作策略里补充主题。</p>'}
    <p>分数用于本机排序，不代表平台热度或播放预测。</p></section>`;
}
function runCard(r,s) {
  if(!r)return `<section class="df-card ap-box ap-first"><span>${icon('production',30)}</span>
    <h2>第一份稿件会显示在这里</h2><p>豆蜂会根据账号定位和历史表现选题、写稿、制作，再交给你审阅。</p>${stepsBar()}</section>`;
  const c=r.content;
  const busy=running(r);
  const accepted=r.status==='accepted';
  const ready=r.status==='review';
  const filename=esc(c?.title||'豆蜂创作');
  const canRefine=ready&&ownRun(r)&&r.editor&&c;
  const previous=r.editedFrom&&s.runs.find(x=>x.id===r.editedFrom&&ownRun(x)&&x.supersededBy===r.id&&x.content);
  return `<section class="df-card ap-box ap-current"><div class="df-between"><h2>${ready?'当前稿件':s.runs.find(ownRun)?.id===r.id?'最新创作':'批次详情'}</h2><small>${r.trigger==='daily'?'每日计划':'手动创作'} · ${when(r.startedAt)}</small></div>
  ${busy?stepsBar(r)+filmMeter(r):''}
  <div class="ap-review">
    ${r.posterUrl?`<button class="ap-poster" data-ap="preview" data-value="${r.id}" aria-label="放大海报"><img src="${attr(r.posterUrl)}" alt="${filename}">${r.videoUrl?`<span>${icon('video',15)} 00:15</span>`:''}</button>`:`<div class="ap-placeholder ${busy?'busy':''}">${icon(busy?'production':'image',32)}<b>${busy?esc(steps[r.stage]):labels[r.status]}</b></div>`}
    <div class="ap-copy">
      ${r.episode?`<div class="gf-badge">${esc(r.episode.seriesName)} · 第 ${r.episode.episode} 集 · ${r.episode.coast?'评论共创':r.episode.variant==='A'?'动作开场':'反差提问'}</div>`:''}
      <div class="ap-meta">${status(r)} ${method(r)} </div>
      <h3>${esc(c?.title||r.topic?.title||'正在综合工作区资料')}</h3>
      ${r.error?`<p class="df-alert">${esc(r.error)}</p>`:''}
      ${c?`<p class="ap-excerpt">${esc(c.caption)}</p><div class="ap-tags">${missingTopics(c).map(tag=>`<span>${esc(tag)}</span>`).join('')}</div>`:`<p>${esc(r.topic?.angle||'选择适合账号的新方向，完成后在这里审稿。')}</p>`}
      ${r.note?`<div class="ap-meta">编辑意见 · ${esc(r.note)}</div>`:''}
      ${canRefine?`<div class="ec-tip">${icon('advisor',16)} <span>${esc(r.editor.note)}</span></div>`:''}
      <div class="ap-actions">
      ${r.posterUrl?b('preview','查看成品','eye','',r.id):''}
      ${c&&ownRun(r)&&!ready?b('copy-post','复制发布文案','copy','',r.id):''}
      ${canRefine?b('refine','智能改稿','autopilot','',r.id):ready&&ownRun(r)?b('edit','直接改稿','','',r.id):''}
      ${r.status==='running'?b('cancel','停止创作','pause','',r.id):r.accountChanged?'<span class="ap-warning">此稿属于其他账号，请切回原账号后处理。</span>':ready?b('accept','收至草稿','check','primary',r.id):r.status==='shelved'?b('restore','恢复待审','refresh','primary',r.id):accepted?'':r.status==='uncertain'?b('reconcile','核对并补齐','refresh','',r.id):busy?'':r.comparison&&(r.status==='rejected'||!s.growth?.coast?.canCompare||s.growth.coast.runId!==r.comparison.sourceRunId)?link('growth','查看本集'):b('retry','重新创作','refresh','primary',r.id)}
      </div>
      ${ready&&ownRun(r)?`<div class="ap-actions ap-alt">${canRefine?b('edit','手动改稿','','ap-link',r.id):''}${c?b('copy-post','复制发布文案','copy','ap-link',r.id):''}${b('shelve','暂存','','ap-link',r.id)}${b('reject','退回','','ap-link',r.id)}</div>
        <p class="ap-disclosure">收稿仅保存到本机。视频需要另送审批，收稿时不会投稿。</p>`:''}
    </div></div>
    ${previous?`<div class="ad-row ec-version"><small>${esc(c?.refinementReason||'上一版保留在创作记录中。')}</small>${b('compare','对比上一版','layers','ap-link',r.id)}</div>`:''}
    ${r.flags?.length?`<div class="ap-warning">${esc(r.flags.join(' '))}</div>`:''}
    ${c?`<details class="ap-notes"><summary>选题依据与生成说明</summary><p>${esc(r.topic?.reason)}</p><p>${esc(r.insight)}</p><p>${esc(r.feedNotice)} ${esc(c.notice)}</p><small>批次 ${r.id}</small></details>`:''}
    ${accepted&&!r.accountChanged?`<div class="ap-out"><div class="df-between"><b>稿件去向</b>${link('douyin','图文作品')}</div>
      ${r.draftId?`<div class="ap-actions">${link('publish','视频草稿')}${r.queueStatus?link('automation','队列 · '+(r.handoffBlocked?'核对原稿':states[r.queueStatus]||'查看状态')):r.handoffBlocked?'<button type="button" class="df-btn" disabled aria-describedby="ap-queue-issue">送至待审批</button>':b('queue','送至待审批','arrow','',r.id)}${b('package','多平台打包','layers','',r.id)}</div>
        ${r.handoffBlocked?`<p class="ap-warning" id="ap-queue-issue">${esc(r.handoffBlocked)}</p>`:r.queueStatus?'':'<small>已存本地草稿。送审后仍需在每日自动发布中单独审批。</small>'}`:''}
      ${r.bundle?`<small>${esc(r.bundle.platforms.join('、'))} · 本地清单</small><p>${esc(r.bundle.path)}</p>`:''}</div>`:''}
    </section>`;
}
function history(s) {
  const runs=s.runs.filter(ownRun),ids=new Set(runs.map(r=>r.id));
  const events=s.events.filter(e=>!e.id||ids.has(e.id));
  return `<div class="ap-columns"><section class="df-card ap-box ap-history"><h2>本账号创作记录</h2>
  ${runs.map(r=>`<button data-ap="open" data-value="${attr(r.id)}">${r.posterUrl?`<img loading="lazy" src="${attr(r.posterUrl)}" alt="">`:icon('image',25)}<span><strong>${esc(r.content?.title||r.topic?.title||r.day)}</strong><small>${displayTime(r.startedAt)} · ${method(r)||'未生成'} · ${esc(r.id.slice(0,8))}</small></span>${status(r)}${icon('right',14)}</button>`).join('')||'<p>第一批稿件生成后会显示在这里。</p>'}</section>
  <section class="df-card ap-box"><h2>执行日志</h2>${events.slice(0,12).map(e=>`<div class="ap-event"><small>${when(e.at)}</small><p>${esc(e.message)}</p></div>`).join('')||'<p>暂无执行记录</p>'}</section></div>`;
}
const ding=()=>`<section class="df ap-ding"><span class="df-tag amber">本地模拟</span>
  <p>试一条发给机器人的指令。这里仅预览回复，不连接企业，不会执行收稿或暂停。</p>
  <div class="ap-actions">${['运营 状态','运营 选题','运营 稿件','运营 暂停'].map(t=>b('example',t,'','',t)).join('')}</div>
  <form data-ap-chat><input aria-label="钉钉指令" name="text" value="运营 状态" maxlength="600" required><button class="df-btn primary">预览回复</button></form>
  <pre role="status" data-ap-output>试试「运营 选题」，查看候选主题和优先级。</pre>
  <small>真实入站需配置独立开关、企业机器人和授权白名单。真实回复外发未启用。</small></section>`;

function settings(s,env) {
  const c=s.config;
  const select=(name,label,items)=>`<label>${label}<select name="${name}">${Object.entries(items).map(([k,v])=>`<option value="${attr(k)}" ${c[name]===k?'selected':''}>${esc(v)}</option>`).join('')}</select></label>`;
  const models=[...new Set([...(env?.brain?.models||[]),c.model].filter(Boolean))];
  return `<div class="ap-grid">
    <label class="wide">创作方向<textarea rows="2" name="brief" maxlength="500" placeholder="${attr(s.persona||'写下账号定位和创作要求')}">${esc(c.brief)}</textarea></label>
    <label class="wide">目标读者<input name="audience" maxlength="200" placeholder="${attr(s.audience||'默认沿用工作区设置')}" value="${attr(c.audience)}"></label>
    <label class="wide">优先主题 <small>用逗号或换行分隔，最多 30 个</small><textarea name="topics" rows="2" placeholder="例如，猫咪日常、下班后的松弛感">${esc(c.topics.join('，'))}</textarea></label>
    <label>每日创作时间 · 北京时间<input type="time" name="time" required value="${attr(c.time)}"></label>
    ${select('format','生成内容',{both:'单图海报 + 竖版视频',post:'仅单图海报'})}
    ${select('mode','写稿方式',{auto:'本机模型优先，失败转规则稿',model:'仅使用本机模型',rules:'仅使用离线规则'})}
    ${select('model','本机模型',{'':'自动选择',...Object.fromEntries(models.map(m=>[m,m]))})}
    <div class="wide"><label class="ap-checkbox"><input type="checkbox" name="refreshNews" ${c.refreshNews?'checked':''}> 自动选题时读取公开 RSS / Atom 订阅</label>
    <input type="url" name="feedUrl" aria-label="订阅地址" placeholder="https:// 公开订阅地址，不含口令或参数" value="${attr(c.feedUrl)}">
    <input name="keywords" aria-label="关键词" placeholder="可选关键词，逗号分隔" value="${attr(c.keywords)}"></div></div>
    <p>每日最多自动创作一批，累积 3 份待审稿后暂停新增。开启计划后，错过当天时间会在工作台服务运行时补一次。不会自动投稿。</p>`;
}

// Each route owns its pending reads, selection, form revisions and timers. A
// completed write may outlive the view that sent it, but cannot paint another.
function mountDesk({notify,refreshWorkspace},page,runId){
  const root=document.getElementById('ap-workspace');
  if(!root)return;
  const controller=new AbortController(),fromGrowth=page==='growth';
  let s,env,timer,pane=fromGrowth?'growth':'today',selected=fromGrowth?'':runId,busy=false,serial=0,checking=false;
  const valid=()=>root.isConnected&&!controller.signal.aborted;
  const requestAt=(route,options)=>request(endpoint+route,options);
  const read=route=>requestAt(route,{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(15000)])});
  function selectRun(id){
    selected=id;
    if(!fromGrowth&&valid()&&/^#autopilot(?:\?|$)/.test(location.hash)){
      window.history.replaceState(window.history.state,'','#autopilot'+(id?'?run='+encodeURIComponent(id):''));
    }
  }
  async function checkEnvironment(){
    if(checking||!valid()||!root.querySelector('.ap-readiness'))return;
    checking=true;
    const note=root.querySelector('[data-readiness-note]');
    if(note)note.textContent='检查中…';
    let result;
    try{result=await read('/readiness');}catch{result={};}
    checking=false;
    if(!valid())return;
    env=result;
    const section=root.querySelector('.ap-readiness');
    if(section)section.innerHTML=capability(s.config,env);
    const label=root.querySelector('[data-readiness-note]');
    if(label)label.textContent=readinessNote(s,env);
  }
  async function copyPost(target,c){
    const text=publishCopy(c);
    try{
      await navigator.clipboard.writeText(text);
      if(!valid()||!target.isConnected)return;
      target.innerHTML=icon('check',16)+'已复制';
      setTimeout(()=>{if(target.isConnected)target.innerHTML=icon('copy',16)+'复制发布文案';},1800);
    }catch{
      if(!valid()||!target.isConnected)return;
      const dlg=dialog('请选择并复制文案',`<div class="df ap-form"><p>浏览器未能写入剪贴板，文案已选中，可按 Ctrl + C 或长按复制。</p><textarea aria-label="完整发布文案" rows="10" readonly>${esc(text)}</textarea></div>`);
      dlg.querySelector('textarea').select();
    }
  }
  function paint() {
    if(!valid()||!s)return;
    const active=s.runs.find(running);
    if(pane==='growth'&&s.growth){
      root.innerHTML=growthDesk(s,fromGrowth&&runId==='account');
      if(busy||active)for(const el of root.querySelectorAll('[data-ap^="gf-"]:not([data-ap="gf-preview"])'))el.disabled=true;
      return;
    }
    const drafts=waiting(s);
    const r=selected?s.runs.find(run=>run.id===selected&&ownRun(run)):
      (ownRun(active)?active:null)||drafts[0]||s.runs.find(ownRun);
    const missing=selected&&!r;
    const openTools=root.querySelector('.ap-system')?.open;
    const insights=pane==='strategy'?`<section class="df-card ap-box ap-insights"><h2>近期复盘</h2><p>按作品合并 · ${s.strategy.sampleSize} 个有效样本</p>${s.strategy.insights.map(x=>`<article><b>${esc(x.title)}</b><p>${esc(x.detail)}</p></article>`).join('')}${link('insights','查看观测曲线')}</section>`:'';
    root.innerHTML=`<div class="df-between df-top"><div class="df-inline"><h1>创作与审稿</h1><span class="df-account">${icon('user',14)}${esc(s.account)}</span></div>
      <div class="ap-actions">${b('refresh','','refresh','ap-refresh')}${mainAction(s,active,pane==='today'?r:null)}</div></div>
      <div class="df-tabs">${fromGrowth?b('pane',runId==='account'?'返回账号数据':'返回连载','','','growth'):''}${Object.entries(panes).map(([key,label])=>`<button data-ap="pane" data-value="${key}" ${pane===key?'aria-current="page"':''}>${label}${key==='today'&&drafts.length?`<span class="ap-count">${drafts.length}</span>`:''}</button>`).join('')}</div>
      ${s.scheduler.error?`<p class="ap-warning">${esc(s.scheduler.error)}</p>`:''}
      ${pane==='today'?`<div class="ap-columns"><div class="ap-stack">
        ${inbox(drafts,r)}
        ${missing?`<section class="df-card ap-box ap-missing" role="alert"><h2>当前账号找不到这份稿件</h2><p>稿件可能已移除，或属于其他账号。请核对工作区，也可在待审列表中重新选择。</p>${b('pane','查看创作记录','right','','history')}</section>`:runCard(r,s)}
        </div>${planCard(s,env,openTools)}</div>`:pane==='strategy'?`<div class="ap-columns">${topics(s)}${insights}</div>`:history(s)}`;
    if(!env&&pane==='today')void checkEnvironment();
    const refresh=root.querySelector('.ap-refresh');
    refresh.setAttribute('aria-label','刷新运营数据');refresh.title='刷新运营数据';
    for(const el of root.querySelectorAll('[data-ap]')){
      if((busy&&!['preview','copy-post','open','pane'].includes(el.dataset.ap)) || (active&&['run','topic','custom','retry','accept','reject','settings','reconcile','shelve','restore','edit','refine','compare'].includes(el.dataset.ap)))el.disabled=true;
    }
  }
  function simulateDing(){
    const dlg=dialog('钉钉指令预览',ding(),{wide:true});
    const chat=dlg.querySelector('[data-ap-chat]'),out=dlg.querySelector('[data-ap-output]');
    let sequence=0;
    dlg.onclick=e=>{
      const btn=e.target.closest('[data-ap="example"]');
      if(btn){chat.elements.text.value=btn.dataset.value;chat.requestSubmit();}
    };
    chat.onsubmit=async e=>{
      e.preventDefault();e.stopPropagation();
      const id=++sequence;
      out.textContent='正在生成预览…';
      try{
        const data=await requestAt('/simulate',{method:'POST',body:JSON.stringify({text:chat.elements.text.value})});
        if(id===sequence&&dlg.open)out.textContent=data.reply;
      }catch(error){if(id===sequence&&dlg.open)out.textContent=error.message;}
    };
  }
  function poll(){
    clearTimeout(timer);
    if(!valid())return;
    const active=s?.runs.some(running);
    if(active||s?.config.enabled)timer=setTimeout(()=>{
      if(!valid())return;
      if(document.hidden||busy||document.querySelector('dialog[open]'))poll();
      else void load(false);
    },active?2600:30000);
  }
  async function load(full=true){
    if(!valid()||busy)return;
    clearTimeout(timer);
    const seq=++serial;
    try{
      const data=await read('');
      if(!valid()||seq!==serial)return;
      // A poll can have started before an editor was opened. Do not silently
      // replace the revision from which the visible form was built.
      if(s&&document.querySelector('dialog[open]'))return;
      if(full||s?.revision!==data.revision||data.scheduler.reason!==s?.scheduler.reason||s?.account!==data.account||s?.growth?.metrics.asOf!==data.growth?.metrics.asOf||handoffs(s)!==handoffs(data)){
        if(full)env=null;
        s=data;paint();
      }else if(data.runs?.some(running))updateFilmMeter(root,data.runs);
    }catch(e){
      if(!valid()||seq!==serial)return;
      if(s)notify(e.message);
      else root.innerHTML=`<div class="df-empty df-card"><b>${esc(e.message)}</b>${b('refresh','重试','refresh')}</div>`;
    }finally{if(seq===serial)poll();}
  }
  async function submit(action,payload,success,modal) {
    if(busy||!valid())return;
    busy=true;clearTimeout(timer);
    const seq=++serial,revision=s.revision;
    const controls=[...(modal||root).querySelectorAll('button:not(:disabled)')];
    controls.forEach(btn=>btn.disabled=true);
    try {
      const data=await requestAt('/'+action,{method:'POST',headers:{'If-Match':revision},body:JSON.stringify(payload),signal:AbortSignal.timeout(90000)});
      modal?.close();
      if(seq!==serial||!valid())return;
      const uncertain=action==='review' && data.runs.find(r=>r.id===payload.id)?.status==='uncertain';
      if(action==='review')await refreshWorkspace().catch(()=>{});
      if(seq!==serial||!valid())return;
      s=data;
      if(action==='run'){selectRun(s.runs[0].id);pane='today';}
      if(action==='review'&&['accept','reconcile','restore'].includes(payload.decision))selectRun(payload.id);
      notify(uncertain?'收稿未完全确认，请核对本机记录。':action==='growth'&&payload.action==='sync'&&data.growth.sync?.offline?'官方总粉丝接口已下线，请手动记录。未写入粉丝数。':success);
    }catch(e){
      if(seq!==serial||!valid())return;
      const tip=e.status===409?e.message+' 请刷新后核对。':e.message;
      if(modal?.open)modal.querySelector('[data-ap-error]').textContent=tip;
      else notify(tip);
      if(e.status===409){
        if(modal?.open)modal.addEventListener('close',()=>void load(),{once:true});
        else{busy=false;void load();}
      }
    }finally{
      controls.forEach(btn=>btn.disabled=false);
      busy=false;
      if(seq===serial&&valid()){paint();poll();}
    }
  }
  function formDialog(title,body,label,save,wide=false){
    const revision=s.revision,account=s.account;
    const dlg=dialog(title,`<form class="df ap-form">${body}<p role="alert" data-ap-error></p><footer><button class="df-btn primary">${label}</button></footer></form>`,{wide,guard:true});
    const form=dlg.querySelector('form');
    form.onsubmit=e=>{
      e.preventDefault();e.stopPropagation();
      if(!valid()||revision!==s.revision||account!==s.account){
        dlg.querySelector('[data-ap-error]').textContent='页面或账号已变化。请先复制要保留的内容，再打开最新稿件。';
        return;
      }
      if(!busy)save(new FormData(form),dlg);
    };
    return dlg;
  }
  function manual(r,suggestion){
      const v=r.id;
      const c=r.content;
      const field=(label,name,value,max)=>`<label>${label}<input name="${name}" required maxlength="${max}" value="${attr(value)}"></label>`;
      if(suggestion){
        const [lead,...rest]=suggestion.caption.split('\n\n');
        return formDialog('微调建议',`<p>调整标题和开头，保留其余正文、分镜和互动。提交后生成待审稿。</p>
          ${field('标题','title',suggestion.title,20)}
          <label>开头<textarea name="lead" rows="2" required maxlength="96">${esc(lead)}</textarea></label>
          ${rest.length?`<label>后续正文<textarea rows="6" readonly>${esc(rest.join('\n\n'))}</textarea></label>`:''}`,
          '制作这篇新版',(data,d)=>{
            const edit={...suggestion,title:data.get('title'),caption:[data.get('lead').trim(),...rest].join('\n\n')};
            return submit('run',{editId:v,edit},'正在制作微调后的版本，完成后请审阅。',d);
          },true);
      }
      formDialog('直接改稿',`<p>保存为新版本，按原格式制作。制作成功后旧版保留在创作记录中。不会调用模型、投稿或加入队列。</p>
        ${field('标题','title',c.title,20)}
        <label>正文<textarea name="caption" rows="4" required maxlength="1000">${esc(c.caption)}</textarea></label>
        ${field('开场','hook',c.hook,96)}
        ${c.beats.map((line,i)=>field('分镜 '+(i+1),'beat',line,32)).join('')}
        <label>结尾提问<textarea name="cta" rows="2" required maxlength="96">${esc(c.cta)}</textarea></label>
        ${field('标签（用空格分隔，最多 6 个）','tags',c.tags.join(' '),132)}`,
        '制作修订稿',(data,d)=>{
          const edit=Object.fromEntries(data);
          edit.beats=data.getAll('beat');delete edit.beat;
          edit.tags=edit.tags.split(/[\s,，#]+/).filter(Boolean);
          return submit('run',{editId:v,edit},'正在制作修订稿',d);
        },true);
  }
  async function showEditor(action,r){
    if(busy||!valid()||!ownRun(r)||!r.content||document.querySelector('dialog[open]'))return;
    const revision=s.revision,account=s.account;
    try{
      const {openEditorDesk,comparison}=await import('./editor-desk.js');
      if(!valid()||busy||document.querySelector('dialog[open]')||revision!==s.revision||account!==s.account)return;
      if(action==='refine'){
        if(r.status!=='review'||!r.editor)return;
        openEditorDesk({runs:s.runs,current:r,account,revision,signal:controller.signal,submit,notify,
          manual:(draft,edit)=>{
            if(revision!==s.revision||account!==s.account)return notify('稿件或账号已变化，请刷新后重试。');
            manual(draft,edit);
          }});
        return;
      }
      const prior=s.runs.find(x=>x.id===r.editedFrom&&ownRun(x)&&x.supersededBy===r.id&&x.content);
      if(!prior)return;
      const body=comparison(prior.content,r.content,'当前版本');
      const copyOnly=['hook','beats','cta','tags'].every(k=>JSON.stringify(r.content[k])===JSON.stringify(prior.content[k]));
      if(r.status!=='review'||!copyOnly){
        dialog('标题与正文对比',`<div class="df ec">${body}</div>`,{wide:true});return;
      }
      formDialog('对比上一版',`<div class="ec">${body}<p>恢复会按上一版内容制作一份新待审稿，保留两版记录，不会投稿。</p></div>`,'用上一版重新制作',(_,d)=>{
        const edit=Object.fromEntries(['title','caption','cta','hook','beats','tags'].map(k=>[k,prior.content[k]]));
        return submit('run',{editId:r.id,edit},'正在恢复上一版内容',d);
      },true);
    }catch(e){notify(e.message);}
  }
  function click(event) {
    const target=event.target.closest('[data-ap]'); if(!target)return;
    const {ap:a,value:v}=target.dataset;
    if(a==='refresh'){void load();return;}
    if(!s)return;
    if(a==='check-env'){void checkEnvironment();return;}
    const r=s.runs.find(row=>row.id===v);
    if(a.startsWith('gf-')){if(!busy)growthClick({action:a,value:v,s,formDialog,submit,dialog,notify});return;}
    if(a==='pane'||a==='open'){
      const switcher=target.closest('.ap-inbox');
      pane=a==='pane'?v:'today';
      if(a==='open')selectRun(v);
      paint();
      if(switcher)root.querySelector('.ap-inbox [aria-pressed="true"]')?.focus({preventScroll:true});
      else window.scrollTo(0,0);
      return;
    }
    if(a==='copy-post'&&ownRun(r)&&r.content){void copyPost(target,r.content);return;}
    if(a==='ding'){simulateDing();return;}
    if(a==='settings'){
      formDialog('创作策略',settings(s,env),'保存策略',(data,d)=>submit('configure',{...Object.fromEntries(data),topics:data.get('topics').split(/[，,\n]/).map(t=>t.trim()).filter(Boolean),refreshNews:data.has('refreshNews')},'已保存创作策略',d),true);return;
    }
    if(a==='preview'&&ownRun(r)&&r.content){
      const c=r.content;
      const dlg=dialog(c.title,`<div class="df ap-preview"><div><img src="${attr(r.posterUrl)}" alt="作品海报"><a href="${attr(r.posterUrl)}" download="${attr(c.title)}.png">下载海报</a></div>
        <div>${r.videoUrl?`<video controls playsinline preload="metadata" src="${attr(r.videoUrl)}"></video><a href="${attr(r.videoUrl)}" download="${attr(c.title)}.mp4">下载竖版视频</a>`:''}<p>${esc(c.caption)}</p><small>${esc(missingTopics(c).join(' '))}</small>
        <div class="ap-actions">${b('copy-post','复制发布文案','copy','',r.id)}</div></div></div>`,{wide:true});
      const copy=dlg.querySelector('[data-ap="copy-post"]');
      copy.onclick=()=>void copyPost(copy,c);
      return;
    }
    if(busy)return;
    if(a==='custom'){
      formDialog('指定本次选题','<label>选题<input name="subject" required maxlength="80" placeholder="一个值得分享的生活细节"></label><label>创作要求（可选）<textarea name="feedback" maxlength="500" rows="4"></textarea></label><p>只用于这一批，不改变每日策略。</p>','开始创作',(data,d)=>submit('run',Object.fromEntries(data),'已启动指定选题',d));return;
    }
    if(['run','topic','retry'].includes(a)){
      void submit('run',a==='topic'?{topicId:v}:a==='retry'?{retryId:v}:{},'已启动本地创作');return;
    }
    if(a==='enable'&&!confirm(`将为「${s.account}」每天 ${s.config.time} 自动生成一批本地稿件。今天已过设定时间时会补做一次。确认开启？`))return;
    if(a==='enable'||a==='pause'){void submit(a,{},a==='enable'?'每日创作已开启':'每日创作已暂停');return;}
    if(!ownRun(r))return;
    if(a==='shelve'||a==='restore'){
      void submit('review',{id:v,decision:a},a==='shelve'?'已暂存，可在创作记录中恢复。':'已恢复至待审');return;
    }
    if(a==='edit'&&r.status==='review'){manual(r);return;}
    if(a==='refine'||a==='compare'){void showEditor(a,r);return;}
    if(a==='cancel'){if(confirm('停止当前批次？已保存的记录会保留。'))void submit(a,{id:v},'已停止');return;}
    if(a==='accept'||a==='reject'||a==='reconcile'){
      const no=a==='reject';
      formDialog(no?'退回并记录意见':a==='accept'?'收至本地草稿':'核对并补齐本机草稿',`<b>${esc(r.content.title)}</b>
        <p>${no?'退回后可重新创作。本机模型会参考原稿和意见，离线规则只能更换模板。':(r.videoUrl?'写入图文工作台和视频发布计划，视频状态为待检查。':'写入图文工作台。')+'不会自动加入队列或投稿。'}</p>
        <label>${no?'修改要求':'审阅备注（可选）'}<textarea name="note" maxlength="500" rows="3" ${no?'required':''}></textarea></label>`,
        no?'确认退回':'确认收稿',(data,d)=>submit('review',{id:v,decision:a,note:data.get('note')},no?'已退回，保留原稿':'已保存本地草稿',d));return;
    }
    if(a==='queue'&&!r.handoffBlocked&&!r.queueStatus&&confirm('复制当前视频到抖音待审批队列？仍需在每日自动发布中另行审批。')){
      void submit('handoff',{id:v,action:'queue'},'已送至视频队列，等待审批');return;
    }
    if(a==='package'){
      const targets={douyin:'抖音',bilibili:'B 站',xiaohongshu:'小红书',weibo:'微博',zhihu:'知乎',instagram:'Instagram',facebook:'Facebook',youtube:'YouTube'};
      formDialog('准备多平台视频包',`<p>仅在本机准备视频、文案与清单，未授权任何平台发布。</p><div class="ap-grid">${Object.entries(targets).map(([id,name])=>`<label class="ap-checkbox"><input type="checkbox" name="platform" value="${id}" ${id==='douyin'?'checked':''}>${name}</label>`).join('')}</div>`,'准备本地发布包',(data,d)=>submit('handoff',{id:v,action:'package',platforms:data.getAll('platform')},'多平台素材包已就绪',d));
    }
  }
  root.onclick=click;
  void load();
  return ()=>{controller.abort();clearTimeout(timer);root.onclick=null;};
}

export function createAutopilot(options){
  let detach;
  return {
    render:()=>'<section id="ap-workspace" class="df"><div class="df-card df-empty" role="status">正在读取创作记录…</div></section>',
    mount(page,runId=''){detach?.();detach=mountDesk(options,page,runId);},
    unmount(){detach?.();detach=null;}
  };
}
