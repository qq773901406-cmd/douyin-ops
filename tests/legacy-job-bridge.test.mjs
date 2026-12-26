import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { TaskRunner } from '../server/task-runner.mjs';
import { LegacyJobBridge, legacyJobSpec } from '../server/legacy-job-bridge.mjs';
import { saveCaptureJob } from '../workbuddy/connector/lib/capture-job.mjs';
import { captureJobRequest, captureJobRow, captureJobStatus } from '../public/legacy-pages.js';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

const job = { id: 'old-1', label: '公开数据回采', url: 'https://www.douyin.com/video/123456789', extractor: 'currentVideo', repeat: 'once', nextRunAt: '2026-10-24T06:00:00+08:00', enabled: true, runner: 'workbuddy', lastResult: null };
async function fixture(t, { execute, clock = () => new Date('2026-10-23T22:00:00Z'), getBinding } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'legacy-bridge-'));
  const jobsStore = new JsonStore(join(root, 'jobs.json'), []);
  const runner = new TaskRunner(root, { clock, handlers: { 'content.capture': { readOnly: true, validate: input => input, execute: execute || (async () => ({ status: 'completed', output: { views: 23, observedAt: clock().toISOString() } })) } } });
  const bridge = new LegacyJobBridge({ jobsStore, runner, getBinding });
  t.after(async () => { await bridge.stop(); await runner.stop(); await rm(root, { recursive: true, force: true }); });
  await runner.initialize(); await jobsStore.update(jobs => jobs.push(structuredClone(job)));
  return { jobsStore, runner, bridge };
}

test('后台空闲轮询减少账本读取，手动同步、执行回执和计划删除仍逐次核实', async t => {
  const { jobsStore, runner, bridge } = await fixture(t);
  await bridge.sync();
  const snapshot = t.mock.method(runner, 'snapshot');
  await bridge.poll();
  const before = snapshot.mock.callCount();
  assert.ok(before > 0);
  await bridge.poll(); await bridge.poll();
  assert.equal(snapshot.mock.callCount(), before);
  await bridge.sync();
  assert.ok(snapshot.mock.callCount() > before);
  const result = await runner.tick();
  await bridge.poll();
  assert.equal((await jobsStore.read()).value[0].lastResult.runId, result.id);
  await jobsStore.update(rows => rows.push({ ...job, id: 'old-2' }));
  await bridge.poll();
  assert.equal((await runner.snapshot()).tasks[1].enabled, true);
  await bridge.poll();
  await jobsStore.update(rows => { rows.length = 0; });
  await bridge.poll();
  assert.equal((await runner.snapshot()).tasks[1].enabled, false);
});

test('空的旧队列不会反复申请写锁，仍能停用已移除的计划', async t => {
  const { jobsStore, runner, bridge } = await fixture(t);
  await bridge.sync();
  assert.equal((await runner.snapshot()).tasks[0].enabled, true);
  await jobsStore.update(jobs => { jobs.length = 0; });
  jobsStore.update = async () => assert.fail('空队列不能申请写锁');
  const result = await bridge.sync();
  assert.deepEqual(result.jobs, []);
  assert.equal((await runner.snapshot()).tasks[0].enabled, false);
  assert.equal((await bridge.sync()).scheduler.error, '');
});

test('页面、保存入口和原计划都在本地核对目标类型，错误不入库，缺读数显示具体原因', async t => {
  const { jobsStore } = await fixture(t);
  for (const [url, extractor] of [
    [job.url, 'account'], [job.url, 'creatorMetrics'], [job.url + '?modal_id=111', 'currentVideo'],
    ['https://creator.douyin.com/creator-micro/home', 'creatorMetrics'],
    ['https://www.douyin.com/user/self?modal_id=12345', 'account'],
    ['https://www.douyin.com/', 'currentVideo'], ['https://www.douyin.com/user/self', ['account']]
  ]) {
    await assert.rejects(saveCaptureJob(jobsStore, { ...job, url, extractor }), { status: 400 });
    await assert.rejects(captureJobRequest({ jobLabel: '测试', jobUrl: url, extractor, repeat: 'once', nextRunAt: '2026-10-24T06:00' }), { status: 400 });
    assert.throws(() => legacyJobSpec({ ...job, url, extractor }), { status: 400 });
  }
  assert.equal((await jobsStore.read()).value.length, 1);
  const html = captureJobRow({ ...job, status: 'requires_action', lastResult: { output: { summary: '登录失败 <验证>' } } }, true);
  assert.match(html, /登录失败 &lt;验证&gt;/);
});

