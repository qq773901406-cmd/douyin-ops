import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm, symlink, link, unlink, stat } from 'node:fs/promises';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createOriginalPosts } from '../server/original-posts.mjs';

const NOW = Date.parse('2026-12-15T04:00:00Z');
const PAST = '2026-12-07T20:00:00+08:00', FUTURE = '2027-01-01T20:00:00+08:00';
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(40)]);
const JPG = Buffer.from([255, 216, 255, 224, 0, 1, 2, 3]);
async function fixture(t) {
  const scratch = resolve('.codex_tmp'); await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'original-posts-')), runtime = join(root, 'runtime'); await mkdir(runtime);
  const service = createOriginalPosts({ runtimeDir: runtime, now: () => NOW });
  t.after(() => { const part = relative(scratch, root); assert.ok(part && !part.startsWith('..') && !isAbsolute(part)); return rm(root, { recursive: true, force: true }); });
  const writeBatch = async (posts, day = '20261204', extra = {}) => {
    const directory = join(runtime, 'douyin-daily-original', day), assets = join(directory, 'assets'); await mkdir(assets, { recursive: true });
    await writeFile(join(assets, 'cover.png'), PNG);
    const file = join(directory, 'publication-manifest.json'), manifest = { version: 1, account: { nickname: '测试昵称', displayId: 'public-test', openId: 'PRIVATE_OPEN_ID' }, posts: posts.map(post => ({ id: randomUUID(), title: '原始标题', caption: '原始正文', images: [join(assets, 'cover.png')], coverIndex: 0, contentDeclaration: 'ai-generated', status: 'prepared', submitted: false, proposedAt: PAST, ...post })), ...extra };
    await writeFile(file, JSON.stringify(manifest)); return { file, manifest, directory, assets };
  };
  const uploaded = async (bytes = PNG, extension = '.png') => {
    const directory = join(runtime, 'uploads'); await mkdir(directory, { recursive: true });
    const name = `${randomUUID()}-测试封面${extension}`, path = join(directory, name); await writeFile(path, bytes); return { name, path };
  };
  return { root, runtime, service, writeBatch, uploaded };
}

test('empty first read is stable, returns no invented posts and writes no state', async t => {
  const f = await fixture(t), first = await f.service.snapshot(), second = await f.service.snapshot();
  assert.deepEqual(first, second); assert.deepEqual(first.posts, []); assert.deepEqual(first.warnings, []); assert.match(first.revision, /^[a-f0-9]{64}$/);
  await assert.rejects(stat(join(f.runtime, 'original-posts')), { code: 'ENOENT' });
});

test('real manifest schema projects original statuses, metrics, cover and account without private fields or paths', async t => {
  const f = await fixture(t);
  await f.writeBatch([{ id: 'published', status: 'published', submitted: true, receipt: { verifiedAt: '2026-12-15T03:00:00Z', metrics: { views: 27, likes: 1, comments: 0, shares: 0, favorites: 0 }, token: 'PRIVATE_TOKEN' } }, { id: 'upload-blocked', status: 'upload-blocked' }, { id: '未提交稿件 / 特殊编号', status: 'prepared' }]);
  const snapshot = await f.service.snapshot(); assert.equal(snapshot.posts.length, 3);
  for (const post of snapshot.posts) { assert.match(post.key, /^[A-Za-z0-9_-]+$/); assert.equal(post.account, '测试昵称'); assert.equal(post.displayId, 'public-test'); assert.equal(post.aiGenerated, true); assert.equal(post.imageAvailable, true); assert.equal(post.coverUrl, `/api/original-posts/${post.key}/cover`); }
  const published = snapshot.posts[0]; assert.equal(published.status, 'published'); assert.equal(published.editable, false); assert.equal(published.submitted, true); assert.equal(published.metrics.views, 27); assert.equal(published.verifiedAt, '2026-12-15T03:00:00Z'); assert.equal(published.reschedulingRequired, false);
  assert.equal(snapshot.posts[1].status, 'upload-blocked'); assert.equal(snapshot.posts[1].editable, true); assert.equal(snapshot.posts[1].reschedulingRequired, true);
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE|runtime|assets|\.png|[A-Z]:\\/);
  const image = await f.service.image(published.key); assert.deepEqual(image.bytes, PNG); assert.equal(image.contentType, 'image/png');
});

test('bad batches and invalid rows are isolated while good batches remain available', async t => {
  const f = await fixture(t); await f.writeBatch([{}, { id: 'duplicate' }, { id: 'duplicate' }]);
  const bad = await f.writeBatch([{}], '20261205'); await writeFile(bad.file, '{broken PRIVATE_PATH');
  await f.writeBatch([{}], '20261206'); const snapshot = await f.service.snapshot();
  assert.equal(snapshot.posts.length, 2); assert.ok(snapshot.warnings.length >= 2); assert.doesNotMatch(JSON.stringify(snapshot.warnings), /PRIVATE_PATH|original-posts-|\.json/);
});

