import { esc } from './workspace-ui.js';
import { resumePanel } from './studio-resume.js';
import { icon } from './icons.js';
import { quickPlan } from './advisor.js';
import { publicationState, seriesHandoff, creationState } from './editorial-model.js';
import { todayPanel, canCompare, filmMeter } from './today-desk.js';
import { navNames as pageLabels } from './workspace-navigation.js';

const list = value => Array.isArray(value) ? value : [];
const kindLabels = { review: '待审阅', uncertain: '待核实', overdue: '待重排', blocked: '需处理', paused: '已暂停', 'missing-media': '缺少素材', 'platform-check': '核对平台', 'task-action': '任务待处理', 'task-schedule': '检查排期', readiness: '检查环境', scheduler: '检查调度', unavailable: '暂未读取' };
const typeLabels = { 'local-plan': '本地拟排期', 'local-queue': '本地审批队列', platform: '平台排期', production: '生产计划', operation: '运营任务' };
const page = value => typeof value==='string' && Object.hasOwn(pageLabels,value) ? value : 'publish';
const validTime = value => typeof value === 'string' && value && Number.isFinite(Date.parse(value));
const beijingClock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12:false });
const clock = value => validTime(value) ? beijingClock.format(new Date(value)) : '待定';
const tone = status => ['uncertain', 'submitting'].includes(status) ? 'red' : ['blocked', 'overdue', 'paused', 'upload-blocked'].includes(status) ? 'amber' : status === 'platform-scheduled' ? 'blue' : status === 'published' ? 'green' : '';
const nav = row => row.page==='autopilot'&&row.runId?`data-go="autopilot" data-run="${esc(row.runId)}"`
  : row.page==='production'&&row.productionId?`data-go="production" data-record="${esc(row.productionId)}"`
  : row.page==='automation'&&row.automationId?`data-go="automation" data-record="${esc(row.automationId)}"${row.previewRevision?` data-preview-revision="${esc(row.previewRevision)}"`:''}`
  : row.page==='operations'&&row.taskId?`data-go="operations" data-record="${esc(row.taskId)}"`
  : row.page === 'douyin' && row.postKey ? `data-post="${esc(row.postKey)}"`
  : row.page === 'video' && row.videoId ? `data-open-video="${esc(row.videoId)}"`
    : row.page === 'publish' && row.draftId ? `data-plan="edit" data-id="${esc(row.draftId)}"` : `data-go="${page(row.page)}"`;

const garden = `<svg class="pulse-garden" viewBox="0 0 150 104" fill="none" aria-hidden="true"><ellipse cx="76" cy="91" rx="54" ry="6" fill="#e8eee1"/><rect x="34" y="21" width="67" height="68" rx="10" fill="#fff" stroke="#d5dfd2"/><rect x="44" y="32" width="47" height="25" rx="5" fill="#eaf0df"/><path d="m48 50 12-10 10 8 8-6 10 10" stroke="#86a979" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M45 67h32M45 74h23" stroke="#ccd9c6" stroke-width="3" stroke-linecap="round"/><path d="M107 87V43" stroke="#597e57" stroke-width="2.5" stroke-linecap="round"/><path d="M108 65c-17-1-21-13-18-22 14 1 21 9 18 22Z" fill="#c5dba8"/><path d="M108 54c17-3 21-16 17-25-13 4-19 12-17 25Z" fill="#8cab70"/><path d="m96 90 3-18h18l3 18" fill="#f0deba"/><circle cx="29" cy="29" r="5" fill="#e7c677"/><path d="m120 13 2 4 4 2-4 2-2 4-2-4-4-2 4-2 2-4Z" fill="#c6d7b2"/></svg>`;

