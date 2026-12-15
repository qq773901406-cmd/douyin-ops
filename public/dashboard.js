import { esc } from './workspace-ui.js';
import { icon } from './icons.js';
import { postState } from './editorial-model.js';
import { quickPlan } from './advisor.js';

const list = value => Array.isArray(value) ? value : [];
const pageLabels = { publish: '发布计划', video: '视频制作', douyin: '原创图文', automation: '自动发布', production: '每日生产', operations: '运营任务', data: '数据管理', autopilot:'AI 自主运营' };
const kindLabels = { review: '待审阅', uncertain: '待核实', overdue: '待重排', blocked: '需处理', paused: '已暂停', 'missing-media': '缺少素材', 'platform-check': '核对平台', 'task-action': '任务待处理', 'task-schedule': '检查排期', readiness: '检查环境', scheduler: '检查调度', unavailable: '暂未读取' };
const typeLabels = { 'local-plan': '本地拟排期', 'local-queue': '本地审批队列', platform: '平台排期', production: '生产计划', operation: '运营任务' };
const knownPages = new Set(['home', 'account', 'research', 'ideas', 'video', 'remix', 'publish', 'comments', 'tracking', 'knowledge', 'data', 'live', 'settings', 'shop', 'automation', 'production', 'operations', 'superagent', 'douyin', 'autopilot','growth']);
const page = value => knownPages.has(value) ? value : 'publish';
const text = value => typeof value === 'string' ? value : '';
const validTime = value => typeof value === 'string' && value && Number.isFinite(Date.parse(value));
const clock = value => validTime(value) ? new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(value)) : '待定';
const shortDate = value => validTime(value) ? new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric' }).format(new Date(value)) : '';
const tone = status => ['uncertain', 'submitting'].includes(status) ? 'red' : ['blocked', 'overdue', 'paused', 'upload-blocked'].includes(status) ? 'amber' : status === 'platform-scheduled' ? 'blue' : status === 'published' ? 'green' : '';
const nav = row => row.page==='autopilot'&&row.runId?`data-go="autopilot" data-run="${esc(row.runId)}"`
  : row.page==='production'&&row.productionId?`data-go="production" data-record="${esc(row.productionId)}"`
  : row.page==='automation'&&row.automationId?`data-go="automation" data-record="${esc(row.automationId)}"`
  : row.page==='operations'&&row.taskId?`data-go="operations" data-record="${esc(row.taskId)}"`
  : row.page === 'douyin' && row.postKey ? `data-post="${esc(row.postKey)}"`
  : row.page === 'video' && row.videoId ? `data-open-video="${esc(row.videoId)}"`
    : row.page === 'publish' && row.draftId ? `data-plan="edit" data-id="${esc(row.draftId)}"` : `data-go="${page(row.page)}"`;

function coverSource(value) {
  if (typeof value !== 'string' || value.length > 8192 || /[\u0000-\u0020\\]/u.test(value)) return '';
  if (/^\/(?!\/)/u.test(value)) return value;
  try { const url = new URL(value), domains = ['douyinpic.com', 'douyincdn.com', 'byteimg.com', 'ibytedtos.com', 'draftstatic.com', 'bytescm.com'];
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port && domains.some(domain => url.hostname === domain || url.hostname.endsWith(`.${domain}`))) return url.href;
  } catch { /* Missing previews never become arbitrary URL or filesystem access. */ }
  return '';
}

const garden = `<svg class="pulse-garden" viewBox="0 0 150 104" fill="none" aria-hidden="true"><ellipse cx="76" cy="91" rx="54" ry="6" fill="#e8eee1"/><rect x="34" y="21" width="67" height="68" rx="10" fill="#fff" stroke="#d5dfd2"/><rect x="44" y="32" width="47" height="25" rx="5" fill="#eaf0df"/><path d="m48 50 12-10 10 8 8-6 10 10" stroke="#86a979" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M45 67h32M45 74h23" stroke="#ccd9c6" stroke-width="3" stroke-linecap="round"/><path d="M107 87V43" stroke="#597e57" stroke-width="2.5" stroke-linecap="round"/><path d="M108 65c-17-1-21-13-18-22 14 1 21 9 18 22Z" fill="#c5dba8"/><path d="M108 54c17-3 21-16 17-25-13 4-19 12-17 25Z" fill="#8cab70"/><path d="m96 90 3-18h18l3 18" fill="#f0deba"/><circle cx="29" cy="29" r="5" fill="#e7c677"/><path d="m120 13 2 4 4 2-4 2-2 4-2-4-4-2 4-2 2-4Z" fill="#c6d7b2"/></svg>`;

