import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loseReceipt } from './lose-receipt.fixture.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { DailyProduction } from '../server/daily-production.mjs';
import { AutomationService } from '../server/automation-service.mjs';
import { BskWindowGuard } from '../lib/bsk-window-guard.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';

const today = '2026-10-22', tomorrow = '2026-10-23';
const time = value => Date.parse(`${value}+08:00`);
async function until(condition, diagnostic = () => '') {
  const deadline = performance.now() + 5000;
  while (!await condition()) {
    if (performance.now() > deadline) assert.fail('隔离调度未在预期时间内结束 ' + diagnostic());
    await delay(15);
  }
}

async function waitSubmitted(f, count) {
  let state;
  const diagnostic = () => JSON.stringify({ expected: count, busy: f.daily.busy, error: f.daily.error, calls: f.calls,
    enabled: state?.config.enabled, runs: state?.runs.map(({ day, status, message }) => ({ day, status, message })) });
  await until(async () => {
    state = await f.read();
    if (state.runs.some(run => ['failed', 'skipped', 'uncertain'].includes(run.status))) assert.fail(diagnostic());
    return state.runs.filter(run => run.status === 'submitted').length === count && !f.daily.busy;
  }, diagnostic);
}

async function fixture(t) {
  const temporaryRoot = resolve(tmpdir());
  const directory = await mkdtemp(join(temporaryRoot, 'doufeng-production-schedule-'));
  assert.equal(dirname(resolve(directory)), temporaryRoot);
  assert.ok(basename(directory).startsWith('doufeng-production-schedule-'));
  const workspace = new JsonStore(join(directory, 'workspace.json'), normalizeState(), normalizeState);
  const automation = new AutomationService(directory);
  const calls = [];
  let now = time(`${today}T17:00:00`), empty = false, failure = '';
  const renderNews = async (articles, outputRoot, { day }) => {
    calls.push('render');
    if (failure === 'render') throw new Error('测试：合成失败');
    await mkdir(outputRoot, { recursive: true });
    const asset = join(outputRoot, `${randomUUID()}.mp4`);
    await writeFile(asset, 'SIMULATED video bytes, scheduling test only');
    return { asset, title: `${day} 资讯`, caption: articles.map(article => article.url).join(' '), seconds: 20 };
  };
  const daily = new DailyProduction(directory, workspace, automation, { now: () => now, intervalMs: 100, renderNews });
  t.after(async () => {
    if (process.env.DOUFENG_TEST_EVIDENCE_DIR) {
      const evidenceDirectory = resolve(process.env.DOUFENG_TEST_EVIDENCE_DIR);
      await mkdir(evidenceDirectory, { recursive: true });
      await writeFile(join(evidenceDirectory, `${basename(directory)}.json`), JSON.stringify({ test: t.name, capturedAt: new Date().toISOString(), clock: new Date(now).toISOString(), busy: daily.busy, error: daily.error, calls, state: (await daily.store.read()).value }, null, 2));
    }
    await Promise.all([daily.stop(), automation.stop()]);
    await until(() => !daily.busy);
    assert.equal(dirname(resolve(directory)), temporaryRoot);
    await rm(directory, { recursive: true, force: true });
  });
  await automation.store.update(state => Object.assign(state.config, { accountId: 'TEST-ACCOUNT', browserId: 'TEST-BROWSER', verifiedAt: new Date(now).toISOString() }));
  await daily.store.update(state => {
    Object.assign(state.config, { accountId: 'TEST-ACCOUNT', browserId: 'TEST-BROWSER' });
    state.newsLastSync = { at: new Date(now).toISOString() };
  });
  daily.check = async revision => {
    assert.equal(revision, (await daily.store.read()).revision);
    daily.environment = { ok: true, message: 'SIMULATED environment' };
  };
  daily.syncSource = async () => {
    calls.push('collect');
    await daily.store.update(state => {
      state.newsItems = empty ? [] : [{ id: String(now), title: '隔离测试资讯', url: `https://example.com/news/${now}`, sourceName: '测试来源', sourceUrl: state.config.newsFeedUrl, publishedAt: new Date(now).toISOString() }];
    });
    return { warnings: [], at: new Date(now).toISOString() };
  };
  automation.publisher = { publish: async (item, hooks) => {
    calls.push('publish');
    assert.equal(item.approval.accountId, 'TEST-ACCOUNT');
    await hooks.guard();
    if (failure === 'before-submit') throw new Error('测试：浏览器会话在提交前失败');
    await hooks.beforeSubmit();
    if (failure === 'submit') throw new Error('测试：点击后结果未知');
    return { message: 'SIMULATED submission; no platform contacted', evidence: { simulation: true } };
  } };
  const read = async () => (await daily.store.read()).value;
  const schedule = async (patch = {}) => daily.schedule({ startTime: '06:00', executionMode: 'once', executionDate: tomorrow, ...patch }, (await daily.store.read()).revision);
  const toggle = async (authorized = true) => daily.toggle({ enabled: true, authorized }, (await daily.store.read()).revision);
  const seedSubmission = async (patch = {}) => automation.store.update(state => {
    const scheduledAt = `${today}T07:45:30.000Z`;
    state.items.push({ id: randomUUID(), sourcePath: join(directory, 'prior.mp4'), fileName: 'prior.mp4', sourceSize: 1, sourceMtime: 1, title: '此前提交', caption: '', status: 'submitted', scheduledAt, startedAt: scheduledAt, submitStartedAt: scheduledAt, ...patch, approval: { asset: join(directory, 'prior.mp4'), sha256: 'a'.repeat(64), accountId: 'TEST-ACCOUNT', browserId: 'TEST-BROWSER', title: '此前提交', caption: '', scheduledAt } });
  });
  const seedFailed = async (patch = {}) => {
    let seeded;
    await daily.store.update(state => {
      seeded = { id: randomUUID(), day: today, previewOnly: false, trigger: 'scheduler', sourceMode: state.config.sourceMode, status: 'failed', startedAt: `${today}T06:00:00+08:00`, finishedAt: `${today}T06:00:03+08:00`, message: '测试：浏览器会话在提交前失败', binding: { ...structuredClone(state.config), enabled: true, executionMode: 'once', executionDate: today, authorizedAt: 'prior-test-authorization', firstDay: today }, ...patch };
      state.runs.push(seeded);
    });
    return structuredClone(seeded);
  };
  return { directory, daily, automation, workspace, calls, read, schedule, toggle, seedSubmission, seedFailed, advance: value => { now = time(value); }, empty: () => { empty = true; }, failAt: value => { failure = value; } };
}

test('旧队列状态与回执矛盾时日更不消耗授权，人工核实后只执行一次', async t => {
  const f = await fixture(t);
  f.daily.intervalMs = 60000;
  await f.daily.start(); await f.schedule(); await f.toggle();
  await f.seedSubmission({ status:'pending', submitStartedAt:undefined, submitted:true, receipt:{saved:true} });
  let reservations = 0;
  f.automation.publisher.windows = { async acquire() { ++reservations; return async () => {}; } };
  f.advance(tomorrow+'T06:00:01');
  const before = await f.daily.store.read();
  await f.daily.run(false,'scheduler'); await f.daily.run(false,'scheduler');
  assert.match((await f.daily.snapshot()).executionWait,/凭据不一致/);
  assert.equal(reservations, 0);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await f.daily.store.read(), before);
  const queue = await f.automation.store.read();
  await f.automation.reconcile(queue.value.items[0].id,{confirmed:true,result:'not-published'},queue.revision);
  await f.daily.run(false,'scheduler'); await f.daily.run(false,'scheduler');
  assert.equal(reservations,1);
  assert.deepEqual(f.calls,['collect','render','publish']);
  assert.equal((await f.read()).runs[0].status,'submitted');
  assert.equal((await f.read()).config.enabled,false);
});