export function nextAction(ap, handoff){
  if(!ap)return null;
  const runs=list(ap.runs).filter(r=>r?.id&&!r.accountChanged),c=ap.coast;
  const review=runs.filter(r=>r.status==='review');
  const active=runs.find(r=>['running','delivering'].includes(r.status));
  const target=(r,label,detail)=>({title:r.title,label,detail,page:'autopilot',runId:r.id,poster:r.poster});
  const unknown=runs.find(r=>r.status==='uncertain');
  if(unknown)return target(unknown,'核对收稿','本地收稿中断，先核对草稿再继续。');
  if(active)return target(active,'查看进度',active.status==='delivering'?'正在保存本地稿件。':'正在制作成品，完成后会进入待审列表。');
  if(ap.issue)return target(ap.issue,'检查原因','最近一次创作未完成，请先检查失败原因。');
  if(c){
    const r=runs.find(x=>x.id===c.runId);
    if(c.stage==='review'&&r)return target(r,'审阅第 '+c.episode+' 集',c.kind==='收官'?'先核对最终组合，收稿后本季结束。':'本集选'+c.kind+'。'+(r.editorHint||'先看成片并收稿，实际发布后再绑定投票。'));
    if(c.stage==='bind'&&handoff===null)return {title:ap.series||'当前连载',label:'核对进度',page:'growth',detail:'暂未核对到本集的发布记录，确认公开后再开始计票。'};
    if(c.stage==='bind')return handoff||{title:r?.title||ap.series,label:'绑定作品',page:'growth',acceptedId:r?.id,detail:'本集已收至本地。可在原稿查看送审状态，实际发布后再选择作品计票。'};
    if(c.stage==='voting')return handoff||{title:c.question,label:'查看投票',page:'growth',detail:'请在连载页核对当前账号和计票状态。'};
    if(c.stage==='shelved')return {title:ap.series,page:'autopilot',runId:c.runId,label:'查看暂存稿',detail:'本集已暂存，恢复待审后可继续连载。'};
    if(c.stage==='ready'&&review.length<3)return {title:'落日海岸 · 第 '+c.episode+' 集',page:'growth',label:'查看本集',detail:'已具备制作条件，查看本集安排。'};
  }
  if(review.length){
    const next=review.find(r=>r.editorHint)||review[0];
    return target(next,'审阅稿件',(review.length>=3?'待审稿已满。':'')+(next.editorHint||'核对画面、标题和正文，确认后收至本地。'));
  }
  if(c?.stage==='finished')return {title:ap.series,page:'growth',label:'复盘本季',detail:'本季已收官，查看投票结果和作品吸粉表现。'};
  if(ap.enabled||ap.series)return {title:ap.series||'每日创作计划',page:'autopilot',label:'查看计划',detail:ap.scheduler?.reason||'查看本机创作进度和可用选题。'};
  return null;
}
function focusPanel(ap,publication,handoff,today){
  if(!ap)return `<div class="pulse-muted">${esc(publication)}</div>`;
  const item=nextAction(ap,handoff)||{title:'准备下一篇内容',label:'开始创作',page:'autopilot',detail:'选择一个题材，制作第一版待审稿。'};
  const week=ap.week,net=week?.net;
  const validCover=item.poster&&/^[a-f\d-]{36}$/.test(item.runId);
  const plan=creationState(ap,{daily:ap.enabled,time:ap.time,day:ap.scheduler?.today});
  return `<section class="pulse-focus" aria-label="当前创作">
    ${validCover?`<button type="button" class="pulse-focus-art" ${nav(item)} aria-label="审阅${esc(item.title)}"><img src="/api/autopilot/media/${item.runId}/poster" alt="" decoding="async"></button>`:''}
    <div class="pulse-focus-body">
      <div class="pulse-focus-meta"><strong>当前重点</strong><span>${esc(plan)}</span><span>${esc(publication)}</span></div>
      <h2>${esc(item.title)}</h2><p>${esc(item.detail)}</p>
      ${filmMeter(list(ap.runs).find(r=>r.id===item.runId))}
      <div class="pulse-focus-actions"><button type="button" ${nav(item)}>${esc(item.label)} ${icon('arrow',16)}</button>
      ${canCompare(ap,today)?`<button type="button" data-today="compare" title="只制作本机待审稿">${icon('plus',15)} 制作对比番外</button>`:''}
      ${item.page!=='growth'&&ap.coast?`<button type="button" data-go="growth">查看连载 ${icon('right',14)}</button>`:''}
      ${item.acceptedId?`<button type="button" data-go="autopilot" data-run="${esc(item.acceptedId)}">查看原稿 ${icon('right',14)}</button>`:''}</div>
    </div>
    <button type="button" class="pulse-weekly" data-go="growth" data-section="account">
      <span>七日净增粉丝 ${icon('growth',18)}</span><b>${Number.isFinite(net)?(net>0?'+':'')+net.toLocaleString('zh-CN'):'—'}</b>
      <small>${week?`截至 ${esc(week.end)} · 主页访问 ${esc(week.visits??'—')}`:'记录首周数据'}</small>
    </button>
  </section>`;
}
const deskPageSize = 12;
function deskPage(items, requested, section) {
  const pages = Math.ceil(items.length / deskPageSize);
  if (pages < 2) return { items, navigation: '' };
  const page = Number.isSafeInteger(requested) ? Math.min(pages, Math.max(1, requested)) : 1;
  const start = (page - 1) * deskPageSize, label = section === 'review' ? '待办' : '当日排期';
  const action = (step, title) => `<button type="button" class="pulse-text-button" data-pulse-page="${page+step}" data-pulse-target="${section}" aria-label="${label}${title}" ${page+step<1||page+step>pages?'disabled':''}>${title}</button>`;
  // Native page choices also work with a phone's page picker.
  const options = Array.from({ length:pages }, (_, i) =>
    `<option value="${i+1}"${page===i+1?' selected':''}>${i+1} / ${pages} 页</option>`).join('');
  return {
    items: items.slice(start, start + deskPageSize),
    navigation: `<nav class="pulse-pages" aria-label="${label}翻页">${action(-1,'上一页')}<select data-pulse-jump="${section}" aria-label="${label}页码">${options}</select>${action(1,'下一页')}</nav>`
  };
}

