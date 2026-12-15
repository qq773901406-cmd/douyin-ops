import test from 'node:test';
import assert from 'node:assert/strict';
import { changeExperiment, experimentViews, suggestHooks } from '../server/hook-experiments.mjs';

const start = Date.parse('2026-10-01T02:00:00Z');
const ms = hour => start + hour * 3600000;
const iso = hour => new Date(ms(hour)).toISOString();
const now = ms(90), series = '评论区造车计划';
const point = (hour, followers, plays = 1000) => ({ observedAt: iso(hour), plays, followers });
const work = (i, followers) => ({
  workId: '9988776655443322' + String(1000 + i), publishedAt: iso(0), series, title: '作品 ' + i,
  h24: point(24, Math.floor(followers / 2), 500), h72: point(72, followers),
});
const sample = (followers = [8, 7, 6, 2, 2, 2]) => followers.map((n, i) => work(i, n));
const create = (list = [], options = {}) =>
  changeExperiment(list, { op: 'create', topic: '雨夜漂移', series, ...options }, [], start);
const assign = (list, works, item, group, replaceId) =>
  changeExperiment(list, { op: 'assign', id: list[0].id, group, workId: item.workId, replaceId }, works, start);
const enroll = works => works.reduce((list, item, i) =>
  assign(list, works, item, i < works.length / 2 ? 'A' : 'B'), create());
const view = (works, hour = 90) => experimentViews(enroll(works), works, ms(hour))[0];

test('suggestions are editable at creation and frozen afterwards', () => {
  assert.match(suggestHooks('雨夜漂移').hookA, /给油/);
  assert.match(suggestHooks('猫猫').hookB, /小动作/);
  assert.match(suggestHooks('沙漠还是海边？').hookA, /选哪个/);
  const original = create([], { topic: '', hookA: '  你会怎么选？  ', hypothesis: '提问更容易吸粉' });
  const next = create(original, { hookB: '先看这个出弯。' });
  assert.equal(original.length, 1);
  assert.equal(original[0].topic, series);
  assert.equal(original[0].hookA, '你会怎么选？');
  assert.equal(original[0].hypothesis, '提问更容易吸粉');
  assert.notEqual(next[0].id, original[0].id);
  assert.throws(() => changeExperiment(original, { op: 'archive', id: original[0].id, hookA: '替换' }), { status: 400 });
  for (const invalid of [
    { topic: '  ', series: '' }, { hookA: '同一句', hookB: '同 一句！' }, { hookA: '<em>' },
    { topic: '题'.repeat(81) }, { series: '栏'.repeat(33) }, { hookB: 'B'.repeat(97) },
    { hypothesis: 'a'.repeat(161) }, { op: 'constructor' }, { winner: 'B' },
  ]) assert.throws(() => create([], invalid), { status: 400 });
});

test('binding requires an exact unique synchronized ID and matching series', () => {
  const list = create(), first = work(1, 7);
  for (const works of [[], [first, first], [{ ...first, series: '不同栏目' }], [{ ...first, series: '' }],
    [{ ...first, visibility: 'private' }], [{ ...first, platform: 'bilibili' }],
    [{ ...first, accountChanged: true }], [{ ...first, publishedAt: iso(1) }]]) {
    assert.throws(() => assign(list, works, first, 'A'), { status: 409 });
  }
  assert.throws(() => assign(list, [first], { workId: Number(first.workId) }, 'A'), { status: 400 });
  assert.throws(() => assign(list, [first], first, 'C'), { status: 400 });
  assert.throws(() => changeExperiment(list, { op: 'assign', id: list[0].id, group: 'B',
    workId: first.workId, followers: 100 }, [first]), { status: 400 });
  assert.equal(list[0].assignments.length, 0);
  const unknown = { ...first, visibility: 'unknown', series: '' };
  const free = assign(create([], { series: '' }), [unknown], unknown, 'A');
  assert.equal(free[0].assignments[0].workId, first.workId);
});

