import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { AutomationService } from '../server/automation-service.mjs';
import { DailyProduction } from '../server/daily-production.mjs';
import { DouyinTracking } from '../server/douyin-tracking.mjs';
import { idleSchedule } from '../server/idle-schedule.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';

const at = time => Date.parse('2026-11-05T' + time + '+08:00');

async function fixture(t) {
  const base = resolve('.codex_tmp');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, 'idle-poll-'));
  assert.equal(dirname(dir), base);
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  let now = at('05:59:00'), claims = 0;
  const clock = () => now;
  // Stop at the publication lease. No real reader, publisher or timer.
  const automation = new AutomationService(dir);
  automation.lease = async () => { ++claims; throw new Error('fixture claim'); };
  const daily = new DailyProduction(dir, null, automation, { now: clock });
  const tracking = new DouyinTracking(dir, { automation, now: clock });
  await tracking.initialize();
  const queue = new JsonStore(join(dir, 'fixture-queue.json'), { config: { enabled: false }, items: [] });
  await queue.replace({ config: { enabled: false }, items: [] }, 'missing');
  automation.store = queue;
  const counts = new Map();
  for (const owner of [daily, tracking, automation]) {
    owner.timer = {};
    const read = owner.store.read.bind(owner.store);
    counts.set(owner, 0);
    owner.store.read = () => { counts.set(owner, counts.get(owner) + 1); return read(); };
  }
  return { automation, daily, tracking, queue, count: service => counts.get(service), claims: () => claims,
    time: value => { now = value; }, clock };
}

test('生产计划暂停、正式运行前和已占用当天跳过重复读取，提前排期和到达开工时间立即唤醒', async t => {
  const f = await fixture(t), { daily } = f;
  const poll = () => daily.run(false, 'scheduler');
  for (let i = 0; i < 12; ++i) await poll();
  assert.equal(f.count(daily), 1);
  await daily.store.update(data => Object.assign(data.config, {
    enabled: true, accountId: 'fake', browserId: 'test', authorizedAt: new Date(at('05:00:00')).toISOString(), firstDay: '2026-11-05', startTime: '12:30'
  }));
  const afterChange = f.count(daily);
  await poll(); await poll();
  assert.equal(f.count(daily), afterChange + 1);
  await daily.store.update(data => { data.config.startTime = '06:00'; });
  await poll();
  f.time(at('05:59:59')); await poll();
  assert.equal(f.claims(), 0);
  f.time(at('06:00:00')); await assert.rejects(poll(), /fixture claim/);
  assert.equal(f.claims(), 1);
  daily.error = '';
  await daily.store.update(data => data.runs.push({ id: 'done', status: 'failed', day: '2026-11-05' }));
  await poll();
  const afterDay = f.count(daily);
  f.time(at('23:59:00')); await poll();
  assert.equal(f.count(daily), afterDay);
  f.time(at('00:00:00') + 86400000); await poll();
  assert.equal(f.count(daily), afterDay + 1);
  assert.equal(f.claims(), 1);
  f.time(at('06:00:01') + 86400000); await assert.rejects(poll(), /fixture claim/);
  assert.equal(f.claims(), 2);
});

test('发布队列按最早的已批准排期唤醒，跳过空闲解码但保留版本变化与时钟回拨检查', async t => {
  const f = await fixture(t), { automation, queue } = f;
  t.mock.method(Date, 'now', f.clock);
  await automation.tick(); await automation.tick();
  assert.equal(f.count(automation), 1);
  await queue.update(data => {
    data.config.enabled = true;
    data.items = ['09:00:00', '06:00:00'].map(time => ({ status: 'approved', scheduledAt: new Date(at(time)).toISOString() }));
  });
  await automation.tick();
  const count = f.count(automation);
  await automation.tick();
  assert.equal(f.count(automation), count);
  f.time(at('05:50:00'));
  await automation.tick();
  assert.equal(f.count(automation), count + 1);
  assert.equal(f.claims(), 0);
  f.time(at('06:00:00'));
  await automation.tick();
  assert.equal(f.claims(), 1);
  assert.match(automation.lastError, /fixture claim/);
});

test('抖音集中回采在设定时刻认领，确认写入待办沿用自身的重试时钟', async t => {
  const f = await fixture(t), { tracking } = f;
  for (let i = 0; i < 8; ++i) await tracking.tick();
  assert.equal(f.count(tracking), 1);
  f.time(at('06:30:00'));
  await assert.rejects(tracking.tick(), /fixture claim/);
  assert.equal(f.claims(), 1);
  tracking.error = '';
  tracking.store = new JsonStore(join(tracking.store.path, '..', 'pending.json'), {
    version: 1, records: [{ sequence: 2, projectedSequence: 1 }],
    config: { enabled: true, dailyTime: '10:00', firstDay: '2026-11-05' }, automaticRuns: []
  });
  let projected = 0;
  tracking.needsProjection = () => f.clock() >= at('06:30:30');
  tracking.syncSaved = async () => { ++projected; };
  await tracking.tick();
  assert.equal(projected, 0);
  f.time(at('06:30:30')); await tracking.tick();
  assert.equal(projected, 1);
  assert.equal(f.claims(), 1);
});

test('文件被替换或读取中断不复用旧决定，停止再启动清除上个计时器的结果', async t => {
  const f = await fixture(t), { automation: service, queue } = f;
  const poll = () => idleSchedule(service, f.clock);
  const missing = await poll();
  await writeFile(queue.path, 'changed');
  await missing.defer();
  const actual = await poll();
  assert.ok(!actual.skip);
  await actual.defer();
  assert.equal((await poll()).skip, true);
  service.timer = {};
  assert.ok(!(await poll()).skip);
  await service.tick();
  assert.match(service.lastError, /JSON|解析|数据|读取|文件/);
  assert.equal(f.claims(), 0);
});
