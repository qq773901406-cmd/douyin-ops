import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { DouyinOpenCli, resolveDouyinOpenCliBinary, parseDouyinCliJson, runDouyinOpenCli } from '../server/douyin-open-cli.mjs';

const binary = resolve('test-only-official-cli.exe');
const response = data => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, data }) });
const client = (run, extra = {}) => new DouyinOpenCli({ run, binary, available: async () => true, ...extra });
const temporaryRoot = resolve('.codex_tmp');
async function fixture(t) {
  await mkdir(temporaryRoot, { recursive: true });
  const directory = await mkdtemp(join(temporaryRoot, 'douyin-cli-test-'));
  t.after(async () => { assert.ok(resolve(directory).startsWith(temporaryRoot + sep)); await rm(directory, { recursive: true, force: true }); });
  return directory;
}

test('official CLI discovery is absolute and ignores redirected LOCALAPPDATA', () => {
  const home = resolve('home-fixture');
  assert.equal(resolveDouyinOpenCliBinary({ env: { LOCALAPPDATA: resolve('unrelated-sandbox') }, platform: 'win32', home }), join(home, 'AppData', 'Local', 'douyin-open-cli', 'bin', 'douyin-open-cli.exe'));
  assert.equal(resolveDouyinOpenCliBinary({ env: { DOUYIN_OPEN_CLI_BIN: binary } }), binary);
  assert.throws(() => resolveDouyinOpenCliBinary({ env: { DOUYIN_OPEN_CLI_BIN: 'douyin-open-cli && arbitrary' } }), { code: 'CLI_PATH_INVALID' });
});

test('lossless response parsing preserves int64 IDs and leaves quoted content intact', () => {
  const parsed = parseDouyinCliJson('{"id":9223372036854775807,"negative":-9223372036854775808,"small":123,"text":"123 9223372036854775807 \\\" 45","decimal":1.25}');
  assert.equal(parsed.id, '9223372036854775807'); assert.equal(parsed.negative, '-9223372036854775808');
  assert.equal(parsed.small, 123); assert.equal(parsed.decimal, 1.25);
  assert.equal(parsed.text, '123 9223372036854775807 " 45');
  assert.throws(() => parseDouyinCliJson('{"token": broken'), { code: 'CLI_INVALID_JSON' });
  assert.throws(() => parseDouyinCliJson('x'.repeat(2 * 1024 * 1024 + 1)), { code: 'CLI_OUTPUT_LIMIT' });
});

