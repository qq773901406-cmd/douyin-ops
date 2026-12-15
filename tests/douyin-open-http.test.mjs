import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

test('official CLI HTTP boundary exposes only read queries and consented authentication', async t => {
  const scratch = resolve('.codex_tmp'); await mkdir(scratch, { recursive: true });
  const runtime = await mkdtemp(join(scratch, 'douyin-open-http-'));
  const probe = createServer(); await new Promise(done => probe.listen(0, '127.0.0.1', done));
  const port = probe.address().port; await new Promise(done => probe.close(done));
  const address = `http://127.0.0.1:${port}`;
  // No real user credentials, CLI requests, browser jobs, or production data.
  const child = spawn(process.execPath, ['server/server.mjs'], {
    cwd: resolve('.'), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DOUFENG_DATA_DIR: runtime,
      DOUYIN_OPEN_CLI_BIN: join(runtime, 'missing-cli.exe'), BSK_AUTO_START: '0', BSK_BIN: join(runtime, 'no-browser') },
  });
  let logs = ''; child.stdout.on('data', data => { logs = (logs + data).slice(-4000); }); child.stderr.on('data', data => { logs = (logs + data).slice(-4000); });
  const exited = new Promise(done => { child.once('exit', done); child.once('error', done); });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    assert.ok(resolve(runtime).startsWith(scratch + sep));
    await rm(runtime, { recursive: true, force: true });
  });
  async function request(path, { method = 'GET', body, headers = {} } = {}) {
    const response = await fetch(address + '/api/douyin-open' + path, {
      method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, data: await response.json() };
  }
  let ready;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error(`Server exited: ${logs}`);
    try { ready = await request('/status'); if (ready.status === 200) break; } catch {}
    await delay(100);
  }
  assert.equal(ready?.status, 200, logs);
  assert.equal(ready.data.installed, false);
  assert.equal(ready.data.auth, null);
  assert.equal(ready.data.login.status, 'idle');
  const asset = await fetch(address + '/douyin-open-panel.js');
  assert.equal(asset.status, 200); assert.match(asset.headers.get('content-type'), /javascript/);
  assert.equal((await fetch(address + '/server/douyin-open-cli.mjs')).status, 404);
  assert.equal((await request('/status', { headers: { Origin: 'https://evil.invalid' } })).status, 403);
  assert.equal((await request('/auth/qr', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await request('/auth/qr?path=C:/private.png')).status, 400);
  assert.equal((await request('/auth/qr')).status, 404);
  assert.equal((await request('/auth/begin', { method: 'POST' })).status, 415);
  for (const body of [{}, { acceptDefaultPermissions: false }, { acceptDefaultPermissions: 'true' }, { acceptDefaultPermissions: true, command: 'video publish' }]) {
    assert.equal((await request('/auth/begin', { method: 'POST', body })).status, 400);
  }
  assert.equal((await request('/auth/complete', { method: 'POST', body: {} })).status, 409);
  assert.equal((await request('/profile', { method: 'POST', body: { userId: 'someone-else' } })).status, 400);
  for (const body of [{ count: 31 }, { count: 1.5 }, { maxTime: '--yes' }, { maxTime: 9007199254740992 }, { command: 'video publish' }]) {
    assert.equal((await request('/videos', { method: 'POST', body })).status, 400);
  }
  for (const route of ['/publish', '/comment', '/avatar', '/execute', '/auth/logout']) {
    assert.equal((await request(route, { method: 'POST', body: {} })).status, 404);
  }
  for (const route of ['/profile', '/videos']) {
    const result = await request(route, { method: 'POST', body: {} });
    assert.equal(result.status, 503); assert.equal(result.data.code, 'CLI_NOT_INSTALLED');
    assert.ok(!JSON.stringify(result.data).includes(runtime));
  }
  await t.test('full CLI console requires a prepared confirmation for every write and stays same-origin', async () => {
    async function consoleRequest(path, { body, headers = {} } = {}) {
      const response = await fetch(address + '/api/douyin-console' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000),
      });
      return { status: response.status, data: await response.json() };
    }
    const catalog = await consoleRequest('/catalog');
    assert.equal(catalog.status, 200); assert.ok(catalog.data.actions.length >= 40);
    assert.ok(catalog.data.actions.some(action => action.id === 'video.publish' && action.write));
    assert.ok(catalog.data.actions.some(action => action.id === 'search.video' && !action.write));
    assert.equal((await consoleRequest('/history')).status, 200);
    assert.equal((await consoleRequest('/catalog', { headers: { Origin: 'https://evil.invalid' } })).status, 403);
    assert.equal((await consoleRequest('/history', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await consoleRequest('/catalog?command=publish')).status, 400);
    assert.equal((await consoleRequest('/run', { body: { action: 'video.publish', input: {}, yes: true } })).status, 400);
    assert.equal((await consoleRequest('/run', { body: { action: '--help', input: {} } })).status, 400);
    assert.equal((await consoleRequest('/prepare', { body: { action: 'video.publish', input: [], confirmed: true } })).status, 400);
    assert.equal((await consoleRequest('/confirm', { body: { confirmationId: 'not-a-real-plan', confirmed: false } })).status, 400);
    assert.equal((await consoleRequest('/confirm', { body: { confirmationId: 'not-a-real-plan', confirmed: true, input: {} } })).status, 400);
    const missing = await consoleRequest('/confirm', { body: { confirmationId: 'not-a-real-plan', confirmed: true } });
    assert.ok([400, 404, 409, 410].includes(missing.status));
    for (const path of ['/douyin-cli-console.js', '/douyin-cli-console.css']) assert.equal((await fetch(address + path)).status, 200);
    for (const path of ['/server/douyin-cli-console.mjs', '/server/douyin-cli-commands.mjs', '/shared/douyin-cli-catalog.mjs']) assert.equal((await fetch(address + path)).status, 404);
  });
});
