import test from 'node:test';
import assert from 'node:assert/strict';
import { operationPage, operationSummary } from '../public/operations-list.js';

function fixture(length = 500) {
  const statuses = ['scheduled', 'running', 'paused', 'completed', 'cancelled', 'failed', 'interrupted', 'unknown', 'requires_action', 'completed'];
  const tasks = Array.from({ length }, (_, id) => ({ id: 't-' + id, name: '素材 ' + id,
    kind: 'content.capture', status: statuses[id % statuses.length], input: { notes: 'private' }, lastRunId: 'r-' + id }));
  const runs = tasks.map((task, index) => ({ id: task.lastRunId, status: task.status, taskId: task.id,
    error: index === 5 ? '访问超时' : '', output: { summary: index === 3 ? '采集成功' : '', raw: 'private' } }));
  return { tasks, runs, catalog: [{ kind: 'content.capture', label: '内容采集' }] };
}

test('500 个运营任务按新到旧均可翻页访问，旧任务直接定位并且不注入重复项', () => {
  const state = fixture(), page = operationPage(state);
  assert.equal(page.pages, 42);
  assert.equal(page.total, 500);
  assert.deepEqual(page.counts, { all: 500, active: 100, paused: 50, attention: 200, done: 150 });
  const visited = Array.from({ length: page.pages }, (_, index) => operationPage(state, { page: index + 1 }))
    .flatMap(({ rows }) => rows.map(row => row.task.id));
  assert.deepEqual(visited, state.tasks.map(task => task.id).reverse());
  const oldest = operationPage(state, { locate: 't-0' });
  assert.equal(oldest.page, 42);
  assert.equal(oldest.from, 493);
  assert.equal(oldest.to, 500);
  assert.equal(oldest.rows.at(-1).task.id, 't-0');
  assert.equal(operationPage(state, { page: -4 }).page, 1);
  assert.equal(operationPage(state, { group: 'paused', page: 50 }).page, 5);
});

test('组合搜索匹配任务、回执编号、功能、状态和摘要，不读取私有输入和完整回执', () => {
  const state = fixture();
  for (const [query, id] of [['素材  内容采集  访问超时', 't-5'], ['  R-27  结果待核实  ', 't-27'], ['CONTENT.CAPTURE 采集成功', 't-3']]) {
    const page = operationPage(state, { query });
    assert.deepEqual(page.rows.map(row => row.task.id), [id]);
    assert.equal(page.rows[0].attempted, true);
  }
  const failed = operationPage(state, { group: 'attention', query: '素材  访问超时' });
  assert.equal(failed.counts.attention, 1);
  assert.equal(failed.counts.done, 0);
  assert.equal(failed.rows[0].run.id, 'r-5');
  const empty = operationPage(state, { group: 'done', query: 'private', page: 50 });
  assert.equal(empty.total, 0);
  assert.deepEqual([empty.page, empty.from, empty.to], [1, 0, 0]);
  assert.equal(operationPage(fixture(0)).rows.length, 0);
});

test('失败、中断和执行中优先展示当前结果，不用旧输出冒充成功', () => {
  const output = { summary: '旧任务执行成功' };
  for (const status of ['failed', 'unknown', 'requires_action', 'interrupted', 'cancelled']) {
    assert.equal(operationSummary({}, { status, output, error: '核对失败' }), '核对失败');
    assert.doesNotMatch(operationSummary({}, { status, output }), /成功/);
  }
  assert.equal(operationSummary({}, { status: 'running', output, progress: { message: '读取中' } }), '读取中');
  assert.equal(operationSummary({}, { status: 'completed', output }), output.summary);
});

test('已核实恢复下载的任务从需处理移到已结束，原始中断状态不变', () => {
  const state = fixture(8);
  state.tasks[7].kind = 'media.wan';
  assert.equal(operationPage(state, { group: 'attention' }).rows.length, 3);
  state.runs.push({ taskId: 'local-download', kind: 'media.wanRecover', id: 'got', status: 'completed', output: { originalTaskId: 't-7' } });
  const result = operationPage(state, { group: 'done', query: '已恢复下载' });
  assert.equal(result.rows[0].task.status, 'unknown');
  assert.equal(result.rows[0].recovered, true);
  assert.equal(result.counts.attention, 0);
  assert.equal(operationPage(state, { group: 'attention' }).rows.length, 2);
  state.runs.at(-1).output.remoteResubmitted = true;
  assert.equal(operationPage(state, { group: 'attention' }).rows.length, 3);
  state.tasks[7].recovered = true;
  assert.equal(operationPage(state, { group: 'attention' }).rows.length, 2);
});
