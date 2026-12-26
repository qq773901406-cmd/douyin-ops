export function isDouyinVideoDraft(draft) {
  return !!draft && (draft.platform || 'douyin') === 'douyin' && (draft.format || '视频') === '视频';
}

export function assertDouyinVideoDraft(draft) {
  if (!isDouyinVideoDraft(draft)) throw Object.assign(new Error('自动发布队列只支持抖音视频；其他平台或图文请使用对应发布流程。'), { status: 400 });
}

// A manual change to the planning status must not erase evidence of a submission.
const submittedStates = new Set([
  '已发布', '已提交', '已提交待审核', '提交中', '发布中', '待核实', '结果待核实',
  'published', 'submitted', 'submitting', 'publishing', 'uncertain', 'unknown', 'platform-scheduled', '平台已排期'
]);
export function publicationEvidence(draft, metrics) {
  if (!draft) return '';
  if (draft.platformPublishedAt || draft.platformReview || draft.platformTrackingRef ||
    draft.platformWorkId || draft.platformUrl || draft.boundWorkId || draft.boundUrl ||
    draft.id && (metrics instanceof Set ? metrics.has(draft.id) : Array.isArray(metrics) && metrics.some(row =>
      row?.draftId === draft.id && row.platformWorkId && (!row.platform || row.platform === 'douyin' || row.platform === '抖音'))))
    return 'platform';
  if (draft.submitStartedAt || draft.submittedAt || draft.submitted === true || draft.reconciledResult === 'published' ||
    draft.previousSubmission || (draft.status !== '已发布' && submittedStates.has(draft.status))) return 'submission';
  if (draft.status === '已发布' || draft.publishedAt || String(draft.publishedUrl || '').trim() ||
    draft.priorPublishedUrl || draft.priorPublishedMark) return 'manual';
  return '';
}

export function publicationRecorded(draft, metrics) {
  return !!publicationEvidence(draft, metrics);
}

// A receipt describes one destination and one file. Rewriting either on
// the same draft would also leave the historical hash available for reuse.
export function draftIdentityLock(row, metrics, queued=false) {
  if (!row) return '';
  if (publicationRecorded(row,metrics) || row.id && Array.isArray(metrics) &&
      metrics.some(m=>m?.draftId===row.id && m.platformWorkId)) return 'receipt';
  if (queued) return 'queue';
  if (row.sourceEditionId || row.sourceProductionId || row.handoffManifestId) return 'managed';
  if (row.sourceMediaTaskId) return 'archive';
  return '';
}

export function sameDraftIdentity(current, next, lock) {
  if (!lock) return true;
  return ((current.platform || 'douyin')===(next.platform || 'douyin')) &&
    (current.format || '视频')===(next.format || '视频') && (current.asset || '')===(next.asset || '');
}

// A local attachment identifies the bytes the app saw on import. An edited
// path with stale metadata is never evidence about its replacement.
export function localVideoHash(row) {
  const file = row?.localVideo;
  return row?.asset && file && (file.path === undefined || file.path === row.asset) &&
    typeof file.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(file.sha256) ? file.sha256 : '';
}

export function fileDeclaration(row) {
  if (row?.aiGenerated === true || row?.contentDeclaration === 'ai-generated') return 'ai-generated';
  return row?.contentDeclaration === 'external-source' ? 'external-source' : '';
}

// Declarations describe a file, whereas a submission belongs to a platform
// and account. Never turn a manual association into a receipt for a new row.
export function workspaceVideoIndex(wb, recorded = new Set()) {
  const belongs = row => row && (!row.account || row.account === wb.account);
  const declarations = new Map(), linkedHashes = new Set(), originals = new Map(), metricDrafts = new Set();
  const drafts = [...(wb.drafts || [])], videos = [...(wb.videos || [])], metrics = [...(wb.metrics || [])];
  for (const e of wb.trash || []) {
    if (!belongs(e) || !e.item) continue;
    if (e.collection === 'drafts') drafts.push(e.item);
    if (e.collection === 'videos') videos.push(e.item);
    if (e.collection === 'metrics') metrics.push(e.item);
  }
  for (const m of metrics) {
    if (belongs(m) && m.draftId && m.platformWorkId && (!m.platform || m.platform === 'douyin' || m.platform === '抖音'))
      metricDrafts.add(m.draftId);
  }
  for (const id of metricDrafts) recorded.add(id);
  function remember(row) {
    if (!belongs(row)) return '';
    const hash = localVideoHash(row), declaration = fileDeclaration(row);
    if (hash && declaration && declarations.get(hash) !== 'ai-generated') declarations.set(hash, declaration);
    return hash;
  }
  for (const row of videos) remember(row);
  for (const row of drafts) {
    const hash = remember(row);
    if (!belongs(row) || !isDouyinVideoDraft(row) || !publicationRecorded(row, recorded)) continue;
    if (row.id) recorded.add(row.id);
    if (hash) {
      linkedHashes.add(hash);
      if (row.id && !originals.has(hash)) originals.set(hash, row.id);
    }
  }
  return { declarations, linkedHashes, recorded, originals, metricDrafts };
}
