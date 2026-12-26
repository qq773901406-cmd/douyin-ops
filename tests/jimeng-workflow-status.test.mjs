import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashFile } from '../lib/fs-utils.mjs';
import { inspectJimengWorkflow } from '../lib/jimeng-workflow-status.mjs';
import { validateManifest } from '../lib/jimeng-publish-handoff.mjs';
import { jimengProgress } from '../public/daily-production.js';
import { start, stop } from './workbench-http.fixture.mjs';

const scratch = fileURLToPath(new URL('../.codex_tmp/', import.meta.url));
const json = (path, content) => writeFile(path, JSON.stringify(content));
async function fixture(t) {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'jimeng-inspect-'));
  t.after(async () => {
    assert.equal(dirname(resolve(dir)), resolve(scratch));
    await rm(dir, { recursive: true, force: true });
  });
  const files = join(dir, 'jimeng-workflow');
  await mkdir(files);
  const id = 'private-run-id';
  const index = { version: 1, activeRunId: id, policyVersion: 4, recipe: join(files, 'recipe.json'), policy: join(files, 'policy.json'),
    runbook: join(files, 'instructions.md'), state: join(files, 'state.json'), publicationManifest: join(files, 'manifest.json') };
  const policy = { version: 4, originalRunId: id, model: 'test-model', provider: 'jimeng-web', durationPerShotSeconds: 5,
    aspectRatio: '9:16', resolution: '720p', maxOwnBrowserWindows: 1, generateAdditionalVideos: false,
    credits: { source: 'free-gifts-only', purchaseAllowed: false }, idempotency: { persistUniqueIntentBeforeClick: true,
      compareInputHashAndPromptBeforeSubmission: true, neverResubmitStatuses: ['submitted', 'queued', 'running', 'uncertain'] } };
  const firstFrames = [], sources = [];
  for (const shot of [1, 2, 3, 4]) {
    const path = join(files, `frame-${shot}.jpg`), source = join(files, `shot-${shot}.mp4`);
    await writeFile(path, 'isolated image bytes ' + shot);
    firstFrames.push({ path, sha256: await hashFile(path) });
    if (shot < 3) await writeFile(source, 'isolated video bytes ' + shot);
    sources.push({ shot, path: source, sha256: shot < 3 ? await hashFile(source) : null });
  }
  const jimengShots = [3, 4].map(shot => ({ shot, originalRunId: id, input: firstFrames[shot - 1].path,
    inputSha256: firstFrames[shot - 1].sha256, prompt: 'private-prompt-' + shot, model: policy.model, provider: policy.provider,
    quantity: 1, mode: '首尾帧', durationSeconds: 5, aspectRatio: '9:16', resolution: '720p' }));
  const recipe = { originalRunId: id, publicationManifest: index.publicationManifest, firstFrames, completedOriginalShots: sources.slice(0, 2), jimengShots };
  const manifest = { id: 'private-manifest', originalRunId: id, accountId: 'private-account', sources, publicationState: join(files, 'publication.json') };
  const state = { updatedAt: '2026-11-01T01:00:00Z', continuationPolicyVersion: 4, continuationPolicyPath: index.policy, publicationManifest: index.publicationManifest,
    shot3: { shot: 3, status: 'uncertain', latestRetryReceipt: join(files, 'retry-result.json') },
    shot4: { shot: 4, status: 'not-dispatched', lastContinuationIntent: join(files, 'intent.json'), lastContinuationResult: join(files, 'result.json') },
    lastManualCheck: { originalRunId: id, fiveHourAutomation: 'PAUSED' } };
  const intent3 = { ...jimengShots[0], authorizationId: 'private-token' };
  const retry = { originalRunId: id, status: 'uncertain', authorizationId: intent3.authorizationId, intentPath: join(files, 'retry.json'), furtherSubmitAllowed: false };
  const sample = JSON.parse(await readFile(new URL('fixtures/jimeng-dispatch.json', import.meta.url), 'utf8'));
  const intent4 = { ...jimengShots[1], ...sample.intent };
  const result4 = { originalRunId: id, ...sample.receipt, evidence: [], evidenceHashes: {} };
  sample.records.pageEvidence.originalRunId = id;
  sample.records.intent = intent4;
  sample.records.rawResult = { exit: 1, output: JSON.stringify(sample.records.firstLocator) };
  for (const [key, content] of Object.entries(sample.records)) {
    const path = join(files, key + '.json');
    await json(path, content);
    result4.evidence.push(path);
    result4.evidenceHashes[key] = { path, sha256: await hashFile(path) };
  }
  await Promise.all([json(join(files, 'index.json'), index), writeFile(index.runbook, 'Test workflow ' + id), json(index.policy, policy),
    json(index.recipe, recipe), json(index.state, state), json(index.publicationManifest, manifest), json(retry.intentPath, intent3),
    json(state.shot3.latestRetryReceipt, retry), json(state.shot4.lastContinuationIntent, intent4), json(state.shot4.lastContinuationResult, result4)]);
  return { dir, files, index, state, policy, manifest, intent4, result4, inspect: () => inspectJimengWorkflow(dir) };
}

