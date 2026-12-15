import test from 'node:test';
import assert from 'node:assert/strict';
import { DOUYIN_CLI_ACTIONS, DOUYIN_CLI_CATEGORIES, getDouyinCliAction } from '../shared/douyin-cli-catalog.mjs';
import { buildDouyinCliCommand as build } from '../server/douyin-cli-commands.mjs';

const device = () => ({ device_brand: 'Example', ac: 'wifi', host_abi: 'arm64-v8a', device_type: 'Example phone', is_android_fold: '0', os_version: '14', os_api: '34', resolution: '1080*2400', is_android_pad: '0', language: 'zh', os: 'android', cpu_support64: 'TRUE', device_platform: 'android', dpi: '480' });
const expected = ['auth.login', 'auth.status', 'auth.logout', 'user.profile', 'user.likes', 'user.favorites', 'user.mutuals', 'user.following', 'user.follower-count', 'video.list', 'video.get', 'video.text', 'video.parse', 'video.upload', 'video.upload-image', 'video.publish', 'search.all', 'search.video', 'search.image-text', 'search.users', 'search.vision', 'comment.list', 'comment.reply-list', 'comment.create', 'comment.reply', 'history.video', 'history.live', 'history.comment', 'history.search', 'avatar.create', 'avatar.agreement.confirm', 'avatar.biz.list', 'avatar.biz.activate', 'avatar.biz.runtime.update', 'avatar.biz.close', 'avatar.profile.get', 'avatar.profile.update', 'avatar.voice.config', 'avatar.voice.create', 'avatar.voice.query', 'avatar.voice.preview', 'high-code-avatar.get', 'high-code-avatar.code.upload', 'high-code-avatar.publish.start', 'high-code-avatar.publish.status', 'self.check', 'self.update', 'version', 'help'];

test('catalog covers every documented leaf and exposes immutable categorized fields', () => {
  assert.deepEqual(DOUYIN_CLI_ACTIONS.map(item => item.id), expected);
  for (const action of DOUYIN_CLI_ACTIONS) {
    assert.ok(DOUYIN_CLI_CATEGORIES.some(category => category.id === action.category));
    assert.ok(action.label && action.description);
    assert.equal(new Set(action.fields.map(field => field.name)).size, action.fields.length);
    assert.ok(Object.isFrozen(action));
    assert.ok(!action.fields.some(field => ['--data', '--debug', '--debug-unsafe', '--yes', '--key-dir', '--source'].includes(field.flag)));
  }
  assert.equal(getDouyinCliAction('__proto__'), undefined);
  assert.deepEqual(getDouyinCliAction('self.update').unsupportedOn, ['win32']);
  assert.equal(getDouyinCliAction('video.parse').aliasOf, 'video.text');
});

test('compiler rejects unknown actions, raw flags, identity data and nonobjects', () => {
  for (const input of [[], null, 'data', { argv: ['--debug-unsafe'] }, { data: '{}' }, { Uid: '123' }, { yes: true }, JSON.parse('{"__proto__":{}}')]) assert.throws(() => build('user.profile', input));
  assert.throws(() => build('shell.exec', {}), { code: 'UNKNOWN_ACTION' });
  for (const id of ['auth.login', 'auth.status']) assert.throws(() => build(id), { code: 'USE_ACCOUNT_PANEL' });
});

test('read pagination keeps 64-bit IDs and cursors lossless and queries a single page', () => {
  assert.deepEqual(build('video.get', { videoId: '9223372036854775807' }).args, ['video', 'get', '--video-id', '9223372036854775807', '--output', 'json']);
  assert.equal(build('user.following', { count: '9223372036854775807', maxTime: '9223372036854775806' }).normalized.count, '9223372036854775807');
  assert.equal(build('video.list').normalized.count, 20);
  for (const videoId of ['1e18', '1.5', '-1', '01', '9223372036854775808', 9007199254740992]) assert.throws(() => build('video.get', { videoId }));
  assert.throws(() => build('video.list', { count: 31 }));
  assert.throws(() => build('history.live', { count: 21 }));
  assert.throws(() => build('user.likes', { minTime: '10', maxTime: '9' }));
  assert.throws(() => build('history.search', { startTime: '10', endTime: '10' }));
});

