import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { DouyinOpenCli } from '../server/douyin-open-cli.mjs';

const checkedAt = '2026-12-15T04:00:00.000Z';
function mock(envelope, exitCode = 0) {
  const calls = [];
  const cli = new DouyinOpenCli({
    binary: resolve('fixture-no-cli.exe'),
    env: {},
    now: () => Date.parse(checkedAt),
    run: async (_binary, args) => {
      calls.push(args);
      return { exitCode, stdout: typeof envelope === 'string' ? envelope : JSON.stringify(envelope) };
    },
  });
  return { cli, calls };
}

test('follower count reads only the current number and preserves a legitimate zero', async () => {
  for (const count of [0, 127, Number.MAX_SAFE_INTEGER]) {
    for (const data of [{ follower_count: count }, { err_no: 0, data: { follower_count: count } }]) {
      const { cli, calls } = mock({ ok: true, data });
      assert.deepEqual(await cli.followerCount(), { count, checkedAt });
      assert.deepEqual(calls, [['user', 'follower-count', '--output', 'json']]);
    }
  }
});

test('follower count rejects any target or date, extra flags and malformed argument boundaries', async () => {
  const { cli, calls } = mock({});
  for (const input of [{ uid: 123 }, { date: '2026-12-01' }]) {
    await assert.rejects(cli.followerCount(input), { code: 'INVALID_INPUT' });
  }
  for (const args of [
    ['user', 'follower-count', '--output', 'json', '--yes'],
    ['user', 'follower-count', '--data', '{}', '--output', 'json'],
    ['user', 'follower-count --output', 'json'],
    ['user', 'follower-count'],
  ]) await assert.rejects(cli.invoke(args), { code: 'CLI_COMMAND_DENIED' });
  assert.deepEqual(calls, []);
});

test('follower count refuses unknown, fractional, negative and unsafe counts', async () => {
  for (const count of [undefined, null, '0', '42', false, {}, [], -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const { cli } = mock({ ok: true, data: { follower_count: count, followers: 123 } });
    await assert.rejects(cli.followerCount(), { code: 'CLI_SCHEMA_CHANGED' });
  }
  const { cli } = mock('{"ok":true,"data":{"err_no":0,"data":{"follower_count":9223372036854775807}}}');
  await assert.rejects(cli.followerCount(), { code: 'CLI_SCHEMA_CHANGED' });
});

test('follower count does not accept counts from failed business, authentication or process results', async () => {
  for (const data of [
    { err_no: 1, data: { follower_count: 0 } },
    { err_no: 0, data: { follower_count: 0, error_code: 1 } },
    { follower_count: 9, extra: { error_code: 1 } },
  ]) await assert.rejects(mock({ ok: true, data }).cli.followerCount(), { code: 'CLI_BUSINESS_ERROR' });
  await assert.rejects(mock({ ok: false, error: { code: 'AUTH_REQUIRED' } }, 1).cli.followerCount(), { code: 'AUTH_REQUIRED' });
  await assert.rejects(mock({ ok: true, data: { follower_count: 100 } }, 1).cli.followerCount(), { code: 'CLI_REQUEST_FAILED' });
});

test('retired follower endpoint has a dedicated error without leaking the CLI payload or changing other queries', async () => {
  const data = { err_no: 28001056, err_msg: '该能力API已下线，不再支持调用', log_id: 'private-log-id' };
  const { cli, calls } = mock({ ok: false, data, error: { code: 'API_ERROR', message: 'private-log-id' } }, 1);
  await assert.rejects(cli.followerCount(), error => {
    assert.equal(error.code, 'CLI_FOLLOWER_OFFLINE');
    assert.match(error.message, /已下线/);
    assert.doesNotMatch(error.message, /private-log-id/);
    return true;
  });
  assert.equal(calls.length, 1);
  await assert.rejects(cli.profile(), { code: 'CLI_REQUEST_FAILED' });
  await assert.rejects(mock({ ok: true, data }).cli.followerCount(), { code: 'CLI_FOLLOWER_OFFLINE' });
});
