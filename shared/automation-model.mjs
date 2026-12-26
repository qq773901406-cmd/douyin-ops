// Local daily publishing queue. All schedule times use Asia/Shanghai (UTC+08:00).
export const automationStatuses = { pending: '待审批', approved: '已批准', running: '正在发布', submitted: '已提交待审核', published: '已确认发布', failed: '执行失败', uncertain: '结果待核实', missed: '已错过时间', cancelled: '已取消' };
export const editableStatuses = ['pending', 'failed', 'missed', 'cancelled'];
const reservedStatuses = ['approved', 'running', 'submitted', 'published', 'uncertain'];

// A browser upload can create a draft even when the subsequent form fill fails.
// Old queues only have the sanitized BrowserSkill message. A stale pending or
// approved label must never replace an actual transfer receipt.
export function browserUploadReview(item) {
  if (!item || item.previewOnly || item.submitStartedAt ||
      item.status !== 'uncertain' && item.status !== 'approved' && item.status !== 'skipped' && !editableStatuses.includes(item.status)) return '';
  // Daily production keeps the original receipt after a negative decision.
  // The queue moves it to reconciliationHistory instead.
  if (item.binding && item.reconciledResult === 'not-published') return '';
  if (item.uploadReview === 'draft' || item.uploadReview === 'unknown') return item.uploadReview;
  const upload = item.browserUpload, previous = item.receiptConflict?.expected?.browserUpload;
  if (upload?.uploadedAt || previous?.uploadedAt) return 'draft';
  if (previous?.startedAt && previous.effectState !== 'none') return 'unknown';
  if (upload && upload.effectState !== 'none') return 'unknown';
  if (item.approval?.publishChannel) return '';
  if (item.uploadedAt) return 'draft';
  if (item.uploadStartedAt) return 'unknown';
  if (!item.approval && !item.binding) return '';
  if (/浏览器步骤 fill 未完成/.test(item.message)) return 'draft';
  if (/浏览器步骤 upload 未完成/.test(item.message) && !/effectState=none\b/.test(item.message)) return 'unknown';
  return '';
}

// Before negative decisions archived the attempts too, the official channel
// retained the upload list across approvals. Only ignore a previous attempt
// matched to the exact approval the user already reconciled.
function unresolvedAttempts(item) {
  const attempts = item.openApiAttempts;
  if (attempts == null) return false;
  return !Array.isArray(attempts) || attempts.some(attempt =>
    !attempt?.approvedAt || !attempt.sha256 || attempt.approvedAt === item.approvedAt ||
    !Array.isArray(item.reconciliationHistory) || !item.reconciliationHistory.some(record =>
      record?.result === 'not-published' && record.previous?.approvedAt === attempt.approvedAt &&
      record.previous?.approval?.sha256 === attempt.sha256));
}

export function queueSubmissionEvidence(item) {
  return !!(item.submissionEvidence === true || item.submitStartedAt || item.submittedAt || item.submitted === true || item.published === true ||
    item.receipt || item.receiptConflict || item.evidence || item.observedSubmission || item.reconciledResult === 'published' ||
    item.platformReview || item.platformObservedAt || item.platformWorkId || item.platformUrl ||
    item.publishedAt || item.platformPublishedAt || hasWorkBinding(item) ||
    item.openApiSubmission || item.openApiReview || unresolvedAttempts(item));
}

export function queueDeliveryConflict(item) {
  return (item?.status === 'approved' || editableStatuses.includes(item?.status)) &&
    !!(queueSubmissionEvidence(item) || browserUploadReview(item) || item.uploadedAt || item.uploadStartedAt ||
       item.browserUpload && item.browserUpload.effectState !== 'none' || item.browserUpload?.uploadedAt);
}

// A routine pending platform review stays visible but does not prevent the
// next day's work. An unknown result or a conflicting receipt must be settled.
export function needsManualReview(item) {
  return item?.status === 'uncertain' || queueDeliveryConflict(item);
}

