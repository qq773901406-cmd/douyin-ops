import { createHash } from 'node:crypto';
import { growthSignals } from './growth-signals.mjs';

const fields = {
  create: ['topic', 'series', 'hookA', 'hookB', 'hypothesis'],
  assign: ['id', 'group', 'workId', 'replaceId'],
  group: ['id', 'assignments'],
  unassign: ['id', 'workId'],
  archive: ['id'],
};
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const clean = value => value.normalize('NFKC').replace(/[\p{P}\s]/gu, '').toLowerCase();
const other = group => group === 'A' ? 'B' : 'A';
const round = n => Math.round(n * 100) / 100;
const rate = point => 1000 * point.followers / point.plays;
const workKey = id => typeof id === 'string' && /^[1-9]\d{0,31}$/.test(id);

function line(value = '', limit) {
  if (typeof value !== 'string' || value.length > limit || /[<>\p{Cc}\u2028\u2029]/u.test(value))
    fail('请检查实验内容的长度和格式。');
  return value.trim();
}

export function suggestHooks(topic) {
  const subject = line(topic, 80).replace(/[，。！？、,.?!\s]+$/u, '');
  if (!clean(subject)) fail('请填写本轮对照的选题。');
  const focus = Array.from(subject.split(/[，。！？、,.?!]/u)[0].trim() || subject).slice(0, 18).join('');
  let hookA = focus + '，换成你会先做哪一步？';
  let hookB = focus + '，先看结果，再拆开最关键的一步。';
  if (/还是|二选一/.test(focus)) {
    hookA = focus + '，你选哪个？';
    hookB = focus + '，先看它们各自的表现。';
  } else if (/赛车|漂移|赛道|造车|弯道|拉力/.test(subject)) {
    hookA = focus + '，这个弯你会踩刹车还是给油？';
    hookB = focus + '，先看出弯的瞬间，再倒回入弯那一秒。';
  } else if (/猫|狗|萌宠/.test(subject)) {
    hookA = focus + '，你猜它下一秒会干嘛？';
    hookB = focus + '，先看它最后这个小动作。';
  }
  return { hookA, hookB, hypothesis: '只换开场第一句，题材、时长、发布时间段和结尾保持一致。检验 A 的提问能否比 B 的直接展示带来更多 72 小时每千播放吸粉。' };
}

function create(experiments, input, now) {
  if (experiments.filter(row => !row.archivedAt).length >= 12) fail('最多同时进行 12 个实验，请先归档。', 409);
  const series = line(input.series, 32), topic = line(input.topic, 80) || series;
  const defaults = suggestHooks(topic);
  const hookA = line(input.hookA, 96) || defaults.hookA, hookB = line(input.hookB, 96) || defaults.hookB;
  if (!clean(hookA) || !clean(hookB) || clean(hookA) === clean(hookB)) fail('请为 A、B 组提供不同的开场。');
  const hypothesis = line(input.hypothesis, 160) || (hookA === defaults.hookA && hookB === defaults.hookB
    ? defaults.hypothesis : '题材、时长、发布时间段和结尾保持一致，只替换开场第一句。检验 A 的 72 小时每千播放吸粉是否高于 B。');
  const id = createHash('sha256').update(JSON.stringify([now, experiments.length, topic, series, hookA, hookB]))
    .digest('hex').slice(0, 24);
  return [{ id, topic, series, hookA, hookB, hypothesis, createdAt: new Date(now).toISOString(),
    archivedAt: '', assignments: [] }, ...experiments];
}

// The caller provides only the current account's synchronized works. Reuse the
// review projection so late, conflicting and future points cannot leak in.
function indexWorks(works, now) {
  const unique = new Map();
  for (const work of works) {
    if (!workKey(work?.workId)) continue;
    const rejected = unique.has(work.workId) || work.accountChanged ||
      (work.platform && !['douyin', '抖音'].includes(work.platform)) ||
      (work.visibility && !['public', 'unknown'].includes(work.visibility));
    unique.set(work.workId, rejected ? null : work);
  }
  const { reviews } = growthSignals([...unique.values()].filter(Boolean), now);
  return new Map(reviews.map(work => [work.workId, work]));
}

