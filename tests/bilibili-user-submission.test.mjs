import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { BilibiliWorkflow, hashFile } from '../server/bilibili-workflow.mjs';

const BVID = 'BV1234567890';
const URL = `https://www.bilibili.com/video/${BVID}/`;
const OBSERVATION_ID = 'ca8277c1-9be9-48d6-9a16-87ea458d9b02';
const temporaryRoot = resolve(tmpdir());

async function removeFixture(directory) {
  assert.ok(resolve(directory).startsWith(temporaryRoot + sep), 'fixture cleanup must remain in the temporary directory');
  // Production evidence copies are read-only. Restore test fixture permissions
  // before removing only this independently-created fixture directory.
  const makeWritable = async path => {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) await makeWritable(child);
      else if (entry.isFile()) await chmod(child, 0o600);
    }
  };
  await makeWritable(directory);
  await rm(directory, { recursive: true, force: true });
}

async function fixture(t, { accountUid = '12345', wrapped = false } = {}) {
  const dir = await mkdtemp(join(temporaryRoot, 'bili-user-submission-'));
  t.after(() => removeFixture(dir));
  const video = join(dir, 'video.mp4');
  const evidenceJson = join(dir, 'observation.json');
  const screenshot = join(dir, 'screen.png');
  await writeFile(video, 'unit fixture video; no upload or browser action');
  await writeFile(screenshot, 'unit fixture screenshot for prior-agent-state tests only');
  const workflow = new BilibiliWorkflow(join(dir, 'ledger'));
  const manifest = { videoPath: video, accountName: '测试账号', accountUid, browserId: 'test-browser', title: '测试用户自行投稿作品', description: '', tags: ['测试'], aiGenerated: true, category: '人工智能' };
  const observation = { observation_id: OBSERVATION_ID, text: `@vom 1\n@view 1249x734\nL1 page\n  RootWebArea "创作中心 - 哔哩哔哩"\n    @e1 link "${manifest.title}" [→ www.bilibili.com/video/${BVID}/]\n    StaticText "已发布"`, truncated: false };
  await writeFile(evidenceJson, JSON.stringify(wrapped ? { observation } : observation));
  const job = await workflow.prepare(manifest);
  const input = { accountName: manifest.accountName, accountUid: accountUid || '12345', browserId: manifest.browserId, status: 'published', url: URL, evidenceJson, note: '用户已亲自点击投稿；随后观察并核实当前账号、标题、作品编号及已发布状态。' };
  const begin = { accountName: manifest.accountName, accountUid, browserId: manifest.browserId, authorization: '仅单元测试夹具，不进行真实外部操作。', evidence: screenshot };
  return { dir, workflow, manifest, job, input, begin, screenshot, observation, evidenceJson, video };
}

const rawLedger = workflow => readFile(workflow.store.path, 'utf8');

test('user submission records the existing prepared job without fabricating an agent submission', async t => {
  const { workflow, manifest, job, input, evidenceJson } = await fixture(t);
  const originalEvidence = await readFile(evidenceJson);
  const before = Date.now();
  const saved = await workflow.recordUserSubmission(job.id, input);
  const after = Date.now();
  assert.equal(saved.id, job.id);
  assert.equal(saved.status, 'published');
  assert.equal(saved.receipt.bvid, BVID);
  assert.equal(saved.receipt.url, URL);
  assert.equal(saved.receipt.actor, 'user');
  assert.ok(Date.parse(saved.receipt.observedAt) >= before && Date.parse(saved.receipt.observedAt) <= after);
  assert.equal(saved.receipt.note, input.note);
  assert.equal(saved.attempt, undefined);
  assert.equal(saved.history.some(event => event.action === 'begin-submit'), false);
  assert.equal(saved.history.filter(event => event.action === 'record-user-submission').length, 1);
  assert.equal((await workflow.list()).length, 1);

  const proof = saved.receipt.evidence;
  assert.equal(proof.kind, 'browser-observation-json');
  assert.equal(proof.observationId, OBSERVATION_ID);
  assert.notEqual(proof.path, evidenceJson);
  assert.equal(proof.sha256, await hashFile(proof.path));
  assert.deepEqual(await readFile(proof.path), originalEvidence);
  assert.equal((await stat(proof.path)).mode & 0o222, 0, 'saved observation evidence must be read-only');
  await writeFile(evidenceJson, '{}');
  assert.deepEqual(await readFile(proof.path), originalEvidence, 'saved evidence must not depend on the mutable source file');
  await assert.rejects(workflow.prepare(manifest), /已有记录/);
});

test('user submission accepts the observation object returned within a cooperate response', async t => {
  const { workflow, job, input } = await fixture(t, { wrapped: true });
  const saved = await workflow.recordUserSubmission(job.id, input);
  assert.equal(saved.receipt.evidence.kind, 'browser-observation-json');
  assert.equal(saved.receipt.evidence.observationId, OBSERVATION_ID);
});

test('observed UID binds an initially unknown account and prevents duplicate preparation after a nickname change', async t => {
  const { workflow, manifest, job, input } = await fixture(t, { accountUid: '' });
  assert.equal(job.account.uid, '');
  const saved = await workflow.recordUserSubmission(job.id, input);
  assert.equal(saved.account.uid, input.accountUid);
  assert.equal((await workflow.show(job.id)).account.uid, input.accountUid);
  await assert.rejects(workflow.prepare({ ...manifest, accountName: '测试账号改名后', accountUid: input.accountUid }), /已有记录/);
  assert.equal((await workflow.list()).length, 1);
});