function calendarSource(item) {
  if (item.productionId && item.kind === 'production')
    return item.status === 'uncertain' ? '生产回执' : '每日生产';
  if (item.status === 'published') return item.kind === 'draft' || item.kind === 'video' ? '发布记录' : '平台发布';
  if (item.status === 'submitted') return '投稿记录';
  return typeLabels[item.scheduleType] || '计划记录';
}

export function attentionPanel(pulse, expanded, bucket, reviewPage = 1) {
  const items=list(pulse.attention);
  const groups={all:items,review:items.filter(r=>r.kind==='review'),blocked:items.filter(r=>r.kind!=='review')};
  const names={all:'全部',review:'待审',blocked:'需处理'};
  const all = Object.hasOwn(groups, bucket) ? groups[bucket] : items, count = all.length;
  const { items:visible, navigation } = deskPage(expanded ? all : all.slice(0,4),reviewPage,'review');
  const aiCount=groups.review.filter(r=>r.page==='autopilot').length;
  const verify=groups.blocked.filter(r=>['uncertain','platform-check'].includes(r.kind)).length;
  const overdue=groups.blocked.filter(r=>r.kind==='overdue').length;
  const summary=[verify&&verify+' 待核实',overdue&&overdue+' 待重排',aiCount&&'含 '+aiCount+' 份 AI 稿件'].filter(Boolean).join(' · ');
  return `<section class="df-card pulse-review" aria-labelledby="pulse-review-title"><div class="pulse-card-head df-between">
    <h2 id="pulse-review-title">待办事项</h2>
    <div class="pulse-filters" role="group" aria-label="筛选待办">${Object.keys(groups).map(key=>`<button type="button" data-bucket="${key}" data-bucket-tab aria-pressed="${bucket===key}">${names[key]} ${groups[key].length}</button>`).join('')}</div></div>
    ${summary?`<div class="pulse-summary pulse-muted">${summary}</div>`:''}
    ${visible.length ? `<div class="pulse-attention-list">${visible.map((item, index) => {
      const color = item.severity === 'critical' ? 'red' : item.severity === 'warning' ? 'amber' : 'green', glyph = item.severity === 'critical' ? 'shield' : item.severity === 'warning' ? 'warning' : item.kind === 'unavailable' ? 'refresh' : 'edit';
      return `<button type="button" class="pulse-attention${index === 0 ? ' is-first' : ''}" ${nav(item)}><span class="pulse-attention-symbol ${color}">${icon(glyph, 20)}</span><span class="pulse-attention-body"><span class="pulse-row-top"><strong>${esc(item.title || '未命名记录')}</strong><span class="df-tag ${color}">${esc(kindLabels[item.kind] || '查看记录')}</span></span><span class="pulse-attention-detail">${esc(item.detail)}</span><span class="pulse-source">${esc(pageLabels[item.page] || '工作区记录')} ${icon('arrow', 13)}</span></span></button>`;
    }).join('')}</div>` : `<div class="pulse-clear">${garden}<strong>${pulse.complete===false?'已读取的记录中':'当前'}没有${bucket==='all'?'待办':names[bucket]}事项</strong></div>`}
    ${navigation}
    ${count > 4 ? `<div class="pulse-card-foot"><button type="button" class="pulse-text-button" data-expand aria-expanded="${expanded === true}">${expanded ? '收起' : count>deskPageSize?`分页查看 ${count} 项`:`查看全部 ${count} 项`}${icon(expanded ? 'left' : 'down', 15)}</button></div>` : ''}</section>`;
}