test('replacement is atomic and cannot take a post from another group or active trial', () => {
  const works = sample(), [first, second, third] = works;
  const a = assign(create(), works, first, 'A'), both = assign(a, works, second, 'B');
  assert.equal(a[0].assignments.length, 1);
  for (const list of [a, both, create(both)]) assert.throws(() => assign(list, works, first, 'B'), { status: 409 });
  assert.throws(() => assign(both, works, third, 'B', first.workId), { status: 409 });
  assert.throws(() => assign(both, works, second, 'A', first.workId), { status: 409 });
  const replaced = assign(both, works, third, 'A', first.workId);
  assert.equal(both[0].assignments[0].workId, first.workId);
  assert.equal(replaced[0].assignments[0].workId, third.workId);
  const remove = { op: 'unassign', id: both[0].id, workId: second.workId };
  const remaining = changeExperiment(replaced, remove, [], now);
  assert.throws(() => changeExperiment(remaining, remove, works, now), { status: 409 });
  assert.equal(experimentViews(remaining, works, now)[0].nextGroup, 'B');
});

test('bulk editing replaces both arms atomically and revalidates every ID', () => {
  const works = sample(), reserved = work(11, 4);
  const list = create(assign(create(), [reserved], reserved, 'B'));
  const group = (state, assignments, rows = [...works, reserved]) =>
    changeExperiment(state, { op: 'group', id: list[0].id, assignments }, rows, now);
  const pairs = works.map(({workId}, i) => ({ workId, group: i < 3 ? 'A' : 'B' }));
  const assigned = group(list, pairs), before = structuredClone(assigned);
  const switched = group(assigned, pairs.map(p => ({ ...p, group: p.group === 'A' ? 'B' : 'A' })));
  assert.equal(experimentViews(switched, works, now)[0].winner, 'B');
  assert.equal(group(assigned, [pairs[0]])[0].assignments.length, 1);
  assert.deepEqual(group(assigned, [])[0].assignments, []);
  for (const bad of [null, {}, [null], [...pairs, pairs[0]], [...pairs, {group: 'A', workId: reserved.workId}],
    [...pairs, { group: 'C', workId: '1' }], [...pairs, { group: 'A', workId: '1' }], [{ ...pairs[0], plays: 3 }]])
    assert.throws(() => group(assigned, bad));
  assert.throws(() => group(assigned, pairs, [{ ...works[0], publishedAt: iso(1) }, ...works.slice(1)]), { status: 409 });
  const tooMany = Array.from({ length: 31 }, (_, i) => work(i + 20, 2));
  assert.throws(() => group(assigned, tooMany.map(w => ({ workId: w.workId, group: 'B' })), tooMany), { status: 409 });
  assert.deepEqual(assigned, before);
});

test('early assignments mature without updating membership and 24h cannot decide 72h', () => {
  const works = sample(), list = enroll(works);
  const early = experimentViews(list, works, ms(23))[0];
  assert.equal(early.h24.A.assigned, 3);
  assert.equal(early.h24.A.complete, 0);
  assert.equal(early.h24.A.perK, null);
  assert.equal(early.h24.gap, null);
  const preliminary = experimentViews(list, works, ms(71))[0];
  assert.equal(preliminary.h24.winner, 'A');
  assert.equal(preliminary.h72.winner, '');
  assert.equal(preliminary.winningHook, '');
  const result = experimentViews(list, works, now)[0];
  assert.deepEqual(result.h72.A, { assigned: 3, complete: 3, plays: 3000, followers: 21,
    manual: 0, perK: 7, medianPerK: 7 });
  assert.equal(result.h72.gap, 5);
  assert.equal(result.winner, 'A');
  assert.equal(result.winningHook, list[0].hookA);
  assert.match(result.reason, /保留 1 条 B/);
  assert.equal(list[0].assignments[0].title, undefined);
  const reversed = view(sample([0, 0, 0, 4, 5, 6]));
  assert.equal(reversed.h72.A.perK, 0);
  assert.equal(reversed.h72.gap, -5);
  assert.equal(reversed.winningHook, reversed.hookB);
});

test('the retest suggestion reserves every fourth slot for the other opening', () => {
  const works = sample(), groups = [];
  let list = enroll(works);
  for (let i = 0; i < 5; i++) {
    const { nextGroup } = experimentViews(list, works, now)[0];
    groups.push(nextGroup);
    const item = work(i + 6, nextGroup === 'A' ? 7 : 2);
    works.push(item);
    list = assign(list, works, item, nextGroup);
  }
  assert.deepEqual(groups, ['A', 'A', 'A', 'B', 'A']);
});

