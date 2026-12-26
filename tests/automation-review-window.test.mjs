import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { AutomationService } from '../server/automation-service.mjs';
import { shanghaiDay } from '../shared/automation-model.mjs';
import { randomUUID } from 'node:crypto';
import { confirmedApproval } from '../public/automation-queue.js';

const workspaceAccount = '本地号';
const reviewSince = shanghaiDay(Date.now() - 86400000);
const start = Date.parse(reviewSince + 'T00:00:00+08:00');
const windowOptions = { reviewSince, workspaceAccount };

// Only the clock at dispatch and the browser are simulated. The queue,
// approval copy, hash checks, lease and submission guards run end to end.
async function fixture(t) {
  const temp = await realpath(tmpdir()), dir = await mkdtemp(join(temp, 'df-review-window-'));
  const service = new AutomationService(dir);
  t.after(async () => {
    service.stop();
    const path = await realpath(dir);
    assert.equal(dirname(path), temp);
    assert.match(basename(path), /^df-review-window-/);
    await rm(path, { recursive: true, force: true });
  });
  const f = { service, account: workspaceAccount, opened: 0, submitted: [] };
  service.workspace = { read: async () => ({ value: { account: f.account } }) };
  service.publisher = { publish: async (item, { guard, beforeSubmit }) => {
    f.opened++;
    await guard();
    if (f.switchDuringUpload) f.account = '其他号';
    await beforeSubmit();
    f.submitted.push(item.id);
    return { message: '模拟提交' };
  } };
  const folder = join(dir, 'inbox'), asset = join(dir, 'source.mp4');
  await mkdir(folder);
  await writeFile(asset, 'test-only video bytes');
  await service.store.update(s => {
    Object.assign(s.config, { folder, accountId: 'demo', browserId: 'local', verifiedAt: new Date().toISOString() });
  });
  await service.start();
  const read = () => service.snapshot();
  const enable = async options => service.toggle(true, (await read()).revision, options);
  const add = async () => service.importDraft({ draftId: 'draft', title: '本地演示', caption: '示例', asset }, (await read()).revision);
  const approve = async (ui, payload = {}) => {
    const s = await read(), item = s.items[0];
    await service.approve(item.id, { reviewed: true, accountId: s.config.accountId,
      title: item.title, caption: item.caption, scheduledAt: s.suggestedAt, ...payload }, s.revision, ui);
    return (await read()).items[0];
  };
  const dispatch = async item => {
    t.mock.method(Date, 'now', () => Date.parse(item.scheduledAt));
    await service.tick();
    return read();
  };
  return Object.assign(f, { read, enable, add, approve, dispatch });
}

test('explicit review window permits standby without approving or submitting an item', async t => {
  const f = await fixture(t);
  await assert.rejects(f.enable(), /批准/);
  for (const day of ['2026-02-30', '2099-12-30']) {
    await assert.rejects(f.enable({ ...windowOptions, reviewSince: day }));
  }
  await assert.rejects(f.enable({ ...windowOptions, workspaceAccount: '其他号' }));
  await f.enable(windowOptions);
  await f.add();
  await f.service.tick();
  const s = await f.read();
  assert.equal(s.config.enabled, true);
  assert.equal(s.config.reviewWorkspace, workspaceAccount);
  assert.equal(s.config.reviewSince, reviewSince);
  assert.equal(s.items[0].status, 'pending');
  assert.equal(s.items[0].approval, null);
  assert.equal(f.opened, 0);
  await f.service.toggle(false, s.revision);
  await assert.rejects(f.enable({ ...windowOptions, reviewSince: shanghaiDay(start - 1) }));
  await f.enable();
  assert.equal((await f.read()).config.reviewSince, reviewSince);
});

test('历史任务冻结编辑，切换工作区后保留只读和暂停操作', async t => {
  const f = await fixture(t);
  await f.enable(windowOptions);
  const { id } = await f.add();
  const content = { title: '变更后', caption: '另一条文案' };
  await f.service.store.update(s => { s.items[0].createdAt = new Date(start - 1).toISOString(); });
  const history = await f.read();
  await assert.rejects(f.service.edit(id, content, history.revision), /历史任务/);
  await assert.rejects(f.service.cancel(id, history.revision), /只能撤销/);
  assert.equal((await f.read()).revision, history.revision);
  await f.service.store.update(s => { s.items[0].createdAt = new Date(start).toISOString(); });
  const before = await f.read();
  f.account = '另一工作区';
  f.service.publisher.inspectAccount = () => assert.fail('绑定变化不可打开浏览器');
  for (const act of [
    () => f.service.edit(id, content, before.revision),
    () => f.service.settings({ ...before.config, dailyTime: '10:30' }, before.revision),
    () => f.service.connect(before.revision),
    () => f.service.scan(before.revision),
    () => f.add()
  ]) await assert.rejects(act(), /工作区账号/);
  assert.equal((await f.read()).revision, before.revision);
  await f.service.toggle(false, before.revision);
  assert.equal((await f.read()).config.enabled, false);
  f.account = workspaceAccount;
  await f.service.edit(id, content, (await f.read()).revision);
  const approved = await f.approve(true);
  f.account = '另一工作区';
  await assert.rejects(f.service.cancel(approved.id, (await f.read()).revision), /工作区账号/);
  f.account = workspaceAccount;
  await f.service.cancel(id, (await f.read()).revision);
  assert.equal((await f.read()).items[0].status, 'pending');
});