export function calendarPanel(pulse, selected, agendaPage = 1) {
  const days = list(pulse.days).slice(0, 7), index = Number.isInteger(selected) && selected >= 0 && selected < days.length ? selected : 0, current = days[index];
  const { items:visible, navigation } = deskPage(list(current?.items),agendaPage,'agenda');
  const short = date => /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? `${+date.slice(5, 7)}.${+date.slice(8)}` : '待同步';
  const range = days.length ? `${short(days[0].date)} — ${short(days.at(-1).date)}` : '等待同步排期';
  const weekday = date => /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? ['日', '一', '二', '三', '四', '五', '六'][new Date(`${date}T12:00:00Z`).getUTCDay()] : '—';
  return `<section class="df-card pulse-calendar" aria-labelledby="pulse-calendar-title"><div class="pulse-card-head df-between"><h2 id="pulse-calendar-title">七日排期</h2><span class="pulse-date-range">${esc(range)}</span></div>
    <div class="pulse-week" role="tablist" aria-label="选择北京时间日期">${days.map((day, i) => {
      const items = list(day.items), count = items.length;
      return `<button type="button" class="pulse-day${i === index ? ' is-selected' : ''}" role="tab" aria-selected="${i === index}" aria-controls="pulse-day-detail" data-day-index="${i}" aria-label="${esc(day.date)}，${count}项记录"><span>${day.date === pulse.today ? '今天' : `周${weekday(day.date)}`}</span><b>${esc(day.date?.slice(8) || '—')}</b><span class="pulse-day-dots" aria-hidden="true">${items.slice(0, 3).map(item => `<i class="${tone(item.status) || (item.scheduleType === 'platform' ? 'blue' : 'green')}"></i>`).join('') || '<i class="empty"></i>'}</span></button>`;
    }).join('')}</div><div class="pulse-calendar-key"><span><i class="pulse-dot blue"></i>平台排期</span><span><i class="pulse-dot green"></i>本地计划</span><span><i class="pulse-dot amber"></i>需要处理</span><small>北京时间</small></div>
    <div id="pulse-day-detail" role="tabpanel" class="pulse-day-detail"><div class="df-between pulse-day-caption"><b>${esc(current ? `${short(current.date)} ${current.date === pulse.today ? '· 今天' : ''}` : '每日安排')}</b><span class="pulse-muted">${list(current?.items).length} 项计划与记录</span></div>
      ${list(current?.items).length ? `<div class="pulse-agenda">${visible.map(item => `<button type="button" class="pulse-agenda-row" ${nav(item)}><time datetime="${esc(item.at)}">${clock(item.at)}</time><span class="pulse-agenda-copy"><strong>${esc(item.title)}</strong><small>${esc(calendarSource(item))}${item.projected && item.status!=='projected' ? ' · 预计执行' : ''}</small></span><span class="df-tag ${tone(item.status)}">${esc(item.statusLabel || '查看状态')}</span></button>`).join('')}</div>${navigation}` : `<div class="pulse-day-empty"><span>${icon('publish', 25)}</span><b>${pulse.complete===false?'当天尚未读到排期':'当天暂无排期'}</b><button type="button" class="pulse-text-button" data-go="publish">打开发布计划 ${icon('arrow', 14)}</button></div>`}</div><div class="pulse-card-foot"><span class="pulse-muted">本地计划须在平台核实发布状态。</span></div></section>`;
}