function fakeSpawn(onStart, capture = {}) {
  return (file, args, options) => {
    Object.assign(capture, { file, args, options });
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = signal => { capture.killed = true; (capture.signals ||= []).push(signal); if (capture.closeOnKill) queueMicrotask(() => child.emit('close', null)); return true; };
    queueMicrotask(() => onStart(child)); return child;
  };
}
test('subprocess runner uses shell false, separates stderr QR and refuses arbitrary commands', async () => {
  const capture = {};
  const result = await runDouyinOpenCli(binary, ['auth', 'status', '--output', 'json'], { env: {}, spawnImpl: fakeSpawn(child => {
    child.stderr.write('secret-terminal-qr'); child.stdout.write('{"ok":true,"data":{"logged_in":false}}'); child.emit('close', 0);
  }, capture) });
  assert.equal(capture.options.shell, false); assert.equal(capture.options.windowsHide, true); assert.deepEqual(capture.options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(result.stdout, '{"ok":true,"data":{"logged_in":false}}'); assert.equal(result.stderr, undefined);
  for (const args of [['auth', 'logout'], ['video', 'publish', '--yes'], ['user', 'profile', '--debug-unsafe'], ['video', 'list', '--count', '1;whoami']]) {
    assert.throws(() => runDouyinOpenCli(binary, args), { code: 'CLI_COMMAND_DENIED' });
  }
});

test('subprocess timeout and overflow kill the child without returning sensitive output', async () => {
  const timeout = { closeOnKill: true }, overflow = {};
  await assert.rejects(runDouyinOpenCli(binary, ['--version'], { timeoutMs: 5, spawnImpl: fakeSpawn(() => {}, timeout) }), { code: 'CLI_TIMEOUT', status: 504 });
  assert.equal(timeout.killed, true);
  await assert.rejects(runDouyinOpenCli(binary, ['--version'], { spawnImpl: fakeSpawn(child => { child.stdout.write('s'.repeat(2 * 1024 * 1024 + 1)); child.emit('close', 0); }, overflow) }), { code: 'CLI_OUTPUT_LIMIT' });
  assert.equal(overflow.killed, true);
});

test('spawn failure settles without leaving a timeout that can kill later', async () => {
  const capture = {};
  await assert.rejects(runDouyinOpenCli(binary, ['--version'], { timeoutMs: 5, spawnImpl: fakeSpawn(child => child.emit('error', Object.assign(new Error('secret credential'), { code: 'ENOENT' })), capture) }), { code: 'CLI_NOT_INSTALLED' });
  await new Promise(done => setTimeout(done, 15)); assert.equal(capture.killed, undefined);
});

test('authorization stays busy after kill until close confirms process termination', async () => {
  let child, killed;
  const killedSignal = new Promise(done => { killed = done; });
  const service = client((file, args, options) => runDouyinOpenCli(file, args, {
    ...options, timeoutMs: 5, killGraceMs: 100, terminationGraceMs: 100,
    spawnImpl: fakeSpawn(process => { child = process; process.pid = 123; process.kill = () => { killed(); return true; }; }),
  }));
  const login = service.loginBegin();
  const rejected = assert.rejects(login, { code: 'CLI_TIMEOUT' });
  await killedSignal;
  assert.equal(service.busy, true);
  await assert.rejects(service.loginBegin(), { code: 'AUTH_BUSY' });
  child.emit('close', null); await rejected; assert.equal(service.busy, false);
});

test('unconfirmed termination has a bounded response while blocking further auth until delayed close', async () => {
  let child;
  const capture = {};
  const service = client((file, args, options) => runDouyinOpenCli(file, args, {
    ...options, timeoutMs: 5, killGraceMs: 5, terminationGraceMs: 5,
    spawnImpl: fakeSpawn(process => { child = process; process.pid = 123; process.stderr.write('SECRET-QR'); }, capture),
  }));
  await assert.rejects(service.loginBegin(), error => error.code === 'CLI_TERMINATION_UNCONFIRMED' && !JSON.stringify(error).includes('SECRET') && !Object.keys(error).includes('terminationConfirmed'));
  assert.deepEqual(capture.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(service.busy, true); await assert.rejects(service.loginBegin(), { code: 'AUTH_BUSY' });
  child.emit('close', null); await Promise.resolve(); assert.equal(service.busy, false);
});

test('status only reads local metadata and never returns credentials, paths or unrelated raw data', async () => {
  const calls = [];
  const service = client(async (file, args) => { calls.push(args); return args[0] === '--version' ? { exitCode: 0, stdout: 'douyin-open-cli version 1.0.6\n' } : response({
    logged_in: false, credential_status: 'missing', reauthorization_required: true, reauthorization_reason: 'credentials_missing',
    missing_scopes: ['user.video.list.info'], access_token: 'private-access', refresh_token: 'private-refresh', device: { secret: 'private-device' },
  }); });
  const state = await service.status();
  assert.equal(state.installed, true); assert.equal(state.version, '1.0.6'); assert.equal(state.auth.loggedIn, false); assert.equal(state.auth.reauthorizationReason, 'credentials_missing');
  assert.deepEqual(calls, [['--version'], ['auth', 'status', '--output', 'json']]);
  assert.doesNotMatch(JSON.stringify(state), /private-|access_token|refresh_token|device|\.exe/i);
  let runs = 0; const missing = client(async () => { runs++; }, { available: async () => false });
  assert.equal((await missing.status()).installed, false); assert.equal(runs, 0);
});

test('auth is single flight, obeys retry interval and exposes only current validated QR bytes', async t => {
  const dir = await fixture(t), qrPath = join(dir, 'qr.png');
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]); await writeFile(qrPath, png);
  let now = Date.parse('2026-12-04T09:00:00Z'), release, completeCalls = 0;
  const service = client(async (file, args) => {
    if (args.includes('--begin')) { await new Promise(done => { release = done; }); return response({ status: 'pending', qr_image_path: qrPath, expires_at: '2026-12-04T17:01:00.7703459+08:00', retry_after_seconds: 2, access_token: 'hidden' }); }
    completeCalls++; return response({ status: 'success', access_token: 'hidden', qr_image_path: qrPath });
  }, { now: () => now });
  await assert.rejects(service.loginComplete(), { code: 'AUTH_NOT_PENDING' });
  const pending = service.loginBegin();
  await assert.rejects(service.loginBegin(), { code: 'AUTH_BUSY' }); release();
  const view = await pending;
  assert.equal(view.status, 'pending'); assert.equal(view.expiresAt, '2026-12-04T09:01:00.770Z'); assert.equal(view.qrAvailable, true);
  assert.doesNotMatch(JSON.stringify(view), /hidden|qr_image_path|\.png/);
  await assert.rejects(service.loginComplete(), { code: 'AUTH_POLL_EARLY', status: 429, retryAfterSeconds: 2 }); assert.equal(completeCalls, 0);
  assert.deepEqual((await service.loginQr()).bytes, png);
  await writeFile(qrPath, 'overwritten-after-validation'); assert.deepEqual((await service.loginQr()).bytes, png);
  now += 2000; assert.equal((await service.loginComplete()).status, 'success'); assert.equal(completeCalls, 1);
  await assert.rejects(service.loginQr(), { code: 'AUTH_QR_UNAVAILABLE' });
});

