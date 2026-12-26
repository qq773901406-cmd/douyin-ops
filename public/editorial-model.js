import { channelMatches, creatorPackageRun, inReviewWindow, needsPublicationReview, needsManualReview, blocksQueuePublication, reviewedForSchedule, scheduleElapsed } from '../shared/automation-model.mjs';

import { metricPlatformOf, metricTimestamp, observationTime } from '../workbuddy/connector/lib/metric-observation.mjs';
import { metricValue } from '../workbuddy/connector/lib/workspace-actions.mjs';

const pad = n => String(n).padStart(2, '0');
const epoch = value => {
  if (!value) return NaN;
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d)?)?$/.test(value))
    value += value.length === 10 ? 'T00:00+08:00' : '+08:00';
  return new Date(value).getTime();
};
export function beijing(value = new Date()) {
  const t = epoch(value);
  return Number.isFinite(t) ? new Date(t + 8 * 3600000).toISOString().slice(0,16) : '';
}
export const dayOf = value => beijing(value).slice(0,10);
export const displayTime = value => beijing(value).replace('T',' ') || '时间未记录';
export const formatCount = n => Number.isFinite(n) ? n.toLocaleString('zh-CN') : '—';
export function postState(post, now = new Date()) {
  if (post.status === 'published') return ['published', '已发布', 'green'];
  if (post.status === 'scheduled') return ['planned', '平台定时', 'blue'];
  if (!post.editable || post.submitted) return ['waiting', '待核实', 'amber'];
  if (post.status === 'upload-blocked' || !post.imageAvailable) return ['waiting', !post.imageAvailable ? '缺少图片' : '上传受阻', 'red'];
  if (epoch(post.proposedAt) > epoch(now)) return ['planned', '本地计划', 'blue'];
  return ['waiting', post.proposedAt || post.reschedulingRequired ? '待重新安排' : '草稿', 'amber'];
}
export function monthGrid(date, delta = 0) {
  const [year, month] = date.split('-').map(Number);
  const start = new Date(Date.UTC(year,month-1+delta,1));
  const last = new Date(Date.UTC(year,month+delta,0)).getUTCDate();
  const prefix = start.toISOString().slice(0,8);
  return [...Array((start.getUTCDay()+6)%7).fill(''), ...Array.from({length:last},(_,i)=>prefix+pad(i+1))];
}
export function nextSlot(posts, key, now = new Date()) {
  const occupied = new Set(posts.filter(p=>p.key!==key && p.status!=='published').map(p=>dayOf(p.proposedAt)));
  for (let i=0;i<=occupied.size+1;i++) {
    const date = dayOf(new Date(epoch(now)+i*86400000));
    const slot = date+'T20:00';
    if (!occupied.has(date) && epoch(slot)>epoch(now)) return slot;
  }
}
export const fields = {views:'播放 / 浏览',likes:'点赞',comments:'评论',shares:'分享',favorites:'收藏'};
const trackingKeys = {views:'plays',likes:'likes',comments:'mComments',shares:'shares',favorites:'saves'};
// Values carry their own observation times. A partial re-read must not erase other measurements.
const identityPart = value => String(value || '').replaceAll('%', '%25').replaceAll('|', '%7C');
const seriesKey = (account, id, kind = '') => identityPart(account) + '|' + (kind ? kind + '|' : '') + identityPart(id);

export function workSeries(metrics, posts, drafts = []) {
  const platformOf = metricPlatformOf(drafts);
  const works = new Map();
  function add(id, title, postKey, row, at, keys) {
    if (!works.has(id)) works.set(id,{id, title, data:{}, history:[], at:''});
    const item = works.get(id);
    if (postKey) item.postKey = postKey;
    for (const field of Object.keys(fields)) {
      const key = keys?.[field] || field;
      const value = metricValue(row[key], key);
      if (value === null) continue;
      const time = keys ? observationTime(row, key) : metricTimestamp(at);
      const timestamp = Number.isFinite(time) ? new Date(time).toISOString() : '';
      const values = item.data[field] ||= new Map();
      values.set(timestamp, value);
      if (timestamp >= item.at) { item.at = timestamp; item.title = title || item.title; }
    }
  }
  metrics.forEach((m,i)=>{
    const platform = platformOf(m);
    if (platform && platform !== 'douyin') return;
    // Local record, task and draft IDs are not platform work IDs. Keep them
    // in separate namespaces even when their text happens to match.
    const id = m.platformWorkId || m.sourceTarget || m.draftId || m.id || 'row-'+i;
    const kind = m.platformWorkId ? '' : m.sourceTarget ? 'target' : m.draftId ? 'draft' : 'metric';
    add(seriesKey(m.accountId, id, kind), m.mTitle || m.title, '', m, undefined, trackingKeys);
  });
  for (const p of posts) if (p.status==='published' && p.metrics) {
    const platform = platformOf(p);
    if (platform && platform !== 'douyin') continue;
    add(seriesKey(p.displayId, p.platformWorkId || p.key, p.platformWorkId ? '' : 'post'), p.title, p.key, p.metrics, p.verifiedAt);
  }
  return [...works.values()].filter(item=>Object.keys(item.data).length).map(item=>{
    for (const [field,points] of Object.entries(item.data)) {
      const sorted = [...points].sort(([a],[b])=>a.localeCompare(b));
      item[field] = sorted.at(-1)[1];
      if (field==='views') item.history = sorted.filter(([t])=>t).map(([at,value])=>({at,value}));
    }
    return item;
  }).sort((a,b)=>(b.views??-1)-(a.views??-1) || b.at.localeCompare(a.at));
}

