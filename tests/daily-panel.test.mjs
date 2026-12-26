import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DailyProduction } from '../server/daily-production.mjs';
import { DailyProductionPanel } from '../server/daily-panel.mjs';
import { DeskSchedules } from '../server/desk-schedules.mjs';
import { TaskRunner } from '../server/task-runner.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { start, stop } from './workbench-http.fixture.mjs';

const at = time => Date.parse('2026-11-03T' + time + '+08:00');

async function directory(t) {
  const base = resolve('.codex_tmp');
  await mkdir(base, { recursive: true });
  const path = await mkdtemp(join(base, 'production-panel-'));
  assert.equal(dirname(path), base);
  t.after(() => rm(path, { recursive: true, force: true, maxRetries: 5 }));
  return path;
}

async function fixture(t) {
  const root = await directory(t);
  const workspace = new JsonStore(join(root, 'workspace.json'), { products: [] }, value => value);
  const store = new JsonStore(join(root, 'queue.json'), { config: {}, items: [] }, value => value);
  let now = at('05:59:59'), scans = 0;
  const service = new DailyProduction(root, workspace, { store }, { now: () => now });
  const read = service.snapshot.bind(service);
  service.snapshot = async options => { ++scans; return read(options); };
  const panel = new DailyProductionPanel(service);
  return { service, workspace, queue: store, root, panel, time: value => { now = value; }, scans: () => scans };
}

const enable = state => Object.assign(state.config, {
  enabled: true, accountId: 'fixture', browserId: 'test', authorizedAt: new Date(at('04:00:00')).toISOString(), firstDay: '2026-11-03'
});

test('首页共用小型轮询，状态未变跳过账本，独立更新与故障只涉及对应排期', async t => {
  const { service, scans, time, root } = await fixture(t);
  const runner = new TaskRunner(root);
  const desk = new DeskSchedules(service, runner);
  let taskScans = 0;
  const snapshot = runner.snapshot.bind(runner);
  runner.snapshot = () => { taskScans++; return snapshot(); };
  const daily = await desk.daily(), tasks = await desk.tasks();
  const headers = { 'x-doufeng-desk-daily': daily.deskRevision, 'x-doufeng-desk-tasks': tasks.deskRevision };
  assert.deepEqual(await desk.changes({}), {});
  assert.deepEqual(await desk.changes({ 'x-doufeng-desk-daily': 'invalid' }), {});
  assert.deepEqual(await desk.changes(headers), {});
  assert.deepEqual([scans(), taskScans], [1, 1]);
  time(at('06:00:00'));
  assert.deepEqual(await desk.changes(headers), {});
  assert.deepEqual([scans(), taskScans], [2, 1]);
  await runner.store.update(data => {
    data.tasks.push({ id: 'result', name: '中断记录', kind: 'media.wan', enabled: false, status: 'unknown',
      input: { text: 'private-test' }, schedule: { type: 'once' } });
  });
  const first = await desk.changes(headers);
  assert.equal(first.schedules.operations.tasks[0].name, '中断记录');
  assert.equal(first.schedules.production, undefined);
  assert.doesNotMatch(JSON.stringify(first), /private-test/);
  headers['x-doufeng-desk-tasks'] = first.schedules.operations.deskRevision;
  assert.deepEqual(await desk.changes(headers), {});
  runner.lastError = 'sensitive internal details';
  const error = (await desk.changes(headers)).schedules.operations;
  assert.equal(error.scheduler.error, '调度异常');
  assert.deepEqual([scans(), taskScans], [2, 3]);
  headers['x-doufeng-desk-tasks'] = error.deskRevision;
  await service.store.update(data => { data.runs.push({ id: 'changed', status: 'failed' }); });
  const second = await desk.changes(headers);
  assert.equal(second.schedules.production.runs[0].id, 'changed');
  assert.equal(second.schedules.operations, undefined);
  headers['x-doufeng-desk-daily'] = second.schedules.production.deskRevision;
  await writeFile(runner.store.path, '{');
  const broken = await desk.changes(headers);
  assert.equal(broken.schedules.operations, null);
  assert.equal(broken.schedules.production, undefined);
  assert.deepEqual([scans(), taskScans], [3, 4]);
});

