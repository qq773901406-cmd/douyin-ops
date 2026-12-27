import { esc, request, csv } from './workspace-ui.js';
import { icon } from './icons.js';
import { dayOf, postState, displayTime, formatCount, monthGrid, workSeries, fields, beijing, homeNeedsRefresh } from './editorial-model.js';
import { openEditor } from './post-editor.js';
import { dashboard, attentionPanel, calendarPanel } from './dashboard.js';
import { buildPulse } from './pulse-model.js';
import { playToday,decideToday,canCompare,updateFilmMeter } from './today-desk.js';

const tabs = {douyin:'图文作品',insights:'作品曲线',tools:'官方工具'};
const filters = {all:'全部',waiting:'待处理',planned:'已计划',published:'已发布'};
const symbol = (attr,label,name,active=false) => `<button class="df-icon${active?' chosen':''}" ${attr} aria-label="${label}" title="${label}">${icon(name,17)}</button>`;
const heading = (page, account, today=dayOf()) => page==='home'
  ? `<div class="df-top df-between pulse-heading">
    <div class="df-inline"><h1>今天</h1><time datetime="${today}">${today.slice(5).replace('-',' 月 ')} 日</time></div>
    <div class="df-inline">${symbol('data-refresh','刷新数据','refresh')}<button class="df-btn" data-phone-pair>${icon('live',16)}手机审稿</button></div>
  </div>`
  : `<div class="df-top df-between"><div class="df-inline">
  <h1>${page==='tools'?'抖音官方工具':tabs[page]}</h1>
  <span class="df-account">${icon('user',14)}${esc(account)}</span></div>
  <div class="df-inline">${page==='tools'?'':symbol('data-refresh','刷新数据','refresh')}
  ${page==='douyin'?`<button class="df-btn" data-go="insights">作品曲线</button><button class="df-btn primary" data-create>${icon('plus',17)}新建图文</button>`:''}
  ${page==='insights'?'<button class="df-btn" data-go="advisor" data-section="reviews">作品复盘</button>':''}
  </div></div>`;

function galleryCards(posts,filter,search,list) {
  const visible = posts.filter(p=>(filter==='all'||postState(p)[0]===filter) && [p.title,p.caption,p.account].some(s=>s?.toLowerCase().includes(search.trim().toLowerCase())));
  if(!visible.length) return `<div class="df-empty df-card">${icon('image',32)}<b>${posts.length?'没有符合条件的图文':'从第一张图片开始'}</b>${posts.length?'<button class="df-btn" data-filter="all" data-reset-filters>清除筛选</button>':'<button class="df-btn" data-create>选择图片，创建图文</button>'}</div>`;
  return `<div class="df-gallery ${list?'as-list':''}">${visible.map(p=>{
    const [,label,tone] = postState(p);
    const when=p.status==='published'?p.verifiedAt:p.proposedAt;
    const date=when?displayTime(when).slice(5).replace('-','/'):'';
    const timeLabel = p.status==='published'?'核实于 ':p.reschedulingRequired?'原计划 ':p.status==='scheduled'?'定时 ':'计划 ';
    const status = `<span class="df-tag ${tone}">${label}</span>`;
    return `<button class="df-post df-card" data-post="${esc(p.key)}">
      <span class="df-cover">${p.imageAvailable?`<img src="${esc(p.coverUrl)}" loading="lazy" alt="">`:icon('image',36)}</span>
      <span class="df-info"><span class="df-between"><strong>${esc(p.title)}</strong>${icon(p.editable?'edit':'right',16)}</span>
      <span class="df-date" title="${when?timeLabel+displayTime(when):''}">${icon('automation',14)}${when?timeLabel+date:'暂未安排时间'}</span>
      <span class="df-post-meta">${status}${p.metrics?`<span title="浏览量">${icon('eye',15)}${formatCount(p.metrics.views)}</span><span title="点赞">${icon('heart',14)}${formatCount(p.metrics.likes)}</span>`:`<span>${p.modified?'已编辑':p.aiGenerated?'AI 生成':p.editable?'本地稿件':'核对回执'}</span>`}</span>
      </span></button>`;
  }).join('')}</div>`;
}

