import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { DouyinOpenApiAuth } from '../server/douyin-openapi-auth.mjs';

const issued = '2026-12-15T08:00:00+08:00';
const start = Date.parse(issued);
const data = { error_code: 0, open_id: 'fixture-private-open', access_token: 'fixture-private-access',
  refresh_token: 'fixture-private-renew', expires_in: 3600, refresh_expires_in: 86400, scope: 'user_info,video.create.bind' };
const config = { account_id: 'test-user.1', client_key: 'fixture-private-client', open_id: data.open_id, issued_at: issued, data };
const refreshed = { ...data, expires_in: '7200', refresh_expires_in: '86400',
  access_token: 'fixture-private-new', refresh_token: 'fixture-private-rotated' };
const success = (payload = refreshed) => Response.json({ message: 'success', data: payload });
const hidden = value => assert.doesNotMatch(JSON.stringify(value), /fixture-private|open_id|access_token|refresh_token|client_key/);

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'df-openapi-'));
  t.after(() => rm(home, { force: true, recursive: true }));
  const dir = join(home, '.doufeng'), file = join(dir, 'douyin-openapi.json');
  await mkdir(dir, { mode: 0o700 });
  const f = { home, dir, file, now: start, calls: [], response: async () => success(),
    write: value => writeFile(file, JSON.stringify(value), { mode: 0o600 }) };
  await f.write(config);
  f.make = (options = {}) => new DouyinOpenApiAuth({
    runtimeDir: join(home, 'runtime'), env: { HOME: home }, now: () => f.now,
    checkWindowsFile: async () => true, // Never examine an actual user's ACL in a fixture.
    fetchImpl: async (url, opts) => { f.calls.push({ url, opts }); return f.response(); },
    ...options
  });
  f.auth = f.make();
  f.key = (await f.auth.status()).accountKey;
  assert.match(f.key, /^[0-9a-f]{64}$/);
  return f;
}

test('local status, default and explicit paths, public fields and exact approval binding', async t => {
  const f = await fixture(t);
  const status = await f.auth.status();
  hidden(status);
  assert.equal(status.ready, true);
  assert.equal(status.accountId, config.account_id);
  assert.equal(status.expiresAt, new Date(start + 3600_000).toISOString());
  assert.equal(status.needsRefresh, false);
  assert.equal(status.canQuery, false);
  assert.deepEqual(await f.make({ env: { DOUFENG_DOUYIN_OPENAPI_FILE: f.file } }).status(), status);
  assert.deepEqual(await f.auth.credentials(f.key), { accessToken: data.access_token, openId: data.open_id,
    accountId: config.account_id, accountKey: f.key, canQuery: false });
  for (const key of [undefined, '', 'not-the-same']) {
    await assert.rejects(f.auth.credentials(key), { code: 'OPENAPI_ACCOUNT_CHANGED' });
  }
  for (const next of [{ account_id: 'test-other' }, { client_key: 'another-app' },
    { open_id: 'another-user', data: { ...data, open_id: 'another-user' } }]) {
    await f.write({ ...config, ...next });
    assert.notEqual((await f.auth.status()).accountKey, f.key);
    await assert.rejects(f.auth.credentials(f.key), { code: 'OPENAPI_ACCOUNT_CHANGED' });
  }
  assert.equal(f.calls.length, 0);
});

test('only the exact optional result scope enables follow-up queries, including after refresh', async t => {
  const f = await fixture(t);
  for (const scope of ['video.create.bind,posting.behavior.extra', 'video.create.bind,posting.behavior']) {
    await f.write({ ...config, data: { ...data, scope } });
    const status = await f.auth.status();
    assert.equal(status.canQuery, scope.endsWith('posting.behavior'));
    assert.equal((await f.auth.credentials(f.key)).canQuery, status.canQuery);
    assert.doesNotMatch(JSON.stringify(status), /posting.behavior|user_info/);
  }
  f.now += 3600_000;
  assert.equal((await f.auth.credentials(f.key)).canQuery, false);
  assert.equal((await f.auth.status()).canQuery, false);
});

