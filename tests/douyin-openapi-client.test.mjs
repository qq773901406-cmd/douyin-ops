import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DouyinOpenApiClient } from '../server/douyin-openapi-client.mjs';

const auth = { openId: 'local+user/id=&scope=none', accessToken: 'act.fake-local-token' };
const videoId = '@encrypted+file/id==', itemId = '@encrypted+item/id==', logId = '20261216182200ABC';
const workId = '7215132967188971234';
const create = { ...auth, videoId, text: '已审标题\n完整文案 #话题' };
const reply = (data, extra) => Response.json({
  data: { error_code: 0, ...data }, extra: { error_code: 0, sub_error_code: 0, logid: logId, ...extra }
});
const client = fetchImpl => new DouyinOpenApiClient({ fetchImpl });
async function assetFor(t, bytes = 'fixture') {
  const asset = join(tmpdir(), 'private-name-' + randomUUID() + '.mp4');
  await writeFile(asset, bytes, { flag: 'wx' });
  t.after(() => unlink(asset));
  return asset;
}

function checkPost({ url, init }, endpoint) {
  assert.equal(url.origin, 'https://open.douyin.com');
  assert.equal(url.pathname, '/api/douyin/v1/video/' + endpoint + '/');
  assert.equal(url.searchParams.get('open_id'), auth.openId);
  assert.equal(url.searchParams.has('scope'), false);
  assert.ok(!url.href.includes(auth.accessToken));
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.credentials, 'omit');
  assert.equal(init.headers['access-token'], auth.accessToken);
  assert.ok(init.signal instanceof AbortSignal);
}

test('single file upload, public creation and optional query use distinct requests and receipts', async t => {
  const asset = await assetFor(t), calls = [];
  const api = client(async (url, init) => {
    calls.push({ url: new URL(url), init });
    if (calls.length === 1) return reply({ video: { video_id: videoId } });
    if (calls.length === 2) return reply({ item_id: itemId, video_id: workId });
    return reply({ list: [{ item_id: itemId, video_status: 5, video_id: workId, title: 'private', cover: 'private' }] });
  });
  assert.deepEqual(await api.upload({ ...auth, asset }), { videoId, logId });
  assert.equal(calls.length, 1);
  checkPost(calls[0], 'upload_video');
  const upload = calls[0].init;
  assert.equal(upload.headers['content-type'], undefined); // native multipart boundary
  assert.deepEqual([...upload.body.keys()], ['video']);
  const file = upload.body.get('video');
  assert.equal(file.name, 'video.mp4');
  assert.equal(file.type, 'video/mp4');
  assert.equal(await file.text(), 'fixture');
  assert.deepEqual(await api.create(create), { itemId, logId, platformWorkId: workId });
  assert.equal(calls.length, 2);
  checkPost(calls[1], 'create_video');
  assert.equal(calls[1].init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[1].init.body), { text: create.text, video_id: videoId, private_status: 0 });
  assert.deepEqual(await api.query({ ...auth, itemId }), { itemId, videoStatus: 5, logId, platformWorkId: workId });
  assert.equal(calls.length, 3);
  checkPost(calls[2], 'video_basic_info');
  assert.deepEqual(JSON.parse(calls[2].init.body), { item_ids: [itemId] });
});

const MiB = 1024 ** 2;
function largeBlob(t) {
  // Reuse a single immutable chunk without writing a large fixture to disk.
  const unit = new Blob([new Uint8Array(MiB)]);
  const blob = new Blob([...Array(300).fill(unit), 'x'], { type: 'video/mp4' });
  t.mock.method(fs, 'openAsBlob', async () => blob);
  return blob.size;
}

test('large upload is sequential, uses 1-based parts and checks cancellation before every request', async t => {
  const asset = await assetFor(t), size = largeBlob(t);
  const uploadId = '@part+session/==', calls = [];
  let guards = 0;
  const api = client(async (url, init) => {
    calls.push({ url: new URL(url), init, guards });
    if (calls.length === 1) return reply({ upload_id: uploadId });
    return init.body instanceof FormData ? reply({}) : reply({ video: { video_id: videoId } });
  });
  assert.deepEqual(await api.upload({ ...auth, asset, guard: () => { guards++; } }), { videoId, logId });
  assert.equal(calls.length, 18);
  assert.equal(guards, calls.length);
  let sent = 0;
  for (const [index, call] of calls.entries()) {
    const final = index === calls.length - 1;
    assert.equal(call.guards, index + 1);
    checkPost(call, index === 0 ? 'init_video_part_upload' : final ? 'complete_video_part_upload' : 'upload_video_part');
    assert.equal(call.url.searchParams.get('upload_id'), index ? uploadId : null);
    if (index === 0 || final) {
      assert.equal(call.init.headers['content-type'], 'application/json');
      assert.equal(call.init.body, '');
      continue;
    }
    assert.equal(call.url.searchParams.get('part_number'), String(index));
    const part = call.init.body.get('video');
    assert.ok(part.size >= 5 * MiB && part.size <= 20 * MiB);
    sent += part.size;
  }
  assert.equal(sent, size);
  assert.equal(await calls.at(-2).init.body.get('video').slice(-1).text(), 'x');
});