test('time pagination preserves omitted bounds and supports each single-sided range', () => {
  for (const id of ['video.list', 'user.likes', 'user.favorites', 'user.following', 'history.video']) {
    const defaults = build(id, { count: 10 });
    assert.ok(!defaults.args.includes('--min-time'), id);
    assert.ok(!defaults.args.includes('--max-time'), id);
    assert.ok(!Object.hasOwn(defaults.normalized, 'minTime'), id);
    assert.ok(!Object.hasOwn(defaults.normalized, 'maxTime'), id);
    const minimum = build(id, { minTime: '1' });
    assert.equal(minimum.args[minimum.args.indexOf('--min-time') + 1], '1', id);
    assert.ok(!minimum.args.includes('--max-time'), id);
    const maximum = build(id, { maxTime: '9007199254740993' });
    assert.equal(maximum.args[maximum.args.indexOf('--max-time') + 1], '9007199254740993', id);
    assert.ok(!maximum.args.includes('--min-time'), id);
    assert.throws(() => build(id, { minTime: '2', maxTime: '2' }), { code: 'INVALID_INPUT' }, id);
    assert.throws(() => build(id, { minTime: '3', maxTime: '2' }), { code: 'INVALID_INPUT' }, id);
    assert.equal(build(id, { minTime: 0, maxTime: 1 }).normalized.minTime, '0', id);
    assert.ok(!build(id, { minTime: '', maxTime: '' }).args.includes('--max-time'), id);
  }
  assert.deepEqual(build('video.list', { count: 10 }).args, ['video', 'list', '--count', '10', '--output', 'json']);
});

test('explicit zero upper time follows the installed CLI command-specific semantics', () => {
  // Verified with CLI 1.0.6 local --dry-run: video list rejects explicit zero;
  // likes/favorites/history.video substitute now and following forwards sentinel 0.
  for (const value of [0, '0']) assert.throws(() => build('video.list', { maxTime: value }), { code: 'INVALID_INPUT' });
  assert.equal(getDouyinCliAction('video.list').fields.find(field => field.name === 'maxTime').min, '1');
  for (const id of ['user.likes', 'user.favorites', 'user.following', 'history.video']) {
    const result = build(id, { minTime: '1', maxTime: '0' });
    assert.equal(result.args[result.args.indexOf('--max-time') + 1], '0', id);
    assert.equal(result.normalized.maxTime, '0', id);
  }
});

test('search validates exact filters and binds later pages to the search session', () => {
  assert.throws(() => build('search.video', { keyword: '猫', duration: '0' }));
  assert.throws(() => build('search.video', { keyword: '猫', cursor: '5' }));
  const page = build('search.image-text', { keyword: '猫', cursor: '9007199254740993', searchId: 'returned-session' });
  assert.equal(page.normalized.cursor, '9007199254740993');
  assert.ok(page.args.includes('--content-type'));
  assert.equal(page.args[page.args.indexOf('--content-type') + 1], '2');
  assert.throws(() => build('search.all', { keyword: '猫', sortType: '99' }));
});

test('vision only accepts the exact public device schema and local image metadata', () => {
  const result = build('search.vision', { image: 'D:\\media\\sample.jpg', deviceContext: device() });
  assert.deepEqual(JSON.parse(result.args[result.args.indexOf('--device-context') + 1]), device());
  assert.equal(result.fileInputs[0].maxBytes, 5 * 1024 * 1024);
  for (const bad of [{ ...device(), access_token: 'secret' }, { ...device(), did: '42' }, { ...device(), os: 'windows' }, { ...device(), device_brand: {} }, { ...device(), dpi: 'wrong' }]) assert.throws(() => build('search.vision', { image: 'D:\\media\\sample.jpg', deviceContext: bad }));
  assert.throws(() => build('search.vision', { image: 'D:\\media\\sample.jpg', deviceContext: '{"ac":"wifi","ac":"4g"}' }));
  assert.throws(() => build('search.vision', { image: 'D:\\media\\sample.jpg', deviceContext: '@D:\\private.json' }));
});

test('publish has mutually exclusive inputs and compiles custom cover/visibility to public data', () => {
  const basic = build('video.publish', { file: 'D:\\media\\clip.mp4', title: '最终标题' });
  assert.ok(basic.args.includes('--file'));
  assert.equal(basic.fileInputs[0].kind, 'video');
  assert.ok(!basic.args.includes('--yes'));
  assert.throws(() => build('video.publish', { title: '标题' }));
  assert.throws(() => build('video.publish', { file: 'D:\\media\\clip.mp4', videoId: 'encrypted', title: '标题' }));
  assert.throws(() => build('video.publish', { file: 'D:\\media\\clip.mp4', title: '标题', privateStatus: '1' }));
  assert.throws(() => build('video.publish', { videoId: 'encrypted', title: '标题', coverImageId: 'https://example.com/image.jpg' }));
  const custom = build('video.publish', { videoId: 'encrypted-media', title: '确认 #话题', privateStatus: '1', coverImageId: 'image-id', coverTime: 2.3, downloadType: '1' });
  assert.deepEqual(JSON.parse(custom.args[custom.args.indexOf('--data') + 1]), { video_id: 'encrypted-media', text: '确认 #话题', private_status: 1, custom_cover_image_url: 'image-id', cover_tsp: 2.3, download_type: 1 });
  assert.ok(!custom.args.includes('--title'));
});

