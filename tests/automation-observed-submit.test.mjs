import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { AutomationService } from '../server/automation-service.mjs';
import { defaultAutomation } from '../shared/automation-model.mjs';
import { hashFile } from '../lib/fs-utils.mjs';

const temporaryRoot = resolve(tmpdir());
const UUID = 'b99195c6-470e-41ac-8f8e-3824238b48e5';
const WORK_URL = 'https://www.douyin.com/video/7123456789012345678';
const FILL_FAILURE = '浏览器步骤 fill 未完成。请检查扩展、登录状态和页面；系统不会盲目重试。（code=permission_denied; reason=cooperation_sync_required; effectState=unknown）';
const oldStartedAt = '2026-10-30T06:27:00.811Z';
const oldFinishedAt = '2026-10-30T06:28:01.123Z';

async function cleanup(directory) {
  assert.ok(resolve(directory).startsWith(temporaryRoot + sep));
  const writable = async path => {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) await writable(child);
      else if (entry.isFile()) await chmod(child, 0o600);
    }
  };
  await writable(directory);
  await rm(directory, { recursive: true, force: true });
}

async function fixture(t) {
  const dir = await mkdtemp(join(temporaryRoot, 'automation-observed-'));
  const service = new AutomationService(dir);
  const calls = { publish: 0, tick: 0 };
  const forbidExecution = target => {
    target.publisher = { publish: async () => { calls.publish++; assert.fail('fixture must never run a publisher'); } };
    target.tick = async () => { calls.tick++; assert.fail('fixture must never execute a scheduling tick'); };
  };
  forbidExecution(service);
  const services = [service];
  t.after(async () => {
    services.forEach(value => value.stop());
    assert.deepEqual(calls, { publish: 0, tick: 0 });
    await cleanup(dir);
  });
  const inbox = join(dir, 'inbox');
  await mkdir(inbox, { recursive: true });
  await mkdir(service.mediaDir, { recursive: true });
  const source = join(inbox, 'video.mp4');
  const asset = join(service.mediaDir, 'approved.mp4');
  await writeFile(source, 'independent unit fixture video, never uploaded');
  await copyFile(source, asset);
  const info = await stat(source), sha256 = await hashFile(asset);
  const scheduledAt = '2026-10-30T06:27:00.000Z';
  const title = '观察恢复测试视频', caption = '测试同一草稿，仅单元测试。 #AI生成';
  const accountId = '123456789', browserId = 'fixture-browser';
  const item = { id: randomUUID(), sourceDraftId: 'fixture-same-draft', sourcePath: source, fileName: 'video.mp4', sourceSize: info.size, sourceMtime: info.mtimeMs, title, caption, contentDeclaration: 'ai-generated', aiGenerated: true, scheduleMode: 'when-ready', status: 'failed', scheduledAt, approvedAt: '2026-10-30T06:24:00.000Z', createdAt: '2026-10-30T06:23:00.000Z', startedAt: oldStartedAt, finishedAt: oldFinishedAt, message: FILL_FAILURE,
    approval: { sha256, asset, accountId, browserId, title, caption, contentDeclaration: 'ai-generated', scheduleMode: 'when-ready', scheduledAt } };
  const state = defaultAutomation();
  Object.assign(state.config, { folder: inbox, enabled: false, accountId, browserId, verifiedAt: '2026-10-30T06:20:00.000Z' });
  state.items.push(item);
  const priorEvent = { id: randomUUID(), itemId: item.id, at: oldFinishedAt, message: FILL_FAILURE };
  state.events.push(priorEvent);
  await service.store.replace(state);
  const dailyPath = join(dir, 'daily-production', 'state.json');
  await mkdir(join(dir, 'daily-production'), { recursive: true });
  await writeFile(dailyPath, JSON.stringify({ version: 1, config: { enabled: false }, runs: [] }));
  const evidenceJson = join(dir, 'observation.json');
  const observation = { observation_id: UUID, text: `@vom 1\n@view 1440x1000\nL1 page\n  RootWebArea "抖音创作者中心"\n    @e1 textbox "标题" ="${title}"\n    StaticText "${caption}"\n    StaticText "含AI生成内容 公开 立即发布"`, truncated: false };
  await writeFile(evidenceJson, JSON.stringify(observation));
  const outcomePaths = {};
  for (const [status, visible] of [['submitted', '提交成功，正在审核'], ['published', `已发布 ${WORK_URL}`], ['uncertain', '页面连接中断，当前没有可确认的发布结果']]) {
    outcomePaths[status] = join(dir, `observation-${status}.json`);
    await writeFile(outcomePaths[status], JSON.stringify({ observation_id: randomUUID(), text: `@vom 1\nL1 page\n  RootWebArea "抖音创作者中心"\n    StaticText "${title}"\n    StaticText "${visible}"`, truncated: false }));
  }
  const input = { reviewed: true, draftVideoConfirmed: true, noSubmissionObserved: true, accountId, browserId, expectedSha256: sha256, title, caption, contentDeclaration: 'ai-generated', publicVisible: true, immediateVisible: true, authorization: '用户已有同一条视频和同一账号的单次发布授权。', evidenceJson, note: '已核实同一平台草稿、视频标题、文案、AI声明、公开及立即发布状态；尚未提交。' };
  const resultInput = (intentId, status = 'submitted', overrides = {}) => ({ intentId, status, evidenceJson: outcomePaths[status] || evidenceJson, note: status === 'uncertain' ? '观察到浏览器断线，实际提交结果不明，保留意图。' : '已观察并核实本条标题与平台提交结果。', ...(status === 'published' ? { url: WORK_URL } : {}), ...overrides });
  const restart = () => { const next = new AutomationService(dir); forbidExecution(next); services.push(next); return next; };
  return { dir, service, item, input, source, asset, sha256, dailyPath, observation, evidenceJson, resultInput, priorEvent, calls, restart };
}

