import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { AutomationService } from '../server/automation-service.mjs';
import { fileIssue, importedRow, transferVideos } from '../public/automation-import.js';
import { defaultAutomation, draftQueueIssue, normalizeAutomation, draftPublishCopy, matchingLocalVideo } from '../shared/automation-model.mjs';

const bytes = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisomVIDEO-TEST')]);
const digest = createHash('sha256').update(bytes).digest('hex');
const file = { name: '橘猫🐈.mp4', size: bytes.length };
const stream = (body = bytes, length = body.length) => Object.assign(
  Readable.from([body.subarray(0, 1), body.subarray(1, 6), body.subarray(6)]),
  { headers: { 'content-length': String(length) } }
);

async function fixture(t) {
  const temp = await realpath(tmpdir()), dir = await mkdtemp(join(temp, 'doufeng-local-inbox-'));
  const service = new AutomationService(dir);
  service.publisher = { publish: () => assert.fail('no publisher in this fixture') };
  const inbox = join(dir, 'automation', 'inbox');
  t.after(async () => {
    await service.stop();
    assert.equal(dirname(resolve(dir)), temp);
    assert.match(basename(dir), /^doufeng-local-inbox-/);
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const read = () => service.snapshot();
  const send = async (request = stream(), input = {}) => service.importVideo(request, {
    name: file.name, requestId: randomUUID(), revision: (await read()).revision, ...input
  });
  return { dir, service, inbox, read, send };
}

test('选择视频无需设置目录，保持待审批并固定导入摘要，改名和归档都不会重复生成副本', async t => {
  const f = await fixture(t), requestId = randomUUID();
  const { added, id } = await f.send(stream(), { requestId });
  assert.equal(added, true);
  const first = await f.read(), [row] = first.items;
  assert.equal(row.title, '橘猫🐈');
  assert.equal(row.status, 'pending');
  assert.deepEqual(first.config, defaultAutomation().config);
  assert.deepEqual(row.localImport, { requestId, sha256: digest });
  assert.deepEqual(await readFile(row.sourcePath), bytes);
  assert.deepEqual(await f.service.preview(id), { directory: f.inbox, path: row.sourcePath });
  assert.deepEqual(await f.service.reviewAsset(id, first.revision), { sha256: digest, duplicate: false });
  await assert.rejects(f.send(stream(), { requestId }), { status: 409 });
  for (const archived of [false, true]) {
    if (archived) await f.service.organize({ action: 'archive', ids: [id], confirmed: true }, first.revision);
    assert.deepEqual(await f.send(stream(), { name: '改名.MOV' }), { added: false, id, archived });
    assert.deepEqual(await readdir(f.inbox), [basename(row.sourcePath)]);
  }
  const malformed = structuredClone(first);
  malformed.items.push({ ...row, id: randomUUID() });
  assert.throws(() => normalizeAutomation(malformed), /本机视频导入记录/);
});

test('独立导入不修改原扫描目录，审批前核实导入摘要和当前账号，换目录仍能预览已导入文件', async t => {
  const f = await fixture(t), folder = join(f.dir, 'originals');
  await mkdir(folder);
  const settings = { folder, browserId: 'fixture', dailyTime: '11:30' };
  await f.service.settings(settings, (await f.read()).revision);
  const { id } = await f.send();
  assert.equal((await f.read()).config.folder, folder);
  assert.deepEqual(await readdir(folder), []);
  await f.service.settings({ ...settings, folder: '' }, (await f.read()).revision);
  const preview = await f.service.preview(id);
  assert.equal(preview.directory, f.inbox);
  await f.service.store.update(state => Object.assign(state.config, {
    verifiedAt: new Date().toISOString(), accountId: 'fixture', reviewSince: '2020-01-01', reviewWorkspace: 'workspace'
  }));
  f.service.workspace = { read: async () => ({ value: { account: 'workspace' } }) };
  const before = await f.read();
  await f.service.approve(id, { accountId: 'fixture', reviewed: true, expectedSha256: digest,
    title: '猫猫', caption: '', scheduledAt: before.suggestedAt }, before.revision, true);
  const approved = await f.read();
  assert.equal(approved.items[0].approval.sha256, digest);
  assert.equal(approved.config.enabled, false);
  await f.service.start();
  await f.service.toggle(true, approved.revision);
  await f.service.toggle(false, (await f.read()).revision);
  await f.service.cancel(id, (await f.read()).revision);
  await f.service.store.update(s => { s.items[0].localImport.sha256 = 'b'.repeat(64); });
  await assert.rejects(f.service.reviewAsset(id, (await f.read()).revision), /导入时的视频不一致/);
});

test('中途断开、空文件、错误格式、长路径和超限输入不留队列记录或临时文件', async t => {
  const f = await fixture(t);
  for (const name of ['../x.mp4', 'D:\\x.mp4', 'file.png', '.webm', 'x'.repeat(255) + '.MOV', 'a\n.mp4']) {
    assert.ok(fileIssue({ ...file, name }));
    await assert.rejects(f.send(stream(), { name }), { status: 400 });
  }
  for (const length of [0, 4 * 1024 ** 3 + 1, NaN, -1]) {
    assert.ok(fileIssue({ ...file, size: length }));
    await assert.rejects(f.send(stream(bytes, length)), { status: 413 });
  }
  for (const input of [{ requestId: 'invalid' }, { revision: 'stale' }, { revision: undefined }])
    await assert.rejects(f.send(stream(), input));
  await assert.rejects(f.send(stream(Buffer.from('not a real mp4 file'))), /视频内容/);
  await assert.rejects(f.send(stream(bytes, bytes.length + 10)), /上传未完成/);
  await assert.rejects(f.send(stream(bytes, bytes.length - 1)), /超过/);
  const partial = Readable.from((async function* () { yield bytes.subarray(0, 10); throw new Error('interrupted'); })());
  partial.headers = { 'content-length': String(bytes.length) };
  await assert.rejects(f.send(partial), /interrupted/);
  assert.deepEqual(await readdir(f.inbox), []);
  assert.equal((await f.read()).items.length, 0);
});

test('导入期间另一个页面更新了队列，只保留其修改，导入结果不能覆盖或删除原有副本', async t => {
  const f = await fixture(t);
  const request = Readable.from((async function* () {
    yield bytes.subarray(0, 1);
    await f.service.store.update(s => { s.config.dailyTime = '19:00'; });
    yield bytes.subarray(1);
  })());
  request.headers = { 'content-length': String(bytes.length) };
  await assert.rejects(f.send(request), { status: 409 });
  assert.deepEqual(await readdir(f.inbox), []);
  assert.equal((await f.read()).config.dailyTime, '19:00');
  const update = f.service.update.bind(f.service);
  f.service.update = async (...args) => { await update(...args); throw new Error('post-commit'); };
  await assert.rejects(f.send(), /post-commit/);
  const { items } = await f.read();
  assert.equal(items.length, 1);
  assert.deepEqual(await readFile(items[0].sourcePath), bytes);
});

test('拒绝被替换的本机目录，不向链接目标写入文件', async t => {
  const f = await fixture(t);
  const elsewhere = join(f.dir, 'other');
  await mkdir(elsewhere);
  await writeFile(join(elsewhere, 'keep'), 'original');
  await mkdir(f.service.directory);
  await symlink(elsewhere, f.inbox, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.send(), /本机视频目录/);
  assert.deepEqual(await readdir(elsewhere), ['keep']);
});

test('本机视频先导入再以草稿送审，同片改名和归档仍指向原记录', async t => {
  const f = await fixture(t), asset = join(f.dir, 'newname.MP4');
  await writeFile(asset,bytes);
  const first = await f.send(), snapshot = await f.read();
  const draft = { draftId:'workbench-11', title:'改名送审', asset, aiGenerated:true };
  assert.equal(matchingLocalVideo(snapshot.items,digest)?.id, first.id);
  assert.equal(matchingLocalVideo(snapshot.items,undefined),undefined);
  for (const checked of [true,false]) {
    await assert.rejects(f.service.importDraft({ ...draft, ...(checked ? { expectedDraftSha256:digest } : {}) },
      snapshot.revision), err => err.status === 409 && /相同成片/.test(err.message));
  }
  assert.equal((await readdir(f.inbox)).length,1);
  assert.deepEqual((await f.read()).items,snapshot.items);
  const archive = await f.service.organize({ action:'archive', ids:[first.id], confirmed:true }, snapshot.revision);
  const archived = await f.read();
  assert.ok(archive && archived.items[0].queueArchivedAt);
  await f.service.settings({folder:f.dir,dailyTime:'20:00'}, archived.revision);
  await assert.rejects(f.service.importDraft({ ...draft, expectedDraftSha256:digest },(await f.read()).revision),/相同成片/);
  assert.equal((await f.read()).items.length,1);
});

test('队列送审文字和草稿预览一致，保留完整表情，清空话题不恢复旧内容', async t => {
  const f = await fixture(t), asset = join(f.dir,file.name);
  await writeFile(asset,bytes);
  const draft = { draftId:'long', title:'猫'.repeat(29) + '🐈!尾', caption:'  第一行\r\n第二行 ', tags:'#萌宠', asset };
  const copy = draftPublishCopy(draft);
  assert.equal(copy.shortened,true);
  assert.equal(copy.title,'猫'.repeat(29) + '🐈');
  assert.equal(copy.titleLength,32);
  assert.equal(copy.caption,'第一行\n第二行\n\n#萌宠');
  assert.equal(copy.captionLength,12);
  assert.equal(draftPublishCopy({ ...draft, hashtags:'',topics:'#旧标签' }).caption,'第一行\n第二行');
  assert.equal(draftPublishCopy({ caption:'正文 #宠物',tags:'#宠物' }).caption,'正文 #宠物');
  const initial = await f.read();
  await assert.rejects(f.service.importDraft({...draft,caption:'文'.repeat(996)},initial.revision),/1000/);
  await f.service.importDraft(draft, initial.revision);
  const [row] = (await f.read()).items;
  assert.equal(row.title,copy.title);
  assert.equal(row.caption,copy.caption);
});

test('待审批只返回同账号同文件的文案差异，按实际送审核对字数和话题，读取不改队列',async t=>{
  const f=await fixture(t),asset=join(f.dir,file.name);
  await writeFile(asset,bytes);
  const d={id:'manual-1',account:'甲',asset,format:'视频',platform:'douyin',localVideo:{path:asset,sha256:digest,size:bytes.length},
    pubTitle:'旧标题',aiGenerated:true,caption:'第一版',privateNotes:'不返回',localCovers:{path:'test'}};
  const wb={account:'甲',drafts:[d]};
  f.service.workspace={read:async()=>({value:structuredClone(wb)})};
  const {id}=await f.service.importDraft({...d,draftId:d.id},(await f.read()).revision);
  const snap=await f.read();
  const inspect=async(includeDraft=true)=>(await f.service.reviewAsset(id,snap.revision,undefined,{includeDraft})).draftReview;
  assert.equal(await inspect(),undefined);
  d.pubTitle='猫'.repeat(34); d.caption='第二版 #猫'; d.hashtags='#猫 #布偶';
  assert.equal(await inspect(false),undefined);
  const changes=await inspect();
  assert.deepEqual(changes,{title:'猫'.repeat(30),shortened:true,caption:'第二版 #猫\n\n#布偶'});
  d.caption='长'.repeat(1001);
  assert.deepEqual(Object.keys(await inspect()),['issue']);
  d.pubTitle='旧标题';d.caption='';d.hashtags='';
  assert.deepEqual(await inspect(),{caption:''});
  d.sourceProductId='no-product-copy';
  assert.equal(await inspect(),undefined);
  delete d.sourceProductId;
  for (const patch of [{account:'乙'},{asset:'renamed.mp4'},{platform:'bilibili'},{status:'待核实'}]) {
    wb.drafts=[{...d,...patch}];
    await assert.rejects(inspect(),{status:409});
  }
  wb.drafts=[d,d]; await assert.rejects(inspect(),{status:409});
  wb.drafts=[d];
  assert.deepEqual((await f.read()).items,snap.items);
});

test('无扫描文件夹时送审使用独立副本和内容摘要，重复选择同一个成片不会丢失原声明', async t => {
  const f = await fixture(t), asset = join(f.dir, file.name);
  await writeFile(asset, bytes);
  const draft = { draftId: 'draft-123', asset, title: '有原稿的短片', tags: '#小猫', aiGenerated: true };
  const { id } = await f.service.importDraft(draft, (await f.read()).revision);
  const first = await f.read(), [row] = first.items;
  assert.deepEqual(first.config, defaultAutomation().config);
  assert.equal(row.localDraftSha256, digest);
  assert.equal(row.localImport, undefined);
  assert.equal(row.caption, '#小猫');
  assert.equal(row.fileName, file.name);
  assert.equal(row.contentDeclaration, 'ai-generated');
  assert.deepEqual(await f.send(), { added: false, id, archived: false });
  assert.equal((await f.read()).items.length, 1);
  await f.service.settings({folder: f.dir, dailyTime: '20:00'}, (await f.read()).revision);
  const preview = await f.service.preview(id);
  assert.equal(preview.directory, f.inbox);
  assert.deepEqual(await readFile(preview.path), bytes);
  assert.deepEqual(await f.service.reviewAsset(id, (await f.read()).revision), { sha256: digest, duplicate: false });
  await f.service.store.update(s => { s.items[0].localDraftSha256 = 'c'.repeat(64); });
  await assert.rejects(f.service.reviewAsset(id, (await f.read()).revision), /视频不一致/);
  await assert.rejects(f.service.store.update(s => { s.items[0].sourceDraftId = ''; }), /送审草稿/);
});

test('队列不可读、无账号、工作区不符和容量不足分别给出送审原因', () => {
  const q = defaultAutomation();
  assert.match(draftQueueIssue(undefined, '账号'), /无法读取/);
  assert.match(draftQueueIssue(q, ''), /工作区/);
  assert.equal(draftQueueIssue(q, '账号'), '');
  q.config.reviewWorkspace = '另一个账号';
  assert.match(draftQueueIssue(q, '账号'), /工作区/);
  q.items = Array.from({ length: 2000 }, () => ({}));
  assert.match(draftQueueIssue(q, '另一个账号'), /已满/);
  q.items[0].queueArchivedAt = new Date().toISOString();
  assert.equal(draftQueueIssue(q, '另一个账号'), '');
});

test('恢复丢失的副本保留原编号、已写文案和声明，改名原件断线可按修复编号核对', async t => {
  const f = await fixture(t), { id } = await f.send();
  const content = { title: '已修改标题', caption: '已保存内容', contentDeclaration: 'ai-generated' };
  await f.service.edit(id, content, (await f.read()).revision);
  const pending = await f.read(), [original] = pending.items;
  const kept = join(f.dir, 'moved.mp4');
  await rename(original.sourcePath, kept);
  await assert.rejects(f.service.preview(id), /原文件恢复/);
  const input = { ...file, name: '同一个视频改名.mp4' };
  let calls = 0, receiptId;
  const result = await transferVideos([input], pending, {
    signal: new AbortController().signal, report() {}, read: f.read,
    async send({ name }, requestId, revision) {
      calls++; receiptId = requestId;
      const receipt = await f.send(stream(), { name, requestId, revision, receiptOnly: true });
      assert.deepEqual(receipt.result, { added: false, repaired: true, id });
      assert.equal(receipt.item.id, id);
      throw new Error('response lost');
    }
  });
  assert.equal(calls, 1);
  assert.equal(result.problem, '');
  assert.deepEqual(result.added, []);
  assert.deepEqual(result.repaired, [id]);
  assert.equal(result.snapshot.items.length, 1);
  const [saved] = result.snapshot.items;
  assert.notEqual(saved.sourcePath, original.sourcePath);
  assert.deepEqual(await readFile(saved.sourcePath), bytes);
  assert.deepEqual(await readFile(kept), bytes);
  assert.equal(saved.localImport.repairs[0].requestId, receiptId);
  assert.equal(saved.localImport.repairs[0].fileName, input.name);
  assert.deepEqual({ ...saved, sourcePath: original.sourcePath, sourceMtime: original.sourceMtime,
    localImport: { ...saved.localImport, repairs: undefined } },
  { ...original, localImport: { ...original.localImport, repairs: undefined } });
  assert.deepEqual(await f.service.reviewAsset(id, result.snapshot.revision), { sha256: digest, duplicate: false });
  await assert.rejects(f.send(stream(), { requestId: receiptId.toUpperCase() }), { status: 409 });
  const invalid = structuredClone(result.snapshot);
  invalid.items[0].localImport.repairs.push({ ...saved.localImport.repairs[0] });
  assert.throws(() => normalizeAutomation(invalid), /本机视频导入记录/);
});

test('损坏的旧文件不会被覆盖，归档记录即使副本损坏也不自动恢复', async t => {
  const f = await fixture(t), { id } = await f.send();
  const first = await f.read(), [original] = first.items;
  await f.service.organize({ action: 'archive', ids: [id], confirmed: true }, first.revision);
  await writeFile(original.sourcePath, 'retained');
  assert.deepEqual(await f.send(), { added: false, id, archived: true });
  const archived = await f.read();
  assert.equal(archived.items[0].sourcePath, original.sourcePath);
  await f.service.organize({ action: 'restore', ids: [id], confirmed: true }, archived.revision);
  const result = await transferVideos([file], await f.read(), {
    signal: new AbortController().signal, report() {}, read: f.read,
    send: ({ name }, requestId, revision) => f.send(stream(), { name, requestId, revision, receiptOnly: true })
  });
  assert.deepEqual(result.repaired, [id]);
  assert.deepEqual(result.added, []);
  assert.deepEqual(result.duplicates, []);
  assert.equal(result.problem, '');
  assert.equal(await readFile(original.sourcePath, 'utf8'), 'retained');
  assert.deepEqual(await readFile(result.snapshot.items[0].sourcePath), bytes);
});

test('导入断线仅按编号、文件名、长度和哈希格式核对一次，不重发、不继续剩余批次', async () => {
  let writes = 0, reads = 0, id;
  const result = await transferVideos([file, file], { items: [], revision: 'start' }, {
    signal: new AbortController().signal, report() {},
    async send(_, requestId) { writes++; id = requestId; throw new Error('lost'); },
    async read() {
      reads++;
      return { revision: 'saved', items: [{ id: randomUUID(), fileName: file.name, sourceSize: file.size,
        localImport: { requestId: id, sha256: digest } }] };
    }
  });
  assert.deepEqual([writes, reads, result.added.length], [1, 1, 1]);
  assert.match(result.problem, /剩余视频/);
  assert.equal(importedRow(result.snapshot, randomUUID(), file), null);
  assert.equal(importedRow(result.snapshot, id, { ...file, size: 1 }), null);
  assert.equal(importedRow(result.snapshot, id, { ...file, name: 'other.mp4' }), null);
});

test('批量导入按实际写入版本逐条衔接，已有项保留原记录，仅批末同步一次完整队列', async t => {
  const f = await fixture(t), initial = await f.read();
  const files = [file, { ...file, name: '2.mp4' }, { ...file, name: '3.mp4' }];
  let reads = 0, last = initial.revision, writes = 0;
  const result = await transferVideos(files, initial, {
    signal: new AbortController().signal, report() {},
    async send(input, requestId, revision) {
      writes++;
      assert.equal(revision, last);
      const video = Buffer.from(bytes);
      if (writes === 3) video[video.length - 1] = 12;
      const receipt = await f.service.importVideo(stream(video), { receiptOnly: true, name: input.name, requestId, revision });
      assert.equal(receipt.items, undefined);
      assert.equal(receipt.result.added, writes !== 2);
      assert.equal(last === receipt.revision, writes === 2);
      last = receipt.revision;
      return receipt;
    },
    async read() { reads++; return f.read(); }
  });
  assert.deepEqual([writes, reads, result.added.length, result.duplicates.length], [3, 1, 2, 1]);
  assert.deepEqual(result.duplicates, result.added.slice(0, 1));
  assert.equal(result.problem, '');
  assert.equal(result.snapshot.revision, last);
  assert.deepEqual(result.snapshot.items, (await f.read()).items);
});

test('批量导入在别处变更队列或主动停止时保留已完成文件，不再写其他视频', async t => {
  for (const stop of [true, false]) {
    const f = await fixture(t), initial = await f.read();
    let writes = 0, reads = 0;
    const ctl = new AbortController(), notes = [];
    const result = await transferVideos([file, file, file], initial, {
      signal: ctl.signal, report(i, msg) { notes[i] = msg; },
      async send(input, requestId, revision) {
        writes++;
        const receipt = await f.service.importVideo(stream(), { receiptOnly: true, name: input.name, requestId, revision });
        if (stop) ctl.abort();
        else await f.service.store.update(state => { state.config.dailyTime = '22:30'; });
        return receipt;
      },
      async read() { reads++; return f.read(); }
    });
    assert.deepEqual([writes, reads, result.added.length, result.duplicates.length], [stop ? 1 : 2, 1, 1, 0]);
    assert.match(notes[0], /已导入/);
    assert.match(notes[1], stop ? /未开始/ : /未导入/);
    assert.match(notes[2], /未开始/);
    assert.equal(result.snapshot.revision, (await f.read()).revision);
    if (!stop) assert.equal(result.snapshot.config.dailyTime, '22:30');
  }
});

test('无法核对的回执即使包含部分匹配内容也不得冒充已导入', async () => {
  const report = [];
  const result = await transferVideos([file, file], { items: [], revision: 'start' }, {
    signal: new AbortController().signal,
    report(i, msg) { report[i] = msg; },
    async send(_, requestId) {
      return { result: { id: randomUUID(), added: true }, revision: 'a'.repeat(64), receiptOnly: true,
        item: { id: randomUUID(), localImport: { requestId, sha256: digest }, fileName: file.name, sourceSize: file.size } };
    },
    async read() { throw new Error('interrupted'); }
  });
  assert.deepEqual(result.added, []);
  assert.match(result.problem, /未能确认/);
  assert.match(report[0], /待核对/);
  assert.match(report[1], /未开始/);
});
