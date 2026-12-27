import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DouyinTracking } from '../server/douyin-tracking.mjs';
import { AutomationService } from '../server/automation-service.mjs';
import { DailyProduction } from '../server/daily-production.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'doufeng-tracking-daily-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = new JsonStore(join(directory, 'workspace.json'), normalizeState(), normalizeState);
  const automation = new AutomationService(directory), dailyProduction = new DailyProduction(directory, workspace, automation);
  const binding = { accountId: 'account', browserId: 'browser' };
  await automation.store.update(state => Object.assign(state.config, binding, { verifiedAt: '2026-10-24T00:00:00Z' }));
  await dailyProduction.store.update(state => {
    Object.assign(state.config, binding);
    for (let i = 0; i < 2; i++) state.runs.push({ id: randomUUID(), status: 'submitted', title: `标题${i}`, caption: '完整文案', binding,
      sha256: String(i + 1).repeat(64), submitStartedAt: '2026-10-24T00:00:00Z', sourceMode: 'news', previewOnly: false });
  });
  let now = Date.parse('2026-10-26T10:15:00+08:00'), batches = [];
  const options = { workspace, automation, dailyProduction, now: () => now,
    collectBatch: async targets => { batches.push(targets); return targets.map(target => ({ ref: target.ref, proposal: null })); } };
  const tracking = new DouyinTracking(directory, options);
  t.after(() => tracking.stop());
  return { directory, automation, dailyProduction, options, tracking, batches, setTime: value => { now = Date.parse(value); } };
}

test('旧记录迁移为每天06:30且启动不立即开窗，过点配置从下一天开始', async t => {
  const f = await fixture(t);
  await f.tracking.start();
  assert.equal(f.batches.length, 0);
  const state = await f.tracking.snapshot();
  assert.deepEqual(state.config, { enabled: true, dailyTime: '06:30', timeZone: 'Asia/Shanghai', firstDay: '2026-10-27' });
  assert.equal(state.scheduler.nextRunAt, '2026-10-26T22:30:00.000Z');
  await f.tracking.tick();
  assert.equal(f.batches.length, 0);
  assert.equal((await f.tracking.snapshot()).automaticRuns.length, 0);
});

test('发布仍占用执行权时等待，不占用当天的一次回采，释放后只检查一批', async t => {
  const f = await fixture(t);
  await f.tracking.initialize();
  f.setTime('2026-10-27T06:30:00+08:00');
  const release = await f.automation.lease();
  await f.tracking.tick();
  const waiting = await f.tracking.snapshot();
  assert.equal(waiting.scheduler.error, '');
  assert.match(waiting.scheduler.executionWait, /已有发布或回采/);
  assert.equal(waiting.automaticRuns.length, 0);
  assert.equal(f.batches.length, 0);
  await release();
  await f.tracking.tick(); await f.tracking.tick();
  assert.equal((await f.tracking.snapshot()).scheduler.executionWait, undefined);
  assert.equal(f.batches.length, 1);
});

test('空闲轮询一次读取、零次写入，账号绑定在读取目标之后改变会阻止开窗', async t => {
  const f = await fixture(t);
  await f.tracking.initialize();
  const read = f.tracking.store.read.bind(f.tracking.store), update = f.tracking.store.update.bind(f.tracking.store);
  let reads = 0, writes = 0;
  f.tracking.store.read = () => { reads++; return read(); };
  f.tracking.store.update = (...args) => { writes++; return update(...args); };
  for (let i = 0; i < 10; i++) await f.tracking.tick();
  assert.equal(reads, 10);
  assert.equal(writes, 0);
  const targets = f.tracking.targets.bind(f.tracking);
  f.tracking.targets = async () => {
    const result = await targets();
    await f.automation.store.update(state => { state.config.browserId = 'changed-browser'; });
    return result;
  };
  f.setTime('2026-10-27T06:30:00+08:00');
  await assert.rejects(f.tracking.tick(), /一致的账号与浏览器/);
  assert.equal(f.batches.length, 0);
  assert.equal(f.automation.publisher.windows.status().busy, false);
});