test('旧单次计划创建真实本地任务，回执自动回写旧入口，单次完成后暂停', async t => {
  const { jobsStore, runner, bridge } = await fixture(t, { getBinding: async () => ({ browserId: 'current-browser', accountId: 'account' }) });
  await bridge.sync(); const tasks = (await runner.snapshot()).tasks;
  assert.equal(tasks.length, 1); assert.equal(tasks[0].kind, 'content.capture'); assert.equal(tasks[0].input.browserId, 'current-browser');
  assert.equal(tasks[0].idempotencyKey, 'legacy-job:old-1'); assert.equal((await jobsStore.read()).value[0].runner, 'local');
  await runner.tick(); await bridge.sync();
  const saved = (await jobsStore.read()).value[0]; assert.equal(saved.enabled, false); assert.equal(saved.nextRunAt, ''); assert.equal(saved.lastResult.status, 'completed'); assert.equal(saved.lastResult.output.views, 23);
  await bridge.sync(); assert.equal((await runner.snapshot()).runs.length, 1);
});

test('每日/每周保留旧首次日期与北京时间，后续只计算未来槽位', async t => {
  let now = '2026-10-23T22:00:00Z';
  const { jobsStore, runner, bridge } = await fixture(t, { clock: () => new Date(now) });
  await jobsStore.update(jobs => Object.assign(jobs[0], { repeat: 'weekly', nextRunAt: '2026-11-09T06:00:00+08:00' }));
  await bridge.sync(); const task = (await runner.snapshot()).tasks[0];
  assert.equal(task.nextRunAt, '2026-11-08T22:00:00.000Z'); assert.deepEqual(task.schedule.daysOfWeek, [1]); assert.equal(await runner.tick(), null);
  now = '2026-11-08T22:00:00Z'; await runner.tick(); await bridge.sync();
  const saved = (await jobsStore.read()).value[0]; assert.equal(saved.enabled, true); assert.equal(saved.nextRunAt, '2026-11-15T22:00:00.000Z');
  assert.equal(legacyJobSpec({ ...job, repeat: 'daily' }).schedule.time, '06:00');
});

test('同一个回采请求跨入口并发保存和执行后重试，保留完成回执且不重新启用', async t => {
  const { jobsStore, runner, bridge } = await fixture(t);
  await jobsStore.update(jobs => jobs.splice(0));
  const values = { jobLabel: '回采 <测试>', jobUrl: job.url, extractor: job.extractor, repeat: 'once', nextRunAt: '2026-10-24T06:00' };
  const attempt = await captureJobRequest(values), { body } = attempt;
  const retry = await captureJobRequest(values);
  assert.equal(body.nextRunAt, '2026-10-23T22:00:00.000Z'); assert.equal(body.requestId, retry.body.requestId);
  const other = new JsonStore(jobsStore.path, []);
  const requests = await Promise.all([saveCaptureJob(jobsStore, body), saveCaptureJob(other, retry.body)]);
  assert.equal(requests.filter(r => r.created).length, 1);
  await bridge.sync();
  const [saved] = (await jobsStore.read()).value;
  assert.ok(attempt.matches(saved));
  for (const patch of [{ id: 'foreign' }, { url: job.url + '9' }, { extractor: 'account' }, { repeat: 'weekly' }])
    assert.equal(attempt.matches({ ...saved, ...patch }), false);
  assert.equal(captureJobStatus(saved, false), '调度未就绪');
  assert.equal(captureJobStatus(saved, true), '已排期');
  const row = captureJobRow(saved, true);
  assert.match(row, /2026-10-24 06:00/); assert.match(row, /&lt;测试&gt;/);
  assert.ok(row.includes('#operations?record=' + saved.taskId));
  await runner.tick(); await bridge.sync();
  const { created, job: replayed } = await saveCaptureJob(jobsStore, retry.body);
  assert.equal(created, false); assert.equal(replayed.enabled, false); assert.equal(replayed.nextRunAt, '');
  assert.ok(attempt.matches(replayed));
  assert.equal(captureJobStatus(replayed, true), '回采完成');
  assert.equal((await runner.snapshot()).runs.length, 1); assert.equal(await runner.tick(), null);
  assert.equal((await jobsStore.read()).value.length, 1);
  await assert.rejects(saveCaptureJob(other, { ...body, url: 'https://www.douyin.com/video/123456780' }), { status: 409 });
  attempt.acknowledge();
  const next = await captureJobRequest(values);
  assert.notEqual(next.body.requestId, body.requestId);
  next.acknowledge();
});