function issue(experiment, work, assignment) {
  if (!work) return '作品未同步、不可见或 ID 不唯一';
  if (assignment && assignment.publishedAt !== work.publishedAt) return '发布时间已变化，请核对作品';
  if (experiment.series && experiment.series !== work.series) return '请先核对作品的栏目标签';
  return '';
}

function binding(row, { group, workId }, index, taken) {
  if (!workKey(workId)) fail('请选择已同步的作品。');
  if (!['A', 'B'].includes(group)) fail('请选择 A 或 B 组。');
  if (taken.has(workId)) fail('这条作品已参加进行中的实验，不能重复分组。', 409);
  const work = index.get(workId), previous = row.assignments.find(a => a.workId === workId);
  const error = issue(row, work, previous);
  if (error) fail(error, 409);
  taken.add(workId);
  return { workId, group, publishedAt: work.publishedAt };
}

function reassign(experiments, row, input, index) {
  const { group, workId, replaceId } = input;
  const current = row.assignments;
  if (input.op === 'unassign') {
    if (!workKey(workId)) fail('请选择已同步的作品。');
    if (!current.some(a => a.workId === workId)) fail('未找到这条作品的分组。', 409);
    return current.filter(a => a.workId !== workId);
  }
  const batch = input.op === 'group';
  const taken = new Set(experiments.filter(e => !e.archivedAt && (!batch || e !== row))
    .flatMap(e => e.assignments.map(a => a.workId)));
  if (batch) {
    if (!Array.isArray(input.assignments) || input.assignments.length > 60) fail('请核对分组，每组最多 30 条。');
    const counts = { A: 0, B: 0 };
    return input.assignments.map(item => {
      if (!item || Object.keys(item).some(k => k !== 'workId' && k !== 'group')) fail('分组只能包含作品 ID 和组别。');
      const entry = binding(row, item, index, taken);
      if (++counts[entry.group] > 30) fail('每组最多 30 条，请更换样本或新建实验。', 409);
      return entry;
    });
  }
  const entry = binding(row, input, index, taken);
  if (replaceId !== undefined && replaceId !== '') {
    const position = current.findIndex(a => a.workId === replaceId && a.group === group);
    if (position < 0) fail('待更换的作品不在该组。', 409);
    return current.map((a, i) => i === position ? entry : a);
  }
  if (current.filter(a => a.group === group).length >= 30) fail('每组最多 30 条，请更换样本或新建实验。', 409);
  return [...current, entry];
}

/** Return a new list. The only editable part of a running trial is membership. */
export function changeExperiment(experiments = [], input, works = [], now = Date.now()) {
  if (typeof input?.op !== 'string' || !Object.hasOwn(fields, input.op) ||
    Object.keys(input).some(k => k !== 'op' && !fields[input.op].includes(k))) fail('实验操作或字段不正确。');
  if (input.op === 'create') return create(experiments, input, now);
  const row = experiments.find(item => item.id === input.id);
  if (!row) fail('找不到本账号的实验。', 404);
  if (row.archivedAt) fail('实验已归档，不能再次修改。', 409);
  const index = indexWorks(works, now);
  const changed = input.op === 'archive'
    ? { ...row, archivedAt: new Date(now).toISOString(), snapshot: evaluate(row, index) }
    : { ...row, assignments: reassign(experiments, row, input, index) };
  return experiments.map(item => item === row ? changed : item);
}

function summarize(assigned, points) {
  const rates = points.map(rate).sort((a, b) => a - b);
  const n = rates.length, mid = Math.floor(n / 2);
  const totals = { assigned, complete: n, manual: points.filter(p => p.manual).length,
    plays: points.reduce((sum, p) => sum + p.plays, 0),
    followers: points.reduce((sum, p) => sum + p.followers, 0) };
  return { ...totals, perK: n ? round(rate(totals)) : null,
    medianPerK: n ? round((rates[mid] + rates[n - 1 - mid]) / 2) : null };
}