function statCard(label, count, detail, name, action, emphasis = false, partial = false) {
  const value = Number.isInteger(count) && count >= 0 ? count.toLocaleString('zh-CN') : '—';
  return `<button type="button" class="df-card pulse-stat${emphasis ? ' pulse-stat-focus' : ''}" ${action} aria-label="${esc(`${label} ${value}，${detail}`)}"><span class="pulse-stat-top"><span>${esc(label)}</span><span class="pulse-stat-icon">${icon(name, 19)}</span></span><span class="pulse-stat-number">${value}<small>${partial ? '已读取' : '项'}</small></span><span class="pulse-stat-bottom"><span>${esc(detail)}</span>${icon('arrow', 16)}</span></button>`;
}

export function nextAction(ap){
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
    if(c.stage==='review'&&r)return target(r,'审阅第 '+c.episode+' 集',c.kind==='收官'?'先核对最终组合，收稿后本季结束。':'本集选'+c.kind+'。先看成片并收稿，实际发布后再绑定投票。');
    if(c.stage==='bind')return {title:r?.title||ap.series,label:'绑定作品',page:'growth',acceptedId:r?.id,detail:'本集已收至本地。可在原稿查看送审状态，实际发布后再选择作品计票。'};
    if(c.stage==='voting')return {title:c.question,label:c.canClose?'核对票数':'查看投票',page:'growth',
      detail:c.canClose?`已收到 ${c.total} 张有效票，「${c.leader}」领先。确认结票后再做下一集。`:c.reason};
    if(c.stage==='shelved')return {title:ap.series,page:'autopilot',runId:c.runId,label:'查看暂存稿',detail:'本集已暂存，恢复待审后可继续连载。'};
    if(c.stage==='ready'&&review.length<3)return {title:'落日海岸 · 第 '+c.episode+' 集',page:'growth',label:'查看本集',detail:'已具备制作条件，可在涨粉实验室查看本集安排。'};
  }
  if(review.length)return target(review[0],'审阅稿件',review.length>=3?'待审稿已满 3 份。先审稿或暂存一份，给每日计划留出位置。':'核对画面、标题和正文，确认后收至本地。');
  if(c?.stage==='finished')return {title:ap.series,page:'growth',label:'复盘本季',detail:'本季已收官，查看投票结果和作品吸粉表现。'};
  if(ap.enabled||ap.series)return {title:ap.series||'每日创作计划',page:'autopilot',label:'查看计划',detail:ap.scheduler?.reason||'查看本机创作进度和可用选题。'};
  return null;
}
function focusPanel(ap,automation,production){
  const item=nextAction(ap);
  if(!item)return '';
  const week=ap.week,net=week?.net;
  const validCover=item.poster&&/^[a-f\d-]{36}$/.test(item.runId);
  const publication=production?.config?.enabled?'自动生产发布已开启':
    typeof automation?.config?.enabled!=='boolean'||!production?'自动发布状态未知':automation.config.enabled?'自动发布已开启':'自动发布已关闭';
  const stateLabel={review:'待审稿',shelved:'已暂存',bind:'待绑定',voting:'读票',finished:'已收官'}[ap.coast?.stage];
  const plan=!ap.enabled?'每日创作已暂停':ap.scheduler?.running===false?'创作调度未运行':
    ap.scheduler?.reason?.includes('账号已变化')?'创作账号已变化':'每日 '+ap.time+' · '+(stateLabel||'创作计划');
  return `<section class="pulse-focus" aria-label="当前创作">
    ${validCover?`<button type="button" class="pulse-focus-art" ${nav(item)} aria-label="审阅${esc(item.title)}"><img src="/api/autopilot/media/${item.runId}/poster" alt="" decoding="async"></button>`:''}
    <div class="pulse-focus-body">
      <div class="pulse-focus-meta"><strong>现在做什么</strong><span>${esc(plan)}</span><span>${publication}</span></div>
      <h2>${esc(item.title)}</h2><p>${esc(item.detail)}</p>
      <div class="pulse-focus-actions"><button type="button" ${nav(item)}>${esc(item.label)} ${icon('arrow',16)}</button>
      ${item.page!=='growth'?`<button type="button" data-go="growth">${ap.coast?'查看连载':'涨粉实验室'} ${icon('right',14)}</button>`:''}
      ${item.acceptedId?`<button type="button" data-go="autopilot" data-run="${esc(item.acceptedId)}">查看原稿 ${icon('right',14)}</button>`:''}</div>
    </div>
    <button type="button" class="pulse-weekly" data-go="growth">
      <span>七日净增粉丝 ${icon('growth',18)}</span><b>${Number.isFinite(net)?(net>0?'+':'')+net.toLocaleString('zh-CN'):'—'}</b>
      <small>${week?`截至 ${esc(week.end)} · 主页访问 ${esc(week.visits)}`:'到涨粉实验室记录首周数据'}</small>
    </button>
  </section>`;
}
export function attentionPanel(pulse, expanded, bucket) {
  const items=list(pulse.attention);
  const groups={all:items,review:items.filter(r=>r.kind==='review'),blocked:items.filter(r=>r.kind!=='review')};
  const names={all:'全部',review:'待审阅',blocked:'需留意'};
  const all=groups[bucket]||items,count=all.length,visible=expanded?all:all.slice(0,4);
  return `<section class="df-card pulse-review" aria-labelledby="pulse-review-title"><div class="pulse-card-head df-between">
    <h2 id="pulse-review-title">待办事项</h2>
    <div class="pulse-filters" role="group" aria-label="筛选待办">${Object.keys(groups).map(key=>`<button type="button" data-bucket="${key}" data-bucket-tab aria-pressed="${bucket===key}">${names[key]} ${groups[key].length}</button>`).join('')}</div></div>
    ${visible.length ? `<div class="pulse-attention-list">${visible.map((item, index) => {
      const color = item.severity === 'critical' ? 'red' : item.severity === 'warning' ? 'amber' : 'green', glyph = item.severity === 'critical' ? 'shield' : item.severity === 'warning' ? 'warning' : item.kind === 'unavailable' ? 'refresh' : 'edit';
      return `<button type="button" class="pulse-attention${index === 0 ? ' is-first' : ''}" ${nav(item)}><span class="pulse-attention-symbol ${color}">${icon(glyph, 20)}</span><span class="pulse-attention-body"><span class="pulse-row-top"><strong>${esc(item.title || '未命名记录')}</strong><span class="df-tag ${color}">${esc(kindLabels[item.kind] || '查看记录')}</span></span><span class="pulse-attention-detail">${esc(item.detail)}</span><span class="pulse-source">${esc(pageLabels[item.page] || '工作区记录')} ${icon('arrow', 13)}</span></span></button>`;
    }).join('')}</div>` : `<div class="pulse-clear">${garden}<strong>当前没有${bucket==='all'?'待办':names[bucket]}事项</strong><p>仅统计已经读取的本地记录。</p><button type="button" class="df-btn" data-go="ideas">看看内容选题 ${icon('arrow', 15)}</button></div>`}
    <div class="pulse-card-foot df-between"><span class="pulse-muted">已发布内容不会重新进入待发布队列</span>${count > 4 ? `<button type="button" class="pulse-text-button" data-expand aria-expanded="${expanded === true}">${expanded ? '收起' : `查看全部 ${count} 项`}${icon(expanded ? 'left' : 'down', 15)}</button>` : ''}</div></section>`;
}