test('只读进度区分未发出点击和已消耗的未知重试，没有实时状态或私有内容', async t => {
  const f = await fixture(t);
  const snapshot = async () => Promise.all((await readdir(f.files)).sort().map(file => hashFile(join(f.files, file))));
  const before = await snapshot(), result = await f.inspect();
  assert.equal(result.generationObservationFresh, false);
  assert.equal(result.pausedAsRecorded, true);
  assert.equal(result.publication, 'no-receipt');
  assert.equal(result.sourceCount, 2);
  assert.deepEqual(result.shots.map(s => s.status), ['verified-file', 'verified-file', 'uncertain', 'not-dispatched']);
  assert.ok(result.shots.every(s => s.frameVerified));
  assert.doesNotMatch(JSON.stringify(result), /private-|jimeng-inspect-/);
  assert.deepEqual(await snapshot(), before);
  const panel = jimengProgress(result);
  assert.match(panel, /上次未发出点击/);
  assert.match(panel, /生成按钮不可见/);
  assert.match(panel, /未见新任务或人工接管，积分无变化/);
  assert.match(panel, /结果待核实，禁止重提/);
  assert.match(panel, /未查询即梦或抖音实时状态/);
  assert.doesNotMatch(panel, /data-daily="(?:preview|toggle|resume-generation)"/);
});

test('定位回执缺失、被改写、效果不明或人工已经接手，均不能认定没有点击', async t => {
  const f = await fixture(t);
  await json(f.state.shot4.lastContinuationResult, { ...f.result4, evidenceHashes: {} });
  assert.equal((await f.inspect()).shots[3].status, 'uncertain');
  await json(f.state.shot4.lastContinuationResult, f.result4);
  const locator = f.result4.evidenceHashes.secondLocator;
  await json(locator.path, { data: { effect_state: 'unknown' } });
  assert.equal((await f.inspect()).shots[3].status, 'check-evidence');
  locator.sha256 = await hashFile(locator.path);
  await json(f.state.shot4.lastContinuationResult, f.result4);
  assert.equal((await f.inspect()).shots[3].status, 'uncertain');
  await json(locator.path, { data: { effect_state: 'none', tab_id: 7 } });
  locator.sha256 = await hashFile(locator.path);
  const user = f.result4.evidenceHashes.userDecisionEvidence;
  await json(user.path, { userClicked: true, manualHandoffOccurred: true });
  user.sha256 = await hashFile(user.path);
  await json(f.state.shot4.lastContinuationResult, f.result4);
  assert.equal((await f.inspect()).shots[3].status, 'uncertain');
});

test('未送达结论要求同一次人工交接、赠送积分和定位记录一致', async t => {
  const f = await fixture(t);
  const path = f.state.shot4.lastContinuationResult;
  const { userDecisionEvidence, ...partial } = f.result4.evidenceHashes;
  for (const fields of [
    { evidenceHashes: partial }, { providerAccepted: true }, { freeGiftCreditsBefore: 40, freeGiftCreditsAfter: 15 },
  ]) {
    await json(path, { ...f.result4, ...fields });
    assert.equal((await f.inspect()).shots[3].status, 'uncertain');
  }
  const original = JSON.parse(await readFile(userDecisionEvidence.path, 'utf8'));
  await json(userDecisionEvidence.path, { ...original, intentId:'other' });
  userDecisionEvidence.sha256 = await hashFile(userDecisionEvidence.path);
  await json(path, f.result4);
  assert.equal((await f.inspect()).shots[3].status, 'uncertain');
  await writeFile(userDecisionEvidence.path, '\uFEFF' + JSON.stringify(original));
  userDecisionEvidence.sha256 = await hashFile(userDecisionEvidence.path);
  await json(path, f.result4);
  assert.equal((await f.inspect()).shots[3].status, 'not-dispatched');
});