const rows = value => Array.isArray(value) ? value : [];
const editionId = id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);

// Show the same binding and expiry checks on the daily desk and in review.
// No credentials or ability to change the queue are exposed by this view.
export function openApiState(snapshot, {dirty = false, now = Date.now()} = {}) {
  const { config: c = {}, openApi: auth } = snapshot || {};
  const mismatch = c.accountId && auth?.accountId && c.accountId !== auth.accountId;
  const expires = auth?.needsRefresh ? auth.refreshExpiresAt : auth?.expiresAt;
  const expired = !!expires && !(Date.parse(expires) > now);
  const ready = !!(auth?.ready && auth.accountId && auth.accountKey && !expired);
  const bound = ready && c.publishChannel === 'openapi' && c.openApiAccountKey === auth.accountKey && c.accountId === auth.accountId;
  const label = mismatch ? '账号不符' : !ready ? '等待授权' : bound ? '已绑定' : '待绑定';
  let reason = '';
  if (mismatch) reason = '授权账号与原目标抖音号不同，请重新授权原账号。';
  else if (!ready) reason = expired ? '授权已过期，请按接入指南重新授权。' : auth?.message || '请先按接入指南在本机完成授权，再刷新状态。';
  else if (!bound && rows(snapshot.items).some(i => ['approved', 'running', 'uncertain'].includes(i.status)))
    reason = '请先处理已批准、执行中或结果待核实的任务，再切换发布通道。';
  else if (!bound && dirty) reason = '请先保存设置，再绑定账号。';
  return { label, ready, bound, reason };
}

export function declarationName(item) {
  if (item?.contentDeclaration === 'ai-generated' || item?.aiGenerated) return 'AI 生成';
  if (item?.contentDeclaration === 'external-source') return '外部来源';
  return '';
}

export function approvalProblem(queue, item, account, now=Date.now()) {
  const c=queue?.config;
  if (!c || queue.workspaceMismatch || (c.openApiWorkspace && c.openApiWorkspace!==account) || (c.reviewWorkspace && c.reviewWorkspace!==account))
    return '工作区与原审批不一致，请切回原账号。';
  if (needsManualReview(item)) return '上传或投稿记录待核实，核对前请勿重新排期。';
  if (item?.sourceIssue) return item.sourceIssue;
  if (queue.scheduleProblem) return queue.scheduleProblem;
  if (queue.dailyConflict) return '每日生产正在启用或有待核实记录，请先检查每日生产。';
  if (!channelMatches(item.approval,c)) return '发布账号或通道与原审批不一致，请先核对绑定。';
  if (!reviewedForSchedule(item,c)) return '审批版本、时间或工作区发生变化，请重新核对排期。';
  if (c.publishChannel==='openapi') {
    const auth=openApiState(queue,{now});
    if (!auth.bound) return '官方发布通道'+auth.label+'，请在自动发布页核对。';
    if (declarationName(item)) return '当前接口无法传递这条作品的内容声明。';
  } else if (queue.browserConnected===false) return '发布浏览器未连接，请先检查本机连接。';
  return '';
}