test('预约复核失败时保留单次授权，下一轮才开始采集', async t => {
  const f = await fixture(t), windows = new BskWindowGuard();
  f.daily.intervalMs = 60000;
  await f.daily.start(); await f.schedule(); await f.toggle();
  f.advance(tomorrow + 'T06:00:01');
  f.automation.publisher.windows = { async acquire(...args) {
    const ticket = await windows.acquire(...args);
    assert.equal(typeof ticket.verify, 'function');
    ticket.verify = async () => { throw Object.assign(new Error('changed'), { code: 'BROWSER_CLEANUP_PENDING' }); };
    return ticket;
  } };
  const before = await f.daily.store.read();
  await f.daily.run(false, 'scheduler');
  assert.match((await f.daily.snapshot()).executionWait, /尚未确认关闭/);
  assert.deepEqual(await f.daily.store.read(), before);
  assert.deepEqual(f.calls, []);
  assert.equal(windows.status().busy, false);
  f.automation.publisher.windows = windows;
  await f.daily.run(false, 'scheduler');
  assert.deepEqual(f.calls, ['collect', 'render', 'publish']);
  assert.equal((await f.daily.snapshot()).runs[0].status, 'submitted');
});

test('等待自有窗口释放后再开工，图卡发布沿用同一预约且只消费一次', async t => {
  const f=await fixture(t), windows=new BskWindowGuard();
  f.daily.intervalMs=60000;
  await f.daily.start(); await f.schedule(); await f.toggle();
  const occupied=await windows.acquire();
  const publish=f.automation.publisher.publish;
  let requests=0;
  f.automation.publisher={
    windows:{async acquire(){ ++requests; return windows.acquire(); }},
    async publish(item,hooks){
      assert.equal(typeof hooks.windowReservation,'function');
      const finish=await windows.claim(hooks.windowReservation);
      try { return await publish(item,hooks); } finally { await finish(); }
    }
  };
  f.advance(tomorrow+'T06:00:01');
  const before=await f.daily.store.read();
  await f.daily.run(false,'scheduler');
  assert.match((await f.daily.snapshot()).executionWait,/使用窗口/);
  let closed=false;
  await occupied(()=>closed);
  await f.daily.run(false,'scheduler');
  assert.match((await f.daily.snapshot()).executionWait,/尚未确认关闭/);
  assert.deepEqual(await f.daily.store.read(),before);
  assert.deepEqual(f.calls,[]);
  assert.ok(!f.daily.busy && !windows.status().busy);
  const unlock=await f.automation.lease();
  await unlock();
  closed=true;
  await f.daily.run(false,'scheduler');
  await f.daily.run(false,'scheduler');
  assert.equal(requests,3);
  assert.deepEqual(f.calls,['collect','render','publish']);
  const after=await f.daily.snapshot();
  assert.equal(after.runs[0].status,'submitted',after.runs[0].message);
  assert.equal(after.config.enabled,false);
  assert.equal(after.executionWait,undefined);
  assert.deepEqual(windows.status(),{busy:false,cleanupPending:false});
});

test('窗口占用不能延长单次授权，执行时段过去后跳过且不检查或关闭外部窗口', async t => {
  const f=await fixture(t), windows=new BskWindowGuard();
  f.daily.intervalMs=60000;
  await f.daily.start(); await f.schedule(); await f.toggle();
  let attempts=0;
  const occupied=await windows.acquire(()=>{ ++attempts; });
  f.automation.publisher.windows=windows;
  f.advance(tomorrow+'T06:00:01');
  await f.daily.run(false,'scheduler');
  assert.equal(attempts,1);
  f.advance(tomorrow+'T12:00:01');
  await f.daily.run(false,'scheduler');
  const saved=await f.read();
  assert.equal(saved.config.enabled,false);
  assert.equal(saved.runs.length,1);
  assert.equal(saved.runs[0].status,'skipped');
  assert.equal(attempts,1);
  assert.ok(windows.status().busy);
  assert.deepEqual(f.calls,[]);
  await occupied();
});

test('预览、空来源和制作中断都不会遗留发布窗口预约',async t=>{
  for (const mode of ['preview','empty','render','stop-before-claim']) {
    const f=await fixture(t), windows=new BskWindowGuard();
    let attempts=0;
    f.daily.intervalMs=60000;
    await f.daily.start(); await f.schedule();
    if (mode!=='preview') await f.toggle();
    f.automation.publisher.windows={async acquire(){
      attempts++;
      const done=await windows.acquire();
      if (mode==='stop-before-claim') f.daily.stop();
      return done;
    }};
    if (mode==='empty') f.empty();
    if (mode==='render') f.failAt('render');
    f.advance(tomorrow+'T06:00:01');
    if (mode==='preview') await f.daily.run(true);
    else await f.daily.run(false,'scheduler');
    assert.equal(attempts,mode==='preview'?0:1);
    assert.equal(windows.status().busy,false);
    assert.equal(f.daily.busy,false);
    const state=await f.read();
    assert.equal(state.runs[0]?.status,({preview:'preview',empty:'skipped',render:'failed'})[mode],mode);
    assert.ok(!f.calls.includes('publish'));
    const release=await f.automation.lease();
    await release();
  }
});

test('其他进程持锁时定时生产显示等待，不创建运行记录或消费当天的单次授权', async t => {
  const f = await fixture(t);
  f.daily.intervalMs = 60000;
  await f.daily.start(); await f.schedule(); await f.toggle();
  const release = await f.automation.lease();
  f.advance(tomorrow + 'T06:00:01');
  await f.daily.run(false, 'scheduler');
  const snapshot = await f.daily.snapshot();
  assert.equal(snapshot.scheduleState, 'due');
  assert.match(snapshot.executionWait, /已有发布或回采/);
  assert.equal(snapshot.error, '');
  assert.equal(snapshot.config.enabled, true);
  assert.equal(snapshot.runs.length, 0);
  assert.deepEqual(f.calls, []);
  await release();
  await f.daily.run(false, 'scheduler'); await f.daily.run(false, 'scheduler');
  assert.equal((await f.daily.snapshot()).executionWait, undefined);
  assert.deepEqual(f.calls, ['collect', 'render', 'publish']);
});

test('旧生产配置保持每日模式，保存执行方式、日期或时间会撤销原授权', async t => {
  const f = await fixture(t);
  const saved = await f.read();
  delete saved.config.executionMode; delete saved.config.executionDate;
  await writeFile(f.daily.store.path, JSON.stringify(saved));
  assert.equal((await f.read()).config.executionMode, 'daily');
  await f.daily.start();
  await f.schedule({ executionMode: 'daily', startTime: '18:00' });
  await f.toggle();
  assert.equal((await f.read()).config.enabled, true);
  const stale = (await f.daily.store.read()).revision;
  await f.schedule();
  let config = (await f.read()).config;
  assert.deepEqual([config.executionMode, config.executionDate, config.enabled, config.authorizedAt, config.firstDay], ['once', tomorrow, false, '', '']);
  await assert.rejects(f.daily.schedule({ startTime: '07:00', executionMode: 'daily' }, stale), /已有更新|更新/);
  await assert.rejects(f.schedule({ executionDate: '2026-02-30' }), /日期/);
  await assert.rejects(f.schedule({ executionMode: 'forever' }), /执行模式/);
  await f.toggle();
  await f.schedule({ startTime: '07:00' });
  config = (await f.read()).config;
  assert.equal(config.enabled, false); assert.equal(config.authorizedAt, '');
});

test('今天已有同账号实发时每日计划首日为明天，单次计划不允许占用今天', async t => {
  const f = await fixture(t);
  await f.seedSubmission(); await f.daily.start();
  await f.schedule({ executionMode: 'daily', startTime: '18:00' });
  await f.toggle();
  assert.equal((await f.read()).config.firstDay, tomorrow);
  await f.schedule({ executionDate: today, startTime: '18:00' });
  await assert.rejects(f.toggle(), /已有生产或发布记录/);
  await f.schedule();
  await assert.rejects(f.toggle(false), /请确认/);
  await f.toggle();
  assert.equal((await f.read()).config.firstDay, tomorrow);
  assert.equal((await f.daily.snapshot()).nextRunAt, `${tomorrow}T06:00:00+08:00`);
  await f.schedule({ executionDate: today, startTime: '16:00' });
  await assert.rejects(f.toggle(), /时间已过/);
  assert.equal((await f.read()).config.enabled, false);
});

