import { metricKeys, metricValue, validateMetric, isPlatformMetric } from './workspace-actions.mjs';
import { shopPlatforms } from './shop-products.mjs';
import { beijingTaskInput, taskInstant, validCalendarDay } from './task-time.mjs';

export function metricSummary(row) {
  const number = (key, suffix = '') => {
    const value = metricValue(row[key], key);
    return value == null ? '—' : value + suffix;
  };
  const extra = [['saves', '收藏'], ['followers', '新增粉丝'], ['retention', '5 秒留存', '%'],
    ['conversion', '粉丝转化', '%'], ['baseline', '播放基线']]
    .filter(([key]) => metricValue(row[key], key) != null)
    .map(([key, label, suffix]) => label + ' ' + number(key, suffix));
  return ['播放 ' + number('plays'), '完播率 ' + number('completion', '%'),
    '点赞 ' + number('likes'), '评论 ' + number('mComments'), '分享 ' + number('shares'), ...extra].join('，') +
    '。\n' + (row.reflection?.trim() || '待补充复盘。');
}

// Use the chosen draft only for its explicit platform. A manually entered
// number never acquires a platform work ID, verified owner or review receipt.
export function manualMetric(input, drafts, { source = 'manual', createdAt = new Date().toISOString() } = {}) {
  validateMetric(input);
  const draftId = input.draftId || '';
  const linked = draftId ? drafts.filter(row => row.id === draftId) : [];
  if (draftId && linked.length !== 1) throw new Error('没有找到唯一的关联作品，请重新选择。');
  const linkedPlatform = linked[0]?.platform || '';
  if (input.platform && !Object.hasOwn(shopPlatforms, input.platform)) throw new Error('请选择有效的作品平台。');
  if (input.platform && linkedPlatform && input.platform !== linkedPlatform) throw new Error('平台与所选作品不一致，请重新核对。');
  if (input.mPublished && !validCalendarDay(input.mPublished)) throw new Error('请填写有效的发布日期。');
  const collectedAt = input.observedAt ? taskInstant(input.observedAt) : createdAt;
  if (Date.parse(collectedAt) > Date.parse(createdAt)) throw new Error('观察时间不能晚于当前时间。');
  const row = { mTitle: (input.mTitle || input.title).trim(), draftId, source, createdAt, collectedAt,
    date: beijingTaskInput(collectedAt).slice(0, 10), reflection: input.reflection?.trim() || '' };
  const platform = linkedPlatform || input.platform;
  if (platform) row.platform = platform;
  if (input.mPublished) row.mPublished = input.mPublished;
  for (const key of metricKeys) {
    if (metricValue(input[key], key) !== null) row[key] = typeof input[key] === 'string' ? input[key].trim() : input[key];
  }
  return row;
}

export function addMetricWithReview(state, input, id, options) {
  const metric = { ...manualMetric(input, state.drafts, options), id: id() };
  const record = { id: id(), metricId: metric.id, type: '复盘', category: '复盘',
    title: metric.mTitle, summary: metricSummary(metric), draftId: metric.draftId,
    ...(metric.platform ? { platform: metric.platform } : {}), createdAt: metric.createdAt, date: metric.date };
  state.metrics.push(metric);
  state.records.push(record);
  return metric;
}

export function editMetric(state, current, data, updatedAt = new Date().toISOString()) {
  if (isPlatformMetric(current)) {
    current.reflection = data.reflection?.trim() || '';
    current.updatedAt = updatedAt;
    return;
  }
  const next = { ...current, updatedAt };
  if (data.mTitle !== undefined) next.mTitle = data.mTitle.trim();
  if (data.reflection !== undefined) next.reflection = data.reflection.trim();
  for (const key of metricKeys) if (Object.hasOwn(data, key)) next[key] = data[key];
  validateMetric(next);
  // Leave independently edited notes untouched.
  const notes = state.records.filter(row => row.metricId === current.id);
  if (notes.length === 1 && notes[0].title === current.mTitle && notes[0].summary === metricSummary(current)) {
    Object.assign(notes[0], { title: next.mTitle, summary: metricSummary(next), updatedAt });
  }
  Object.assign(current, next);
}
