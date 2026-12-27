import { blank, editDraft, statuses } from './planner-model.js';
import { linkedCovers } from '../shared/video-covers.mjs';
import { videoAttachment } from '../shared/local-video.mjs';

export const oldPlannerKey = 'doufeng.publish-editor.v1';
export const plannerKey = account => 'doufeng.publish-editor.v2.' + JSON.stringify(account || '');

// Media files live on disk. Save editable fields only, never a second source
// of truth for receipts, origin IDs or approval decisions.
export function plannerCache(account, id, baseline, values) {
  const fields = {};
  for (const key of Object.keys(blank())) fields[key] = values[key];
  const upload = videoAttachment(fields.asset,values.localVideo);
  if (upload && fields.format==='视频') {
    fields.localVideo = upload;
    if (['ai-generated','external-source'].includes(values.proposedDeclaration))
      fields.proposedDeclaration = values.proposedDeclaration;
  }
  fields.localCovers = linkedCovers(values);
  if (values.localCovers && fields.format==='视频' && !fields.localCovers)
    throw new Error('封面记录不完整，请重新选择或取消关联。');
  if (Array.isArray(values.images)) fields.images = values.images;
  return JSON.stringify({ account, id, baseline, values:fields });
}

export function readPlannerCache(state, storage) {
  const account = state.account || '';
  const key = plannerKey(account);
  const stored = storage.getItem(key);
  const legacy = stored === null;
  const source = legacy ? oldPlannerKey : key;
  const raw = legacy ? storage.getItem(oldPlannerKey) : stored;
  if (raw === null) return null;
  let cache;
  const unrecovered = { source, problem:'这份暂存格式不完整。可先导出原文，再清除暂存。' };
  try { cache = JSON.parse(raw); } catch { return unrecovered; }
  const original = cache?.id && state.drafts.find(d => d.id === cache.id);
  const matches = original && JSON.stringify(original) === cache.baseline;
  if (legacy && !matches) return { source, problem:'发现一份旧版暂存，无法确认所属工作区。已保留原文，未填入表单。' };
  if (!legacy && cache?.account !== account) return unrecovered;
  if (!cache?.values || typeof cache.values !== 'object' || Array.isArray(cache.values) ||
    cache.id !== null && (typeof cache.id !== 'string' || !cache.id || typeof cache.baseline !== 'string') ||
    !cache.id && cache.baseline != null) return unrecovered;
  const values = original ? editDraft(original) : blank();
  for (const [key, fallback] of Object.entries(blank())) {
    if (!Object.hasOwn(cache.values,key)) continue;
    if (typeof cache.values[key] !== typeof fallback) return unrecovered;
    values[key] = cache.values[key];
  }
  if (!statuses.includes(values.status) || !['图文','视频'].includes(values.format)) return unrecovered;
  if (values.format!=='视频') delete values.localVideo;
  else if (original?.asset !== values.asset || original?.format==='图文' || !original?.localVideo) {
    delete values.localVideo;
    if (cache.values.localVideo) {
      const upload = videoAttachment(values.asset,cache.values.localVideo);
      if (!upload) return unrecovered;
      values.localVideo = upload;
    }
  }
  if (cache.values.proposedDeclaration) {
    const upload = videoAttachment(values.asset,values.localVideo);
    if (!upload || upload.sha256 !== cache.values.localVideo?.sha256 ||
        !['ai-generated','external-source'].includes(cache.values.proposedDeclaration)) return unrecovered;
    values.proposedDeclaration = cache.values.proposedDeclaration;
  }
  if (Object.hasOwn(cache.values,'localCovers')) {
    const covers = linkedCovers({ ...values, localCovers:cache.values.localCovers });
    if (!covers && cache.values.localCovers !== null) return unrecovered;
    if (covers) values.localCovers = covers;
    else delete values.localCovers;
  } else if (original?.asset !== values.asset || values.format!=='视频') delete values.localCovers;
  if (Array.isArray(cache.values.images)) values.images = cache.values.images;
  return { source, id:cache.id, baseline:cache.baseline, values, stale:!!cache.id && !matches };
}