export function calendarPanel(pulse, selected) {
  const days = list(pulse.days).slice(0, 7), index = Number.isInteger(selected) && selected >= 0 && selected < days.length ? selected : 0, current = days[index];
  const short = date => /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? `${+date.slice(5, 7)}.${+date.slice(8)}` : '待同步';
  const range = days.length ? `${short(days[0].date)} — ${short(days.at(-1).date)}` : '等待同步排期';
  const weekday = date => /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? ['日', '一', '二', '三', '四', '五', '六'][new Date(`${date}T12:00:00Z`).getUTCDay()] : '—';
  return `<section class="df-card pulse-calendar" aria-labelledby="pulse-calendar-title"><div class="pulse-card-head df-between"><div><div class="pulse-eyebrow">保持节奏</div><h2 id="pulse-calendar-title">未来七天</h2></div><span class="pulse-date-range">${esc(range)}</span></div>
    <div class="pulse-week" role="tablist" aria-label="选择北京时间日期">${days.map((day, i) => {
      const items = list(day.items), count = items.length;
      return `<button type="button" class="pulse-day${i === index ? ' is-selected' : ''}" role="tab" aria-selected="${i === index}" aria-controls="pulse-day-detail" data-day-index="${i}" aria-label="${esc(day.date)}，${count}项记录"><span>${day.date === pulse.today ? '今天' : `周${weekday(day.date)}`}</span><b>${esc(day.date?.slice(8) || '—')}</b><span class="pulse-day-dots" aria-hidden="true">${items.slice(0, 3).map(item => `<i class="${tone(item.status) || (item.scheduleType === 'platform' ? 'blue' : 'green')}"></i>`).join('') || '<i class="empty"></i>'}</span></button>`;
    }).join('')}</div><div class="pulse-calendar-key"><span><i class="pulse-dot blue"></i>平台排期</span><span><i class="pulse-dot green"></i>本地计划</span><span><i class="pulse-dot amber"></i>需要处理</span><small>北京时间</small></div>
    <div id="pulse-day-detail" role="tabpanel" class="pulse-day-detail"><div class="df-between pulse-day-caption"><b>${esc(current ? `${short(current.date)} ${current.date === pulse.today ? '· 今天' : ''}` : '每日安排')}</b><span class="pulse-muted">${list(current?.items).length} 项计划与记录</span></div>
      ${list(current?.items).length ? `<div class="pulse-agenda">${current.items.map(item => `<button type="button" class="pulse-agenda-row" ${nav(item)}><time datetime="${esc(item.at)}">${clock(item.at)}</time><span class="pulse-agenda-copy"><strong>${esc(item.title)}</strong><small>${esc(typeLabels[item.scheduleType] || '计划记录')}${item.projected ? ' · 预计执行' : ''}</small></span><span class="df-tag ${tone(item.status)}">${esc(item.statusLabel || '查看状态')}</span></button>`).join('')}</div>` : `<div class="pulse-day-empty"><span>${icon('publish', 25)}</span><b>这一天，还留着空间</b><p>尚无已记录的内容或任务安排。</p><button type="button" class="pulse-text-button" data-go="publish">打开发布计划 ${icon('arrow', 14)}</button></div>`}</div><div class="pulse-card-foot"><span class="pulse-muted">本地拟排期与预计执行，不代表平台已经受理。</span></div></section>`;
}