test('核实窗口打开后切换工作区，既不能释放原回执也不能认领作品', async t => {
  const f = await fixture(t);
  const workspaceAccount = (await f.workspace.read()).value.account;
  const previous = await f.seedFailed({ workspaceAccount, submitStartedAt: today + 'T12:00:00+08:00' });
  const original = await f.daily.store.read();
  await f.workspace.update(state => { state.account = '切换后的测试账号'; });
  for (const result of ['published', 'not-published']) {
    await assert.rejects(f.daily.reconcile({ id: previous.id, confirmed:true, result,
      url:'https://www.douyin.com/video/7100000000000000123' }, original.revision), /工作区账号/);
    assert.deepEqual(await f.daily.store.read(), original);
  }
  await f.workspace.update(state => { state.account = workspaceAccount; });
  await f.daily.reconcile({ id: previous.id, result:'not-published', confirmed:true }, original.revision);
  assert.equal((await f.read()).runs[0].reconciledResult, 'not-published');
  assert.deepEqual(f.calls, []);
});

test('旧失败记录有提交意图时保留证据并阻止新排期，明确核实后才可解锁', async t => {
  const f = await fixture(t);
  const previous = await f.seedFailed({ submitStartedAt: today + 'T12:00:00+08:00' });
  await f.daily.start();
  await f.schedule();
  await assert.rejects(f.toggle(), /待核实/);
  assert.equal((await f.automation.snapshot()).dailyConflict, true);
  const decision = { id: previous.id, result: 'not-published', confirmed: true };
  await f.daily.reconcile(decision, (await f.daily.store.read()).revision);
  const saved = (await f.read()).runs[0];
  assert.equal(saved.submitStartedAt, previous.submitStartedAt);
  assert.equal(saved.reconciledResult, 'not-published');
  assert.equal((await f.automation.snapshot()).dailyConflict, false);
  await assert.rejects(f.daily.reconcile(decision, (await f.daily.store.read()).revision), /不能核实/);
  await f.toggle();
  assert.equal((await f.read()).config.enabled, true);
  assert.deepEqual(f.calls, []);
});

test('跨午夜提交的每日生产保留实际提交日，另一条单次计划不能占用', async t => {
  const f = await fixture(t);
  await f.seedFailed({ status: 'submitted', submitStartedAt: today + 'T16:01:00Z' });
  await f.daily.start();
  await f.schedule();
  await assert.rejects(f.toggle(), /已有生产或发布记录/);
  assert.equal((await f.read()).config.enabled, false);
});

test('首次保存执行记录失败时保留原错误，不采集、不生成、不写入虚假回执并释放租约', async t => {
  const f = await fixture(t);
  const failure = Object.assign(new Error('state.json 无法替换'), { code: 'EPERM' });
  const original = f.daily.store.atomicWrite.bind(f.daily.store);
  f.daily.store.atomicWrite = async (path, raw) => {
    if (path === f.daily.store.path) throw failure;
    return original(path, raw);
  };
  await assert.rejects(f.daily.run(true), error => error === failure);
  assert.equal(f.daily.error, failure.message);
  assert.equal(f.daily.busy, false);
  assert.deepEqual(f.calls, []);
  assert.equal((await f.read()).runs.length, 0);
  const release = await f.automation.lease();
  await release();
});

test('执行记录写入后丢失确认，只停止原认领，无需重启且不继续采集', async t => {
  for (const preview of [true, false]) await t.test(preview ? '预览' : '定时', async sub => {
    const f = await fixture(sub);
    f.daily.intervalMs = 60000;
    await f.daily.start(); await f.schedule(); await f.toggle();
    if (!preview) f.advance(tomorrow + 'T06:00:01');
    const lost = loseReceipt(f.daily.store, state => state.runs.at(-1)?.status === 'selecting');
    await assert.rejects(preview ? f.daily.preview((await f.daily.store.read()).revision) : f.daily.run(false, 'scheduler'), /确认丢失/);
    assert.equal(lost(), 1);
    await f.daily.run(false, 'scheduler');
    const { config, runs } = await f.read();
    assert.equal(runs.length, 1);
    assert.equal(config.enabled, preview, '预览不能关闭未开始的定时计划');
    assert.equal(runs[0].status, 'failed');
    assert.match(runs[0].message, /未收到写入确认/);
    assert.ok(!runs[0].browserUpload && !runs[0].submitStartedAt && runs[0].finishedAt);
    assert.deepEqual(f.calls, []);
    assert.equal(f.daily.busy, false);
    const release = await f.automation.lease(); await release();
  });
});

test('定时提交意图与最终回执丢失确认采取不同处理，均不重复调用发布器', async t => {
  for (const stage of ['intent', 'receipt']) await t.test(stage, async sub => {
    const f = await fixture(sub);
    f.daily.intervalMs = 60000;
    await f.daily.start(); await f.schedule(); await f.toggle();
    f.advance(tomorrow + 'T06:00:01');
    let submitted = 0;
    f.automation.publisher.publish = async (_, hooks) => {
      f.calls.push('publish');
      await hooks.beforeUpload(); await hooks.uploaded(); await hooks.beforeSubmit();
      ++submitted;
      return { message: '模拟已提交', evidence: { simulation: true } };
    };
    const lost = loseReceipt(f.daily.store, state => {
      const run = state.runs.at(-1);
      return run?.submitStartedAt && run.status === (stage === 'intent' ? 'publishing' : 'submitted');
    });
    await f.daily.run(false, 'scheduler');
    await f.daily.run(false, 'scheduler');
    const { config, runs } = await f.read();
    assert.equal(lost(), 1);
    assert.equal(config.enabled, false);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, stage === 'intent' ? 'uncertain' : 'submitted');
    assert.ok(runs[0].submitStartedAt);
    assert.equal(submitted, stage === 'intent' ? 0 : 1);
    assert.deepEqual(f.calls, ['collect', 'render', 'publish']);
    if (stage === 'receipt') {
      assert.equal(f.daily.error, '');
      assert.deepEqual(runs[0].evidence, { simulation: true });
    } else assert.match(f.daily.error, /确认丢失/);
  });
});

test('尚未到期的慢轮询不会占 busy 或阻止保存计划，返回旧快照后也不会执行', async t => {
  const f = await fixture(t);
  const originalRead = f.daily.store.read.bind(f.daily.store);
  let unblock, entered;
  const gate = new Promise(resolve => { unblock = resolve; });
  const pending = new Promise(resolve => { entered = resolve; });
  let first = true;
  f.daily.store.read = async () => {
    const result = await originalRead();
    if (first) { first = false; entered(); await gate; }
    return result;
  };
  const poll = f.daily.run(false, 'scheduler');
  await pending;
  try {
    assert.equal(f.daily.busy, false);
    await f.schedule();
    assert.equal((await f.read()).config.executionMode, 'once');
  } finally { unblock(); await poll; }
  assert.equal(f.daily.busy, false);
  assert.equal((await f.read()).runs.length, 0);
  assert.deepEqual(f.calls, []);
});

test('预览先保存执行记录再响应，同时请求和相同旧版本不会另起制作', async t => {
  const f = await fixture(t);
  const sync = f.daily.syncSource.bind(f.daily);
  let resume;
  const gate = new Promise(done => { resume = done; });
  f.daily.syncSource = async options => { await gate; return sync(options); };
  const initial = await f.daily.store.read();
  try {
    const requests = await Promise.allSettled([f.daily.preview(initial.revision), f.daily.preview(initial.revision)]);
    const saved = await f.read();
    assert.equal(requests.filter(row => row.status === 'fulfilled').length, 1);
    assert.equal(requests.find(row => row.status === 'rejected').reason.status, 409);
    assert.equal(saved.runs.length, 1);
    assert.equal(saved.runs[0].id, requests.find(row => row.status === 'fulfilled').value.id);
    assert.equal(saved.runs[0].trigger, 'preview');
    assert.equal(saved.runs[0].status, 'selecting');
    assert.equal(saved.runs[0].previewOnly, true);
  } finally { resume(); }
  await until(() => !f.daily.busy);
  await assert.rejects(f.daily.preview(initial.revision), { status: 409 });
  assert.deepEqual(f.calls, ['collect', 'render']);
  assert.equal((await f.read()).runs[0].status, 'preview');
});