const revision = async service => (await service.store.read()).revision;
const current = async (service, id) => (await service.store.read()).value.items.find(item => item.id === id);
const raw = service => readFile(service.store.path, 'utf8');
const begin = async f => f.service.beginObservedSubmit(f.item.id, f.input, await revision(f.service));
const finish = async (f, input, service = f.service) => service.finishObservedSubmit(f.item.id, input, await revision(service));

test('begin records a single observed intent, preserves old execution and never invokes the publisher or scheduler', async t => {
  const f = await fixture(t);
  const before = Date.now(), started = await begin(f), after = Date.now();
  assert.equal(started.status, 'running');
  assert.equal(started.id, f.item.id);
  assert.deepEqual(started.approval, f.item.approval);
  assert.equal(started.sourceDraftId, f.item.sourceDraftId);
  assert.equal(started.observedSubmission.actor, 'agent-browser');
  assert.match(started.observedSubmission.intentId, /^[a-f0-9-]{36}$/i);
  assert.ok(Date.parse(started.observedSubmission.startedAt) >= before && Date.parse(started.observedSubmission.startedAt) <= after);
  assert.ok(Date.parse(started.submitStartedAt) >= before && Date.parse(started.submitStartedAt) <= after);
  for (const key of ['status', 'message', 'startedAt', 'finishedAt']) assert.deepEqual(started.observedSubmission.previousExecution[key], f.item[key]);
  const saved = (await f.service.store.read()).value;
  assert.equal(saved.config.enabled, false);
  assert.ok(saved.events.some(event => event.id === f.priorEvent.id && event.message === f.priorEvent.message));
  assert.equal(f.service.timer, null);
  assert.deepEqual(f.calls, { publish: 0, tick: 0 });
  const proof = started.observedSubmission.evidence;
  assert.equal(proof.kind, 'browser-observation-json');
  assert.equal(proof.observationId, UUID);
  assert.equal(proof.sha256, await hashFile(proof.path));
  assert.equal((await stat(proof.path)).mode & 0o222, 0);
  assert.deepEqual(await readFile(proof.path), await readFile(f.evidenceJson));
});