function recentPosts(posts) {
  const seen = new Set();
  const recent = list(posts).filter(post => post && typeof post.key === 'string' && post.key && !seen.has(post.key) && seen.add(post.key)).slice(0, 3);
  return `<section class="df-card pulse-posts" aria-labelledby="pulse-posts-title"><div class="pulse-card-head df-between"><div><div class="pulse-eyebrow">你的内容</div><h2 id="pulse-posts-title">最近原创图文</h2></div><button type="button" class="pulse-text-button" data-go="douyin">全部图文 ${icon('arrow', 16)}</button></div>
    ${recent.length ? `<div class="pulse-post-grid">${recent.map(post => {
      const [,label,color] = postState(post), src = post.imageAvailable === false ? '' : coverSource(post.coverUrl);
      const note = validTime(post.verifiedAt) ? `状态核验 ${shortDate(post.verifiedAt)}` : validTime(post.proposedAt) ? `${post.reschedulingRequired?'原计划':'计划'} ${shortDate(post.proposedAt)}` : '尚未安排时间';
      return `<button type="button" class="pulse-post" data-post="${esc(post.key)}"><span class="pulse-post-image">${src ? `<img data-cover-src="${esc(src)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : `<span class="pulse-image-placeholder">${icon('image', 30)}<small>${post.imageAvailable === false ? '素材待补齐' : '暂无封面预览'}</small></span>`}</span><span class="pulse-post-copy"><strong>${esc(post.title || '未命名图文')}</strong><span class="pulse-post-caption">${esc(text(post.caption) || '打开内容，查看完整图文与发布记录。')}</span><span class="pulse-post-meta"><span class="df-tag ${color}">${esc(label)}</span><span>${esc(note)}</span></span></span></button>`;
    }).join('')}</div>` : `<div class="pulse-posts-empty">${garden}<div><strong>${posts == null ? '原创图文暂未读取' : '把好想法，做成下一篇图文'}</strong><p>${posts == null ? '连接恢复后，这里会显示已有内容与真实状态。' : '已有图文会在这里展示封面、正文和发布进度。'}</p><button type="button" class="df-btn" data-go="douyin">打开图文工作区 ${icon('arrow', 15)}</button></div></div>`}</section>`;
}