test('save and reset use separate local overrides and preserve past dates and original bytes', async t => {
  const f = await fixture(t), batch = await f.writeBatch([{}]), original = await readFile(batch.file);
  const before = await f.service.snapshot(), key = before.posts[0].key;
  const saved = await f.service.save({ key, title: '本地新标题', caption: '本地正文\n第二行', proposedAt: PAST }, before.revision);
  assert.equal(saved.posts[0].title, '本地新标题'); assert.equal(saved.posts[0].status, 'prepared'); assert.equal(saved.posts[0].modified, true); assert.equal(saved.posts[0].reschedulingRequired, true); assert.notEqual(saved.revision, before.revision);
  assert.deepEqual(await readFile(batch.file), original);
  const reset = await f.service.save({ key, reset: true }, saved.revision); assert.equal(reset.posts[0].title, '原始标题'); assert.equal(reset.posts[0].modified, false); assert.deepEqual(await readFile(batch.file), original);
  await assert.rejects(f.service.save({ key, reset: true, title: 'bad' }, reset.revision), { status: 400 });
});

test('stale concurrent edits and changed source receipts cannot overwrite new state', async t => {
  const f = await fixture(t), batch = await f.writeBatch([{}]);
  const first = await f.service.snapshot(), key = first.posts[0].key;
  const outcomes = await Promise.allSettled(['编辑甲', '编辑乙'].map(title => f.service.save({ key, title, caption: '新正文', proposedAt: '' }, first.revision)));
  assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1); assert.equal(outcomes.find(item => item.status === 'rejected').reason.status, 409);
  const edited = await f.service.snapshot();
  batch.manifest.posts[0].status = 'published'; batch.manifest.posts[0].submitted = true; batch.manifest.posts[0].receipt = { publiclyPublished: true, metrics: { views: 40 } }; await writeFile(batch.file, JSON.stringify(batch.manifest));
  await assert.rejects(f.service.save({ key, title: '不能覆盖', caption: '正文', proposedAt: '' }, edited.revision), { status: 409 });
  const current = await f.service.snapshot(); assert.equal(current.posts[0].title, '原始标题'); assert.equal(current.posts[0].metrics.views, 40); assert.equal(current.posts[0].editable, false); assert.equal(current.posts[0].modified, false); assert.ok(current.warnings.length);
  await assert.rejects(f.service.save({ key, reset: true }, current.revision), { status: 409 });
});

test('approval and uncertain submission evidence lock editing without falsely asserting successful submission', async t => {
  const f = await fixture(t); await f.writeBatch([{ approved: true }, { externalSubmissionAttempted: true }, { submissionIntentAt: '2026-12-14T10:00:00Z' }, { status: 'uncertain' }, { receipt: { source: 'observed-intent' } }, { status: 'unrecognized-status' }]);
  const snapshot = await f.service.snapshot();
  for (const post of snapshot.posts) { assert.equal(post.editable, false); assert.equal(post.submitted, false); await assert.rejects(f.service.save({ key: post.key, title: '编辑', caption: '正文', proposedAt: '' }, snapshot.revision), { status: 409 }); }
});

test('text and schedule validation is Unicode aware, preserves unchanged expired values and rejects new expired dates', async t => {
  const f = await fixture(t); await f.writeBatch([{}]); const snapshot = await f.service.snapshot(), key = snapshot.posts[0].key;
  const base = { key, title: '有效标题', caption: '有效正文', proposedAt: PAST };
  for (const patch of [{ title: '' }, { title: '猫'.repeat(21) }, { title: 'a\nb' }, { caption: '' }, { caption: '字'.repeat(1001) }, { caption: 'x\0y' }, { proposedAt: '2027-01-01T20:00:00' }, { proposedAt: '2027-02-30T20:00:00Z' }, { proposedAt: '2026-12-01T00:00:00Z' }]) await assert.rejects(f.service.save({ ...base, ...patch }, snapshot.revision), { status: 400 });
  await assert.rejects(f.service.save(base), { status: 428 });
  const good = await f.service.save({ ...base, title: '🐱'.repeat(20), caption: '字'.repeat(1000), proposedAt: FUTURE }, snapshot.revision);
  assert.equal([...good.posts[0].title].length, 20); assert.equal(good.posts[0].reschedulingRequired, false);
});

test('covers reject traversal, outside roots, nonimages, broken files and untrusted keys', async t => {
  const f = await fixture(t), outside = join(f.root, 'secret.png'); await writeFile(outside, PNG);
  const batch = await f.writeBatch([{ images: [outside] }, { images: ['assets/../secret.png'] }, { images: ['assets/fake.png'] }, { images: ['assets/file.svg'] }, { images: ['assets/missing.png'] }]);
  await writeFile(join(batch.assets, 'fake.png'), 'NOT_AN_IMAGE'); await writeFile(join(batch.assets, 'file.svg'), '<svg/>');
  const snapshot = await f.service.snapshot();
  for (const post of snapshot.posts) { assert.equal(post.imageAvailable, false); await assert.rejects(f.service.image(post.key), { status: 404 }); }
  for (const key of ['../secret', 'x/y', '%2e%2e', '__unknown__']) await assert.rejects(f.service.image(key), { status: 404 });
});

