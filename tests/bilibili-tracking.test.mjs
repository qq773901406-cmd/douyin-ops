import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BilibiliTracking, bilibiliWorkURL, parseBilibiliMetrics, observationFromBilibiliDOM, readBilibiliDOM } from '../server/bilibili-tracking.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';

const target = { jobId: 'existing-job', title: '已提交的测试作品', account: { uid: '12345', name: '测试账号' }, bvid: 'BV1234567890', url: 'https://www.bilibili.com/video/BV1234567890/' };
const page = () => ({ url: target.url, titles: [target.title], authors: [{ uid: '12345', name: '测试账号' }], videoVisible: true, metrics: { plays: '1,234', likes: '5', shares: '1.2万' }, cards: [] });

test('exact official BV URLs and unrounded visible metric values only', () => {
  assert.equal(bilibiliWorkURL(target.url).bvid, target.bvid);
  for (const url of ['https://www.bilibili.com.evil.test/video/BV1234567890/', 'http://www.bilibili.com/video/BV1234567890/', 'https://user:pass@www.bilibili.com/video/BV1234567890/']) assert.equal(bilibiliWorkURL(url), null);
  assert.deepEqual(parseBilibiliMetrics({ plays: '1,234', likes: '0', shares: '1.2万', coins: '点赞', saves: '-1' }), { plays: 1234, likes: 0 });
});

test('public confirmation requires matching title, owner and visible video; missing values do not become zeros', () => {
  const observation = observationFromBilibiliDOM(page(), target);
  assert.equal(observation.reviewState, 'published'); assert.deepEqual(observation.metrics, { plays: 1234, likes: 5 });
  for (const override of [{ authors: [{ uid: 'other' }] }, { titles: ['another video'] }, { videoVisible: false }, { needsHuman: true }, { unavailable: true }]) assert.throws(() => observationFromBilibiliDOM({ ...page(), ...override }, target), e => e.code === 'requires_action');
});

test('标题、作者与 BV 必须唯一一致，忽略追踪参数，舍去无关指标及作者详情', () => {
  for (const author of [
    { uid: '12345', name: '昵称已变化' }, { uid: '23456', name: '测试账号' },
    { uid: '12345', name: '测试账号', url: 'https://space.bilibili.com/999' }
  ]) assert.throws(() => observationFromBilibiliDOM({ ...page(), authors: [...page().authors, author] }, target), /唯一作者/);
  const sample = { ...page(), url: target.url + '?from=private', authors: [
    { uid: '12345', name: '' }, { uid: '12345', name: '测试账号', url: 'https://space.bilibili.com/12345?from=private' }
  ], metrics: { plays: '0', likes: '1.5万', unknown: 'private' } };
  const result = observationFromBilibiliDOM(sample, { ...target, account: { uid: '', name: '测试账号' } });
  assert.deepEqual(result.metrics, { plays: 0 });
  assert.deepEqual(result.rawMetrics, { plays: '0', likes: '1.5万' });
  assert.doesNotMatch(JSON.stringify(result), /private|unknown/);
  assert.throws(() => observationFromBilibiliDOM({ ...sample, authors: [...sample.authors, { uid: '23456', name: '测试账号' }] },
    { ...target, account: { name: '测试账号' } }), /唯一作者/);
  for (const query of ['?bvid=BV2222222222', '?bvid=' + target.bvid + '&bvid=' + target.bvid]) {
    assert.equal(bilibiliWorkURL(target.url + query), null);
    assert.throws(() => observationFromBilibiliDOM({ ...sample, url: target.url + query }, target), /不符/);
  }
  assert.throws(() => observationFromBilibiliDOM(sample, target, '2026-02-30T09:30:00Z'), /时间无效/);
});

test('域名跳转、错误的作品和登录页不会读取任何正文', () => {
  // Run the same self-contained function that is sent to BrowserSkill.
  const evaluate = new Function('location', 'document', 'bvid', 'return (' + readBilibiliDOM.toString() + ')(bvid)');
  const doc = { querySelectorAll: () => assert.fail('must not read unrelated pages') };
  for (const href of ['https://example.org', 'https://www.bilibili.com/video/BV2222222222/', target.url + '?bvid=BV1111111111',
    'https://member.bilibili.com/platform/home', 'https://user@www.bilibili.com/video/' + target.bvid])
    assert.deepEqual(evaluate({ href }, doc, target.bvid), { url: '' });
  assert.deepEqual(evaluate({ href: 'https://passport.bilibili.com/login' }, doc, target.bvid), { needsHuman: true });
});