// A historical upload-only failure still protects the original asset. It
// cannot silently disable future unrelated deliveries after a review cutoff.
// Submission evidence or a contradictory approval always takes precedence.
export function blocksQueuePublication(item, config) {
  return needsManualReview(item) && (item.status !== 'failed' ||
    inReviewWindow(item, config) || queueSubmissionEvidence(item));
}

export function needsPublicationReview(item) {
  return item?.status === 'submitted' || needsManualReview(item);
}

// An upload receipt alone can still be reconciled after the user clears a
// draft. Once a public work or a tracking record exists it must be preserved.
export function hasWorkBinding(row, kind) {
  return !!(row?.platformTrackingRef || row?.publishedUrl || row?.boundWorkId || row?.boundUrl ||
    row?.platformReview?.state === 'published' || row?.openApiReview?.videoStatus === 5 ||
    row?.published === true || row?.reconciledResult === 'published' || row?.platformPublishedAt || row?.publishedAt ||
    kind === 'daily' && (row?.platformWorkId || row?.platformUrl || row?.platformReview?.state === 'pending'));
}

export function canEditPublication(item) {
  return editableStatuses.includes(item?.status) && !item.sourceIssue && !item.queueArchivedAt && !item.observedSubmission && !needsPublicationReview(item);
}

// Archiving changes visibility, never the publication state. Every row remains
// in the same ledger so tracking, duplicate checks and draft links retain it.
export const activeQueueLimit = 2000;
export const archiveBatchLimit = 500;
export function activeQueueCount(items) {
  return items.reduce((count, item) => count + (item.queueArchivedAt ? 0 : 1), 0);
}
// Collecting a draft never grants approval. A scanner directory is optional
// for a draft whose source is already known to the workbench.
export function draftQueueIssue(queue, account) {
  if (!queue?.config || !Array.isArray(queue.items)) return '暂时无法读取发布队列';
  const expected = queue.config.openApiWorkspace || queue.config.reviewWorkspace;
  if (!account || expected && expected !== account) return '请切回发布队列绑定的工作区';
  if (activeQueueCount(queue.items) >= activeQueueLimit) return '队列已满，请先归档部分记录';
  return '';
}
export function canArchivePublication(item) {
  if (item?.status === 'published') return true;
  if (!editableStatuses.includes(item?.status) || item.observedSubmission || needsPublicationReview(item)) return false;
  return !item.evidence && !item.submitStartedAt && !item.openApiSubmission && !item.submittedAt && !item.publishedUrl &&
    !item.publishedAt && !item.platformWorkId && !item.platformUrl && !item.boundWorkId && !item.boundUrl && !item.platformReview &&
    !item.uploadedAt && !item.browserUpload?.uploadedAt &&
    (!item.browserUpload?.startedAt || item.browserUpload.effectState === 'none');
}

