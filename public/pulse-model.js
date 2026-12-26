import { approvalProblem, declarationName } from './editorial-model.js';
import { browserUploadReview, dailyPreview, dailyPublicationUnclear, needsManualReview, previewConflict, publishGraceMinutes, scheduleElapsed } from '../shared/automation-model.mjs';
import { beforeCutoff, instant, operationHistory } from '../shared/desk-activity.mjs';
import { recurringTaskTimes, validateTaskSchedule } from '../shared/task-schedule.mjs';

// Read-only projection of workspace records and local GET snapshots.
// It never infers publication from a file, a URL, metrics or a completed task.
const DAY = 86400000, OFFSET = 8 * 3600000;
const rows = value => Array.isArray(value) ? value.filter(item => item && typeof item === 'object' && !Array.isArray(item)) : [];
const text = value => typeof value === 'string' ? value.trim() : '';
const ident = value => typeof value === 'string' && value ? value : '';
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const shanghaiDay = ms => new Date(ms + OFFSET).toISOString().slice(0, 10);



const stateLabels = { due:'已到排期 · 等待执行', review: '待审阅', blocked: '需处理', overdue: '已过期', uncertain: '结果待核实', submitted: '已提交待审核', running: '进行中', published: '已发布', 'local-plan': '本地拟排期', 'local-queue': '本地已批准', 'platform-scheduled': '平台已排期', projected: '预计执行', paused: '计划已暂停', cancelled: '已取消' };
const priority = { published: 100, uncertain: 90, submitted: 80, running: 75, 'platform-scheduled': 70, 'local-queue': 65 };
const statusOf = row => row.status === 'published' || row.status === '已发布' || row.platformReview?.state === 'published' ? 'published'
  : ['uncertain', 'unknown', 'submitting'].includes(row.status) ? 'uncertain'
    : row.status === 'scheduled' ? 'platform-scheduled'
      : row.status === 'submitted' || row.submitted === true ? 'submitted'
      : ['running', 'publishing', 'rendering', 'selecting', 'producing'].includes(row.status) ? 'running'
        : '';



// The pending upload is the inbox target only while the unedited poster,
// workspace draft and queue still represent the exact same local edition.
function pendingEdition(run, draft, post, queue, account) {
  if (queue.length !== 1 || needsManualReview(queue[0]) || !account || post.account !== account || run.draftId !== 'ai-video-' + run.id) return false;
  const item = queue[0];
  if (!ident(item.id) || item.queueArchivedAt || item.status !== 'pending' || statusOf(item) ||
      item.sourceProductionId || draft.sourceProductionId || draft.sourceVideoId || draft.sourcePostKey || draft.postKey ||
      draft.hashtags || draft.topics?.length || post.editable === false || post.imageAvailable !== true) return false;
  const title = draft.pubTitle || draft.title;
  return !!text(title) && !!text(draft.caption) && (!draft.title || draft.title === title) &&
    post.title === title && item.title === title && post.caption === draft.caption && item.caption === draft.caption &&
    [run,draft,post,item].every(r => (!r.account || r.account === account) && !r.accountChanged &&
      !r.modified && !r.scheduledAt && !r.approval && !r.approved && !r.approvedAt && !r.platformPublishedAt &&
      !r.platformWorkId && !r.submitStartedAt && !r.submittedAt && !r.publishedUrl && !r.publishedAt &&
      !r.reschedulingRequired && !r.submitted && r.aiGenerated !== false);
}

function scheduleSlots(task, now, end) {
  const first = instant(task.nextRunAt);
  if (!task.enabled || first === null) return [];
  const slots = [first], schedule = task.schedule;
  if (!task.readOnly || !['daily', 'weekly'].includes(schedule?.type) || first >= end) return slots;
  try {
    const rule = validateTaskSchedule(schedule);
    for (const candidate of recurringTaskTimes(rule, Math.max(first, now - 1))) {
      if (candidate >= end) break;
      slots.push(candidate);
    }
  } catch { /* A malformed rule cannot invalidate the explicit nextRunAt. */ }
  return slots;
}

/**
 * Counts are deliberately overlapping: a local plan can still need review.
 * scheduled counts future seven-day slots, including labelled task projections;
 * published counts known unique content since the optional Beijing date (inclusive).
 * An invalid or absent start retains the loaded history.
 */