test('expired QR and non-PNG files are never exposed', async t => {
  const dir = await fixture(t), qrPath = join(dir, 'pretend.png'); await writeFile(qrPath, 'PRIVATE-CREDENTIALS');
  let now = Date.parse('2026-12-04T09:00:00Z');
  const service = client(async () => response({ status: 'pending', qr_image_path: qrPath, expires_at: '2026-12-04T09:01:00Z' }), { now: () => now });
  assert.equal((await service.loginBegin()).qrAvailable, false); await assert.rejects(service.loginQr(), { status: 404 });
  now += 60000; assert.equal(service.loginView().status, 'expired'); await assert.rejects(service.loginComplete(), { code: 'AUTH_NOT_PENDING' });
});

test('profile whitelist keeps int64 identity and filters credentials plus unsafe URLs', async () => {
  const service = client(async (file, args) => {
    assert.deepEqual(args, ['user', 'profile', '--output', 'json']);
    return { exitCode: 0, stdout: '{"ok":true,"data":{"UserInfo":{"Uid":9223372036854775807,"Nickname":"演示用户","Signature":"测试简介","AvatarThumb":{"UrlList":["https://evil.invalid/track"]},"access_token":"hidden","Phone":"13900000000"}}}' };
  });
  const { profile } = await service.profile();
  assert.equal(profile.id, '9223372036854775807'); assert.equal(profile.nickname, '演示用户'); assert.equal(profile.avatarUrl, '');
  assert.doesNotMatch(JSON.stringify(profile), /hidden|13900000000|token|evil/);
});

test('videos preserve exact IDs/cursors, validate page input and do not assume missing metrics are zero', async () => {
  const calls = [];
  const service = client(async (file, args) => {
    calls.push(args);
    return { exitCode: 0, stdout: '{"ok":true,"data":{"Videos":[{"VideoId":9223372036854775807,"Title":"测试作品","ShareUrl":"https://www.douyin.com/video/9223372036854775807","Statistics":{"DiggCount":0},"access_token":"hidden"}],"Cursor":9007199254740993,"HasMore":true}}' };
  });
  const result = await service.videos({ count: 10 });
  assert.equal(result.videos[0].id, '9223372036854775807'); assert.equal(result.cursor, '9007199254740993'); assert.equal(result.hasMore, true);
  assert.equal(result.videos[0].metrics.views, null); assert.equal(result.videos[0].metrics.likes, '0');
  assert.doesNotMatch(JSON.stringify(result), /hidden|access_token/);
  await service.videos({ count: 10, maxTime: result.cursor });
  assert.deepEqual(calls[1], ['video', 'list', '--count', '10', '--max-time', '9007199254740993', '--output', 'json']);
  for (const input of [{ count: 0 }, { count: 31 }, { count: '10' }, { maxTime: 9007199254740992 }, { maxTime: '1 --debug-unsafe' }, { maxTime: '9223372036854775808' }, { data: {} }]) await assert.rejects(service.videos(input), { status: 400 });
  assert.equal(calls.length, 2);
});

test('business failures and unknown schemas fail closed without reflecting error secrets or auto-login', async () => {
  for (const payload of [
    { ok: false, error: { code: 'AUTH_REQUIRED', message: 'token=SECRET' }, data: { access_token: 'SECRET' } },
    { ok: true, data: { error_code: 10001, description: 'secret=SECRET', UserInfo: {} } },
    { ok: true, data: { BaseResp: { StatusCode: 403, StatusMessage: 'SECRET' }, UserInfo: {} } },
    { ok: true, data: { unexpected: 'SECRET' } },
  ]) {
    let calls = 0; const service = client(async () => { calls++; return { exitCode: 0, stdout: JSON.stringify(payload) }; });
    await assert.rejects(service.profile(), error => error.status >= 400 && !error.message.includes('SECRET'));
    assert.equal(calls, 1);
  }
  await assert.rejects(client(async () => response({ Videos: [], Cursor: 0 })).videos(), { code: 'CLI_SCHEMA_CHANGED' });
  const empty = await client(async () => response({ Videos: [], Cursor: 0, HasMore: false })).videos(); assert.deepEqual(empty.videos, []);
});