function calendar(posts,selected) {
  const today=dayOf(), grouped = new Map();
  for(const p of posts) {
    const date = dayOf(p.status==='published'?p.verifiedAt:p.proposedAt);
    if(!grouped.has(date))grouped.set(date,[]);
    grouped.get(date).push(p);
  }
  const onDay = grouped.get(selected)||[];
  const canAdd = selected+'T20:00'>beijing();
  return `<section class="df-card df-month">
    <div class="df-between"><h2>图文日历</h2><button class="df-link" data-date="${today}">今天</button></div>
    <div class="df-between df-month-title"><b>${selected.slice(0,4)} 年 ${+selected.slice(5,7)} 月</b>
      <div class="df-inline">${symbol('data-month="-1"','上个月','left')}${symbol('data-month="1"','下个月','right')}</div></div>
    <div class="df-dates">${[...'一二三四五六日'].map(d=>`<span>${d}</span>`).join('')}
    ${monthGrid(selected).map(d=>d?`<button data-date="${d}" aria-label="${d}，${grouped.get(d)?.length||0} 条" aria-pressed="${d===selected}" class="${d===today?'today':''}">${+d.slice(-2)}
      <span>${(grouped.get(d)||[]).slice(0,3).map(p=>`<i class="${postState(p)[2]}"></i>`).join('')}</span></button>`:'<span></span>').join('')}</div>
    <div class="df-legend"><span><i class="amber"></i>待处理</span><span><i class="red"></i>受阻</span><span><i class="blue"></i>计划</span><span><i class="green"></i>已核实</span></div>
    <div class="df-day"><b>${+selected.slice(5,7)} 月 ${+selected.slice(-2)} 日</b>
      ${onDay.length?onDay.map(p=>`<button data-post="${esc(p.key)}">${esc(p.title)}<small>${postState(p)[1]}</small></button>`).join(''):'<p>当天没有图文记录</p>'}
      ${canAdd?`<button class="df-btn" data-create="${selected}">${icon('plus',15)}安排这一天</button>`:''}</div>
  </section>`;
}

function gallery(ui,posts,automation) {
  const enabled=automation?.config?.enabled;
  const count=k=>k==='all'?posts.length:posts.filter(p=>postState(p)[0]===k).length;
  return `<div class="df-split"><div class="df-main">
    <div class="df-filterbar df-between"><div class="df-filters">${Object.entries(filters).map(([k,v])=>`<button data-filter="${k}" aria-pressed="${ui.filter===k}">${v} <small>${count(k)}</small></button>`).join('')}</div>
      <div class="df-inline"><label class="df-query">${icon('search',16)}<input type="search" data-query placeholder="搜索图文" aria-label="搜索标题、正文和账号" value="${esc(ui.search)}"></label>
      <div class="df-switch">${symbol('data-layout="grid"','网格视图','home',!ui.list)}${symbol('data-layout="list"','列表视图','list',ui.list)}</div></div>
    </div>
    <div data-results>${galleryCards(posts,ui.filter,ui.search,ui.list)}</div>
    <div class="df-note">${icon('shield',16)}<span>图文计划保存在本机，到点不会自动投稿。打开作品可复制文案或导出素材包。</span></div>
  </div><aside><div data-calendar>${calendar(posts,ui.date)}</div>
    <button class="df-card df-auto df-between" data-go="automation"><span class="df-inline">${icon('automation',20)}<span><b>视频自动发布</b><small>${enabled===false?'未启用':enabled===true?'已启用 · 查看队列':'查看调度状态'}</small></span></span>${icon('right',17)}</button>
  </aside></div>`;
}