test('切换至 OpenAPI 后，即使同账号已绑定，也不能沿用旧作品的浏览器身份自动回采', async t => {
  const { automation, options, tracking, setTime, batches } = await fixture(t);
  const workspaceAccount = '测试工作区';
  const accountKey = 'd'.repeat(64);
  automation.workspace = options.workspace;
  await automation.workspace.update(state => { state.account = workspaceAccount; });
  automation.openApi = { async check(id, key) {
    assert.equal(id, 'account');
    assert.equal(key, accountKey);
  } };
  await tracking.initialize();
  assert.equal((await tracking.targets()).length, 2);
  const switchChannel = async input => automation.bindOpenApi(
    { confirmed: true, ...input }, (await automation.store.read()).revision
  );
  await switchChannel({ pending: true, workspaceAccount });
  for (const day of ['2026-10-27', '2026-10-28']) {
    const verified = day === '2026-10-28';
    if (verified) await switchChannel({ accountId: 'account', accountKey });
    const { config } = (await automation.store.read()).value;
    assert.equal(config.publishChannel, 'openapi');
    assert.equal(Boolean(config.verifiedAt), verified);
    assert.equal(config.browserId, '');
    setTime(day + 'T06:30:00+08:00');
    await assert.rejects(tracking.tick(), /账号与浏览器绑定/);
    await tracking.tick();
    const { automaticRuns, records } = (await tracking.store.read()).value;
    assert.deepEqual(automaticRuns.filter(run => run.day === day).map(run => run.status), ['failed']);
    assert.equal(records.length, 0);
    assert.equal(batches.length, 0);
    assert.equal(automation.publisher.windows.status().busy, false);
  }
});

test('到点集中一次，失败后同日重启不再开窗，次日继续', async t => {
  const f = await fixture(t);
  await f.tracking.initialize();
  f.setTime('2026-10-27T06:30:01+08:00');
  await f.tracking.tick();
  assert.equal(f.batches.length, 1);
  assert.equal(f.batches[0].length, 2);
  let snapshot = await f.tracking.snapshot();
  assert.equal(snapshot.automaticRuns[0].status, 'failed');
  assert.equal(snapshot.config.enabled, true);
  await f.tracking.tick();
  const restarted = new DouyinTracking(f.directory, f.options);
  await restarted.start(); t.after(() => restarted.stop());
  await restarted.tick();
  assert.equal(f.batches.length, 1);
  f.setTime('2026-10-28T06:30:01+08:00');
  await restarted.tick();
  assert.equal(f.batches.length, 2);
  assert.equal((await restarted.snapshot()).automaticRuns.length, 2);
});

test('回采认领前窗口预约被替换，同一批作品在时限内仍能采集一次', async t => {
  const f = await fixture(t), windows = f.automation.publisher.windows;
  const acquire = windows.acquire.bind(windows);
  windows.acquire = async (...args) => {
    const ticket = await acquire(...args);
    assert.equal(typeof ticket.verify, 'function');
    ticket.verify = async () => { throw Object.assign(new Error('changed'), { code: 'BROWSER_WINDOW_BUSY' }); };
    return ticket;
  };
  await f.tracking.initialize();
  f.setTime('2026-10-27T06:30:00+08:00');
  await f.tracking.tick();
  const waiting = await f.tracking.snapshot();
  assert.match(waiting.scheduler.windowWait, /正在使用窗口/);
  assert.equal(waiting.automaticRuns.length, 0);
  assert.equal(f.batches.length, 0);
  assert.equal(windows.status().busy, false);
  windows.acquire = acquire;
  await f.tracking.tick();
  await f.tracking.tick();
  assert.deepEqual(f.batches.map(batch => batch.length), [2]);
  assert.equal(windows.status().busy, false);
});

test('窗口已占用先等待，释放后用同一个预约执行全部作品且只认领一次', async t => {
  const f = await fixture(t);
  const windows = f.automation.publisher.windows;
  const releasePreview = await windows.acquire();
  await f.tracking.initialize();
  f.setTime('2026-10-27T06:30:00+08:00');
  await f.tracking.tick();
  const waiting = await f.tracking.snapshot();
  assert.match(waiting.scheduler.windowWait, /正在使用窗口/);
  assert.equal(waiting.automaticRuns.length, 0);
  assert.equal(f.batches.length, 0);
  assert.equal(windows.status().busy, true);
  releasePreview();
  f.tracking.collectBatch = async (targets, reservation) => {
    assert.equal(typeof reservation, 'function');
    const release = await windows.claim(reservation);
    try {
      await assert.rejects(windows.acquire(), { code: 'BROWSER_WINDOW_BUSY' });
      const saved = await f.tracking.snapshot();
      assert.equal(saved.automaticRuns[0].status, 'running');
      assert.equal(saved.scheduler.windowWait, undefined);
      return await f.options.collectBatch(targets);
    } finally { release(); }
  };
  f.setTime('2026-10-27T06:38:00+08:00');
  await f.tracking.tick();
  await f.tracking.tick();
  assert.deepEqual(f.batches.map(batch => batch.length), [2]);
  assert.equal(windows.status().busy, false);
});