// Only an untouched, pending copy from an accepted local edition is eligible.
// The server additionally verifies the account, draft, originals and receipts.
export function creatorPackageRun(item, config) {
  if (config?.publishChannel!=='openapi' || item?.status!=='pending' ||
      !inReviewWindow(item,config) || !canEditPublication(item) || item.approval || item.scheduledAt ||
      item.submitStartedAt || item.publishedUrl || item.browserUpload || item.openApiSubmission ||
      item.uploadedAt || item.submittedAt || item.receipt || item.aiGenerated!==true ||
      item.contentDeclaration!=='ai-generated' || typeof item.sourceDraftId!=='string') return '';
  return /^ai-video-([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/.exec(item.sourceDraftId)?.[1] || '';
}

export function reservesPublication(item) {
  return reservedStatuses.includes(item.status) || !!item.observedSubmission || needsPublicationReview(item);
}

export function matchingLocalVideo(items, sha256, accountId) {
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return;
  return items.find(item => item.localImport?.sha256 === sha256 || item.localDraftSha256 === sha256 ||
    item.expectedDraftSha256 === sha256 || accountId && reservesPublication(item) &&
      item.approval?.accountId === accountId && item.approval?.sha256 === sha256);
}

// Historical previews may lack one of these markers. None of them is
// evidence of a platform submission, even if a stale status says otherwise.
export const dailyPreview = run => run?.previewOnly === true || run?.trigger === 'preview' || run?.status === 'preview';
// A label alone doesn't reserve a publication day. An actual upload intent
// or work receipt on a preview still requires investigation before publishing.
export const previewDeliveryEvidence = run => dailyPreview(run) && !!(run.previewDeliveryEvidence ||
  queueSubmissionEvidence(run) || run.uploadedAt || run.uploadStartedAt || run.browserUpload?.uploadedAt ||
  run.browserUpload?.startedAt && run.browserUpload.effectState !== 'none');
export const previewConflict = run => dailyPreview(run) && (previewDeliveryEvidence(run) ||
  ['publishing', 'submitted', 'published', 'uncertain'].includes(run.status));
export const dailyRunStatuses = Object.freeze(['selecting', 'rendering', 'publishing', 'preview', 'submitted', 'published', 'failed', 'uncertain', 'skipped']);

// Older production ledgers can say "failed" even after the final click began.
// An explicit negative reconciliation preserves the old evidence for audit.
export function dailyPublicationUnclear(run) {
  if (dailyPreview(run)) return run.status === 'uncertain' || previewDeliveryEvidence(run);
  if (run.status === 'uncertain') return true;
  if (run.status !== 'failed' && run.status !== 'skipped') return false;
  if (run.reconciledResult === 'not-published') return hasWorkBinding(run, 'daily');
  return queueSubmissionEvidence(run) || !!browserUploadReview(run);
}

export function dailyRunReservesVideo(run) {
  return !dailyPreview(run) && (['publishing', 'submitted', 'published'].includes(run.status) ||
    dailyPublicationUnclear(run));
}

export function validateContentDeclaration(value) {
  if (value === undefined || value === null || value === '') return '';
  if (!['ai-generated', 'external-source'].includes(value)) throw new Error('内容声明无效。');
  return value;
}
export const shanghaiDay = time => new Date(Number(time) + 8 * 3600000).toISOString().slice(0, 10);
export const publishGraceMinutes = 10;
export function scheduleElapsed(at, now) {
  return !Number.isFinite(at) || !Number.isFinite(now) || now > at && (
    now-at > publishGraceMinutes*60000 || shanghaiDay(at)!==shanghaiDay(now)
  );
}
export function validReviewDay(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const start = Date.parse(day + 'T00:00:00+08:00');
  return Number.isFinite(start) && shanghaiDay(start) === day;
}
export function inReviewWindow(item, config) {
  return !config?.reviewSince || Date.parse(item.createdAt) >= Date.parse(config.reviewSince + 'T00:00:00+08:00');
}
export function openApiText({ title, caption, contentDeclaration, aiGenerated }) {
  if (contentDeclaration || aiGenerated) throw new Error('官方创建视频接口尚未提供可核实的内容声明字段，已保留声明并停止排期。');
  const text = [title, caption].filter(Boolean).join('\n');
  if ([...text].length > 1000) throw new Error('OpenAPI 标题和文案合计不能超过 1000 字（含换行）。');
  return text;
}
export function channelMatches(approval, config) {
  if (!config?.accountId || approval?.accountId !== config.accountId || !config.verifiedAt) return false;
  if (config.publishChannel === 'openapi') {
    return approval.publishChannel === 'openapi' && !!config.openApiAccountKey &&
      approval.accountKey === config.openApiAccountKey && approval.openApiWorkspace === config.openApiWorkspace;
  }
  return !approval.publishChannel && !!config.browserId && approval.browserId === config.browserId;
}

// Same checks at approval, scheduler startup, execution and on the calendar.
// Queues from before the review window feature retain their legacy behavior.
export function reviewedForSchedule(item, config) {
  if (queueDeliveryConflict(item)) return false;
  const a = item.approval;
  if (!config.reviewSince && !config.publishChannel && !a?.publishChannel) return true;
  return inReviewWindow(item, config) && a?.fromWorkbench === true &&
    a.reviewWorkspace === config.reviewWorkspace && a.reviewSince === config.reviewSince &&
    channelMatches(a, config) &&
    a.scheduleMode === 'daily-time' && Date.parse(item.approvedAt) >= Date.parse(item.createdAt) &&
    Date.parse(item.scheduledAt) > Date.parse(item.approvedAt);
}
export const defaultAutomation = () => ({ version: 1, config: { folder: '', dailyTime: '20:00', timeZone: 'Asia/Shanghai', enabled: false, browserId: '', accountId: '', verifiedAt: '' }, items: [], events: [] });
function markImportRequest(ids, id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id) ||
      ids.has(id.toLowerCase())) return false;
  ids.add(id.toLowerCase());
  return true;
}
export function normalizeAutomation(input) {
  if (!input || input.version !== 1 || !input.config || !Array.isArray(input.items) || !Array.isArray(input.events)) throw new Error('自动发布数据格式不正确，请保留原文件检查。');
  const c = input.config;
  if (c.publishChannel !== undefined || c.openApiAccountKey !== undefined || c.openApiWorkspace !== undefined) {
    if (c.publishChannel !== 'openapi' || typeof c.openApiWorkspace !== 'string' || !c.openApiWorkspace.trim() ||
      (c.reviewWorkspace && c.reviewWorkspace !== c.openApiWorkspace) || c.browserId !== '' ||
      !(c.openApiAccountKey === '' ? !c.verifiedAt : /^[a-f0-9]{64}$/.test(c.openApiAccountKey) && c.accountId && c.verifiedAt))
      throw new Error('OpenAPI 账号绑定无效，已停止读取。');
  }
  if (('reviewSince' in c || 'reviewWorkspace' in c) &&
      (!validReviewDay(c.reviewSince) || typeof c.reviewWorkspace !== 'string' || !c.reviewWorkspace.trim()))
    throw new Error('自动发布审批起始日期或工作区无效。');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(c.dailyTime) || c.timeZone !== 'Asia/Shanghai' || typeof c.enabled !== 'boolean') throw new Error('自动发布时间配置无效。');
  for (const key of ['folder', 'browserId', 'accountId', 'verifiedAt']) if (typeof c[key] !== 'string') throw new Error('自动发布设置格式无效。');
  const ids = new Set();
  const imports = new Set();
  for (const item of input.items) {
    if (!item || !/^[a-f0-9-]{36}$/.test(item.id) || ids.has(item.id) || !Object.hasOwn(automationStatuses, item.status) || typeof item.sourcePath !== 'string' || typeof item.fileName !== 'string' || typeof item.title !== 'string' || typeof item.caption !== 'string' || !Number.isFinite(item.sourceSize) || item.sourceSize <= 0 || !Number.isFinite(item.sourceMtime)) throw new Error('自动发布队列格式无效。');
    ids.add(item.id);
    if (item.expectedDraftSha256 !== undefined && (
        typeof item.sourceDraftId !== 'string' || !item.sourceDraftId.trim() ||
        typeof item.expectedDraftSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.expectedDraftSha256) ||
        item.localImport || item.localDraftSha256 || item.sourceProductionId ||
        item.approval && item.approval.sha256 !== item.expectedDraftSha256))
      throw new Error('草稿成片摘要与送审副本不一致，已停止读取。');
    if (item.localDraftSha256 !== undefined && (
        typeof item.sourceDraftId !== 'string' || !item.sourceDraftId.trim() ||
        typeof item.localDraftSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.localDraftSha256) ||
        item.localImport || item.sourceProductionId || item.approval && item.approval.sha256 !== item.localDraftSha256))
      throw new Error('送审草稿的本机副本记录不完整或与审批素材不一致。');
    if (item.localImport !== undefined) {
      const { requestId, sha256, repairs = [] } = item.localImport || {};
      if (!markImportRequest(imports, requestId) || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) ||
          !Array.isArray(repairs) || repairs.some(r => !markImportRequest(imports, r?.requestId) ||
            typeof r.fileName !== 'string' || !r.fileName || r.fileName.length > 255 ||
            typeof r.at !== 'string' || !Number.isFinite(Date.parse(r.at))) ||
          item.sourceDraftId || item.sourceProductionId || item.approval && item.approval.sha256 !== sha256)
        throw new Error('本机视频导入记录不完整或与审批副本不一致，请核对原记录。');
    }
    if (item.queueArchivedAt !== undefined && (!canArchivePublication(item) ||
        typeof item.queueArchivedAt !== 'string' || !Number.isFinite(Date.parse(item.queueArchivedAt))))
      throw new Error('发布队列的归档标记与回执不一致，请保留原记录并核实。');
    const declaration = validateContentDeclaration(item.contentDeclaration);
    if (item.aiGenerated === true && declaration !== 'ai-generated') throw new Error('AI 视频必须保留 AI 生成声明。');
    if (item.scheduleMode !== undefined && !['daily-time', 'when-ready'].includes(item.scheduleMode)) throw new Error('自动发布排期方式无效。');
    if (['approved', 'running', 'submitted', 'published', 'uncertain'].includes(item.status)) {
      const a = item.approval;
      if (!a || !/^[a-f0-9]{64}$/.test(a.sha256) || typeof a.asset !== 'string' || !a.asset || typeof a.accountId !== 'string' || !a.accountId || !Number.isFinite(Date.parse(item.scheduledAt))) throw new Error('自动发布条目缺少完整审批记录。');
      if (a.publishChannel === 'openapi') {
        if (a.fromWorkbench !== true || a.browserId || !/^[a-f0-9]{64}$/.test(a.accountKey) ||
          typeof a.openApiWorkspace !== 'string' || !a.openApiWorkspace || a.scheduleMode !== 'daily-time' ||
          a.text !== openApiText(item) || a.privateStatus !== 0)
          throw new Error('OpenAPI 审批快照不完整或文案已变化。');
      } else if (a.publishChannel !== undefined || typeof a.browserId !== 'string' || !a.browserId)
        throw new Error('自动发布条目缺少浏览器审批记录。');
      if (a.title !== item.title || a.caption !== item.caption || a.scheduledAt !== item.scheduledAt) throw new Error('视频内容或排期与审批记录不一致，已停止读取。');
      if (validateContentDeclaration(a.contentDeclaration) !== declaration) throw new Error('内容声明与审批记录不一致，已停止读取。');
      if ((a.scheduleMode || 'daily-time') !== (item.scheduleMode || 'daily-time')) throw new Error('排期方式与审批记录不一致，已停止读取。');
      validatePublishText(a.title, a.caption);
    }
  }
  return input;
}
// A recovered draft can be submitted on a later date than originally
// scheduled. Its actual submission day is the one that consumes the slot.
export function publicationDay(item) {
  const times = [item.submitStartedAt, item.submittedAt, item.observedSubmission?.startedAt,
    item.startedAt, item.scheduledAt, item.platformPublishedAt, item.publishedAt];
  const time = times.map(value => Date.parse(value)).find(Number.isFinite);
  return time === undefined ? '' : shanghaiDay(time);
}

