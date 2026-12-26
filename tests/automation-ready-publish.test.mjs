import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, writeFile, rm, readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { markMotionGuide } from '../server/motion-guide.mjs';
import { AutomationService } from '../server/automation-service.mjs';
import { BskWindowGuard } from '../lib/bsk-window-guard.mjs';
import { loseReceipt } from './lose-receipt.fixture.mjs';
import { defaultAutomation, normalizeAutomation, nextReadySlot, nextSlot, shanghaiDay } from '../shared/automation-model.mjs';

test('参考片改名或放入待发文件夹，送审、预览审批与直接审批均需换成生成结果',async t=>{
  const f=await fixture(t);
  await markMotionGuide(f.asset);
  await assert.rejects(f.importAI(),/静音动作参考片/);
  assert.equal((await f.service.snapshot()).items.length,0);
  const folder=join(f.runtime,'inbox');
  assert.deepEqual(await readdir(folder),[]);
  await writeFile(join(folder,'ready.mp4'),await readFile(f.asset));
  await f.service.scan((await f.service.snapshot()).revision);
  const {items,revision}=await f.service.snapshot();
  assert.equal(items.length,1);
  await assert.rejects(f.service.reviewAsset(items[0].id,revision),/静音动作参考片/);
  await assert.rejects(f.approve(items[0].id),/静音动作参考片/);
  assert.equal((await f.service.snapshot()).items[0].status,'pending');
  assert.deepEqual(await readdir(f.service.mediaDir),[]);
});

async function interruptedUpload(t, interrupt) {
  const f = await fixture(t), { id } = await f.importAI();
  const approved = await f.approve(id);
  let calls = 0;
  f.service.publisher = { publish: async (item, hooks) => {
    calls++;
    await hooks.beforeUpload();
    await interrupt(hooks, f.service, item);
    throw new Error('browser disconnected');
  } };
  await f.service.store.update(state => { state.config.enabled = true; });
  const originalNow = Date.now;
  Date.now = () => Date.parse(approved.scheduledAt) + 1000;
  try { await f.service.tick(); await f.service.tick(); }
  finally { Date.now = originalNow; }
  assert.equal(calls, 1);
  const state = await f.service.snapshot();
  assert.equal(state.config.enabled, false);
  assert.equal(state.items[0].browserUpload.sha256, approved.approval.sha256);
  return { ...f, state, id, item: state.items[0] };
}

test('a browser transfer without a receipt is protected even after restart or a renamed copy', async t => {
  const f = await interruptedUpload(t, async () => {});
  assert.equal(f.item.status, 'uncertain');
  assert.equal(f.item.browserUpload.effectState, 'unknown');
  assert.ok(!f.item.submitStartedAt);
  await assert.rejects(f.approve(f.id), /核实/);
  const restarted = new AutomationService(f.runtime);
  const { id } = await restarted.importDraft({ draftId: 'renamed', title: '新文件名', asset: f.asset }, f.state.revision);
  await assert.rejects(f.approve(id), /重复发布/);
  const copy = (await restarted.snapshot()).items.find(i => i.id === f.id);
  assert.deepEqual(copy, f.item);
});

test('浏览器等待期间替换审批副本，在写上传意图之前停止', async t => {
  const f = await fixture(t), { id } = await f.importAI();
  const approved = await f.approve(id);
  const steps = [];
  f.service.publisher = { publish: async ({ approval }, hooks) => {
    steps.push('page-loaded');
    await chmod(approval.asset, 0o600);
    await writeFile(approval.asset, 'SIMULATED changed after page load');
    await hooks.beforeUpload();
    steps.push('upload');
  } };
  await f.service.store.update(state => { state.config.enabled = true; });
  const original = Date.now;
  Date.now = () => Date.parse(approved.scheduledAt) + 1000;
  try { await f.service.tick(); await f.service.tick(); } finally { Date.now = original; }
  const state = await f.service.snapshot(), item = state.items.find(row => row.id === id);
  assert.deepEqual(steps, ['page-loaded']);
  assert.equal(item.status, 'failed');
  assert.match(item.message, /副本发生变化/);
  assert.ok(!item.browserUpload && !item.submitStartedAt);
  assert.equal(item.approval.sha256, approved.approval.sha256);
});

test('a confirmed browser draft remains protected through fill failure and needs a specific manual decision', async t => {
  const f = await interruptedUpload(t, async ({ uploaded }) => {
    await uploaded();
    throw Object.assign(new Error('fill interrupted'), { step: 'fill', effectState: 'none' });
  });
  assert.equal(f.item.browserUpload.effectState, 'committed');
  assert.ok(f.item.browserUpload.uploadedAt);
  assert.equal(f.item.status, 'failed');
  const { revision } = f.state;
  await assert.rejects(f.service.cancel(f.id, revision), /核实/);
  await assert.rejects(f.service.edit(f.id, { title: '改动', caption: '' }, revision), /核实/);
  await assert.rejects(f.approve(f.id), /核实/);
  const decision = { result: 'not-published', confirmed: true };
  await assert.rejects(f.service.reconcile(f.id, decision, revision), /草稿/);
  await f.service.reconcile(f.id, { ...decision, draftCleared: true }, revision);
  const pending = (await f.service.snapshot()).items[0];
  assert.equal(pending.status, 'pending');
  assert.equal(pending.approval, null);
  assert.equal(pending.browserUpload, undefined);
  const fresh = await f.approve(f.id);
  assert.equal(fresh.status, 'approved');
  assert.equal(fresh.reconciledResult, undefined);
  assert.deepEqual(fresh.reconciliationHistory[0].previous.browserUpload, f.item.browserUpload);
  assert.deepEqual(fresh.reconciliationHistory[0].previous.approval, f.item.approval);
});

