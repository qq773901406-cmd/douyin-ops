import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { AutomationService } from '../server/automation-service.mjs';
import { DailyProduction } from '../server/daily-production.mjs';
import { DouyinTracking } from '../server/douyin-tracking.mjs';
import { startPublishingSchedulers, startScheduler, stopScheduler } from '../server/scheduler-lifecycle.mjs';

function gate() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

for (const Service of [AutomationService, DailyProduction, DouyinTracking]) {
  test(`${Service.name} 同时启动只初始化一次，停止不允许旧初始化重新启动轮询`, async t => {
    const hold = gate();
    let reads = 0, ticks = 0;
    const read = async () => {
      reads++;
      await hold.promise;
      return { value: { config: { enabled: false }, runs: [], items: [] } };
    };
    const tick = async () => { ticks++; };
    const service = Object.assign(Object.create(Service.prototype), {
      timer: null, intervalMs: 60000, stopping: false, busy: false,
      store: { read }, initialize: read, collectBatch: tick, tick, run: tick,
    });
    t.after(() => service.stop());
    const a = service.start(), b = service.start();
    service.stop();
    hold.resolve();
    await Promise.all([a, b]);
    assert.equal(reads, 1);
    assert.equal(service.timer, null);
    assert.equal(service.stopping, true);
    await Promise.all([service.start(), service.start()]);
    assert.equal(reads, 2);
    assert.ok(service.timer);
    const current = service.timer;
    await service.start();
    assert.equal(service.timer, current);
    assert.equal(ticks, 0);
    assert.equal(service.stopping, false);
  });
}

test('重新启动要等待前一次初始化退出，过期动作不会安装或清理新定时器', async t => {
  const service = {}, hold = gate(), order = [];
  const options = { intervalMs: 60000, tick: assert.fail, onError: assert.fail };
  t.after(() => stopScheduler(service));
  const old = startScheduler(service, { ...options, initialize: async active => {
    order.push('old');
    await hold.promise;
    assert.equal(active(), false);
    order.push('released');
  } });
  stopScheduler(service);
  const next = startScheduler(service, { ...options, initialize: async active => {
    assert.equal(active(), true);
    order.push('new');
  } });
  assert.deepEqual(order, ['old']);
  hold.resolve();
  await Promise.all([old, next]);
  assert.deepEqual(order, ['old', 'released', 'new']);
  assert.ok(service.timer);
  assert.equal(service.stopping, false);
});

test('慢轮询没有重入，停止后晚到的异常不覆盖状态，也不允许旧轮次继续调度', async t => {
  const service = {}, started = gate(), hold = gate(), errors = [];
  let count = 0;
  const options = { intervalMs: 5, initialize: async () => {}, tick: async () => {
    count++; started.resolve(); await hold.promise; throw new Error('expired task');
  }, onError: error => errors.push(error) };
  t.after(() => stopScheduler(service));
  await startScheduler(service, options);
  service.timer.ref();
  await started.promise;
  await delay(30);
  let drained = false;
  const stopped = stopScheduler(service).then(() => { drained = true; });
  const repeated = stopScheduler(service);
  await assert.rejects(startScheduler(service, options), { status: 409 });
  assert.equal(drained, false, 'slow poll is still reading even when the service is not busy');
  hold.resolve();
  await Promise.all([stopped, repeated]);
  assert.equal(drained, true);
  assert.equal(count, 1);
  assert.deepEqual(errors, []);
  assert.equal(service.timer, null);
  await startScheduler(service, { ...options, intervalMs: 60000 });
  assert.ok(service.timer);
  assert.equal(count, 1);
});

test('发布和生产依次恢复，单项失败保留原错误，停止后不再启动回采', async () => {
  const events = [], logs = [];
  let stopping = false;
  const services = {
    automation: { start: async () => { events.push('queue'); await delay(5); events.push('release'); } },
    dailyProduction: { start: async () => { events.push('daily'); throw new Error('test recovery blocked'); } },
    douyinTracking: { start: async () => { events.push('tracking'); } },
  };
  await startPublishingSchedulers(services, () => stopping, value => logs.push(value));
  assert.deepEqual(events, ['queue', 'release', 'daily', 'tracking']);
  assert.equal(services.dailyProduction.error, 'test recovery blocked');
  assert.equal(logs.length, 1);
  events.length = 0;
  const startup = startPublishingSchedulers(services, () => stopping);
  stopping = true;
  await startup;
  assert.deepEqual(events, ['queue', 'release']);
});
