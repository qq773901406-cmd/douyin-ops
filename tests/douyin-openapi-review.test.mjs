import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { AutomationService } from '../server/automation-service.mjs';
import { reviewSubmission } from '../server/douyin-openapi-review.mjs';
import { defaultAutomation, normalizeAutomation } from '../shared/automation-model.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';

test('public receipt uses a canonical link only with an actual video identifier', async t => {
  const f = fixture(t);
  await f.review(5);
  assert.equal((await f.read()).items[0].publishedUrl, 'https://www.douyin.com/video/' + platformWorkId);
  const g = fixture(t);
  g.query = async () => ({ itemId, videoStatus: 5 });
  await g.review(5);
  assert.equal((await g.read()).items[0].publishedUrl, undefined);
});

test('another receipt with a canonicalized video link blocks automatic or manual duplicate assignment', async t => {
  const f = fixture(t);
  const url = 'https://douyin.com/video/' + platformWorkId + '/?from=share';
  f.initial.items.push({ ...submission(), status: 'published', publishedUrl: url, evidence: { kind: 'douyin-openapi', itemId: '@other' } });
  await f.review(5);
  const { value, revision } = await f.service.store.read();
  const [item] = value.items;
  assert.equal(item.status, 'submitted');
  assert.equal(item.publishedUrl, undefined);
  for (const bad of [url, 'https://www.douyin.com/', 'https://v.douyin.com/', 'https://x@douyin.com/video/123', 'https://douyin.com:8443/video/123', 'https://www.douyin.com/user/123']) {
    await assert.rejects(f.service.reconcile(item.id, { confirmed: true, result: 'published', url: bad }, revision));
  }
  await f.service.reconcile(item.id, { confirmed: true, result: 'published', url: 'https://douyin.com/video/123/?from=share' }, revision);
  assert.equal((await f.read()).items[0].publishedUrl, 'https://www.douyin.com/video/123');
});

test('公开状态返回时每日任务已认领同一作品，不把队列这条登记为发布成功', async t => {
  const f = fixture(t);
  f.service.dailyLedger = async () => ({ runs: [{ id: 'daily', status: 'submitted',
    platformUrl: 'https://www.douyin.com/video/' + platformWorkId + '?from=share' }] });
  await f.review(5);
  const item = (await f.read()).items[0];
  assert.equal(item.status, 'submitted');
  assert.equal(item.openApiReview.videoStatus, undefined);
  assert.equal(item.platformWorkId, undefined);
  assert.equal(item.publishedUrl, undefined);
  assert.match(item.message, /核实原作品归属/);
  assert.equal(f.calls.length, 1);
});

test('manual receipt cannot replace the numeric platform binding with a different ID or an opaque short URL', async t => {
  const f = fixture(t);
  f.initial.items[0].evidence.platformWorkId = platformWorkId;
  const { value, revision } = await f.service.store.read();
  for (const url of ['https://v.douyin.com/example/', 'https://www.douyin.com/video/123']) {
    await assert.rejects(f.service.reconcile(value.items[0].id, { confirmed: true, result: 'published', url }, revision), /不一致/);
  }
  assert.equal((await f.read()).items[0].status, 'submitted');
});

const submitted = Date.parse('2026-12-15T20:00:00+08:00');
const at = minutes => submitted + minutes * 60_000;
const iso = minutes => new Date(at(minutes)).toISOString();
const workspace = '演示账号', accountKey = 'a'.repeat(64), accountId = 'creator';
const itemId = '@local-item', platformWorkId = '7215132967188971234';

function submission() {
  return {
    id: randomUUID(), status: 'submitted', sourcePath: 'a.mp4', fileName: 'a.mp4', sourceSize: 1,
    sourceMtime: at(-60), title: '作品', caption: '', createdAt: iso(-60), approvedAt: iso(-30),
    scheduledAt: iso(0), submitStartedAt: iso(0), finishedAt: iso(0),
    approval: {
      publishChannel: 'openapi', fromWorkbench: true, scheduleMode: 'daily-time', scheduledAt: iso(0),
      reviewSince: '2026-12-15', reviewWorkspace: workspace, openApiWorkspace: workspace,
      accountKey, accountId, title: '作品', caption: '', text: '作品', privateStatus: 0,
      sha256: 'a'.repeat(64), asset: 'approved.mp4'
    },
    evidence: { kind: 'douyin-openapi', itemId, checkedAt: iso(0) }
  };
}

function fixture(t) {
  const initial = defaultAutomation();
  Object.assign(initial.config, {
    enabled: true, publishChannel: 'openapi', accountId, openApiAccountKey: accountKey, verifiedAt: iso(-80),
    openApiWorkspace: workspace, reviewWorkspace: workspace, reviewSince: '2026-12-15'
  });
  initial.items.push(submission());
  const root = mkdtempSync(join(tmpdir(), 'doufeng-review-'));
  const service = new AutomationService(root);
  const path = join(service.directory, 'queue.json');
  service.store = new JsonStore(path, initial, normalizeAutomation);
  const f = {
    initial, service, calls: [], writes: 0, workspace,
    identity: { accountKey, accountId, canQuery: true, ready: true },
    grant: { accountKey, accountId, canQuery: true, openId: 'fake-open-id', accessToken: 'fake-access-token' },
    query: async () => ({ itemId, platformWorkId, videoStatus: 5 })
  };
  t.after(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
    assert.equal(f.writes, 0);
  });
  service.workspace = { read: async () => ({ value: { account: f.workspace } }) };
  service.openApi = {
    auth: {
      status: async () => f.identity,
      credentials: async expected => expected === accountKey ? f.grant : null
    },
    client: {
      query: async input => { f.calls.push(input); return f.query(input); },
      upload: () => f.writes++, create: () => f.writes++
    }
  };
  f.read = async () => (await service.store.read()).value;
  f.review = minutes => reviewSubmission(service, at(minutes));
  return f;
}

