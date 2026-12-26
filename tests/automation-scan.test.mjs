import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AutomationService } from '../server/automation-service.mjs';
import { addScannedVideos, scanVideoFolder } from '../server/automation-scan.mjs';
import { mergeQueueRows, queueItems, queueToolbar, organizeOptions, organizeMarkup } from '../public/automation-queue.js';
import { activeQueueCount, canArchivePublication, defaultAutomation, normalizeAutomation } from '../shared/automation-model.mjs';

test('增量刷新只复用同一版的队列行，不能残留旧冲突、授权或账号状态', () => {
  const before = { revision: 'A', items: [{ id: 1 }], events: [{ message: '旧记录' }],
    workspaceMismatch: true, scheduleProblem: '损坏', openApi: { ready: true }, browserConnected: true };
  const live = { revision: 'A', reuseQueueRows: true, dailyConflict: false, config: { enabled: true } };
  const result = mergeQueueRows(before, live);
  assert.deepEqual(result, { items: before.items, events: before.events,
    revision: 'A', dailyConflict: false, config: { enabled: true } });
  assert.equal(result.items, before.items);
  assert.equal(result.events, before.events);
  for (const old of [null, { ...before, revision: 'B' }, { ...before, items: undefined }, { ...before, events: null }])
    assert.throws(() => mergeQueueRows(old, live), /刷新完整记录/);
  assert.equal(mergeQueueRows(undefined, before), before);
});

async function setup(t) {
  const temp = resolve(fileURLToPath(new URL('../.codex_tmp/', import.meta.url)));
  await mkdir(temp, { recursive: true });
  const runtime = await mkdtemp(join(temp, 'scan-'));
  const folder = join(runtime, 'inbox');
  await mkdir(folder);
  const service = new AutomationService(runtime);
  const state = defaultAutomation();
  state.config.folder = folder;
  await service.store.replace(state);
  t.after(async () => {
    assert.equal(dirname(runtime), temp);
    await rm(runtime, { recursive: true, force: true, maxRetries: 3 });
  });
  return { runtime, folder, service, scan: async () => service.scan((await service.snapshot()).revision) };
}

test('扫描保留文件顺序，跳过空文件与嵌套目录，只新增有变化的版本', async t => {
  const { folder, service, scan } = await setup(t);
  await mkdir(join(folder, 'nested'));
  await writeFile(join(folder, 'nested', 'hidden.mp4'), 'skip');
  await writeFile(join(folder, 'ignored.txt'), 'skip');
  await writeFile(join(folder, '空文件.mp4'), '');
  await writeFile(join(folder, '场景10.MOV'), 'a');
  await writeFile(join(folder, '场景2.WebM'), 'b');
  await writeFile(join(folder, '场景1.mp4'), 'c');
  const first = await scan();
  assert.deepEqual([first.found, first.added, first.existing], [4, 3, 0]);
  assert.equal(first.skipped.length, 1);
  assert.deepEqual(Object.keys(first.skipped[0]), ['fileName', 'reason']);
  assert.match(first.skipped[0].reason, /空文件/);
  const before = await service.snapshot();
  assert.deepEqual(before.items.map(row => row.id), first.newIds);
  assert.deepEqual(before.items.map(row => row.title), ['场景1', '场景2', '场景10']);
  const second = await scan();
  assert.deepEqual([second.added, second.existing, second.newIds], [0, 3, []]);
  assert.deepEqual((await service.snapshot()).items, before.items);
  await writeFile(join(folder, '场景1.mp4'), 'new version');
  const third = await scan();
  assert.deepEqual([third.added, third.existing, third.newIds.length], [1, 2, 1]);
  const after = await service.snapshot();
  assert.deepEqual(after.items.slice(0, 3), before.items);
  assert.equal(after.items.at(-1).status, 'pending');
  assert.equal(after.config.enabled, false);
  await assert.rejects(service.scan(before.revision), { status: 409 });
  await assert.rejects(scanVideoFolder(service.directory, service.directory), /不能扫描/);
  await assert.rejects(scanVideoFolder(join(folder, 'gone'), service.directory), /无法读取/);
});

test('从工作台导入的副本在复制中、导入后和校验失败时都不能作为无声明视频重新扫描', async t => {
  const { runtime, folder, service, scan } = await setup(t);
  const asset = join(runtime, 'draft.mp4');
  await writeFile(asset, 'only fixture bytes');
  const draft = { draftId: 'one', title: '橘猫', aiGenerated: true, asset };
  const duringCopy = async target => {
    assert.notEqual(dirname(target), folder);
    assert.equal((await scanVideoFolder(folder, service.directory)).found, 0);
    await assert.rejects(scanVideoFolder(dirname(target), service.directory), /不能扫描/);
  };
  await service.importDraft(draft, (await service.snapshot()).revision, duringCopy);
  assert.equal((await scan()).added, 0);
  const before = await service.snapshot();
  assert.equal(before.items[0].contentDeclaration, 'ai-generated');
  assert.ok((await service.preview(before.items[0].id)).path.endsWith('.mp4'));
  await assert.rejects(service.importDraft({ ...draft, draftId: 'two' }, before.revision,
    async target => { await writeFile(target, 'changed'); }), /发生变化|已变化/);
  assert.deepEqual((await service.snapshot()).items, before.items);
  assert.deepEqual(await readdir(dirname(before.items[0].sourcePath)), [before.items[0].fileName]);
});