test('avatar scene choices are explicit, supported and use source 3', () => {
  assert.throws(() => build('avatar.biz.activate', { bizId: 'format' }));
  assert.throws(() => build('avatar.biz.close', { bizId: 'im_group_chat' }));
  const inside = build('avatar.biz.activate', { bizId: 'format', runtime: 'internal', disableAvatarEntry: false });
  assert.ok(inside.args.includes('--is-douyin-cli-external-biz-id=false'));
  assert.ok(inside.args.includes('--disable-avatar-entry=false'));
  assert.equal(inside.args[inside.args.indexOf('--source') + 1], '3');
  const outside = build('avatar.biz.runtime.update', { bizId: 'comment', runtime: 'external' });
  assert.equal(outside.requiresDeployment, true);
  assert.ok(outside.args.includes('--is-douyin-cli-external-biz-id=true'));
  assert.ok(!outside.args.includes('--source'));
  assert.throws(() => build('avatar.biz.runtime.update', { bizId: 'comment', runtime: 'external', source: 3 }));
});

test('avatar creation defaults asynchronous and user profile disables generation explicitly', () => {
  assert.ok(build('avatar.create').args.includes('--async-generate-profile=true'));
  const custom = build('avatar.create', { profile: '用户确认的人设' });
  assert.ok(custom.args.includes('--async-generate-profile=false'));
  assert.ok(custom.args.includes('用户确认的人设'));
  assert.throws(() => build('avatar.create', { ignoreAuthCheck: false }));
});

test('agreement requires separate reading and consent; URL stays out of CLI arguments', () => {
  const input = { agreementUrl: 'https://example.com/terms', agreementRead: true, agreed: true };
  const result = build('avatar.agreement.confirm', input);
  assert.equal(result.agreement, true);
  assert.ok(result.args.includes('--agreed=true'));
  assert.ok(!result.args.includes(input.agreementUrl));
  for (const override of [{ agreed: false }, { agreementRead: false }, { agreementUrl: 'http://example.com' }]) assert.throws(() => build('avatar.agreement.confirm', { ...input, ...override }));
});

test('voice compiles file reference safely with matching type and upload limits', () => {
  const voice = build('avatar.voice.create', { audioFile: 'D:\\media\\voice.wav', audioFormat: 'wav', audioText: '本次实际朗读文案' });
  assert.equal(voice.args[voice.args.indexOf('--audio-data') + 1], '@D:\\media\\voice.wav');
  assert.equal(voice.fileInputs[0].maxBytes, 8 * 1024 * 1024);
  assert.throws(() => build('avatar.voice.create', { audioFile: 'D:\\media\\voice.wav', audioFormat: 'm4a' }));
  assert.throws(() => build('avatar.voice.preview', { input: '字'.repeat(501) }));
  assert.deepEqual(build('avatar.voice.preview').args, ['avatar', 'voice', 'preview', '--output', 'json']);
});

test('file paths cannot point to network, devices, traversal or unrelated file types', () => {
  for (const file of ['relative.zip', '\\\\server\\share\\code.zip', '\\\\?\\C:\\code.zip', 'C:\\safe\\..\\code.zip', 'C:\\code.zip:secret', 'C:code.zip', 'C:\\credential.env']) assert.throws(() => build('high-code-avatar.code.upload', { file }));
  assert.equal(build('high-code-avatar.code.upload', { file: 'D:\\build\\code.zip' }).fileInputs[0].maxBytes, 20 * 1024 * 1024);
  assert.throws(() => build('high-code-avatar.publish.start', { codeArtifactUrl: 'https://user:password@example.com/code.zip' }));
});

test('help is fixed-topic, self update has no invented JSON flags, writes never gain confirmation', () => {
  assert.deepEqual(build('help').args, ['--help']);
  assert.deepEqual(build('help', { topic: 'avatar.biz.runtime.update' }).args, ['avatar', 'biz', 'runtime', 'update', '--help']);
  assert.throws(() => build('help', { topic: '--debug-unsafe' }));
  assert.deepEqual(build('version').args, ['--version']);
  assert.deepEqual(build('self.check').args, ['self', 'update', '--check']);
  assert.deepEqual(build('self.update').args, ['self', 'update']);
  assert.deepEqual(build('auth.logout').args, ['auth', 'logout', '--output', 'json']);
  assert.ok(!build('comment.create', { videoId: '123', text: '正文 --yes $(literal)' }).args.includes('--yes'));
});
