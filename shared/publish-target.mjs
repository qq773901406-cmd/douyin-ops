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
export function publicationRecorded(draft, metrics) {
  if (submittedStates.has(draft.status) || draft.publishedAt || String(draft.publishedUrl || '').trim() ||
    draft.submitStartedAt || draft.submitted === true || draft.reconciledResult === 'published' ||
    draft.platformPublishedAt || draft.platformReview || draft.platformTrackingRef ||
    draft.platformWorkId || draft.platformUrl || draft.boundWorkId || draft.boundUrl) return true;
  return !!draft.id && Array.isArray(metrics) && metrics.some(row =>
    row?.draftId === draft.id && row.platformWorkId && (!row.platform || row.platform === 'douyin' || row.platform === '抖音'));
}