test('checks a single current approval after five minutes and promotes only explicit public status', async t => {
  const f = fixture(t);
  f.initial.items.push({ ...submission(), evidence: { kind: 'douyin-openapi', itemId: '@other' } });
  await f.review(4.99);
  assert.equal(f.calls.length, 0);
  await f.review(5);
  assert.deepEqual(f.calls, [{ openId: f.grant.openId, accessToken: f.grant.accessToken, itemId }]);
  const state = await f.read(), [item, other] = state.items;
  assert.equal(item.status, 'published');
  assert.equal(item.platformWorkId, platformWorkId);
  assert.deepEqual(item.openApiReview, { checkedAt: iso(5), videoStatus: 5 });
  assert.deepEqual(item.evidence, f.initial.items[0].evidence);
  assert.deepEqual(other, f.initial.items[1]);
  assert.deepEqual(state.config, f.initial.config);
});

test('disabled, historical, incomplete or unauthorized bindings never query', async t => {
  const f = fixture(t), saved = structuredClone(f.initial);
  for (const change of [
    (c) => { c.enabled = false; },
    (c) => { c.accountId = 'other'; },
    (c) => { c.openApiAccountKey = 'b'.repeat(64); },
    (c, item) => { item.createdAt = '2026-12-14T12:00:00+08:00'; },
    (c, item) => { item.status = 'uncertain'; },
    (c, item) => { item.evidence.kind = 'platform-message'; },
    (c, item) => { delete item.evidence.itemId; },
    (c, item) => { item.approval.fromWorkbench = false; },
    (c, item) => { item.approval.openApiWorkspace = 'other'; }
  ]) {
    change(f.initial.config, f.initial.items[0]);
    await f.review(5);
    Object.assign(f.initial, structuredClone(saved));
  }
  f.workspace = '其他账号';
  await f.review(5);
  f.workspace = workspace;
  for (const identity of [f.identity, f.grant]) {
    for (const patch of [{ canQuery: false }, { canQuery: 1 }, { accountId: 'other' }, { accountKey: 'b'.repeat(64) }]) {
      const original = { ...identity };
      Object.assign(identity, patch);
      await f.review(5);
      Object.assign(identity, original);
    }
  }
  f.identity.ready = false;
  await f.review(5);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await f.read(), saved);
});

test('nonpublic, absent, mismatched and failed results keep manual review and throttle until 72 hours', async t => {
  const f = fixture(t);
  f.initial.items[0].platformWorkId = platformWorkId;
  const results = [
    { itemId, videoStatus: 4 }, { itemId, videoStatus: 2 }, { itemId }, { itemId, videoStatus: 7 },
    { itemId: '@different', videoStatus: 5 }, { itemId, videoStatus: '5' },
    { itemId, videoStatus: 5, platformWorkId: '123456' }, null
  ];
  for (const [index, result] of results.entries()) {
    const minutes = 5 + 20 * index;
    f.query = async () => {
      if (!result) throw new Error(f.grant.accessToken);
      return { ...result, debug: f.grant.openId };
    };
    await f.review(minutes);
    await f.review(minutes + 19.99);
    assert.equal(f.calls.length, index + 1);
    const state = await f.read(), [item] = state.items;
    assert.equal(state.config.enabled, true);
    assert.equal(item.status, 'submitted');
    assert.equal(item.openApiReview.checkedAt, iso(minutes));
    assert.equal(item.openApiReview.videoStatus, index <= 1 ? result.videoStatus : undefined);
    assert.equal(item.platformWorkId, platformWorkId);
    assert.doesNotMatch(JSON.stringify(state), /fake-access-token|fake-open-id/);
  }
  await f.review(72 * 60 + 1);
  assert.equal(f.calls.length, results.length);
});

test('concurrent checks reserve one interval and cannot overwrite a manual decision', async t => {
  const f = fixture(t);
  f.query = async () => {
    const current = await f.service.store.read();
    await f.service.reconcile(current.value.items[0].id, { result: 'not-published', confirmed: true }, current.revision);
    return { itemId, videoStatus: 5, platformWorkId };
  };
  await Promise.all([f.review(5), f.review(5)]);
  assert.equal(f.calls.length, 1);
  const [item] = (await f.read()).items;
  assert.equal(item.status, 'pending');
  assert.equal(item.approval, null);
  assert.equal(item.platformWorkId, undefined);
});

test('changed authorization, workspace or queue during a check invalidates its result', async t => {
  const f = fixture(t);
  for (const [index, change] of [
    () => { f.identity.canQuery = false; },
    () => { f.workspace = 'other'; },
    () => f.service.store.update(state => { state.config.enabled = false; state.items.push(submission()); })
  ].entries()) {
    f.workspace = workspace;
    f.identity.canQuery = true;
    f.query = async () => { await change(); return { itemId, videoStatus: 5, platformWorkId }; };
    await f.review(5 + index * 20);
    assert.equal((await f.read()).items[0].status, 'submitted');
  }
  assert.equal(f.calls.length, 3);
  const state = await f.read();
  assert.equal(state.config.enabled, false);
  assert.equal(state.items.length, 2);
});