test('生产面板闲置时跳过账本读取，调度、环境、队列、工作区或即梦索引变化各自刷新', async t => {
  const { service, panel, workspace, queue, scans, root } = await fixture(t);
  const first = await panel.read();
  assert.deepEqual(await panel.read(first.panelRevision), {
    unchanged: true, panelRevision: first.panelRevision, workspaceRevision: 'missing'
  });
  assert.equal(scans(), 1);
  assert.equal(first.jimengAvailable, false);
  await workspace.update(data => { data.account = 'local'; });
  const ws = await panel.read(first.panelRevision);
  assert.equal(ws.unchanged, true);
  assert.notEqual(ws.workspaceRevision, first.workspaceRevision);
  assert.equal(scans(), 2);
  service.timer = {};
  const ready = await panel.read(first.panelRevision);
  assert.equal(ready.readiness.checks.find(row => row.id === 'scheduler').state, 'ok');
  service.environment = { ok: false, message: '模拟渲染器故障' };
  const env = await panel.read(ready.panelRevision);
  assert.equal(env.environment.ok, false);
  service.busy = true;
  const busy = await panel.read(env.panelRevision);
  assert.equal(busy.busy, true);
  service.busy = false;
  await queue.update(data => { data.items.push({ status: 'uncertain' }); });
  const blocked = await panel.read(env.panelRevision);
  assert.equal(blocked.readiness.checks.find(row => row.id === 'queue').state, 'blocked');
  await mkdir(join(root, 'jimeng-workflow'));
  await writeFile(panel.index, '{}');
  const available = await panel.read(blocked.panelRevision);
  assert.equal(available.jimengAvailable, true);
  assert.equal(available.revision, first.revision);
  await service.store.update(state => { state.config.startTime = '08:30'; });
  const update = await panel.read(available.panelRevision);
  assert.notEqual(update.revision, first.revision);
  assert.equal(update.config.startTime, '08:30');
  await writeFile(workspace.path, '{');
  const damaged = await panel.read(update.panelRevision);
  assert.equal(damaged.workspaceRevision, null);
  assert.equal((await panel.read()).config.startTime, '08:30', '还能读取控制区');
});

test('生产面板保留完整的筛选和核实依据，隔离历史原片、请求与采集正文', async t => {
  const { service, panel } = await fixture(t);
  const marker = 'fixture-private-data'.repeat(250);
  await service.store.update(state => {
    state.newsLastSync = { at: '2026-11-03T00:00:00Z', added: 6, existing: 1, warnings: [{ message: '模拟采集提示', receipt: marker }] };
    for (let i = 1; i <= 6; i++) state.newsItems.push({
      id: String(i), title: '资讯-' + i, url: 'https://example.com/' + i,
      publishedAt: new Date(at('04:00:00') + i * 60000).toISOString(), description: marker
    });
    const candidate = {
      id: 'published-attempt', day: '2026-11-03', status: 'failed', trigger: 'scheduler',
      binding: { accountId: 'account', browserId: marker, executionMode: 'once', petSettings: { visualBrief: marker } },
      browserUpload: { startedAt: '2026-11-03T00:00:00Z', effectState: 'unknown', data: marker },
      sourceReferences: [{ title: '测试猫', url: 'https://example.com/pet', fullText: marker }, null],
      warnings: [{ message: '模拟异常', data: marker }], asset: marker, generationReceipt: { raw: marker },
      platformReview: { state: 'unknown', observedAt: '2026-11-03T00:00:00Z', raw: marker },
      audioVerification: { nonSilent: true, metadata: marker },
      motionVerification: { passed: false, metadata: marker }
    };
    state.runs.push(candidate);
  });
  const regular = await service.snapshot();
  const view = await panel.read();
  assert.equal(view.revision, regular.revision);
  assert.ok(JSON.stringify(regular).includes(marker));
  assert.equal(JSON.stringify(view).includes(marker), false);
  assert.equal(view.newsItems.length, 5);
  assert.deepEqual(view.newsItems.map(item => item.title), ['资讯-6', '资讯-5', '资讯-4', '资讯-3', '资讯-2']);
  const row = view.runs[0];
  assert.deepEqual(view.todayRun, row);
  assert.equal(row.hasAsset, true);
  assert.deepEqual(row.sourceReferences, [{ title: '测试猫', url: 'https://example.com/pet' }]);
  assert.deepEqual(row.warnings, ['模拟异常']);
  assert.deepEqual(view.lastSync.warnings, ['模拟采集提示']);
  assert.equal(row.binding.accountId, 'account');
  assert.equal(row.browserUpload.effectState, 'unknown');
  assert.equal(row.platformReview.observedAt, '2026-11-03T00:00:00Z');
  assert.deepEqual(row.audioVerification, { nonSilent: true });
  assert.deepEqual(row.motionVerification, { passed: false });
  assert.equal((await service.snapshot()).runs[0].generationReceipt.raw, marker);
});