function chart(work) {
  const data=work.history;
  if(data.length<2) return `<div class="df-empty">${icon('tracking',26)}<b>${data.length?'仅有一次播放记录':'暂无带日期的播放记录'}</b>有两次以上观测后，可在这里查看趋势。</div>`;
  const first=data[0],last=data.at(-1);
  const max=Math.max(1,...data.map(d=>d.value)), step=Math.ceil(max/4);
  const x=t=>55+((Date.parse(t)-Date.parse(first.at))/(Date.parse(last.at)-Date.parse(first.at)))*642;
  const y=v=>184-v*40/step;
  const path=data.map(({at,value},i)=>(i?'L':'M')+x(at)+' '+y(value)).join(' ');
  return `<svg class="df-chart" viewBox="0 0 740 226" role="img" aria-label="播放从 ${first.value} 到 ${last.value}，共 ${data.length} 次采集">
    <defs><linearGradient id="df-fill" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#48ad7b" stop-opacity=".28"/><stop offset="1" stop-color="#48ad7b" stop-opacity=".01"/></linearGradient></defs>
    ${Array.from({length:5},(_,i)=>`<path d="M55 ${y(i*step)}h642" stroke="#e6ebe6" stroke-dasharray="4 4"/><text x="43" y="${y(i*step)+4}" text-anchor="end">${i*step}</text>`).join('')}
    <path d="${path}V184H55Z" fill="url(#df-fill)"/><path d="${path}" fill="none" stroke="#197250" stroke-width="3" stroke-linejoin="round"/>
    ${data.map(({at,value})=>`<circle cx="${x(at)}" cy="${y(value)}" r="4.5" stroke-width="2.5" stroke="#197250" fill="white"><title>${displayTime(at)} · ${value}</title></circle>`).join('')}
    <text x="55" y="211">${displayTime(first.at)}</text><text x="697" y="211" text-anchor="end">${displayTime(last.at)}</text></svg>
    <details><summary>查看 ${data.length} 次观测明细</summary>${[...data].reverse().map(d=>`<div class="df-between"><span>${displayTime(d.at)}</span><b>${formatCount(d.value)}</b></div>`).join('')}</details>`;
}
function insights(ui,works) {
  if(!works.length) return '<div class="df-card df-empty"><b>还没有可复盘的作品数据</b><button class="df-btn primary" data-go="tracking">添加效果记录</button></div>';
  const selected = works.find(w=>w.id===ui.selected)||works[0];
  return `<div class="df-between df-summary"><div>共 <b>${works.length}</b> 部作品 · 按各指标最近一次记录展示，非实时数据</div>
    <div class="df-inline"><button class="df-btn" data-go="tracking">效果追踪${icon('arrow',15)}</button><button class="df-btn" data-csv>${icon('download',15)}导出 CSV</button></div></div>
    <div class="df-analytics">
      <section class="df-card df-rank"><h2>作品排行 <small>按播放 / 浏览</small></h2>
        ${works.map((w,i)=>`<button data-series="${i}" aria-pressed="${w===selected}"><span>${String(i+1).padStart(2,'0')}</span><span>${esc(w.title||'未命名作品')}<small>${dayOf(w.at)||'未记录日期'}</small></span><b>${formatCount(w.views)}</b></button>`).join('')}
      </section>
      <section class="df-card df-detail"><div class="df-between"><h2>${esc(selected.title||'未命名作品')}</h2>${selected.postKey?`<button class="df-link" data-post="${esc(selected.postKey)}">查看图文 ${icon('right',14)}</button>`:''}</div>
        <p>最近采集于 ${displayTime(selected.at)} · 北京时间</p>
        <div class="df-readouts">${Object.entries(fields).map(([k,label])=>`<div title="${selected.data[k]?displayTime([...selected.data[k].keys()].sort().at(-1)):'未采集'}">${label}<strong>${formatCount(selected[k])}</strong></div>`).join('')}</div>
        <h3>播放 / 浏览趋势</h3>${chart(selected)}
      </section>
    </div>`;
}