test('标题中的状态词、相似标题及重复卡片不能冒充审核结论', () => {
  const url = 'https://member.bilibili.com/platform/upload-manager/article';
  const work = { ...target, title: '这条视频已发布' };
  const card = text => ({ link: work.url, text });
  const observe = (...cards) => observationFromBilibiliDOM({ url, cards }, work);
  assert.equal(observe(card(work.title + '\n审核未通过')).reviewState, 'rejected');
  assert.equal(observe(card(work.title + ' 审核中')).reviewState, 'pending');
  assert.throws(() => observe(card(work.title)), /不明确/);
  assert.throws(() => observe(card(work.title + '续集\n已发布')), /完整投稿标题/);
  assert.throws(() => observe(card('前传' + work.title + '\n已发布')), /完整投稿标题/);
  assert.throws(() => observe(card(work.title + '\n活动进行中')), /不明确/);
  const item = card(work.title + '\n已发布');
  assert.throws(() => observe(item, item), /唯一匹配/);
});

test('manage cards require exact BV identity and unambiguous review status', () => {
  const manage = { url: 'https://member.bilibili.com/platform/upload-manager/article', cards: [{ link: target.url, text: `${target.title}\n审核中` }] };
  assert.equal(observationFromBilibiliDOM(manage, target).reviewState, 'pending');
  assert.throws(() => observationFromBilibiliDOM({ ...manage, cards: [{ link: target.url, text: `${target.title} 审核中 已发布` }] }, target), /不明确/);
  assert.throws(() => observationFromBilibiliDOM({ ...manage, cards: [{ link: 'https://evil.test/?bvid=BV1234567890', text: `${target.title} 已发布` }] }, target), /唯一匹配/);
});

async function fixture(t, { needsHuman = false, projectionFail = false, works = [target], readPage, start, stop, onSync } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'doufeng-bili-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspace = new JsonStore(join(dir, 'workspace.json'), normalizeState(), normalizeState);
  const original = JSON.stringify(works.map(work => ({ id: work.jobId, title: work.title, account: work.account, status: 'submitted', receipt: { url: work.url, evidence: 'original-evidence' } })));
  const calls = [], ids = [];
  const workflow = { list: async () => JSON.parse(original) };
  let serial = 0, current;
  const opt = (args, key) => args[args.indexOf(key) + 1];
  const run = async (args, options) => {
    calls.push(args); let value = { ok: true };
    if (args[0] === 'browsers') { const id = `fresh-browser-${ids.length}`; ids.push(id); value = [{ instance_id: id }]; }
    if (args[0] === 'session' && args[1] === 'start') value = start || { session_id: `own-session-${ids.length}`, browser_instance_id: ids.at(-1) };
    if (args.includes('--claim')) value = { state: 'active', session: { session_id: `own-session-${ids.length}` } };
    if (args.includes('--cancel')) value = { state: 'cancelled' };
    if (args[1] === 'stop') value = stop ? stop(args, options) : { stopped: [args[2]] };
    if (args[0] === 'navigate') current = args[1];
    if (args[0] === 'cooperate') {
      const before = args.includes('--baseline') ? JSON.parse(await readFile(opt(args, '--baseline'), 'utf8')) : null;
      value = { context_id: 'current', observation_id: 'read-' + ++serial, tab_id: 11, activity: [], changes: [],
        history_complete: !!before, previous_context_id: before?.context_id, previous_observation_id: before?.observation_id,
        kind: before ? 'unchanged' : 'baseline', state: { mode: 'ready' }, observation_origin: { session_id: opt(args, '--session') },
        ...onSync?.({ args, serial, current, options }) };
      await writeFile(opt(args, '--save-full'), JSON.stringify(value));
    }
    if (args[0] === 'evaluate') {
      const work = works.find(w => w.url === current);
      value = { value: readPage?.({ current, args, calls, work, locationOnly: args[1] === '({url:location.href})' }) ||
        { ...page(), titles: [work?.title || target.title], url: current, needsHuman } };
    }
    return { ok: true, stdout: JSON.stringify(value) };
  };
  const service = new BilibiliTracking(dir, { workspace: projectionFail ? { update: async () => { throw new Error('projection unavailable'); } } : workspace, workflow, run, clock: () => '2026-10-23T07:00:00.000Z' });
  return { service, workspace, workflow, calls, original, dir };
}