test('等待执行锁期间变更预览来源，拒绝使用页面未确认的新版本', async t => {
  const f = await fixture(t);
  const lease = f.automation.lease.bind(f.automation);
  f.automation.lease = async () => {
    await f.daily.store.update(state => { state.config.newsKeywords = '变更后的来源'; });
    return lease();
  };
  await assert.rejects(f.daily.preview((await f.daily.store.read()).revision), { status: 409 });
  assert.equal((await f.read()).runs.length, 0);
  assert.deepEqual(f.calls, []);
  const release = await lease();
  await release();
});

test('定时任务认领前停机、暂停或变更配置不消费原来的单次排期', async t => {
  for (const change of ['stop', 'pause', 'source']) await t.test(change, async sub => {
    const f = await fixture(sub);
    f.daily.intervalMs = 60000;
    await f.daily.start(); await f.schedule(); await f.toggle();
    f.advance(tomorrow + 'T06:00:01');
    const lease = f.automation.lease.bind(f.automation);
    f.automation.lease = async () => {
      if (change === 'stop') f.daily.stop();
      else await f.daily.store.update(state => {
        if (change === 'pause') state.config.enabled = false;
        else state.config.newsKeywords = '新来源';
      });
      return lease();
    };
    await f.daily.run(false, 'scheduler');
    assert.deepEqual(f.calls, []);
    assert.equal((await f.read()).runs.length, 0);
    assert.equal((await f.read()).config.enabled, change !== 'pause');
    const release = await lease();
    await release();
  });
});

test('等待执行锁跨过北京时间午夜，前一日单次授权只留下跳过回执', async t => {
  const f = await fixture(t);
  f.daily.intervalMs = 60000;
  await f.daily.start(); await f.schedule({ startTime: '23:59' }); await f.toggle();
  f.advance(tomorrow + 'T23:59:58');
  const lease = f.automation.lease.bind(f.automation);
  f.automation.lease = async () => { f.advance('2026-10-24T00:00:01'); return lease(); };
  await f.daily.run(false, 'scheduler');
  assert.deepEqual(f.calls, []);
  const saved = await f.read();
  assert.equal(saved.config.enabled, false);
  assert.deepEqual(saved.runs.map(row => [row.day, row.status]), [[tomorrow, 'skipped']]);
});

test('今日失败后新启用明日单次计划显示等待，保留旧记录且不会提前运行', async t => {
  const f = await fixture(t);
  const failed = { id: randomUUID(), day: today, previewOnly: false, trigger: 'scheduler', status: 'failed', startedAt: `${today}T06:00:00+08:00`, finishedAt: `${today}T06:00:03+08:00`, message: '测试：浏览器会话建立失败' };
  await f.daily.store.update(state => { state.runs.push(failed); });
  await f.daily.start();
  await f.schedule({ executionDate: today, startTime: '18:00' });
  await assert.rejects(f.toggle(), /已有生产或发布记录/);
  await f.schedule(); await f.toggle();
  await delay(150);
  const snapshot = await f.daily.snapshot();
  assert.equal(snapshot.scheduleState, 'waiting');
  assert.equal(snapshot.nextRunAt, `${tomorrow}T06:00:00+08:00`);
  assert.equal(snapshot.config.firstDay, tomorrow);
  assert.equal(snapshot.config.enabled, true);
  assert.ok(snapshot.config.authorizedAt);
  assert.deepEqual(snapshot.todayRun, failed);
  assert.deepEqual(snapshot.runs, [failed]);
  assert.deepEqual(f.calls, []);
});

test('明确授权同日提交前失败的重排后，短 timer 完成一次新生产且保留原失败回执', async t => {
  const f = await fixture(t);
  const failed = await f.seedFailed();
  const retry = { executionDate: today, startTime: '18:00', retryOfRunId: failed.id, authorizedRetry: true };
  await f.daily.start();
  await f.schedule(retry);
  assert.equal((await f.read()).config.retryOfRunId, failed.id);
  await assert.rejects(f.toggle(false), /请确认/);
  await f.toggle();
  const authorized = structuredClone((await f.read()).config);
  await f.schedule(retry);
  assert.deepEqual((await f.read()).config, authorized, '相同重排设置再次保存不会撤销现有授权');
  await f.daily.stop(); await f.daily.start(); await delay(120);
  const waiting = await f.daily.snapshot();
  assert.equal(waiting.config.enabled, true);
  assert.equal(waiting.scheduleState, 'waiting');
  assert.equal(waiting.nextRunAt, `${today}T18:00:00+08:00`);
  assert.deepEqual(waiting.runs, [failed]);
  assert.deepEqual(f.calls, []);
  f.advance(`${today}T18:00:00`);
  await until(async () => (await f.read()).runs.some(run => run.status === 'submitted'));
  const saved = await f.read();
  assert.deepEqual(f.calls, ['collect', 'render', 'publish']);
  assert.equal(saved.runs.length, 2);
  assert.deepEqual(saved.runs[0], failed);
  assert.equal(saved.runs[1].trigger, 'scheduler');
  assert.equal(saved.runs[1].previewOnly, false);
  assert.equal(saved.runs[1].binding.retryOfRunId, failed.id);
  assert.ok(saved.runs[1].submitStartedAt);
  assert.equal(saved.config.enabled, false);
  await delay(150);
  assert.equal((await f.read()).runs.length, 2);
  await f.daily.stop(); await f.daily.start();
  f.advance(`${tomorrow}T18:00:00`); await delay(150);
  assert.equal((await f.read()).runs.length, 2);
  assert.equal(f.calls.filter(call => call === 'publish').length, 1);
});

test('重排后的新任务再次失败会停用；引用旧失败或新失败都不能继续豁免同日记录', async t => {
  const f = await fixture(t);
  const failed = await f.seedFailed();
  f.failAt('before-submit');
  await f.daily.start();
  await f.schedule({ executionDate: today, startTime: '18:00', retryOfRunId: failed.id, authorizedRetry: true });
  await f.toggle();
  f.advance(`${today}T18:00:00`);
  await until(async () => (await f.read()).runs.length === 2 && (await f.read()).runs[1].status === 'failed');
  await until(() => !f.daily.busy);
  const saved = await f.read();
  assert.equal(saved.config.enabled, false);
  assert.deepEqual(saved.runs[0], failed);
  assert.equal(saved.runs[1].submitStartedAt, undefined);
  for (const retryOfRunId of [failed.id, saved.runs[1].id]) {
    await assert.rejects(async () => {
      await f.schedule({ executionDate: today, startTime: '19:00', retryOfRunId, authorizedRetry: true });
      await f.toggle();
    });
    assert.equal((await f.read()).config.enabled, false);
  }
  f.advance(`${today}T19:00:00`); await delay(150);
  assert.deepEqual((await f.read()).runs, saved.runs);
  assert.equal(f.calls.filter(call => call === 'publish').length, 1);
});