// The supervisor may still be serving the previous API after a frontend
// update. Only a missing route needs the legacy reads. A damaged panel or a
// timeout must not trigger a burst of duplicate requests.
export function editorialReads(page,read) {
  if(page!=='home')return [read('original-posts'),page==='insights'?null:read('automation'),null,null,null,null];
  const overview=read('autopilot/overview').catch(error=>{
    if(error.status===404)return null;
    throw error;
  });
  const panel=(key,path)=>overview.then(data=>{
    if(data===null)return read(path);
    if(!data?.ok||!data[key]?.ok)throw new Error('部分首页数据暂时无法读取。');
    return data[key];
  });
  return [panel('posts','original-posts'),panel('automation','automation'),
    read('daily-production',{'X-Doufeng-Daily-View':'desk'}),read('operations',{'X-Doufeng-Operations-View':'desk'}),
    panel('home','autopilot/home'),panel('today','autopilot/today')];
}

export function createEditorial({getState,notify,refreshWorkspace,studioRows}) {
  const ui={filter:'all',search:'',list:false,date:dayOf(),dayIndex:0,reviewPage:1,agendaPage:1,expanded:false,bucket:'all'};
  let host, page, controller, snapshot, automation, production, operations, works, autopilot, pulse, today, timer;
  let scheduleCheckedAt = 0;
  const query = selector=>host.querySelector(selector);
  const start = current=>`<section class="df" id="df-workspace">${heading(current,getState().account)}${current==='tools'?'':'<div data-body><div class="df-empty" role="status">正在读取本地记录…</div></div>'}</section>`;
  // Retain transient UI state only within this account. Always render the
  // current server-provided actions, even when the same draft stays selected.
  function rememberDesk() {
    if(page!=='home'||!autopilot||autopilot.account!==getState().account)return;
    const account=autopilot.account,day=autopilot.scheduler?.today;
    const id=query('[data-current]')?.dataset.current;
    const open=['[data-day-plan]','[data-day-inbox]','[data-studio-list]'].filter(k=>query(k)?.open);
    const field=query('[name=instruction]');
    const instruction=field?.value,editing=field&&field===document.activeElement;
    const selection=editing&&[field.selectionStart,field.selectionEnd];
    const report=query('.td-report')?.open,previous=query('.td-report details')?.open;
    const expanded=query('[data-today=more]')?.getAttribute('aria-expanded')==='true';
    const player=query('[data-player] video');
    const focus=query('.td-stage :focus')?.dataset.today;
    const agenda=query('[data-day-inbox] :focus');
    const selected=agenda?.matches('[data-bucket-tab]')?'[data-bucket-tab][aria-pressed="true"]':
      agenda?.matches('[data-day-index]')?'.pulse-day[aria-selected="true"]':
      agenda?.matches('[data-expand]')?'[data-expand]':'';
    return ()=>{
      if(getState().account!==account||autopilot?.account!==account)return;
      for(const k of open){const fold=query(k);if(fold)fold.open=true;}
      if(selected)query(selected)?.focus({preventScroll:true});
      const next=query('[name=instruction]');
      if(next&&instruction!==undefined){
        next.value=instruction;
        if(editing){next.focus({preventScroll:true});next.setSelectionRange(...selection);}
      }
      if(!id||query('[data-current]')?.dataset.current!==id||day!==autopilot.scheduler?.today)return;
      if(report&&query('.td-report'))query('.td-report').open=true;
      if(previous&&query('.td-report details'))query('.td-report details').open=true;
      if(expanded)query('[data-today=more]')?.click();
      if(player&&!player.error&&today?.choices?.some(r=>r.id===id&&r.video))
        query('[data-player]')?.replaceChildren(player);
      if(['watch','more','revise','draft','queue'].includes(focus))query('[data-today='+focus+']')?.focus({preventScroll:true});
    };
  }
  function paint(restore) {
    if (!host?.isConnected || !query('[data-body]')) return;
    const state=getState(),records=snapshot?.posts||[];
    // Local drafts are append-only in the store. Keep the newest additions within reach.
    const posts=page==='home'?records:[...records.filter(p=>p.key.startsWith('local_')).reverse(),...records.filter(p=>!p.key.startsWith('local_'))];
    const notes=snapshot?.warnings||[];
    const warning=!snapshot&&page!=='home'?'<div class="df-note df-alert" role="alert">图文记录读取失败，请检查本地服务后刷新。</div>':notes.map(n=>`<div class="df-note df-alert">${esc(n)}</div>`).join('');
    let content='';
    if (page==='home') {
      const date=autopilot?.scheduler?.today||dayOf(),label=query('.pulse-heading time');
      if(label&&date!==label.dateTime){
        label.dateTime=date;
        label.textContent=date.slice(5).replace('-',' 月 ')+' 日';
        ui.dayIndex=0;ui.agendaPage=1;
      }
      const since=autopilot?.reviewSince ?? (automation?.config?.reviewWorkspace===state.account?automation?.config?.reviewSince:'');
      pulse=buildPulse({state,since,posts:snapshot?.posts,automation,production,operations,autopilot});
      content=dashboard({pulse,automation,production,studio:studioRows?.(),autopilot:pulse.available.autopilot?autopilot:null,
        dayIndex:ui.dayIndex,reviewPage:ui.reviewPage,agendaPage:ui.agendaPage,expanded:ui.expanded,bucket:ui.bucket,today,selected:ui.pick});
    } else if (page==='douyin') {
      if(snapshot) content=gallery(ui,posts,automation);
    } else {
      works=workSeries(state.metrics,posts,state.drafts);
      content=insights(ui,works);
    }
    query('[data-body]').innerHTML=warning+content;
    restore?.();
  }
  function unmount() {clearTimeout(timer);controller?.abort();host=null;}
  const reading=()=>document.hidden||ui.saving||query('form:focus-within,form[data-busy]')||
    query('video:not([hidden])')?.paused===false||document.querySelector('dialog[open]');
  function watch(signal){
    clearTimeout(timer);
    if(signal.aborted||page!=='home'||!host?.isConnected)return;
    const active=autopilot?.runs?.some(r=>r.status==='running'||r.status==='delivering');
    const changed=today&&today.revision!==autopilot?.revision;
    timer=setTimeout(async()=>{
      if(signal.aborted||!host?.isConnected)return;
      if(reading())return watch(signal);
      try{
        const now=Date.now(),headers={};
        // Rendering can tick every 2.3s. Local schedules need only their normal
        // minute check, or an earlier refresh at a visible schedule boundary.
        const check=now<scheduleCheckedAt||now-scheduleCheckedAt>=60000||now>=pulse?.nextChangeAt;
        if(check&&production?.deskRevision)headers['X-Doufeng-Desk-Daily']=production.deskRevision;
        if(check&&operations?.deskRevision)headers['X-Doufeng-Desk-Tasks']=operations.deskRevision;
        const home=await request('/api/autopilot/home',{headers,signal:AbortSignal.any([signal,AbortSignal.timeout(12000)])});
        if(signal.aborted)return;
        if(reading())return watch(signal);
        if(homeNeedsRefresh(autopilot,home,today,automation)||pulse?.complete===false)
          return void load(true,true);
        if(check)scheduleCheckedAt=now;
        if(home.schedules||Date.now()>=pulse?.nextChangeAt||Date.now()<Date.parse(pulse?.asOf)){
          const restore=rememberDesk();
          if(Object.hasOwn(home.schedules||{},'production'))production=home.schedules.production;
          if(Object.hasOwn(home.schedules||{},'operations'))operations=home.schedules.operations;
          paint(restore);
        }
        if(home.account===autopilot?.account)updateFilmMeter(host,home.runs);
      }catch{}
      watch(signal);
    },active||changed?2300:60000);
  }
  async function load(refresh=false,silent=false) {
    if(ui.saving&&page==='home')return;
    clearTimeout(timer);
    controller?.abort();
    controller=new AbortController();
    const {signal}=controller;
    const read=(path,headers)=>request('/api/'+path,{headers,signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])});
    const button=query('[data-refresh]');
    if(button) button.disabled=true;
    ui.loading=true;
    try {
      const responses=await Promise.allSettled([...editorialReads(page,read),refresh?refreshWorkspace():null]);
      if(signal.aborted) return;
      const restore=refresh?rememberDesk():null;
      [snapshot,automation,production,operations,autopilot,today]=responses.map(r=>r.status==='fulfilled'?r.value:null);
      scheduleCheckedAt=Date.now();
      if(today&&(!today.ok||today.account!==autopilot?.account||today.account!==getState().account))today=null;
      paint(restore);
      watch(signal);
      if(refresh&&!silent) notify(responses.some(r=>r.status==='rejected')?'部分数据未能更新，请检查本地服务':'已重新读取本地记录');
    } catch(e) {
      if(!signal.aborted) { console.error(e);query('[data-body]').innerHTML='<div class="df-alert">暂时无法显示，请刷新重试。</div>'; }
    } finally {if(!signal.aborted){ui.loading=false;if(button)button.disabled=false;}}
  }
  async function onToday(button){
    const {signal}=controller;
    if(ui.saving||signal.aborted||!today)return;
    const action=button.dataset.today;
    if(action==='more'){
      const open=button.getAttribute('aria-expanded')!=='true';
      query('.td-caption').dataset.short=String(!open);
      button.setAttribute('aria-expanded',String(open));
      button.textContent=open?'收起文案':'展开完整文案';
      return;
    }
    if(action==='alerts'){
      const section=query('[data-day-inbox]');
      section.open=true;
      section.querySelector('[data-bucket="blocked"]')?.click();
      return;
    }
    if(ui.loading)return;
    if(action==='pick'){
      ui.pick=button.dataset.pick;
      paint(rememberDesk());
      query('[data-pick][aria-pressed=true]')?.focus({preventScroll:true});
      return;
    }
    const compare=action==='compare';
    const row=compare?(canCompare(autopilot,today)&&{id:today.comparisonFor}):today.choices.find(r=>r.id===query('[data-current]')?.dataset.current);
    if(!row||getState().account!==today.account||today.revision!==autopilot.revision)return void load(true,true);
    if(action==='watch')return playToday(host,row,signal);
    if(!['revise','queue','draft','compare'].includes(action))return;
    const status=query('[data-today-status]')||button;
    const refresh=query('[data-refresh]');
    ui.saving=true;
    clearTimeout(timer);
    const controls=[...host.querySelectorAll('.td-stage button:not(:disabled),[data-today=compare]:not(:disabled),[data-refresh]:not(:disabled)')];
    controls.forEach(b=>b.disabled=true);
    status.textContent=compare?'正在准备双画面实机番外…':action==='revise'?'正在根据预审建议改写标题和文案，原版会保留…':'正在核对原稿和成片，请稍候…';
    let reload=false;
    try{
      const result=await decideToday(today,row,action,signal);
      if(signal.aborted)return;
      ui.pick=['creating','revising'].includes(result.stage)?result.id:'';
      notify(result.message||(result.method==='rules'?'已用本地规则改稿，正在制作新版。':'正在制作新版本，完成后自动显示。'));
      reload=true;
    }catch(e){
      if(signal.aborted)return;
      const unknown=!e.status;
      const message=unknown?'未收到处理结果，请刷新并核对原记录，切勿重复提交。':e.message;
      status.textContent=message;
      notify(message);
      if(unknown||e.status===409){
        if(refresh)refresh.disabled=false;
        watch(signal);
        return;
      }
    }finally{
      if(!signal.aborted){
        ui.saving=false;
        if(reload)void load(true,true);
        else if(!refresh||refresh.disabled){controls.forEach(b=>b.disabled=false);watch(signal);}
      }
    }
  }
  function edit(record,key,date) {
    const post=key?record.posts.find(p=>p.key===key):null;
    if(key && !post) {notify('这篇图文已变更，请刷新');return;}
    openEditor({snapshot:record,post,account:getState().account,date,onSaved:(next,message)=>{
      snapshot=next;
      if(next.createdKey){ui.search='';ui.filter='all';}
      const saved=next.posts.find(p=>p.key===(next.createdKey||key));
      if(saved?.proposedAt) ui.date=dayOf(saved.proposedAt);
      notify(message);
      if(host?.isConnected && page!=='tools') paint();
    }});
  }
  function changeDeskPage(section, number) {
    if (page !== 'home' || !pulse || !Number.isSafeInteger(number) || number < 1) return;
    const review = section === 'review';
    if (!review && section !== 'agenda') return;
    ui[review ? 'reviewPage' : 'agendaPage'] = number;
    const selector = review ? '.pulse-review' : '.pulse-calendar';
    query(selector).outerHTML = review ? attentionPanel(pulse,ui.expanded,ui.bucket,number)
      : calendarPanel(pulse,ui.dayIndex,number);
    const panel = query(selector);
    panel.querySelector(review ? '.pulse-attention' : '.pulse-agenda-row')?.focus({preventScroll:true});
    panel.scrollIntoView({block:'start'});
  }
  async function onClick(event) {
    const button=event.target.closest('button');
    if(!button) return;
    const d=button.dataset;
    if(page==='home'&&d.today)return onToday(button);
    if('refresh' in d) return load(true);
    if(d.pulsePage)return changeDeskPage(d.pulseTarget,Number(d.pulsePage));
    if(page==='home' && (d.bucket || 'expand' in d)){
      ui.reviewPage=1;
      if(d.bucket){ui.bucket=d.bucket;ui.expanded=false;}
      else ui.expanded=!ui.expanded;
      query('.pulse-review').outerHTML=attentionPanel(pulse,ui.expanded,ui.bucket);
      query(d.bucket?'[data-bucket-tab][aria-pressed="true"]':'[data-expand]')?.focus({preventScroll:true});
      if(d.bucket||!ui.expanded)query('.pulse-review').scrollIntoView({block:'nearest'});
      return;
    }
    if(page==='home' && 'dayIndex' in d){
      ui.dayIndex=+d.dayIndex;ui.agendaPage=1;
      query('.pulse-calendar').outerHTML=calendarPanel(pulse,ui.dayIndex);
      query('.pulse-day[aria-selected="true"]')?.focus({preventScroll:true});
      query('.pulse-calendar').scrollIntoView({block:'nearest'});
      return;
    }
    if('post' in d || 'create' in d) {
      const origin=host;
      button.disabled=true;
      try {
        const data=page==='tools'||!snapshot?await request('/api/original-posts'):snapshot;
        if(host===origin && origin.isConnected) edit(data,d.post,d.create);
      } catch(e) {notify(e.message);} finally {button.disabled=false;}
      return;
    }
    if(d.month || d.date) {
      ui.date=d.date || monthGrid(ui.date,+d.month).find(Boolean);
      query('[data-calendar]').innerHTML=calendar(snapshot.posts,ui.date);
      return;
    }
    if('csv' in d) {
      csv([['作品','最近采集（北京时间）',...Object.values(fields)],...works.map(w=>[w.title,displayTime(w.at),...Object.keys(fields).map(k=>w[k])])],'豆蜂作品复盘-'+dayOf()+'.csv');
      return;
    }
    if('series' in d) ui.selected=works[+d.series].id;
    else if(d.filter){ui.filter=d.filter;if('resetFilters' in d)ui.search='';}
    else if(d.layout)ui.list=d.layout==='list';
    else return;
    paint();
  }
  function mount(current) {
    host=document.getElementById('df-workspace');
    if(!host) return;
    page=current;
    if(page==='home'){ui.bucket='all';ui.expanded=false;ui.dayIndex=0;ui.agendaPage=1;ui.reviewPage=1;ui.pick='';ui.saving=false;}
    snapshot=null;
    host.onclick=onClick;
    host.onchange=e=>{
      const target=e.target.dataset.pulseJump;
      if(target)changeDeskPage(target,Number(e.target.value));
    };
    host.onfocusin=e=>{if(e.target.name==='instruction'&&e.target.value==='帮我安排明天的内容')e.target.select();};
    host.oninput=e=>{
      if(!e.target.matches('[data-query]'))return;
      ui.search=e.target.value;
      query('[data-results]').innerHTML=galleryCards(snapshot.posts,ui.filter,ui.search,ui.list);
    };
    if(page!=='tools') void load();
  }
  return {start,mount,unmount,edit,refreshHome:()=>{
    if(page==='home'&&host?.isConnected&&!ui.saving&&!ui.loading)void load(true,true);
  }};
}