test('fresh browser/session IDs each time, only read operations, idempotent daily projection, original receipt immutable', async t => {
  const f = await fixture(t);
  await f.service.checkNow(target.jobId);
  await f.service.checkNow(target.jobId);
  assert.equal(f.calls.filter(c => c[0] === 'browsers').length, 2);
  assert.deepEqual(f.calls.filter(c => c[0] === 'session' && c[1] === 'stop').map(c => c[2]), ['own-session-1', 'own-session-2']);
  assert.ok(f.calls.every(c => ['browsers', 'session', 'navigate', 'evaluate', 'cooperate'].includes(c[0])));
  assert.ok(f.calls.filter(args => args[0] === 'evaluate').every(args => args.includes('--observation')));
  assert.equal(JSON.stringify(await f.workflow.list()), f.original);
  const state = (await f.workspace.read()).value;
  assert.equal(state.metrics.length, 1); assert.equal(state.records.length, 1); assert.equal(state.metrics[0].plays, 1234);
  const tracked = (await f.service.snapshot()).records[0];
  assert.equal(tracked.sequence, 2); assert.equal(tracked.projectedSequence, 2);
});

test('login requests action and cleans its session without recording published', async t => {
  const f = await fixture(t, { needsHuman: true });
  await assert.rejects(f.service.checkNow(target.jobId), e => e.code === 'requires_action');
  assert.equal((await f.service.store.read()).value.records.length, 0);
  assert.ok(f.calls.some(c => c[0] === 'session' && c[1] === 'stop'));
});

test('projection failure retains observation and replay updates the same metric instead of dropping evidence', async t => {
  const f = await fixture(t, { projectionFail: true });
  await assert.rejects(f.service.checkNow(target.jobId), /projection unavailable/);
  let record = (await f.service.store.read()).value.records[0];
  assert.equal(record.sequence, 1); assert.equal(record.projectedSequence, 0);
  assert.match(record.projectionError, /projection unavailable/);
  f.service.workspace = f.workspace; await f.service.project(record); await f.service.project(record);
  assert.equal((await f.workspace.read()).value.metrics.length, 1);
  record = (await f.service.store.read()).value.records[0]; assert.equal(record.projectedSequence, 1);
  assert.ok((await readFile(f.service.store.path, 'utf8')).includes('visible-dom'));
});

test('only submitted/published ledger jobs with exact BV links can become tracking targets', async t => {
  const f = await fixture(t); f.service.workflow = { list: async () => [{ id: 'unknown', status: 'uncertain', receipt: { url: target.url } }, { id: 'draft', status: 'prepared', receipt: { url: target.url } }] };
  await assert.rejects(f.service.checkNow(), /没有带 BV/); assert.equal(f.calls.length, 0);
});

const makeWorks = count => Array.from({ length: count }, (_, n) => {
  const bvid = 'BV' + String(1000000000 + n);
  return { ...target, title: '测试稿件' + n, jobId: 'job-' + n, bvid, url: `https://www.bilibili.com/video/${bvid}/` };
});
test('整批 20 条只读回采只使用一个窗口，每次跨作品导航核对上一个页面', async t => {
  const works = makeWorks(20);
  const f = await fixture(t, { works });
  const report = await f.service.checkNow();
  assert.equal(report.publicationSubmitted, false);
  assert.deepEqual(report.records.map(r => r.bvid), works.map(w => w.bvid));
  assert.equal(f.calls.filter(args => args[1] === 'start').length, 1);
  assert.equal(f.calls.filter(args => args[1] === 'stop').length, 1);
  assert.equal(f.calls.filter(args => args.includes('--prepare')).length, 1);
  assert.equal(f.calls.filter(args => args.includes('--claim')).length, 1);
  const navigation = f.calls.filter(args => args[0] === 'navigate');
  assert.deepEqual(navigation.map(args => args[1]), works.map(w => w.url));
  assert.ok(!navigation[0].includes('--context'));
  assert.ok(navigation.slice(1).every(args => args.includes('--observation') && args.includes('--tab-id')));
  const permits = f.calls.filter(args => args.includes('--observation')).map(args => args[args.indexOf('--observation') + 1]);
  assert.equal(new Set(permits).size, permits.length);
  assert.equal(f.calls.filter(args => args[1] === '({url:location.href})').length, 19);
  const workspace = (await f.workspace.read()).value;
  assert.equal(workspace.metrics.length, 20);
  assert.equal(workspace.records.length, 20);
  assert.equal(JSON.stringify(await f.workflow.list()), f.original);
});

