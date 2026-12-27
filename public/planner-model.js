import { draftIdentityLock, fileDeclaration, isDouyinVideoDraft, localVideoHash, publicationEvidence, sameDraftIdentity, workspaceVideoIndex } from '../shared/publish-target.mjs';
import { videoAttachment, videoLabel } from '../shared/local-video.mjs';
import { linkedCovers } from '../shared/video-covers.mjs';
import { localDay, localInput } from './workspace-ui.js';
import { automationStatuses, draftTopics } from '../shared/automation-model.mjs';

export const statuses = ['待人工准备', '待检查', '可发布', '已发布'];
export const blank = () => ({
  platform: 'douyin', pubTitle: '', format: '视频', asset: '', cover: '', caption: '', hashtags: '',
  scheduledAt: '', publishedUrl: '', status: '待人工准备', ck1: false, ck2: false, ck3: false
});

export function editDraft(draft) {
  const values = { ...draft, pubTitle: draft.pubTitle || draft.title, hashtags: draftTopics(draft) };
  delete values.proposedDeclaration;
  if (draft.localCovers) values.localCovers = structuredClone(draft.localCovers);
  if (draft.localVideo) values.localVideo = structuredClone(draft.localVideo);
  for (const [key, fallback] of Object.entries(blank())) {
    values[key] = typeof fallback === 'boolean' ? draft[key] === true : String(values[key] ?? fallback);
  }
  values.scheduledAt = localInput(draft.scheduledAt);
  if (!statuses.includes(values.status)) values.status = '待人工准备';
  return values;
}

export function changedChecks(previous, next) {
  const changed = (...names) => names.some(key => previous[key] !== next[key]);
  if (changed('asset','platform','format')) return ['ck1','ck2','ck3'];
  const declaration = changed('proposedDeclaration') && (previous.proposedDeclaration || next.proposedDeclaration);
  const reset = [];
  if (declaration || changed('cover')) reset.push('ck1');
  if (declaration || changed('pubTitle','caption','hashtags','cover')) reset.push('ck2');
  if (changed('scheduledAt')) reset.push('ck3');
  return reset;
}

export function copyNeedsNewVideo(current, values, metrics, queued = false) {
  const lock=draftIdentityLock(current,metrics,queued);
  return ((current?.format || '视频') === '视频' || values.format === '视频') &&
    (!current || !!lock || !!publicationEvidence(values,metrics));
}

export function declarationInfo(values, inherited = '') {
  const saved = fileDeclaration(values);
  const linked = values.format === '视频' && localVideoHash(values);
  const proposed = linked && values.proposedDeclaration || '';
  const known = linked && inherited || '';
  const conflict = !!(saved && known && saved !== known || proposed && (known || saved) && proposed !== (known || saved));
  return { source:saved || known, effective:saved || known || proposed, conflict };
}

function applyDeclaration(draft, values, declarations, lock) {
  if (draft.format !== '视频' || !localVideoHash(draft) || lock && lock !== 'archive') return;
  const prior = declarations?.get(localVideoHash(draft));
  const proposed = values.proposedDeclaration;
  if (proposed && !['ai-generated','external-source'].includes(proposed)) throw new Error('内容声明无效。');
  const { effective, conflict } = declarationInfo({ ...draft, proposedDeclaration:proposed }, prior);
  if (conflict) throw new Error('相同视频的内容声明存在冲突，请核对原稿。');
  if (effective) {
    draft.contentDeclaration = effective;
    if (effective === 'ai-generated') draft.aiGenerated = true;
  }
}