test('只有同日同账号且完全无发布信号的完整失败回执可以申请显式重排', async t => {
  const cases = [
    ['submitted', { status: 'submitted' }],
    ['uncertain', { status: 'uncertain' }],
    ['submitStartedAt', { submitStartedAt: `${today}T06:00:02+08:00` }],
    ['evidence', { evidence: { message: '提交结果待核实' } }],
    ['empty evidence', { evidence: {} }],
    ['publishedUrl', { publishedUrl: 'https://example.com/video/123' }],
    ['boundWorkId', { boundWorkId: '123' }],
    ['reconciledResult', { reconciledResult: 'not_published' }],
    ['different day', { day: '2026-10-21' }],
    ['different account', { binding: { accountId: 'ANOTHER-ACCOUNT' } }],
    ['missing account binding', { binding: {} }],
    ['unfinished', { finishedAt: '' }],
    ['preview', { previewOnly: true }],
  ];
  for (const [label, patch] of cases) {
    await t.test(label, async sub => {
      const f = await fixture(sub);
      const original = await f.seedFailed(patch);
      await f.daily.start();
      const before = await f.read();
      await assert.rejects(f.schedule({ executionDate: today, startTime: '18:00', retryOfRunId: original.id, authorizedRetry: true }));
      assert.deepEqual((await f.read()).runs, before.runs);
      assert.equal((await f.read()).config.enabled, false);
      assert.deepEqual(f.calls, []);
    });
  }
});

test('重排必须单次且明确授权；普通保存清除重排标记并恢复同日防重', async t => {
  const f = await fixture(t);
  const failed = await f.seedFailed();
  const retry = { executionDate: today, startTime: '18:00', retryOfRunId: failed.id };
  await f.daily.start();
  await assert.rejects(f.schedule(retry));
  await assert.rejects(f.schedule({ ...retry, authorizedRetry: false }));
  await assert.rejects(f.schedule({ ...retry, executionMode: 'daily', authorizedRetry: true }));
  await assert.rejects(f.schedule({ ...retry, retryOfRunId: 'missing-run', authorizedRetry: true }));
  await f.schedule({ ...retry, authorizedRetry: true }); await f.toggle();
  await f.schedule({ executionDate: today, startTime: '18:00' });
  const saved = await f.read();
  assert.equal(saved.config.retryOfRunId, '');
  assert.equal(saved.config.enabled, false);
  assert.equal(saved.config.authorizedAt, '');
  await assert.rejects(f.toggle(), /已有生产或发布记录/);
  assert.deepEqual((await f.read()).runs, [failed]);
  assert.deepEqual(f.calls, []);
});

test('重排计划启动恢复遇到新的已落盘任务仍消费授权，不会再次采集或提交', async t => {
  for (const [status, submitted, expected] of [['submitted', true, 'submitted'], ['rendering', false, 'failed'], ['publishing', true, 'uncertain']]) {
    await t.test(status, async sub => {
      const f = await fixture(sub);
      const failed = await f.seedFailed();
      await f.schedule({ executionDate: today, startTime: '18:00', retryOfRunId: failed.id, authorizedRetry: true });
      await f.daily.store.update(state => {
        Object.assign(state.config, { enabled: true, authorizedAt: 'test-retry-authorization', firstDay: today });
        state.runs.push({ id: randomUUID(), day: today, previewOnly: false, trigger: 'scheduler', status, ...(submitted ? { submitStartedAt: `${today}T18:00:00+08:00` } : {}), binding: structuredClone(state.config) });
      });
      f.advance(`${today}T18:00:01`); await f.daily.start(); await delay(150);
      const saved = await f.read();
      assert.equal(saved.config.enabled, false);
      assert.equal(saved.runs.length, 2);
      assert.deepEqual(saved.runs[0], failed);
      assert.equal(saved.runs[1].status, expected);
      assert.deepEqual(f.calls, []);
    });
  }
});

test('环境检查期间出现新审批或账号变动时不能开启每日生产，暂停仍可用', async t => {
  for (const change of ['approval', 'binding', 'queue']) {
    const f = await fixture(t);
    await f.daily.start(); await f.schedule();
    const check = f.daily.check;
    f.daily.check = async revision => {
      await check(revision);
      if (change === 'approval') await f.seedSubmission({ status: 'approved' });
      else await f.automation.store.update(state => {
        if (change === 'binding') state.config.accountId = 'ANOTHER-ACCOUNT';
        else state.config.enabled = true;
      });
    };
    await assert.rejects(f.toggle(), { status: 409 });
    assert.equal((await f.read()).config.enabled, false);
    await f.daily.toggle({ enabled: false }, (await f.daily.store.read()).revision);
    assert.deepEqual(f.calls, []);
  }
});

test('另一个进程不能消费正在执行的重排任务；发布租约仍阻止第二次执行', async t => {
  const f = await fixture(t);
  const failed = await f.seedFailed();
  await f.schedule({ executionDate: today, startTime: '18:00', retryOfRunId: failed.id, authorizedRetry: true });
  await f.daily.store.update(state => {
    Object.assign(state.config, { enabled: true, authorizedAt: 'test-retry-authorization', firstDay: today });
    state.runs.push({ id: randomUUID(), day: today, previewOnly: false, trigger: 'scheduler', status: 'rendering', binding: structuredClone(state.config) });
  });
  const release = await f.automation.lease();
  try {
    await assert.rejects(f.daily.start(), /另一个发布进程/);
    f.advance(`${today}T18:00:00`); await f.daily.run(false, 'scheduler');
    const saved = await f.read();
    assert.equal(saved.config.enabled, true);
    assert.equal(saved.runs.length, 2);
    assert.deepEqual(saved.runs[0], failed);
    assert.equal(saved.runs[1].status, 'rendering');
    assert.deepEqual(f.calls, []);
  } finally { await release(); }
});

test('真实短 timer 到点触发采集、制作、单次提交；预览不消费授权，回执与停用同时持久化', async t => {
  const f = await fixture(t);
  await f.daily.start(); await f.schedule(); await f.toggle();
  await delay(60);
  assert.equal((await f.read()).runs.length, 0);
  await f.daily.run(true);
  assert.equal((await f.read()).config.enabled, true);
  assert.deepEqual(f.calls, ['collect', 'render']);
  f.calls.length = 0;
  f.advance(`${tomorrow}T06:00:00`);
  await until(async () => (await f.read()).runs.some(run => run.status === 'submitted'));
  const saved = await f.read();
  assert.deepEqual(f.calls, ['collect', 'render', 'publish']);
  assert.deepEqual(saved.runs.map(run => [run.status, run.trigger]), [['preview', 'preview'], ['submitted', 'scheduler']]);
  assert.ok(saved.runs[1].submitStartedAt);
  assert.equal(saved.config.enabled, false);
  assert.equal((await f.workspace.read()).value.drafts.length, 2);
  f.advance('2026-10-24T06:00:00'); await delay(60);
  assert.equal((await f.read()).runs.length, 2);
  assert.equal(f.calls.filter(call => call === 'publish').length, 1);
});

test('日更在上传后重新比对凭据，冲突时保留两侧记录并暂停', async t => {
  for(const stage of ['remove','replace','outcome','submit']) await t.test(stage,async sub=>{
    const f = await fixture(sub);
    f.daily.intervalMs = 60000;
    const steps = [];
    const alter = change => f.daily.store.update(state => change(state.runs[0]));
    f.automation.publisher.publish = async (_item,hooks) => {
      await hooks.beforeUpload(); await hooks.uploaded();
      if(stage==='remove') await alter(row=>{delete row.browserUpload;});
      if(stage==='replace') await alter(row=>{row.receipt = {id:'another'};});
      await hooks.beforeSubmit();
      if(stage==='submit') await alter(row=>{delete row.submitStartedAt;});
      await hooks.guard(); steps.push('click');
      if(stage==='outcome') await alter(row=>{row.evidence={id:'parallel'};});
      return {message:'simulated',evidence:{id:'observed'}};
    };
    await f.daily.start(); await f.schedule(); await f.toggle();
    f.advance(tomorrow+'T06:00:01');
    await f.daily.run(false,'scheduler'); await f.daily.run(false,'scheduler');
    const {runs,config} = await f.read();
    assert.deepEqual(steps,stage==='outcome'?['click']:[]);
    assert.equal(runs.length,1); assert.equal(config.enabled,false);
    const [run] = runs;
    assert.equal(run.status,'uncertain');
    assert.match(run.message,/变化/);
    assert.ok(run.receiptConflict?.expected?.browserUpload?.uploadedAt);
    if(stage==='submit') assert.ok(run.receiptConflict.expected.submitStartedAt);
    if(stage==='outcome'){
      assert.deepEqual(run.evidence,{id:'parallel'});
      assert.deepEqual(run.receiptConflict.observed,{id:'observed'});
    }
    await assert.rejects(f.toggle(),/时间已过/);
    await f.schedule({executionMode:'daily',executionDate:'',startTime:'07:00'});
    await assert.rejects(f.toggle(),/核实/);
  });
});