test('上个窗口关闭结果不明只核实，错过十分钟后不再探测也不开窗', async t => {
  const f = await fixture(t);
  const windows = f.automation.publisher.windows;
  let probes = 0;
  const release = await windows.acquire();
  release(async () => { probes++; return false; });
  await f.tracking.initialize();
  f.setTime('2026-10-27T06:30:00+08:00');
  await f.tracking.tick();
  assert.match((await f.tracking.snapshot()).scheduler.windowWait, /未确认关闭/);
  assert.equal((await f.tracking.snapshot()).automaticRuns.length, 0);
  f.setTime('2026-10-27T06:40:01+08:00');
  await f.tracking.tick();
  assert.equal(probes, 1);
  assert.equal((await f.tracking.snapshot()).automaticRuns[0].status, 'skipped');
  assert.equal(f.batches.length, 0);
  assert.deepEqual(windows.status(), { busy: false, cleanupPending: true });
});

test('等待执行锁、认领写盘或读取作品时越过时限都不补开窗口', async t => {
  for (const stage of ['lease', 'claim', 'targets']) await t.test(stage, async sub => {
    const f = await fixture(sub);
    await f.tracking.initialize();
    f.setTime('2026-10-27T06:39:59+08:00');
    const owner = stage === 'lease' ? f.automation : stage === 'claim' ? f.tracking.store : f.tracking;
    const method = stage === 'claim' ? 'update' : stage;
    const original = owner[method].bind(owner);
    owner[method] = async (...args) => {
      const result = await original(...args);
      f.setTime('2026-10-27T06:40:01+08:00');
      return result;
    };
    await f.tracking.tick();
    assert.equal(f.batches.length, 0);
    assert.equal((await f.tracking.snapshot()).automaticRuns[0].status, 'skipped');
    assert.equal(f.automation.publisher.windows.status().busy, false);
  });
});

test('取到目标后另一个实例暂停排期，原自动回采会跳过并释放窗口', async t => {
  const f = await fixture(t), other = new DouyinTracking(f.directory, f.options);
  await f.tracking.initialize(); f.setTime('2026-10-27T06:30:00+08:00');
  const targets = f.tracking.targets.bind(f.tracking);
  f.tracking.targets = async () => {
    const rows = await targets();
    await other.configure({ enabled: false, dailyTime: '06:30' }, (await other.snapshot()).revision);
    return rows;
  };
  await f.tracking.tick();
  assert.equal(f.batches.length, 0);
  const state = await f.tracking.snapshot();
  assert.equal(state.config.enabled, false); assert.equal(state.automaticRuns[0].status, 'skipped');
  assert.equal(f.automation.publisher.windows.status().busy, false);
});

test('自动与手动回采丢失执行权时均不开窗，不改写新锁或认领记录', async t => {
  for (const automatic of [true, false]) await t.test(automatic ? '自动' : '手动', async sub => {
    const f = await fixture(sub);
    await f.tracking.initialize(); f.setTime('2026-10-27T06:30:00+08:00');
    const targets = f.tracking.targets.bind(f.tracking);
    const path = join(f.automation.directory, 'runner.lock'), newOwner = JSON.stringify({ owner: randomUUID(), pid: process.pid });
    f.tracking.targets = async () => {
      const rows = await targets();
      await writeFile(path, newOwner);
      return rows;
    };
    await assert.rejects(automatic ? f.tracking.tick() : f.tracking.checkNow(), /执行权已变化/);
    assert.equal(f.batches.length, 0);
    assert.equal(f.automation.publisher.windows.status().busy, false);
    assert.equal(await readFile(path, 'utf8'), newOwner);
    const runs = (await f.tracking.snapshot()).automaticRuns;
    if (automatic) assert.equal(runs[0].status, 'running');
    else assert.equal(runs.length, 0);
  });
});