export function queueSubmittedOn(queue, accountId, day) {
  return queue.items.some(item => item.approval?.accountId === accountId &&
    (['submitted', 'published', 'uncertain'].includes(item.status) || queueDeliveryConflict(item) && queueSubmissionEvidence(item)) &&
    publicationDay(item) === day);
}

function reservedDays(items) {
  const days = new Set();
  for (const item of items) {
    if (!reservesPublication(item)) continue;
    const day = publicationDay(item);
    if (day) days.add(day);
  }
  return days;
}

export function nextSlot(items, dailyTime, now = Date.now()) {
  return dailySlot(reservedDays(items), dailyTime, now);
}

export function nextReadySlot(items, dailyTime, now = Date.now()) {
  return readySlot(reservedDays(items), dailyTime, now);
}

export function scheduleSuggestions(items, dailyTime, now, productionDays) {
  const used = reservedDays(items);
  for (const day of productionDays) used.add(day);
  return { suggestedAt: dailySlot(used, dailyTime, now), readySuggestedAt: readySlot(used, dailyTime, now) };
}

function dailySlot(used, dailyTime, now) {
  for (let offset = 0; offset < 3660; offset++) {
    const day = shanghaiDay(now + offset * 86400000), at = new Date(`${day}T${dailyTime}:00+08:00`);
    if (at.getTime() > now + 60000 && !used.has(day)) return at.toISOString();
  }
  throw new Error('未来排期已满，请先整理队列。');
}
// A ready asset uses the next safe minute, with two minutes for the scheduler
// to observe its approval. Occupied days retain the configured daily time.
function readySlot(used, dailyTime, now) {
  const earliest = Math.ceil((now + 120000) / 60000) * 60000;
  for (let offset = 0; offset < 3660; offset++) {
    const day = shanghaiDay(earliest + offset * 86400000);
    const at = offset === 0 ? earliest : Date.parse(`${day}T${dailyTime}:00+08:00`);
    if (at > now + 60000 && !used.has(day)) return new Date(at).toISOString();
  }
  throw new Error('未来排期已满，请先整理队列。');
}
export function validatePublishText(title, caption) {
  if (typeof title !== 'string' || !title.trim() || [...title.trim()].length > 30) throw new Error('请填写 1–30 字的作品标题。');
  if (typeof caption !== 'string' || [...caption].length > 1000) throw new Error('发布文案不能超过 1000 字。');
  return { title: title.trim(), caption: caption.trim() };
}