test('begin requires every human review flag and exact account, browser, content and accepted hash', async t => {
  const f = await fixture(t);
  const changes = [
    ...['reviewed', 'draftVideoConfirmed', 'noSubmissionObserved', 'publicVisible', 'immediateVisible'].map(key => ({ [key]: false })),
    { accountId: 'another-account' }, { browserId: 'another-browser' }, { expectedSha256: '0'.repeat(64) },
    { title: '另一条作品' }, { caption: '不同的文案' }, { contentDeclaration: 'external-source' }, { authorization: '' },
  ];
  for (const change of changes) {
    const before = await raw(f.service);
    await assert.rejects(f.service.beginObservedSubmit(f.item.id, { ...f.input, ...change }, await revision(f.service)));
    assert.equal(await raw(f.service), before, `guard rejected ${Object.keys(change)[0]} without altering the queue`);
  }
});

test('begin requires a current revision and unmodified approved video bytes', async t => {
  const f = await fixture(t);
  const before = await raw(f.service);
  await assert.rejects(f.service.beginObservedSubmit(f.item.id, f.input, 'stale-revision'));
  await assert.rejects(f.service.beginObservedSubmit(f.item.id, f.input));
  assert.equal(await raw(f.service), before);
  await writeFile(f.asset, 'changed approved video');
  await assert.rejects(begin(f));
  assert.equal(await raw(f.service), before);
});

test('unknown upload effects and other failure types cannot enter observed submission', async t => {
  const f = await fixture(t);
  for (const message of [
    FILL_FAILURE.replace('步骤 fill', '步骤 upload'),
    FILL_FAILURE.replace('reason=cooperation_sync_required', 'reason=timeout'),
    FILL_FAILURE.replace('effectState=unknown', 'effectState=none'),
    '普通填表失败，没有明确的协作暂停回执。',
  ]) {
    await f.service.store.update(state => { state.items[0].message = message; });
    const before = await raw(f.service);
    await assert.rejects(begin(f));
    assert.equal(await raw(f.service), before);
  }
});

test('begin refuses preexisting submit intent, platform receipt, wrong status or incomplete approval', async t => {
  for (const change of [
    { submitStartedAt: oldStartedAt }, { publishedUrl: WORK_URL }, { evidence: { kind: 'platform-message', text: '提交成功' } },
    { status: 'pending' }, { status: 'uncertain' }, { approval: null },
  ]) await t.test(Object.keys(change)[0] + ':' + (change.status || ''), async t => {
    const f = await fixture(t);
    await f.service.store.update(state => { Object.assign(state.items[0], change); });
    const before = await raw(f.service);
    await assert.rejects(begin(f));
    assert.equal(await raw(f.service), before);
  });
});

test('begin requires paused production and publishing and no other active queue item', async t => {
  for (const conflict of ['publisher', 'daily', 'approved', 'running', 'uncertain']) await t.test(conflict, async t => {
    const f = await fixture(t);
    if (conflict === 'daily') await writeFile(f.dailyPath, JSON.stringify({ version: 1, config: { enabled: true }, runs: [] }));
    else await f.service.store.update(state => {
      if (conflict === 'publisher') state.config.enabled = true;
      else state.items.push({ ...structuredClone(f.item), id: randomUUID(), status: conflict });
    });
    const before = await raw(f.service);
    await assert.rejects(begin(f));
    assert.equal(await raw(f.service), before);
  });
});

test('duplicate begin is refused, including after reconstruction of the service object', async t => {
  const f = await fixture(t), started = await begin(f);
  const before = await raw(f.service);
  await assert.rejects(begin(f));
  const restarted = f.restart();
  await assert.rejects(restarted.beginObservedSubmit(f.item.id, f.input, await revision(restarted)));
  assert.equal(await raw(f.service), before);
  assert.equal((await current(f.service, f.item.id)).observedSubmission.intentId, started.observedSubmission.intentId);
});