test('同一份离线样例的矛盾证据即使更新了文件哈希也不能作为未点击凭据', async t => {
  const f = await fixture(t);
  const sample = JSON.parse(await readFile(new URL('fixtures/jimeng-dispatch.json', import.meta.url), 'utf8'));
  for (const [key, patch] of sample.conflicts) {
    const result = structuredClone(f.result4);
    const entry = result.evidenceHashes[key];
    const original = entry && await readFile(entry.path, 'utf8');
    if (!entry) {
      assert.equal(key, 'receipt');
      Object.assign(result, patch);
    } else {
      await json(entry.path, { ...JSON.parse(original), ...patch });
      entry.sha256 = await hashFile(entry.path);
    }
    await json(f.state.shot4.lastContinuationResult, result);
    const { shots } = await f.inspect();
    assert.equal(shots[3].status, 'uncertain', key + ' ' + Object.keys(patch));
    if (entry) await writeFile(entry.path, original);
  }
  await json(f.state.shot4.lastContinuationResult, f.result4);
  assert.equal((await f.inspect()).shots[3].status, 'not-dispatched');
});

test('终态和原片取回都明确时才核对文件，受理标记不能遮住成功或失败', async t => {
  const f = await fixture(t), source = f.manifest.sources[2];
  const cases = JSON.parse(await readFile(new URL('fixtures/jimeng-download.json', import.meta.url), 'utf8'));
  const path = f.state.shot3.latestRetryReceipt;
  const { status, ...retry } = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(source.path, 'isolated later clip');
  source.sha256 = await hashFile(source.path);
  await json(f.index.publicationManifest, f.manifest);
  for (const [row, receipt, valid] of cases) {
    f.state.shot3 = { shot: 3, outputRetrieved: true, ...row };
    if (receipt !== null) {
      f.state.shot3.latestRetryReceipt = path;
      await json(path, { ...retry, ...receipt });
    }
    await json(f.index.state, f.state);
    const result = await f.inspect();
    assert.equal(result.shots[2].sourceVerified, valid, JSON.stringify([row,receipt]));
    assert.equal(result.sourceCount, valid ? 3 : 2);
  }
});

test('镜头文件不能替代未结束的提交凭据', async t => {
  const f = await fixture(t);
  const source = f.manifest.sources[2];
  await writeFile(source.path, 'a later local file');
  source.sha256 = await hashFile(source.path);
  await json(f.index.publicationManifest, f.manifest);
  Object.assign(f.state.shot3, { outputRetrieved: true, status: 'completed' });
  await json(f.index.state, f.state);
  const result = await f.inspect();
  assert.equal(result.sourceCount, 2);
  assert.equal(result.shots[2].status, 'check-evidence');
  assert.match(result.shots[2].issue, /禁止重提/);
});

test('清单中的文件不能覆盖结果不明、未取回、重复镜头或未经确认的生成参数', async t => {
  const f = await fixture(t);
  const source = f.manifest.sources[2];
  await writeFile(source.path, 'an unverified local file');
  source.sha256 = await hashFile(source.path);
  await json(f.index.publicationManifest, f.manifest);
  const before = await f.inspect();
  assert.equal(before.shots[2].status, 'check-evidence');
  assert.equal(before.sourceCount, 2);
  assert.match(before.shots[2].issue, /禁止重提/);
  f.state.shot3.oneTimeRetryAuthorization = { id: 'unrelated', exclusiveIntentPath: 'unknown' };
  await json(f.index.state, f.state);
  assert.match((await f.inspect()).shots[2].issue, /单次意图/);
  await json(f.state.shot4.lastContinuationIntent, { ...f.intent4, parameters: { quantity: 2 } });
  assert.match((await f.inspect()).shots[3].issue, /生成参数/);
  const recipe = JSON.parse(await readFile(f.index.recipe, 'utf8'));
  recipe.completedOriginalShots.push({ ...source });
  await json(f.index.recipe, recipe);
  assert.match((await f.inspect()).issue, /配方/);
});