test('生产面板在开工、超时、跨日和时钟回调时重算，已占用当天也核对开工点', async t => {
  const { service, panel, time } = await fixture(t);
  await service.store.update(enable);
  const waiting = await panel.read();
  assert.equal(waiting.scheduleState, 'waiting');
  time(at('06:00:00'));
  const due = await panel.read(waiting.panelRevision);
  assert.equal(due.scheduleState, 'due');
  time(at('12:00:00'));
  assert.equal((await panel.read(due.panelRevision)).unchanged, true);
  time(at('12:00:00') + 1);
  const missed = await panel.read(due.panelRevision);
  assert.equal(missed.scheduleState, 'missed');
  time(at('00:00:00') + 86400000);
  const tomorrow = await panel.read(missed.panelRevision);
  assert.equal(tomorrow.scheduleState, 'waiting');
  time(at('06:00:00'));
  assert.equal((await panel.read(tomorrow.panelRevision)).scheduleState, 'due');
  await service.store.update(data => {
    data.runs.push({ id: 'once', day: '2026-11-03', status: 'failed', previewOnly: false });
  });
  time(at('05:59:00'));
  const next = await panel.read();
  assert.match(next.nextRunAt, /2026-11-04/);
  time(at('06:00:00'));
  assert.equal((await panel.read(next.panelRevision)).scheduleState, 'done');
});

test('资讯按提前十分钟和最近四十八小时的实际边界更新，商品来源不缓存目录可用性', async t => {
  const { service, panel, time } = await fixture(t);
  const published = at('09:30:00');
  time(published - 600001);
  await service.store.update(data => {
    data.newsItems.push({ id: 'one', title: '新闻', url: 'https://example.com/news', sourceUrl: data.config.newsFeedUrl, publishedAt: new Date(published).toISOString() });
  });
  const future = await panel.read();
  assert.equal(future.eligible, 0);
  time(published - 600000);
  const eligible = await panel.read(future.panelRevision);
  assert.equal(eligible.eligible, 1);
  time(published + 2 * 86400000);
  const last = await panel.read();
  assert.equal(last.eligible, 1);
  time(published + 2 * 86400000 + 1);
  assert.equal((await panel.read(last.panelRevision)).eligible, 0);
  await service.store.update(data => { data.config.sourceMode = 'products'; });
  const source = result => result.readiness.checks.find(row => row.id === 'source').state;
  const unavailable = await panel.read();
  assert.equal(source(unavailable), 'blocked');
  await mkdir(service.inbox);
  const readable = await panel.read(unavailable.panelRevision);
  assert.equal(source(readable), 'ok');
  await rename(service.inbox, service.inbox + '-moved');
  assert.equal(source(await panel.read(readable.panelRevision)), 'blocked');
});

test('首页运营调度从未启动切换为运行或报错时分别刷新，重复读取复用更新后的版本', async t => {
  const { service, root } = await fixture(t);
  const runner = new TaskRunner(root);
  let running = false;
  runner.schedulerStatus = () => ({ running, busy:false, error:runner.lastError || '', checkSeconds:15 });
  const desk = new DeskSchedules(service, runner);
  const initial = await desk.tasks();
  assert.deepEqual(initial.scheduler, { running:false, error:'' });
  running = true;
  const started = await desk.tasks(initial.deskRevision);
  assert.deepEqual(started.scheduler, { running:true, error:'' });
  assert.notEqual(started.deskRevision, initial.deskRevision);
  assert.equal(await desk.tasks(started.deskRevision), undefined);
  running = false;
  runner.lastError = 'internal lease details';
  const failed = await desk.tasks(started.deskRevision);
  assert.deepEqual(failed.scheduler, { running:false, error:'调度异常' });
  assert.notEqual(failed.deskRevision, initial.deskRevision);
  assert.notEqual(failed.deskRevision, started.deskRevision);
  assert.equal(await desk.tasks(failed.deskRevision), undefined);
  assert.doesNotMatch(JSON.stringify(failed), /internal lease details/);
});