test('an explicit no-effect upload can be reapproved but a committed or unclassified transfer cannot', async t => {
  for (const [step, effectState, retry] of [['upload', 'none', true], ['upload', 'committed', false], ['evaluate', 'none', false]]) {
    const f = await interruptedUpload(t, async () => { throw Object.assign(new Error('interrupted'), { step, effectState }); });
    if (retry) {
      assert.equal(f.item.status, 'failed');
      assert.equal((await f.approve(f.id)).browserUpload, undefined);
    } else {
      assert.equal(f.item.status, 'uncertain');
      await assert.rejects(f.approve(f.id), /核实/);
    }
  }
});

test('duplicate hook invocation cannot replace an existing transfer intent or receipt', async t => {
  for (const stage of ['beforeUpload', 'uploaded', 'beforeSubmit']) {
    const f = await interruptedUpload(t, async hooks => {
      if (stage === 'uploaded') await hooks.uploaded();
      await hooks[stage]();
    });
    assert.match(f.item.message, /重复上传|上传回执/);
    assert.ok(!f.item.submitStartedAt);
    assert.equal(Boolean(f.item.browserUpload.uploadedAt), stage === 'uploaded');
  }
});

test('legacy browser failures continue to reserve their approved bytes without modifying old records', async t => {
  const f = await fixture(t), { id } = await f.importAI();
  await f.approve(id);
  for (const message of ['浏览器步骤 upload 未完成。（effectState=unknown）', '浏览器步骤 upload 未完成。（effectState=committed）', '浏览器步骤 fill 未完成。（effectState=none）']) {
    await f.service.store.update(state => Object.assign(state.items[0], { status: 'failed', message }));
    await assert.rejects(f.approve(id), /核实/);
    assert.equal((await f.service.snapshot()).items[0].message, message);
  }
  await f.service.store.update(state => { state.items[0].message = '浏览器步骤 upload 未完成。（effectState=none）'; });
  assert.equal((await f.approve(id)).status, 'approved');
});

test('a release error after approval cannot remove the durable asset', async t => {
  const f = await fixture(t), { id } = await f.importAI();
  const update = f.service.update.bind(f.service);
  f.service.update = async (...args) => { await update(...args); throw new Error('release failed'); };
  await assert.rejects(f.approve(id), /release failed/);
  const [row] = (await f.service.snapshot()).items;
  assert.equal(row.status, 'approved');
  assert.equal(await readFile(row.approval.asset, 'utf8'), 'isolated video fixture bytes');
});

const scratch = fileURLToPath(new URL('../.codex_tmp/', import.meta.url));
const fixedNow = Date.parse('2026-10-29T10:12:10+08:00');

async function fixture(t) {
  await mkdir(scratch, { recursive: true });
  const runtime = await mkdtemp(join(scratch, 'ready-publication-'));
  const inbox = join(runtime, 'inbox');
  await mkdir(inbox);
  const asset = join(runtime, 'original.mp4');
  await writeFile(asset, 'isolated video fixture bytes');
  const service = new AutomationService(runtime);
  service.publisher = { publish: async () => assert.fail('No real browser publication in a fixture') };
  const initial = defaultAutomation();
  Object.assign(initial.config, { folder: inbox, dailyTime: '06:00', accountId: 'fixture-account', browserId: 'fixture-browser', verifiedAt: new Date().toISOString() });
  await service.store.replace(initial);
  t.after(async () => {
    service.stop();
    assert.ok(resolve(runtime).startsWith(resolve(scratch) + sep));
    await rm(runtime, { recursive: true, force: true });
  });
  const importAI = async () => service.importDraft({ draftId: 'fixture-draft', asset, title: '双猫小剧场', caption: 'AI 生成的萌宠故事', aiGenerated: true, contentDeclaration: 'ai-generated' }, (await service.snapshot()).revision);
  const approve = async (id, overrides = {}) => {
    const state = await service.snapshot(), item = state.items.find(row => row.id === id);
    await service.approve(id, { reviewed: true, accountId: state.config.accountId, title: item.title, caption: item.caption, scheduleMode: 'when-ready', scheduledAt: state.readySuggestedAt, ...overrides }, state.revision);
    return (await service.snapshot()).items.find(row => row.id === id);
  };
  return { runtime, service, asset, importAI, approve };
}

test('when-ready uses a stable safe minute, with one reserved day per publication', () => {
  assert.equal(nextReadySlot([], '06:00', fixedNow), '2026-10-29T02:15:00.000Z');
  assert.equal(nextReadySlot([], '06:00', fixedNow + 20000), nextReadySlot([], '06:00', fixedNow));
  assert.equal(nextSlot([], '06:00', fixedNow), '2026-10-29T22:00:00.000Z', 'legacy approval still waits for configured daily time');
  for (const status of ['approved', 'running', 'submitted', 'published', 'uncertain']) {
    const rows = [{ status, scheduledAt: '2026-10-29T01:00:00Z' }];
    assert.equal(nextReadySlot(rows, '06:00', fixedNow), '2026-10-29T22:00:00.000Z', status);
  }
  const rows = ['2026-10-29', '2026-10-30'].map(day => ({ status: 'submitted', scheduledAt: `${day}T06:00:00+08:00` }));
  assert.equal(nextReadySlot(rows, '06:00', fixedNow), '2026-10-30T22:00:00.000Z');
  const midnight = Date.parse('2026-10-29T23:59:30+08:00');
  assert.equal(nextReadySlot([], '06:00', midnight), '2026-10-29T16:02:00.000Z');
});

