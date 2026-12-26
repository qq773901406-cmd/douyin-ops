import test from 'node:test';
import assert from 'node:assert/strict';
import { link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setupDouyinOpenApi } from '../scripts/setup-douyin-openapi.mjs';

const issued = '2026-12-15T12:00:00+08:00';
const sample = { open_id: 'demo-open', scope: 'video.create.bind,posting.behavior', access_token: 'private-test-token',
  refresh_token: 'private-test-renew', expires_in: 3600, refresh_expires_in: 7200, error_code: 0, description: 'not-for-storage' };
const json = JSON.stringify({ message: 'success', data: sample, client_secret: 'private-ignored' }, null, 2);

async function fixture(t) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'df-oauth-setup-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, '.doufeng'), file = join(dir, 'douyin-openapi.json');
  const env = { HOME: home, DOUFENG_DATA_DIR: join(home, 'runtime') };
  const run = async ({ payload = json, native = false, before = () => {}, authorize = false,
    redirect = 'https://example.invalid/oauth/finish', change = url => url, confirm = 'test-handle', ...options } = {}) => {
    const input = new PassThrough();
    input.isTTY = true;
    input.setRawMode = mode => { input.isRaw = mode; return input; };
    let printed = '', login;
    const callback = () => {
      const url = new URL(login.searchParams.get('redirect_uri'));
      url.search = new URLSearchParams({ code: 'private-test-code', state: login.searchParams.get('state'), scopes: 'video.create.bind' });
      return String(change(url));
    };
    const answer = authorize ? ['test-handle', 'test-client', redirect, callback, confirm, 'private-test-secret']
      : ['test-handle', 'test-client', 'demo-open', issued, payload];
    const output = { isTTY: true, write(chunk) {
      printed += chunk;
      if (typeof chunk === 'string' && chunk.startsWith('https://open.douyin.com/')) login = new URL(chunk);
      if (typeof chunk === 'string' && /^(目标抖音号|应用 Client|已核对的|授权签发时间|粘贴授权 JSON|网站应用|粘贴浏览器|确认刚授权|输入该应用)/.test(chunk)) {
        const next = answer.shift();
        setImmediate(async () => {
          if (!answer.length) await before();
          input.write((typeof next === 'function' ? next() : next) + '\r');
        });
      }
      return true;
    } };
    const code = await setupDouyinOpenApi({ input, output, env, now: () => Date.parse(issued), args: authorize ? ['--authorize'] : [],
      fetchImpl: async () => { throw new Error('test network disabled'); },
      ...(!native && { createFile: path => open(path, 'wx', 0o600), checkWindowsFile: async () => true }),
      ...options });
    input.destroy();
    assert.doesNotMatch(printed, /private-test|private-ignored|not-for-storage|access_token|refresh_token/);
    return { code, printed, login };
  };
  return { home, dir, file, env, run };
}

test('interactive setup hides multiline input, writes only the required fields and --check works offline', async t => {
  const f = await fixture(t);
  const result = await f.run({ native: true });
  assert.equal(result.code, 0, result.printed);
  const saved = await readFile(f.file, 'utf8');
  assert.doesNotMatch(saved, /not-for-storage|private-ignored/);
  assert.equal(JSON.parse(saved).data.access_token, sample.access_token);
  if (process.platform !== 'win32') assert.equal((await lstat(f.file)).mode & 0o077, 0);
  const check = await f.run({ args: ['--check'], native: true });
  assert.equal(check.code, 0, check.printed);
  assert.match(check.printed, /仅离线校验.*结果查询权限已配置/);
  assert.match((await f.run()).printed, /不会覆盖/);
  assert.equal(await readFile(f.file, 'utf8'), saved);
  assert.deepEqual(await readdir(f.dir), ['douyin-openapi.json']);
});