// These are operational thresholds, not a statistical significance test.
// Check the median and repeat the comparison excluding each individual post.
function compare(assignments, window) {
  const counts = { A: 0, B: 0 }, points = { A: [], B: [] };
  for (const { group, work } of assignments) {
    counts[group]++;
    const point = work?.[window];
    if (point?.plays > 0 && point.followers !== null) points[group].push(point);
  }
  const A = summarize(counts.A, points.A), B = summarize(counts.B, points.B);
  const gap = A.complete && B.complete ? round(rate(A) - rate(B)) : null;
  const result = (reason, winner = '') => ({ A, B, gap, winner, reason });
  if (A.assigned < 3 || B.assigned < 3) return result('每组至少绑定 3 条同类作品，建议交替发布。');
  if (A.assigned !== A.complete || B.assigned !== B.complete) return result('等待所有样本具备同期播放和吸粉数据，零播放暂不计入。');
  if (A.plays < 1500 || B.plays < 1500 || A.followers + B.followers < 10)
    return result('每组至少 1500 播，两组合计至少吸粉 10 人，请继续采样。');
  const winner = rate(A) > rate(B) ? 'A' : 'B';
  const lead = winner === 'A' ? A : B, lag = winner === 'A' ? B : A;
  if (rate(lead) < rate(lag) + 1 || rate(lead) < rate(lag) * 1.25)
    return result('差距未同时达到每千播 1 人和 25%，两组继续对照。');
  if (lead.medianPerK <= lag.medianPerK) return result('单篇中位数未支持整体方向，先补充同类样本。');
  for (const [group, total] of [['A', A], ['B', B]]) {
    for (const p of points[group]) {
      if (p.plays > total.plays * 0.6) return result(group + ' 组单篇占播放量超过 60%，请增加独立样本。');
      const remaining = rate({ plays: total.plays - p.plays, followers: total.followers - p.followers });
      if (group === winner ? remaining <= rate(lag) : remaining >= rate(lead))
        return result('去掉一条作品后领先不稳定，两组继续复测。');
    }
  }
  return result(winner + ' 组每千播放多吸粉 ' + Math.abs(gap) + ' 人。', winner);
}

function evaluate(row, index) {
  const resolved = row.assignments.map(a => {
    const work = index.get(a.workId), error = issue(row, work, a);
    return { ...a, title: error ? '' : work.title, issue: error, work: error ? null : work };
  });
  const assignments = resolved.map(({ work, ...item }) => item);
  const h24 = compare(resolved, 'h24'), h72 = compare(resolved, 'h72');
  const split = h72.winner && h24.winner && h24.winner !== h72.winner;
  const winner = split ? '' : h72.winner;
  let reason = '72 小时 · ' + h72.reason;
  if (assignments.some(a => a.issue)) reason = '有样本无法核对，先检查作品和栏目标签。';
  else if (split) reason = '24 和 72 小时领先方向相反，暂不采用，保持两组等量复测。';
  else if (winner) reason += '这是样本趋势，建议试用 ' + winner + ' 组开场，4 条中保留 1 条 ' + other(winner) + ' 组复测。';
  // After the first six assignments, reserve every fourth slot for a control.
  let nextGroup = h72.A.assigned <= h72.B.assigned ? 'A' : 'B';
  if (winner) nextGroup = (assignments.length - 6) % 4 === 3 ? other(winner) : winner;
  if (h72[nextGroup].assigned >= 30) nextGroup = h72[other(nextGroup)].assigned < 30 ? other(nextGroup) : '';
  return { assignments, h24, h72, winner, reason, nextGroup };
}

export function experimentViews(experiments = [], works = [], now = Date.now()) {
  if (!experiments.length) return [];
  const index = indexWorks(works, now);
  return experiments.map(({ snapshot, ...row }) => {
    const archived = Boolean(row.archivedAt);
    const view = archived && snapshot ? structuredClone(snapshot) : evaluate(row, index);
    const winningHook = !archived && view.winner ? row['hook' + view.winner] : '';
    return { ...row, ...view, winningHook, status: archived ? 'archived' : 'active',
      nextGroup: archived ? '' : view.nextGroup };
  }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