// The platform limit is in code points. Avoid cutting a family emoji, a
// variation selector, a flag, or a letter and its accent in half.
const graphemes = typeof Intl.Segmenter === 'function' ?
  new Intl.Segmenter('zh-CN', {granularity:'grapheme'}) : null;
export function queueTitle(value) {
  const title = String(value ?? '').trim().replace(/[\r\n]+/gu,' ');
  if (title.length <= 30) return title;
  let length = 0, result = '';
  for (const entry of graphemes ? graphemes.segment(title) : title) {
    const part = graphemes ? entry.segment : entry;
    length += [...part].length;
    if (length > 30) break;
    result += part;
  }
  return result.trimEnd();
}

export function draftTopics(draft) {
  const raw = draft.hashtags ?? draft.topics ?? draft.tags;
  if (Array.isArray(raw)) return raw.filter(value => typeof value === 'string' && value.trim())
    .map(value => value.trim().replace(/^(?![#＃])/u, '#')).join(' ');
  return typeof raw === 'string' ? raw.trim().replace(/\r\n?/gu,'\n') : '';
}

const keyForTopic = value => value.normalize('NFKC').toLowerCase();
const topicPattern = /[#＃]([^\s#＃，。！？、,.!?:：；;（）()【】「」《》“”‘’"'<>]+)/gu;
function captionWithTopics(body, topics) {
  if (!topics) return body;
  // Preserve free-form notes verbatim. Only reformat a list of explicit tags.
  if (topics.replace(topicPattern,'').replace(/[\s,，、;；]/gu,'')) {
    return body === topics || body.endsWith('\n' + topics) ? body : [body,topics].filter(Boolean).join('\n\n');
  }
  const present = new Set();
  const caption = body.replace(/https?:\/\/\S+/giu,'');
  for (const [,name] of caption.matchAll(topicPattern)) present.add(keyForTopic(name));
  const extra = [];
  for (const [tag,name] of topics.matchAll(topicPattern)) {
    const key = keyForTopic(name);
    if (!present.has(key)) extra.push(tag);
    present.add(key);
  }
  return [body,extra.join(' ')].filter(Boolean).join('\n\n');
}

// Draft titles may be longer than the browser publisher accepts. The planner,
// queue and any handoff check must agree on the exact text awaiting approval.
export function draftPublishCopy(draft, fallback = '') {
  const text = value => String(value ?? '').trim().replace(/\r\n?/gu, '\n');
  const raw = (text(draft.pubTitle) || text(draft.title) || text(fallback)).replace(/\n+/gu,' ');
  const title = queueTitle(raw);
  const body = text(draft.caption);
  const caption = captionWithTopics(body, draftTopics(draft));
  return { title, caption, shortened:raw !== title, titleLength:[...raw].length, captionLength:[...caption].length };
}