test('AI declaration survives draft import and ordinary edit, and cannot be downgraded at edit or approval', async t => {
  const f = await fixture(t), { id } = await f.importAI();
  let state = await f.service.snapshot();
  assert.deepEqual(state.capabilities, { contentDeclaration: true, whenReadySchedule: true, expectedAssetHash: true });
  assert.equal(state.items[0].contentDeclaration, 'ai-generated');
  await f.service.edit(id, { title: '新标题', caption: '新文案' }, state.revision);
  state = await f.service.snapshot();
  assert.equal(state.items[0].contentDeclaration, 'ai-generated');
  await f.service.edit(id, { title: '新标题', caption: '新文案', contentDeclaration: undefined }, state.revision);
  state = await f.service.snapshot();
  assert.equal(state.items[0].contentDeclaration, 'ai-generated');
  for (const contentDeclaration of ['', null, 'external-source']) {
    await assert.rejects(f.service.edit(id, { title: '新标题', caption: '新文案', contentDeclaration }, state.revision), /AI 视频必须保留/);
    await assert.rejects(f.approve(id, { contentDeclaration }), /AI 视频必须保留/);
  }
  const approved = await f.approve(id);
  assert.equal(approved.contentDeclaration, 'ai-generated');
  assert.equal(approved.approval.contentDeclaration, 'ai-generated');
  assert.equal(approved.scheduleMode, 'when-ready');
  assert.equal(approved.approval.scheduleMode, 'when-ready');
  assert.equal((await readFile(approved.approval.asset, 'utf8')), 'isolated video fixture bytes');
  await assert.rejects(f.approve(id), /不能再次批准/);
});

test('legacy AI-only drafts infer the declaration when omitted or undefined but reject an explicit empty value', async t => {
  const f = await fixture(t);
  for (const contentDeclaration of ['', null]) {
    await assert.rejects(f.service.importDraft({ draftId: 'legacy-ai', asset: f.asset, title: '旧AI视频', caption: '', aiGenerated: true, contentDeclaration }, (await f.service.snapshot()).revision), /AI 视频必须保留/);
  }
  for (const [index, metadata] of [{}, { contentDeclaration: undefined }].entries()) {
    const imported = await f.service.importDraft({ draftId: `legacy-ai-${index}`, asset: f.asset, title: '旧AI视频', caption: '', aiGenerated: true, ...metadata }, (await f.service.snapshot()).revision);
    const item = (await f.service.snapshot()).items.find(row => row.id === imported.id);
    assert.equal(item.contentDeclaration, 'ai-generated');
    assert.equal(item.aiGenerated, true);
  }
});

test('normalization rejects declaration and schedule tampering but accepts legacy rows without either field', async t => {
  const f = await fixture(t), { id } = await f.importAI();
  await f.approve(id);
  const state = (await f.service.store.read()).value;
  for (const mutate of [
    row => { delete row.approval.contentDeclaration; },
    row => { row.approval.contentDeclaration = 'external-source'; },
    row => { delete row.contentDeclaration; },
    row => { row.approval.scheduleMode = 'daily-time'; }
  ]) {
    const changed = structuredClone(state); mutate(changed.items[0]);
    assert.throws(() => normalizeAutomation(changed), /声明|排期方式/);
  }
  const legacy = structuredClone(state), row = legacy.items[0];
  delete row.aiGenerated; delete row.contentDeclaration; delete row.approval.contentDeclaration;
  delete row.scheduleMode; delete row.approval.scheduleMode;
  assert.equal(normalizeAutomation(legacy), legacy);
});

test('approval freezes only the reviewed hash and removes rejected copies without approving the queue item', async t => {
  const f = await fixture(t), { id } = await f.importAI();
  for (const expectedSha256 of ['', null, 123, 'A'.repeat(64), 'a'.repeat(63)]) {
    await assert.rejects(f.approve(id, { expectedSha256 }), { status: 400 });
  }
  const before = await f.service.snapshot();
  await assert.rejects(f.approve(id, { expectedSha256: '0'.repeat(64) }), { status: 409 });
  const rejected = await f.service.snapshot();
  assert.equal(rejected.revision, before.revision);
  assert.equal(rejected.items[0].status, 'pending');
  assert.equal(rejected.items[0].approval, null);
  assert.deepEqual(await readdir(f.service.mediaDir), []);
  const expectedSha256 = createHash('sha256').update(await readFile(f.asset)).digest('hex');
  const approved = await f.approve(id, { expectedSha256 });
  assert.equal(approved.status, 'approved');
  assert.equal(approved.approval.sha256, expectedSha256);
  assert.equal((await readdir(f.service.mediaDir)).length, 1);
});

test('when-ready accounts for same-account daily production receipts, without consuming previews or other accounts', async t => {
  const f = await fixture(t), now = Date.now(), today = shanghaiDay(now);
  await mkdir(join(f.runtime, 'daily-production'));
  const path = join(f.runtime, 'daily-production', 'state.json');
  const run = { id: 'daily-fixture', day: today, status: 'submitted', previewOnly: false, binding: { accountId: 'fixture-account' } };
  for (const other of [{ ...run, previewOnly: true }, { ...run, binding: { accountId: 'another-account' } }]) {
    await writeFile(path, JSON.stringify({ version: 1, config: { enabled: false }, runs: [other] }));
    assert.equal(await f.service.readySlot([], (await f.service.snapshot()).config, fixedNow), nextReadySlot([], '06:00', fixedNow));
  }
  const fixedRun = { ...run, day: shanghaiDay(fixedNow) };
  await writeFile(path, JSON.stringify({ version: 1, config: { enabled: false }, runs: [fixedRun] }));
  const config = (await f.service.snapshot()).config;
  assert.equal(await f.service.readySlot([], config, fixedNow), '2026-10-29T22:00:00.000Z');
  await writeFile(path, JSON.stringify({ version: 1, config: { enabled: false }, runs: [run] }));
  const state = await f.service.snapshot();
  assert.notEqual(shanghaiDay(Date.parse(state.readySuggestedAt)), today);
  const { id } = await f.importAI();
  const approved = await f.approve(id);
  assert.notEqual(shanghaiDay(Date.parse(approved.scheduledAt)), today);
});

