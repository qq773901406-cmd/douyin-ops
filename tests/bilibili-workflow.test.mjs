import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BilibiliWorkflow } from '../server/bilibili-workflow.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const temporaryRoot = join(root, '.codex_tmp');
const exec = promisify(execFile);
async function fixture(t) {
  await mkdir(temporaryRoot, { recursive: true });
  const dir = await mkdtemp(join(temporaryRoot, 'bili-test-'));
  t.after(async () => { assert.ok(resolve(dir).startsWith(resolve(temporaryRoot) + sep)); await rm(dir, { recursive: true, force: true }); });
  const video = join(dir, 'video.mp4'), evidence = join(dir, 'screen.png');
  await writeFile(video, 'unit fixture: no browser upload'); await writeFile(evidence, 'unit screenshot fixture');
  const workflow = new BilibiliWorkflow(join(dir, 'bilibili-publish'));
  const manifest = { videoPath: video, accountName: '测试账号', accountUid: '12345', browserId: 'test-browser', title: '测试视频', description: '', tags: ['测试'], aiGenerated: true, category: '人工智能' };
  const begin = { accountName: manifest.accountName, accountUid: manifest.accountUid, browserId: manifest.browserId, authorization: '测试夹具中的授权，不进行外部操作', evidence };
  return { dir, workflow, manifest, begin, evidence };
}
test('B站准备保存独立副本，同账号相同内容阻止重复准备', async t => {
  const { workflow, manifest } = await fixture(t);
  const job = await workflow.prepare(manifest);
  assert.notEqual(job.video.path, manifest.videoPath);
  assert.deepEqual(await readFile(job.video.path), await readFile(manifest.videoPath));
  await assert.rejects(workflow.prepare({ ...manifest, title: '不同标题' }), /已有记录/);
});
test('B站并发开始只能有一次成功，重建实例不能解除保护', async t => {
  const { workflow, manifest, begin } = await fixture(t);
  const job = await workflow.prepare(manifest);
  const results = await Promise.allSettled([workflow.beginSubmit(job.id, begin), workflow.beginSubmit(job.id, begin)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal((await readdir(join(workflow.directory, 'evidence'))).length, 1);
  await assert.rejects(new BilibiliWorkflow(workflow.directory).beginSubmit(job.id, begin), /禁止再次提交/);
});
test('B站素材副本变化或账号不一致时不能提交', async t => {
  const { workflow, manifest, begin } = await fixture(t);
  const job = await workflow.prepare(manifest);
  await assert.rejects(workflow.beginSubmit(job.id, { ...begin, accountUid: '99999' }), /不一致/);
  await writeFile(job.video.path, 'modified');
  await assert.rejects(workflow.beginSubmit(job.id, begin), /副本发生变化/);
  assert.equal((await workflow.show(job.id)).status, 'prepared');
});
test('B站审核中可以升级已发布，不能变更作品编号或重新开始', async t => {
  const { workflow, manifest, begin, evidence } = await fixture(t);
  const job = await workflow.prepare(manifest); await workflow.beginSubmit(job.id, begin);
  const receipt = { status: 'submitted', url: 'https://www.bilibili.com/video/BV1234567890/', evidence, note: '测试审核结果' };
  await workflow.finish(job.id, receipt);
  await assert.rejects(workflow.finish(job.id, { ...receipt, status: 'published', url: 'https://www.bilibili.com/video/BV0987654321/' }), /编号/);
  await workflow.finish(job.id, { ...receipt, status: 'published' });
  await assert.rejects(workflow.beginSubmit(job.id, begin), /禁止再次提交/);
});
test('B站归档不同视频时不能复用另一份回执的 BV，链接编号冲突不落盘', async t => {
  const { workflow, manifest, begin, evidence } = await fixture(t);
  const job = await workflow.prepare(manifest);
  await workflow.beginSubmit(job.id, begin);
  const receipt = { status: 'submitted', url: 'https://www.bilibili.com/video/BV1234567890/', evidence, note: '审核中' };
  await assert.rejects(workflow.finish(job.id, { ...receipt, url: receipt.url + '?bvid=BV9876543210' }), /编号/);
  assert.equal((await workflow.show(job.id)).status, 'submitting');
  await workflow.finish(job.id, receipt);
  const before = await workflow.list();
  await assert.rejects(workflow.importReceipt({ platform: 'bilibili', status: 'published', accountName: '另一账号',
    accountUid: '100', title: '另一条视频', videoUrl: receipt.url, sha256: 'a'.repeat(64), screenshot: evidence, evidence: '测试回执' }), /重复归属/);
  assert.deepEqual(await workflow.list(), before);
});
test('B站结果不明保留保护，确认未投稿后才能重新准备', async t => {
  const { workflow, manifest, begin, evidence } = await fixture(t);
  const job = await workflow.prepare(manifest); await workflow.beginSubmit(job.id, begin);
  await workflow.finish(job.id, { status: 'uncertain', evidence, note: '测试断线' });
  await assert.rejects(workflow.prepare(manifest), /已有记录/);
  await assert.rejects(workflow.abandon(job.id, '误操作'), /只能放弃/);
  await workflow.confirmNotSubmitted(job.id, { authorization: '测试确认未投稿', evidence, note: '测试平台核实' });
  assert.equal((await workflow.prepare(manifest)).status, 'prepared');
});
test('只有旧版 BV 链接的结果不明回执仍保护作品，不能回退、更换编号或重复导入', async t => {
  const { workflow, manifest, begin, evidence } = await fixture(t);
  const job = await workflow.prepare(manifest);
  await workflow.beginSubmit(job.id, begin);
  const url = 'https://www.bilibili.com/video/BV1234567890/';
  await workflow.finish(job.id, { status: 'uncertain', url, evidence, note: '已看见编号，待确认审核' });
  await workflow.store.update(state => { delete state.jobs[0].receipt.bvid; });
  const before = await workflow.list(), copies = await readdir(join(workflow.directory, 'evidence'));
  await assert.rejects(workflow.confirmNotSubmitted(job.id, { authorization: '测试', evidence, note: '测试' }), /不能回退/);
  await assert.rejects(workflow.finish(job.id, { status: 'submitted', url: url.replace('90', '91'), note: '测试', evidence }), /编号/);
  const input = { platform: 'bilibili', status: 'published', accountName: manifest.accountName, accountUid: manifest.accountUid,
    title: '测试', videoUrl: url, sha256: job.video.sha256, screenshot: evidence, evidence: '测试' };
  assert.deepEqual(await workflow.importReceipt(input), before[0]);
  await assert.rejects(workflow.importReceipt({ ...input, sha256: 'a'.repeat(64) }), /重复归属/);
  assert.deepEqual(await workflow.list(), before);
  assert.deepEqual(await readdir(join(workflow.directory, 'evidence')), copies);
  await assert.rejects(workflow.prepare(manifest), /已有记录/);
});

test('等待写锁时替换视频、封面或账本账号，均不写入提交意图', async t => {
  for (const changed of ['video', 'cover', 'account', 'browser']) await t.test(changed, async sub => {
    const { workflow, manifest, begin, evidence } = await fixture(sub);
    const job = await workflow.prepare({ ...manifest, cover43Path: evidence });
    const update = workflow.store.update.bind(workflow.store);
    workflow.store.update = async change => {
      if (changed === 'video') await writeFile(job.video.path, 'video replaced');
      if (changed === 'cover') await writeFile(job.plan.covers['4:3'].path, 'cover replaced');
      if (changed === 'account') await update(state => { state.jobs[0].account.uid = '456'; });
      if (changed === 'browser') await update(state => { state.jobs[0].browserId = 'other'; });
      return update(change);
    };
    await assert.rejects(workflow.beginSubmit(job.id, begin), /副本发生变化|条目已由/);
    assert.equal((await workflow.show(job.id)).status, 'prepared');
    await assert.rejects(readdir(join(workflow.directory, 'evidence')), { code: 'ENOENT' });
  });
});

test('保存截图期间替换素材会中止，并仅撤销此次没有引用的截图副本', async t => {
  const { workflow, manifest, begin, evidence } = await fixture(t);
  const job = await workflow.prepare(manifest);
  const copy = workflow.evidence.bind(workflow);
  workflow.evidence = (path, verify) => copy(path, async () => {
    await writeFile(job.video.path, 'replaced');
    await verify();
  });
  await assert.rejects(workflow.beginSubmit(job.id, begin), /副本发生变化/);
  assert.deepEqual(await readdir(join(workflow.directory, 'evidence')), []);
  assert.equal(await readFile(evidence, 'utf8'), 'unit screenshot fixture');
  assert.equal((await workflow.show(job.id)).attempt, undefined);
});

test('提交时新确认的 UID 参与同号查重，核实后保存在任务中', async t => {
  const { workflow, manifest, begin } = await fixture(t);
  await workflow.prepare(manifest);
  const another = await workflow.prepare({ ...manifest, accountName: '另一昵称', accountUid: '' });
  const identity = { ...begin, accountName: '另一昵称' };
  await assert.rejects(workflow.beginSubmit(another.id, { ...identity, accountUid: 'bad' }), /UID/);
  await assert.rejects(workflow.beginSubmit(another.id, identity), /已有记录/);
  assert.equal((await workflow.show(another.id)).account.uid, '');
  const started = await workflow.beginSubmit(another.id, { ...identity, accountUid: '6789' });
  assert.equal(started.account.uid, '6789');
  assert.equal(started.attempt.accountObserved.uid, '6789');
});

test('相同审核回执重放不复制截图，升级公开后仍保留原观察和截图摘要', async t => {
  const { workflow, manifest, begin, evidence } = await fixture(t);
  const job = await workflow.prepare(manifest);
  await workflow.beginSubmit(job.id, begin);
  const receipt = { status: 'submitted', url: 'https://www.bilibili.com/video/BV1234567890/', evidence, note: '审核中' };
  const first = await workflow.finish(job.id, receipt);
  assert.deepEqual(await workflow.finish(job.id, receipt), first);
  await assert.rejects(workflow.finish(job.id, { ...receipt, status: 'uncertain' }), /退回/);
  assert.equal((await readdir(join(workflow.directory, 'evidence'))).length, 2);
  const final = await workflow.finish(job.id, { ...receipt, status: 'published', note: '可见' });
  assert.equal(final.receipt.previousObservations.length, 1);
  assert.deepEqual(final.receipt.previousObservations[0].evidence, first.receipt.evidence);
  assert.equal(final.receipt.previousObservations[0].status, 'submitted');
});

test('B站 CLI 跟随工作台自定义数据目录，显式目录优先', async t => {
  const { workflow, manifest, dir } = await fixture(t);
  const job = await workflow.prepare(manifest);
  const invoke = args => exec(process.execPath, ['scripts/bilibili-workflow.mjs', ...args], { cwd: root, windowsHide: true, env: { ...process.env, DOUFENG_DATA_DIR: dir } });
  const result = JSON.parse((await invoke(['list'])).stdout);
  assert.equal(result.result.length, 1); assert.equal(result.result[0].id, job.id);
  const other = JSON.parse((await invoke(['list', '--data-dir', join(dir, 'empty')])).stdout);
  assert.deepEqual(other.result, []);
});