export function buildPulse({ state = null, automation = null, production = null, operations = null, posts = null, autopilot, now = Date.now(), since } = {}) {
  const clock = instant(now);
  if (clock === null) throw new TypeError('buildPulse requires a valid now timestamp.');
  const today = shanghaiDay(clock), start = instant(today), end = start + 7 * DAY;
  const cutoff = typeof since === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(since) && since <= today ? instant(since) : null;
  const days = Array.from({ length: 7 }, (_, index) => ({ date: shanghaiDay(start + index * DAY), items: [] }));
  const byDay = new Map(days.map(day => [day.date, day]));
  const dayIds = new Set();
  let nextChangeAt = start + DAY;
  const changesAt = at => { if (at > clock && at < nextChangeAt) nextChangeAt = at; };
  const available = {
    state: object(state) && Array.isArray(state.drafts) && Array.isArray(state.videos),
    automation: object(automation) && automation.ok !== false && Array.isArray(automation.items),
    production: object(production) && production.ok !== false && Array.isArray(production.runs),
    operations: object(operations) && operations.ok !== false && Array.isArray(operations.tasks),
    posts: Array.isArray(posts)
  };
  // Older projections omit this source. The live dashboard passes null on an
  // unsuccessful read and must not confuse that state with an empty inbox.
  if(autopilot!==undefined)available.autopilot=object(autopilot)&&autopilot.ok!==false&&Array.isArray(autopilot.runs)&&autopilot.account===state?.account;
  const sourceLabels = { state: '工作区', automation: '自动发布队列', production: '每日生产', operations: '运营任务', posts: '原创图文', autopilot:'AI 自主运营' };
  const pages = { state: 'publish', automation: 'automation', production: 'production', operations: 'operations', posts: 'douyin', autopilot:'autopilot' };
  const attention = [], attentionIds = new Set(), blocked = new Set(), waiting = new Set(), published = new Set(), scheduled = new Set();
  const breakdown = { 'local-plan': 0, 'local-queue': 0, platform: 0, production: 0, operation: 0 };
  const publishedEvidence = { platform: 0, recorded: 0 };
  const addAttention = (record, kind, severity, detail) => {
    const id = `${record.id}:${kind}`;
    if (attentionIds.has(id)) return;
    attentionIds.add(id);
    attention.push({ id, title: record.title, detail, kind, severity, page: record.page, ...record.links });
  };
  const addDay = (record, at, scheduleType, status, projected = false) => {
    if (at === null || at < start || at >= end) return;
    const id = `${record.id}:${at}`, day = byDay.get(shanghaiDay(at));
    if (dayIds.has(id)) return;
    dayIds.add(id);
    changesAt(at + 1);
    day.items.push({ id, title: record.title, kind: record.kind, status, statusLabel: stateLabels[status] || status, page: record.page, ...record.links, at: new Date(at).toISOString(), scheduleType, projected });
    if ((at >= clock || status==='due') && !['published', 'submitted', 'uncertain', 'blocked', 'overdue', 'paused', 'cancelled'].includes(status)) {
      scheduled.add(id); breakdown[scheduleType]++;
    }
  };
  for (const [source, ready] of Object.entries(available)) if (!ready) addAttention({ id: `source:${source}`, title: `${sourceLabels[source]}暂未读取`, page: pages[source] }, 'unavailable', 'info', '相关统计暂不完整；重新读取后再核对，不将缺失数据视为零条。');

  // Join only explicit lineage IDs, never titles or filenames. A draft, its
  // production run and imported queue record represent one content item.
  const nodes = [], parent = new Map();
  const find = key => { if (!parent.has(key)) parent.set(key, key); let root = key; while (parent.get(root) !== root) root = parent.get(root); while (parent.get(key) !== key) { const next = parent.get(key); parent.set(key, root); key = next; } return root; };
  const addNode = (source, row, id, aliases, links, title, rank) => {
    if (!ident(id)) return;
    const key = `${source}:${id}`, all = [key, ...aliases.filter(Boolean)];
    all.forEach(alias => parent.set(find(alias), find(key)));
    nodes.push({ id: key, source, row, title: text(title) || '未命名内容', links, page: pages[source] || (source === 'video' ? 'video' : 'publish'), kind: source === 'state' ? 'draft' : source === 'posts' ? 'post' : source, rank });
  };
  const ref = (type, id) => ident(id) ? `${type}:${id}` : '';
  if (available.state) {
    for (const row of rows(state.drafts)) addNode('state', row, row.id, [ref('draft', row.id), ref('video', row.sourceVideoId), ref('production', row.sourceProductionId), ref('posts', row.sourcePostKey || row.postKey)], { draftId: row.id }, row.pubTitle || row.title, 30);
    for (const row of rows(state.videos)) addNode('video', row, row.id, [], { videoId: row.id }, row.title, 10);
  }
  if (available.automation) for (const row of rows(automation.items)) addNode('automation', row, row.id, [ref('draft', row.sourceDraftId), ref('production', row.sourceProductionId)], { ...(ident(row.sourceDraftId) ? { draftId: row.sourceDraftId } : {}), automationId: row.id }, row.title, 70);
  if (available.production) for (const row of rows(production.runs)) addNode('production', row, row.id, [ref('draft', row.draftId), ref('video', row.videoId)], { ...(ident(row.draftId) ? { draftId: row.draftId } : {}), ...(ident(row.videoId) ? { videoId: row.videoId } : {}), productionId: row.id }, row.title || `${text(row.day)}生产任务`, 60);
  if (available.posts) for (const row of rows(posts)) addNode('posts', row, row.key, [], { postKey: row.key }, row.title, 80);
  if (available.autopilot) {
    const editions = rows(autopilot.runs);
    const drafts = new Map(), posters = new Map(), byDraft = new Map();
    if (editions.some(row => row.status === 'accepted')) {
      // Never pick one of several conflicting identities to combine formats.
      const unique = (map, key, value) => map.set(key, map.has(key) ? null : value);
      for (const node of nodes) {
        const row = node.row;
        if (node.source === 'state') unique(drafts, row.id, row);
        if (node.source === 'posts') unique(posters, row.key, node);
        if (node.source === 'automation' && ident(row.sourceDraftId)) {
          if (!byDraft.has(row.sourceDraftId)) byDraft.set(row.sourceDraftId, []);
          byDraft.get(row.sourceDraftId).push(row);
        }
      }
    }
    for (const r of editions) {
      if(!ident(r.id)||r.accountChanged)continue;
      if(r.status==='accepted'){
        // A single accepted edition may appear in both local libraries.
        // Link only unposted counterparts. A published post is not proof of video delivery.
        const draft = drafts.get(r.draftId), node = posters.get(r.postKey), post = node?.row;
        if (!draft || !post || draft.sourceEditionId !== r.id || !available.automation ||
          [draft, post].some(row => row.accountChanged || row.account && row.account !== state.account)) continue;
        const queue = byDraft.get(r.draftId) || [];
        if(draft?.status==='待检查'&&['draft','prepared'].includes(post?.status)&&r.postKey==='local_'+r.id&&!statusOf(post)&&!statusOf(draft)&&!post.proposedAt&&!draft.scheduledAt&&
          !post.reschedulingRequired&&post.imageAvailable!==false&&
          (!queue.length || pendingEdition(r,draft,post,queue,state.account))){
          const key=ref('posts',post.key);
          // Prefer the pending queue item, then the editable video draft.
          node.rank=20;
          parent.set(find(key),find(ref('draft',draft.id)));
        }
        continue;
      }
      if(beforeCutoff([r],cutoff))continue;
      const item={id:'autopilot:'+r.id,title:text(r.title)||'AI 创作',page:'autopilot',links:{runId:r.id}};
      if(r.status==='review'){
        waiting.add(item.id);
        addAttention(item,'review','info',r.video?'预览视频、封面与文案，确认后收至本地草稿。':'核对海报和文案，确认后收至本地草稿。');
      }else if(r.status==='uncertain'){
        blocked.add(item.id);
        addAttention(item,'uncertain','critical','本地收稿未确认。先核对已有草稿，不会自动重试。');
      }
    }
    if(autopilot.issue?.id&&!beforeCutoff([autopilot.issue],cutoff)){
      const failed=autopilot.issue,id='autopilot:'+failed.id;
      blocked.add(id);
      addAttention({id,page:'autopilot',title:failed.title,links:{runId:failed.id}},'blocked','warning','最近一批创作未完成，打开详情查看原因。');
    }
  }
  const groups = new Map();
  for (const node of nodes) { const id = find(node.id); if (!groups.has(id)) groups.set(id, []); groups.get(id).push(node); }
  // A matching resolution hash is authoritative. An older confirmation alone
  // cannot override an explicit negative verdict on a changed generation.
  const resolved = new Map(rows(production?.generationResolutionStatus).map(x => [x.runId, x.abandoned === true]));
  const legacy = new Set(rows(production?.generationResolutions)
    .filter(x => x.action === 'abandon-preview' && x.confirmed === true).map(x => x.runId));
  const generationAbandoned = row => resolved.get(row.id) ?? (row.previewOnly === true && legacy.has(row.id));
  const publicationUnclear = row => production?.view === 'desk' ? row.publicationUnclear : dailyPublicationUnclear(row);
  const nodeStatus = ({source,row}) => {
    if (source === 'production' && previewConflict(row)) return 'uncertain';
    const status = statusOf(row);
    if (status === 'published') return status;
    if (source === 'automation' && needsManualReview(row)) return 'uncertain';
    if (status === 'submitted') return status;
    if (source === 'automation' && row.status === 'approved') return 'local-queue';
    if (source === 'production' && (publicationUnclear(row) ||
        row.generationState === 'uncertain' && !generationAbandoned(row))) return 'uncertain';
    return source === 'state' && row.status === 'scheduled' ? '' : status;
  };

  for (const members of groups.values()) {
    if (cutoff !== null && beforeCutoff(members.map(n => n.row), cutoff)) continue;
    let groupId = members[0].id;
    for (const member of members) {
      if (member.id < groupId) groupId = member.id;
      member.status = nodeStatus(member);
      member.weight = (priority[member.status] || 0) * 100 + member.rank;
    }
    members.sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id));
    const item = members[0], { row, status } = item;
    if (members.length > 1) {
      const links = {};
      for (let i = members.length - 1; i >= 0; i--) Object.assign(links, members[i].links);
      item.links = links;
    }
    if (item.source === 'automation' && row.queueArchivedAt && !status) continue;
    const planned = item.source === 'posts' ? row.proposedAt : row.scheduledAt || row.approval?.scheduledAt;
    const at = instant(planned);
    const scheduleType = item.source === 'posts' && status === 'platform-scheduled' ? 'platform' : item.source === 'automation' ? 'local-queue' : 'local-plan';
    if (status === 'published') {
      published.add(groupId);
      const verified = item.source !== 'state' && item.source !== 'video' || row.platformReview?.state === 'published';
      publishedEvidence[verified ? 'platform' : 'recorded']++;
      // A proposal or verification time is not an actual publication timestamp.
      const actual = instant(row.platformPublishedAt || row.publishedAt);
      addDay(item, actual, scheduleType, 'published');
      continue;
    }
    if (item.source === 'production' && previewConflict(row)) {
      blocked.add(groupId);
      addAttention(item, 'uncertain', 'critical', '预览与投稿标记冲突。请查看原执行凭据，并核实平台记录，避免重复发布。');
      addDay(item, instant(row.submitStartedAt || row.startedAt) ?? at, scheduleType, 'uncertain');
      continue;
    }
    if (status !== 'uncertain' && ['cancelled', '已取消', 'skipped'].includes(row.status)) continue;
    if (status === 'submitted') { addDay(item, instant(row.submitStartedAt || row.submittedAt), scheduleType, 'submitted'); continue; }
    const generationUnknown = item.source === 'production' && row.generationState === 'uncertain';
    if (generationUnknown && generationAbandoned(row) && !publicationUnclear(row)) continue;
    if (status === 'uncertain' || generationUnknown) {
      const upload = item.source === 'production' && production?.view === 'desk' ? row.uploadReview : browserUploadReview(row);
      const detail = upload === 'draft' ? '视频可能已上传到抖音草稿箱。请先核对草稿和作品列表，不要重复上传。'
        : upload ? '上次上传结果不明。请核对抖音草稿和作品列表，不要重复上传。'
          : row.submitStartedAt || row.submittedAt || row.submitted === true ? '投稿已开始，结果尚未核实。请先检查原回执和抖音作品列表，不要重复投稿。'
            : '上次生成或提交结果尚未确认。请查看原回执并核实，不要重复生成或发布。';
      blocked.add(groupId); addAttention(item, 'uncertain', 'critical', detail);
      addDay(item, at, scheduleType, 'uncertain'); continue;
    }
    if (status === 'running') { addDay(item, instant(row.startedAt) ?? at, scheduleType, 'running'); continue; }
    if (status === 'platform-scheduled') {
      if (at === null || at < clock) {
        blocked.add(groupId); addAttention(item, 'platform-check', 'warning', at === null ? '记录为平台已排期，但没有有效发布时间；请到平台核对。' : '平台排期时间已到，请核实是否已发布；不要按本地逾期计划重新提交。');
      }
      addDay(item, at, 'platform', at !== null && at >= clock ? 'platform-scheduled' : 'uncertain'); continue;
    }
    if (item.source === 'automation' && text(row.sourceIssue)) {
      blocked.add(groupId);
      addAttention(item, 'blocked', 'warning', text(row.sourceIssue));
      if (row.status === 'approved') addDay(item, at, scheduleType, 'blocked');
      continue;
    }
    const failed = ['failed', 'blocked', 'upload-blocked', 'missed', 'interrupted', 'rejected'].includes(row.status);
    const queueApproved = item.source === 'automation' && row.status === 'approved';
    if (queueApproved && at !== null) {
      changesAt(at);
      changesAt(at + publishGraceMinutes * 60000 + 1);
    }
    const expired = row.reschedulingRequired === true || at !== null &&
      (queueApproved && automation.config?.enabled ? scheduleElapsed(at,clock) : at<clock);
    const invalidTime = !!planned && at === null;
    const queuePaused = queueApproved && (automation.config?.enabled !== true || automation.scheduler?.running === false || !!text(automation.scheduler?.error));
    const approvalError = queueApproved && approvalProblem(automation,row,state?.account,clock);
    if (failed || expired || invalidTime || approvalError || queueApproved && at === null) {
      blocked.add(groupId);
      const detail = approvalError ? approvalError
        : invalidTime || queueApproved && at === null ? '排期时间缺失或无效，请重新设置明确的北京时间。'
          : row.status === 'upload-blocked' ? '上一次上传受阻。请先核对平台记录和素材，再决定是否重新安排。'
          : expired ? '原本地计划已过期或需要重排。请核对素材与发布记录，再安排新的时间。'
            : item.source === 'video' ? (text(row.blocker) || '制作遇到问题，请查看项目记录。') : '上次处理未完成，请查看回执和素材，再决定下一步。';
      addAttention(item, expired ? 'overdue' : 'blocked', 'warning', detail);
      addDay(item, at, scheduleType, expired ? 'overdue' : 'blocked'); continue;
    }
    if (queueApproved) {
      if (queuePaused) { blocked.add(groupId); addAttention(item, 'paused', 'warning', '这条内容已批准，但本地自动发布已暂停或调度未就绪；不能确认会到点执行。'); }
      addDay(item, at, 'local-queue', queuePaused ? 'paused' : at<=clock ? 'due' : 'local-queue'); continue;
    }
    const needsReview = ['state', 'posts'].includes(item.source) || item.source === 'automation' && row.status === 'pending' || item.source === 'production' && row.status === 'preview' || item.source === 'video' && row.status === 'completed';
    if (needsReview) {
      waiting.add(groupId);
      const detail = item.source === 'posts' ? row.imageAvailable === false ? '图文素材尚不可用，请先补齐图片再审阅正文与排期。' : '请审阅原创图片、正文、目标账号及声明；拟定时间仅是本地计划。'
        : item.source === 'video' ? '成片已登记，请核对画面、声音和素材使用权限，再转入发布草稿。'
          : item.source==='automation' && automation.config?.publishChannel==='openapi' && declarationName(row)
            ? '须保留'+declarationName(row)+'声明，当前无法自动投稿。请先核对已保存的内容。'
            : '请核对素材、完整文案和目标账号。草稿或预览不等于发布授权。';
      if (item.source === 'posts' && row.imageAvailable === false) { waiting.delete(groupId); blocked.add(groupId); addAttention(item, 'missing-media', 'warning', detail); addDay(item, at, scheduleType, 'blocked'); }
      else { addAttention(item, 'review', 'info', detail); addDay(item, at, 'local-plan', 'local-plan'); }
    }
  }

  // A service warning is separate from a content count. Disabled, empty services
  // are not blockers, and old completed task runs do not become new review items.
  if (available.automation && automation.config?.enabled && (automation.scheduler?.running === false || text(automation.scheduler?.error))) addAttention({ id: 'automation:scheduler', title: '自动发布调度需要检查', page: 'automation' }, 'scheduler', 'warning', '队列已启用，但本地调度未就绪；计划尚不代表平台已经排期。');
  if (available.production) {
    const checks = rows(production.readiness?.checks).filter(check => check.state === 'blocked');
    if (production.config?.enabled && checks.length) addAttention({ id: 'production:readiness', title: '每日生产暂未就绪', page: 'production' }, 'readiness', 'warning', `请检查：${checks.map(check => text(check.label) || '运行条件').join('、')}。`);
    const next = instant(production.nextRunAt);
    if (production.config?.enabled && next !== null) {
      const consumed = new Set(rows(production.runs).filter(run => !dailyPreview(run)).map(run => run.day));
      const count = production.config.executionMode === 'daily' ? 7 : 1;
      for (let i = 0; i < count; i++) {
        const at = next + i * DAY, date = shanghaiDay(at);
        if (consumed.has(date)) continue;
        addDay({ id: `production:plan:${date}`, title: production.config.productionMode === 'ai-pet' ? '每日萌宠制作计划' : '每日内容制作计划', kind: 'production', page: 'production' }, at, 'production', checks.length ? 'blocked' : at < clock ? 'overdue' : 'projected', true);
      }
    }
  }
  if (available.operations) {
    const taskIds = new Set();
    const desk = operations.view === 'desk';
    const history = desk ? null : operationHistory(rows(operations.runs), cutoff !== null);
    for (const task of rows(operations.tasks)) {
      if (!ident(task.id) || taskIds.has(task.id)) continue;
      taskIds.add(task.id);
      const item = { id: `operation:${task.id}`, title: text(task.name) || '运营任务', kind: 'operation', page: 'operations', links: { taskId: task.id } };
      if (['cancelled', 'completed'].includes(task.status)) continue;
      if (!task.enabled && beforeCutoff([task], cutoff, desk ? task.receiptActivity : history.latest.get(task.id))) continue;
      const sourceId=task.kind==='media.wan'?task.id:task.kind==='media.wanRecover'?task.input?.taskId:null;
      if (!task.enabled && (desk ? task.recovered : sourceId && history.recovered.has(sourceId))) continue;
      if (['unknown', 'interrupted', 'failed', 'requires_action'].includes(task.status)) {
        blocked.add(item.id); addAttention(item, task.status === 'unknown' ? 'uncertain' : 'task-action', task.status === 'unknown' ? 'critical' : 'warning', task.status === 'unknown' ? '任务结果尚未确认，请查看原运行记录，不自动重试。' : '任务需要人工处理，请查看最近一次运行回执。'); continue;
      }
      const next = instant(task.nextRunAt);
      if (task.enabled && task.status !== 'running' && (next === null || next < clock)) { blocked.add(item.id); addAttention(item, 'task-schedule', 'warning', next === null ? '任务已启用，但没有有效的下次执行时间。' : '已到任务执行时间，请检查调度和运行记录；不能当作已经执行。'); }
      if (task.status === 'running') continue;
      for (const at of scheduleSlots(task, clock, end)) addDay(item, at, 'operation', operations.scheduler?.running === false ? 'paused' : at < clock ? 'overdue' : 'projected', at !== next);
    }
    if (rows(operations.tasks).some(task => task.enabled) && (operations.scheduler?.running === false || text(operations.scheduler?.error))) addAttention({ id: 'operations:scheduler', title: '运营任务调度需要检查', page: 'operations' }, 'scheduler', 'warning', '已启用任务的调度未就绪，请查看运营任务中心。');
  }
  const severityRank = { critical: 0, warning: 1, info: 2 };
  attention.sort((a, b) => severityRank[a.severity] - severityRank[b.severity] || a.id.localeCompare(b.id));
  for (const day of days) day.items.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  return {
    attention, days, counts: { waiting: waiting.size, scheduled: scheduled.size, published: published.size, blocked: blocked.size },
    ...(cutoff !== null ? { since } : {}), timezone: 'Asia/Shanghai', today, asOf: new Date(clock).toISOString(), nextChangeAt, available,
    complete: Object.values(available).every(Boolean), missingSources: Object.keys(available).filter(key => !available[key]),
    breakdown: { scheduled: breakdown, published: publishedEvidence },
    countDefinitions: {
      waiting: '已读取数据中，去重后等待内容审阅的条目；不含已提交、已发布或受阻项。',
      scheduled: '未来七个北京时间日期内，尚未过期且未暂停或受阻的计划槽位；包括本地拟排期、平台排期和明确标注的周期任务预计执行。',
      published: '已读取历史中有明确已发布状态的去重内容；人工记录与平台确认见分类统计，不以提交成功或任务完成代替。',
      blocked: '需要核实结果、修正排期或排除阻碍的去重内容及任务；服务读取提示不计为内容。',
      overlap: '待审阅内容可以同时有本地拟排期，各项不能相加作为内容总数。缺失来源不参与计数。'
    }
  };
}
