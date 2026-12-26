import { beijingTaskInput, parseZonedTime, validCalendarDay } from './task-time.mjs';
import { metricValue } from './workspace-actions.mjs';

export const measurementLabels = Object.freeze({
  plays: '播放', likes: '点赞', mComments: '评论', shares: '分享', saves: '收藏', followers: '新增粉丝',
  completion: '完播率', retention: '5 秒留存', conversion: '粉丝转化', coins: '投币', danmaku: '弹幕', baseline: '播放基线'
});
export const measurements = Object.keys(measurementLabels).filter(key => key !== 'baseline');

export function metricPlatformOf(drafts = []) {
  const byDraft = new Map();
  for (const draft of drafts) {
    if (!draft?.id) continue;
    byDraft.set(draft.id, byDraft.has(draft.id) ? 'conflict' : draft.platform);
  }
  const normalized = value => {
    const key = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (key === '抖音') return 'douyin';
    if (key === 'b站' || key === 'b 站' || key === '哔哩哔哩') return 'bilibili';
    return key;
  };
  return row => {
    const source = row.source === 'bilibili-tracking' ? 'bilibili' : row.source === 'douyin-tracking' ? 'douyin' : '';
    const platform = normalized(row.platform);
    const draft = normalized(byDraft.get(row.draftId));
    if (source && platform && source !== platform || draft && (platform || source) && draft !== (platform || source)) return 'conflict';
    return source || platform || draft;
  };
}

// A date-only legacy note is a Beijing calendar day, not midnight UTC.
// Never use the import time in place of an explicit but invalid observation.
export function metricTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) return NaN;
  value = value.trim();
  const day = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(value);
  if (day) {
    const date = day[1] + '-' + day[2].padStart(2, '0') + '-' + day[3].padStart(2, '0');
    return validCalendarDay(date) ? Date.parse(date + 'T00:00:00+08:00') : NaN;
  }
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(value)) value += '+08:00';
  return parseZonedTime(value);
}

export function observationTime(row, key) {
  const instant = key && row.metricObservedAt?.[key] || row.collectedAt || row.observedAt;
  if (instant) return metricTimestamp(instant);
  const created = metricTimestamp(row.createdAt);
  if (!row.date) return created;
  const day = metricTimestamp(row.date);
  if (!Number.isFinite(day)) return created;
  // History written by older workspaces often has both a display date and a
  // more precise creation time. Keep that precision only for the same day.
  return created >= day && created < day + 86400000 ? created : day;
}

export function observationLabel(row, key) {
  const time = observationTime(row, key);
  if (!Number.isFinite(time)) return '';
  const raw = key && row.metricObservedAt?.[key] || row.collectedAt || row.observedAt || row.createdAt;
  const label = beijingTaskInput(time).replace('T', ' ');
  return time === metricTimestamp(raw) && /[T ]\d{2}:\d{2}/.test(raw) ? label : label.slice(0, 10);
}

export function measuredInteractions(row) {
  const values = ['likes', 'mComments', 'shares'].map(key => metricValue(row[key], key));
  if (values.includes(null)) return null;
  const total = values.reduce((sum, n) => sum + n, 0);
  return Number.isSafeInteger(total) ? total : null;
}
