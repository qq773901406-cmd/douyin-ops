import test from 'node:test';
import assert from 'node:assert/strict';
import { dailyPage, pendingReview, recordSource, recordTrigger, runLabel, needsReconcile } from '../public/daily-records.js';

const resolutions = new Map();
const rows = Array.from({ length: 1253 }, (_, n) => ({
  id: 'run:' + n, title: '小橘猫 ' + n, productionMode: n % 3 ? 'cards' : 'ai-pet',
  sourceMode: n % 2 ? 'news' : 'products', trigger: n % 4 ? 'scheduler' : 'preview',
  status: n % 4 ? 'submitted' : 'preview', previewOnly: n % 4 === 0
}));

test('执行记录逐页覆盖全部 1253 条，旧记录定位和越界页码均落到实际分页', () => {
  const first = dailyPage(rows, resolutions);
  assert.equal(first.rows.length, 12);
  assert.equal(first.from, 1); assert.equal(first.to, 12);
  assert.equal(first.counts.preview + first.counts.submitted, rows.length);
  const found = [];
  for (let page = 1; page <= first.pages; page++) {
    const next = dailyPage(rows, resolutions, { page });
    found.push(...next.rows.map(r => r.id));
    assert.equal(next.from, (page - 1) * 12 + 1);
    assert.equal(next.to, found.length);
  }
  assert.deepEqual(found, rows.map(r => r.id).reverse());
  const last = dailyPage(rows, resolutions, { locate: 'run:0' });
  assert.equal(last.page, first.pages);
  assert.equal(last.to, 1253);
  assert.deepEqual(last, dailyPage(rows, resolutions, { page: 999 }));
  assert.equal(dailyPage(rows, resolutions, { page: -1 }).page, 1);
  assert.equal(dailyPage(rows, resolutions, { page: 3.5 }).page, 1);
});

test('定时与预览分开筛选，预览记录即使存在错误触发标志也不能计入已提交', () => {
  const inconsistent = { id: 'bad-preview', trigger: 'scheduler', previewOnly: true, status: 'submitted' };
  const attempts = [...rows, inconsistent];
  const scheduled = dailyPage(attempts, resolutions, { trigger: 'scheduler', source: 'pet', group: 'submitted' });
  assert.equal(scheduled.total, rows.filter(row => !row.previewOnly && row.productionMode === 'ai-pet').length);
  assert.equal(scheduled.counts.preview, 0);
  assert.equal(recordSource({}), 'other');
  assert.equal(recordTrigger({}), 'other');
  assert.equal(recordTrigger(inconsistent), 'preview');
  assert.ok(pendingReview(inconsistent));
  assert.ok(!needsReconcile(inconsistent));
  assert.equal(runLabel(inconsistent), '预览与投稿标记冲突');
  assert.equal(dailyPage([inconsistent], resolutions, { group: 'problems' }).total, 1);
  assert.equal(dailyPage([inconsistent], resolutions, { group: 'review' }).total, 1);
  assert.equal(dailyPage([inconsistent], resolutions, { group: 'submitted' }).total, 0);
  assert.equal(dailyPage(rows, resolutions, { trigger: 'preview', group: 'submitted' }).total, 0);
  assert.equal(dailyPage(rows, resolutions, { trigger: 'preview', query: '定时触发' }).total, 0);
});

test('记录检索兼容界面日期、计划日期与北京时间跨日，空来源不影响定位', () => {
  const run = { id: 'day', status: 'submitted', day: '2026-01-01', startedAt: '2026-01-01T23:30:00Z',
    sourceArticles: {}, sourceReferences: [null, { title: '来客' }] };
  for (const query of ['2026/1/2', '2026年1月2日', '2026-01-01', '2026/01/02 来客']) {
    assert.equal(dailyPage([run], resolutions, { query }).total, 1);
  }
  assert.equal(dailyPage([run], resolutions, { query: '2026/1/3' }).total, 0);
});

test('审核、生成不明、放弃回执和上传中断分别计算，检索按多个条件匹配来源与账号', () => {
  const time = '2026-11-02T23:00:00Z';
  const runs = [
    { id: 'published', status: 'submitted', platformReview: { state: 'published', observedAt: time } },
    { id: 'rejected', status: 'submitted', platformReview: { state: 'rejected', observedAt: time } },
    { id: 'pending', status: 'submitted', platformReview: { state: 'published' } },
    { id: 'abandoned', status: 'failed', previewOnly: true, generationState: 'uncertain' },
    { id: 'unknown', status: 'failed', previewOnly: true, generationState: 'uncertain' },
    { id: 'draft', status: 'failed', binding: { accountId: 'Cat007' }, browserUpload: { uploadedAt: time }, sourceReferences: [{ title: '橘猫和球' }] }
  ];
  const map = new Map([['abandoned', { abandoned: true }]]);
  assert.equal(pendingReview(runs[3], map.get('abandoned')), false);
  const review = dailyPage(runs, map, { group: 'review' });
  assert.deepEqual(review.rows.map(row => row.id), ['draft', 'unknown', 'pending']);
  assert.deepEqual(review.counts, { all: 6, review: 3, problems: 4, submitted: 3, preview: 2 });
  assert.equal(dailyPage(runs, map, { query: '猫和   Ｃａｔ007   草稿' }).rows[0].id, 'draft');
  assert.equal(dailyPage(runs, map, { query: '未通过' }).rows[0].id, 'rejected');
});