test('单次启用后出现跨午夜队列提交时，按实际提交日阻止第二条', async t => {
  const f = await fixture(t);
  await f.daily.start(); await f.schedule(); await f.toggle();
  await f.seedSubmission({ startedAt: `${today}T15:59:30.000Z`, submitStartedAt: `${today}T16:00:30.000Z` });
  f.advance(`${tomorrow}T06:00:00`);
  await until(async () => (await f.read()).runs.some(run => run.status === 'failed'));
  const saved = await f.read();
  assert.equal(saved.config.enabled, false);
  assert.match(saved.runs[0].message, /今天已有发布记录/);
  assert.equal(saved.runs[0].submitStartedAt, undefined);
  assert.deepEqual(f.calls, [], '跨日冲突在采集与制作前发现');
  assert.equal((await f.workspace.read()).value.drafts.length, 0);
});

test('新预览归档后丢失确认，只认领原草稿和成片，不二次合成', async t => {
  for (const step of ['workspace','ledger-before','ledger-after']) await t.test(step,async sub => {
    const f = await fixture(sub);
    const store = step === 'workspace' ? f.workspace : f.daily.store;
    const write = store.atomicWrite.bind(store);
    let failures = 0;
    store.atomicWrite = async (path, raw, ...args) => {
      if (path !== store.path || failures) return write(path,raw,...args);
      const doc = JSON.parse(raw);
      if (step === 'workspace' ? !doc.drafts[0] : !doc.runs[0]?.draftId) return write(path,raw,...args);
      if (step !== 'ledger-before') await write(path,raw,...args);
      failures++;
      throw new Error('归档中断测试');
    };
    await f.daily.run(true);
    const { runs:[run] } = await f.read();
    const { value:workspace } = await f.workspace.read();
    assert.equal(failures,1);
    assert.equal(run.status,'preview',run.message);
    assert.ok(run.archiveRecoveredAt && !run.submitStartedAt);
    assert.equal(workspace.videos.length,1); assert.equal(workspace.drafts.length,1);
    assert.equal(run.videoId,workspace.videos[0].id);
    assert.equal(run.draftId,workspace.drafts[0].id);
    assert.deepEqual(f.calls,['collect','render']);
    await f.daily.start();
    assert.equal((await f.read()).runs[0].archiveRecoveredAt,run.archiveRecoveredAt);
    assert.deepEqual(f.calls,['collect','render']);
  });
});

test('定时成片已归档但记录中断，找回同一对编号并暂停，不调用发布器', async t => {
  const f = await fixture(t);
  f.daily.intervalMs = 60000;
  const write = f.workspace.atomicWrite.bind(f.workspace);
  let sent = false;
  f.workspace.atomicWrite = async (...args) => {
    const result = await write(...args);
    if (!sent && args[0] === f.workspace.path) {
      sent = true;
      throw new Error('定时任务工作区确认丢失');
    }
    return result;
  };
  await f.daily.start(); await f.schedule(); await f.toggle();
  f.advance(tomorrow + 'T06:00:01'); await f.daily.run(false,'scheduler');
  const { config,runs:[run] } = await f.read();
  assert.equal(config.enabled,false);
  assert.equal(run.status,'failed'); assert.match(run.message,/未自动补发/);
  assert.ok(run.archiveRecoveredAt && !run.submitStartedAt && !run.browserUpload);
  assert.equal(run.draftId,(await f.workspace.read()).value.drafts[0].id);
  await f.daily.stop(); await f.daily.start(); await f.daily.run(false,'scheduler');
  assert.deepEqual(f.calls,['collect','render']);
});

test('启动恢复已归档预览必须同时匹配工作区、来源摘要、文件和唯一关联，不能提前认领', async t => {
  for (const change of ['none','draft','video','file','archive','account','source','queue','submitted']) await t.test(change, async sub => {
    const f = await fixture(sub), update = f.workspace.update.bind(f.workspace);
    let interrupted;
    f.workspace.update = async (...args) => {
      const saved = await update(...args);
      interrupted ||= await f.read();
      return saved;
    };
    await f.daily.run(true);
    const [before] = interrupted.runs;
    assert.ok(before.workspaceArchive && !before.draftId && !before.videoId);
    assert.equal(before.status,'rendering');
    if (change === 'draft') await update(state=>{state.drafts[0].caption = '被修改';});
    if (change === 'video') await update(state=>{state.videos.length = 0;});
    if (change === 'file') await writeFile(before.asset,'替换视频');
    if (change === 'archive') before.workspaceArchive.videoId = 'wrong-id';
    if (change === 'account') await update(state=>{state.account = '其他工作区';});
    if (change === 'source') before.newsItemIds = ['different'];
    if (change === 'queue') await f.seedSubmission({sourceDraftId:before.workspaceArchive.draftId});
    if (change === 'submitted') before.submitStartedAt = before.startedAt;
    await f.daily.store.replace(interrupted);
    const previous = (await f.workspace.read()).raw;
    await f.daily.start();
    const run = (await f.read()).runs[0];
    if (change === 'none') {
      assert.equal(run.status,'preview',run.message);
      assert.equal(run.draftId,before.workspaceArchive.draftId);
      assert.ok(run.archiveRecoveredAt);
    } else {
      assert.equal(run.status,change === 'submitted' ? 'uncertain' : 'failed');
      assert.ok(!run.draftId && !run.videoId && !run.archiveRecoveredAt);
      assert.equal((await f.workspace.read()).raw,previous);
    }
    assert.deepEqual(f.calls,['collect','render']);
  });
});

test('合成期间切换工作区时不向新账号写入成片和草稿', async t => {
  const f = await fixture(t), render = f.daily.renderNews;
  f.daily.renderNews = async (...args) => {
    const result = await render(...args);
    await f.workspace.update(state => { state.account = '新账号'; });
    return result;
  };
  await f.daily.run(true);
  const { runs:[run] } = await f.read();
  assert.equal(run.status,'failed'); assert.match(run.message,/工作区账号已变化/);
  const state = (await f.workspace.read()).value;
  assert.equal(state.account,'新账号');
  assert.deepEqual(state.videos,[]); assert.deepEqual(state.drafts,[]);
});

test('合成回传的任务、来源和投稿字段不会进入正式账本和发布参数', async t => {
  const f = await fixture(t), render = f.daily.renderNews;
  f.daily.intervalMs = 60000;
  f.daily.renderNews = async (articles, ...args) => {
    const rendered = await render(articles,...args);
    articles[0].title = '被合成器修改';
    return { ...rendered, id:'other-id', trigger:'preview', previewOnly:true, binding:{ accountId:'other' },
      accountId:'other', browserId:'other', status:'published', publishedUrl:'https://example.org/',
      submitStartedAt:'2026-10-23T01:00Z', evidence:{claim:true}, sourceArticles:articles, newsItemIds:[],
      videoId:'injected', draftId:'injected', sha256:'0'.repeat(64), directory:'unrelated' };
  };
  let received;
  const publish = f.automation.publisher.publish;
  f.automation.publisher.publish = async (item, hooks) => {
    received = item.approval;
    return publish(item,hooks);
  };
  await f.daily.start(); await f.schedule(); await f.toggle();
  f.advance(tomorrow + 'T06:00:01'); await f.daily.run(false,'scheduler');
  const { config, runs:[run] } = await f.read();
  const { value:{ videos:[video],drafts:[draft] } } = await f.workspace.read();
  assert.deepEqual(f.calls,['collect','render','publish']);
  assert.equal(run.status,'submitted'); assert.equal(run.trigger,'scheduler'); assert.equal(run.previewOnly,false);
  assert.equal(config.enabled,false); assert.equal(run.binding.accountId,'TEST-ACCOUNT');
  assert.notEqual(run.id,'other-id'); assert.notEqual(run.draftId,'injected');
  assert.equal(run.directory,dirname(run.asset));
  assert.equal(run.sourceArticles[0].title,'隔离测试资讯');
  assert.deepEqual(run.sourceArticles,draft.sourceArticles);
  assert.deepEqual(run.newsItemIds,[run.sourceArticles[0].id]);
  assert.equal(run.publishedUrl,undefined); assert.deepEqual(run.evidence,{simulation:true});
  assert.equal(run.id,video.sourceProductionId); assert.equal(run.draftId,draft.id);
  for (const row of [received,run,video,draft]) assert.equal(row.contentDeclaration,'external-source');
  assert.equal(received.accountId,'TEST-ACCOUNT'); assert.equal(received.browserId,'TEST-BROWSER');
  assert.equal(received.sha256,run.sha256); assert.notEqual(received.sha256,'0'.repeat(64));
  assert.ok(Object.isFrozen(received));
  assert.ok(!('publishedUrl' in received) && !('id' in received) && !('evidence' in received));
});

