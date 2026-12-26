import test from 'node:test';
import assert from 'node:assert/strict';
import { previewApproval, previewSummary } from '../server/preview-control.mjs';
import { previewAction } from '../public/preview-resume.js';

const mode = {
  id: 'one', runId: 'one', revision: 'r', status: 'ready', operation: 'recover', checkpoint: 'a'.repeat(64),
  canResume: true, completedShots: 2, remainingShots: 2, retryNotBefore: '2026-11-07T10:00:00+08:00',
  eventEvidence: { path: '/private', sessionHash: 'secret' }, remoteFailure: { message: 'private' }
};
const versions = { daily: { revision: 'a' }, workspace: { revision: 'b' }, queue: { revision: 'c' } };
const approval = plan => previewApproval(plan, mode.id, versions);
const summary = plan => previewSummary({ ...plan, resumeKey: approval(plan) });
const when = value => String(value);

test('断点检查只返回需要解释和确认的操作，不把底层路径、会话和供应商错误带到页面', () => {
  const result = summary(mode);
  assert.equal(result.canResume, true);
  assert.match(result.resumeKey, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(result), /private|secret|eventEvidence|checkpoint/);
  assert.match(previewAction(result, when), /取回第 3 段.*生成尚未开始的 1 段/);
  const unavailable = summary({ ...mode, status: 'blocked', canResume: false, message: 'provider secret' });
  assert.doesNotMatch(JSON.stringify(unavailable), /secret/);
  assert.equal(unavailable.canResume, false);
});

test('缺少核对结果、任务编号不符或镜头数量矛盾时，服务端与页面都不接受续作', () => {
  for (const patch of [
    { canResume: false }, { status: 'quota_wait' }, { operation: 'start-over' },
    { completedShots: 3 }, { remainingShots: 2.5 }, { remainingShots: -1, completedShots: 5 },
    { operation: 'project-completed' }, { completedShots: 4, remainingShots: 0 },
    { operation: 'quota-retry', retryNotBefore: '' }, { operation: 'quota-retry', retryNotBefore: 'x' }
  ]) {
    const invalid = { ...mode, ...patch };
    assert.equal(approval(invalid), undefined);
    assert.equal(previewAction({ ...invalid, resumeKey: approval(mode) }, when), '');
  }
  assert.equal(approval({ ...mode, runId: 'other' }), undefined);
  assert.equal(approval({ ...mode, checkpoint: 'invalid' }), undefined);
  assert.equal(approval({ ...mode, checkpoint: [mode.checkpoint] }), undefined);
  assert.equal(previewAction({ ...mode, resumeKey: '' }, when), '');
});

test('续作说明分别列明只恢复归档、只下载、额度失败的一次尝试，不把动作混为一谈', () => {
  const archive = summary({ ...mode, operation: 'project-completed', completedShots: 4, remainingShots: 0 });
  assert.match(previewAction(archive, when), /只将这条预览归档/);
  const download = summary({ ...mode, completedShots: 3, remainingShots: 1 });
  assert.match(previewAction(download, when), /取回第 4 段/);
  assert.doesNotMatch(previewAction(download, when), /尚未开始/);
  const quota = summary({ ...mode, operation: 'quota-retry' });
  assert.notEqual(quota.resumeKey, approval(mode));
  assert.match(previewAction(quota, when), /明确失败.*只对该段尝试一次/);
  assert.equal(previewAction({ ...quota, retryNotBefore: undefined }, when), '');
});