test('reject missing or unprotected local files, workspace storage, mismatched IDs, scope and invalid expiry', async t => {
  const f = await fixture(t);
  for (const auth of [f.make({ env: {} }), f.make({ runtimeDir: f.home }), f.make({ env: { DOUFENG_DOUYIN_OPENAPI_FILE: 'relative.json' } })]) {
    assert.equal((await auth.status()).ready, false);
  }
  if (process.platform === 'win32') {
    assert.equal((await f.make({ checkWindowsFile: async () => false }).status()).ready, false);
  } else {
    await chmod(f.file, 0o644);
    assert.equal((await f.auth.status()).ready, false);
    await chmod(f.file, 0o600);
  }
  for (const fields of [{ open_id: '' }, { open_id: '0' }, { account_id: '' }, { issued_at: '2026-12-15' },
    { issued_at: '2026-12-15T09:00:00+08:00' }, { issued_at: '2026-02-30T08:00:00Z' },
    ...[{ open_id: 'other' }, { scope: 'video.create.bind.extra' }, { scope: '' }, { expires_in: '1e9' },
      { expires_in: 0 }, { refresh_token: '' }, { refresh_expires_in: undefined }, { error_code: 1 },
      { access_token: 'header\ninjection' }].map(change => ({ data: { ...data, ...change } }))]) {
    await f.write({ ...config, ...fields });
    const result = await f.auth.status();
    assert.equal(result.ready, false);
    hidden(result);
    await assert.rejects(f.auth.credentials(f.key));
  }
  await writeFile(f.file, '{"private":"fixture-private-broken');
  hidden(await f.auth.status());
  await assert.rejects(f.auth.credentials(f.key), error => { hidden(error.message); return true; });
  assert.equal(f.calls.length, 0);
});

test('concurrent readers and separate service instances share one refresh, with no plaintext cache or automatic extension', async t => {
  const f = await fixture(t), second = f.make();
  f.now += 3600_000;
  const status = await f.auth.status();
  assert.equal(status.ready, true);
  assert.equal(status.needsRefresh, true);
  assert.equal(f.calls.length, 0);
  f.response = async () => { await wait(25); return success(); };
  const results = await Promise.all([f.auth, f.auth, second].map(a => a.credentials(f.key)));
  assert.ok(results.every(r => r.accessToken === refreshed.access_token));
  assert.equal(f.calls.length, 1);
  const [{ url, opts }] = f.calls;
  assert.equal(url, 'https://open.douyin.com/oauth/refresh_token/');
  assert.equal(opts.method, 'POST');
  assert.equal(opts.redirect, 'error');
  assert.equal(opts.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.deepEqual(Object.fromEntries(opts.body), {
    client_key: config.client_key, grant_type: 'refresh_token', refresh_token: data.refresh_token
  });
  const after = await f.make().status();
  assert.equal(after.needsRefresh, false);
  assert.equal(after.refreshExpiresAt, status.refreshExpiresAt);
  assert.equal(after.accountKey, f.key);
  hidden(after);
  assert.equal((await f.make().credentials(f.key)).accessToken, refreshed.access_token);
  assert.equal(f.calls.length, 1);
  f.now += 7200_000;
  await f.auth.credentials(f.key);
  assert.equal(f.calls[1].opts.body.get('refresh_token'), refreshed.refresh_token);
  assert.deepEqual(JSON.parse(await readFile(f.file, 'utf8')), config);
  for (const name of await readdir(f.dir)) if (name.endsWith('.refresh') || name.endsWith('.bak')) {
    hidden(await readFile(join(f.dir, name), 'utf8'));
  }
  f.now = start + 86400_000;
  assert.equal((await f.auth.status()).ready, false);
  await assert.rejects(f.auth.credentials(f.key), { code: 'OPENAPI_AUTH_EXPIRED' });
  assert.equal(f.calls.length, 2);
});

test('no refresh with missing, revoked, wrong-owner, under-scoped or changed grant', async t => {
  const f = await fixture(t);
  await f.write({ ...config, data: { ...data, refresh_token: undefined, refresh_expires_in: undefined } });
  assert.equal((await f.auth.credentials(f.key)).accessToken, data.access_token);
  f.now += 3600_000;
  await assert.rejects(f.auth.credentials(f.key), { code: 'OPENAPI_AUTH_EXPIRED' });
  assert.equal(f.calls.length, 0);
  await f.write(config);
  for (const response of [
    () => success({ ...refreshed, error_code: 10010, description: 'fixture-private' }),
    () => success({ ...refreshed, open_id: 'changed' }),
    () => success({ ...refreshed, scope: 'user_info' }),
    () => success({ ...refreshed, expires_in: -1 }),
    () => { throw Error('fixture-private'); },
    () => new Response('fixture-private', { status: 403 }),
    async () => { await f.write({ ...config, account_id: 'changed' }); return success(); }
  ]) {
    f.response = response;
    await assert.rejects(f.auth.credentials(f.key), error => { hidden(error.message); return true; });
    assert.deepEqual(await readdir(f.dir), ['douyin-openapi.json']);
  }
  assert.notEqual((await f.auth.status()).accountKey, f.key);
});