test('无效、越界或空成片在创建草稿和打开发布窗口前停止', async t => {
  for (const problem of ['empty','outside','wrong-format','ai','seconds']) await t.test(problem,async sub => {
    const f = await fixture(sub), render = f.daily.renderNews;
    f.daily.renderNews = async (...args) => {
      const result = await render(...args);
      if (problem === 'empty') await writeFile(result.asset,'');
      if (problem === 'outside') { result.asset = join(f.directory,'outside.mp4'); await writeFile(result.asset,'test'); }
      if (problem === 'wrong-format') result.asset = result.asset.replace('.mp4','.txt');
      if (problem === 'ai') result.contentDeclaration = 'ai-generated';
      if (problem === 'seconds') result.seconds = NaN;
      return result;
    };
    await f.daily.run(true);
    const { runs:[run] } = await f.read();
    assert.equal(run.status,'failed'); assert.ok(!run.asset && !run.draftId && !run.submitStartedAt);
    const state = (await f.workspace.read()).value;
    assert.equal(state.videos.length,0); assert.equal(state.drafts.length,0);
    assert.deepEqual(f.calls,['collect','render']);
  });
});

test('预览归档与提交前核对同一视频和草稿，换稿、换来源、重复关联或人工登记均不投稿', async t => {
  const changes = {
    caption: state => { state.drafts[0].caption = '修订版'; },
    source: state => { state.drafts[0].sourceArticles[0].title = '换了来源'; },
    published: state => { state.drafts[0].status = '已发布'; },
    duplicate: state => { state.drafts.push({...state.drafts[0],id:'copy'}); },
    missing: state => { state.videos.length = 0; },
    declaration: state => { delete state.videos[0].contentDeclaration; }
  };
  for (const [name,change] of Object.entries(changes)) await t.test(name,async sub => {
    const f = await fixture(sub);
    let submitted = false;
    f.daily.intervalMs = 60000;
    f.automation.publisher.publish = async (_item,hooks) => {
      await hooks.beforeUpload(); await hooks.uploaded();
      await f.workspace.update(change);
      await hooks.beforeSubmit(); submitted = true;
    };
    await f.daily.start(); await f.schedule(); await f.toggle();
    f.advance(tomorrow + 'T06:00:01'); await f.daily.run(false,'scheduler');
    const { config,runs:[run] } = await f.read();
    assert.equal(run.status,'uncertain');
    assert.equal(config.enabled,false); assert.match(run.message,/关联的成片/);
    assert.equal(run.browserUpload.effectState,'committed'); assert.ok(!run.submitStartedAt);
    assert.equal(submitted,false);
    if (name === 'published') assert.equal((await f.workspace.read()).value.drafts[0].status,'已发布');
  });
});

test('每日生产在上传页就绪后核对原视频，换片不上传也不写提交记录', async t => {
  const f = await fixture(t), actions = [];
  f.daily.intervalMs = 60000;
  f.automation.publisher = { publish: async ({ approval }, hooks) => {
    actions.push('ready');
    await writeFile(approval.asset, 'changed after creation');
    await hooks.beforeUpload();
    actions.push('upload');
  } };
  await f.daily.start(); await f.schedule(); await f.toggle();
  f.advance(tomorrow + 'T06:00:01');
  await f.daily.run(false, 'scheduler');
  const [run] = (await f.read()).runs;
  assert.equal(run.status, 'failed');
  assert.match(run.message, /视频文件发生变化/);
  assert.deepEqual(actions, ['ready']);
  assert.ok(!run.browserUpload && !run.submitStartedAt);
});

test('每日上传和投稿在取得写锁后复核日期、账号、浏览器和运行绑定', async t => {
  for (const [stage, reason] of [
    ['upload', 'accountId'], ['upload', 'browserId'], ['upload', 'binding'], ['upload', 'midnight'],
    ['submit', 'midnight'], ['submit', 'title'], ['submit', 'pause'], ['upload', 'file'], ['submit', 'file']
  ]) await t.test(stage + '/' + reason, async sub => {
    const f = await fixture(sub), actions = [];
    f.daily.intervalMs = 60000;
    f.automation.publisher.publish = async ({ approval }, hooks) => {
      if (stage === 'submit') { await hooks.beforeUpload(); await hooks.uploaded(); }
      const store = f.daily.store, update = store.update.bind(store);
      // Simulate a concurrent edit or a date rollover while the last guard is waiting for a writer.
      store.update = async (...args) => {
        store.update = update;
        if (reason === 'midnight') f.advance('2026-10-24T00:00:00');
        else if (reason === 'file') await writeFile(approval.asset, 'swapped during lock acquisition');
        else await update(state => {
          if (reason === 'binding') state.runs[0].binding.browserId = 'DIFFERENT';
          else if (reason === 'title') state.runs[0].title = 'changed after upload';
          else if (reason === 'pause') state.config.enabled = false;
          else state.config[reason] = 'DIFFERENT';
        });
        return update(...args);
      };
      if (stage === 'upload') await hooks.beforeUpload(); else await hooks.beforeSubmit();
      actions.push(stage);
    };
    await f.daily.start(); await f.schedule(); await f.toggle();
    f.advance(tomorrow + 'T06:00:01'); await f.daily.run(false, 'scheduler');
    const { runs, config } = await f.read();
    assert.equal(runs.length, 1); assert.deepEqual(actions, []);
    assert.equal(config.enabled, false); assert.ok(!runs[0].submitStartedAt);
    assert.equal(runs[0].status, stage === 'submit' ? 'uncertain' : 'failed');
    if (stage === 'submit') assert.equal(runs[0].browserUpload.effectState, 'committed');
    else assert.equal(runs[0].browserUpload, undefined);
    if (reason === 'midnight') assert.match(runs[0].message, /跨日/);
    if (reason === 'file') assert.match(runs[0].message, /视频文件发生变化/);
  });
});

test('提交意图已保存时暂停不会丢失稍后返回的单次投稿回执', async t => {
  const f = await fixture(t);
  f.daily.intervalMs = 60000;
  f.automation.publisher.publish = async (_item, hooks) => {
    await hooks.beforeUpload(); await hooks.uploaded(); await hooks.beforeSubmit();
    await hooks.guard();
    await f.daily.store.update(state => { state.config.enabled = false; });
    return { message: '模拟提交回执', evidence: { simulation: true } };
  };
  await f.daily.start(); await f.schedule(); await f.toggle();
  f.advance(tomorrow + 'T06:00:01'); await f.daily.run(false, 'scheduler');
  const { runs, config } = await f.read();
  assert.equal(config.enabled, false); assert.equal(runs[0].status, 'submitted');
  assert.ok(runs[0].submitStartedAt); assert.deepEqual(runs[0].evidence, { simulation: true });
});