export function publicationState(queue, production, account, now=Date.now()) {
  const c = queue?.config, items = rows(queue?.items);
  const held = items.some(item => blocksQueuePublication(item, c));
  if (production?.ok !== false && production?.config?.enabled && !held) return '自动生产发布已开启';
  if (queue?.ok === false || production?.ok === false || !production || typeof c?.enabled !== 'boolean') return '自动发布状态未知';
  if (queue.workspaceMismatch || c.openApiWorkspace && c.openApiWorkspace !== account || c.reviewWorkspace && c.reviewWorkspace !== account) return '请核对发布工作区';
  if (items.some(i => i.status === 'uncertain')) return '发布结果待核实';
  if (items.some(i => i.status === 'running')) return '正在发布';
  if (held) return '有上传或投稿待核实';
  if (!c.enabled) return '自动发布已关闭';
  if (queue.scheduleProblem) return '排期检查异常';
  if (queue.dailyConflict) return '每日生产记录待核对';
  if (queue.scheduler?.running === false || queue.scheduler?.error) return '发布调度未就绪';
  if (c.publishChannel === 'openapi') {
    const { label, ready, bound } = openApiState(queue,{now});
    if (label === '账号不符') return 'OpenAPI 账号不符 · 暂不投稿';
    if (!ready) return 'OpenAPI 待授权 · 暂不投稿';
    if (!bound) return 'OpenAPI 待绑定 · 暂不投稿';
  } else if (queue.browserConnected === false) return '发布浏览器未连接';
  const approved=items.filter(i=>i.status==='approved');
  if (approved.some(i=>approvalProblem(queue,i,account,now)||!Number.isFinite(epoch(i.scheduledAt))))
    return '已批准排期需核对';
  if (approved.length) {
    const first=Math.min(...approved.map(i=>epoch(i.scheduledAt)));
    if (first<=now) return scheduleElapsed(first,now)?'原排期已过 · 请核对':'已到排期 · 等待执行';
    return '已排期 · '+beijing(first).slice(5).replace('-', '/').replace('T',' ');
  }
  return c.reviewSince || c.publishChannel ? '自动发布待命 · 等待批准排期' : '自动发布已开启';
}

export function creationState(ap, desk) {
  const plan = ap?.scheduler, coast = ap?.coast;
  if (plan?.hold === 'account') return '请核对创作账号';
  if (!desk?.daily) return '每日创作已暂停';
  if (plan?.running === false || plan?.error) return '创作调度需检查';
  if (plan?.hold === 'backlog') return '待审稿较多 · 暂停新建';
  if (coast && coast.stage !== 'ready') {
    const label = { review:'等你审稿', bind:'等待发布与绑定', voting:'等待投票结果',
      finished:'本季已收官', shelved:'已暂存', uncertain:'进度待核实' }[coast.stage];
    if (label) return '连载 · '+label;
  }
  if (plan?.due) return '今日创作等待调度';
  if (plan?.nextAt && dayOf(plan.nextAt) > desk.day) return '下次创作 · 明天 '+desk.time;
  return '每日 '+desk.time+' 创作';
}

export function editionLabel(row, day, index) {
  const made = row?.producedDay;
  const prior = typeof made === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(made) && made < day;
  if (!prior) return index ? '备选 '+index : '今日首选';
  const date = made.slice(0,4) === day.slice(0,4) ? made.slice(5) : made;
  return (index ? '备选' : '待审稿')+' · '+date.replaceAll('-', '/');
}

// Poll only the small daily summary. A queue transition or a fresh review can
// change the daily decision even when the creative run itself has not changed.
export function homeNeedsRefresh(prev, next, desk, queue) {
  if (!prev || !next || !desk) return true;
  if (desk.revision !== next.revision || desk.account !== next.account ||
      (desk.day && next.scheduler?.today && desk.day !== next.scheduler.today)) return true;
  if (next.queueRevision && queue?.revision !== next.queueRevision) return true;
  if (desk.stage === 'active' && !rows(next.runs).some(r=>['running','delivering'].includes(r.status))) return true;
  const changed = (a,b,keys) => keys.some(k => a?.[k] !== b?.[k]);
  return changed(prev,next,['account','revision','workspaceRevision','queueRevision','reviewSince']) ||
    changed(prev.scheduler,next.scheduler,['today','hold','due','running','error']) ||
    changed(prev.advice,next.advice,['revision','pending','due','error']);
}

function ballotHandoff(c,title){
  const link={title,page:'growth',label:'查看投票'};
  const {counts,options,total}=c;
  const valid=Array.isArray(counts)&&counts.length===2&&counts.every(v=>Number.isSafeInteger(v)&&v>=0)&&
    Number.isSafeInteger(total)&&total===counts[0]+counts[1]&&Array.isArray(options)&&options.length===2&&
    options.every(name=>typeof name==='string'&&name.trim())&&options[0]!==options[1];
  const stamp=c.checkedAt&&Number.isFinite(Date.parse(c.checkedAt))?beijing(Date.parse(c.checkedAt)).slice(5).replace('T',' ').replace('-','/'):'';
  if(!valid||c.checkFailed)return {...link,label:'核对投票',detail:'本集已绑定，最近一次计票需核对。请刷新评论。'};
  const score=options.map((name,i)=>name+' '+counts[i]+' 票').join(' · ');
  if(!c.complete)return {...link,detail:'已读到'+(total?' '+score:'部分评论')+'，尚未读全，暂不结票。'};
  const tail=stamp?'（'+stamp+'）':'';
  if(!total)return {...link,detail:'正片已绑定，暂无有效票。'+tail};
  if(counts[0]===counts[1])return {...link,detail:score+'，目前平票。'+tail};
  const lead=options[Number(counts[1]>counts[0])];
  if(!c.canClose||c.leader!==lead)return {...link,label:'核对投票',detail:'票数与领先项待核对，请刷新评论。'};
  return {...link,label:'核对票数',detail:score+'，'+lead+'暂时领先。'+tail};
}

