import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { AutomationService } from '../server/automation-service.mjs';
import { defaultAutomation } from '../shared/automation-model.mjs';

const temporaryRoot = fileURLToPath(new URL('../.codex_tmp/', import.meta.url));
async function fixture(t) {
  await mkdir(temporaryRoot, { recursive: true });
  const dir = await mkdtemp(join(temporaryRoot, 'automation-test-'));
  const service = new AutomationService(dir);
  t.after(async () => { service.stop(); assert.ok(resolve(dir).startsWith(resolve(temporaryRoot) + sep)); await rm(dir, { recursive: true, force: true }); });
  service.publisher = { publish: async () => assert.fail('测试不能调用真实发布程序') };
  const state = defaultAutomation(), scheduledAt = new Date().toISOString();
  state.config.enabled = true; state.config.accountId = 'test-account'; state.config.browserId = 'test-browser';
  state.items.push({ id: randomUUID(), sourcePath: join(dir, 'video.mp4'), fileName: 'video.mp4', sourceSize: 1, sourceMtime: 1, title: '测试', caption: '', status: 'running', scheduledAt, approval: { sha256: 'a'.repeat(64), asset: join(dir, 'video.mp4'), accountId: 'test-account', browserId: 'test-browser', title: '测试', caption: '', scheduledAt } });
  await service.store.replace(state);
  return { service, dir };
}
test('仅申请执行权不会创建空队列、改写历史排版或影响页面版本', async t => {
  const { dir } = await fixture(t);
  const service = new AutomationService(join(dir, 'separate'));
  let release = await service.lease();
  await release.verify();
  await release();
  assert.equal((await service.store.read()).revision, 'missing');
  await assert.rejects(readFile(service.store.path), { code: 'ENOENT' });
  const legacy = JSON.stringify(defaultAutomation()) + '\n';
  await writeFile(service.store.path, legacy);
  const before = await service.store.read();
  release = await service.lease();
  await release.verify();
  await release();
  assert.equal((await service.store.read()).revision, before.revision);
  assert.equal(await readFile(service.store.path, 'utf8'), legacy);
  await assert.rejects(readFile(service.store.path + '.bak'), { code: 'ENOENT' });
});

test('发布执行锁按实例编号释放，旧回调不能删除下一次或同进程其他实例的锁', async t => {
  const { service } = await fixture(t), path = join(service.directory, 'runner.lock');
  const first = await service.lease();
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.pid, process.pid); assert.ok(saved.owner); await first.verify();
  await Promise.all([first(), first()]);
  const second = await service.lease();
  assert.notEqual(JSON.parse(await readFile(path, 'utf8')).owner, saved.owner);
  await first(); await second.verify();
  const replacement = JSON.stringify({ owner: randomUUID(), pid: process.pid });
  await writeFile(path, replacement);
  await assert.rejects(second.verify(), /执行权已变化/);
  await second(); assert.equal(await readFile(path, 'utf8'), replacement);
  await assert.rejects(service.lease(), { status: 503 });
});

test('发布执行锁只接管已退出进程，未知旧锁与损坏记录保留', async t => {
  const { service } = await fixture(t), path = join(service.directory, 'runner.lock');
  for (const raw of ['', 'broken', '{"pid":0}', '{"pid":-1}', '{"pid":9999999999999}', JSON.stringify({ pid: process.pid })]) {
    await writeFile(path, raw);
    await assert.rejects(service.lease(), { status: 503 });
    assert.equal(await readFile(path, 'utf8'), raw);
  }
  await writeFile(path, JSON.stringify({ pid: 2147483647, at: '2026-01-01T00:00:00Z' }));
  const lease = await service.lease();
  await lease.verify(); await lease();
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.deepEqual((await readdir(service.directory)).filter(name => name.startsWith('runner.lock')), []);
});

test('并发申请发布执行权时只有一份完整记录，释放后可再次使用', async t => {
  const { service, dir } = await fixture(t);
  const competitors = [service, ...Array.from({ length: 7 }, () => new AutomationService(dir))];
  const results = await Promise.allSettled(competitors.map(candidate => candidate.lease()));
  const winners = results.filter(r => r.status === 'fulfilled');
  assert.equal(winners.length, 1);
  assert.equal(results.filter(r => r.reason?.status === 503).length, 7);
  await winners[0].value.verify(); await winners[0].value();
  const next = await service.lease(); await next();
});

test('调度恢复中发现另一活跃进程获得执行锁时不能改写其运行状态', async t => {
  const { service } = await fixture(t);
  const update = service.store.update.bind(service.store);
  let first = true;
  service.store.update = async (...args) => {
    if (first) { first = false; await writeFile(join(service.directory, 'runner.lock'), JSON.stringify({ pid: process.pid })); }
    return update(...args);
  };
  await assert.rejects(service.start(), /另一个发布进程|已有豆蜂服务/);
  const saved = (await service.store.read()).value;
  assert.equal(saved.items[0].status, 'running'); assert.equal(saved.config.enabled, true);
});
test('另一服务仍在线时不碰其认领，退出后无需重启也能暂停并保留原条目', async t => {
  const { service } = await fixture(t);
  const active = await service.lease();
  const initial = await service.store.read();
  try {
    await service.tick();
    assert.equal((await service.store.read()).revision, initial.revision);
    await active.verify();
  } finally { await active(); }
  const path = join(service.directory, 'runner.lock');
  await writeFile(path, '{');
  await service.tick();
  assert.equal((await service.store.read()).revision, initial.revision);
  assert.equal(await readFile(path, 'utf8'), '{');
  await writeFile(path, JSON.stringify({ pid:2147483647, owner:randomUUID() }));
  await service.tick();
  const stopped = await service.store.read();
  assert.equal(stopped.value.config.enabled, false);
  assert.equal(stopped.value.items[0].id, initial.value.items[0].id);
  assert.equal(stopped.value.items[0].status, 'uncertain');
  assert.deepEqual(stopped.value.items[0].approval, initial.value.items[0].approval);
  await assert.rejects(readFile(path), { code:'ENOENT' });
  await service.tick();
  assert.equal((await service.store.read()).revision, stopped.revision);
});

test('确认没有活跃执行锁时把中断任务标为待核实且暂停', async t => {
  const { service } = await fixture(t);
  await service.start();
  const saved = (await service.store.read()).value;
  assert.equal(saved.items[0].status, 'uncertain'); assert.equal(saved.config.enabled, false);
});
