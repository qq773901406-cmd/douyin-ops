import test from 'node:test';
import assert from 'node:assert/strict';
import { beijing, dayOf, displayTime, formatCount, monthGrid, nextSlot, postState, workSeries } from '../public/editorial-model.js';
import { packPost, exportPost } from '../public/post-pack.js';

// Read both ZIP directories independently of the writer. Keep the CRC reference
// bit-by-bit instead of sharing the implementation's lookup table.
function checksum(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  }
  return (value ^ 0xffffffff) >>> 0;
}
async function unpackStored(blob) {
  const bytes = Buffer.from(await blob.arrayBuffer());
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50, 'end-of-central-directory signature');
  assert.equal(bytes.readUInt16LE(end + 4), 0, 'single disk');
  assert.equal(bytes.readUInt16LE(end + 6), 0);
  assert.equal(bytes.readUInt16LE(end + 20), 0, 'no archive comment');
  const count = bytes.readUInt16LE(end + 10), directoryStart = bytes.readUInt32LE(end + 16);
  assert.equal(bytes.readUInt16LE(end + 8), count);
  assert.equal(directoryStart + bytes.readUInt32LE(end + 12), end);
  const files = new Map(); let cursor = directoryStart;
  for (let i = 0; i < count; i++) {
    assert.equal(bytes.readUInt32LE(cursor), 0x02014b50, 'central directory signature');
    assert.equal(bytes.readUInt16LE(cursor + 8), 0x800, 'UTF-8 filenames, no encryption or descriptor');
    assert.equal(bytes.readUInt16LE(cursor + 10), 0, 'stored compression');
    const crc = bytes.readUInt32LE(cursor + 16), size = bytes.readUInt32LE(cursor + 20);
    assert.equal(bytes.readUInt32LE(cursor + 24), size);
    const nameSize = bytes.readUInt16LE(cursor + 28), extraSize = bytes.readUInt16LE(cursor + 30), commentSize = bytes.readUInt16LE(cursor + 32);
    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameSize), name = nameBytes.toString('utf8');
    assert.equal(files.has(name), false, 'no duplicate archive names');
    const local = bytes.readUInt32LE(cursor + 42);
    assert.equal(bytes.readUInt32LE(local), 0x04034b50, 'local file signature');
    assert.equal(bytes.readUInt16LE(local + 6), 0x800);
    assert.equal(bytes.readUInt16LE(local + 8), 0);
    assert.equal(bytes.readUInt32LE(local + 14), crc);
    assert.equal(bytes.readUInt32LE(local + 18), size);
    assert.equal(bytes.readUInt32LE(local + 22), size);
    assert.equal(bytes.readUInt16LE(local + 26), nameSize);
    assert.deepEqual(bytes.subarray(local + 30, local + 30 + nameSize), nameBytes);
    const dataStart = local + 30 + nameSize + bytes.readUInt16LE(local + 28);
    assert.ok(dataStart + size <= directoryStart, 'file data ends before central directory');
    const data = bytes.subarray(dataStart, dataStart + size);
    assert.equal(checksum(data), crc, `valid CRC for ${name}`);
    files.set(name, data);
    cursor += 46 + nameSize + extraSize + commentSize;
  }
  assert.equal(cursor, end, 'central directory has no stray bytes');
  return files;
}

const post = { title: '猫咪的周末', caption: '留一点时间发呆。\n#原创插画', aiGenerated: true, proposedAt: '2026-12-31T20:00:00+08:00' };
const pixels = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 17, 126]);

test('ZIP exports open as three UTF-8 entries with exact original bytes, text and independently verified CRCs', async () => {
  assert.equal(checksum(new TextEncoder().encode('123456789')), 0xcbf43926, 'standard CRC-32 test vector');
  const before = pixels.slice(), blob = packPost(post, pixels, 'image/png');
  assert.equal(blob.type, 'application/zip');
  const entries = await unpackStored(blob);
  assert.deepEqual([...entries.keys()], ['图片.png', '文案.txt', '说明.txt']);
  assert.deepEqual(entries.get('图片.png'), Buffer.from(pixels));
  assert.deepEqual(pixels, before);
  assert.equal(entries.get('文案.txt').toString('utf8'), '\ufeff猫咪的周末\r\n\r\n留一点时间发呆。\n#原创插画');
  const notice = entries.get('说明.txt').toString('utf8');
  assert.match(notice, /包含 AI 生成内容/);
  assert.match(notice, /2026-12-31T20:00:00\+08:00/);
  assert.match(notice, /不代表投稿结果/);
});