test('丢失旧 taskId 映射仍通过持久幂等键回找，不重建任务', async t => {
  const { jobsStore, runner, bridge } = await fixture(t);
  await bridge.sync(); const id = (await runner.snapshot()).tasks[0].id;
  await jobsStore.update(jobs => { delete jobs[0].taskId; jobs[0].runner = 'workbuddy'; });
  await bridge.sync(); assert.equal((await runner.snapshot()).tasks.length, 1); assert.equal((await jobsStore.read()).value[0].taskId, id);
});

test('旧任务停用/删除同步取消执行，保留新账本历史', async t => {
  const { jobsStore, runner, bridge } = await fixture(t);
  await bridge.sync();
  await jobsStore.update(jobs => { jobs[0].enabled = false; }); await bridge.sync(); assert.equal((await runner.snapshot()).tasks[0].status, 'cancelled');
  await jobsStore.update(jobs => jobs.push({ ...job, id: 'old-2' })); await bridge.sync(); assert.equal((await runner.snapshot()).tasks.length, 2);
  await jobsStore.update(jobs => jobs.splice(0, jobs.length)); await bridge.sync();
  const state = await runner.snapshot(); assert.equal(state.tasks.length, 2); assert.ok(state.tasks.every(task => !task.enabled)); assert.equal(await runner.tick(), null);
});

test('无效来源不执行不造成功记录，缺配置的真实回执会回写 requires_action', async t => {
  const { jobsStore, runner, bridge } = await fixture(t, { execute: async () => ({ status: 'requires_action', output: { reason: '登录状态失效' } }) });
  await jobsStore.update(jobs => jobs.push({ ...job, id: 'unsafe', url: 'https://creator.douyin.com.evil.test/' }));
  await bridge.sync(); assert.equal((await runner.snapshot()).tasks.length, 1);
  const unsafe = (await jobsStore.read()).value.find(item => item.id === 'unsafe'); assert.equal(unsafe.enabled, false); assert.equal(unsafe.lastResult.status, 'requires_action');
  await runner.tick(); await bridge.sync(); const saved = (await jobsStore.read()).value[0]; assert.equal(saved.lastResult.status, 'requires_action'); assert.equal(saved.lastResult.output.reason, '登录状态失效');
});

test('旧任务来源改变后暂停原任务，不偷偷用新目标复用已授权任务', async t => {
  const { jobsStore, runner, bridge } = await fixture(t); await bridge.sync();
  await jobsStore.update(jobs => { jobs[0].url = 'https://www.douyin.com/video/99999999'; }); await bridge.sync();
  assert.equal((await runner.snapshot()).tasks[0].enabled, false); assert.equal((await jobsStore.read()).value[0].lastResult.status, 'requires_action');
});

test('批量同步按同一份任务和回执快照回填，无变化的旧队列无需写锁', async t => {
  const { jobsStore, runner, bridge } = await fixture(t);
  await jobsStore.update(jobs => {
    for (let index = 2; index <= 8; index++) jobs.push({ ...job, id: 'old-' + index });
  });
  await bridge.sync();
  await runner.tick();
  const snapshot = runner.snapshot.bind(runner);
  let snapshots = 0;
  runner.snapshot = () => { snapshots++; return snapshot(); };
  const first = await bridge.sync();
  assert.equal(first.jobs.length, 8);
  assert.equal(first.jobs.filter(row => row.lastResult?.status === 'completed').length, 1);
  assert.equal(first.jobs.filter(row => row.enabled).length, 7);
  assert.ok(snapshots <= 2);
  snapshots = 0;
  jobsStore.update = async () => assert.fail('没有变化时不需要写锁');
  const again = await bridge.sync();
  assert.deepEqual(again.jobs, first.jobs);
  assert.ok(snapshots <= 2);
});

