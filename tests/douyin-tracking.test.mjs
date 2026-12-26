import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AutomationService } from '../server/automation-service.mjs';
import { DailyProduction } from '../server/daily-production.mjs';
import { DouyinTracking } from '../server/douyin-tracking.mjs';
import { trackingIdentity, workLink, reconciledWorkUrl } from '../server/douyin-work-receipt.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';

const workId = '7584000000000000001';
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

function automaticProposal(target, observation, proofPatch = {}) {
  const content = `${target.title} ${target.caption}`;
  const bindingProof = {
    kind: 'douyin-rendered-dom-v1', targetRef: target.ref, browserId: target.browserId,
    assetSha256: target.sha256, submittedAt: target.submitStartedAt,
    accountId: target.accountId, workId: observation.workId,
    cardTitle: content, cardTime: target.submitStartedAt, previewTitle: content,
    previewUrl: observation.url, profileUrl: `https://www.douyin.com/user/self?modal_id=${observation.workId}`,
    cardMatches: 1, profileMatches: 1, stableSamples: 3, ...proofPatch,
  };
  return { requiresExplicitBinding: true, bindingProof, candidate: {
    ...observation, evidence: { url: observation.url, text: JSON.stringify({ bindingProof }) },
  } };
}

async function fixture(t) {
  const temporaryRoot = resolve(tmpdir());
  const directory = await mkdtemp(join(temporaryRoot, 'doufeng-tracking-'));
  assert.equal(dirname(resolve(directory)), temporaryRoot);
  assert.ok(basename(directory).startsWith('doufeng-tracking-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = new JsonStore(join(directory, 'workspace.json'), normalizeState(), normalizeState);
  const automation = new AutomationService(directory);
  const dailyProduction = new DailyProduction(directory, workspace, automation);
  const id = randomUUID(), draftId = randomUUID(), queueId = randomUUID(), queueDraftId = randomUUID();
  // Yesterday at noon in Shanghai keeps same-day assertions stable at midnight.
  const now = Math.floor(Date.now() / 86400000) * 86400000 - 86400000 + 4 * 3600000;
  const at = offset => new Date(now + offset * 1000).toISOString();
  const binding = { accountId: 'test-account', browserId: 'test-browser' };
  await dailyProduction.store.update(state => {
    state.runs.push({
      id, status: 'submitted', title: '测试资讯', caption: '完整来源', binding, sha256: 'a'.repeat(64),
      submitStartedAt: at(0), draftId, sourceMode: 'news', previewOnly: false
    });
  });
  await automation.store.update(state => {
    state.items.push({
      id: queueId, status: 'submitted', sourceDraftId: queueDraftId, sourcePath: join(directory, 'queue.mp4'),
      fileName: 'queue.mp4', sourceSize: 1, sourceMtime: 1, title: '队列测试', caption: '',
      scheduledAt: at(0), submitStartedAt: at(0),
      approval: { ...binding, sha256: 'b'.repeat(64), asset: join(directory, 'queue.mp4'), title: '队列测试', caption: '', scheduledAt: at(0) }
    });
  });
  await workspace.update(state => {
    state.drafts.push({ id: draftId, sourceProductionId: id, title: '测试资讯', status: '待检查' });
    state.drafts.push({ id: queueDraftId, title: '队列测试', status: '待检查' });
  });
  const options = { workspace, automation, dailyProduction };
  const tracking = new DouyinTracking(directory, options);
  const observation = (patch = {}) => ({
    accountId: binding.accountId, workId, url: `https://www.douyin.com/video/${workId}`,
    reviewState: 'published', observedAt: at(30),
    evidence: { url: 'https://creator.douyin.com/creator-micro/content/manage', text: '测试资讯 已发布 播放 12 点赞 0' },
    metrics: { plays: 12, likes: 0 }, ...patch
  });
  return { directory, workspace, automation, dailyProduction, tracking, options, observation, at, id, draftId, ref: `daily:${id}`, queueRef: `queue:${queueId}` };
}

test('targets uses submission identities and excludes preview, active and unsubmitted records', async t => {
  const f = await fixture(t);
  await f.dailyProduction.store.update(state => {
    const source = state.runs[0];
    state.runs.push({ ...source, id: randomUUID(), previewOnly: true });
    state.runs.push({ ...source, id: randomUUID(), status: 'publishing' });
    state.runs.push({ ...source, id: randomUUID(), submitStartedAt: '' });
  });
  const targets = await f.tracking.targets();
  assert.deepEqual(targets.map(row => row.ref).sort(), [f.ref, f.queueRef].sort());
  assert.equal(targets.find(row => row.ref === f.ref).draftId, f.draftId);
  assert.equal(targets[0].boundWorkId, '');
  await f.tracking.recordObservation(f.ref, f.observation());
  assert.equal((await f.tracking.targets()).find(row => row.ref === f.ref).boundWorkId, workId);
});

test('repeated sampling is idempotent, preserves missing values and zero, and accepts corrected counts', async t => {
  const f = await fixture(t);
  await f.tracking.recordObservation(f.ref, f.observation());
  await f.tracking.projectPending();
  await f.workspace.update(state => { state.metrics[0].reflection = '保留我的复盘'; });
  assert.equal((await f.tracking.recordObservation(f.ref, f.observation())).accepted, false);
  await f.tracking.recordObservation(f.ref, f.observation({ observedAt: f.at(40), metrics: { plays: 9, likes: null, shares: 0 } }));
  await f.tracking.projectPending();
  await f.tracking.projectPending();
  const state = (await f.workspace.read()).value;
  assert.equal(state.metrics.length, 1);
  const metric = state.metrics[0];
  assert.equal(metric.plays, 9);
  assert.equal(metric.likes, 0);
  assert.equal(metric.shares, 0);
  assert.equal(Object.hasOwn(metric, 'completion'), false);
  assert.equal(Object.hasOwn(metric, 'mComments'), false);
  assert.equal(metric.metricObservedAt.likes, f.at(30));
  assert.equal(metric.metricObservedAt.plays, f.at(40));
  assert.equal(metric.reflection, '保留我的复盘');
  assert.equal(metric.draftId, f.draftId);
  assert.equal(state.drafts[0].status, '待检查');
  assert.equal(state.drafts[0].platformReview.state, 'published');
  assert.equal((await f.dailyProduction.store.read()).value.runs[0].status, 'submitted');
  for (const value of ['', '12', Infinity, -1, 1.2]) {
    await assert.rejects(f.tracking.recordObservation(f.ref, f.observation({ observedAt: f.at(50), metrics: { plays: value } })), /指标/);
  }
});

test('ownership rejects wrong accounts, URLs and duplicate daily/queue claims', async t => {
  const f = await fixture(t);
  await assert.rejects(f.tracking.recordObservation(f.ref, f.observation({ accountId: 'other' })), /账号/);
  await assert.rejects(f.tracking.recordObservation(f.ref, f.observation({ workId: Number(workId) })), /编号/);
  for (const url of ['https://www.douyin.com/', 'https://v.douyin.com/abc/', 'https://www.douyin.com/video/999']) {
    await assert.rejects(f.tracking.recordObservation(f.ref, f.observation({ url })), /链接/);
  }
  for (const extra of ['?modal_id=999', '?modal_id=' + workId + '&modal_id=' + workId]) {
    const url = f.observation().url + extra;
    await assert.rejects(f.tracking.recordObservation(f.ref, f.observation({ url })), /链接/);
    await assert.rejects(f.tracking.recordObservation(f.ref, f.observation({ evidence: { url, text: '其他作品' } })), /页面地址/);
    await assert.rejects(f.tracking.bind(f.ref, url, { discover: assert.fail }), /链接/);
  }
  const second = new DouyinTracking(f.directory, f.options);
  const claims = await Promise.allSettled([f.tracking.recordObservation(f.ref, f.observation()), second.recordObservation(f.queueRef, f.observation())]);
  assert.equal(claims.filter(row => row.status === 'fulfilled').length, 1);
  assert.equal(claims.filter(row => row.status === 'rejected').length, 1);
  assert.match(claims.find(row => row.status === 'rejected').reason.message, /归属/);
  assert.equal((await f.tracking.snapshot()).records.length, 1);
});

async function manualReceipt(f, kind, url) {
  const decision = { confirmed: true, result: url ? 'published' : 'not-published', url };
  if (kind === 'daily') return f.dailyProduction.reconcile({ ...decision, id: f.id }, (await f.dailyProduction.store.read()).revision);
  return f.automation.reconcile(f.queueRef.slice(6), decision, (await f.automation.store.read()).revision);
}

test('每日与队列人工核实共用同一作品归属检查，短链接和带参数的完整链接都不能重复登记', async t => {
  for (const first of ['queue', 'daily']) for (const link of ['short', 'full']) await t.test(first + '-' + link, async sub => {
    const f = await fixture(sub);
    const url = link === 'short' ? 'https://v.douyin.com/example/' : f.observation().url;
    await manualReceipt(f, first, url);
    const peer = first === 'daily' ? 'queue' : 'daily';
    const store = peer === 'daily' ? f.dailyProduction.store : f.automation.store;
    const initial = await store.read();
    await assert.rejects(manualReceipt(f, peer, url + '?from=share'), /另一条提交/);
    assert.equal((await store.read()).revision, initial.revision);
    await manualReceipt(f, peer, 'https://www.douyin.com/video/456');
    const saved = (await store.read()).value;
    assert.equal((saved.items || saved.runs)[0].publishedUrl, 'https://www.douyin.com/video/456');
  });
});

test('已回采但尚未写回发布记录时，人工核实不能换作品、抢占或解除原绑定', async t => {
  for (const kind of ['queue', 'daily']) await t.test(kind, async sub => {
    const f = await fixture(sub), url = f.observation().url;
    await f.tracking.recordObservation(kind === 'daily' ? f.ref : f.queueRef, f.observation());
    const before = await f.tracking.store.read();
    assert.equal(before.value.records[0].projectedSequence, 0);
    await assert.rejects(manualReceipt(f, kind, 'https://www.douyin.com/video/456'), /不一致/);
    await assert.rejects(manualReceipt(f, kind, ''), /已经关联/);
    await assert.rejects(manualReceipt(f, kind === 'daily' ? 'queue' : 'daily', url), /另一条提交/);
    await manualReceipt(f, kind, url);
    assert.equal((await f.tracking.store.read()).revision, before.revision);
    assert.equal((await f.tracking.targets()).find(row => row.kind === kind).publishedUrl, url);
  });
});

test('预览标记与旧的提交状态矛盾时不接受人工发布结果，也不回采', async t => {
  const f = await fixture(t);
  for (const patch of [{ trigger: 'preview', previewOnly: false }, { trigger: 'scheduler', previewOnly: true }]) {
    await f.dailyProduction.store.update(state => { Object.assign(state.runs[0], patch); });
    assert.deepEqual((await f.tracking.targets()).map(row => row.ref), [f.queueRef]);
    await assert.rejects(manualReceipt(f, 'daily', f.observation().url), /仅预览/);
    assert.equal((await f.dailyProduction.store.read()).value.runs[0].status, 'submitted');
  }
});

test('人工链接与所有公开编号逐项核对，保留短链但不把短链或开放平台 item_id 当成作品号', () => {
  const full = 'https://www.douyin.com/video/' + workId;
  const short = 'https://v.douyin.com/Abc_12/';
  assert.equal(workLink(full + '/?modal_id=' + workId + '&share=private'), full);
  assert.deepEqual(trackingIdentity({ publishedUrl: short, evidence: { itemId: 'opaque' } }), { workId: '' });
  assert.deepEqual(trackingIdentity({ publishedUrl: full + '/', boundWorkId: workId, platformWorkId: workId }), { workId });
  for (const url of [full + '?modal_id=222', full + '?modal_id=' + workId + '&modal_id=' + workId, short + '?modal_id=2']) {
    assert.equal(workLink(url, { short: true }), '');
    assert.throws(() => reconciledWorkUrl([], { id: 'item' }, url), /视频链接/);
    assert.match(trackingIdentity({ publishedUrl: url }).error, /链接/);
  }
  assert.match(trackingIdentity({ publishedUrl: full, evidence: { platformWorkId: '9999' } }).error, /不同作品/);
  assert.match(trackingIdentity({ platformWorkId: Number(workId) }).error, /编号无效/);
});

test('回采前已知链接冲突时隐藏旧指标、停止绑定，其他作品仍能单独回采', async t => {
  const f = await fixture(t);
  await f.tracking.recordObservation(f.ref, f.observation());
  await f.tracking.projectPending();
  await f.dailyProduction.store.update(state => { state.runs[0].publishedUrl = 'https://douyin.com/video/123/'; });
  const before = await f.tracking.snapshot();
  const target = (await f.tracking.targets()).find(row => row.ref === f.ref);
  assert.equal(target.boundWorkId, '');
  assert.equal(target.boundUrl, '');
  assert.match(target.bindingIssue, /不同作品/);
  await assert.rejects(f.tracking.bind(f.ref, f.observation().url, { discover: assert.fail }), /不同作品/);
  let calls = 0;
  f.tracking.collectBatch = async targets => {
    calls++;
    assert.deepEqual(targets.map(row => row.ref), [f.queueRef]);
    return [{ ref: f.queueRef, proposal: null }];
  };
  const single = await f.tracking.checkNow(f.ref);
  assert.match(single.results[0].error, /不同作品/);
  assert.equal(calls, 0);
  const batch = await f.tracking.checkNow();
  assert.equal(calls, 1);
  assert.equal(batch.results.length, 2);
  assert.equal((await f.tracking.snapshot()).revision, before.revision);
  assert.equal((await f.workspace.read()).value.metrics.length, 1);
});

test('取证前后核对人工链接与平台回执，发现编号变化时阻止旧观察落盘', async t => {
  const f = await fixture(t);
  await f.dailyProduction.store.update(state => { state.runs[0].publishedUrl = 'https://www.douyin.com/video/111/'; });
  await assert.rejects(f.tracking.recordObservation(f.ref, f.observation()), /已核实链接/);
  await assert.rejects(f.tracking.bind(f.ref, f.observation().url, { discover: assert.fail }), /已核实链接/);
  await f.dailyProduction.store.update(state => { delete state.runs[0].publishedUrl; });
  f.tracking.discover = async target => {
    await f.dailyProduction.store.update(state => { state.runs[0].evidence = { platformWorkId: '222' }; });
    return automaticProposal(target, f.observation());
  };
  await assert.rejects(f.tracking.bind(f.ref, f.observation().url), /平台回执/);
  assert.equal((await f.tracking.snapshot()).records.length, 0);
});

test('已知作品链接跨队列和每日生产冲突时不打开页面，也不能抢先在另一条记录绑定', async t => {
  const f = await fixture(t);
  await f.automation.store.update(state => { state.items[0].publishedUrl = 'https://douyin.com/video/' + workId + '/?from=share'; });
  f.tracking.collectBatch = assert.fail;
  await assert.rejects(f.tracking.bind(f.ref, f.observation().url, { discover: assert.fail }), /另一条提交/);
  await assert.rejects(f.tracking.recordObservation(f.ref, f.observation()), /另一条提交/);
  await f.dailyProduction.store.update(state => { state.runs[0].evidence = { platformWorkId: workId }; });
  const targets = await f.tracking.targets();
  assert.equal(targets.length, 2);
  assert.ok(targets.every(row => !row.boundWorkId && /另一条提交/.test(row.bindingIssue)));
  const result = await f.tracking.checkNow();
  assert.equal(result.results.length, 2);
  assert.ok(result.results.every(row => /另一条提交/.test(row.error)));
  assert.equal((await f.tracking.snapshot()).records.length, 0);
  assert.equal((await f.workspace.read()).value.metrics.length, 0);
  await f.automation.store.update(state => { state.items[0].publishedUrl = 'https://v.douyin.com/testOnly/'; });
  assert.equal((await f.tracking.recordObservation(f.ref, f.observation())).accepted, true);
});

test('首次绑定或补写等待期间另一份提交收到同一作品的凭据，保留先前证据并停止同步', async t => {
  for (const phase of ['inspect', 'project', 'workspace', 'acknowledge']) await t.test(phase, async sub => {
    const f = await fixture(sub);
    const collide = () => f.automation.store.update(state => { state.items[0].platformWorkId = workId; });
    if (phase === 'inspect') {
      f.tracking.discover = async target => { await collide(); return automaticProposal(target, f.observation()); };
      await assert.rejects(f.tracking.bind(f.ref, f.observation().url), /另一条提交/);
      assert.equal((await f.tracking.snapshot()).records.length, 0);
      return;
    }
    await f.tracking.recordObservation(f.ref, f.observation());
    const update = f.workspace.update.bind(f.workspace);
    if (phase === 'project') await collide();
    if (phase === 'workspace') f.workspace.update = async change => { await collide(); return update(change); };
    if (phase === 'acknowledge') {
      const save = f.tracking.store.update.bind(f.tracking.store);
      f.tracking.store.update = async () => { throw new Error('确认暂不可用'); };
      await assert.rejects(f.tracking.projectPending(), /确认暂不可用/);
      f.tracking.store.update = save;
      await collide();
    }
    const [result] = await f.tracking.projectPending();
    assert.equal(result.applied, false);
    assert.match(result.error, /另一条提交/);
    assert.equal((await f.workspace.read()).value.metrics.length, phase === 'acknowledge' ? 1 : 0);
    assert.equal((await f.tracking.snapshot()).records[0].projectedSequence, 0);
    await f.automation.store.update(state => { delete state.items[0].platformWorkId; });
    f.workspace.update = update;
    assert.equal((await f.tracking.projectPending())[0].applied, true);
    assert.equal((await f.workspace.read()).value.metrics.length, 1);
  });
});

test('同一观察的完全重放不新增序号，同时收到不一致内容时显示冲突', async t => {
  const f = await fixture(t);
  await f.tracking.recordObservation(f.ref, f.observation());
  const original = await f.tracking.snapshot();
  assert.equal((await f.tracking.recordObservation(f.ref, f.observation({ metrics: { likes: 0, plays: 12 } }))).accepted, false);
  await assert.rejects(f.tracking.recordObservation(f.ref, f.observation({ metrics: { plays: 10 } })), /同一回采时间/);
  await assert.rejects(f.tracking.recordObservation(f.ref, f.observation({ reviewState: 'pending' })), /同一回采时间/);
  assert.equal((await f.tracking.snapshot()).revision, original.revision);
});

test('浏览器清理警告与保存时的归属冲突同时保留', async t => {
  const f = await fixture(t);
  const cleanup = '清理阶段连接中断。';
  f.tracking.collectBatch = async ([target]) => {
    await f.automation.store.update(state => { state.items[0].platformWorkId = workId; });
    return [{ ref: target.ref, proposal: automaticProposal(target, f.observation()), error: cleanup, cleanupError: cleanup }];
  };
  const result = await f.tracking.checkNow(f.ref);
  assert.match(result.results[0].error, /清理阶段连接中断.*另一条提交/);
  assert.equal((await f.tracking.snapshot()).records.length, 0);
});

test('补写时校验草稿和指标的作品归属，冲突时整条保留，修复后可继续同步', async t => {
  const f = await fixture(t);
  await f.tracking.recordObservation(f.ref, f.observation());
  await f.workspace.update(state => { state.drafts[0].publishedUrl = 'https://douyin.com/video/999/'; });
  assert.match((await f.tracking.projectPending())[0].error, /草稿/);
  assert.equal((await f.workspace.read()).value.metrics.length, 0);
  await f.workspace.update(state => { state.drafts[0].publishedUrl = f.observation().url; });
  assert.equal((await f.tracking.projectPending())[0].applied, true);
  await f.tracking.recordObservation(f.ref, f.observation({ observedAt: f.at(60), metrics: { plays: 88 } }));
  const saved = (await f.workspace.read()).value;
  for (const patch of [{ publishedUrl: 'https://www.douyin.com/video/444' }, { draftId: 'another' }, { date: '2026-01-01' }]) {
    await f.workspace.update(state => { state.metrics[0] = { ...saved.metrics[0], ...patch }; });
    assert.match((await f.tracking.projectPending())[0].error, /冲突/);
    const state = (await f.workspace.read()).value;
    assert.equal(state.metrics[0].plays, 12);
    assert.equal(state.drafts[0].platformObservedAt, f.at(30));
  }
  await f.workspace.update(state => { state.metrics = saved.metrics; });
  assert.equal((await f.tracking.projectPending())[0].applied, true);
  assert.equal((await f.workspace.read()).value.metrics[0].plays, 88);
});

test('同一时刻回写只有已保存的审核和指标内容完全一致才确认成功', async t => {
  for (const variant of ['owner', 'draft', 'metric', 'evidence', 'time', 'different platform', 'notes']) await t.test(variant, async sub => {
    const f = await fixture(sub);
    await f.tracking.recordObservation(f.ref, f.observation());
    const acknowledge = f.tracking.acknowledge.bind(f.tracking);
    f.tracking.acknowledge = async () => {};
    await f.tracking.projectPending();
    f.tracking.acknowledge = acknowledge;
    const correct = (await f.workspace.read()).value, daily = (await f.dailyProduction.store.read()).value;
    if (variant === 'owner') await f.dailyProduction.store.update(state => { state.runs[0].platformReview.state = 'pending'; });
    await f.workspace.update(state => {
      state.metrics[0].reflection = '保留手动复盘';
      state.drafts[0].status = '已人工检查';
      if (variant === 'draft') state.drafts[0].platformReview.state = 'pending';
      if (variant === 'metric') state.metrics[0].plays = 100;
      if (variant === 'evidence') state.metrics[0].evidence.text = '另一份证据';
      if (variant === 'time') state.metrics[0].collectedAt = '日期未知';
      if (variant === 'different platform') state.drafts[0].platform = 'bilibili';
    });
    const before = await f.workspace.read();
    const outcome = (await new DouyinTracking(f.directory, f.options).projectPending())[0];
    assert.equal(outcome.applied, variant === 'notes');
    assert.equal((await f.workspace.read()).revision, before.revision);
    const record = (await f.tracking.snapshot()).records[0];
    assert.equal(record.projectedSequence, variant === 'notes' ? 1 : 0);
    if (variant !== 'notes') {
      assert.match(outcome.error, /同一回采时间|时间无效|草稿/);
      await f.dailyProduction.store.update(state => { state.runs[0] = daily.runs[0]; });
      await f.workspace.update(state => {
        Object.assign(state.metrics[0], correct.metrics[0]);
        state.drafts[0] = { ...correct.drafts[0], status: state.drafts[0].status };
      });
      assert.equal((await f.tracking.projectPending())[0].applied, true);
    }
    const final = (await f.workspace.read()).value;
    assert.equal(final.metrics[0].reflection, '保留手动复盘');
    assert.equal(final.drafts[0].status, '已人工检查');
    assert.equal(final.metrics[0].plays, 12);
    assert.equal(final.metrics.length, 1);
  });
});

test('工作区等待期间原审核结论被替换，不沿用相同的时间确认同步', async t => {
  const f = await fixture(t);
  await f.tracking.recordObservation(f.ref, f.observation());
  const update = f.workspace.update.bind(f.workspace);
  f.workspace.update = async change => {
    await f.dailyProduction.store.update(state => { state.runs[0].platformReview.state = 'pending'; });
    return update(change);
  };
  const [result] = await f.tracking.projectPending();
  assert.equal(result.applied, false);
  assert.match(result.error, /同一回采时间/);
  assert.equal((await f.workspace.read()).value.metrics.length, 0);
  assert.equal((await f.tracking.snapshot()).records[0].projectedSequence, 0);
});

test('rejected review retains submission protection and empty metrics create no false zero sample', async t => {
  const f = await fixture(t);
  await f.tracking.recordObservation(f.ref, f.observation({ reviewState: 'rejected', metrics: { plays: null } }));
  await f.tracking.projectPending();
  const daily = (await f.dailyProduction.store.read()).value;
  assert.equal(daily.runs[0].status, 'submitted');
  assert.equal(daily.runs[0].platformReview.state, 'rejected');
  assert.equal((await f.workspace.read()).value.metrics.length, 0);
  assert.equal((await f.tracking.snapshot()).records[0].samples.length, 0);
});

test('回采排期、观察和样本按实际日历与时区核实，坏记录不会覆盖前一版', async t => {
  const f = await fixture(t);
  await f.tracking.initialize();
  for (const observedAt of ['2024-02-30T10:00:00+08:00', '2025-02-29T00:00:00Z', '2024-12-01T24:00:00Z', '2025-01-01 14:00']) {
    await assert.rejects(f.tracking.recordObservation(f.ref, f.observation({ observedAt })), /时间/);
  }
  await f.tracking.recordObservation(f.ref, f.observation());
  const original = (await f.tracking.snapshot()).revision;
  for (const change of [
    state => { state.config.firstDay = '2026-02-29'; },
    state => { state.automaticRuns.push({ day: '2026-10-28', trigger: 'scheduler', status: 'running',
      scheduledAt: '2026-10-26T22:30:00Z', startedAt: '2026-10-26T22:31:00Z' }); },
    (_, record) => { record.observation.observedAt = f.at(-1); },
    (_, record, sample) => { sample.metricObservedAt.likes = f.at(-1); },
    (_, record, sample) => { sample.metricObservedAt.plays = f.at(31); },
    (_, record, sample) => { sample.observedAt = f.at(31); },
    (_, record, sample) => { sample.metrics.extra = 12; },
    (_, record, sample) => { sample.metrics.shares = null; },
    (_, record, sample) => { delete sample.metricObservedAt.plays; },
    (_, record, sample) => { sample.evidence.url = 'https://www.douyin.com/video/999'; },
    (_, record, sample) => { sample.evidence.text = ''; },
  ]) {
    await assert.rejects(f.tracking.store.update(state => change(state, state.records[0], state.records[0].samples[0])));
    assert.equal((await f.tracking.snapshot()).revision, original);
  }
  await f.tracking.store.update(state => { state.config.firstDay = '2028-02-29'; });
  assert.equal((await f.tracking.snapshot()).config.firstDay, '2028-02-29');
});

test('queue observations use the approved account and source draft without changing the approval', async t => {
  const f = await fixture(t);
  const before = (await f.automation.store.read()).value.items[0];
  await f.tracking.recordObservation(f.queueRef, f.observation({ reviewState: 'pending', metrics: { completion: 12.5 } }));
  assert.equal((await f.tracking.projectPending())[0].applied, true);
  const item = (await f.automation.store.read()).value.items[0];
  assert.deepEqual(item.approval, before.approval);
  assert.equal(item.status, 'submitted');
  assert.equal(item.platformReview.state, 'pending');
  const state = (await f.workspace.read()).value;
  assert.equal(state.metrics[0].draftId, before.sourceDraftId);
  assert.equal(state.metrics[0].mTitle, before.title);
  assert.equal(state.metrics[0].completion, 12.5);
  assert.equal(state.metrics[0].evidence.text, f.observation().evidence.text);
  assert.equal(Object.hasOwn(state.metrics[0], 'plays'), false);
  assert.equal(state.drafts.find(row => row.id === before.sourceDraftId).platformWorkId, workId);
});

test('newer observations win across tracker instances and stale deliveries do not add samples', async t => {
  const f = await fixture(t);
  const second = new DouyinTracking(f.directory, f.options);
  await Promise.all([
    f.tracking.recordObservation(f.ref, f.observation({ observedAt: f.at(30), reviewState: 'pending', metrics: { plays: 1 } })),
    second.recordObservation(f.ref, f.observation({ observedAt: f.at(50), metrics: { plays: 25 } }))
  ]);
  await Promise.all([f.tracking.projectPending(), second.projectPending()]);
  assert.equal((await f.tracking.recordObservation(f.ref, f.observation({ observedAt: f.at(40), metrics: { plays: 99 } }))).accepted, false);
  const metric = (await f.workspace.read()).value.metrics[0];
  assert.equal(metric.plays, 25);
  assert.equal((await f.workspace.read()).value.metrics.length, 1);
  assert.equal((await f.dailyProduction.store.read()).value.runs[0].platformReview.state, 'published');
});

test('a manual result changed during inspection is preserved and the observation remains recoverable', async t => {
  const f = await fixture(t), entered = deferred(), resume = deferred();
  await f.tracking.recordObservation(f.ref, f.observation({ observedAt: f.at(20) }));
  f.tracking.inspect = async target => {
    assert.equal(target.ref, f.ref);
    entered.resolve(); await resume.promise;
    return f.observation();
  };
  const running = f.tracking.checkNow(f.ref);
  await entered.promise;
  await f.dailyProduction.store.update(state => {
    Object.assign(state.runs[0], { status: 'failed', reconciledAt: f.at(35), reconciledResult: 'not-published' });
  });
  resume.resolve();
  const result = await running;
  assert.equal(result.projections[0].applied, false);
  assert.match(result.projections[0].error, /人工核实/);
  assert.equal((await f.dailyProduction.store.read()).value.runs[0].status, 'failed');
  assert.equal((await f.workspace.read()).value.metrics.length, 0);
  const record = (await f.tracking.snapshot()).records[0];
  assert.equal(record.observation.evidence.text, f.observation().evidence.text);
  assert.equal(record.projectedSequence, 0);
  const release = await f.automation.lease();
  await release();
});

test('workspace failure replays after restart without duplicating metrics or changing publish eligibility', async t => {
  const f = await fixture(t);
  await f.tracking.recordObservation(f.ref, f.observation());
  const realWorkspace = f.tracking.workspace;
  f.tracking.workspace = { update: async () => { throw new Error('模拟磁盘写入失败'); } };
  const result = await f.tracking.projectPending();
  assert.equal(result[0].applied, false);
  assert.equal((await f.dailyProduction.store.read()).value.runs[0].status, 'submitted');
  const restarted = new DouyinTracking(f.directory, { ...f.options, workspace: realWorkspace });
  assert.equal((await restarted.projectPending())[0].applied, true);
  await restarted.projectPending();
  const record = (await restarted.snapshot()).records[0];
  assert.equal(record.sequence, record.projectedSequence);
  assert.equal(record.projectionError, '');
  assert.equal((await f.workspace.read()).value.metrics.length, 1);
});

test('本地补写跨每日和队列两份回执只确认一次，重放不开浏览器、不认领排期', async t => {
  const f = await fixture(t);
  await f.tracking.initialize();
  await f.tracking.recordObservation(f.ref, f.observation());
  const other = '7584000000000000002';
  await f.tracking.recordObservation(f.queueRef, f.observation({ workId: other, url: 'https://www.douyin.com/video/' + other }));
  const before = await f.tracking.snapshot();
  const tracking = new DouyinTracking(f.directory, { ...f.options, collectBatch: assert.fail, inspect: assert.fail, discover: assert.fail });
  f.automation.publisher.windows.acquire = assert.fail;
  const acknowledge = tracking.store.update.bind(tracking.store);
  let writes = 0;
  tracking.store.update = (...args) => { writes++; return acknowledge(...args); };
  const result = await tracking.syncSaved(before.revision);
  assert.deepEqual(result.projections.map(row => row.applied), [true, true]);
  assert.equal(writes, 1);
  const after = await tracking.snapshot();
  assert.deepEqual(after.automaticRuns, before.automaticRuns);
  assert.deepEqual(after.config, before.config);
  assert.equal((await f.automation.store.read()).value.items[0].status, 'submitted');
  assert.equal((await f.dailyProduction.store.read()).value.runs[0].status, 'submitted');
  await assert.rejects(tracking.syncSaved(before.revision), { status: 409 });
  assert.deepEqual((await tracking.syncSaved(after.revision)).projections, []);
  assert.equal(writes, 1);
  assert.equal((await f.workspace.read()).value.metrics.length, 2);
});

test('写入工作区后确认回执中断，下次本地检查自动补齐且指标不重复', async t => {
  const f = await fixture(t);
  await f.tracking.initialize();
  await f.tracking.recordObservation(f.ref, f.observation());
  f.tracking.store.update = async () => { throw new Error('模拟保存确认时断电'); };
  await assert.rejects(f.tracking.projectPending(), /断电/);
  const written = await f.workspace.read();
  assert.equal(written.value.metrics.length, 1);
  const tracking = new DouyinTracking(f.directory, { ...f.options, collectBatch: assert.fail });
  f.automation.publisher.windows.acquire = assert.fail;
  await tracking.tick();
  await tracking.tick();
  const recovered = await tracking.snapshot();
  assert.equal(recovered.records[0].projectedSequence, recovered.records[0].sequence);
  assert.deepEqual(recovered.automaticRuns, []);
  assert.equal((await f.workspace.read()).revision, written.revision);
});

test('禁用时不自动补写，手动同步不打开浏览器，并发请求被拒绝', async t => {
  const f = await fixture(t), entered = deferred(), resume = deferred();
  await f.tracking.initialize();
  await f.tracking.configure({ enabled: false, dailyTime: '06:30' }, (await f.tracking.snapshot()).revision);
  await f.tracking.recordObservation(f.ref, f.observation());
  const before = await f.tracking.snapshot();
  await f.tracking.tick();
  assert.equal((await f.workspace.read()).value.metrics.length, 0);
  f.automation.publisher.windows.acquire = assert.fail;
  f.tracking.workspace = { update: async change => { entered.resolve(); await resume.promise; return f.workspace.update(change); } };
  const first = f.tracking.syncSaved(before.revision);
  await entered.promise;
  try { await assert.rejects(f.tracking.syncSaved(before.revision), { status: 503 }); }
  finally { resume.resolve(); }
  assert.equal((await first).projections[0].applied, true);
  assert.equal((await f.workspace.read()).value.metrics.length, 1);
  assert.equal((await f.tracking.snapshot()).config.enabled, false);
});

test('同进程短暂丢失最后一次写入后只补确认，不再写工作区或开窗', async t => {
  const f = await fixture(t);
  await f.tracking.initialize();
  await f.tracking.recordObservation(f.ref, f.observation());
  f.automation.publisher.windows.acquire = assert.fail;
  const acknowledge = f.tracking.store.update.bind(f.tracking.store);
  const update = f.workspace.update.bind(f.workspace);
  const owner = f.dailyProduction.store.update.bind(f.dailyProduction.store);
  let workspaceWrites = 0, ownerWrites = 0, receipts = 0;
  f.workspace.update = async (...args) => { workspaceWrites++; return update(...args); };
  f.dailyProduction.store.update = async (...args) => { ownerWrites++; return owner(...args); };
  f.tracking.store.update = async (...args) => {
    if (++receipts === 1) throw new Error('回执磁盘忙');
    return acknowledge(...args);
  };
  await assert.rejects(f.tracking.tick(), /磁盘忙/);
  const before = await f.tracking.snapshot();
  assert.equal(before.records[0].projectedSequence, 0);
  assert.deepEqual(before.scheduler.confirmations, { count: 1, manual: 1, nextEligibleAt: '' });
  assert.equal((await f.tracking.tick()).projections[0].applied, true);
  await f.tracking.tick();
  const after = await f.tracking.snapshot();
  assert.equal(after.records[0].projectedSequence, 1);
  assert.equal(after.scheduler.confirmations, undefined);
  assert.deepEqual(after.automaticRuns, []);
  assert.equal(f.tracking.syncAttempts.size, 0);
  assert.deepEqual({ ownerWrites, workspaceWrites, receipts }, { ownerWrites: 1, workspaceWrites: 1, receipts: 2 });
});

test('后台同步确认只展示有效的同一版回执，其他进程补写后不残留告警', async t => {
  const f = await fixture(t);
  let time = Date.parse(f.at(90));
  f.tracking.now = () => time;
  f.tracking.collectBatch = assert.fail;
  f.tracking.intervalMs = 600_000;
  await f.tracking.start();
  t.after(() => f.tracking.stop());
  await f.tracking.recordObservation(f.ref, f.observation());
  f.tracking.error = '上次浏览器问题';
  f.tracking.store.update = async () => { throw new Error('确认写盘失败'); };
  await assert.rejects(f.tracking.tick(), /确认写盘失败/);
  await assert.rejects(f.tracking.tick(), /确认写盘失败/);
  const view = (await f.tracking.snapshot()).scheduler;
  assert.deepEqual(view.confirmations, { count: 1, manual: 0, nextEligibleAt: new Date(time + 60000).toISOString() });
  assert.equal(view.error, '上次浏览器问题');
  const other = new DouyinTracking(f.directory, f.options);
  await other.syncSaved((await other.snapshot()).revision);
  const after = (await f.tracking.snapshot()).scheduler;
  assert.equal(after.confirmations, undefined);
  assert.equal(after.error, '上次浏览器问题');
});

test('最后写入已落盘时核实回执，后续检查不重复补写', async t => {
  const f = await fixture(t);
  await f.tracking.initialize();
  await f.tracking.recordObservation(f.ref, f.observation());
  const acknowledge = f.tracking.store.update.bind(f.tracking.store);
  let calls = 0;
  f.tracking.store.update = async (...args) => {
    calls++;
    await acknowledge(...args);
    throw new Error('重命名后确认丢失');
  };
  assert.equal((await f.tracking.tick()).projections[0].applied, true);
  await f.tracking.tick();
  assert.equal(calls, 1);
  assert.equal(f.tracking.syncAttempts.size, 0);
});

test('等待补确认时原提交结论变化或指标发生冲突，不能沿用旧成功结果', async t => {
  for (const source of ['owner', 'workspace']) await t.test(source, async sub => {
    const f = await fixture(sub);
    await f.tracking.initialize();
    await f.tracking.recordObservation(f.ref, f.observation());
    const acknowledge = f.tracking.store.update.bind(f.tracking.store);
    f.tracking.store.update = async () => { throw new Error('写入中断'); };
    await assert.rejects(f.tracking.tick(), /写入中断/);
    f.tracking.store.update = acknowledge;
    if (source === 'owner') await f.dailyProduction.store.update(state => { state.runs[0].status = 'failed'; });
    else await f.workspace.update(state => { state.metrics[0].source = 'manual'; });
    const { projections } = await f.tracking.tick();
    assert.equal(projections[0].applied, false);
    assert.match(projections[0].error, /冲突|核实/);
    assert.equal((await f.tracking.snapshot()).records[0].projectedSequence, 0);
    assert.equal(await f.tracking.tick(), undefined);
  });
});

test('连续写盘故障限次退避，显式同步和新观察均可恢复', async t => {
  for (const recovery of ['manual', 'new observation']) await t.test(recovery, async sub => {
    const f = await fixture(sub);
    let time = Date.parse(f.at(90)), calls = 0;
    f.tracking.now = () => time;
    await f.tracking.initialize();
    await f.tracking.recordObservation(f.ref, f.observation());
    f.automation.publisher.windows.acquire = assert.fail;
    const acknowledge = f.tracking.store.update.bind(f.tracking.store);
    f.tracking.store.update = async () => { calls++; throw new Error('回执无法落盘'); };
    for (const elapsed of [0, 0, 60000, 300000]) {
      time += elapsed;
      await assert.rejects(f.tracking.tick(), /无法落盘/);
    }
    time += 600000;
    for (let i = 0; i < 5; i++) await f.tracking.tick();
    assert.equal(calls, 4);
    f.tracking.store.update = acknowledge;
    if (recovery === 'manual') await f.tracking.syncSaved((await f.tracking.snapshot()).revision);
    else {
      await f.tracking.recordObservation(f.ref, f.observation({ observedAt: f.at(50), metrics: { plays: 88 } }));
      await f.tracking.tick();
    }
    const record = (await f.tracking.snapshot()).records[0];
    assert.equal(record.sequence, record.projectedSequence);
    assert.equal((await f.workspace.read()).value.metrics[0].plays, recovery === 'manual' ? 12 : 88);
  });
});

test('未解决的工作区冲突不会轮轮重写，手动修复后可以重新同步', async t => {
  const f = await fixture(t);
  await f.tracking.initialize();
  await f.tracking.recordObservation(f.ref, f.observation());
  let calls = 0;
  f.tracking.workspace = { update: async () => { calls++; throw '工作区暂不可用'; } };
  await f.tracking.tick();
  await f.tracking.tick();
  const blocked = await f.tracking.snapshot();
  assert.match(blocked.records[0].projectionError, /暂不可用/);
  assert.equal(blocked.records[0].projectedSequence, 0);
  assert.equal(calls, 1);
  f.tracking.workspace = f.workspace;
  const result = await f.tracking.syncSaved(blocked.revision);
  assert.equal(result.projections[0].applied, true);
  assert.equal((await f.tracking.snapshot()).records[0].projectionError, '');
});

test('回采原观察、提交账本或工作区改名后确认丢失，只读核实已写结果，无重复收取', async t => {
  for (const source of ['tracking', 'owner', 'workspace', 'owner-read-lock']) await t.test(source, async sub => {
    const f = await fixture(sub);
    await f.tracking.initialize();
    const targetStore = source === 'tracking' ? f.tracking.store : source === 'workspace' ? f.workspace : f.dailyProduction.store;
    let interrupted = 0, batches = 0;
    const method = source === 'owner-read-lock' ? 'update' : 'atomicWrite';
    const write = targetStore[method].bind(targetStore);
    targetStore[method] = async (...args) => {
      const result = await write(...args);
      if (!interrupted && (method === 'update' || args[0] === targetStore.path)) {
        interrupted++;
        throw new Error('已落盘但未收到确认');
      }
      return result;
    };
    f.tracking.collectBatch = async ([target]) => {
      batches++;
      return [{ ref: target.ref, proposal: automaticProposal(target, f.observation()) }];
    };
    const result = await f.tracking.checkNow(f.ref);
    assert.equal(interrupted, 1);
    assert.equal(result.results[0].error, undefined);
    assert.equal(result.results[0].accepted, true);
    assert.equal(result.projections[0]?.error, '');
    assert.equal(result.projections[0].applied, true);
    const after = await f.tracking.snapshot();
    assert.equal(after.records[0].sequence, 1);
    assert.equal(after.records[0].projectedSequence, 1);
    assert.equal((await f.workspace.read()).value.metrics.length, 1);
    assert.equal(batches, 1);
  });
});

test('相同序号被换成另一份观察，或在真正写入前失败，不能虚报确认成功', async t => {
  for (const source of ['changed', 'before', 'lease']) await t.test(source, async sub => {
    const f = await fixture(sub);
    await f.tracking.initialize();
    const store = f.tracking.store;
    const target = (await f.tracking.targets()).find(row => row.ref === f.ref);
    const atomic = store.atomicWrite.bind(store);
    let calls = 0, verified = 0;
    store.atomicWrite = async (path, raw, verify) => {
      if (path !== store.path) return atomic(path, raw, verify);
      calls++;
      if (source === 'changed') {
        const changed = JSON.parse(raw);
        changed.records[0].observation.evidence.text = '同一条作品的另一份观察';
        await atomic(path, JSON.stringify(changed, null, 2), verify);
      } else if (source === 'lease') await atomic(path, raw, verify);
      throw new Error('写入确认中断');
    };
    const verify = async () => { if (++verified > 1 && source === 'lease') throw new Error('执行权丢失'); };
    await assert.rejects(f.tracking.recordVerifiedObservation(target, f.observation(), undefined, verify),
      source === 'lease' ? /执行权丢失/ : /写入确认中断/);
    assert.equal(calls, 1);
    assert.equal((await f.workspace.read()).value.metrics.length, 0);
    assert.equal((await f.tracking.snapshot()).records.length, source === 'before' ? 0 : 1);
  });
});

test('集中回采在清理阶段断线时保留已经核实的观察，后续目标不算成功', async t => {
  const f = await fixture(t);
  await f.tracking.initialize();
  const cleanup = '集中回采标签页清理失败。';
  f.tracking.collectBatch = async targets => targets.map(target => target.ref === f.ref
    ? { ref: target.ref, proposal: automaticProposal(target, f.observation()), error: cleanup, cleanupError: cleanup }
    : { ref: target.ref, error: '集中回采会话清理失败，剩余作品本轮未检查。' });
  const result = await f.tracking.checkNow();
  const first = result.results.find(row => row.ref === f.ref), second = result.results.find(row => row.ref === f.queueRef);
  assert.equal(first.accepted, true); assert.equal(first.error, cleanup);
  assert.match(second.error, /未检查/); assert.equal(second.accepted, undefined);
  assert.deepEqual(result.projections.map(row => row.ref), [f.ref]);
  assert.equal((await f.workspace.read()).value.metrics.length, 1);
  const saved = await f.tracking.snapshot();
  assert.equal(saved.records[0].projectedSequence, 1);
  assert.match(saved.scheduler.error, /清理失败/);
});

test('同批重复的提交编号和超出本机调度时钟的观察均被拒绝', async t => {
  const f = await fixture(t);
  f.tracking.now = () => Date.parse(f.at(50));
  const target = (await f.tracking.targets()).find(row => row.ref === f.ref);
  const sample = { target, observation: f.observation() };
  await assert.rejects(f.tracking.recordVerifiedBatch([sample, sample], () => {}), /重复/);
  await assert.rejects(f.tracking.recordObservation(f.ref, f.observation({ observedAt: f.at(351) })), /未来/);
  assert.equal((await f.tracking.snapshot()).records.length, 0);
  assert.equal((await f.tracking.recordObservation(f.ref, f.observation({ observedAt: f.at(350) }))).accepted, true);
});

test('整批 32 条观察按账本写入，顺序无关，错误归属与重复认领逐条拦截', async t => {
  const f = await fixture(t);
  await f.tracking.initialize();
  await f.automation.store.update(state => { state.items = []; });
  await f.dailyProduction.store.update(state => {
    const source = state.runs[0];
    for (let i = 1; i < 32; i++) state.runs.push({ ...source, id: randomUUID(), draftId: '', title: '样本 ' + i });
  });
  const counters = {};
  for (const [name, store] of Object.entries({ daily: f.dailyProduction.store, workspace: f.workspace, tracking: f.tracking.store })) {
    const write = store.atomicWrite.bind(store);
    counters[name] = 0;
    store.atomicWrite = async (...args) => { if (args[0] === store.path) counters[name]++; return write(...args); };
  }
  let batches = 0;
  f.tracking.collectBatch = async targets => {
    batches++;
    assert.equal(targets.length, 32);
    return targets.map((target, i) => {
      const id = String(10000 + (i === 3 ? 2 : i));
      const observation = f.observation({ workId: id, url: 'https://www.douyin.com/video/' + id, metrics: { plays: i, likes: 0 } });
      if (i === 5) observation.accountId = 'wrong-account';
      if (i === 7) observation.metrics.likes = -1;
      return { ref: target.ref, proposal: automaticProposal(target, observation) };
    }).reverse();
  };
  const result = await f.tracking.checkNow();
  assert.equal(batches, 1);
  assert.deepEqual(counters, { daily: 1, workspace: 1, tracking: 2 });
  assert.equal(result.results.length, 32);
  assert.equal(result.results.filter(row => row.accepted).length, 29);
  assert.match(result.results[3].error, /另一条提交记录/);
  assert.match(result.results[5].error, /账号/);
  assert.match(result.results[7].error, /指标/);
  assert.equal(result.projections.length, 29);
  assert.ok(result.projections.every(row => row.applied));
  const workspace = (await f.workspace.read()).value;
  assert.equal(workspace.metrics.length, 29);
  assert.equal(workspace.metrics.reduce((sum, row) => sum + row.plays, 0), 481);
  const records = (await f.tracking.snapshot()).records;
  assert.equal(records.length, 29);
  assert.ok(records.every(record => record.sequence === 1 && record.projectedSequence === 1));
});

test('部分同步成功后只补写有新观察的作品，历史冲突可单独手动恢复', async t => {
  const f = await fixture(t);
  await f.tracking.initialize();
  await f.tracking.recordObservation(f.ref, f.observation());
  const other = '7584000000000000002';
  await f.tracking.recordObservation(f.queueRef, f.observation({ workId: other, url: 'https://www.douyin.com/video/' + other }));
  const blockedId = (await f.tracking.snapshot()).records[1].samples[0].id;
  await f.workspace.update(state => { state.metrics.push({ id: blockedId, source: 'manual' }); });
  const update = f.workspace.update.bind(f.workspace);
  const queueUpdate = f.automation.store.update.bind(f.automation.store);
  let workspaceWrites = 0, queueWrites = 0;
  f.workspace.update = async (...args) => { workspaceWrites++; return update(...args); };
  f.automation.store.update = async (...args) => {
    const before = await f.automation.store.read();
    const saved = await queueUpdate(...args);
    if (saved.revision !== before.revision) queueWrites++;
    return saved;
  };
  f.automation.publisher.windows.acquire = assert.fail;
  await f.tracking.tick();
  assert.equal(workspaceWrites, 1); assert.equal(queueWrites, 1);
  const saved = await f.tracking.snapshot();
  assert.ok(saved.records[0].projectedSequence > 0);
  assert.match(saved.records[1].projectionError, /效果记录编号.*冲突/);
  assert.equal((await f.workspace.read()).value.drafts[1].platformWorkId, undefined);
  await f.tracking.tick();
  assert.equal(workspaceWrites, 1);
  assert.equal((await f.tracking.snapshot()).revision, saved.revision);
  await f.tracking.recordObservation(f.ref, f.observation({ observedAt: f.at(40), metrics: { plays: 16 } }));
  const projected = await f.tracking.tick(); await f.tracking.tick();
  assert.deepEqual(projected.projections.map(row => row.ref), [f.ref]);
  assert.equal(workspaceWrites, 2); assert.equal(queueWrites, 1);
  await update(state => { state.metrics = state.metrics.filter(row => row.id !== blockedId); });
  const synced = await f.tracking.syncSaved((await f.tracking.snapshot()).revision);
  assert.deepEqual(synced.projections.map(row => row.ref), [f.queueRef]);
  const metrics = (await f.workspace.read()).value.metrics;
  assert.equal(metrics.length, 2); assert.equal(metrics.find(row => row.sourceTarget === f.ref).plays, 16);
  assert.equal(f.tracking.syncAttempts.size, 0);
});

test('工作区写锁等待期间人工结论改变，只跳过受影响作品，其他作品可完成同步', async t => {
  const f = await fixture(t), other = '7584000000000000002';
  await f.tracking.recordObservation(f.ref, f.observation());
  await f.tracking.recordObservation(f.queueRef, f.observation({ workId: other, url: 'https://www.douyin.com/video/' + other }));
  const update = f.workspace.update.bind(f.workspace);
  let writes = 0;
  f.workspace.update = async change => {
    writes++;
    await f.dailyProduction.store.update(state => { state.runs[0].status = 'failed'; });
    return update(change);
  };
  const result = await f.tracking.projectPending();
  assert.equal(writes, 1); assert.equal(result[0].applied, false); assert.match(result[0].error, /人工核实/);
  assert.equal(result[1].applied, true);
  const state = (await f.workspace.read()).value;
  assert.deepEqual(state.metrics.map(row => row.platformWorkId), [other]);
  assert.equal(state.drafts[0].platformWorkId, undefined);
  assert.equal(state.drafts[1].platformWorkId, other);
});

test('人工绑定或已绑定作品查询期间提交归属变化，保留原回执并拒绝过时结果', async t => {
  for (const manual of [true, false]) await t.test(manual ? '人工绑定' : '已有绑定', async sub => {
    const f = await fixture(sub);
    const change = () => f.dailyProduction.store.update(state => { state.runs[0].status = 'failed'; });
    if (manual) {
      const discover = async target => { await change(); return automaticProposal(target, f.observation()); };
      await assert.rejects(f.tracking.bind(f.ref, f.observation().url, { discover }), /检查期间已变化/);
      assert.deepEqual((await f.tracking.snapshot()).records, []);
    } else {
      await f.tracking.recordObservation(f.ref, f.observation());
      await f.tracking.projectPending();
      const before = await f.tracking.snapshot();
      f.tracking.inspect = async () => { await change(); return f.observation({ observedAt: f.at(90), metrics: { plays: 55 } }); };
      const result = await f.tracking.checkNow(f.ref);
      assert.match(result.results[0].error, /检查期间已变化/);
      assert.equal((await f.tracking.snapshot()).revision, before.revision);
      assert.equal((await f.workspace.read()).value.metrics[0].plays, 12);
    }
  });
});

test('acknowledging an older projection leaves a concurrent new observation pending', async t => {
  const f = await fixture(t), entered = deferred(), resume = deferred();
  await f.tracking.recordObservation(f.ref, f.observation());
  const realWorkspace = f.tracking.workspace;
  f.tracking.workspace = { update: async callback => { entered.resolve(); await resume.promise; return realWorkspace.update(callback); } };
  const running = f.tracking.projectPending();
  await entered.promise;
  const second = new DouyinTracking(f.directory, f.options);
  await second.recordObservation(f.ref, f.observation({ observedAt: f.at(50), metrics: { plays: 30 } }));
  resume.resolve();
  await running;
  const pending = (await second.snapshot()).records[0];
  assert.equal(pending.sequence, 2);
  assert.equal(pending.projectedSequence, 0);
  assert.equal((await second.projectPending())[0].applied, true);
  assert.equal((await f.workspace.read()).value.metrics[0].plays, 30);
});

test('projection writes independent evidence fields without overwriting a manual draft status', async t => {
  const f = await fixture(t);
  await f.tracking.recordObservation(f.ref, f.observation());
  const realWorkspace = f.tracking.workspace;
  f.tracking.workspace = {
    update: async callback => {
      await realWorkspace.update(state => { state.drafts[0].status = '人工核实未发布'; state.drafts[0].publishedUrl = ''; });
      return realWorkspace.update(callback);
    }
  };
  await f.tracking.projectPending();
  const draft = (await f.workspace.read()).value.drafts[0];
  assert.equal(draft.status, '人工核实未发布');
  assert.equal(draft.publishedUrl, '');
  assert.equal(draft.platformReview.state, 'published');
});

test('explicit binding remains available when discovery lacks proof for automatic linking', async t => {
  const f = await fixture(t), inspected = [];
  f.tracking.inspect = async target => { inspected.push(target.ref); return f.observation({ observedAt: f.at(50) }); };
  f.tracking.discover = async target => {
    assert.equal(target.ref, f.ref);
    return { requiresExplicitBinding: true, candidate: f.observation() };
  };
  const before = await f.tracking.checkNow(f.ref);
  assert.deepEqual(inspected, []);
  assert.match(before.results[0].error, /身份凭据不足/);
  await assert.rejects(f.tracking.bind(f.ref, 'https://www.douyin.com/video/999'), /未能唯一核实/);
  assert.equal((await f.tracking.snapshot()).records.length, 0);
  const bound = await f.tracking.bind(f.ref, f.observation().url);
  assert.equal(bound.projections[0].applied, true);
  assert.equal((await f.tracking.snapshot()).records[0].binding.source, 'manual');
  await f.tracking.checkNow(f.ref);
  assert.deepEqual(inspected, [f.ref]);
  assert.equal((await f.workspace.read()).value.metrics.length, 1);
  await assert.rejects(f.tracking.bind(f.ref, 'https://www.douyin.com/video/999'), /已经绑定/);
  const release = await f.automation.lease();
  await release();
});

test('automatic checks discover confirmed submissions, project immediately, and resume bound sampling after restart', async t => {
  const f = await fixture(t), discovered = [], inspected = [];
  await f.automation.store.update(state => {
    state.items[0].status = 'published';
    state.items[0].caption = '队列完整文案';
    state.items[0].approval.caption = '队列完整文案';
  });
  const queueWorkId = '7584000000000000002';
  const observe = (target, at = 30) => f.observation({
    workId: target.ref === f.ref ? workId : queueWorkId,
    url: `https://www.douyin.com/video/${target.ref === f.ref ? workId : queueWorkId}`,
    observedAt: f.at(at),
  });
  f.tracking.inspect = async () => { throw new Error('Unbound records must use discovery'); };
  f.tracking.discover = async target => { discovered.push(target.ref); return automaticProposal(target, observe(target)); };
  const first = await f.tracking.checkNow();
  assert.deepEqual(discovered.sort(), [f.ref, f.queueRef].sort());
  assert.ok(first.results.every(row => row.accepted && row.automaticallyBound));
  assert.ok(first.projections.every(row => row.applied));
  const initial = await f.tracking.snapshot();
  assert.ok(initial.records.every(row => row.binding.source === 'automatic' && row.sequence === row.projectedSequence));
  assert.equal((await f.workspace.read()).value.metrics.length, 2);
  assert.equal((await f.dailyProduction.store.read()).value.runs[0].status, 'submitted');
  assert.equal((await f.automation.store.read()).value.items[0].status, 'published');

  const restarted = new DouyinTracking(f.directory, { ...f.options,
    inspect: async target => { inspected.push(target.ref); return observe(target, 50); },
    discover: async () => { throw new Error('Bound records must not be discovered again'); },
  });
  const second = await restarted.checkNow();
  assert.deepEqual(inspected.sort(), [f.ref, f.queueRef].sort());
  assert.ok(second.results.every(row => row.accepted && !row.automaticallyBound));
  const resumed = await restarted.snapshot();
  for (const record of resumed.records) {
    assert.equal(record.sequence, 2);
    assert.equal(record.projectedSequence, 2);
    assert.deepEqual(record.binding, initial.records.find(row => row.target.ref === record.target.ref).binding);
  }
  assert.equal((await f.workspace.read()).value.metrics.length, 2);
});

test('automatic first binding requires complete matching content, account, time, identity and DOM evidence', async t => {
  const f = await fixture(t);
  f.tracking.inspect = async () => { throw new Error('Unexpected inspection'); };
  const malformed = [
    { kind: 'untrusted' }, { accountId: 'other' }, { workId: '999' }, { targetRef: f.queueRef },
    { browserId: 'other-browser' }, { assetSha256: 'c'.repeat(64) }, { submittedAt: f.at(1) },
    { cardTitle: '测试资讯' }, { previewTitle: '测试资讯' }, { cardTime: f.at(-61) },
    { cardTime: f.at(901) }, { cardMatches: 2 }, { profileMatches: 2 }, { stableSamples: 2 },
    { previewUrl: 'https://www.douyin.com/video/999' }, { profileUrl: 'https://www.douyin.com/user/other' },
    { previewUrl: `https://www.douyin.com/video/${workId}?modal_id=999` },
    { profileUrl: 'https://www.douyin.com/user/self?modal_id=999' },
    { profileUrl: `https://www.douyin.com/user/self?modal_id=${workId}&modal_id=${workId}` },
  ];
  for (const patch of malformed) {
    f.tracking.discover = async target => automaticProposal(target, f.observation(), patch);
    const result = await f.tracking.checkNow(f.ref);
    assert.ok(result.results[0].error, JSON.stringify(patch));
    assert.equal((await f.tracking.snapshot()).records.length, 0);
  }
  for (const tamper of [proposal => { delete proposal.bindingProof; }, proposal => { proposal.candidate.evidence.text = '{}'; }]) {
    f.tracking.discover = async target => { const proposal = automaticProposal(target, f.observation()); tamper(proposal); return proposal; };
    assert.ok((await f.tracking.checkNow(f.ref)).results[0].error);
    assert.equal((await f.tracking.snapshot()).records.length, 0);
  }
  assert.equal((await f.workspace.read()).value.metrics.length, 0);
});

test('uncertain, preview and missing submission credentials never enter automatic discovery', async t => {
  const f = await fixture(t), discovered = [];
  await f.dailyProduction.store.update(state => {
    const source = state.runs[0];
    source.status = 'uncertain';
    state.runs.push({ ...source, id: randomUUID(), status: 'submitted', previewOnly: true });
    state.runs.push({ ...source, id: randomUUID(), status: 'submitted', submitStartedAt: '' });
    state.runs.push({ ...source, id: randomUUID(), status: 'submitted', sha256: '' });
  });
  await f.automation.store.update(state => { state.items[0].status = 'uncertain'; });
  f.tracking.inspect = async () => { throw new Error('Unexpected inspection'); };
  f.tracking.discover = async target => { discovered.push(target.ref); return automaticProposal(target, f.observation()); };
  assert.deepEqual((await f.tracking.checkNow()).results, []);
  assert.match((await f.tracking.checkNow(f.ref)).results[0].error, /提交结果不确定/);
  assert.deepEqual(discovered, []);
  assert.equal((await f.tracking.snapshot()).records.length, 0);
  // Explicit recovery remains allowed for an uncertain submission.
  await f.tracking.bind(f.ref, f.observation().url);
  assert.equal((await f.tracking.snapshot()).records[0].binding.source, 'manual');
  assert.equal((await f.dailyProduction.store.read()).value.runs[0].status, 'uncertain');
});

test('automatic binding keeps cross-target duplicate protection and does not accept title-only posts', async t => {
  const f = await fixture(t);
  f.tracking.inspect = async () => { throw new Error('Unexpected inspection'); };
  f.tracking.discover = async target => automaticProposal(target, f.observation());
  const titleOnly = await f.tracking.checkNow(f.queueRef);
  assert.match(titleOnly.results[0].error, /身份凭据不足/);
  assert.equal((await f.tracking.snapshot()).records.length, 0);
  await f.automation.store.update(state => {
    state.items[0].caption = '队列完整文案'; state.items[0].approval.caption = '队列完整文案';
  });
  const result = await f.tracking.checkNow();
  assert.equal(result.results.find(row => row.ref === f.ref).automaticallyBound, true);
  assert.match(result.results.find(row => row.ref === f.queueRef).error, /另一条提交记录/);
  assert.equal((await f.tracking.snapshot()).records.length, 1);
  assert.equal((await f.workspace.read()).value.metrics.length, 1);
});

test('unavailable discovery keeps the target unbound and a changed submission cannot acquire an automatic binding', async t => {
  const f = await fixture(t), entered = deferred(), resume = deferred();
  f.tracking.inspect = async () => { throw new Error('Unexpected inspection'); };
  f.tracking.discover = async () => null;
  const unavailable = await f.tracking.checkNow(f.ref);
  assert.equal(unavailable.results[0].unresolved, true);
  assert.match(unavailable.results[0].error, /尚未自动绑定/);
  assert.equal((await f.tracking.snapshot()).records.length, 0);
  f.tracking.discover = async target => { entered.resolve(); await resume.promise; return automaticProposal(target, f.observation()); };
  const running = f.tracking.checkNow(f.ref);
  await entered.promise;
  await f.dailyProduction.store.update(state => { state.runs[0].status = 'uncertain'; });
  resume.resolve();
  const changed = await running;
  assert.match(changed.results[0].error, /检查期间已变化/);
  assert.equal((await f.tracking.snapshot()).records.length, 0);
  assert.equal((await f.workspace.read()).value.metrics.length, 0);
});

test('unresolved checks visibly report stale data and preserve the last verified observation', async t => {
  const f = await fixture(t);
  await f.tracking.recordObservation(f.ref, f.observation());
  await f.tracking.projectPending();
  const previousRecord = (await f.tracking.snapshot()).records[0];
  const previousWorkspace = (await f.workspace.read()).value;
  f.tracking.inspect = async () => null;

  const result = await f.tracking.checkNow(f.ref);
  assert.equal(result.results[0].accepted, false);
  assert.equal(result.results[0].unresolved, true);
  assert.match(result.results[0].error, /未采到.*保留上次数据/);
  const snapshot = await f.tracking.snapshot();
  assert.match(snapshot.scheduler.error, /未采到.*保留上次数据/);
  assert.deepEqual(snapshot.records[0], previousRecord);
  assert.deepEqual((await f.workspace.read()).value, previousWorkspace);

  f.tracking.inspect = async () => f.observation({ observedAt: f.at(50), metrics: { plays: 25 } });
  assert.equal((await f.tracking.checkNow(f.ref)).results[0].accepted, true);
  assert.equal((await f.tracking.snapshot()).scheduler.error, '');
  assert.equal((await f.workspace.read()).value.metrics[0].plays, 25);
});