// A tally belongs to an accepted episode. It never constitutes a publication
// receipt. Unresolved uploads and scheduled duplicates remain actionable.
export function seriesHandoff(ap, queue) {
  const c = ap?.coast, settings = queue?.config;
  if (!['bind','voting'].includes(c?.stage) || !editionId(c.runId) || !ap.account || ap.scheduler?.hold === 'account') return null;
  const run = rows(ap.runs).find(r => r.id === c.runId && !r.accountChanged && r.status === 'accepted');
  if (!run || !run.draftId) return null;
  const title = (ap.series?.split(' · ')[0] || '连载')+' · 第 '+c.episode+' 集';
  if (c.stage==='voting') {
    const entries=rows(queue?.items).filter(i=>i.sourceDraftId===run.draftId);
    const risky=entries.find(i=>needsPublicationReview(i)||['running','approved'].includes(i.status));
    if(risky)return {title,page:'automation',label:'核对回执',detail:'正片已绑定，队列仍有排期或上传记录，请核实，勿重发。',
      ...(entries.length===1&&editionId(risky.id)&&settings&&!queue.workspaceMismatch&&
        (!settings.reviewWorkspace||settings.reviewWorkspace===ap.account)&&
        (!settings.openApiWorkspace||settings.openApiWorkspace===ap.account)&&
        (!risky.approval?.accountId||risky.approval.accountId===settings.accountId)?{automationId:risky.id}:{})};
    return ballotHandoff(c,title);
  }
  const local = { title, page:'autopilot', runId:run.id, label:'查看原稿', detail:'已收稿。作品公开并绑定后才能开始计票。' };
  if (!settings || queue.ok === false || !Array.isArray(queue.items) ||
    [settings.reviewWorkspace, settings.openApiWorkspace].some(name => name && name !== ap.account))
    return {...local,detail:'暂时无法核对当前工作区的发布状态。'};
  const matches = queue.items.filter(i => i.sourceDraftId === run.draftId);
  if (!matches.length) return local;
  if (matches.length !== 1) return {...local,detail:'本集关联多条记录，请先核对原稿。'};
  const entry = matches[0];
  if (!editionId(entry.id) || (entry.approval?.accountId && entry.approval.accountId !== settings.accountId))
    return {...local,detail:'当前账号与原记录不一致，请先核对。'};
  const linked = { title, page:'automation', automationId:entry.id, label:'查看队列' };
  if (entry.status === 'published') return { title, page:'growth', label:'绑定作品', detail:'作品已确认发布，绑定后开始统计观众投票。' };
  if (entry.queueArchivedAt) return {...linked,label:'查看归档',detail:'本集已从发布队列归档。需要继续审批时请先恢复原记录。'};
  if (entry.status === 'uncertain') return {...linked,label:'核实回执',detail:'发布结果不明，核对前请勿重发。'};
  if (entry.status === 'submitted') return {...linked,label:'核实回执',detail:'已提交平台，公开后再绑定投票。'};
  if (needsPublicationReview(entry)) return {...linked,label:'核实回执',detail:'可能已有上传或投稿记录，请核实后再继续。'};
  if (entry.status === 'running') return {...linked,detail:'正在发布，完成前请勿重复提交。'};
  if (entry.sourceIssue) return {...linked,label:'核对原稿',detail:entry.sourceIssue};
  if (entry.status === 'approved') return {...linked,detail:approvalProblem(queue,entry,ap.account)||
    (settings.enabled?'已批准排期，公开后再绑定投票。':'已批准排期，发布调度已暂停。')};
  if (['missed','failed','cancelled'].includes(entry.status)) return {...linked,detail:'本集未完成发布，请核对原排期。'};
  const declaration = declarationName(entry);
  if (queue.capabilities?.creatorPackage && queue.revision && creatorPackageRun(entry,settings)===run.id)
    return {...linked,previewRevision:queue.revision,label:'预览与下载',detail:'本集保留 AI 生成声明，当前无法代发。作品公开后再绑定投票。'};
  if (settings.publishChannel === 'openapi' && declaration)
    return {...linked,label:'查看本集',detail:'须保留'+declaration+'声明，当前接口无法代发。公开并绑定后再计票。'};
  return {...linked,label:'查看审批',detail:'本集仍在本地，发布并绑定后再计票。'};
}