test('调度认领改名后确认丢失仍不开窗，最终结果确认丢失可以凭原文核对', async t => {
  for (const stage of ['claim', 'finish']) await t.test(stage, async sub => {
    const f = await fixture(sub);
    await f.tracking.initialize();
    f.setTime('2026-10-27T06:30:00+08:00');
    const store = f.tracking.store, write = store.atomicWrite.bind(store);
    let lost = 0;
    store.atomicWrite = async (path, raw, verify) => {
      await write(path, raw, verify);
      const run = path === store.path && JSON.parse(raw).automaticRuns.at(-1);
      if (run && !lost && (run.status === 'running') === (stage === 'claim')) {
        lost++;
        throw new Error('已替换账本，调用方未收到确认');
      }
    };
    if (stage === 'claim') await assert.rejects(f.tracking.tick(), /未收到确认/);
    else await f.tracking.tick();
    assert.equal(lost, 1);
    for (let i = 0; i < 3; i++) await f.tracking.tick();
    const state = await f.tracking.snapshot();
    assert.equal(state.automaticRuns.length, 1);
    assert.equal(f.batches.length, stage === 'claim' ? 0 : 1);
    assert.equal(state.automaticRuns[0].status, stage === 'claim' ? 'running' : 'failed');
    if (stage === 'finish') {
      assert.match(state.automaticRuns[0].message, /未能唯一核实/);
      assert.doesNotMatch(state.scheduler.error, /未收到确认/);
    }
    assert.equal(f.automation.publisher.windows.status().busy, false);
  });
});

test('认领写盘未成功时不能启动回采或写入虚假的失败回执', async t => {
  const f = await fixture(t);
  await f.tracking.initialize();
  f.setTime('2026-10-27T06:30:00+08:00');
  const store = f.tracking.store, update = store.update.bind(store);
  let writes = 0;
  store.update = async change => {
    writes++;
    await change((await store.read()).value);
    throw new Error('模拟原子替换失败');
  };
  await assert.rejects(f.tracking.tick(), /原子替换失败/);
  assert.equal(writes, 1);
  assert.equal(f.batches.length, 0);
  assert.equal((await f.tracking.snapshot()).automaticRuns.length, 0);
  assert.equal(f.automation.publisher.windows.status().busy, false);
  store.update = update;
  await f.tracking.tick();
  assert.equal(f.batches.length, 1);
});

test('两个实例同日竞争只认领一次，认领先于浏览器批次执行持久化', async t => {
  const f = await fixture(t);
  await f.tracking.initialize(); f.setTime('2026-10-27T06:30:00+08:00');
  let started = 0;
  const collectBatch = async targets => {
    const stored = JSON.parse(await readFile(join(f.directory, 'douyin-tracking/state.json'), 'utf8'));
    assert.equal(stored.automaticRuns.length, 1);
    assert.equal(stored.automaticRuns[0].status, 'running');
    started++; return targets.map(target => ({ ref: target.ref, proposal: null }));
  };
  const one = new DouyinTracking(f.directory, { ...f.options, collectBatch });
  const two = new DouyinTracking(f.directory, { ...f.options, collectBatch });
  await Promise.allSettled([one.tick(), two.tick()]);
  await two.tick();
  assert.equal(started, 1);
});

test('开窗前已保存running的中断记录不会在重启后重开窗口', async t => {
  const f = await fixture(t);
  await f.tracking.initialize();
  await f.tracking.store.update(state => state.automaticRuns.push({ day: '2026-10-27', trigger: 'scheduler', status: 'running',
    startedAt: '2026-10-26T22:30:00Z', scheduledAt: '2026-10-26T22:30:00Z' }));
  f.setTime('2026-10-27T06:31:00+08:00');
  await f.tracking.tick();
  assert.equal(f.batches.length, 0);
  assert.equal((await f.tracking.snapshot()).scheduler.nextRunAt, '2026-10-27T22:30:00.000Z');
});

test('错过十分钟窗口不补开；关闭排期不影响显式手动回采', async t => {
  const f = await fixture(t);
  await f.tracking.initialize(); f.setTime('2026-10-27T10:00:00+08:00');
  await f.tracking.tick();
  assert.equal(f.batches.length, 0);
  assert.equal((await f.tracking.snapshot()).automaticRuns[0].status, 'skipped');
  const snapshot = await f.tracking.snapshot();
  await f.tracking.configure({ enabled: false, dailyTime: '06:30' }, snapshot.revision);
  f.setTime('2026-10-28T06:30:00+08:00');
  await f.tracking.tick();
  assert.equal(f.batches.length, 0);
  await f.tracking.checkNow();
  assert.equal(f.batches.length, 1);
  assert.equal((await f.tracking.snapshot()).scheduler.nextRunAt, '');
});

test('自动批次只检查当前已确认账号，不为其他历史账号另开窗口', async t => {
  const f = await fixture(t);
  await f.dailyProduction.store.update(state => { state.runs[1].binding = { accountId: 'other', browserId: 'other-browser' }; });
  await f.tracking.initialize(); f.setTime('2026-10-27T06:30:00+08:00');
  const result = await f.tracking.tick();
  assert.equal(f.batches.length, 1); assert.equal(f.batches[0].length, 1);
  assert.ok(result.results.some(row => /其他窗口/.test(row.error || '')));
});