test('missing, impossible, out-of-window and unrelated lifetime counters cannot be blended', () => {
  const works = sample();
  works[0].latest = point(80, 2000, 100000);
  for (const invalid of [null, point(74, 8), point(72, null), point(72, 1001), point(72, 0, 0), point(72, 1)]) {
    works[0].h72 = invalid;
    const result = view(works);
    assert.equal(result.h72.A.complete, 2);
    assert.equal(result.h72.A.plays, 2000);
    assert.equal(result.winningHook, '');
  }
  works[0].h72 = { ...point(72, 10, 2000), manual: true, recordedAt: iso(82) };
  assert.equal(view(works, 81).h72.A.complete, 2);
  const manual = view(works).h72.A;
  assert.equal(manual.manual, 1);
  assert.equal(manual.perK, 5.75);
  assert.equal(manual.medianPerK, 6);
});

test('lost works, series changes and republished IDs block a previously eligible result', () => {
  const works = sample(), list = enroll(works);
  for (const invalid of [null, { ...works[0], series: '其他栏目' }, { ...works[0], publishedAt: iso(1) }]) {
    const result = experimentViews(list, [invalid, ...works.slice(1)], now)[0];
    assert.ok(result.assignments[0].issue);
    assert.equal(result.h72.A.complete, 2);
    assert.equal(result.h72.A.assigned, 3);
    assert.equal(result.winningHook, '');
  }
});

test('the primary outcome is suppressed if the two windows disagree', () => {
  const works = sample([6, 6, 6, 4, 4, 4]);
  works.forEach((w, i) => { w.h24 = point(24, i < 3 ? 0 : 4, 500); });
  const result = view(works);
  assert.equal(result.h24.winner, 'B');
  assert.equal(result.h72.winner, 'A');
  assert.equal(result.winningHook, '');
  assert.match(result.reason, /方向相反/);
});

test('thresholds guard sparse data and require both an absolute and relative lead', () => {
  assert.equal(view(sample([20, 20, 0, 0])).winner, '');
  assert.equal(view(sample([3, 3, 3, 0, 0, 0])).winner, '');
  assert.equal(view(sample([10, 10, 10, 9, 9, 9])).winner, '');
  assert.equal(view(sample([3, 3, 3, 2, 2, 3])).winner, '');
  assert.equal(view(sample([5, 5, 5, 4, 4, 4])).winner, 'A');
  const works = sample();
  works.forEach(w => { w.h24 = null; w.h72.plays = 499; });
  assert.equal(view(works).winner, '');
});

test('a viral outlier, a reversed median or a fragile lead each trigger a retest', () => {
  const viral = sample();
  viral[0].h72 = point(72, 800, 100000);
  assert.match(view(viral).reason, /60%/);
  const median = view(sample([100, 1, 1, 3, 3, 3]));
  assert.equal(median.winner, '');
  assert.match(median.reason, /中位数/);
  const fragile = view(sample([20, 5, 1, 4, 4, 4]));
  assert.equal(fragile.winner, '');
  assert.match(fragile.reason, /不稳定/);
});

test('archiving freezes evidence, releases works, and withdraws the recommendation', () => {
  const works = sample(), list = enroll(works), id = list[0].id;
  const done = changeExperiment(list, { op: 'archive', id }, works, now);
  const archived = experimentViews(JSON.parse(JSON.stringify(done)), [], ms(120))[0];
  assert.equal(archived.status, 'archived');
  assert.equal(archived.h72.A.followers, 21);
  assert.equal(archived.winner, 'A');
  assert.equal(archived.winningHook, '');
  assert.equal(archived.nextGroup, '');
  assert.throws(() => changeExperiment(done, { op: 'archive', id }, works, now), { status: 409 });
  assert.throws(() => assign(done, works, works[0], 'A'), { status: 409 });
  const reused = assign(create(done), works, works[0], 'B');
  assert.equal(reused[0].assignments.length, 1);
  assert.equal(list[0].archivedAt, '');
});