test('observation evidence accepts a cooperate wrapper but rejects malformed or unrelated pages', async t => {
  const f = await fixture(t);
  for (const observation of [
    {}, { ...f.observation, observation_id: 'bad-id' }, { ...f.observation, text: 'plain claims are not a BrowserSkill observation' },
    { ...f.observation, text: '@vom 1\nRootWebArea "抖音创作者中心"\nStaticText "另一条视频"' },
  ]) {
    await writeFile(f.evidenceJson, JSON.stringify(observation));
    const before = await raw(f.service);
    await assert.rejects(begin(f));
    assert.equal(await raw(f.service), before);
  }
  await writeFile(f.evidenceJson, JSON.stringify({ observation: f.observation }));
  assert.equal((await begin(f)).observedSubmission.evidence.observationId, UUID);
});

test('finish preserves approval, records submitted then published and is idempotent for the same receipt', async t => {
  const f = await fixture(t), started = await begin(f), intentId = started.observedSubmission.intentId;
  const submitted = await finish(f, f.resultInput(intentId));
  assert.equal(submitted.status, 'submitted');
  assert.deepEqual(submitted.approval, f.item.approval);
  assert.equal(submitted.observedSubmission.intentId, intentId);
  assert.equal(submitted.evidence.kind, 'browser-observation-json');
  assert.equal(submitted.evidence.sha256, await hashFile(submitted.evidence.path));
  assert.equal((await stat(submitted.evidence.path)).mode & 0o222, 0);
  const beforeRepeated = await raw(f.service);
  assert.deepEqual(await finish(f, f.resultInput(intentId)), submitted);
  assert.equal(await raw(f.service), beforeRepeated);
  const published = await finish(f, f.resultInput(intentId, 'published'));
  assert.equal(published.status, 'published');
  assert.equal(published.publishedUrl, WORK_URL);
  assert.deepEqual(published.approval, f.item.approval);
  const beforePublishedRepeat = await raw(f.service);
  assert.deepEqual(await finish(f, f.resultInput(intentId, 'published')), published);
  assert.equal(await raw(f.service), beforePublishedRepeat);
});

test('finish rejects the wrong intent, invalid public URL, different work and any status downgrade', async t => {
  const f = await fixture(t), started = await begin(f), intentId = started.observedSubmission.intentId;
  for (const input of [
    f.resultInput(randomUUID()),
    f.resultInput(intentId, 'published', { url: undefined }),
    f.resultInput(intentId, 'published', { url: 'https://example.com/video/7123456789012345678' }),
    f.resultInput(intentId, 'published', { url: 'https://www.douyin.com/user/123456789' }),
    f.resultInput(intentId, 'failed'),
  ]) {
    const before = await raw(f.service);
    await assert.rejects(finish(f, input));
    assert.equal(await raw(f.service), before);
  }
  await finish(f, f.resultInput(intentId, 'published'));
  for (const input of [
    f.resultInput(intentId, 'published', { url: 'https://www.douyin.com/video/7987654321098765432' }),
    f.resultInput(intentId, 'submitted'),
    f.resultInput(intentId, 'uncertain'),
  ]) {
    const before = await raw(f.service);
    await assert.rejects(finish(f, input));
    assert.equal(await raw(f.service), before);
  }
});

test('finish rejects changed account or approval binding without overwriting the existing intent', async t => {
  for (const kind of ['account', 'approval']) await t.test(kind, async t => {
    const f = await fixture(t), started = await begin(f);
    await f.service.store.update(state => {
      if (kind === 'account') state.config.accountId = 'different-account';
      else { state.items[0].caption = 'changed approved caption'; state.items[0].approval.caption = 'changed approved caption'; }
    });
    const before = await raw(f.service);
    await assert.rejects(finish(f, f.resultInput(started.observedSubmission.intentId)));
    assert.equal(await raw(f.service), before);
  });
});

test('保持在线的轮询不改写等待人工补交回执的原意图', async t => {
  const f = await fixture(t), started = await begin(f);
  const previous = await raw(f.service);
  await AutomationService.prototype.tick.call(f.service);
  assert.equal(await raw(f.service), previous);
  const finished = await finish(f, f.resultInput(started.observedSubmission.intentId, 'submitted'));
  assert.equal(finished.status, 'submitted');
  assert.deepEqual(f.calls, { publish:0, tick:0 });
});