function shortcuts(state, automation, production) {
  const count = key => Array.isArray(state?.[key]) ? `${state[key].length} 条记录` : '查看工作区';
  const creation = [['ideas', '选题与脚本', count('ideas')], ['video', '视频制作', count('videos')], ['publish', '发布计划', count('drafts')], ['shop', '电商选品', Array.isArray(state?.products) ? `${state.products.length} 款商品` : '商品与内容'], ['tracking', '效果复盘', count('metrics')], ['knowledge', '内容库', count('records')]];
  const tools = [['operations', '运营任务'], ['automation', '自动发布'], ['production', '每日生产'], ['account', '账号诊断'], ['data', '备份与数据'], ['live', '应用接入']];
  const queueLabel = automation?.ok === false || !automation?.config ? '状态未读取' : automation.config.enabled ? '自动发布已开启' : '自动发布已暂停', productionLabel = production?.ok === false || !production?.config ? '生产状态未读取' : production.config.enabled ? '每日生产已开启' : '每日生产已暂停';
  return `<section class="df-card pulse-shortcuts" aria-labelledby="pulse-shortcuts-title"><div class="pulse-card-head df-between"><div><div class="pulse-eyebrow">继续工作</div><h2 id="pulse-shortcuts-title">常用入口</h2></div><button type="button" class="pulse-text-button" data-go="settings">账号设置 ${icon('right', 15)}</button></div><div class="pulse-shortcut-grid">${creation.map(([target, label, hint]) => `<button type="button" class="pulse-shortcut" data-go="${target}"><span>${icon(target, 21)}</span><strong>${label}</strong><small>${esc(hint)}</small>${icon('arrow', 14)}</button>`).join('')}</div><div class="pulse-tools"><span class="pulse-muted">运行与数据</span><div>${tools.map(([target, label]) => `<button type="button" class="pulse-tool" data-go="${target}">${icon(target, 15)}${label}</button>`).join('')}</div></div><div class="pulse-shortcut-footer"><span><i class="pulse-dot ${automation?.config?.enabled ? 'green' : 'neutral'}"></i>${queueLabel}</span><span><i class="pulse-dot ${production?.config?.enabled ? 'green' : 'neutral'}"></i>${productionLabel}</span></div></section>`;
}


export function dashboard({pulse={},posts=null,automation=null,production=null,autopilot=null,state={},dayIndex=0,expanded=false,bucket='all'}={}){
  const counts=pulse.counts||{},attention=list(pulse.attention);
  const nextDay=list(pulse.days).findIndex(day=>list(day.items).length);
  const aiCount=attention.filter(r=>r.page==='autopilot'&&r.kind==='review').length;
  const verify=attention.filter(r=>['uncertain','platform-check'].includes(r.kind)).length;
  const overdue=attention.filter(r=>r.kind==='overdue').length;
  const breakdown=[verify&&verify+' 待核实',overdue&&overdue+' 待重排'].filter(Boolean).join(' · ');
  const unavailable=attention.find(item=>item.kind==='unavailable');
  return `<div class="pulse-home">
    ${pulse.complete===false?`<div class="pulse-partial" role="status">${icon('refresh',16)}<span>${esc(unavailable?.title||'部分来源未读取')}，以下仅展示已读取的记录。</span><button type="button" class="pulse-text-button" data-go="${page(unavailable?.page)}">查看来源 ${icon('right',14)}</button></div>`:''}
    ${focusPanel(autopilot,automation,production)}
    ${quickPlan(autopilot?.advice)}
    <div class="pulse-stats" aria-label="运营概况">
      ${statCard('待审阅',counts.waiting,aiCount?'含 '+aiCount+' 份 AI 稿件':'查看待审内容','edit','data-bucket="review"',true,pulse.complete===false)}
      ${statCard('七日排期',counts.scheduled,'发布与运营任务，不含 AI 创作','publish',`data-day-index="${Math.max(0,nextDay)}"`,false,pulse.complete===false)}
      ${statCard('已发布记录',counts.published,'已读取历史，含人工记录','check','data-go="tracking"',false,pulse.complete===false)}
      ${statCard('需要处理',counts.blocked,breakdown||'核实结果或排除阻碍','warning','data-bucket="blocked"',false,pulse.complete===false)}
    </div>
    <div class="pulse-main-grid">${attentionPanel(pulse,expanded,bucket)}${calendarPanel(pulse,dayIndex)}</div>
    ${recentPosts(posts)}${shortcuts(state,automation,production)}
    <p class="pulse-footnote">${icon('shield',14)}待审阅与本地计划可能重叠，不能相加作为内容总数。服务提示不计入需处理的内容数。</p>
  </div>`;
}