test('website OAuth requests only posting permission and exchanges a hidden code once with no stored secret', async t => {
  const f = await fixture(t), calls = [];
  const result = await f.run({ authorize: true, fetchImpl: async (url, opts) => {
    calls.push({ url, opts });
    return Response.json({ message: 'success', data: { ...sample, scope: 'video.create.bind', client_secret: 'private-test-secret' } });
  } });
  assert.equal(result.code, 0, result.printed);
  assert.match(result.printed, /账号指纹 [a-f0-9]{12}/);
  assert.equal(result.login.origin + result.login.pathname, 'https://open.douyin.com/platform/oauth/connect/');
  const state = result.login.searchParams.get('state');
  assert.match(state, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.fromEntries(result.login.searchParams), { state, client_key: 'test-client',
    scope: 'video.create.bind', response_type: 'code', redirect_uri: 'https://example.invalid/oauth/finish' });
  assert.equal(calls.length, 1);
  const [{ url, opts }] = calls;
  assert.equal(url, 'https://open.douyin.com/oauth/access_token/');
  assert.equal(opts.method, 'POST');
  assert.equal(opts.redirect, 'error');
  assert.equal(opts.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.deepEqual(Object.fromEntries(opts.body), { client_key: 'test-client', code: 'private-test-code',
    client_secret: 'private-test-secret', grant_type: 'authorization_code' });
  const raw = await readFile(f.file, 'utf8');
  assert.doesNotMatch(raw, /private-test-secret|private-test-code|client_secret|description|state/);
  assert.equal(JSON.parse(raw).open_id, sample.open_id);
  assert.equal(JSON.parse(raw).issued_at, new Date(issued).toISOString());
});

test('reject mismatched HTTPS callbacks, duplicate fields, denied scopes or an unconfirmed user before exchange', async t => {
  const f = await fixture(t);
  const states = new Set();
  let calls = 0;
  for (const options of [
    { redirect: 'http://example.invalid' }, { redirect: 'https://bad@example.invalid' },
    { redirect: 'https://example.invalid/?query=yes' }, { redirect: 'https://example.invalid/#fragment' },
    { confirm: 'another-user' }, { change: url => url + '#other' }, { change: url => url + '&code=again' },
    { change: url => url + '&state=again' }, { change: url => url + '&error=denied' },
    { change: url => url.href.replace('example.invalid', 'example.invalid.evil') },
    { change: url => url.href.replace('finish', 'wrong') },
    { change: url => url.href.replace('video.create.bind', 'user_info') },
    { change: url => { url.searchParams.set('state', 'other'); return url; } }
  ]) {
    const result = await f.run({ authorize: true, fetchImpl: async () => { calls++; }, ...options });
    assert.equal(result.code, 1);
    if (result.login) {
      const state = result.login.searchParams.get('state');
      assert.ok(!states.has(state));
      states.add(state);
    }
  }
  assert.equal(calls, 0);
  assert.deepEqual(await readdir(f.dir), []);
});

test('never retry, disclose a response or save credentials on an ambiguous exchange or missing scope', async t => {
  const f = await fixture(t);
  for (const response of [
    () => { throw Error('private-test-secret'); }, () => new Response('private-test-token', { status: 302 }),
    () => Response.json({ message: 'error', data: { ...sample, error_code: 10007 } }),
    () => Response.json({ data: { ...sample, scope: 'user_info' } })
  ]) {
    let calls = 0;
    const result = await f.run({ authorize: true, fetchImpl: async () => { calls++; return response(); } });
    assert.equal(result.code, 1);
    assert.equal(calls, 1);
    assert.deepEqual(await readdir(f.dir), []);
  }
});

test('refuse command-line secrets, noninteractive input, custom destinations, mismatched identities and malformed data', async t => {
  const f = await fixture(t);
  for (const options of [
    { args: ['private-test-token'] }, { input: { isTTY: false } },
    { env: { ...f.env, DOUFENG_DOUYIN_OPENAPI_FILE: join(f.home, 'other') } },
    { payload: 'private-test-broken' }, { payload: JSON.stringify({ ...sample, open_id: 'other' }) },
    { payload: JSON.stringify({ ...sample, scope: 'user_info' }) }
  ]) assert.equal((await f.run(options)).code, 1);
  assert.deepEqual(await readdir(f.dir), []);
  assert.equal((await f.run({ payload: JSON.stringify(sample) })).code, 0);
});

test('an existing or concurrently linked target cannot overwrite an unrelated file', async t => {
  const f = await fixture(t);
  const unrelated = join(f.home, 'existing');
  await writeFile(unrelated, 'unchanged');
  const race = await f.run({ before: () => link(unrelated, f.file) });
  assert.equal(race.code, 1);
  assert.equal((await f.run()).code, 1);
  assert.equal(await readFile(unrelated, 'utf8'), 'unchanged');
  assert.equal(await readFile(f.file, 'utf8'), 'unchanged');
});

test('a redirected setup directory is rejected before writing', async t => {
  const other = await fixture(t);
  const dest = join(other.home, 'redirect');
  await mkdir(dest);
  try { await symlink(dest, other.dir, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') return t.skip('Windows sandbox cannot create a junction');
    throw error;
  }
  assert.equal((await other.run()).code, 1);
  assert.deepEqual(await readdir(dest), []);
});