test('verified gateway profile schema exposes public handle separately from OpenUid', async () => {
  const service = client(async () => response({ err_no: 0, err_msg: '', log_id: 'local-fixture', data: { UserInfo: {
    OpenUid: 'fixture-open-identity', Nickname: '测试账号', Signature: '虚构测试资料', UniqueId: 'demo_account', ShortId: '12345',
    AvatarThumb: { url_list: ['https://p3.douyinpic.com/avatar/test.jpeg'] }, Secret: true, Country: 'do-not-export',
  } } }));
  const { profile } = await service.profile();
  assert.equal(profile.openId, 'fixture-open-identity'); assert.equal(profile.displayId, 'demo_account'); assert.equal(profile.id, '');
  assert.equal(profile.nickname, '测试账号'); assert.equal(profile.avatarUrl, 'https://p3.douyinpic.com/avatar/test.jpeg');
  assert.doesNotMatch(JSON.stringify(profile), /do-not-export|Secret|log_id/);
  for (const errNo of [1, '0', null]) await assert.rejects(client(async () => response({ err_no: errNo, err_msg: 'private-detail', data: { UserInfo: { Nickname: 'must-not-pass' } } })).profile(), error => error.code === 'CLI_BUSINESS_ERROR' && !error.message.includes('private-detail'));
  await assert.rejects(client(async () => response({ err_no: 0, data: null })).profile(), { code: 'CLI_SCHEMA_CHANGED' });
});

test('verified AwemeList schema reads only returned works and preserves nested metrics/cursor precision', async () => {
  const service = client(async () => ({ exitCode: 0, stdout: `{
    "ok":true,"data":{"err_no":0,"err_msg":"","data":{
      "Cursor":9007199254740993,"HasMore":true,
      "ItemIds":["9223372036854775801","9223372036854775802","9223372036854775803"],
      "AwemeList":[
        {"ItemInfo":{
          "BaseInfo":{"Id":"9223372036854775801","CreateTime":1796371200,"ItemTitle":"","Desc":"虚构作品标题","Caption":"备用说明"},
          "ShareInfo":{"Url":"https://www.iesdouyin.com/share/video/9223372036854775801/"},
          "VideoInfo":{"Cover":{"UrlList":["https://p3.douyinpic.com/cover/test.jpg"]}},
          "StatisticsInfo":{"DiggCountI64":9007199254740997,"CommentCountI64":0,"ShareCountI64":2},
          "Images":[]},"RelatedUserInfo":{"nickname":"must-not-export"}},
        {"ItemInfo":{"BaseInfo":{"Id":"9223372036854775802"},"Images":[{"UrlList":["https://p3.douyinpic.com/images/first.jpg"]}]}}
      ],
      "FilterReason":{"9223372036854775803":"block_douyin_connector_privacy_video"}
    }}}
  ` }));
  const result = await service.videos();
  assert.equal(result.videos.length, 2); assert.equal(result.filteredCount, 1); assert.equal(result.cursor, '9007199254740993');
  assert.equal(result.videos[0].title, '虚构作品标题'); assert.equal(result.videos[0].createdAt, '1796371200');
  assert.equal(result.videos[0].metrics.likes, '9007199254740997'); assert.equal(result.videos[0].metrics.comments, '0'); assert.equal(result.videos[0].metrics.views, null);
  assert.equal(result.videos[0].url, 'https://www.iesdouyin.com/share/video/9223372036854775801/');
  assert.equal(result.videos[0].coverUrl, 'https://p3.douyinpic.com/cover/test.jpg');
  assert.equal(result.videos[1].title, ''); assert.equal(result.videos[1].url, ''); assert.equal(result.videos[1].createdAt, '');
  assert.equal(result.videos[1].coverUrl, 'https://p3.douyinpic.com/images/first.jpg');
  assert.doesNotMatch(JSON.stringify(result), /9223372036854775803|must-not-export|block_douyin_connector_privacy_video/);
});

test('filtered works are counted without manufacturing empty records or accepting contradictory data', async () => {
  const data = { Cursor: 0, HasMore: false, ItemIds: ['123'], AwemeList: [], FilterReason: { '123': 'private' } };
  const result = await client(async () => response({ err_no: 0, data })).videos();
  assert.deepEqual(result.videos, []); assert.equal(result.filteredCount, 1);
  await assert.rejects(client(async () => response({ err_no: 0, data: { ...data, AwemeList: [{ ItemInfo: { BaseInfo: { Id: '123' } } }] } })).videos(), { code: 'CLI_SCHEMA_CHANGED' });
  await assert.rejects(client(async () => response({ err_no: 0, data: { ...data, AwemeList: [{ ItemInfo: {} }] } })).videos(), { code: 'CLI_SCHEMA_CHANGED' });
});
