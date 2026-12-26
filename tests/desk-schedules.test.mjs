import test from 'node:test';
import assert from 'node:assert/strict';
import { deskProduction, deskOperations } from '../server/desk-schedules.mjs';
import { buildPulse } from '../public/pulse-model.js';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';

const privateData = 'private-test-field';
const now = '2026-12-15T12:00:00+08:00';
const prior = '2026-12-14T23:59:59+08:00';
const next = '2026-12-16T06:00:00+08:00';

function input() {
  const failed = { status: 'failed', approval: { scheduledAt: prior, account: privateData } };
  const unknown = { status: 'failed', generationState: 'uncertain', previewOnly: true };
  const disabled = { status: 'unknown', enabled: false, createdAt: prior };
  const active = { status: 'scheduled', enabled: true, readOnly: true, nextRunAt: next };
  return {
    now, state: normalizeState(), posts: [],
    automation: { config: { enabled: false }, items: [], scheduler: { running: true } },
    production: {
      config: { enabled: true, executionMode: 'daily', productionMode: 'ai-pet', sourceFolder: privateData },
      runs: [
        { id: 'draft', ...failed, message: '浏览器步骤 fill 未完成 ' + privateData },
        { id: 'upload', ...failed, browserUpload: { startedAt: now, path: privateData } },
        { id: 'safe', ...failed, browserUpload: { startedAt: now, effectState: 'none' } },
        { id: 'approval', ...failed, approval: { scheduledAt: next } },
        { id: 'ambiguous', ...failed, submitStartedAt: now },
        { id: 'reconciled', ...failed, submitStartedAt: prior, reconciledResult: 'not-published', reconciledAt: now },
        { id: 'original', ...unknown }, { id: 'changed', ...unknown },
        { id: 'verified', status: 'submitted', platformPublishedAt: now, platformReview: { state: 'published', url: privateData } },
        { id: 'submitted', status: 'submitted', submittedAt: now, evidence: privateData },
        { id: 'preview', trigger: 'preview', status: 'published', title: '标记不一致' },
        { id: 'conflict', status: 'preview', boundUrl: privateData, day: next.slice(0,10) },
        { id: 'editing', status: 'rendering', startedAt: now }
      ],
      generationResolutionStatus: [{ runId: 'original', abandoned: true }, { runId: 'changed', abandoned: false, issue: privateData }],
      generationResolutions: [{ runId: 'changed', action: 'abandon-preview', confirmed: true, reviewer: privateData }],
      nextRunAt: next, readiness: { checks: [{ state: 'blocked', label: '浏览器', message: privateData }] }
    },
    operations: {
      scheduler: { running: true, error: privateData }, settings: { state: privateData },
      tasks: [
        { id: 'one', ...active, schedule: { type: 'once', at: next } },
        { id: 'two', ...active, schedule: { type: 'weekly', time: '06:00', daysOfWeek: [0,4], timezone: 'Asia/Shanghai' } },
        { id: 'three', ...active, schedule: { type: 'daily', time: '16:00', timezone: 'America/New_York' } },
        { id: 'four', ...active, schedule: { type: 'weekly', time: '13:00', daysOfWeek: [1,'2'] } },
        { id: 'recovered', ...disabled, kind: 'media.wan' },
        { id: 'recovery', ...disabled, kind: 'media.wanRecover', input: { taskId: 'recovered', file: privateData } },
        { id: 'active', ...active, kind: 'media.wan' },
        ...['unrelated','resubmitted','failed','invalid','undated','recent','old'].map(id => ({ id, ...disabled, kind: 'media.wan' }))
      ],
      runs: [
        ...['recovered','active','unrelated','resubmitted','failed'].map(id => ({
          taskId: 'r-' + id, kind: id === 'unrelated' ? 'other' : 'media.wanRecover',
          status: id === 'failed' ? 'failed' : 'completed',
          output: { originalTaskId: id, remoteResubmitted: id === 'resubmitted', path: privateData }
        })),
        { taskId: 'old', updatedAt: prior }, { taskId: 'invalid', finishedAt: '2026-02-30' },
        { taskId: 'invalid', date: '2026/12/14' }, { taskId: 'undated' },
        { taskId: 'recent', approval: { scheduledAt: '2026-12-15T00:00' } }, { taskId: 'recent', date: prior }
      ]
    }
  };
}