test('每日生产上传意图和草稿回执跨重启保留，单次中断不可重复上传', async t => {
  for (const stage of ['transfer', 'draft', 'submit']) await t.test(stage, async sub => {
    const f = await fixture(sub);
    let attempts = 0;
    f.automation.publisher = { publish: async (_, hooks) => {
      attempts++;
      await hooks.beforeUpload();
      if (stage !== 'transfer') await hooks.uploaded();
      if (stage === 'submit') await hooks.beforeSubmit();
      throw new Error('模拟断线');
    } };
    await f.daily.start(); await f.schedule(); await f.toggle();
    f.advance(`${tomorrow}T06:00:00`);
    await f.daily.run(false, 'scheduler');
    await until(() => !f.daily.busy);
    const [run] = (await f.read()).runs;
    assert.equal(run.status, 'uncertain');
    assert.equal(run.browserUpload.sha256, run.sha256);
    assert.equal(run.browserUpload.effectState, stage === 'transfer' ? 'unknown' : 'committed');
    assert.equal(!!run.submitStartedAt, stage === 'submit');
    await f.daily.stop(); await f.daily.start();
    await f.daily.run(false, 'scheduler');
    assert.equal(attempts, 1);
    const { revision } = await f.daily.store.read();
    const decision = { id: run.id, result: 'not-published', confirmed: true };
    if (stage !== 'submit') await assert.rejects(f.daily.reconcile(decision, revision), /草稿/);
    await f.daily.reconcile({ ...decision, draftCleared: true }, revision);
    const saved = await f.read();
    assert.equal(saved.config.enabled, false);
    assert.deepEqual(saved.runs[0].browserUpload, run.browserUpload);
    assert.equal(saved.runs[0].reconciledResult, 'not-published');
  });
});

test('日更成片若与队列中的同账号历史投稿相同，首次上传前停止', async t => {
  const f = await fixture(t);
  await f.seedSubmission();
  const { createHash } = await import('node:crypto');
  const hash = createHash('sha256').update('SIMULATED video bytes, scheduling test only').digest('hex');
  await f.automation.store.update(state => { state.items[0].approval.sha256 = hash; });
  await f.daily.start(); await f.schedule(); await f.toggle();
  f.advance(`${tomorrow}T06:00:00`);
  await f.daily.run(false, 'scheduler');
  await until(() => !f.daily.busy);
  assert.deepEqual(f.calls, ['collect', 'render']);
  assert.match((await f.read()).runs[0].message, /重复发布/);
});

test('单次跳过、合成失败和提交结果不明都停止，不会在次日补发', async t => {
  for (const [failure, expected] of [['empty', 'skipped'], ['render', 'failed'], ['submit', 'uncertain']]) {
    await t.test(failure, async sub => {
      const f = await fixture(sub);
      if (failure === 'empty') f.empty(); else f.failAt(failure);
      await f.daily.start(); await f.schedule(); await f.toggle();
      f.advance(`${tomorrow}T06:00:00`);
      await until(async () => (await f.read()).runs.some(run => run.status === expected));
      const saved = await f.read();
      assert.equal(saved.config.enabled, false); assert.equal(saved.runs.length, 1);
      assert.equal(!!saved.runs[0].submitStartedAt, failure === 'submit');
      f.advance('2026-10-24T06:00:00'); await delay(60);
      assert.equal((await f.read()).runs.length, 1);
    });
  }
});

test('单次计划整日离线后只记录指定日期已过期，不采集、制作或顺延', async t => {
  const f = await fixture(t);
  await f.daily.start(); await f.schedule(); await f.toggle(); await f.daily.stop();
  f.advance('2026-10-24T06:00:00'); await f.daily.start();
  await until(async () => (await f.read()).runs.some(run => run.status === 'skipped'));
  const saved = await f.read();
  assert.equal(saved.runs[0].day, tomorrow); assert.equal(saved.runs[0].status, 'skipped');
  assert.match(saved.runs[0].message, /不顺延/); assert.equal(saved.config.enabled, false);
  assert.deepEqual(f.calls, []); assert.equal((await f.daily.snapshot()).nextRunAt, '');
});

test('单次启动恢复消费已落盘结果；中断提交前失败、提交后待核实，均不重试', async t => {
  for (const [status, submitted, expected] of [['submitted', true, 'submitted'], ['rendering', false, 'failed'], ['publishing', true, 'uncertain']]) {
    await t.test(status, async sub => {
      const f = await fixture(sub);
      await f.schedule();
      await f.daily.store.update(state => {
        Object.assign(state.config, { enabled: true, authorizedAt: 'test-authorization', firstDay: tomorrow });
        state.runs.push({ id: randomUUID(), day: tomorrow, previewOnly: false, status, ...(submitted ? { submitStartedAt: '2026-10-22T22:00:00Z' } : {}), binding: structuredClone(state.config) });
      });
      f.advance('2026-10-24T06:00:00'); await f.daily.start(); await delay(60);
      const saved = await f.read();
      assert.equal(saved.config.enabled, false); assert.equal(saved.runs.length, 1);
      assert.equal(saved.runs[0].status, expected); assert.deepEqual(f.calls, []);
    });
  }
});

test('第二个进程不能凭单次已被占用而停掉正在运行的发布', async t => {
  const f = await fixture(t);
  await f.schedule();
  await f.daily.store.update(state => {
    Object.assign(state.config, { enabled: true, authorizedAt: 'test-authorization', firstDay: tomorrow });
    state.runs.push({ id: randomUUID(), day: tomorrow, previewOnly: false, status: 'rendering', binding: structuredClone(state.config) });
  });
  const release = await f.automation.lease();
  try {
    await assert.rejects(f.daily.start(), /另一个发布进程/);
    f.advance(`${tomorrow}T06:00:00`); await f.daily.run();
    const saved = await f.read();
    assert.equal(saved.config.enabled, true); assert.equal(saved.runs[0].status, 'rendering');
    assert.deepEqual(f.calls, []);
  } finally { await release(); }
});

test('定时轮询在持锁服务退出后收束遗留提交，不干扰在执行的服务或补发', async t => {
  const f = await fixture(t);
  await f.schedule();
  const lock = await f.automation.lease();
  const startedAt = '2026-10-22T22:00:02Z';
  try {
    await f.daily.store.update(state => {
      Object.assign(state.config, { enabled:true, authorizedAt:'simulated', firstDay:tomorrow });
      state.runs.push({ id:randomUUID(), day:tomorrow, trigger:'scheduler', startedAt, submitStartedAt:startedAt,
        status:'publishing', binding:structuredClone(state.config) });
    });
    f.advance(tomorrow + 'T06:00:03');
    await f.daily.run(false, 'scheduler');
    assert.equal((await f.read()).runs[0].status, 'publishing');
    await lock.verify();
  } finally { await lock(); }
  await f.daily.run(false, 'scheduler');
  const saved = await f.read();
  assert.equal(saved.config.enabled, false);
  assert.equal(saved.runs[0].status, 'uncertain');
  assert.equal(saved.runs[0].submitStartedAt, startedAt);
  f.advance('2026-10-24T06:00:00');
  await f.daily.run(false, 'scheduler');
  assert.deepEqual(await f.read(), saved);
  assert.deepEqual(f.calls, []);
});

test('每日模式继续跨日运行，每天最多一次，不受单次停用规则影响', async t => {
  const f = await fixture(t);
  await f.daily.start(); await f.schedule({ executionMode: 'daily', startTime: '18:00' }); await f.toggle();
  f.advance(`${today}T18:00:00`);
  await waitSubmitted(f, 1);
  assert.equal((await f.read()).runs[0].status, 'submitted');
  assert.equal((await f.read()).config.enabled, true);
  await delay(60); assert.equal((await f.read()).runs.length, 1);
  f.advance(`${tomorrow}T18:00:00`);
  await waitSubmitted(f, 2);
  assert.equal((await f.read()).config.enabled, true);
  assert.equal(f.calls.filter(call => call === 'publish').length, 2);
});