test('23 条投稿先读未检查的 3 条，批次关窗后只改一次工作区，显式指定不扩展目标', async t => {
  const works = makeWorks(23), f = await fixture(t, { works });
  let writes = 0;
  const update = f.workspace.update.bind(f.workspace);
  f.workspace.update = (...args) => {
    writes++;
    assert.equal(f.calls.filter(call => call[1] === 'stop').length, writes);
    assert.deepEqual(f.service.windows.status(), { busy: false, cleanupPending: false });
    return update(...args);
  };
  const first = await f.service.checkNow();
  const second = await f.service.checkNow();
  assert.equal(first.records.length, 20);
  assert.equal(second.records.length, 20);
  assert.deepEqual(second.records.slice(0, 3).map(row => row.jobId), works.slice(20).map(row => row.jobId));
  assert.equal((await f.workspace.read()).value.metrics.length, 23);
  const specific = await f.service.checkNow(works[18].jobId);
  assert.deepEqual(specific.records.map(row => row.jobId), [works[18].jobId]);
  assert.equal(writes, 3);
  assert.equal((await f.service.snapshot()).records.filter(row => row.sequence !== row.projectedSequence).length, 0);
});

test('回采前、采集中和等待工作区写锁时均核对原投稿，不替换已有作者或 BV', async t => {
  for (const stage of ['before', 'capture', 'workspace']) await t.test(stage, async sub => {
    let changed = false;
    const f = await fixture(sub, { readPage: () => { if (stage === 'capture') changed = true; } });
    const jobs = JSON.parse(f.original);
    f.workflow.list = async () => {
      const current = structuredClone(jobs);
      if (changed) current[0].account.uid = '999';
      return current;
    };
    if (stage === 'before') {
      await f.service.checkNow();
      f.calls.length = 0;
      changed = true;
    }
    if (stage === 'workspace') {
      const update = f.workspace.update.bind(f.workspace);
      f.workspace.update = (...args) => { changed = true; return update(...args); };
    }
    const prior = await f.workspace.read();
    await assert.rejects(f.service.checkNow(), /原投稿.*变化/);
    assert.equal((await f.workspace.read()).revision, prior.revision);
    const { records } = await f.service.snapshot();
    assert.equal(records.length, stage === 'capture' ? 0 : 1);
    if (stage === 'before') assert.equal(f.calls.length, 0);
    else assert.equal(f.calls.filter(args => args[1] === 'stop').length, 1);
    if (stage === 'workspace') {
      assert.equal(records[0].projectedSequence, 0);
      assert.match(records[0].projectionError, /原投稿/);
    }
  });
});

test('同一 B 站投稿多次回采保留未显示的指标时间，跨北京时间午夜独立记录', async t => {
  let metrics = { plays: '1,234', likes: '8' }, at = '2026-10-23T15:57:00.000Z';
  const f = await fixture(t, { readPage: () => ({ ...page(), metrics }) });
  f.service.clock = () => at;
  await f.service.checkNow();
  const initial = (await f.service.snapshot()).records[0];
  await f.workspace.update(state => { state.metrics[0].reflection = '个人复盘'; });
  metrics = { plays: '1.5万', likes: '0' };
  at = '2026-10-23T15:59:00.000Z';
  await f.service.checkNow();
  await assert.rejects(f.service.project(initial), /旧结果/);
  at = '2026-10-23T16:00:00.000Z';
  metrics = { plays: '20000' };
  await f.service.checkNow();
  const data = (await f.workspace.read()).value;
  assert.equal(data.records.length, 1);
  assert.equal(data.metrics.length, 2);
  const [earlier, later] = data.metrics;
  assert.equal(earlier.plays, 1234);
  assert.equal(earlier.likes, 0);
  assert.equal(earlier.metricObservedAt.plays, '2026-10-23T15:57:00.000Z');
  assert.equal(earlier.metricObservedAt.likes, '2026-10-23T15:59:00.000Z');
  assert.equal(earlier.rawMetrics.plays, '1.5万');
  assert.equal(earlier.reflection, '个人复盘');
  assert.equal(later.plays, 20000);
  assert.equal(later.date, '2026-10-24');
  assert.equal(later.likes, undefined);
  at = '2026-10-23T15:58:00.000Z';
  await assert.rejects(f.service.checkNow(), /倒退/);
  assert.equal((await f.service.snapshot()).records[0].sequence, 3);
});

