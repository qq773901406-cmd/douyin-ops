import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rename, readFile, rm, stat, utimes, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { PollCheckpoint } from '../server/poll-checkpoint.mjs';
import { OperationsService } from '../server/operations-service.mjs';

async function scratch(t) {
  const root = resolve(tmpdir()), dir = await mkdtemp(join(root, 'ops-checkpoint-'));
  t.after(async () => {
    assert.ok(resolve(dir).startsWith(root + sep + 'ops-checkpoint-'));
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('相同大小和时间的文件替换、缺失文件出现、删除和超时都会强制复核', async t => {
  const dir = await scratch(t), path = join(dir, 'state.json'), other = join(dir, 'other.json');
  let time = 0;
  const cache = new PollCheckpoint({ now: () => time, maxAgeMs: 20 });
  const paths = [path, other], check = () => cache.check(paths);
  const missing = await check(); await missing.remember('empty');
  assert.equal((await check()).value, 'empty');
  await writeFile(path, 'one'); const m = new Date('2026-10-01T00:00:00Z'); await utimes(path, m, m);
  assert.equal((await check()).value, undefined);
  await (await check()).remember('old');
  const newer = join(dir, 'replacement.json'); await writeFile(newer, 'two'); await utimes(newer, m, m);
  const before = await stat(path);
  await rename(newer, path);
  assert.equal((await stat(path)).mtimeMs, before.mtimeMs);
  assert.equal((await check()).value, undefined);
  await (await check()).remember('new');
  time = 19; assert.equal((await check()).value, 'new');
  time = 20; assert.equal((await check()).value, undefined);
  await (await check()).remember('new');
  await unlink(path);
  assert.equal((await check()).value, undefined);
  await (await check()).remember('missing');
  await writeFile(other, 'new');
  assert.equal((await check()).value, undefined);
});

test('旧请求迟到、读取期间更换文件、非普通文件与手动清除都不能复用旧结论', async t => {
  const dir = await scratch(t), path = join(dir, 'a');
  const cache = new PollCheckpoint(), check = () => cache.check([path]);
  const before = await check(); await writeFile(path, 'data'); await before.remember('stale');
  assert.equal((await check()).value, undefined);
  const first = await check(), second = await check();
  await second.remember('second'); await first.remember('first');
  assert.equal((await check()).value, 'second');
  const pending = await check(); cache.clear(); await pending.remember('removed');
  assert.equal((await check()).value, undefined);
  for (const paths of [[], [path, dir], [undefined], [path, '']]) {
    await (await cache.check(paths)).remember('unsupported');
    assert.equal((await cache.check(paths)).value, undefined);
  }
});

test('运营面板只跳过可验证的相同轮询，配置变动、服务变化、读错和主动刷新均读原账本', async t => {
  const dir = await scratch(t);
  const workspace = new JsonStore(join(dir, 'workbench.json'), { products: [], drafts: [] });
  const ops = new OperationsService(dir, { workspace });
  const full = t.mock.method(ops, 'snapshot');
  const initial = await ops.panel();
  assert.equal(full.mock.callCount(), 1);
  assert.deepEqual(await ops.panel(initial.panelRevision), { unchanged: true, panelRevision: initial.panelRevision });
  assert.equal(full.mock.callCount(), 1);
  assert.equal((await ops.panel()).panelRevision, initial.panelRevision);
  assert.equal(full.mock.callCount(), 2);
  ops.runner.busy = true;
  const busy = await ops.panel(initial.panelRevision);
  assert.equal(busy.scheduler.busy, true);
  await workspace.replace({ drafts: [{ id: 'new', title: 'hello', asset: 'hidden' }], products: [] });
  const drafts = await ops.panel(busy.panelRevision);
  assert.equal(drafts.drafts[0].title, 'hello');
  assert.equal('asset' in drafts.drafts[0], false);
  const original = await readFile(workspace.path);
  await writeFile(workspace.path, '{invalid');
  await assert.rejects(ops.panel(drafts.panelRevision), /无法读取/);
  await writeFile(workspace.path, original);
  assert.equal((await ops.panel(drafts.panelRevision)).unchanged, true);
  const reads = full.mock.callCount();
  assert.equal((await ops.panel(drafts.panelRevision)).unchanged, true);
  assert.equal(full.mock.callCount(), reads);
  await ops.bilibili.store.replace({ version: 1, records: [] });
  await writeFile(ops.bilibili.store.path, '{broken');
  const broken = await ops.panel(drafts.panelRevision);
  assert.match(broken.bilibili.error, /核实/);
  await ops.panel(broken.panelRevision);
  assert.equal(full.mock.callCount(), reads + 2);
  await writeFile(ops.bilibili.store.path, JSON.stringify({ version: 1, records: [] }));
  assert.equal((await ops.panel(broken.panelRevision)).bilibili.error, undefined);
  const ok = await ops.panel();
  ops.legacy = { lastError: '旧回采账本暂不可用' };
  const problem = await ops.panel(ok.panelRevision);
  assert.match(problem.legacy.error, /暂不可用/);
  assert.deepEqual(await ops.panel(problem.panelRevision), { unchanged: true, panelRevision: problem.panelRevision });
  ops.legacy.lastError = '';
  const restored = await ops.panel(problem.panelRevision);
  assert.equal(restored.legacy, undefined);
  assert.equal(restored.panelRevision, ok.panelRevision);
});