test('同步中到达的多次请求共享下一轮快照并观察到最新删除', async t => {
  const { jobsStore, runner, bridge } = await fixture(t);
  await bridge.sync();
  const perform = bridge.performSync.bind(bridge), snapshot = runner.snapshot.bind(runner);
  const entered = deferred(), resume = deferred();
  let passes = 0;
  bridge.performSync = () => { passes++; return perform(); };
  runner.snapshot = async () => {
    const state = await snapshot();
    if (passes === 1) { entered.resolve(); await resume.promise; }
    return state;
  };
  const first = bridge.sync();
  await entered.promise;
  await jobsStore.update(jobs => { jobs.length = 0; });
  const others = Array.from({ length: 10 }, () => bridge.sync());
  resume.resolve();
  await first;
  const results = await Promise.all(others);
  assert.equal(passes, 2);
  assert.ok(results.every(result => result.jobs.length === 0));
  assert.equal((await snapshot()).tasks[0].enabled, false);
});

for (const change of ['删除', '停用', '停止服务']) {
  test('读取浏览器绑定时' + change + '不会创建旧任务', async t => {
    const entered = deferred(), resume = deferred();
    const { jobsStore, runner, bridge } = await fixture(t, { getBinding: () => { entered.resolve(); return resume.promise; } });
    const syncing = bridge.sync();
    await entered.promise;
    const stopping = change === '停止服务' ? bridge.stop() : null;
    if (!stopping) await jobsStore.update(jobs => {
      if (change === '删除') jobs.length = 0;
      else jobs[0].enabled = false;
    });
    resume.resolve({});
    await Promise.all([syncing, stopping]);
    assert.equal((await runner.snapshot()).tasks.length, 0);
    assert.equal((await jobsStore.read()).value[0]?.taskId, undefined);
  });
}

test('明确恢复旧计划后两份记录保持一致，下一轮不会撤销，执行过的单次任务不能恢复', async t => {
  const { bridge, runner, jobsStore } = await fixture(t);
  await bridge.sync();
  const { tasks: [task] } = await runner.snapshot();
  const paused = await runner.cancel(task.id);
  await bridge.sync();
  assert.equal((await jobsStore.read()).value[0].enabled, false);
  for (const action of [bridge.resume(paused.tasks[0], paused.revision), bridge.sync()]) await action;
  await bridge.poll();
  const plan = (await jobsStore.read()).value[0], resumed = await runner.snapshot();
  assert.equal(plan.enabled, true);
  assert.equal(plan.nextRunAt, resumed.tasks[0].nextRunAt);
  assert.equal(plan.taskId, task.id);
  assert.equal(resumed.tasks[0].status, 'scheduled');
  const run = await runner.tick();
  await bridge.sync();
  const completed = await runner.snapshot();
  await assert.rejects(bridge.resume(completed.tasks[0], completed.revision), /单次任务已经尝试/);
  assert.equal((await jobsStore.read()).value[0].lastResult.runId, run.id);
  assert.equal(await runner.tick(), null);
});

test('恢复操作与已到期的回采重叠时，处理器等两份记录写完才读取', async t => {
  const entered = deferred(), next = deferred();
  let dispatched = 0;
  const { bridge, runner, jobsStore } = await fixture(t, { execute: async (input, { task }) => {
    await bridge.beforeCapture(task, {});
    dispatched++;
    return { status: 'completed', output: { views: 0 } };
  } });
  await bridge.sync();
  const paused = await runner.cancel((await runner.snapshot()).tasks[0].id);
  await bridge.sync();
  const write = jobsStore.atomicWrite.bind(jobsStore);
  jobsStore.atomicWrite = async (path, ...args) => {
    if (path === jobsStore.path) { entered.resolve(); await next.promise; }
    return write(path, ...args);
  };
  const resume = bridge.resume(paused.tasks[0], paused.revision);
  await entered.promise;
  const claim = await runner.enqueue(paused.tasks[0].id);
  assert.equal(claim.status, 'running');
  assert.equal(dispatched, 0);
  next.resolve();
  await resume;
  await runner.inFlight;
  assert.equal(dispatched, 1);
  const state = await runner.snapshot();
  assert.equal(state.runs.length, 1); assert.equal(state.runs[0].status, 'completed');
  await bridge.sync();
  assert.equal((await jobsStore.read()).value[0].enabled, false);
});