test('缺少集中读取器、账号不一致或错误批次归属时不开分散窗口', async t => {
  const f = await fixture(t);
  await f.tracking.initialize(); f.setTime('2026-10-27T06:30:00+08:00');
  let oldReads = 0;
  const old = new DouyinTracking(f.directory, { ...f.options, collectBatch: undefined, inspect: async () => { oldReads++; } });
  await assert.rejects(old.tick(), /集中回采读取器/);
  assert.equal(oldReads, 0);
  f.setTime('2026-10-28T06:30:00+08:00');
  await f.automation.store.update(state => { state.config.browserId = 'changed'; });
  await assert.rejects(f.tracking.tick(), /一致的账号/);
  assert.equal(f.batches.length, 0);
});

test('增长复盘独立授权只对已经绑定的作品有效，保留每日排期，暂停后不隐式恢复', async t => {
  const f = await fixture(t);
  const time = '06:30', snapshot = await f.tracking.initialize();
  const configure = async input => f.tracking.configure({ enabled: true, dailyTime: time, ...input }, (await f.tracking.snapshot()).revision);
  const targets = f.tracking.targets.bind(f.tracking);
  f.tracking.targets = async (...args) => (await targets(...args)).map((target, i) => i ? target : { ...target, boundWorkId: '1234' });
  await f.tracking.collectWindow(['1234']);
  assert.equal(f.batches.length, 0);
  await assert.rejects(configure({ allowReviewWindows: 'true' }), { status: 400 });
  await assert.rejects(configure({ enabled: false, allowReviewWindows: true }), { status: 400 });
  f.setTime('2026-10-27T06:30:02+08:00');
  await configure({ allowReviewWindows: true });
  assert.equal((await f.tracking.snapshot()).config.firstDay, snapshot.value.config.firstDay);
  assert.equal(f.batches.length, 0);
  await f.tracking.tick();
  assert.equal(f.batches.length, 1);
  await f.tracking.collectWindow(['1234', '5678']);
  assert.equal(f.batches.length, 2); assert.deepEqual(f.batches[1].map(row => row.boundWorkId), ['1234']);
  const history = (await f.tracking.snapshot()).automaticRuns;
  assert.equal(history.length, 1);
  await configure({ enabled: false }); await configure({});
  assert.ok(!(await f.tracking.snapshot()).config.allowReviewWindows);
  await f.tracking.collectWindow(['1234']); await f.tracking.tick();
  assert.equal(f.batches.length, 2);
  assert.deepEqual((await f.tracking.snapshot()).automaticRuns, history);
});

test('另一实例在读取目标期间撤销额外开窗授权，当前复盘放弃打开窗口', async t => {
  const f = await fixture(t);
  await f.tracking.initialize();
  const second = new DouyinTracking(f.directory, f.options);
  const change = async allowed => second.configure({ enabled: true, dailyTime: '06:30', allowReviewWindows: allowed }, (await second.snapshot()).revision);
  await change(true);
  const targets = f.tracking.targets.bind(f.tracking);
  let reads = 0;
  f.tracking.targets = async (...args) => {
    const rows = await targets(...args);
    if (++reads === 2) await change(false);
    return rows.map(target => ({ ...target, boundWorkId: '1234' }));
  };
  await f.tracking.collectWindow(['1234']);
  assert.equal(reads, 2); assert.equal(f.batches.length, 0);
  assert.equal(f.tracking.busy, false);
  assert.deepEqual((await f.tracking.snapshot()).automaticRuns, []);
});

test('配置使用revision且不清除当天执行记录以再次开窗', async t => {
  const f = await fixture(t);
  await f.tracking.initialize(); f.setTime('2026-10-27T06:30:00+08:00');
  await f.tracking.tick();
  let snapshot = await f.tracking.snapshot();
  await assert.rejects(f.tracking.configure({ enabled: true, dailyTime: '25:01' }, snapshot.revision), /有效/);
  await f.tracking.configure({ enabled: true, dailyTime: '07:00' }, snapshot.revision);
  await assert.rejects(f.tracking.configure({ enabled: false, dailyTime: '07:00' }, snapshot.revision), /更新/);
  f.setTime('2026-10-27T07:00:00+08:00');
  await f.tracking.tick();
  assert.equal(f.batches.length, 1);
  assert.equal((await f.tracking.snapshot()).automaticRuns.length, 1);
});