export function dashboard({pulse={},automation=null,production=null,studio=[],autopilot=null,dayIndex=0,expanded=false,bucket='all',reviewPage=1,agendaPage=1,today=null,selected=''}={}){
  const unavailable=list(pulse.attention).find(item=>item.kind==='unavailable');
  const publication=publicationState(automation,production,autopilot?.account);
  const handoff=seriesHandoff(autopilot,automation);
  const desk=todayPanel(autopilot,today,selected,publication,{handoff,official:automation?.config?.publishChannel==='openapi'});
  const compact=!!(today&&autopilot&&today.account===autopilot.account);
  const verify=list(pulse.attention).filter(a=>['uncertain','platform-check'].includes(a.kind)).length;
  const inbox=`<div class="pulse-main-grid">${attentionPanel(pulse,expanded,bucket,reviewPage)}${calendarPanel(pulse,dayIndex,agendaPage)}</div>`;
  const plan=quickPlan(autopilot?.advice);
  const tomorrow=autopilot?.advice?.booking?.tomorrow;
  const critical=verify?`<button class="td-warning" data-today="alerts">${icon('shield',16)} ${verify} 项结果待核实，请先核对再重试 ${icon('right',15)}</button>`:'';
  return `<div class="pulse-home">
    ${pulse.complete===false?`<div class="pulse-partial" role="status">${icon('refresh',16)}<span>${esc(unavailable?.title||'部分来源未读取')}，以下仅展示已读取的记录。</span><button type="button" class="pulse-text-button" data-go="${page(unavailable?.page)}">查看来源 ${icon('right',14)}</button></div>`:''}
    ${desk||focusPanel(autopilot,publication,handoff,today)}
    ${resumePanel(studio)}
    ${today?.plan&&today.automatic?`<button class="td-warning" data-go="advisor" data-section="plans">今日计划等你确认 · ${esc(today.plan)} ${icon('right',15)}</button>`:''}
    ${compact?`<div class="td-secondary">
      ${critical}
      <details class="df-card td-fold" data-day-plan><summary>${icon('publish',17)} ${tomorrow?'明天的计划':'安排内容'}<small>${tomorrow?esc(tomorrow.title):'一句话指定选题'}</small>${icon('down',16)}</summary>${plan}</details>
      <details class="df-card td-fold" data-day-inbox><summary>${icon('operations',17)} 待办与七日排期<small>${pulse.since?pulse.since.slice(5).replace('-','/')+' 起 · ':''}待审 ${pulse.counts?.waiting||0} · 需处理 ${pulse.counts?.blocked||0}</small>${icon('down',16)}</summary>${inbox}</details>
    </div>`:plan+inbox}
  </div>`;
}