test('旧版目录中覆盖过的草稿不会变成无声明的独立稿件', () => {
  const file = { sourcePath: '/data/video.mp4', sourceSize: 2, sourceMtime: 3, fileName: 'video.mp4' };
  const state = { items: [{ ...file, sourceSize: 1, sourceDraftId: 'draft', contentDeclaration: 'ai-generated' }] };
  const report = addScannedVideos(state, { files: [file], found: 1, skipped: [] });
  assert.deepEqual([report.added, report.existing, report.skipped.length], [0, 0, 1]);
  assert.equal(state.items.length, 1);
  assert.match(report.skipped[0].reason, /原稿/);
});

test('导入失败只回收本次新建的空目录，保留已有的空目录与同时写入的其他文件', async t => {
  const { runtime, folder, service } = await setup(t);
  const asset = join(runtime, 'fixture.mp4');
  await writeFile(asset, 'test');
  const draft = { draftId: 'a', asset };
  const { revision } = await service.snapshot();
  await assert.rejects(service.importDraft(draft, revision, async () => { throw new Error('stop'); }), /stop/);
  assert.deepEqual(await readdir(folder), []);
  const path = join(folder, '.doufeng-drafts');
  await assert.rejects(service.importDraft(draft, revision, async target => {
    await writeFile(join(dirname(target), 'other.txt'), 'keep');
    throw new Error('stop');
  }), /stop/);
  assert.deepEqual(await readdir(path), ['other.txt']);
  const second = await setup(t);
  const existing = join(second.folder, '.doufeng-drafts');
  await mkdir(existing);
  await assert.rejects(second.service.importDraft(draft, (await second.service.snapshot()).revision,
    async () => { throw new Error('stop'); }), /stop/);
  assert.deepEqual(await readdir(existing), []);
});

test('批次含 500 条时去重、截取中文与 emoji 标题，达到容量上限后整批保留原状', () => {
  const state = defaultAutomation();
  const generate = n => ({ fileName: '橘'.repeat(29) + '🐈 ' + n + '.mp4', sourceSize: n + 1, sourceMtime: 1, sourcePath: '/local/' + n });
  const batch = start => ({ files: Array.from({ length: 500 }, (_, n) => generate(n + start)), skipped: [], found: 500 });
  for (let i = 0; i < 4; i++) assert.equal(addScannedVideos(state, batch(i * 500)).newIds.length, 500);
  assert.equal(state.items[0].title, '橘'.repeat(29) + '🐈');
  assert.equal(addScannedVideos(state, batch(0)).existing, 500);
  const previous = structuredClone(state);
  assert.throws(() => addScannedVideos(state, batch(1501)), /2000/);
  assert.deepEqual(state, previous);
});

test('归档后仍识别原文件，历史和归档分别可查，恢复时文案和状态逐项一致', async t => {
  const { service, folder, scan } = await setup(t);
  await writeFile(join(folder, '猫.mp4'), 'test-data');
  const { newIds: ids } = await scan();
  const before = await service.snapshot();
  const act = (action, revision) => service.organize({ action, confirmed: true, ids }, revision);
  assert.deepEqual(await act('archive', before.revision), { action: 'archive', count: 1 });
  const archived = await service.snapshot();
  assert.ok(Date.parse(archived.items[0].queueArchivedAt));
  assert.deepEqual(archived.config, before.config);
  for (const filter of ['active', 'history', 'all', 'added']) {
    assert.deepEqual(queueItems(archived.items, archived.config, filter, '', new Set(ids)), []);
  }
  assert.deepEqual(queueItems(archived.items, archived.config, 'archived', '猫'), archived.items);
  await assert.rejects(service.edit(ids[0], { title: '修改', caption: '' }, archived.revision), { status: 409 });
  await assert.rejects(service.approve(ids[0], { reviewed: true }, archived.revision), { status: 409 });
  await assert.rejects(service.reviewAsset(ids[0], archived.revision), { status: 409 });
  await assert.rejects(act('restore', before.revision), { status: 409 });
  await assert.rejects(act('archive', archived.revision), { status: 409 });
  const rescan = await scan();
  assert.deepEqual([rescan.added, rescan.existing, rescan.alreadyArchived], [0, 1, 1]);
  await act('restore', (await service.snapshot()).revision);
  const after = await service.snapshot();
  assert.deepEqual(after.items, before.items);
  assert.deepEqual(after.config, before.config);
  assert.deepEqual(await readdir(folder), ['猫.mp4']);
});