test('恢复排期写盘中断或时效不符，不遗留可执行的新排期', async t => {
  const { bridge, runner, jobsStore } = await fixture(t);
  await bridge.sync();
  const paused = await runner.cancel((await runner.snapshot()).tasks[0].id);
  await bridge.sync();
  await assert.rejects(bridge.resume(paused.tasks[0], 'wrong-revision'), { status: 409 });
  const write = jobsStore.atomicWrite.bind(jobsStore);
  jobsStore.atomicWrite = async (path, ...args) => {
    if (path === jobsStore.path) throw new Error('本次写盘未完成');
    return write(path, ...args);
  };
  await assert.rejects(bridge.resume(paused.tasks[0], paused.revision), /写盘/);
  assert.equal((await jobsStore.read()).value[0].enabled, false);
  assert.equal((await runner.snapshot()).tasks[0].enabled, false);
  assert.equal(await runner.tick(), null);
});

test('旧计划引用缺失或不同的任务时不重建、不覆盖原回执', async t => {
  for (const variant of ['missing', 'mismatch', 'receipt']) await t.test(variant, async sub => {
    const { bridge, runner, jobsStore } = await fixture(sub);
    if (variant === 'mismatch') await bridge.sync();
    const lastResult = { runId: 'saved-run', status: 'completed', output: { views: 0 } };
    await jobsStore.update(jobs => {
      Object.assign(jobs[0], { runner: 'local', lastResult });
      if (variant !== 'receipt') jobs[0].taskId = 'another-task';
    });
    await bridge.sync(); await bridge.sync();
    const [record] = (await jobsStore.read()).value;
    assert.equal(record.enabled, false);
    assert.equal(record.status, 'requires_action');
    assert.match(record.syncError, /未创建替代任务/);
    assert.match(captureJobRow(record, true), /未创建替代任务/);
    assert.deepEqual(record.lastResult, lastResult);
    if (variant !== 'receipt') assert.equal(record.taskId, 'another-task');
    const tasks = (await runner.snapshot()).tasks;
    assert.equal(tasks.length, variant === 'mismatch' ? 1 : 0);
    assert.ok(tasks.every(task => !task.enabled));
    assert.equal(await runner.tick(), null);
  });
});

test('首次读取旧账本失败后保留本地检查，账本恢复后只同步一次，不直接执行', async t => {
  const { bridge, runner, jobsStore } = await fixture(t);
  const read = jobsStore.read.bind(jobsStore);
  jobsStore.read = async () => { throw new Error('模拟读取失败'); };
  const status = await bridge.start();
  assert.equal(status.running, true);
  assert.match(status.error, /读取失败/);
  assert.equal((await runner.snapshot()).tasks.length, 0);
  jobsStore.read = read;
  await bridge.poll(); await bridge.poll();
  assert.equal(bridge.lastError, '');
  assert.equal((await runner.snapshot()).tasks.length, 1);
  assert.equal((await runner.snapshot()).runs.length, 0);
});

test('同一排期的 URL 规范化和时区等价显示不阻止合法同步', async t => {
  const { jobsStore, runner, bridge } = await fixture(t);
  await jobsStore.update(rows => Object.assign(rows[0], { url: 'HTTPS://WWW.DOUYIN.COM:443/video/123456789' }));
  await bridge.sync();
  const task = (await runner.snapshot()).tasks[0];
  assert.equal(task.enabled, true);
  assert.equal(task.input.url, job.url);
  assert.equal((await jobsStore.read()).value[0].nextRunAt, '2026-10-23T22:00:00.000Z');
  await bridge.beforeCapture(task, {});
});