test('hard linked media and linked asset directories are never served', async t => {
  const f = await fixture(t), batch = await f.writeBatch([{ images: ['assets/hard.png'] }]);
  await link(join(batch.assets, 'cover.png'), join(batch.assets, 'hard.png'));
  let current = await f.service.snapshot(); assert.equal(current.posts[0].imageAvailable, false); await assert.rejects(f.service.image(current.posts[0].key), { status: 404 });
  const external = join(f.root, 'external'); await mkdir(external); await writeFile(join(external, 'cover.png'), PNG);
  const linkedBatch = join(f.runtime, 'douyin-daily-original', '20261207'); await mkdir(linkedBatch);
  await writeFile(join(linkedBatch, 'publication-manifest.json'), JSON.stringify({ posts: [{ id: 'linked', title: '标题', caption: '正文', status: 'prepared', images: ['assets/cover.png'] }] }));
  await symlink(external, join(linkedBatch, 'assets'), process.platform === 'win32' ? 'junction' : 'dir');
  current = await f.service.snapshot(); assert.ok(current.posts.every(post => !post.imageAvailable));
});

test('new draft snapshots only an uploaded image, supports edits/reset and survives source upload removal', async t => {
  const f = await fixture(t), upload = await f.uploaded(JPG, '.jpg'), before = await f.service.snapshot();
  const result = await f.service.create({ title: '新的原创', caption: '这是本地草稿', proposedAt: FUTURE, aiGenerated: true, account: '本地昵称', assetName: upload.name }, before.revision);
  const post = result.posts.find(item => item.key === result.createdKey); assert.ok(post); assert.equal(post.status, 'draft'); assert.equal(post.editable, true); assert.equal(post.submitted, false); assert.equal(post.modified, false); assert.equal(post.account, '本地昵称'); assert.equal(post.displayId, '');
  await unlink(upload.path); assert.deepEqual((await f.service.image(post.key)).bytes, JPG);
  const saved = await f.service.save({ key: post.key, title: '编辑新稿', caption: '新正文', proposedAt: '' }, result.revision);
  assert.equal(saved.posts[0].modified, true);
  const reset = await f.service.save({ key: post.key, reset: true }, saved.revision); assert.equal(reset.posts[0].title, '新的原创'); assert.equal(reset.posts[0].proposedAt, FUTURE);
  const restarted = createOriginalPosts({ runtimeDir: f.runtime, now: () => NOW }); assert.deepEqual(await restarted.snapshot(), reset);
});

test('new draft refuses paths, forged types, reused stale revisions and symlinked upload directories', async t => {
  const f = await fixture(t), upload = await f.uploaded(), before = await f.service.snapshot();
  const input = { title: '新稿', caption: '正文', proposedAt: '', aiGenerated: false, account: '', assetName: upload.name };
  for (const assetName of [upload.path, '../' + upload.name, 'fake.png', upload.name + ':secret', '\\server\\file.png']) await assert.rejects(f.service.create({ ...input, assetName }, before.revision), { status: 400 });
  const falseImage = await f.uploaded(Buffer.from('credential text')); await assert.rejects(f.service.create({ ...input, assetName: falseImage.name }, before.revision), { status: 400 });
  await f.service.create(input, before.revision); await assert.rejects(f.service.create(input, before.revision), { status: 409 });
  const other = await fixture(t), external = join(other.root, 'external-uploads'); await mkdir(external); await writeFile(join(external, upload.name), PNG);
  await symlink(external, join(other.runtime, 'uploads'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(other.service.create(input, (await other.service.snapshot()).revision), { status: 400 });
});

test('broken local overrides do not hide source receipts or get overwritten on save', async t => {
  const f = await fixture(t); await f.writeBatch([{ status: 'published', submitted: true, receipt: { metrics: { views: 27 } } }, {}]);
  const directory = join(f.runtime, 'original-posts'); await mkdir(directory); const path = join(directory, 'drafts.json'); await writeFile(path, '{broken-private-path');
  const snapshot = await f.service.snapshot(); assert.equal(snapshot.posts.length, 2); assert.equal(snapshot.posts[0].metrics.views, 27); assert.ok(snapshot.posts.every(post => !post.editable)); assert.equal(snapshot.warnings.length, 1);
  await assert.rejects(f.service.save({ key: snapshot.posts[1].key, title: '标题', caption: '正文', proposedAt: '' }, snapshot.revision), { status: 503 }); assert.equal(await readFile(path, 'utf8'), '{broken-private-path');
  assert.doesNotMatch(JSON.stringify(snapshot), /broken-private-path/);
});
