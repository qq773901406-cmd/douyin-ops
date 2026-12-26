import test from 'node:test';
import assert from 'node:assert/strict';
import { metricHistory, matchingHistory, historyExport, recentMetric } from '../public/metric-history.js';
import { csvText } from '../public/workspace-ui.js';
import { metricTimestamp, observationTime, observationLabel, metricPlatformOf, measuredInteractions } from '../workbuddy/connector/lib/metric-observation.mjs';

test('历史按观察时间排序，补录、复盘编辑和只填基线的记录不会替代最新读数', () => {
  const state = { metrics: [
    { id: 'new', mTitle: '周二', collectedAt: '2026-10-20T00:01:00+08:00', plays: '0', baseline: '0', completion: '0' },
    { id: 'old', mTitle: '旧数据', date: '2026/10/19', createdAt: '2026-10-30T01:00:00Z', plays: 909 },
    { id: 'edit', date: '2026/10/19', createdAt: '2026-10-19T15:59:00Z', updatedAt: '2026-10-31T12:00:00Z', plays: 23 },
    { id: 'later', collectedAt: '2026-10-20T12:00:00Z', baseline: 500 },
    { id: 'bad', collectedAt: '2026-11-31T02:00:00Z', plays: 700, createdAt: '2026-10-28T03:00:00Z' },
    { id: 'unknown', plays: 999 },
  ] };
  const original = structuredClone(state);
  const entries = metricHistory(state);
  assert.deepEqual(entries.map(item => item.row.id), ['later', 'new', 'edit', 'old', 'unknown', 'bad']);
  assert.equal(entries[2].at, '2026-10-19 23:59');
  assert.equal(entries[3].at, '2026-10-19');
  assert.equal(entries.at(-1).at, '');
  assert.match(recentMetric(entries), /周二/);
  assert.match(recentMetric(entries), /对比基线 0 次 · 达到或超过/);
  assert.doesNotMatch(recentMetric(entries.slice(-2)), /999|700/);
  assert.deepEqual(state, original);
});

test('北京时间兼容旧日期，拒绝无效日历和自动时区转换', () => {
  assert.equal(metricTimestamp('2024/2/29'), Date.parse('2024-02-28T16:00Z'));
  assert.equal(metricTimestamp('2024-02-29 03:05'), Date.parse('2024-02-28T19:05Z'));
  assert.equal(metricTimestamp('2024-02-29T03:05:18.025'), Date.parse('2024-02-28T19:05:18.025Z'));
  assert.ok(Number.isNaN(metricTimestamp('2026/2/29')));
  assert.ok(Number.isNaN(metricTimestamp('2026-02-20 25:00')));
  assert.equal(observationTime({ observedAt: '1970-01-01T00:00Z' }), 0);
  assert.equal(observationLabel({ date: '2026/2/1', createdAt: '2026-01-31T17:09:00Z' }), '2026-02-01 01:09');
});

test('互动数需要三项真实读数，缺失零值、无效值与注入内容分开处理', () => {
  assert.equal(measuredInteractions({ likes: '0', mComments: 0, shares: '00' }), 0);
  for (const shares of [false, true, null, '', ' ', -1, 'NaN', '1万', [], 0.2, Number.MAX_SAFE_INTEGER])
    assert.equal(measuredInteractions({ likes: 1, mComments: 0, shares }), null);
  const entries = metricHistory({ metrics: [{ id: 'm', mTitle: '<img onerror="x">', likes: 0, baseline: 5, date: '2026-02-20' }] });
  assert.match(recentMetric(entries), /&lt;img/);
  assert.doesNotMatch(recentMetric(entries), /<img|低于|达到或超过/);
});

test('按来源和平台过滤，旧记录只看明确关联，不按相同标题猜平台', () => {
  const drafts = [{ id: 'a', platform: 'bilibili', pubTitle: '连载' }, { id: 'b', platform: 'douyin' }];
  const metrics = [
    { id: '1', draftId: 'a', source: 'manual', mTitle: '同名' },
    { id: '2', source: 'bilibili-tracking', mTitle: '同名', platformWorkId: 'BV1zz' },
    { id: '3', mTitle: '同名', reflection: '独立记录', source: 'workbuddy' },
    { id: '4', draftId: 'b', platform: 'B站', mTitle: '同名' }
  ];
  const entries = metricHistory({ metrics, drafts });
  assert.equal(matchingHistory(entries, { platform: 'B站' }).length, 2);
  assert.equal(matchingHistory(entries, { platform: 'B站', search: '连载', source: 'manual' })[0].row.id, '1');
  assert.equal(matchingHistory(entries, { search: '  bv1ZZ ' })[0].row.id, '2');
  assert.equal(matchingHistory(entries, { search: '独立' })[0].platform, '平台未标注');
  assert.equal(metricPlatformOf(drafts)(metrics[3]), 'conflict');
  assert.equal(metricPlatformOf([...drafts, ...drafts])(metrics[0]), 'conflict');
});

test('导出全部匹配结果，保留分项观察日期、缺值、投币弹幕、零值并复用 CSV 公式保护', () => {
  const data = { id: 'dup', mTitle: '=2+3', source: 'bilibili-tracking', plays: 0, shares: null, coins: 2, danmaku: 4,
    collectedAt: '2026-11-02T20:00:00Z', metricObservedAt: { plays: '2026-11-02T16:01:00Z' }, reflection: '+cmd' };
  const entries = metricHistory({ metrics: Array.from({length: 1250}, () => ({...data})) });
  assert.ok(entries.every(item => !item.removable));
  const table = historyExport(entries);
  assert.equal(table.length, 1251);
  const [header, row] = table;
  const column = name => row[header.indexOf(name)];
  assert.equal(column('播放'), 0);
  assert.equal(column('弹幕'), 4);
  assert.equal(column('投币'), 2);
  assert.equal(column('分享'), null);
  assert.equal(column('播放观察时间（北京时间）'), '2026-11-03 00:01');
  assert.equal(column('弹幕观察时间（北京时间）'), '2026-11-03 04:00');
  assert.equal(column('分享观察时间（北京时间）'), '');
  assert.match(recentMetric(entries), /含此前读数/);
  const csv = csvText([row]);
  assert.ok(csv.startsWith('\ufeff'));
  assert.ok(csv.includes(`"'=2+3"`) && csv.includes(`"'+cmd"`));
});