test('归档不允许混入未核实或运行中的记录，非法输入、版本冲突和部分成功均不改队列', async t => {
  const { service, folder, scan } = await setup(t);
  for (const index of [1, 2]) await writeFile(join(folder, index + '.mp4'), 'video' + index);
  const { newIds: ids } = await scan();
  await service.store.update(state => { Object.assign(state.items[1], { status: 'failed', submitStartedAt: new Date().toISOString() }); });
  const before = await service.snapshot(), request = { action: 'archive', confirmed: true, ids };
  for (const patch of [{}, { ids: [] }, { ids: [ids[0], ids[0]] }, { ids: [ids[0], 'f'.repeat(36)] },
    { ids: [ids[0]], confirmed: false }, { ids: [ids[0]], override: true }, { action: 'delete' }]) {
    await assert.rejects(service.organize({ ...request, ...patch }, before.revision));
  }
  assert.equal((await service.snapshot()).revision, before.revision);
  assert.throws(() => normalizeAutomation({ ...before, items: before.items.map(item => ({ ...item, queueArchivedAt: new Date().toISOString() })) }), /归档/);
  for (const status of ['approved', 'running', 'submitted', 'uncertain'])
    assert.equal(canArchivePublication({ status }), false);
  for (const signal of ['evidence', 'observedSubmission', 'platformReview', 'publishedUrl', 'submitStartedAt', 'openApiSubmission', 'boundUrl'])
    assert.equal(canArchivePublication({ status: 'failed', [signal]: 'unknown' }), false);
  assert.equal(canArchivePublication({ status: 'failed', browserUpload: { startedAt: 1, effectState: 'unknown' } }), false);
  assert.equal(canArchivePublication({ status: 'failed', browserUpload: { startedAt: 1, effectState: 'none' } }), true);
  const { candidates, limit } = organizeOptions(before, before.items, false);
  assert.deepEqual(candidates, [before.items[0]]);
  const markup = organizeMarkup([{ ...candidates[0], title: '</b><img>', fileName: '<img>.mp4' }], false, limit, false);
  assert.doesNotMatch(markup, /<img>| checked/);
  assert.match(markup, /&lt;img&gt;/);
});

test('只将未归档条目计入 2000 条上限，恢复不能挤掉其他记录', () => {
  const state = defaultAutomation();
  const files = Array.from({ length: 2000 }, (_, i) => ({
    sourcePath: '/video/' + i, sourceSize: 2, sourceMtime: 1, fileName: i + '.mp4'
  }));
  addScannedVideos(state, { files, found: files.length, skipped: [] });
  state.items[0].queueArchivedAt = new Date().toISOString();
  assert.equal(activeQueueCount(state.items), 1999);
  assert.equal(organizeOptions(state, state.items, true).limit, 1);
  addScannedVideos(state, { files: [{ ...files[0], sourcePath: '/video/other' }], found: 1, skipped: [] });
  assert.equal(activeQueueCount(state.items), 2000);
  assert.equal(state.items.length, 2001);
  assert.equal(organizeOptions(state, state.items, true).limit, 0);
});

test('查找视频支持中英文多词与全角输入，当前筛选始终约束历史记录', () => {
  const items = [
    { id: 'old', createdAt: '2020-01-01T00:01:00Z', status: 'pending', title: '跳舞猫' },
    { id: 'new', createdAt: '2026-01-01T00:01:00Z', status: 'pending', title: '跳舞猫', fileName: 'Scene2.MOV', caption: '爪子' },
    { id: 'pub', createdAt: '2026-01-01T00:01:00Z', status: 'published', approval: { accountId: 'abc' }, publishedUrl: 'https://www.douyin.com/video/4567' }
  ];
  const query = (filter, term) => queueItems(items, { reviewSince: '2026-01-01' }, filter, term, new Set(['new', 'old'])).map(i => i.id);
  assert.deepEqual(query('active', '跳舞猫'), ['new']);
  assert.deepEqual(query('added', '爪子  ＳＣＥＮＥ２'), ['new']);
  assert.deepEqual(query('history', '跳舞猫'), ['old']);
  assert.deepEqual(query('history', 'ABC 4567'), ['pub']);
  assert.deepEqual(query('all', ''), ['new', 'pub']);
  assert.deepEqual(query('approved', ''), []);
  const html = queueToolbar({ config: { folder: true }, search: '"><img>', scan: {
    found: 2, added: 1, existing: 0, skipped: [{ fileName: '<img>.mp4', reason: '空文件' }], newIds: new Set(['new']) } });
  assert.ok(html.includes('&lt;img&gt;.mp4'));
  assert.doesNotMatch(html, /<img>/);
});