function projection(full) {
  return { ...full, production: deskProduction(full.production), operations: deskOperations(full.operations) };
}

function largeInput() {
  const data = input();
  const payload = privateData.repeat(100);
  for (let i = 0; i < 1253; i++) {
    const id = 'historical-' + i;
    data.production.runs.push({ id, status: i % 2 ? 'failed' : 'published', day: '2026-11-01',
      title: '历史生产 ' + i, startedAt: prior, binding: { file: payload }, evidence: { text: payload } });
    if (i % 3 === 0) data.state.drafts.push({ id: 'd-' + i, sourceProductionId: id, createdAt: i % 9 ? prior : now });
  }
  for (let i = 0; i < 500; i++) data.operations.tasks.push({
    id: 't-' + i, kind: 'media.wan', status: 'unknown', enabled: false, createdAt: prior, input: { private: payload }
  });
  for (let i = 0; i < 3000; i++) data.operations.runs.push({ taskId: 't-' + (i % 500), status: 'failed',
    startedAt: i % 61 === 0 ? now : prior, error: payload, output: { data: payload } });
  return data;
}

test('首页按完整记录识别未知投稿、恢复结果和最近活动，只返回白名单摘要', () => {
  const full = input(), before = structuredClone(full);
  const desk = JSON.parse(JSON.stringify(projection(full)));
  assert.ok(!JSON.stringify(desk).includes(privateData));
  assert.deepEqual(full, before);
  for (const since of [undefined,'2026-12-14','2026-12-15']) {
    assert.deepEqual(buildPulse({ ...desk, since }), buildPulse({ ...full, since }));
  }
  const result = buildPulse({ ...desk, since: '2026-12-15' });
  const issues = new Map(result.attention.map(item => [item.productionId || item.taskId, item]));
  for (const id of ['changed','ambiguous','preview','conflict','recent','invalid']) assert.equal(issues.get(id)?.kind, 'uncertain', id);
  for (const id of ['original','recovered','recovery','undated','old']) assert.ok(!issues.has(id), id);
  assert.equal(result.counts.published, 1);
  const all = buildPulse(desk);
  for (const id of ['unrelated','failed','resubmitted']) assert.ok(all.attention.some(row => row.taskId === id), id);
  assert.ok(all.days.some(day => day.items.some(item => item.taskId === 'active')));
  assert.match(all.attention.find(item => item.productionId === 'draft').detail, /可能已上传/);
  assert.match(all.attention.find(item => item.productionId === 'upload').detail, /上传结果不明/);
  assert.equal(all.days.flatMap(day => day.items).filter(item => item.taskId === 'four').length, 1);
});

test('旧版生成处置在缺少核验字段时仍可读，明确的未通过核验优先', () => {
  const data = input();
  const open = () => buildPulse(data).attention.some(item => item.productionId === 'changed');
  assert.equal(open(), true);
  delete data.production.generationResolutionStatus;
  assert.equal(open(), false);
  data.production.generationResolutions[0].confirmed = false;
  assert.equal(open(), true);
});

test('数千条回执仍按关联草稿和所有日期筛选，首页不下载整份积压记录', () => {
  const full = largeInput(), desk = JSON.parse(JSON.stringify(projection(full)));
  for (const since of [undefined, '2026-12-15'])
    assert.deepEqual(buildPulse({ ...desk, since }), buildPulse({ ...full, since }));
  const bytes = value => Buffer.byteLength(JSON.stringify([value.production, value.operations]));
  assert.ok(bytes(desk) < bytes(full) / 10);
  assert.equal(desk.operations.runs, undefined);
  assert.equal(desk.production.runs.length, full.production.runs.length);
});
