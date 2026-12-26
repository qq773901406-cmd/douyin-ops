import test from 'node:test';
import assert from 'node:assert/strict';
import { operationReceipt, operationsPanel } from '../server/operations-panel.mjs';

function example() {
  const template = { kind: 'media.wan', input: { prompt: 'private-prompt' }, schedule: { type: 'once' }, status: 'unknown' };
  const tasks = [{ ...template, id: 'original', lastRunId: 'r1' },
    { ...template, id: 'recovery', kind: 'media.wanRecover', input: { taskId: 'original', other: 'private-value' }, lastRunId: 'r2' },
    { ...template, id: 'diagnosis', kind: 'content.diagnosis', schedule: { type: 'daily' }, lastRunId: 'r4' }];
  return { revision: 'tasks', settingsRevision: 'local', settings: { wanDepsDir: '', other: 'private-setting' },
    tasks, runs: [
      { id: 'r1', taskId: 'original', kind: 'media.wan', status: 'unknown', input: template.input, error: 'a'.repeat(300) + 'private-stack' },
      { id: 'r2', taskId: 'recovery', kind: 'media.wanRecover', status: 'completed',
        output: { originalTaskId: 'original', remoteResubmitted: false, asset: 'result.mp4', receipt: 'private-receipt' } },
      { id: 'r3', taskId: 'diagnosis', status: 'completed', output: { summary: 'private-prior-run' } },
      { id: 'r4', taskId: 'diagnosis', status: 'running', progress: { message: '2/5', details: 'private-progress' } }
    ], products: [], drafts: [{ id: 'd', title: 'test', asset: 'private-draft-path' }], scheduler: { running: true },
    catalog: [], bilibili: { records: [{ url: 'private-url' }], targets: [{ jobId: 'j', bvid: 'BV1234567890', account: 'private-account' }] } };
}

test('列表只展示最后一条回执，保留恢复事实和单次执行限制，原始回执按任务单独读取', () => {
  const state = example(), before = structuredClone(state), panel = operationsPanel(state);
  assert.deepEqual(panel.runs.map(row => row.id), ['r1', 'r2', 'r4']);
  assert.doesNotMatch(JSON.stringify(panel), /private-/);
  assert.equal(panel.tasks[0].recovered, true);
  assert.equal(panel.tasks[1].input.taskId, 'original');
  assert.equal(panel.runs[1].output.asset, 'result.mp4');
  assert.equal(panel.runs[2].progress.message, '2/5');
  assert.deepEqual(operationReceipt(state, 'diagnosis').runs, state.runs.slice(2));
  assert.throws(() => operationReceipt(state, 'other'), { status: 404 });
  assert.deepEqual(state, before);
  state.tasks[0].lastRunId = '';
  assert.equal(operationsPanel(state).tasks[0].attempted, true);
  for (const patch of [{ kind: 'other' }, { output: { originalTaskId: 'original', remoteResubmitted: true } }, { status: 'unknown' }]) {
    const copy = example(); Object.assign(copy.runs[1], patch);
    assert.equal(operationsPanel(copy).tasks[0].recovered, false);
  }
});

test('未变化时仅传版本，列表、调度或可选项改变均强制刷新，私有细节不进入摘要', () => {
  const state = example(), first = operationsPanel(state);
  assert.deepEqual(operationsPanel(state, first.panelRevision), { unchanged: true, panelRevision: first.panelRevision });
  for (const change of [
    row => row.scheduler.running = false, row => row.scheduler.busy = true, row => row.scheduler.error = 'probe',
    row => row.settingsRevision = 'new', row => row.bilibili.error = 'issues', row => row.bilibili.targets[0].title = 'changed',
    row => row.drafts[0].title = 'changed', row => row.products.push({ id: 'new' }), row => row.catalog.push({ kind: 'new' }),
    row => row.revision = 'new', row => row.legacy = { error: '同步失败' }
  ]) {
    const copy = example(); change(copy);
    const result = operationsPanel(copy, first.panelRevision);
    assert.notEqual(result.panelRevision, first.panelRevision);
    assert.equal(result.completionVersion, first.completionVersion);
  }
  state.runs[3].status = 'completed'; state.revision = 'changed';
  assert.notEqual(operationsPanel(state).completionVersion, first.completionVersion);
});
