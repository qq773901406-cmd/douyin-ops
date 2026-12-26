import test from 'node:test';
import assert from 'node:assert/strict';
import { metricValue, validateMetric } from '../workbuddy/connector/lib/workspace-actions.mjs';
import { manualMetric, metricSummary, editMetric, addMetricWithReview } from '../workbuddy/connector/lib/metric-entry.mjs';

const prepared = () => ({ drafts: [{ id: 'a', platform: 'bilibili' }], metrics: [], records: [] });
const createdAt = '2026-12-24T01:00:00.000Z';

test('未填数据和非精确数值不能冒充零，明确的零和小数百分比保留', () => {
  for (const value of ['', '  ', null, undefined, true, [], '1万', '0x10', '1e2', -1, 1.2, Infinity, NaN, 2 ** 53])
    assert.equal(metricValue(value, 'plays'), null);
  assert.equal(metricValue('0', 'plays'), 0);
  assert.equal(metricValue(0, 'completion'), 0);
  assert.equal(metricValue('1.25', 'completion'), 1.25);
  assert.equal(metricValue(101, 'conversion'), null);
  assert.throws(() => validateMetric({ mTitle: 'a', shares: false }), /非负整数/);
  assert.throws(() => validateMetric({ mTitle: 'a', retention: '0x01' }), /百分比/);
  const metric = manualMetric({ mTitle: '  橘猫  ', draftId: 'a', plays: '', likes: '0', shares: null, completion: '3.50',
    observedAt: '2026-12-22T17:40:00Z', platformWorkId: 'forged', source: 'bilibili-tracking' }, prepared().drafts, { createdAt });
  assert.equal(metric.date, '2026-12-23');
  assert.equal(metric.source, 'manual');
  assert.equal(metric.platform, 'bilibili');
  assert.equal(metric.mTitle, '橘猫');
  assert.equal(metric.likes, '0');
  for (const key of ['shares', 'plays', 'platformWorkId']) assert.ok(!Object.hasOwn(metric, key));
  assert.match(metricSummary(metric), /播放 —，完播率 3.5%，点赞 0，评论 —，分享 —/);
});

test('补录时核对关联平台和观察时间，冲突不写入指标或复盘', () => {
  const state = prepared();
  for (const fields of [{ draftId: 'gone' }, { draftId: 'a', platform: 'douyin' }, { platform: 'bad' },
    { observedAt: '2026-12-24T02:00:00Z' }, { observedAt: '2026-12-01' }, { mPublished: '2026-02-29' }])
    assert.throws(() => addMetricWithReview(state, { mTitle: 'abc', ...fields }, () => 'id', { createdAt }));
  assert.deepEqual(state, prepared());
});

test('编辑补录可更新自动摘要，保留独立笔记及其他非表单信息', () => {
  const state = prepared(); let serial = 0;
  const row = addMetricWithReview(state, { mTitle: '旧', plays: '0', draftId: 'a' }, () => 'id-' + ++serial, { createdAt });
  const note = state.records[0];
  assert.equal(note.metricId, row.id);
  assert.equal(note.platform, 'bilibili');
  editMetric(state, row, { mTitle: '新', plays: '120', reflection: '继续观察', source: 'douyin-tracking' });
  assert.equal(row.source, 'manual');
  assert.equal(note.title, '新');
  assert.match(note.summary, /播放 120，完播率 —/);
  assert.match(note.summary, /继续观察/);
  note.summary = '手动保存的结论';
  editMetric(state, row, { plays: '854' });
  assert.equal(note.summary, '手动保存的结论');
  assert.throws(() => editMetric(state, row, { plays: '2.5' }), /整数/);
  assert.equal(row.plays, '854');
});

test('回采数据在内容库只能补复盘，原数值、证据和账号不跟随表单改写', () => {
  for (const source of ['bilibili-tracking', 'douyin-tracking']) {
    const row = { source, mTitle: '原始标题', plays: 0, likes: 5, evidence: ['fixture'], collectedAt: createdAt };
    const original = structuredClone(row);
    editMetric(prepared(), row, { mTitle: '替换', plays: '1000', likes: '5', accountId: 'new', reflection: '新的观察' }, createdAt);
    assert.deepEqual(row, { ...original, reflection: '新的观察', updatedAt: createdAt });
  }
});