test('HTTP 每日生产只对显式面板请求返回简短响应，写入仍要求对应账本版本', async t => {
  const folder = await directory(t);
  const { base, child } = await start('127.0.0.1', folder);
  try {
    const route = base + '/api/daily-production';
    const view = { 'X-Doufeng-Daily-View': 'panel' };
    const read = async headers => {
      const response = await fetch(route, { headers });
      assert.equal(response.status, 200);
      return response.json();
    };
    // HTTP starts listening before the schedulers finish recovering. A
    // transition to running changes both the desk and panel revisions.
    const afterStartup = async (load, ready, name) => {
      const deadline = performance.now() + 5000;
      do {
        const state = await load();
        if (ready(state)) return state;
        await delay(25);
      } while (performance.now() < deadline);
      assert.fail(name + '未在本地测试服务内完成启动。');
    };
    const regular = await afterStartup(() => read({}),
      state => state.readiness.checks.some(check => check.id === 'scheduler' && check.state === 'ok') && !state.busy,
      '每日生产调度');
    const desk = await read({ 'X-Doufeng-Daily-View': 'desk' });
    assert.equal(desk.view, 'desk');
    assert.deepEqual(desk.runs, []);
    assert.equal(desk.config.enabled, regular.config.enabled);
    assert.equal(desk.config.sourceFolder, undefined);
    assert.equal(desk.revision, undefined);
    const data = await afterStartup(async () => {
      const tasks = await fetch(base + '/api/operations', { headers: { 'X-Doufeng-Operations-View': 'desk' } });
      assert.equal(tasks.status, 200);
      return tasks.json();
    // A filesystem without hard links cannot acquire the scheduler lease.
    // The failed-start summary must also have a stable revision.
    }, state => state.scheduler.running || state.scheduler.error, '运营任务调度');
    assert.deepEqual(data.scheduler, data.scheduler.running
      ? { running: true, error: '' } : { running: false, error: '调度异常' });
    assert.equal(data.view, 'desk');
    assert.deepEqual(data.tasks, []);
    assert.equal(data.runs, undefined);
    assert.equal(data.settings, undefined);
    assert.equal(data.bilibili, undefined);
    const revisions = { 'X-Doufeng-Desk-Daily': desk.deskRevision, 'X-Doufeng-Desk-Tasks': data.deskRevision };
    const home = async headers => {
      const response = await fetch(base + '/api/autopilot/home', { headers });
      assert.equal(response.status, 200);
      return response.json();
    };
    assert.equal((await home(revisions)).schedules, undefined);
    const fresh = await home({ ...revisions, 'X-Doufeng-Desk-Tasks': '0'.repeat(64) });
    assert.deepEqual(fresh.schedules.operations.tasks, []);
    assert.deepEqual(fresh.schedules.operations.scheduler, data.scheduler);
    assert.equal(fresh.schedules.operations.deskRevision, data.deskRevision);
    assert.equal(fresh.schedules.production, undefined);
    const shared = await fetch(base + '/shared/desk-activity.mjs');
    assert.equal(shared.status, 200);
    assert.match(await shared.text(), /export function operationHistory/);
    assert.ok(Array.isArray(regular.runs));
    assert.equal(regular.panelRevision, undefined);
    const panel = await read(view);
    assert.equal(panel.revision, regular.revision);
    assert.match(panel.panelRevision, /^[0-9a-f]{64}$/);
    const cache = { ...view, 'X-Doufeng-Daily-Revision': panel.panelRevision };
    const same = await read(cache);
    assert.equal(same.unchanged, true);
    assert.equal(same.config, undefined);
    const blocked = await fetch(route + '/resume-generation', {
      method: 'POST', headers: { ...view, 'Content-Type': 'application/json', Origin: base, 'If-Match': panel.revision },
      body: JSON.stringify({ id: 'unknown', confirmed: true })
    });
    assert.equal(blocked.status, 428);
    const inspect = await fetch(route + '/preview-resume-state?id=unknown', { headers: view });
    const details = await inspect.json();
    assert.equal(details.canResume, false);
    assert.equal(details.status, 'blocked');
    assert.equal(details.resumeKey, undefined);
    const save = revision => fetch(route + '/schedule', {
      method: 'POST', headers: { ...view, 'Content-Type': 'application/json', Origin: base, 'If-Match': revision },
      body: JSON.stringify({ executionMode: 'daily', startTime: '11:15' })
    });
    assert.equal((await save(panel.panelRevision)).status, 409);
    const response = await save(panel.revision);
    const result = await response.json();
    assert.equal(response.status, 200, result.message);
    assert.equal(result.config.enabled, false);
    assert.notEqual(result.panelRevision, panel.panelRevision);
    assert.equal((await read(cache)).config.startTime, '11:15');
    assert.equal((await save(panel.revision)).status, 409);
  } finally { await stop(child); }
});