test('外部来源声明在保存和审批时均不可被覆盖', async t => {
  const f = await fixture(t);
  const { id } = await f.add();
  const content = { title: '有来源', caption: '请见出处' };
  await f.service.edit(id, { ...content, contentDeclaration: 'external-source' }, (await f.read()).revision);
  const state = await f.read();
  for (const contentDeclaration of ['', null, 'ai-generated']) {
    await assert.rejects(f.service.edit(id, { ...content, contentDeclaration }, state.revision), /保留原有内容声明/);
    await assert.rejects(f.approve(true, { contentDeclaration }), /保留原有内容声明/);
  }
  const saved = await f.approve(true);
  assert.equal(saved.contentDeclaration, 'external-source');
  assert.equal(saved.approval.contentDeclaration, 'external-source');
});

test('Beijing midnight is inclusive, and neither a body flag nor a when-ready request can approve', async t => {
  const f = await fixture(t);
  await f.enable(windowOptions);
  await f.add();
  for (const value of [new Date(start - 1).toISOString(), '']) {
    await f.service.store.update(s => { s.items[0].createdAt = value; });
    await assert.rejects(f.approve(true), /历史/);
  }
  await f.service.store.update(s => { s.items[0].createdAt = new Date(start).toISOString(); });
  await assert.rejects(f.approve(false, { fromWorkbench: true, reviewWorkspace: workspaceAccount, reviewSince }), { status: 403 });
  await assert.rejects(f.approve(true, { scheduleMode: 'when-ready', scheduledAt: (await f.read()).readySuggestedAt }));
  await assert.rejects(f.approve(true, { reviewed: false }));
  f.account = '其他号';
  await assert.rejects(f.approve(true), /工作区/);
  f.account = workspaceAccount;
  assert.equal((await f.read()).items[0].status, 'pending');
  const item = await f.approve(true);
  assert.equal(item.approval.fromWorkbench, true);
  assert.equal(item.approval.reviewWorkspace, workspaceAccount);
  assert.equal(item.approval.reviewSince, reviewSince);
  await f.service.tick();
  assert.equal(f.opened, 0);
  assert.equal((await f.dispatch(item)).items[0].status, 'submitted');
  await f.service.tick();
  assert.deepEqual(f.submitted, [item.id]);
});

test('失去审批响应时只承认同一请求、同一视频和原账号的完全匹配记录', async t => {
  const f = await fixture(t);
  await f.enable(windowOptions);
  await f.add();
  const before = await f.read(), original = before.items[0];
  const { sha256 } = await f.service.reviewAsset(original.id, before.revision);
  const payload = { requestId: randomUUID(), expectedSha256: sha256, accountId: before.config.accountId,
    title: '  审批  ', caption: ' 猫 ', scheduledAt: before.suggestedAt };
  await assert.rejects(f.approve(true, { ...payload, requestId: 'bad' }), /审批编号/);
  assert.equal(confirmedApproval(before, original, payload, before.config), false);
  await f.approve(true, payload);
  const saved = await f.read();
  assert.equal(confirmedApproval(saved, original, payload, before.config), true);
  const conflicting = structuredClone(saved);
  conflicting.items[0].submittedAt = '2026-11-03T04:00:01Z';
  assert.equal(confirmedApproval(conflicting, original, payload, before.config), false);
  for (const key of Object.keys(payload))
    assert.equal(confirmedApproval(saved, original, { ...payload, [key]: 'changed' }, before.config), false, key);
  for (const key of ['browserId', 'reviewWorkspace', 'reviewSince'])
    assert.equal(confirmedApproval(saved, original, payload, { ...before.config, [key]: 'changed' }), false, key);
  await assert.rejects(f.approve(true, payload), /不能重复审批/);
  const other = structuredClone(saved);
  other.items.push({ ...other.items[0], id: randomUUID() });
  assert.equal(confirmedApproval(other, original, payload, before.config), false);
  saved.items[0].status = 'submitted';
  assert.equal(confirmedApproval(saved, original, payload, before.config), false);
  assert.equal(f.opened, 0);
});

test('复制视频期间切换工作区，旧账号不能取得排期', async t => {
  const f = await fixture(t);
  await f.enable(windowOptions);
  await f.add();
  const inspect = f.service.sourceFile.bind(f.service);
  f.service.sourceFile = async (...args) => {
    const file = await inspect(...args);
    f.account = '换了账号';
    return file;
  };
  await assert.rejects(f.approve(true), /工作区账号/);
  const saved = await f.read();
  assert.equal(saved.items[0].status, 'pending');
  assert.equal(saved.items[0].approval, null);
  assert.equal(f.opened, 0);
});

test('the legacy path still requires a future approval and cannot silently move it into the window', async t => {
  const f = await fixture(t);
  await f.add();
  const item = await f.approve(false);
  assert.equal(item.approval.fromWorkbench, undefined);
  await assert.rejects(f.enable(windowOptions));
  await f.enable();
  assert.equal((await f.read()).config.reviewSince, undefined);
  await f.dispatch(item);
  assert.deepEqual(f.submitted, [item.id]);
});

for (const change of ['workspace', 'approval marker', 'creation date', 'workspace during upload']) {
  test('dispatch stops after a change to ' + change, async t => {
    const f = await fixture(t);
    await f.enable(windowOptions);
    await f.add();
    const item = await f.approve(true);
    if (change === 'workspace') f.account = '其他号';
    if (change === 'workspace during upload') f.switchDuringUpload = true;
    if (change === 'approval marker') await f.service.store.update(s => { delete s.items[0].approval.fromWorkbench; });
    if (change === 'creation date') await f.service.store.update(s => { s.items[0].createdAt = new Date(start - 1).toISOString(); });
    const s = await f.dispatch(item);
    assert.equal(s.config.enabled, false);
    assert.equal(f.opened, f.switchDuringUpload ? 1 : 0);
    assert.deepEqual(f.submitted, []);
    assert.equal(s.items[0].submitStartedAt, undefined);
  });
}