test('损坏的本地片段、新意图和矛盾的扣费记录不会显示为可用或未点击', async t => {
  const f = await fixture(t);
  await writeFile(f.manifest.sources[0].path, 'changed');
  await json(f.state.shot4.lastContinuationResult, { ...f.result4, freeGiftCreditsCharged: 25 });
  const result = await f.inspect();
  assert.equal(result.sourceCount, 1);
  assert.equal(result.shots[0].status, 'check-evidence');
  assert.equal(result.shots[3].status, 'uncertain');
  await json(f.state.shot4.lastContinuationResult, f.result4);
  f.state.shot4.pendingIntent = 'another-attempt';
  await json(f.index.state, f.state);
  assert.equal((await f.inspect()).shots[3].status, 'uncertain');
});

test('意图编号、原首帧和完整提示词必须匹配，任一错配仅影响对应镜头', async t => {
  const f = await fixture(t);
  for (const patch of [{ intentId: 'other' }, { inputSha256: 'a'.repeat(64) }, { prompt: 'truncated' }]) {
    await json(f.state.shot4.lastContinuationIntent, { ...f.intent4, ...patch });
    const status = await f.inspect();
    assert.equal(status.shots[3].status, 'check-evidence');
    assert.equal(status.shots[2].status, 'uncertain');
    assert.equal(status.sourceCount, 2);
  }
});

test('混入其他运行、重复片段、变更免费规则或越界路径均不输出就绪结果', async t => {
  const f = await fixture(t);
  await json(f.index.state, { ...f.state, originalRunId: 'other' });
  assert.match((await f.inspect()).issue, /同一条/);
  await json(f.index.state, f.state);
  await json(f.index.publicationManifest, { ...f.manifest, sources: f.manifest.sources.map(row => ({ ...row, sha256: 'a'.repeat(64) })) });
  assert.match((await f.inspect()).issue, /重复/);
  await json(f.index.publicationManifest, f.manifest);
  await json(f.index.policy, { ...f.policy, credits: { source: 'paid', purchaseAllowed: true } });
  assert.match((await f.inspect()).issue, /免费/);
  await json(join(f.files, 'index.json'), { ...f.index, policy: join(scratch, 'outside.json') });
  assert.match((await f.inspect()).issue, /目录之外/);
});

test('本地交接记录仅在清单匹配时展示，未完成的操作优先标记待核实', async t => {
  const f = await fixture(t);
  const receipt = { version: 1, manifestId: f.manifest.id, status: 'submitted' };
  await json(f.manifest.publicationState, receipt);
  assert.equal((await f.inspect()).publication, 'submitted');
  await json(f.manifest.publicationState, { ...receipt, pendingOperation: { id: 'private-operation' } });
  assert.equal((await f.inspect()).publication, 'uncertain');
  await json(f.manifest.publicationState, { ...receipt, manifestId: 'unrelated' });
  assert.match((await f.inspect()).issue, /清单不一致/);
});

async function queueFixture(t) {
  const f = await fixture(t);
  for (const shot of [3, 4]) {
    const source = f.manifest.sources[shot - 1];
    await writeFile(source.path, 'isolated video bytes ' + shot);
    source.sha256 = await hashFile(source.path);
    f.state['shot' + shot] = { shot, status: 'completed', outputRetrieved: true };
  }
  await json(f.index.state, f.state);
  const manifest = { ...f.manifest, version: 1, asset: join(f.files, 'final.mp4'), assetSha256: 'c'.repeat(64),
    title: '本地回执测试', caption: '测试专用', tags: '#测试', contentDeclaration: 'ai-generated', visibility: 'public',
    authorization: { confirmed: true, scope: 'publish-completed-video-once', targetAccountId: f.manifest.accountId,
      authorizedAt: f.state.updatedAt, userInstruction: '仅限隔离测试的虚构授权记录' },
    verification: { assemblyReport: { path: join(f.files, 'assembly.json'), sha256: 'd'.repeat(64) },
      qualityReview: { path: join(f.files, 'quality.json'), sha256: 'e'.repeat(64) } },
    tools: { python: join(f.files, 'not-a-tool'), ffmpeg: join(f.files, 'missing') } };
  await json(f.index.publicationManifest, manifest);
  const m = validateManifest(manifest);
  const receipt = { version: 1, manifestId: m.id, draftId: m.draftId, bindingHash: m.bindingHash, queueItemId: 'private-queue',
    events: [], status: 'approved' };
  await json(m.publicationState, receipt);
  const content = { title: m.title, caption: m.effectiveCaption, contentDeclaration: 'ai-generated',
    scheduleMode: 'when-ready', scheduledAt: '2026-11-02T00:00:00.000Z' };
  const item = { ...content, id: receipt.queueItemId, sourceDraftId: m.draftId, status: 'approved',
    approval: { ...content, sha256: m.assetSha256, browserId: 'private-browser', accountId: m.accountId } };
  await mkdir(join(f.dir, 'automation'));
  const save = (...items) => json(join(f.dir, 'automation', 'queue.json'), { config: { enabled: false }, items });
  return { ...f, item, receipt, save };
}