test('旧时间被修改或计划首次参数已变更时不回填缓存的时间，也不执行原任务', async t => {
  for (const mode of ['old-time', 'new-source', 'new-time', 'new-hash', 'wrong-receipt']) await t.test(mode, async sub => {
    const { jobsStore, runner, bridge } = await fixture(sub);
    if (mode !== 'old-time') {
      await jobsStore.update(rows => { rows.length = 0; });
      await saveCaptureJob(jobsStore, { ...job, repeat: 'daily' });
    }
    if (mode !== 'new-source') await bridge.sync();
    const before = (await jobsStore.update(rows => {
      const row = rows[0];
      if (mode.endsWith('-time')) row.nextRunAt = '2027-01-15T02:03:00Z';
      if (mode === 'new-source') row.url = 'https://www.douyin.com/video/654321';
      if (mode === 'new-hash') row.requestHash = 'incorrect';
      if (mode === 'wrong-receipt') row.lastResult = { runId: 'foreign', status: 'completed', output: { views: 29 } };
    })).value[0];
    await bridge.sync();
    await bridge.sync();
    const [saved] = (await jobsStore.read()).value;
    assert.equal(saved.nextRunAt, before.nextRunAt);
    assert.equal(saved.enabled, false);
    assert.equal(saved.status, 'requires_action');
    assert.ok(saved.syncError);
    if (before.lastResult?.runId) assert.deepEqual(saved.lastResult, before.lastResult);
    const { tasks } = await runner.snapshot();
    if (mode === 'new-source') assert.equal(tasks.length, 0);
    assert.ok(tasks.every(task => !task.enabled));
    assert.equal(await runner.tick(), null);
  });
});

test('每日计划推进后沿用首个请求校验，重启仍只运行下一轮一次', async t => {
  let now = new Date('2026-10-23T22:00:00Z');
  const { jobsStore, runner, bridge } = await fixture(t, { clock: () => now });
  await jobsStore.update(rows => { rows.length = 0; });
  const { job: request } = await saveCaptureJob(jobsStore, { ...job, repeat: 'daily' });
  await bridge.sync();
  for (let i = 0; i < 3; i++) {
    const [task] = (await runner.snapshot()).tasks;
    await bridge.beforeCapture(task, {});
    assert.equal((await runner.tick()).status, 'completed');
    await new LegacyJobBridge({ jobsStore, runner }).sync();
    const [saved] = (await jobsStore.read()).value;
    assert.equal(saved.requestHash, request.requestHash);
    assert.equal(saved.enabled, true);
    now = new Date(now.getTime() + 86400000);
    assert.equal(saved.nextRunAt, now.toISOString());
  }
  assert.equal((await runner.snapshot()).runs.length, 3);
});

test('前一轮同步失败不会吞掉这期间到达的删除核对，也不会重复启动多轮', async t => {
  const { jobsStore, runner, bridge } = await fixture(t);
  await bridge.sync();
  const perform = bridge.performSync.bind(bridge), hold = deferred();
  let passes = 0;
  bridge.performSync = async () => {
    if (++passes === 1) { await hold.promise; throw new Error('首次读取失败'); }
    return perform();
  };
  const first = bridge.sync();
  await jobsStore.update(rows => { rows.length = 0; });
  const callers = Array.from({ length: 5 }, () => bridge.sync());
  hold.resolve();
  await assert.rejects(first, /首次读取失败/);
  const replies = await Promise.all(callers);
  assert.equal(passes, 2);
  assert.ok(replies.every(reply => reply.jobs.length === 0));
  assert.equal(bridge.lastError, '');
  assert.equal((await runner.snapshot()).tasks[0].enabled, false);
});

test('重复的旧任务编号不会触发创建、取消或覆盖结果', async t => {
  const { jobsStore, runner, bridge } = await fixture(t);
  await bridge.sync();
  const original = await runner.snapshot();
  await jobsStore.update(jobs => { jobs.length = 0; jobs.push({ ...job, id: 'dup' }, { ...job, id: 'dup' }); });
  await assert.rejects(bridge.sync(), /编号重复/);
  assert.equal((await runner.snapshot()).revision, original.revision);
  assert.equal((await jobsStore.read()).value[0].lastResult, null);
});