test('both schedule modes reserve the actual posting day and ignore other accounts', async t => {
  const { service } = await fixture(t);
  const config = { accountId: 'target', dailyTime: '18:30' };
  const other = { status: 'published', scheduledAt: '2026-10-29T00:00:00Z', approval: { accountId: 'other' } };
  const free = await service.scheduleSlots([other], config, fixedNow);
  assert.equal(free.suggestedAt, '2026-10-29T10:30:00.000Z');
  assert.equal(free.readySuggestedAt, '2026-10-29T02:15:00.000Z');
  const recovered = { ...other, approval: { accountId: 'target' }, scheduledAt: '2026-10-28T00:00:00Z', submitStartedAt: '2026-10-28T16:00:00Z' };
  const busy = await service.scheduleSlots([other, recovered], config, fixedNow);
  assert.equal(busy.suggestedAt, '2026-10-30T10:30:00.000Z');
  assert.equal(busy.readySuggestedAt, busy.suggestedAt);
});

test('daily production reservations cannot be bypassed by using a stale daily-time proposal', async t => {
  const f = await fixture(t), { id } = await f.importAI();
  const s = await f.service.snapshot(), day = shanghaiDay(Date.parse(s.suggestedAt));
  await mkdir(join(f.runtime, 'daily-production'));
  const path = join(f.runtime, 'daily-production', 'state.json');
  const save = (enabled, day) => writeFile(path, JSON.stringify({ version: 1, config: { enabled },
    runs: [{ day, status: 'submitted', binding: { accountId: s.config.accountId } }] }));
  await save(false, day);
  const after = await f.service.snapshot();
  assert.equal(after.revision, s.revision);
  assert.equal(Date.parse(after.suggestedAt), Date.parse(s.suggestedAt) + 86400000);
  await assert.rejects(f.approve(id, { scheduleMode: 'daily-time', scheduledAt: s.suggestedAt }), /建议排期已变化/);
  await save(true, day);
  assert.equal((await f.service.snapshot()).dailyConflict, true);
  await assert.rejects(f.approve(id), /每日生产/);
  await save(false, '2026-02-31');
  await assert.rejects(f.service.snapshot(), /发布日期无法确认/);
});

test('已公开的作品归档后回执、查重、每日占用和原稿关联都保留', async t => {
  const f = await fixture(t), { id } = await f.importAI();
  const approved = await f.approve(id);
  await f.service.store.update(state => Object.assign(state.items[0], {
    status: 'published', submitStartedAt: approved.scheduledAt, publishedUrl: 'https://www.douyin.com/video/9876543'
  }));
  const before = await f.service.snapshot();
  await f.service.organize({ ids: [id], action: 'archive', confirmed: true }, before.revision);
  const archived = await f.service.snapshot();
  const { queueArchivedAt, ...row } = archived.items[0];
  assert.ok(queueArchivedAt);
  assert.deepEqual(row, before.items[0]);
  assert.equal(archived.suggestedAt, before.suggestedAt);
  await assert.rejects(f.importAI(), /已在自动发布队列/);
  const other = await f.service.importDraft({ draftId: 'duplicate', title: '换个名字', asset: f.asset }, archived.revision);
  const duplicate = await f.service.reviewAsset(other.id, (await f.service.snapshot()).revision);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.record, id);
  await assert.rejects(f.approve(other.id), /相同视频/);
});

test('malformed production records are never interpreted as unused days or preview-only entries', async t => {
  const f = await fixture(t), { id } = await f.importAI();
  const old = await f.service.snapshot();
  await mkdir(join(f.runtime, 'daily-production'));
  const path = join(f.runtime, 'daily-production', 'state.json');
  const known = { day: '2026-10-28', status: 'submitted', binding: { accountId: 'fixture-account' } };
  for (const row of [null, {}, { status: 'newer-version' }, { ...known, previewOnly: 'false' },
    { ...known, binding: { accountId: 123 } }, { ...known, submitStartedAt: 'invalid' }]) {
    await writeFile(path, JSON.stringify({ version: 1, runs: [row] }));
    await assert.rejects(f.service.snapshot(), { status: 409 });
    const view = await f.service.snapshot({ allowScheduleError: true });
    assert.equal(view.items[0].status, 'pending');
    assert.equal(view.dailyConflict, true);
    assert.equal(view.suggestedAt, '');
    assert.equal(view.revision, old.revision);
    await assert.rejects(f.service.checkDailyProduction('fixture-account'), { status: 409 });
    await assert.rejects(f.service.approve(id, { reviewed: true, accountId: old.config.accountId,
      scheduledAt: old.suggestedAt, title: old.items[0].title, caption: old.items[0].caption }, old.revision), /每日生产/);
  }
  await writeFile(path, JSON.stringify({ version: 1, runs: [{ ...known, submitStartedAt: '2026-10-28T16:01:00Z' }] }));
  const daily = await f.service.dailyConstraints(old.config.accountId);
  assert.deepEqual([...daily.days], ['2026-10-28', '2026-10-29']);
});

test('a daily production receipt reserves its video even when the user reimports the draft for a different day', async t => {
  const f = await fixture(t), { id } = await f.importAI();
  const sha256 = createHash('sha256').update(await readFile(f.asset)).digest('hex');
  await mkdir(join(f.runtime, 'daily-production'));
  const run = { day: '2026-10-22', status: 'published', sha256, binding: { accountId: 'fixture-account' } };
  const save = entry => writeFile(join(f.runtime, 'daily-production', 'state.json'), JSON.stringify({ version: 1, runs: [entry] }));
  await save(run);
  await assert.rejects(f.approve(id), /重复发布/);
  await save({ ...run, previewOnly: true });
  assert.equal((await f.approve(id)).status, 'approved');
});