test('工作区手填记录与回采编号冲突时按作品隔离，修复后只补原回执', async t => {
  const works = makeWorks(2), f = await fixture(t, { works });
  const note = { id: 'bilibili-review-' + works[0].jobId, source: 'manual', summary: '手填内容' };
  await f.workspace.update(state => { state.records.push(note); });
  await assert.rejects(f.service.checkNow(), /已有记录冲突/);
  const { records } = await f.service.snapshot();
  assert.deepEqual(records.map(r => r.projectedSequence), [0, 1]);
  const before = (await f.workspace.read()).value;
  assert.deepEqual(before.records[0], note);
  assert.deepEqual(before.metrics.map(m => m.platformWorkId), [works[1].bvid]);
  await f.workspace.update(state => { state.records.shift(); });
  f.calls.length = 0;
  await f.service.project(records[0]);
  await f.service.project(records[0]);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.workspace.read()).value.metrics.length, 2);
  assert.ok((await f.service.snapshot()).records.every(r => r.projectedSequence === r.sequence));
});

test('同一时刻的 B 站审核、读数、指标时间和证据冲突均保留原值，单独补写不重开窗口', async t => {
  const cases = {
    review: row => { row.records[0].reviewState = 'pending'; },
    evidence: row => { row.records[0].evidence.title = '原始证据已不同'; },
    value: row => { row.metrics[0].plays = 0; },
    raw: row => { row.metrics[0].rawMetrics.plays = '1.2万'; },
    missing: row => { delete row.metrics[0].metricObservedAt.likes; },
    newer: row => { row.metrics[0].metricObservedAt.plays = '2026-10-23T07:01:00Z'; },
    wrongDay: row => { row.metrics[0].metricObservedAt.plays = '2026-10-22T02:00:00Z'; }
  };
  for (const [name, change] of Object.entries(cases)) await t.test(name, async sub => {
    const f = await fixture(sub);
    await f.service.checkNow();
    const original = (await f.workspace.read()).value;
    await f.workspace.update(change);
    const changed = (await f.workspace.read()).raw;
    await assert.rejects(f.service.checkNow(), /同一回采时间|分项指标时间/);
    assert.equal((await f.workspace.read()).raw, changed);
    const row = (await f.service.snapshot()).records[0];
    assert.deepEqual([row.projectedSequence,row.sequence,row.observation.metrics.plays], [1,2,1234]);
    f.calls.length = 0;
    await assert.rejects(f.service.project(row), /同一回采时间|分项指标时间/);
    await f.workspace.update(state => { Object.assign(state, original); });
    await f.service.project(row);
    assert.equal((await f.service.snapshot()).records[0].projectedSequence, 2);
    assert.equal(f.calls.length,0);
  });
});

test('原时间重复读取和次日更新都保留独立编辑的审核笔记', async t => {
  const f = await fixture(t);
  await f.service.checkNow();
  await f.workspace.update(state => {
    state.records[0].title = '复盘用标题';
    state.records[0].summary = '作者自行编辑的投后结论';
    state.metrics[0].reflection = '后续观察';
  });
  const before = await f.workspace.read();
  await f.service.checkNow();
  assert.equal((await f.workspace.read()).revision,before.revision);
  f.service.clock = () => '2026-10-24T00:01:00Z';
  await f.service.checkNow();
  const state = (await f.workspace.read()).value;
  assert.equal(state.records[0].title,'复盘用标题');
  assert.equal(state.records[0].summary,'作者自行编辑的投后结论');
  assert.equal(state.records[0].observedAt,'2026-10-24T00:01:00Z');
  assert.equal(state.metrics.length,2);
  assert.equal(state.metrics[0].reflection,'后续观察');
});

test('保存观察与写入指标后丢失确认仍能核实回执，只查询一次且保留原投稿', async t => {
  for (const dest of ['observations', 'metrics']) await t.test(dest, async sub => {
    const f = await fixture(sub);
    const store = dest === 'observations' ? f.service.store : f.workspace;
    const write = store.atomicWrite.bind(store);
    let failed = 0;
    store.atomicWrite = async (...args) => {
      const saved = await write(...args);
      if (!failed && args[0] === store.path) { failed++; throw new Error('已写入但确认丢失'); }
      return saved;
    };
    const result = await f.service.checkNow(target.jobId);
    assert.equal(failed, 1);
    assert.equal(result.records.length, 1);
    assert.equal((await f.service.snapshot()).records[0].projectedSequence, 1);
    assert.equal((await f.workspace.read()).value.metrics.length, 1);
    assert.equal(f.calls.filter(row => row[0] === 'browsers').length, 1);
    assert.equal(JSON.stringify(await f.workflow.list()), f.original);
  });
});