test('ZIP accepts JPEG and WebP without renaming or altering bytes and describes unscheduled non-AI content', async () => {
  for (const [type, filename] of [['image/jpeg', '图片.jpg'], ['image/webp', '图片.webp']]) {
    const files = await unpackStored(packPost({ title: '原图', caption: '', aiGenerated: false }, pixels, type));
    assert.deepEqual(files.get(filename), Buffer.from(pixels));
    const text = files.get('说明.txt').toString('utf8');
    assert.match(text, /请在投稿前核对内容声明/); assert.match(text, /暂无计划时间/); assert.doesNotMatch(text, /包含 AI 生成/);
  }
});

test('ZIP rejects missing bytes and unsupported media before producing a download', () => {
  for (const bytes of [undefined, null, new Uint8Array()]) assert.throws(() => packPost(post, bytes, 'image/png'), /没有可导出的图片/);
  for (const type of ['image/gif', 'text/html', '', null]) assert.throws(() => packPost(post, pixels, type), /没有可导出的图片/);
});

function exportFixture(t) {
  const previous = { fetch: globalThis.fetch, document: globalThis.document, setTimeout: globalThis.setTimeout, create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  const requests = [], downloads = [], blobs = [], timers = [], revoked = [];
  let response = new Response(pixels, { headers: { 'Content-Type': 'image/png' } });
  globalThis.fetch = async (...args) => { requests.push(args); if (response instanceof Error) throw response; return response; };
  globalThis.document = { createElement(tag) { assert.equal(tag, 'a'); return { click() { downloads.push({ href: this.href, download: this.download }); } }; } };
  URL.createObjectURL = blob => { blobs.push(blob); return 'blob:mock-export'; };
  URL.revokeObjectURL = url => revoked.push(url);
  globalThis.setTimeout = (callback, delay) => { timers.push({ callback, delay }); return 1; };
  t.after(() => {
    globalThis.fetch = previous.fetch; globalThis.document = previous.document; globalThis.setTimeout = previous.setTimeout;
    URL.createObjectURL = previous.create; URL.revokeObjectURL = previous.revoke;
  });
  return { requests, downloads, blobs, timers, revoked, respond(value) { response = value; } };
}

test('manual export downloads a safe filename and releases its Blob URL after the download', async t => {
  const f = exportFixture(t);
  await exportPost({ ...post, title: '猫/咪:<周末>?', coverUrl: '/api/local-image/example' });
  assert.equal(f.requests.length, 1); assert.equal(f.requests[0][0], '/api/local-image/example');
  assert.ok(f.requests[0][1].signal instanceof AbortSignal);
  assert.deepEqual(f.downloads, [{ href: 'blob:mock-export', download: '猫_咪__周末__.zip' }]);
  assert.equal(f.blobs.length, 1); assert.equal((await unpackStored(f.blobs[0])).size, 3);
  assert.equal(f.revoked.length, 0); assert.equal(f.timers[0].delay, 30000);
  f.timers[0].callback(); assert.deepEqual(f.revoked, ['blob:mock-export']);
});

test('failed and invalid-media exports report errors and create no Blob or download', async t => {
  const f = exportFixture(t);
  f.respond(new Response('not found', { status: 404 }));
  await assert.rejects(exportPost({ ...post, coverUrl: '/api/missing' }), /图片暂时不可读取/);
  f.respond(new Response('<html>not image</html>', { headers: { 'Content-Type': 'text/html' } }));
  await assert.rejects(exportPost({ ...post, coverUrl: '/api/error' }), /没有可导出的图片/);
  f.respond(new TypeError('模拟网络断连'));
  await assert.rejects(exportPost({ ...post, coverUrl: '/api/disconnected' }), /模拟网络断连/);
  assert.equal(f.downloads.length, 0); assert.equal(f.blobs.length, 0); assert.equal(f.timers.length, 0);
});

test('Beijing dates normalize offsets and date-only input across year boundaries and ignore host timezone', () => {
  const old = process.env.TZ;
  try {
    for (const timezone of ['UTC', 'America/Los_Angeles', 'Asia/Tokyo']) {
      process.env.TZ = timezone;
      assert.equal(beijing('2026-12-31T16:30:00Z'), '2027-01-01T00:30');
      assert.equal(beijing('2027-01-01T00:30:00+08:00'), '2027-01-01T00:30');
      assert.equal(beijing('2026-12-31T08:30:00-08:00'), '2027-01-01T00:30');
      assert.equal(beijing('2026-12-31T20:00'), '2026-12-31T20:00');
      assert.equal(beijing('2026-12-31'), '2026-12-31T00:00');
      assert.equal(dayOf('2026-12-31T16:00:00Z'), '2027-01-01');
      assert.equal(displayTime('2026-12-31T12:00:00Z'), '2026-12-31 20:00');
    }
  } finally { if (old === undefined) delete process.env.TZ; else process.env.TZ = old; }
  assert.equal(beijing('invalid'), ''); assert.equal(dayOf(null), ''); assert.equal(displayTime('invalid'), '时间未记录');
  assert.equal(formatCount(12345), '12,345'); assert.equal(formatCount(0), '0');
  for (const unknown of [NaN, Infinity, undefined, null]) assert.equal(formatCount(unknown), '—');
});

test('calendar uses Monday-first weeks, leap days and correct months when navigating across years', () => {
  const leap = monthGrid('2024-02-15');
  assert.deepEqual(leap.slice(0, 4), ['', '', '', '2024-02-01']);
  assert.equal(leap.at(-1), '2024-02-29'); assert.equal(leap.filter(Boolean).length, 29);
  assert.equal(monthGrid('2025-02-15').filter(Boolean).length, 28);
  assert.equal(monthGrid('2026-12-15', 1).find(Boolean), '2027-01-01');
  assert.equal(monthGrid('2027-01-01', -1).at(-1), '2026-12-31');
  assert.equal(monthGrid('2026-06-20')[0], '2026-06-01', 'Monday needs no leading blanks');
  assert.equal(monthGrid('2026-12-15', 13).find(Boolean), '2028-01-01');
});

test('plan status prioritizes platform evidence and locked or missing assets over a local future date', () => {
  const now = '2026-12-15T12:00:00+08:00';
  const draft = { editable: true, imageAvailable: true };
  assert.deepEqual(postState({ ...draft, status: 'published', submitted: true }, now), ['published', '已发布', 'green']);
  assert.deepEqual(postState({ ...draft, status: 'scheduled', submitted: true }, now), ['planned', '平台定时', 'blue']);
  assert.deepEqual(postState({ ...draft, proposedAt: '2026-12-16T20:00:00+08:00' }, now), ['planned', '本地计划', 'blue']);
  for (const lock of [{ editable: false }, { submitted: true }]) assert.deepEqual(postState({ ...draft, ...lock, proposedAt: '2026-12-16' }, now), ['waiting', '待核实', 'amber']);
  assert.deepEqual(postState({ ...draft, imageAvailable: false, proposedAt: '2026-12-16' }, now), ['waiting', '缺少图片', 'red']);
  assert.deepEqual(postState({ ...draft, status: 'upload-blocked' }, now), ['waiting', '上传受阻', 'red']);
  assert.deepEqual(postState({ ...draft, proposedAt: now }, now), ['waiting', '待重新安排', 'amber']);
  assert.deepEqual(postState({ ...draft, reschedulingRequired: true }, now), ['waiting', '待重新安排', 'amber']);
  assert.deepEqual(postState(draft, now), ['waiting', '草稿', 'amber']);
});

test('next evening respects Beijing 20:00, existing planned dates and the edited item across a year change', () => {
  assert.equal(nextSlot([], undefined, '2026-12-31T11:59:59Z'), '2026-12-31T20:00');
  assert.equal(nextSlot([], undefined, '2026-12-31T12:00:00Z'), '2027-01-01T20:00');
  const plans = [
    { key: 'self', proposedAt: '2026-12-31T20:00:00+08:00' },
    { key: 'platform', status: 'scheduled', proposedAt: '2027-01-01T12:00:00Z' },
    { key: 'local', proposedAt: '2027-01-02T09:00:00+08:00' },
    { key: 'unknown', proposedAt: null },
  ];
  assert.equal(nextSlot(plans, 'self', '2026-12-31T10:00:00Z'), '2026-12-31T20:00');
  assert.equal(nextSlot(plans, undefined, '2026-12-31T10:00:00Z'), '2027-01-03T20:00');
  assert.equal(nextSlot(plans, undefined, 'invalid'), undefined);
});

test('work history deduplicates identical observations across sources and keeps fields on their own timestamps', () => {
  const early = '2026-12-14T12:00:00Z', late = '2026-12-15T12:00:00Z';
  const base = { platform: 'douyin', accountId: 'public-account', platformWorkId: 'work-1', mTitle: '原始标题' };
  const metric = { ...base, collectedAt: late, metricObservedAt: { plays: early, likes: late }, plays: '100', likes: '8', mComments: '0' };
  const posts = [{ key: 'post-1', displayId: 'public-account', platformWorkId: 'work-1', status: 'published', title: '已核实标题', verifiedAt: '2026-12-15T20:00:00+08:00', metrics: { views: 130, likes: 8 } }];
  const input = [metric, structuredClone(metric), { ...base, collectedAt: '2026-12-13T12:00:00Z', plays: 75, shares: 2 }];
  const original = structuredClone({ input, posts });
  const series = workSeries(input, posts);
  assert.equal(series.length, 1);
  assert.equal(series[0].id, 'public-account|work-1'); assert.equal(series[0].postKey, 'post-1');
  assert.equal(series[0].views, 130); assert.equal(series[0].likes, 8); assert.equal(series[0].comments, 0); assert.equal(series[0].shares, 2);
  assert.deepEqual(series[0].history, [{ at: '2026-12-13T12:00:00.000Z', value: 75 }, { at: '2026-12-14T12:00:00.000Z', value: 100 }, { at: '2026-12-15T12:00:00.000Z', value: 130 }]);
  assert.equal(series[0].data.likes.size, 1, 'equal timestamps represented with different timezone offsets dedupe');
  assert.equal(series[0].title, '已核实标题'); assert.equal(series[0].at, '2026-12-15T12:00:00.000Z');
  assert.deepEqual({ input, posts }, original, 'aggregation does not mutate inputs');
});

test('work history isolates accounts, excludes other platforms and drafts, and does not fabricate absent metrics', () => {
  const base = { platformWorkId: 'same-id', collectedAt: '2026-12-15T00:00:00Z' };
  const series = workSeries([
    { ...base, platform: 'douyin', accountId: 'a', plays: '200', likes: null, mComments: '', shares: -1, saves: 'bad' },
    { ...base, platform: '抖音', accountId: 'b', plays: '100', likes: 0 },
    { ...base, platform: 'bilibili', accountId: 'c', plays: 999 },
    { ...base, platform: 'douyin', accountId: 'empty', plays: undefined, likes: ' ' },
  ], [{ key: 'draft', status: 'prepared', metrics: { views: 9999 } }]);
  assert.deepEqual(series.map(x => x.id), ['a|same-id', 'b|same-id']);
  assert.equal(series[0].views, 200); assert.equal(series[0].likes, undefined); assert.equal(series[0].comments, undefined); assert.equal(series[0].shares, undefined); assert.equal(series[0].favorites, undefined);
  assert.equal(series[1].likes, 0);
});