test('正式队列状态优先于旧排期，已提交和审核通过分开展示', async t => {
  const f = await queueFixture(t);
  await f.save(f.item);
  const queued = await f.inspect();
  assert.equal(queued.sourceCount, 4);
  assert.equal(queued.publication, 'approved');
  assert.match(jimengProgress(queued), /发布调度已暂停/);
  f.item.status = 'submitted';
  await f.save(f.item);
  const submitted = await f.inspect();
  assert.equal(submitted.publication, 'submitted');
  assert.match(jimengProgress(submitted), /已提交，审核结果待核实/);
  assert.doesNotMatch(jimengProgress(submitted), /查看作品|发布调度已暂停/);
  const observedAt = '2026-11-02T01:00:00Z';
  Object.assign(f.item, { platform: 'douyin', platformWorkId: '123', platformUrl: 'https://www.douyin.com/video/123',
    platformTrackingRef: 'queue:' + f.item.id, platformObservedAt: observedAt, platformReview: { state: 'pending', observedAt, evidence: 'private-proof' } });
  await f.save(f.item);
  const pending = jimengProgress(await f.inspect());
  assert.match(pending, /审核中/);
  assert.doesNotMatch(pending, /查看作品|审核结果待核实/);
  f.item.platformReview.state = 'published';
  await f.save(f.item);
  const published = await f.inspect();
  assert.equal(published.publication, 'submitted');
  assert.equal(published.review.state, 'published');
  assert.doesNotMatch(JSON.stringify(published), /private-|jimeng-inspect-/);
  assert.match(jimengProgress(published), /查看作品/);
  assert.doesNotMatch(jimengProgress({ ...published, review: { ...published.review, url: 'javascript:alert(1)' } }), /查看作品/);
  assert.deepEqual(JSON.parse(await readFile(f.manifest.publicationState, 'utf8')), f.receipt);
});

test('没有队列、错误绑定、重复来源或审批内容变化时只提示核实，不泄露其他任务', async t => {
  const f = await queueFixture(t);
  const mismatch = async () => {
    const status = await f.inspect();
    assert.equal(status.publication, 'uncertain');
    assert.equal(status.sourceCount, 4);
    assert.equal(status.review, undefined);
    assert.match(jimengProgress(status), /禁止重发/);
    assert.doesNotMatch(JSON.stringify(status), /private-|jimeng-inspect-/);
  };
  await mismatch();
  for (const changes of [{ id: 'other' }, { sourceDraftId: 'another' }, { approval: null }, { title: 'changed' },
    { approval: { ...f.item.approval, accountId: 'private-other' } }, { approval: { ...f.item.approval, sha256: 'f'.repeat(64) } },
    { status: 'published', platformUrl: 'https://example.com' }]) {
    await f.save({ ...f.item, ...changes });
    await mismatch();
  }
  await f.save(f.item, { ...f.item, id: 'duplicate' });
  await mismatch();
  await f.save(f.item);
  await json(f.manifest.publicationState, { ...f.receipt, bindingHash: '0'.repeat(64) });
  await mismatch();
});

test('即梦核对接口按索引只读返回本地结果，不接受外部指定的记录路径', async t => {
  const f = await fixture(t);
  const { child, base } = await start('127.0.0.1', f.dir);
  try {
    const route = base + '/api/daily-production';
    const initial = await (await fetch(route)).json();
    assert.equal(initial.jimengAvailable, true);
    const status = await (await fetch(route + '/jimeng-status?path=elsewhere')).json();
    assert.equal(status.readOnly, true);
    assert.equal(status.sourceCount, 2);
    assert.doesNotMatch(JSON.stringify(status), /private-|jimeng-inspect-/);
    const last = await (await fetch(route)).json();
    assert.equal(last.revision, initial.revision);
    assert.equal(last.config.enabled, false);
    assert.equal(JSON.parse(await readFile(f.index.state, 'utf8')).lastManualCheck.fiveHourAutomation, 'PAUSED');
  } finally { await stop(child); }
});