test('withdrawn approval or failed part stops the upload before completion without retry', async t => {
  const asset = await assetFor(t);
  largeBlob(t);
  for (const revoke of [true, false]) {
    let calls = 0, guards = 0;
    const api = client(async () => ++calls === 1 ? reply({ upload_id: '@session' }) : reply({}, { error_code: 2114020 }));
    const guard = async () => { if (++guards === 2 && revoke) throw new Error('paused'); };
    await assert.rejects(api.upload({ ...auth, asset, guard }), revoke ? /paused/ : { code: 'OPENAPI_INVALID_RECEIPT' });
    assert.equal(calls, revoke ? 1 : 2);
    assert.equal(guards, 2);
  }
});

test('rejects incomplete, ambiguous or failed business results even under HTTP 200', async t => {
  const asset = await assetFor(t);
  for (const response of [
    reply({ video_id: workId }), reply({ item_id: videoId }), reply({ item_id: 123 }),
    reply({ item_id: '0' }), reply({ item_id: workId }), reply({ item_id: auth.openId }), reply({ item_id: 'not valid' }),
    reply({ item_id: itemId, error_code: 2114007 }), reply({ item_id: itemId }, { error_code: 28001008 }),
    reply({ item_id: itemId }, { sub_error_code: 1 }), reply({ item_id: itemId, error_code: '0' }),
    Response.json({ data: { item_id: itemId, error_code: 0 } }), Response.json({ data: { item_id: itemId }, extra: { error_code: 0 } })
  ]) await assert.rejects(client(async () => response).create(create), { code: 'OPENAPI_INVALID_RECEIPT' });
  for (const data of [{ item_id: itemId }, { video_id: videoId }, { video: { video_id: '' } }, { video: { video_id: 1234 } }]) {
    await assert.rejects(client(async () => reply(data)).upload({ ...auth, asset }), { code: 'OPENAPI_INVALID_RECEIPT' });
  }
  const row = { item_id: itemId, video_status: 5 };
  for (const list of [[], [row, row], [{ ...row, item_id: '@different' }], [{ ...row, video_status: '5' }]]) {
    await assert.rejects(client(async () => reply({ list })).query({ ...auth, itemId }), { code: 'OPENAPI_INVALID_RECEIPT' });
  }
});

test('preserves 64-bit decimal work IDs and omits unsafe optional fields', async () => {
  const numeric = JSON.stringify({ data: { item_id: itemId, error_code: 0, video_id: 'digits' }, extra: { error_code: 0 } })
    .replace('"digits"', workId);
  const result = await client(async () => new Response(numeric)).create(create);
  assert.equal(result.platformWorkId, workId);
  for (const value of ['0', '123.4', '-123', 'example', null, videoId]) {
    const api = client(async () => reply({ item_id: itemId, video_id: value }, { logid: auth.accessToken }));
    assert.deepEqual(await api.create(create), { itemId, logId: '' });
  }
});

test('redacts server and transport failures, rejects redirects and never retries', async () => {
  const secret = auth.accessToken + ' ' + auth.openId + ' private-path';
  for (const respond of [
    () => { throw new Error(secret); },
    () => { throw new DOMException(secret, 'TimeoutError'); },
    () => Response.redirect('https://example.invalid/', 307),
    () => new Response(secret, { status: 401 }),
    () => new Response(secret),
    () => reply({ error_code: 123, description: secret }),
    () => reply({ item_id: itemId, description: 'x'.repeat(130 * 1024) })
  ]) {
    let calls = 0;
    await assert.rejects(client(async () => { calls++; return respond(); }).create(create), error => {
      assert.match(error.code, /^OPENAPI_/);
      assert.equal(error.cause, undefined);
      for (const value of [auth.accessToken, auth.openId, 'private-path']) {
        assert.ok(!(error.stack + JSON.stringify(error)).includes(value));
      }
      return true;
    });
    assert.equal(calls, 1);
  }
});

test('invalid inputs, missing files and empty videos stay local', async t => {
  const asset = await assetFor(t, '');
  let calls = 0;
  const api = client(async () => { calls++; });
  for (const change of [{ accessToken: 'a\nb' }, { openId: '' }, { videoId: '' }, { text: ' ' },
    { text: '字'.repeat(1001) }, { text: 'private ' + auth.accessToken }, { text: auth.openId }]) {
    await assert.rejects(api.create({ ...create, ...change }));
  }
  await assert.rejects(api.upload({ ...auth, asset }), { code: 'OPENAPI_ASSET_SIZE' });
  await assert.rejects(api.upload({ ...auth, asset: asset + '-missing.mp4' }), { code: 'OPENAPI_ASSET' });
  t.mock.method(fs, 'openAsBlob', async () => ({ size: 4 * 1024 ** 3 + 1 }));
  await assert.rejects(api.upload({ ...auth, asset }), { code: 'OPENAPI_ASSET_SIZE' });
  assert.equal(calls, 0);
});
