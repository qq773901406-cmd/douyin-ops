import { metricPlatformOf, metricTimestamp } from '../workbuddy/connector/lib/metric-observation.mjs';

// Follows attributed to a work and changes to the account's follower total
// are different measurements. Never derive one from the other.
const rows = input => Array.isArray(input) ? input.filter(row => row && typeof row === 'object') : [];
const text = value => typeof value === 'string' ? value.trim() : '';

function count(value) {
  if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function workKey(value) {
  if (Number.isSafeInteger(value)) value = String(value);
  return typeof value === 'string' && /^[1-9]\d{0,31}$/.test(value) ? value : '';
}
function instant(value) {
  const ms = typeof value === 'number' ? value : value instanceof Date ? value.getTime() :
    typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(value) ? metricTimestamp(value) : NaN;
  return Number.isFinite(ms) && ms >= 0 && ms <= 8.64e15 ? ms : null;
}
const rate = (plays, followers) => plays > 0 && followers !== null ? Math.round(followers * 100000 / plays) / 100 : null;
function totals(works) {
  function sum(field) {
    if (!works.length) return null;
    return count(works.reduce((n, work) => n + work[field], 0));
  }
  const plays = sum('plays'), followers = sum('followers');
  return { works: works.length, plays, followers, perK: rate(plays, followers) };
}
function compare(variants, samples) {
  const { A, B } = variants;
  const hold = reason => ({ preferredVariant: '', reason });
  for (const key of ['A', 'B']) {
    const unique = new Set(samples[key].map(row => row.runId));
    if (unique.size < 3 || variants[key].plays < 1000 || variants[key].perK === null) {
      return hold('同系列 A、B 各需至少 3 份独立稿件、1000 次播放，且播放和吸粉须同时采集。建议继续交替测试。');
    }
  }
  if (A.followers + B.followers < 10) return hold('两组累计吸粉不足 10 人，继续采样，暂不优先任何一组。');
  const a = A.followers * 1000 / A.plays, b = B.followers * 1000 / B.plays;
  if (Math.abs(a - b) < Math.max(1, Math.min(a, b) * 0.2)) return hold('每千播放吸粉差距不足 1 人或相对差距不足 20%，暂时保持交替。');
  const preferredVariant = a > b ? 'A' : 'B';
  return { preferredVariant, reason: `本系列 A、B 每千播放分别吸粉 ${A.perK}、${B.perK} 人。下一轮可优先复测 ${preferredVariant}，观察时长和流量差异仍可能影响结果。` };
}

export function growthMetrics({ state = {}, posts = [], runs = [], now = Date.now(), seriesId = '', observations = [] } = {}) {
  const today = instant(now) ?? Date.now();
  const account = text(state.account);
  const binding = text(state.douyinAccountId) || text(state.accountId);
  const platformOf = metricPlatformOf(rows(state.drafts));
  const douyin = row => {
    const platform = platformOf(row);
    return !platform || platform === 'douyin';
  };
  const metrics = rows(state.metrics).filter(douyin);
  const owners = new Set(metrics.map(row => text(row.accountId)).filter(Boolean));
  const ambiguous = !binding && owners.size > 1;
  const active = run => run && account && text(run.account) === account;
  const byId = new Map(), byDraft = new Map(), byPost = new Map(), drafts = new Map();
  for (const run of rows(runs)) {
    if (!text(run.id)) continue;
    byId.set(run.id, run);
    if (run.draftId) byDraft.set(run.draftId, run);
    if (run.postKey) byPost.set(run.postKey, run);
  }
  for (const draft of rows(state.drafts)) if (draft.id) drafts.set(draft.id, draft);

  // Work IDs are kept as decimal strings. Never match by title, date or nickname.
  // Each source owns its own time series. A partial refresh cannot displace an
  // earlier complete pair, nor can it lend a value to a different observation.
  const worksById = new Map();
  const confidence = { manual: 1, post: 2, history: 3, tracking: 4 };
  function record(workId, run, title, source, values, observedAt, key = workId, stream = source) {
    if (!key || (run && !active(run))) return;
    const times = values.metricObservedAt;
    const at = field => instant(times == null ? observedAt : times[field]);
    const viewField = source === 'post' ? 'views' : 'plays';
    const points = [[at(viewField), 'plays', count(values[viewField])], [at('followers'), 'followers', workId ? count(values.followers) : null]];
    if (!times && instant(observedAt) > today) return;
    const work = worksById.get(key) || { workId: workId || null, title: '', runs: new Map(), points: new Map(), source };
    worksById.set(key, work);
    work.title ||= text(title).slice(0, 180);
    if (run) work.runs.set(run.id, run);
    for (const [time, key, value] of points) {
      if (time === null || time > today || value === null) continue;
      const id = stream + ':' + time;
      const point = work.points.get(id) || { source, time, plays: null, followers: null, conflicts: new Set() };
      // A later array position is not evidence for resolving two conflicting
      // values at the same time. Keep the other fields, and any older pair.
      if (point[key] !== null && point[key] !== value) point.conflicts.add(key);
      point[key] = point.conflicts.has(key) ? null : value;
      work.points.set(id, point);
    }
  }

  for (const row of metrics) {
    const draft = drafts.get(row.draftId);
    if (draft && !douyin(draft)) continue;
    const owner = text(row.accountId);
    if (owner && (ambiguous || binding && owner !== binding)) continue;
    const workId = workKey(row.platformWorkId || draft?.platformWorkId);
    if (draft?.platformWorkId && workId !== workKey(draft.platformWorkId)) continue;
    const run = byDraft.get(row.draftId) || byId.get(draft?.sourceEditionId);
    if (draft?.sourceEditionId && run?.id !== draft.sourceEditionId || run?.draftId && run.draftId !== row.draftId) continue;
    if (!run && !owner && (ambiguous || binding)) continue;
    const manual = row.source === 'manual' || row.source === 'workbuddy';
    const source = manual ? 'manual' : !run && !binding ? 'history' : 'tracking';
    record(workId, run, row.mTitle, source, row, row.collectedAt || row.observedAt || row.createdAt,
      workId, manual ? 'workspace-' + row.source : source);
  }
  for (const post of rows(posts)) {
    if (!douyin(post) || post.status !== 'published') continue;
    const run = byPost.get(post.key);
    if (binding && post.displayId && post.displayId !== binding) continue;
    const id = workKey(post.platformWorkId);
    const key = id || (text(post.key) && 'post:' + post.key);
    record(id, run, post.title, 'post', post.metrics || {}, post.verifiedAt, key);
  }
  for (const row of rows(observations)) {
    const run = byId.get(row.runId);
    if (!douyin(row) || !active(run)) continue;
    record(workKey(row.workId), run, run.content?.title, 'manual', row, row.observedAt, undefined, 'manual:' + run.id);
  }

  const works = [...worksById.values()].map(work => {
    const run = work.runs.size === 1 ? [...work.runs.values()][0] : null;
    const sorted = [...work.points.values()].sort((a, b) => b.time - a.time || confidence[b.source] - confidence[a.source]);
    const point = sorted.find(p => p.plays !== null && p.followers !== null) || sorted[0];
    const plays = point?.plays ?? null, followers = point?.followers ?? null;
    return {
      title: work.title || text(run?.content?.title).slice(0, 180) || '未命名作品', workId: work.workId,
      plays, followers, perK: rate(plays, followers), observedAt: point ? new Date(point.time).toISOString() : null,
      variant: ['A', 'B'].includes(run?.episode?.variant) ? run.episode.variant : null,
      seriesId: text(run?.episode?.seriesId) || null, runId: run?.id || null,
      source: point?.source || work.source
    };
  }).sort((a, b) => (b.observedAt || '').localeCompare(a.observedAt || '') || (a.workId || '').localeCompare(b.workId || ''));
  const paired = works.filter(work => work.perK !== null);
  const current = seriesId ? paired.filter(work => work.seriesId === seriesId) : [];
  const samples = { A: current.filter(row => row.variant === 'A'), B: current.filter(row => row.variant === 'B') };
  const variants = { A: totals(samples.A), B: totals(samples.B) };
  const { plays, followers, perK } = totals(paired);
  const comparison = compare(variants, samples);
  const scope = ambiguous ? '历史回采含多个账号，未绑定前不合并。' :
    works.some(work => work.source === 'history') ? '含工作区历史样本，未确认归属当前抖音账号。' : '';
  return { works, plays, followers, perK, paired: paired.length, unknown: works.length - paired.length,
    asOf: paired[0]?.observedAt ?? null, variants, preferredVariant: comparison.preferredVariant, reason: scope + comparison.reason };
}