test('预览异常不当作平台收稿，有真实上传或提交痕迹时仍拦截新的审批', async t => {
  const f = await fixture(t), { id } = await f.importAI();
  await mkdir(join(f.runtime, 'daily-production'));
  const path = join(f.runtime,'daily-production','state.json');
  const row = { trigger:'preview', day:'2026-12-15', status:'published' };
  for (const patch of [{}, {submitStartedAt:'2026-12-15T02:00:00Z'}, {platformTrackingRef:'daily:a'},
    {browserUpload:{uploadedAt:'2026-12-15T02:00:00Z'}}, {evidence:{simulated:true}}]) {
    await writeFile(path, JSON.stringify({ version:1, runs:[{...row, ...patch}] }));
    const result = await f.service.dailyConstraints('fixture-account');
    assert.equal(result.days.size,0);
    assert.equal(result.hashes.size,0);
    assert.equal(result.blocked, Boolean(Object.keys(patch).length));
    if (result.blocked) await assert.rejects(f.approve(id), {status:409});
  }
});

test('ordinary approval keeps its daily-time behavior and rejects a stale ready proposal', async t => {
  const f = await fixture(t), { id } = await f.importAI();
  const state = await f.service.snapshot();
  await assert.rejects(f.approve(id, { scheduledAt: new Date(Date.parse(state.readySuggestedAt) - 60000).toISOString() }), { status: 409 });
  const approved = await f.approve(id, { scheduleMode: undefined, scheduledAt: state.suggestedAt });
  assert.equal(approved.scheduledAt, state.suggestedAt);
  assert.equal(approved.scheduleMode, 'daily-time');
});

async function reservedFixture(t) {
  const f = await fixture(t), { id } = await f.importAI();
  const approved = await f.approve(id);
  const windows = new BskWindowGuard();
  const calls = [];
  f.service.publisher = { windows, publish: async (item, { windowReservation, beforeUpload, uploaded, beforeSubmit }) => {
    assert.ok(windowReservation);
    const release = await windows.claim(windowReservation);
    try {
      await assert.rejects(windows.claim(windowReservation), { code: 'BROWSER_WINDOW_BUSY' });
      calls.push(item.id);
      await beforeUpload(); await uploaded(); await beforeSubmit();
      return { message: 'isolated submission', evidence: { kind: 'test' } };
    } finally { release(); }
  } };
  await f.service.store.update(state => { state.config.enabled = true; });
  const tick = async elapsed => {
    const real = Date.now;
    Date.now = () => Date.parse(approved.scheduledAt) + elapsed;
    try { await f.service.tick(); } finally { Date.now = real; }
    return f.service.snapshot();
  };
  return { ...f, id, calls, windows, tick };
}

test('队列执行期间凭据消失、错配或被替换，阻止下一次外部操作并保留现有记录', async t => {
  for (const stage of ['upload','remove','replace','submit','outcome']) await t.test(stage, async sub => {
    const f = await reservedFixture(sub);
    const steps = [];
    const alter = change => f.service.store.update(state => change(state.items[0]));
    f.service.publisher.publish = async (item,hooks) => {
      await hooks.beforeUpload();
      if (stage === 'upload') await alter(row => {row.browserUpload.accountId = 'another';});
      await hooks.uploaded();
      if (stage === 'remove') await alter(row => {delete row.browserUpload;});
      if (stage === 'replace') await alter(row => {row.browserUpload.sha256 = 'e'.repeat(64);});
      await hooks.beforeSubmit();
      if (stage === 'submit') await alter(row => {delete row.submitStartedAt;});
      await hooks.guard();
      steps.push('click');
      if (stage === 'outcome') await alter(row => {row.evidence = {id:'parallel'};});
      return {message:'simulated', evidence:{id:'observed'}};
    };
    const result = await f.tick(1000), item = result.items[0];
    await f.tick(11000);
    assert.deepEqual(steps,stage === 'outcome' ? ['click'] : []);
    assert.equal(item.status,'uncertain');
    assert.equal(result.config.enabled,false);
    assert.match(item.message,/记录.*变化|凭据.*变化/);
    assert.ok(item.receiptConflict?.expected?.browserUpload?.startedAt);
    if(stage === 'submit') assert.ok(item.receiptConflict.expected.submitStartedAt);
    if(stage === 'outcome') {
      assert.deepEqual(item.evidence,{id:'parallel'});
      assert.deepEqual(item.receiptConflict.observed,{id:'observed'});
    }
    await assert.rejects(f.approve(f.id),{status:409});
    assert.equal(f.windows.status().busy,false);
  });
});

test('queue checks the publication window and media again when the intent writer acquires its lock', async t => {
  for (const stage of ['upload', 'submit']) for (const reason of ['expired', 'changed']) {
    await t.test(stage + '/' + reason, async sub => {
      const f = await reservedFixture(sub), steps = [];
      f.service.publisher.publish = async ({ approval, scheduledAt }, hooks) => {
        if (stage === 'submit') { await hooks.beforeUpload(); await hooks.uploaded(); }
        const store = f.service.store, update = store.update.bind(store);
        store.update = async (...args) => {
          store.update = update;
          if (reason === 'expired') Date.now = () => Date.parse(scheduledAt) + 600001;
          else {
            await chmod(approval.asset, 0o600);
            await writeFile(approval.asset, 'changed after final hash and before write lock');
          }
          return update(...args);
        };
        if (stage === 'upload') await hooks.beforeUpload(); else await hooks.beforeSubmit();
        steps.push(stage);
      };
      const state = await f.tick(1000), [row] = state.items;
      assert.deepEqual(steps, []); assert.equal(state.config.enabled, false);
      assert.match(row.message, reason === 'expired' ? /提交窗口/ : /副本发生变化/);
      assert.ok(!row.submitStartedAt);
      if (stage === 'submit') assert.equal(row.browserUpload.effectState, 'committed');
      else assert.equal(row.browserUpload, undefined);
      assert.equal(f.windows.status().busy, false);
    });
  }
});