test('user submission rejects mismatching account name, UID, browser and missing or invalid UID', async t => {
  const { workflow, job, input } = await fixture(t);
  for (const change of [
    { accountName: '另一个账号' }, { accountUid: '99999' }, { browserId: 'another-browser' },
    { accountUid: '' }, { accountUid: undefined }, { accountUid: 'not-a-uid' },
  ]) {
    const before = await rawLedger(workflow);
    await assert.rejects(workflow.recordUserSubmission(job.id, { ...input, ...change }), /账号|浏览器|UID|不一致/);
    assert.equal(await rawLedger(workflow), before);
  }
  assert.equal((await workflow.show(job.id)).status, 'prepared');
});

test('user submission requires the original video and prepared copy to retain the accepted hash', async t => {
  for (const which of ['source', 'copy']) await t.test(which, async t => {
    const { workflow, job, input, video } = await fixture(t);
    await writeFile(which === 'source' ? video : job.video.path, `changed ${which} video`);
    const before = await rawLedger(workflow);
    await assert.rejects(workflow.recordUserSubmission(job.id, input), /素材|视频|SHA|哈希|变化/);
    assert.equal(await rawLedger(workflow), before);
  });
});

test('user submission never unlocks submitting, uncertain or abandoned records', async t => {
  for (const status of ['submitting', 'uncertain', 'abandoned']) await t.test(status, async t => {
    const { workflow, job, input, begin, screenshot } = await fixture(t);
    if (status === 'abandoned') await workflow.abandon(job.id, '测试已经放弃的准备记录');
    else {
      await workflow.beginSubmit(job.id, begin);
      if (status === 'uncertain') await workflow.finish(job.id, { status, evidence: screenshot, note: '测试 Agent 提交结果未知' });
    }
    const before = await rawLedger(workflow);
    await assert.rejects(workflow.recordUserSubmission(job.id, input), /状态|prepared|准备|用户|记录/);
    assert.equal(await rawLedger(workflow), before);
    assert.equal((await workflow.show(job.id)).status, status);
  });
});

test('same user BVID is idempotent and a different BVID cannot replace its receipt', async t => {
  const { workflow, job, input } = await fixture(t);
  const first = await workflow.recordUserSubmission(job.id, input);
  const before = await rawLedger(workflow);
  const evidenceBefore = await readdir(join(workflow.directory, 'evidence'));
  const second = await workflow.recordUserSubmission(job.id, input);
  assert.deepEqual(second, first);
  assert.equal(await rawLedger(workflow), before, 'idempotent call must not append another history event');
  assert.deepEqual(await readdir(join(workflow.directory, 'evidence')), evidenceBefore, 'idempotent call must not create another evidence copy');
  await assert.rejects(workflow.recordUserSubmission(job.id, { ...input, url: 'https://www.bilibili.com/video/BV0987654321/' }), /编号|BVID|不一致/);
  assert.equal(await rawLedger(workflow), before);
});

test('user submitted can become published but a later submitted observation cannot downgrade it', async t => {
  const { workflow, job, input } = await fixture(t);
  const submitted = await workflow.recordUserSubmission(job.id, { ...input, status: 'submitted' });
  assert.equal(submitted.status, 'submitted');
  const published = await workflow.recordUserSubmission(job.id, input);
  assert.equal(published.status, 'published');
  assert.equal(published.receipt.actor, 'user');
  assert.equal(published.attempt, undefined);
  const before = await rawLedger(workflow);
  const later = await workflow.recordUserSubmission(job.id, { ...input, status: 'submitted' });
  assert.deepEqual(later, published);
  assert.equal(await rawLedger(workflow), before);
});

test('a preexisting Agent receipt is not relabeled as a user submission', async t => {
  const { workflow, job, input, begin, screenshot } = await fixture(t);
  await workflow.beginSubmit(job.id, begin);
  await workflow.finish(job.id, { status: 'submitted', url: URL, evidence: screenshot, note: '测试 Agent 已提交，平台审核中' });
  const before = await rawLedger(workflow);
  await assert.rejects(workflow.recordUserSubmission(job.id, input), /用户|状态|prepared|准备|记录/);
  assert.equal(await rawLedger(workflow), before);
  assert.notEqual((await workflow.show(job.id)).receipt.actor, 'user');
});

test('user receipt requires authentic-shaped browser observation data and the matching title', async t => {
  const { workflow, job, input, observation, evidenceJson } = await fixture(t);
  const invalid = [
    {},
    { ...observation, observation_id: undefined },
    { ...observation, observation_id: 'not-an-observation-uuid' },
    { ...observation, text: undefined },
    { ...observation, text: `RootWebArea "创作中心" ${job.title}` },
    { ...observation, text: `@vom 1\nStaticText "${job.title}"` },
    { ...observation, text: '@vom 1\nRootWebArea "创作中心"\nStaticText "另一条视频"' },
    { status: 'published', title: job.title, bvid: BVID },
  ];
  for (const data of invalid) {
    await writeFile(evidenceJson, JSON.stringify(data));
    const before = await rawLedger(workflow);
    await assert.rejects(workflow.recordUserSubmission(job.id, input), /观察|证据|observation|标题|结构|格式/);
    assert.equal(await rawLedger(workflow), before);
  }
});

test('user receipt requires submitted or published, a Bilibili video URL and an explicit user-submission observation note', async t => {
  const { workflow, job, input } = await fixture(t);
  for (const change of [
    { status: 'uncertain' },
    { status: 'prepared' },
    { url: 'https://example.com/video/BV1234567890/' },
    { note: '已经发布。' },
    { note: '用户已亲自投稿。' },
    { note: '用户页面观察核实，作品已发布。' },
  ]) {
    const before = await rawLedger(workflow);
    await assert.rejects(workflow.recordUserSubmission(job.id, { ...input, ...change }), /结果|submitted|published|链接|用户|说明|核实|提交|投稿/);
    assert.equal(await rawLedger(workflow), before);
  }
});