// Only the editor fields and the product image selection may be changed by a
// form. Receipts and source IDs always come from the latest workspace record.
export function saveDraft({ current, values, metrics, declarations, asNew = false, queued = false, id, now }) {
  const lock=draftIdentityLock(current,metrics,queued);
  if (!asNew && !sameDraftIdentity(current,values,lock))
    throw new Error('原稿已关联制作或投稿记录，请另存新草稿后再换片或更改平台。');
  const draft = { ...(asNew ? {} : current), id, updatedAt: now };
  draft.date = !asNew && current?.date || new Date(now).toLocaleDateString('zh-CN');
  for (const key of Object.keys(blank())) draft[key] = values[key];
  draft.scheduledAt = !asNew && current?.scheduledAt && values.scheduledAt === localInput(current.scheduledAt)
    ? current.scheduledAt : values.scheduledAt ? new Date(values.scheduledAt).toISOString() : '';
  // Keep the saved file identity authoritative for an unchanged path. Copies
  // need the attachment before checking that their covers belong to this film.
  const sameVideo = current?.asset === draft.asset && current?.format !== '图文';
  if (!lock && current?.sourceVideoId && (!sameVideo || draft.format!=='视频')) delete draft.sourceVideoId;
  if (!sameVideo || draft.format !== '视频' || asNew || !current.localVideo && !lock) {
    delete draft.localVideo;
    const upload = videoAttachment(draft.asset,sameVideo && current.localVideo ? current.localVideo : values.localVideo);
    if (upload && draft.format === '视频') draft.localVideo = upload;
  }
  const covers = linkedCovers({...draft,localCovers:values.localCovers});
  if (covers) draft.localCovers = covers;
  else if (values.localCovers && draft.format==='视频' && !asNew)
    throw new Error('本机封面与视频不匹配，请重新选帧或取消关联。');
  else delete draft.localCovers;
  if (Array.isArray(values.images)) draft.images = structuredClone(values.images);
  if (asNew) {
    const fresh = copyNeedsNewVideo(current, values, metrics, queued);
    if (fresh) { draft.asset = ''; draft.cover = ''; delete draft.localVideo; delete draft.localCovers; }
    if (draft.format === '视频') delete draft.images;
    for (const key of ['sourceProductId', 'sourceProductIds', 'contentDeclaration', 'aiGenerated']) {
      const source = current || values;
      if (Object.hasOwn(source, key)) draft[key] = structuredClone(source[key]);
    }
    Object.assign(draft, { status: '待人工准备', publishedUrl: '', scheduledAt: '', ck1: false, ck2: false, ck3: false });
    if (!fresh) applyDeclaration(draft, values, declarations, lock);
    return draft;
  }
  applyDeclaration(draft, values, declarations, lock);
  if (current && current.status !== values.status) {
    if (publicationEvidence({ status: current.status }) === 'submission')
      draft.previousSubmission = { status: current.status, recordedAt: now };
    if (current.status === '已发布' && !current.publishedAt) draft.priorPublishedMark = true;
  }
  if (current?.publishedUrl && current.publishedUrl !== values.publishedUrl)
    draft.priorPublishedUrl = current.publishedUrl;
  if (values.status === '已发布' && !draft.publishedAt && !draft.priorPublishedMark) draft.publishedAt = now;
  return draft;
}

export function indexDraftQueue(data, account) {
  if (data?.workspaceMismatch || (data?.account && data.account !== account))
    throw new Error('请切回发布队列绑定的工作区查看状态。');
  if (!data?.ok || !data.revision || !Array.isArray(data.items) || data.account !== account)
    throw new Error('无法读取草稿的送审状态。');
  const index = new Map();
  for (const row of data.items) {
    if (!row?.sourceDraftId) continue;
    const key = row.sourceDraftId;
    if (index.has(key)) {
      index.set(key, { label:'多条记录待核对', page:'automation', attention:true });
      continue;
    }
    const state = row.needsReview ? '结果待核实'
      : Object.hasOwn(automationStatuses, row.status) ? automationStatuses[row.status] : '状态待核对';
    const flags = [];
    if (row.archived) flags.push('已归档');
    else if (row.historical) flags.push('历史记录');
    flags.push(state);
    if (row.sourceIssue) flags.push('原稿待核对');
    if (row.status === 'approved') {
      const at = Date.parse(row.scheduledAt);
      if (Number.isFinite(at)) flags.push('北京时间 ' + new Date(at + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' '));
      if (!data.enabled) flags.push('调度已暂停');
    }
    index.set(key, { label:flags.join(' · '), page:/^[a-f0-9-]{36}$/.test(row.id) ? 'automation?record=' + row.id : 'automation',
      attention: !!(row.needsReview || row.sourceIssue || ['failed','uncertain','missed'].includes(row.status)) });
  }
  return index;
}

export const draftStamp = draft => draft.platformPublishedAt || draft.publishedAt || draft.scheduledAt;
const normalize = value => String(value ?? '').normalize('NFKC').trim().toLowerCase();

export function plannerRows(state, { query = '', status = '', day = '', queue = new Map(), platforms = {}, now = Date.now() } = {}) {
  const { metricDrafts, originals, declarations, recorded } = workspaceVideoIndex(state);
  const activeIds = new Set(state.drafts.map(d => d.id));
  const terms = normalize(query).split(/\s+/).filter(Boolean);
  const items = [];
  for (const draft of state.drafts) {
    if (status && draft.status !== status) continue;
    const receipt = queue.get(draft.id);
    const platform = platforms[draft.platform || 'douyin'] || draft.platform || '抖音';
    if (terms.length) {
      const search = normalize([draft.pubTitle || draft.title, draft.caption, draftTopics(draft), platform,
        draft.asset, videoLabel(draft), draft.status, receipt?.label].join(' '));
      if (terms.some(term => !search.includes(term))) continue;
    }
    const stamp = draftStamp(draft);
    const time = Date.parse(stamp);
    const key = Number.isFinite(time) ? localDay(new Date(time)) : '';
    if (day && day !== key) continue;
    const hash = localVideoHash(draft);
    const evidence = publicationEvidence(draft, metricDrafts);
    const previous = !evidence && isDouyinVideoDraft(draft) && (originals.get(hash) || (recorded.has(draft.id) && draft.id));
    const duplicate = previous ? { id:activeIds.has(previous) && previous !== draft.id ? previous : '' } : null;
    const requiredDeclaration = declarations.get(hash);
    const late = !receipt && !evidence && !duplicate && time < now;
    items.push({ draft, stamp, key, platform, receipt, evidence, late, duplicate, requiredDeclaration, rank:Number.isFinite(time) ? time : Infinity });
  }
  return items.sort((a, b) => a.rank - b.rank);
}