test('发布执行权在上传前或提交前发生变化，不执行下一步也不删除后继锁', async t => {
  for (const stage of ['upload', 'submit']) await t.test(stage, async sub => {
    const f = await reservedFixture(sub), path = join(f.service.directory, 'runner.lock');
    const replacement = JSON.stringify({ owner: 'different-server', pid: process.pid });
    let performed = false;
    f.service.publisher.publish = async (_target, hooks) => {
      if (stage === 'submit') { await hooks.beforeUpload(); await hooks.uploaded(); }
      await writeFile(path, replacement);
      if (stage === 'upload') await hooks.beforeUpload(); else await hooks.beforeSubmit();
      performed = true;
    };
    const [item] = (await f.tick(1000)).items;
    assert.equal(performed, false); assert.match(item.message, /执行权已变化/);
    assert.equal(await readFile(path, 'utf8'), replacement);
    assert.ok(!item.submitStartedAt); assert.equal(!!item.browserUpload, stage === 'submit');
    assert.equal(f.windows.status().busy, false);
  });
});

test('stop or account switch while awaiting the window does not claim the approval', async t => {
  for (const reason of ['stop', 'switch']) await t.test(reason, async sub => {
    const f = await reservedFixture(sub), reserve = f.windows.acquire.bind(f.windows);
    f.windows.acquire = async () => {
      const release = await reserve();
      if (reason === 'stop') f.service.stop();
      else await f.service.store.update(state => { state.config.browserId = 'DIFFERENT'; });
      return release;
    };
    const [row] = (await f.tick(1000)).items;
    assert.equal(row.status, 'approved'); assert.ok(!row.startedAt && !row.browserUpload);
    assert.deepEqual(f.calls, []); assert.equal(f.windows.status().busy, false);
  });
});

test('队列落盘后丢失确认时区分认领、上传意图、投稿意图与最终回执', async t => {
  for (const stage of ['claim', 'upload', 'submit', 'receipt']) await t.test(stage, async sub => {
    const f = await reservedFixture(sub);
    const steps = [];
    f.service.publisher.publish = async (_, hooks) => {
      steps.push('open');
      await hooks.beforeUpload();
      steps.push('upload');
      await hooks.uploaded(); await hooks.beforeSubmit();
      steps.push('submit');
      return { message: '模拟投稿回执', evidence: { simulation: true } };
    };
    const lost = loseReceipt(f.service.store, state => {
      const item = state.items.find(row => row.id === f.id);
      return stage === 'claim' ? item.status === 'running' : stage === 'upload' ? !!item.browserUpload?.startedAt :
        stage === 'submit' ? !!item.submitStartedAt : item.status === 'submitted';
    });
    const state = await f.tick(1000), [row] = state.items;
    assert.equal(lost(), 1);
    assert.equal(row.status, stage === 'claim' ? 'failed' : stage === 'receipt' ? 'submitted' : 'uncertain');
    assert.equal(state.config.enabled, stage === 'receipt');
    assert.equal(row.id, f.id);
    assert.ok(row.finishedAt);
    if (stage === 'claim') assert.match(row.message, /未收到写入确认/);
    if (stage === 'receipt') {
      assert.deepEqual(row.evidence, { simulation: true });
      assert.equal(state.scheduler.error, '');
    } else assert.match(state.scheduler.error, /确认丢失/);
    const after = await f.tick(2000);
    assert.deepEqual(after.items, state.items);
    assert.deepEqual(steps, ['open', 'upload', 'submit'].slice(0, ['claim', 'upload', 'submit', 'receipt'].indexOf(stage)));
    assert.equal(f.windows.status().busy, false);
    const release = await f.service.lease(); await release();
  });
});

test('认领确认丢失期间有更新或执行权易主，不能覆盖后继记录', async t => {
  for (const reason of ['ledger', 'lease']) await t.test(reason, async sub => {
    const f = await reservedFixture(sub);
    const lost = loseReceipt(f.service.store, state => state.items[0].status === 'running', async (path, raw) => {
      if (reason === 'ledger') {
        const state = JSON.parse(raw);
        state.items[0].message = '后继进程的记录';
        await writeFile(path, JSON.stringify(state, null, 2));
      } else {
        await writeFile(join(f.service.directory, 'runner.lock'), JSON.stringify({ owner: 'next-owner', pid: process.pid }));
      }
    });
    const state = await f.tick(1000);
    assert.equal(lost(), 1);
    assert.equal(state.items[0].status, 'running');
    if (reason === 'ledger') assert.equal(state.items[0].message, '后继进程的记录');
    else assert.match(state.scheduler.error, /执行权已变化/);
    assert.equal(state.config.enabled, true);
    assert.deepEqual(f.calls, []);
    assert.equal(f.windows.status().busy, false);
  });
});

test('an acknowledgement arriving after pause and expiration is retained on the original approval', async t => {
  const f = await reservedFixture(t);
  f.service.publisher.publish = async ({ scheduledAt }, hooks) => {
    await hooks.beforeUpload(); await hooks.uploaded(); await hooks.beforeSubmit();
    await f.service.store.update(state => { state.config.enabled = false; state.config.browserId = 'CHANGED'; });
    Date.now = () => Date.parse(scheduledAt) + 610000;
    return { message: 'SIMULATED receipt', evidence: { simulation: true } };
  };
  const state = await f.tick(1000), [item] = state.items;
  assert.equal(state.config.enabled, false); assert.equal(item.status, 'submitted');
  assert.deepEqual(item.evidence, { simulation: true });
  assert.equal(Date.parse(item.submitStartedAt), Date.parse(item.scheduledAt) + 1000);
  assert.notEqual(item.approval.browserId, state.config.browserId);
});