test('关窗后保存确认丢失会核实实际回执，不重开窗口或重复写入', async t => {
  const f = await fixture(t);
  const update = f.service.store.update.bind(f.service.store);
  let calls = 0;
  f.service.store.update = async (...args) => {
    const saved = await update(...args);
    if (++calls === 2) throw new Error('回执已提交，确认丢失');
    return saved;
  };
  const output = await f.service.checkNow();
  assert.equal(output.records.length, 1);
  assert.equal(calls, 2);
  assert.equal(f.calls.filter(args => args[1] === 'start').length, 1);
  assert.equal((await f.service.snapshot()).records[0].projectedSequence, 1);
});

test('中途切走、人工操作、出现登录提示都停止当前批，保留先前的作品', async t => {
  for (const change of ['switch', 'login', 'human']) await t.test(change, async sub => {
    const works = makeWorks(3);
    const f = await fixture(sub, { works, readPage: ({ current, locationOnly }) => {
      if (change === 'switch' && locationOnly) return { url: 'https://example.org' };
      if (change === 'login' && current === works[1].url) return { url: current, needsHuman: true };
    }, onSync: ({ serial }) => change === 'human' && serial === 4 ? { activity: [{ type: 'keypress' }] } : {} });
    await assert.rejects(f.service.checkNow(), { code: 'requires_action' });
    assert.deepEqual((await f.service.snapshot()).records.map(r => r.target.jobId), [works[0].jobId]);
    assert.equal(f.calls.filter(args => args[0] === 'navigate').length, change === 'login' ? 2 : 1);
    assert.equal(f.calls.filter(args => args[1] === 'stop').length, 1);
  });
});

test('中途取消后只进行清理，收尾同步和关窗不继承已取消信号', async t => {
  const controller = new AbortController();
  const cleanup = [];
  const f = await fixture(t, { works: makeWorks(3), stop: (args, options) => {
    cleanup.push(options.signal);
    return { stopped: [args[2]] };
  }, onSync: ({ options }) => { if (controller.signal.aborted) cleanup.push(options.signal); } });
  let started = 0;
  await assert.rejects(f.service.checkNow(undefined, { signal: controller.signal, reportProgress: async () => {
    if (++started === 2) controller.abort();
  } }), { code: 'cancelled' });
  assert.equal(f.calls.filter(args => args[0] === 'navigate').length, 1);
  assert.deepEqual(cleanup, [undefined, undefined]);
  assert.equal((await f.service.snapshot()).records.length, 1);
  assert.deepEqual(f.service.windows.status(), { busy: false, cleanupPending: false });
});

test('会话归属不一致或参数形似命令行选项时只能取消本次请求', async t => {
  for (const start of [
    { session_id: 'other', browser_instance_id: 'unselected' },
    { session_id: '--all', browser_instance_id: 'fresh-browser-0' },
  ]) {
    const f = await fixture(t, { start });
    await assert.rejects(f.service.checkNow(), { code: 'requires_action' });
    assert.equal(f.calls.filter(args => args.includes('--cancel')).length, 1);
    assert.equal(f.calls.filter(args => args[1] === 'stop' || args[0] === 'navigate').length, 0);
  }
});

test('管理页只核实本条投稿，跨平台切换或伪造的链接都不能确认发布', async t => {
  const manage = 'https://member.bilibili.com/platform/upload-manager/article';
  const card = { text: target.title + '\n审核中', link: target.url };
  const f = await fixture(t, { readPage: ({ current }) => current === target.url
    ? { url: current, videoVisible: false } : { url: current, cards: [card] } });
  const report = await f.service.checkNow(target.jobId);
  assert.equal(report.records[0].reviewState, 'pending');
  assert.deepEqual(f.calls.filter(args => args[0] === 'navigate').map(args => args[1]), [target.url, manage]);
  assert.equal((await f.workspace.read()).value.metrics.length, 0);
  for (const url of ['https://www.bilibili.com/video/BV9999999999/', 'https://member.bilibili.com/other', 'https://www.bilibili.com/']) {
    assert.throws(() => observationFromBilibiliDOM({ url, cards: [card] }, target), /不符/);
  }
  for (const link of ['http://member.bilibili.com/?bvid=', 'https://me@member.bilibili.com/?bvid=', 'https://member.bilibili.com/?bvid=other&bvid=']) {
    assert.throws(() => observationFromBilibiliDOM({ url: manage, cards: [{ ...card, link: link + target.bvid }] }, target), /唯一匹配/);
  }
});