test('restart turns an interrupted observed intent uncertain while preserving its evidence and allowing only finish', async t => {
  const f = await fixture(t), started = await begin(f), restarted = f.restart();
  await restarted.start();
  restarted.stop();
  const recovered = await current(restarted, f.item.id);
  assert.equal(recovered.status, 'uncertain');
  assert.deepEqual(recovered.observedSubmission, started.observedSubmission);
  assert.deepEqual(recovered.approval, f.item.approval);
  assert.equal(recovered.submitStartedAt, started.submitStartedAt);
  await assert.rejects(restarted.beginObservedSubmit(f.item.id, f.input, await revision(restarted)));
  const finished = await finish(f, f.resultInput(started.observedSubmission.intentId, 'submitted'), restarted);
  assert.equal(finished.status, 'submitted');
  assert.deepEqual(f.calls, { publish: 0, tick: 0 });
});

test('uncertain observed submissions cannot be cleared through edit, cancel, approve or not-published reconciliation', async t => {
  const f = await fixture(t), started = await begin(f);
  await finish(f, f.resultInput(started.observedSubmission.intentId, 'uncertain'));
  const before = await raw(f.service);
  const operations = [
    async () => f.service.edit(f.item.id, { title: f.item.title, caption: f.item.caption, contentDeclaration: 'ai-generated' }, await revision(f.service)),
    async () => f.service.cancel(f.item.id, await revision(f.service)),
    async () => f.service.approve(f.item.id, { reviewed: true, title: f.item.title, caption: f.item.caption, accountId: f.input.accountId }, await revision(f.service)),
    async () => f.service.reconcile(f.item.id, { result: 'not-published', confirmed: true }, await revision(f.service)),
  ];
  for (const operation of operations) { await assert.rejects(operation()); assert.equal(await raw(f.service), before); }
  assert.equal((await current(f.service, f.item.id)).observedSubmission.intentId, started.observedSubmission.intentId);
  const published = await finish(f, f.resultInput(started.observedSubmission.intentId, 'published'));
  assert.equal(published.status, 'published');
});

test('an observed intent also blocks legacy editable failed status from clearing or replacing approval', async t => {
  const f = await fixture(t);
  await begin(f);
  // A legacy or interrupted writer may leave a failed status. The durable
  // observed intent, not just the status enum, must prevent another submission.
  await f.service.store.update(state => { state.items[0].status = 'failed'; });
  const before = await raw(f.service);
  const operations = [
    async () => f.service.edit(f.item.id, { title: f.item.title, caption: f.item.caption, contentDeclaration: 'ai-generated' }, await revision(f.service)),
    async () => f.service.cancel(f.item.id, await revision(f.service)),
    async () => {
      const snapshot = await f.service.snapshot();
      return f.service.approve(f.item.id, { reviewed: true, accountId: f.input.accountId, title: f.item.title, caption: f.item.caption, contentDeclaration: 'ai-generated', expectedSha256: f.sha256, scheduleMode: 'when-ready', scheduledAt: snapshot.readySuggestedAt }, snapshot.revision);
    },
  ];
  for (const operation of operations) { await assert.rejects(operation()); assert.equal(await raw(f.service), before); }
});

test('finish rejects a work already bound to another same-account row after URL normalization', async t => {
  const f = await fixture(t), started = await begin(f);
  await f.service.store.update(state => {
    const other = structuredClone(f.item);
    other.id = randomUUID();
    other.sourceDraftId = 'different-fixture-draft';
    other.status = 'failed';
    other.approval.sha256 = 'b'.repeat(64);
    other.publishedUrl = 'https://douyin.com/video/7123456789012345678/?from=test#x';
    state.items.push(other);
  });
  const before = await raw(f.service);
  await assert.rejects(finish(f, f.resultInput(started.observedSubmission.intentId, 'published')));
  assert.equal(await raw(f.service), before);
});
