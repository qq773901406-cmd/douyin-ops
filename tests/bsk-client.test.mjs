import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBsk, parseBskJson, sessionStopSucceeded } from '../lib/bsk-client.mjs';
import { startBrowserSkillSession } from '../server/browser-skill-adapter.mjs';

test('BrowserSkill 子进程只接收一次 JSON 参数，接入会话可完成准备和领取', async t => {
  const temporaryRoot = fileURLToPath(new URL('../.codex_tmp/', import.meta.url));
  await mkdir(temporaryRoot, { recursive: true });
  const directory = await mkdtemp(join(temporaryRoot, 'bsk-client-test-'));
  const previousBinary = process.env.BSK_BIN;
  t.after(async () => {
    if (previousBinary === undefined) delete process.env.BSK_BIN;
    else process.env.BSK_BIN = previousBinary;
    assert.ok(resolve(directory).startsWith(resolve(temporaryRoot) + sep));
    await rm(directory, { recursive: true, force: true });
  });
  const fixture = join(directory, 'cli.mjs');
  await writeFile(fixture, `
    const args = process.argv.slice(2);
    if (args.filter(arg => arg === '--json').length > 1) {
      console.error('--json cannot be used multiple times');
      process.exit(2);
    }
    let payload = { args };
    if (args[0] === 'browsers') payload = [{ instance_id: 'fixture-browser' }];
    else if (args[1] === 'start') payload = { session_id: 'fixture-session', browser_instance_id: 'fixture-browser' };
    else if (args.includes('--claim')) payload = { state: 'active', session: { session_id: 'fixture-session' } };
    console.log(JSON.stringify(payload));
  `);
  process.env.BSK_BIN = process.execPath;

  for (const { args, options, expected } of [
    { args: ['args'], expected: ['args', '--json'] },
    { args: ['args', '--json'], expected: ['args', '--json'] },
    { args: ['args'], options: { json: false }, expected: ['args'] },
    { args: ['args', '--json'], options: { json: false }, expected: ['args', '--json'] },
  ]) {
    const result = await runBsk([fixture, ...args], { ...options, dataDir: directory });
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(JSON.parse(result.stdout).args, expected);
  }
  const result = await startBrowserSkillSession('fixture-browser', (args, timeout) => runBsk([fixture, ...args], { timeout, dataDir: directory }));
  assert.equal(result.ok, true, result.message);
  assert.equal(result.sessionId, 'fixture-session');
});

test('浏览器 CLI 允许带提示行的完整多行数组和对象，拒绝截断、矛盾或嵌套片段', () => {
  for (const payload of [[], [{ instance_id: 'one' }, { instance_id: 'two' }], { state: 'active', session: { session_id: 'a' } }]) {
    const raw = JSON.stringify(payload, null, 2);
    assert.deepEqual(parseBskJson('\uFEFF  ' + raw), payload);
    assert.deepEqual(parseBskJson('bsk cli\r\n[WARN] update available\r\n' + raw + '\r\n[info] done'), payload);
  }
  for (const raw of [undefined, {}, 'true', 'missing', 'null', '[\n{"session_id":"other"}', 'reply\n{"ok":false}\n{"ok":true}',
    'warning\n[]\n{}', 'notice\n{\n"session":\n{"session_id":"other"}\n', 'notice\n]\n[]']) {
    assert.equal(parseBskJson(raw), null);
  }
});

test('会话关闭回执与领取信息不符、含有多余窗口或明确失败时不释放', () => {
  for (const payload of [{ ok: true }, { state: 'stopped' }, { stopped: true }, { stopped: ['ours'], failed: [], return_failures: [] }])
    assert.equal(sessionStopSucceeded(payload, 'ours'), true);
  for (const payload of [{ state: 'active' }, { state: 'closing' }, { state: 'unknown' }, { partial: true }, { has_more: true },
    { session: { state: 'running' } }, { state: 'stopping', stopped: true }, { session_id: 'foreign' }, { session: { session_id: 'foreign' } },
    { stopped: ['other', 'ours'] }, { stopped: ['ours', 'ours'] }, { stopped: ['ours'], failed: ['ours'] },
    { stopped: ['ours'], return_failures: ['other'] }, { stopped: true, success: false }])
    assert.equal(sessionStopSucceeded(payload, 'ours'), false);
});

test('任务已取消时不启动命令，也不创建活动记录', async () => {
  const controller = new AbortController();
  controller.abort(null);
  const result = await runBsk(['status'], { signal: controller.signal, dataDir: null });
  assert.equal(result.code, 'cancelled');
  assert.equal(result.ok, false);
  assert.equal(result.stdout, '');
});