test('发布执行权被另一个进程持有时保持排期，损坏的锁必须显示错误', async t => {
  const f = await reservedFixture(t);
  const release = await f.service.lease();
  const active = await f.tick(1000);
  assert.equal(active.scheduler.error, '');
  assert.match(active.scheduler.executionWait, /已有发布或回采/);
  assert.equal(active.items[0].status, 'approved');
  await release();
  const path = join(f.service.directory, 'runner.lock');
  await writeFile(path, '损坏的锁');
  const broken = await f.tick(8000);
  assert.equal(broken.scheduler.executionWait, undefined);
  assert.match(broken.scheduler.error, /执行锁无法识别/);
  assert.equal(await readFile(path, 'utf8'), '损坏的锁');
  assert.deepEqual(f.calls, []);
});

test('每日生产已经占用当天时继续等待，超过十分钟只清理旧审批，不碰浏览器', async t => {
  const f = await reservedFixture(t);
  const { scheduledAt, approval } = (await f.service.snapshot()).items[0];
  await mkdir(join(f.runtime, 'daily-production'));
  const run = { day: shanghaiDay(Date.parse(scheduledAt)), status:'submitted', binding:{ accountId: approval.accountId } };
  await writeFile(join(f.runtime,'daily-production','state.json'), JSON.stringify({ version:1, runs:[run] }));
  f.windows.acquire = async () => assert.fail('不能打开窗口');
  const waiting = await f.tick(2000);
  assert.match(waiting.scheduler.executionWait, /当天已提交/);
  assert.equal(waiting.scheduler.error, '');
  assert.equal(waiting.items[0].status, 'approved');
  const expired = await f.tick(600001);
  assert.equal(expired.items[0].status, 'missed');
  assert.equal(expired.items[0].startedAt, undefined);
  assert.equal(expired.scheduler.executionWait, undefined);
  assert.equal(expired.scheduler.error, '');
  assert.deepEqual(f.calls, []);
});

test('窗口清理异常时仍释放执行锁，保留已经写入的提交回执', async t => {
  const f = await reservedFixture(t);
  f.windows.acquire = async () => async () => { throw new Error('测试清理异常'); };
  f.service.publisher.publish = async (item, hooks) => {
    await hooks.beforeUpload(); await hooks.uploaded(); await hooks.beforeSubmit();
    f.calls.push(item.id);
    return { message:'测试回执', evidence:{simulated:true} };
  };
  await assert.rejects(f.tick(1000), /测试清理异常/);
  assert.equal(f.service.busy, false);
  const next = await f.tick(2000);
  assert.equal(next.items[0].status, 'submitted');
  assert.deepEqual(next.items[0].evidence, {simulated:true});
  assert.deepEqual(f.calls, [f.id]);
  await (await f.service.lease())();
});

test('持久预约在认领前失效时保留原审批，下一次调度仍可使用', async t => {
  const f = await reservedFixture(t), acquire = f.windows.acquire.bind(f.windows);
  f.windows.acquire = async (...args) => {
    const ticket = await acquire(...args);
    assert.equal(typeof ticket.verify, 'function');
    ticket.verify = async () => { throw Object.assign(new Error('changed'), { code: 'BROWSER_WINDOW_BUSY' }); };
    return ticket;
  };
  const before = await f.service.snapshot(), waiting = await f.tick(1000);
  assert.equal(waiting.revision, before.revision);
  assert.match(waiting.scheduler.windowWait, /正在使用窗口/);
  assert.deepEqual(f.calls, []);
  assert.equal(f.windows.status().busy, false);
  f.windows.acquire = acquire;
  const done = await f.tick(15000);
  assert.equal(done.items[0].status, 'submitted');
  assert.deepEqual(f.calls, [f.id]);
});

test('busy browser defers the original approval without marking a run or uploading twice', async t => {
  const f = await reservedFixture(t);
  const release = await f.windows.acquire();
  const before = await f.service.snapshot();
  const waiting = await f.tick(1000);
  assert.equal(waiting.revision, before.revision);
  assert.equal(waiting.config.enabled, true);
  assert.match(waiting.scheduler.windowWait, /窗口/);
  assert.equal(waiting.items[0].status, 'approved');
  assert.equal(waiting.items[0].startedAt, undefined);
  assert.equal(waiting.items[0].browserUpload, undefined);
  assert.deepEqual(f.calls, []);
  release();
  const done = await f.tick(15000);
  assert.equal(done.items[0].status, 'submitted');
  assert.equal(done.scheduler.windowWait, undefined);
  await f.tick(30000);
  assert.deepEqual(f.calls, [f.id]);
  assert.deepEqual(f.windows.status(), { busy: false, cleanupPending: false });
});

test('missing stop acknowledgement never extends the original grace period', async t => {
  const f = await reservedFixture(t);
  const release = await f.windows.acquire();
  let checks = 0;
  release(async () => { checks++; return false; });
  const waiting = await f.tick(1000);
  assert.equal(waiting.items[0].status, 'approved');
  assert.match(waiting.scheduler.windowWait, /尚未确认关闭/);
  const missed = await f.tick(11 * 60000);
  assert.equal(missed.items[0].status, 'missed');
  assert.equal(missed.items[0].startedAt, undefined);
  assert.equal(missed.scheduler.windowWait, undefined);
  assert.equal(checks, 1);
  assert.deepEqual(f.calls, []);
});

test('failed queue claim cannot trigger an upload or manufacture a second write to a running record', async t => {
  const f = await reservedFixture(t);
  const write = f.service.store.atomicWrite.bind(f.service.store);
  let failed = false, followupChanges = 0;
  const update = f.service.store.update.bind(f.service.store);
  f.service.store.update = (...args) => { if (failed) followupChanges++; return update(...args); };
  f.service.store.atomicWrite = async (path, raw) => {
    if (!failed && path === f.service.store.path && JSON.parse(raw).items[0].status === 'running') {
      failed = true;
      throw new Error('isolated claim failure');
    }
    return write(path, raw);
  };
  const before = await f.tick(1000);
  assert.equal(failed, true);
  assert.equal(followupChanges, 0);
  assert.equal(before.items[0].status, 'approved');
  assert.deepEqual(f.calls, []);
  assert.equal(f.windows.status().busy, false);
  assert.equal((await f.tick(15000)).items[0].status, 'submitted');
  assert.deepEqual(f.calls, [f.id]);
});

test('排期与历史上传或提交凭据冲突时，调度在占用窗口前暂停并保留原审批', async t => {
  const f = await fixture(t), { id } = await f.importAI();
  const approval = await f.approve(id), at = approval.scheduledAt;
  const calls = [];
  f.service.publisher = {
    windows: { acquire: async () => { calls.push('window'); throw new Error('unexpected window'); } },
    inspectAccount: async () => { calls.push('inspect'); return {accountId:'changed'}; },
    publish: async () => calls.push('publish')
  };
  const original = Date.now;
  try {
    for (const [delay, evidence] of [
      [1000, { submittedAt: at }], [1000, { submitStartedAt: at }],
      [1000, { browserUpload: {startedAt:at, effectState:'unknown'} }],
      [1000, { browserUpload: {uploadedAt:at, effectState:'none'} }],
      [1000, { platformTrackingRef:'queue:' + id }], [-60000, { openApiAttempts:[{startedAt:at}] }],
      [3600000, { evidence: {itemId:'retained'} }]
    ]) {
      Date.now = () => Date.parse(at) + delay;
      const stale = {...approval,...evidence};
      await f.service.store.update(state => { state.config.enabled = true; state.items[0] = stale; });
      await f.service.tick(); await f.service.tick();
      const state = await f.service.snapshot();
      assert.deepEqual(calls, [], JSON.stringify(evidence));
      assert.equal(state.config.enabled, false);
      assert.deepEqual(state.items[0], stale);
      await assert.rejects(f.service.cancel(id,state.revision), {status:409});
      await assert.rejects(f.service.settings({...state.config,dailyTime:'07:00'},state.revision), {status:409});
      await assert.rejects(f.service.connect(state.revision), {status:409});
      assert.equal((await f.service.snapshot()).revision, state.revision);
    }
  } finally { Date.now = original; }
});

test('退回待审批的上传记录须人工核实，清理后只归档旧凭据并允许新审批', async t => {
  const f = await fixture(t), { id } = await f.importAI();
  const approved = await f.approve(id), at = approved.scheduledAt;
  const stale = { status:'pending', browserUpload:{uploadedAt:at}, receipt:{attempt:1}, submittedAt:at,
    submitted:true, uploadStartedAt:at, uploadedAt:at, openApiAttempts:[{approvedAt:approved.approvedAt,startedAt:at}] };
  await f.service.store.update(state => Object.assign(state.items[0], stale));
  const prior = await f.service.snapshot();
  await assert.rejects(f.approve(id), {status:409});
  await assert.rejects(f.service.edit(id, {title:'新标题',caption:'另存'},prior.revision), {status:409});
  const input = { result:'not-published', confirmed:true };
  await assert.rejects(f.service.reconcile(id,input,prior.revision), /请先确认/);
  await f.service.reconcile(id,{...input,draftCleared:true},prior.revision);
  const next = await f.approve(id);
  assert.equal(next.status, 'approved');
  for (const [key, value] of Object.entries(stale)) {
    assert.deepEqual(next.reconciliationHistory[0].previous[key], value);
    if (key !== 'status') assert.equal(next[key], undefined);
  }
});

test('审批失效后保留人工核实的官方上传历史，不拦截已明确核实为未发布的旧尝试', async t => {
  const f = await fixture(t), { id } = await f.importAI();
  const old = '2025-05-03T00:20:00Z';
  const attempt = {startedAt:old, approvedAt:old, videoId:'old',sha256:'f'.repeat(64)};
  await f.service.store.update(state => {
    Object.assign(state.items[0], {openApiAttempts:[attempt],
      reconciliationHistory:[{result:'not-published',previous:{approvedAt:old,approval:{sha256:attempt.sha256}}}]});
  });
  const next = await f.approve(id);
  assert.deepEqual(next.openApiAttempts,[attempt]);
  assert.equal(next.status,'approved');
});

test('formal tick passes the AI declaration to publisher and keeps uncertain submissions protected', async t => {
  const f = await fixture(t), { id } = await f.importAI();
  const approved = await f.approve(id);
  let calls = 0;
  f.service.publisher = { publish: async (item, { guard, beforeSubmit }) => {
    calls++;
    assert.equal(item.approval.contentDeclaration, 'ai-generated');
    assert.equal(item.approval.sha256, approved.approval.sha256);
    await guard(); await beforeSubmit();
    throw new Error('fixture transport interruption after submit intent');
  } };
  await f.service.store.update(state => { state.config.enabled = true; });
  const originalNow = Date.now;
  Date.now = () => Date.parse(approved.scheduledAt) + 1000;
  try { await f.service.tick(); await f.service.tick(); }
  finally { Date.now = originalNow; }
  const saved = (await f.service.store.read()).value;
  assert.equal(calls, 1);
  assert.equal(saved.items[0].status, 'uncertain');
  assert.ok(saved.items[0].submitStartedAt);
  assert.equal(saved.config.enabled, false);
  await assert.rejects(f.approve(id), /不能再次批准/);
});
