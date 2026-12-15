import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { DouyinCliConsole, redactDouyinCliData } from '../server/douyin-cli-console.mjs';

const response = data => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, data }) });
const rejected = (code, details = {}) => ({ exitCode: 1, stdout: JSON.stringify({ ok: false, error: { code, message: 'access_token=DO_NOT_LEAK', details } }) });
const tempRoot = resolve('.codex_tmp');
async function fixture(t, handler = () => response({ success: true }), options = {}) {
  await mkdir(tempRoot, { recursive: true });
  const directory = await mkdtemp(join(tempRoot, 'douyin-console-'));
  const calls = [], cli = { binary: resolve('official-cli-test-only.exe'), env: { TEST_ONLY: 'yes' }, busy: false, openId: 'private-open-account-a', status: async function () { return { installed: true, auth: { openId: this.openId, loggedIn: true } }; }, profile: async function () { return { profile: { openId: this.openId, nickname: '测试昵称' } }; } };
  const service = new DouyinCliConsole({ runtimeDir: directory, cli, run: async (binary, args, opts) => { calls.push({ binary, args: [...args], opts }); return handler(args, opts); }, ...options });
  t.after(async () => { await service.waitForIdle(); assert.ok(resolve(directory).startsWith(tempRoot + sep)); await rm(directory, { recursive: true, force: true }); });
  return { service, calls, cli, directory };
}
const comment = text => ({ action: 'comment.create', input: { videoId: '9223372036854775807', text } });
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(40)]);
async function upload(f, name = 'video.mp4', bytes = mp4) { const path = join(f.directory, name); await writeFile(path, bytes); return path; }

test('catalog is complete and local; read commands use same binary and preserve exact data without credentials', async t => {
  const f = await fixture(t, () => ({ exitCode: 0, stdout: '{"ok":true,"data":{"err_no":0,"data":{"Id":9223372036854775807,"access_token":"SECRET","device":{"value":"PRIVATE"},"voice_ids":["HIDDEN"],"private_key":"KEY","title":"作品"}}}' }));
  const cat = await f.service.catalog(); assert.ok(cat.actions.length > 35); assert.ok(cat.categories.length > 5); assert.equal(f.calls.length, 0);
  const { receipt } = await f.service.run({ action: 'video.get', input: { videoId: '9223372036854775807' } });
  assert.equal(receipt.status, 'success'); assert.equal(receipt.data.Id, '9223372036854775807');
  assert.equal(f.calls[0].binary, f.cli.binary); assert.equal(f.calls[0].opts.env.TEST_ONLY, 'yes');
  const visible = JSON.stringify(await f.service.history()); assert.doesNotMatch(visible, /SECRET|PRIVATE|HIDDEN|private-open-account|accountHash|fingerprint/);
  const disk = await readFile(join(f.service.directory, 'receipts.json'), 'utf8'); assert.doesNotMatch(disk, /SECRET|PRIVATE|HIDDEN|private-open-account/);
});

test('prepare never writes, review is concrete, confirmation is one-use and background results are durable', async t => {
  let finish; const f = await fixture(t, () => new Promise(done => { finish = done; }));
  const plan = await f.service.prepare(comment('最终评论\n第二行'));
  assert.equal(f.calls.length, 0); assert.equal(plan.review.account, '测试昵称'); assert.equal(plan.review.fields.find(item => item.name === 'text').value, '最终评论\n第二行');
  const accepted = await f.service.confirm({ confirmationId: plan.confirmationId, confirmed: true });
  assert.equal(accepted.receipt.status, 'pending'); assert.equal(f.calls.length, 1); assert.equal(f.calls[0].args.at(-1), '--yes');
  await assert.rejects(f.service.confirm({ confirmationId: plan.confirmationId, confirmed: true }), { code: 'CONFIRMATION_EXPIRED' });
  finish(response({ comment_id: '9223372036854775807' })); await f.service.waitForIdle();
  assert.equal((await f.service.history()).receipts[0].status, 'success');
  await assert.rejects(f.service.prepare(comment('最终评论\n第二行')), { code: 'DUPLICATE_OPERATION' });
});

test('write cannot bypass confirmation, expire, change account, or be replayed after restart', async t => {
  let now = 1000; const f = await fixture(t, undefined, { now: () => now });
  await assert.rejects(f.service.run(comment('a')), { code: 'CONFIRMATION_REQUIRED' });
  const expired = await f.service.prepare(comment('a')); now += 300001;
  await assert.rejects(f.service.confirm({ confirmationId: expired.confirmationId, confirmed: true }), { code: 'CONFIRMATION_EXPIRED' });
  const switched = await f.service.prepare(comment('b')); f.cli.openId = 'other-account';
  await assert.rejects(f.service.confirm({ confirmationId: switched.confirmationId, confirmed: true }), { code: 'ACCOUNT_CHANGED' });
  const old = await f.service.prepare(comment('c'));
  const restarted = new DouyinCliConsole({ runtimeDir: f.directory, cli: f.cli, run: async () => { throw new Error('must not run'); } });
  await assert.rejects(restarted.confirm({ confirmationId: old.confirmationId, confirmed: true }), { code: 'CONFIRMATION_EXPIRED' });
  assert.equal(f.calls.length, 0);
});

test('timeouts and unknown write results become uncertain and remain blocked across service instances', async t => {
  const f = await fixture(t, () => { throw Object.assign(new Error('private failure'), { code: 'CLI_TIMEOUT' }); });
  const plan = await f.service.prepare(comment('timeout'));
  await f.service.confirm({ confirmationId: plan.confirmationId, confirmed: true }); await f.service.waitForIdle();
  const receipt = (await f.service.history()).receipts[0]; assert.equal(receipt.status, 'uncertain'); assert.equal(receipt.code, 'CLI_TIMEOUT');
  assert.doesNotMatch(JSON.stringify(receipt), /private failure/);
  const restarted = new DouyinCliConsole({ runtimeDir: f.directory, cli: f.cli });
  await assert.rejects(restarted.prepare(comment('timeout')), { code: 'DUPLICATE_OPERATION' });
  assert.equal(f.calls.length, 1);
});

test('same process operations serialize and a second service cannot execute while OS lock is owned', async t => {
  let finish; const f = await fixture(t, () => new Promise(done => { finish = done; }));
  const plan = await f.service.prepare(comment('first'));
  await f.service.confirm({ confirmationId: plan.confirmationId, confirmed: true });
  const other = new DouyinCliConsole({ runtimeDir: f.directory, cli: { ...f.cli, busy: false }, run: () => { throw new Error('must not run'); } });
  await assert.rejects(other.run({ action: 'version' }), { code: 'CLI_BUSY' });
  let secondDone = false;
  const queued = f.service.prepare(comment('second')).then(() => { secondDone = true; });
  await new Promise(done => setImmediate(done)); assert.equal(secondDone, false);
  finish(response({ success: true })); await queued; assert.equal(secondDone, true);
});

test('termination uncertainty keeps account and OS gates closed until actual process close', async t => {
  let close; const terminated = new Promise(done => { close = done; });
  const f = await fixture(t, () => { const error = Object.assign(new Error('unknown'), { code: 'CLI_TERMINATION_UNCONFIRMED' }); error.terminationConfirmed = terminated; throw error; });
  const plan = await f.service.prepare(comment('one'));
  await f.service.confirm({ confirmationId: plan.confirmationId, confirmed: true }); await f.service.waitForIdle();
  assert.equal(f.cli.busy, true); assert.equal((await f.service.history()).receipts[0].status, 'uncertain');
  await assert.rejects(f.service.prepare(comment('two')), { code: 'CLI_BUSY' });
  close();
  for (let i = 0; i < 100; i++) { if (!(await readdir(f.service.directory)).includes('execution.lock')) break; await new Promise(done => setTimeout(done, 5)); }
  assert.equal(f.cli.busy, false); assert.ok(!(await readdir(f.service.directory)).includes('execution.lock'));
});

test('file hashes are bound at prepare and execution uploads a verified private snapshot', async t => {
  let snapshot;
  const f = await fixture(t, async args => { snapshot = args[args.indexOf('--file') + 1]; const bytes = await readFile(snapshot); assert.deepEqual(bytes, mp4); return response({ video_id: 'uploaded-media' }); });
  const file = await upload(f); const plan = await f.service.prepare({ action: 'video.upload', input: { file } });
  assert.equal(plan.review.files[0].size, mp4.length); assert.match(plan.review.files[0].sha256, /^[0-9a-f]{64}$/);
  await f.service.confirm({ confirmationId: plan.confirmationId, confirmed: true }); await f.service.waitForIdle();
  assert.notEqual(snapshot, file); assert.equal((await f.service.history()).receipts[0].status, 'success');
  await assert.rejects(readFile(snapshot), { code: 'ENOENT' });
  const changed = await f.service.prepare({ action: 'video.upload', input: { file: await upload(f, 'different.mp4', Buffer.concat([mp4, Buffer.from('a')])) } });
  await writeFile(join(f.directory, 'different.mp4'), Buffer.concat([mp4, Buffer.from('b')]));
  await assert.rejects(f.service.confirm({ confirmationId: changed.confirmationId, confirmed: true }), { code: 'FILE_CHANGED' });
  assert.equal(f.calls.length, 1);
});

test('media in production runtime is allowed but credential paths and false media are rejected', async t => {
  const f = await fixture(t);
  const output = join(f.directory, 'runtime', 'daily-production'); await mkdir(output, { recursive: true });
  const file = join(output, 'movie.mp4'); await writeFile(file, mp4);
  await f.service.prepare({ action: 'video.upload', input: { file } });
  const credential = join(f.directory, 'runtime', 'credentials'); await mkdir(credential, { recursive: true });
  const denied = join(credential, 'private.mp4'); await writeFile(denied, mp4);
  await assert.rejects(f.service.prepare({ action: 'video.upload', input: { file: denied } }), { code: 'FILE_PATH_DENIED' });
  await assert.rejects(f.service.prepare({ action: 'video.upload', input: { file: await upload(f, 'fake.mp4', Buffer.from('sensitive text')) } }), { code: 'FILE_TYPE_DENIED' });
  assert.equal(f.calls.length, 0);
});

test('publication review retains exact complete text, visibility labels and explicit defaults', async t => {
  const f = await fixture(t);
  const first = await f.service.prepare({ action: 'video.publish', input: { videoId: 'encrypted-media', title: '最终完整文案', privateStatus: '1' } });
  assert.equal(first.review.fields.find(item => item.name === 'privateStatus').value, '仅自己');
  assert.match(first.review.fields.find(item => item.name === 'cover').value, /默认.*尚未核验/);
  const second = await f.service.prepare({ action: 'video.publish', input: { videoId: 'encrypted-media', title: '其他文案' } });
  assert.match(second.review.fields.find(item => item.name === 'privateStatus').value, /默认.*尚未核验/);
  const profile = '完整人设\n'.repeat(3500);
  const full = await f.service.prepare({ action: 'avatar.profile.update', input: { profile } });
  assert.equal(full.review.fields.find(item => item.name === 'profile').value, profile);
});

test('HTTP success and CLI ok do not hide nested business failures or update-check errors', async t => {
  const f = await fixture(t, args => args[0] === 'self' ? rejected('SOME_PLATFORM_FAILURE') : response({ err_no: 34, data: { result: true } }));
  const read = await f.service.run({ action: 'video.get', input: { videoId: '1' } }); assert.equal(read.receipt.status, 'failed'); assert.equal(read.receipt.code, 'CLI_BUSINESS_ERROR');
  const update = await f.service.run({ action: 'self.check' }); assert.equal(update.receipt.status, 'failed');
  assert.doesNotMatch(JSON.stringify(await f.service.history()), /DO_NOT_LEAK/);
  await assert.rejects(f.service.prepare({ action: 'self.update' }), { code: 'PLATFORM_UNSUPPORTED' });
});

test('external runtime requires deployed code at both review and execution', async t => {
  let deployed = false;
  const f = await fixture(t, args => args.slice(0, 3).join(' ') === 'high-code-avatar publish status' ? response({ Publish: { Status: deployed ? 'DEPLOYED' : 'DEPLOYING' } }) : response({ success: true }));
  const request = { action: 'avatar.biz.activate', input: { bizId: 'format', runtime: 'external' } };
  await assert.rejects(f.service.prepare(request), { code: 'DEPLOYMENT_NOT_READY' });
  deployed = true; const plan = await f.service.prepare(request); assert.equal(plan.review.fields.find(item => item.name === 'runtime').value, '自己写代码定制');
  deployed = false; await assert.rejects(f.service.confirm({ confirmationId: plan.confirmationId, confirmed: true }), { code: 'DEPLOYMENT_NOT_READY' });
  assert.ok(f.calls.every(call => call.args.join(' ').startsWith('high-code-avatar publish status')));
});

test('avatar creation checks both current base-avatar sources and never creates over an existing avatar', async t => {
  const f = await fixture(t, args => args.join(' ').startsWith('avatar biz list') ? response({ BizIdList: [] }) : response({ OnlineConfigKey: 'exists', OnlineProfile: '' }));
  await assert.rejects(f.service.prepare({ action: 'avatar.create' }), { code: 'AVATAR_ALREADY_EXISTS' });
  assert.equal(f.calls.length, 2); assert.ok(f.calls.every(call => !call.args.includes('--yes')));
});

test('agreement approval is tied to the platform URL and account, never automatically accepted', async t => {
  const legal = 'https://example.test/legal/terms';
  const f = await fixture(t, args => {
    if (args.join(' ').startsWith('avatar biz list')) return response({ BizIdList: [] });
    if (args.join(' ').startsWith('avatar profile get')) return response({ OnlineConfigKey: '', OnlineProfile: '' });
    if (args.join(' ').startsWith('avatar create')) return rejected('AGREEMENT_REQUIRED', { agreement_url: legal });
    if (args.join(' ').startsWith('avatar agreement confirm')) return response({ agreed: true });
    throw new Error('unexpected');
  });
  const request = { action: 'avatar.agreement.confirm', input: { agreementUrl: legal, agreementRead: true, agreed: true } };
  await assert.rejects(f.service.prepare(request), { code: 'AGREEMENT_NOT_REVIEWED' });
  const create = await f.service.prepare({ action: 'avatar.create' }); await f.service.confirm({ confirmationId: create.confirmationId, confirmed: true }); await f.service.waitForIdle();
  assert.equal((await f.service.history()).receipts[0].code, 'AGREEMENT_REQUIRED');
  assert.deepEqual((await f.service.history()).receipts[0].data.agreementUrls, [legal]);
  assert.equal(f.calls.filter(call => call.args.includes('agreement')).length, 0);
  const agree = await f.service.prepare(request); assert.equal(agree.review.fields.find(item => item.name === 'agreementUrl').value, legal);
  await f.service.confirm({ confirmationId: agree.confirmationId, confirmed: true }); await f.service.waitForIdle();
  assert.equal((await f.service.history()).receipts[0].status, 'success');
  f.cli.openId = 'other-account'; await assert.rejects(f.service.prepare(request), { code: 'AGREEMENT_NOT_REVIEWED' });
});

test('publish requires same-account artifact evidence, and accepted deployment remains pending remotely', async t => {
  const artifact = 'https://example.test/artifact.zip';
  const f = await fixture(t, args => args.join(' ').startsWith('high-code-avatar get') ? response({ CodeArtifactURL: artifact }) : response({ Version: 'v1', Publish: { Status: 'DEPLOYING' } }));
  await assert.rejects(f.service.prepare({ action: 'high-code-avatar.publish.start', input: { codeArtifactUrl: 'https://elsewhere.test/not-ours.zip' } }), { code: 'ARTIFACT_NOT_VERIFIED' });
  const plan = await f.service.prepare({ action: 'high-code-avatar.publish.start', input: { codeArtifactUrl: artifact } });
  await f.service.confirm({ confirmationId: plan.confirmationId, confirmed: true }); await f.service.waitForIdle();
  const receipt = (await f.service.history()).receipts[0]; assert.equal(receipt.status, 'success'); assert.equal(receipt.remotePending, true); assert.match(receipt.summary, /尚待查询/);
});

test('voice preview checks readiness and never displays internal voice identities', async t => {
  let ready = false;
  const f = await fixture(t, args => args.join(' ').startsWith('avatar voice query') ? response({ generate_status: ready ? 2 : 1, has_avatar_voice: ready, voice_id: 'DO_NOT_SHOW' }) : response({ audio_url: 'https://example.test/audio.mp3', voice_id: 'DO_NOT_SHOW', voice_type: 'PRIVATE_TYPE' }));
  const pending = await f.service.run({ action: 'avatar.voice.preview' }); assert.equal(pending.receipt.status, 'failed'); assert.equal(f.calls.length, 1);
  ready = true; const preview = await f.service.run({ action: 'avatar.voice.preview' }); assert.equal(preview.receipt.data.audio_url, 'https://example.test/audio.mp3'); assert.doesNotMatch(JSON.stringify(await f.service.history()), /DO_NOT_SHOW|PRIVATE_TYPE/);
});

test('redaction keeps public visibility and pagination values but strips all private identity variants', () => {
  assert.deepEqual(redactDouyinCliData({ privateStatus: 1, Cursor: '9223372036854775807', PageToken: '9223372036854775806', voice_ids: ['x'], VoiceID: 'y', OpenUid: 'z', data: { device_id: 'p', Authorization: 'secret', valid: true } }), { privateStatus: 1, Cursor: '9223372036854775807', PageToken: '9223372036854775806', data: { valid: true } });
});

test('confirmation preserves mixed URL text and rejects redacted credential text instead of sending it unseen', async t => {
  const f = await fixture(t);
  for (const text of ['请看 https://example.test/video\n完整第二行', 'https://example.test/video 这是说明']) {
    const plan = await f.service.prepare(comment(text)); assert.equal(plan.review.fields.find(item => item.name === 'text').value, text);
  }
  await assert.rejects(f.service.prepare(comment('access_token=private-credential')), { code: 'SENSITIVE_INPUT' });
  assert.equal(f.calls.length, 0);
});

test('incomplete upload receipts are uncertain, known failure deployments are not reported as accepted', async t => {
  const f = await fixture(t, args => args.join(' ').startsWith('high-code-avatar get') ? response({ CodeArtifactURL: 'https://example.test/code.zip' }) : args.join(' ').startsWith('high-code-avatar publish start') ? response({ Publish: { Status: 'FAILED' } }) : response({ success: true }));
  const uploadPlan = await f.service.prepare({ action: 'video.upload', input: { file: await upload(f) } });
  await f.service.confirm({ confirmationId: uploadPlan.confirmationId, confirmed: true }); await f.service.waitForIdle();
  assert.equal((await f.service.history()).receipts[0].status, 'uncertain');
  const publish = await f.service.prepare({ action: 'high-code-avatar.publish.start', input: { codeArtifactUrl: 'https://example.test/code.zip' } });
  await f.service.confirm({ confirmationId: publish.confirmationId, confirmed: true }); await f.service.waitForIdle();
  assert.equal((await f.service.history()).receipts[0].status, 'failed'); assert.match((await f.service.history()).receipts[0].summary, /部署失败/);
});

test('interrupted pending receipt becomes uncertain without resuming or resubmitting it', async t => {
  const f = await fixture(t);
  await f.service.store.update(state => { state.receipts.push({ id: 'interrupted', action: 'comment.create', status: 'pending', fingerprint: 'hash', ownerPid: 2147483647, accountHash: 'hash' }); });
  const history = await f.service.history(); assert.equal(history.receipts[0].status, 'uncertain'); assert.equal(f.calls.length, 0);
});

function oneFileZip(name) {
  const filename = Buffer.from(name), local = Buffer.alloc(30), central = Buffer.alloc(46), end = Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50); local.writeUInt16LE(filename.length, 26);
  central.writeUInt32LE(0x02014b50); central.writeUInt16LE(filename.length, 28);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length + filename.length, 12); end.writeUInt32LE(local.length + filename.length, 16);
  return Buffer.concat([local, filename, central, filename, end]);
}
test('ZIP uploads inspect archive paths and reject bundled credentials without executing any archive content', async t => {
  const f = await fixture(t, args => args.join(' ').startsWith('avatar biz list') ? response({ BizIdList: ['format'] }) : response({ OnlineConfigKey: 'existing', OnlineProfile: 'profile' }));
  const valid = await upload(f, 'code.zip', oneFileZip('agent.js'));
  const plan = await f.service.prepare({ action: 'high-code-avatar.code.upload', input: { file: valid } }); assert.equal(plan.review.files[0].kind, 'zip');
  const credential = await upload(f, 'private.zip', oneFileZip('.env.local'));
  await assert.rejects(f.service.prepare({ action: 'high-code-avatar.code.upload', input: { file: credential } }), { code: 'FILE_ZIP_DENIED' });
  const traversal = await upload(f, 'traversal.zip', oneFileZip('../agent.js'));
  await assert.rejects(f.service.prepare({ action: 'high-code-avatar.code.upload', input: { file: traversal } }), { code: 'FILE_ZIP_DENIED' });
  assert.ok(f.calls.every(call => !call.args.includes('--yes')));
});

test('a ready old voice does not mark the latest submitted recording complete', async t => {
  const f = await fixture(t, () => response({ generate_status: 2, has_avatar_voice: true, resource_path: 'old-recording', voice_id: 'hidden' }));
  const account = await f.service.account();
  await f.service.store.update(state => { state.receipts.push({ id: 'previous', action: 'avatar.voice.create', status: 'success', accountHash: account.accountHash, data: { tos_object_key: 'new-recording' } }); });
  const result = await f.service.run({ action: 'avatar.voice.query' }); assert.equal(result.receipt.remotePending, true); assert.match(result.receipt.summary, /尚未确认生成完成/);
});

test('gateway business wrappers validate nested avatar status and allow only empty high-code Error objects', async t => {
  const outcomes = [response({ err_no: 0, data: { BaseResp: { StatusCode: 9 } } }), response({ err_no: 0, data: { avatar: { BaseResp: { StatusCode: 9 } } } }), response({ Error: {}, Exists: false }), response({ Error: { code: '0', message: 'not a documented success code' }, Exists: false })];
  const f = await fixture(t, () => outcomes.shift());
  for (let index = 0; index < 2; index++) {
    const result = await f.service.run({ action: 'avatar.profile.get' }); assert.equal(result.receipt.status, 'failed'); assert.equal(result.receipt.code, 'CLI_BUSINESS_ERROR');
  }
  assert.equal((await f.service.run({ action: 'high-code-avatar.get' })).receipt.status, 'success');
  assert.equal((await f.service.run({ action: 'high-code-avatar.get' })).receipt.status, 'failed');
});

test('avatar mutation requires a successful BaseResp and never trusts a generic ok-only result', async t => {
  let data = { accepted: true };
  const f = await fixture(t, () => response(data));
  const unknown = await f.service.prepare({ action: 'avatar.profile.update', input: { profile: '人设一' } });
  await f.service.confirm({ confirmationId: unknown.confirmationId, confirmed: true }); await f.service.waitForIdle();
  assert.equal((await f.service.history()).receipts[0].status, 'uncertain');
  data = { BaseResp: { StatusCode: 0 } };
  const success = await f.service.prepare({ action: 'avatar.profile.update', input: { profile: '人设二' } });
  await f.service.confirm({ confirmationId: success.confirmationId, confirmed: true }); await f.service.waitForIdle();
  assert.equal((await f.service.history()).receipts[0].status, 'success');
});

test('logout and reversible settings accept a fresh explicit confirmation after a previous success', async t => {
  const f = await fixture(t, () => response({ BaseResp: { StatusCode: 0 }, success: true }));
  const requests = [
    { action: 'auth.logout' },
    { action: 'avatar.biz.activate', input: { bizId: 'format', runtime: 'internal' } },
    { action: 'avatar.biz.close', input: { bizId: 'format' } },
    { action: 'avatar.biz.runtime.update', input: { bizId: 'format', runtime: 'internal' } },
    { action: 'avatar.profile.update', input: { profile: '原有人设' } },
  ];
  for (const request of requests) {
    for (let repeat = 0; repeat < 2; repeat++) {
      const plan = await f.service.prepare(request); await f.service.confirm({ confirmationId: plan.confirmationId, confirmed: true }); await f.service.waitForIdle();
      assert.equal((await f.service.history()).receipts[0].status, 'success');
    }
  }
  assert.equal(f.calls.length, requests.length * 2);
});

test('reversible settings still cannot repeat an uncertain operation', async t => {
  const f = await fixture(t, () => { throw Object.assign(new Error('timeout'), { code: 'CLI_TIMEOUT' }); });
  const request = { action: 'avatar.profile.update', input: { profile: '人设' } };
  const plan = await f.service.prepare(request); await f.service.confirm({ confirmationId: plan.confirmationId, confirmed: true }); await f.service.waitForIdle();
  await assert.rejects(f.service.prepare(request), { code: 'DUPLICATE_OPERATION' });
});

test('code deployment blocks active and duplicate versions but permits a verified rollback after another version', async t => {
  const original = 'https://example.test/v1.zip'; let active = '', status = '', published = 0, artifact = original;
  const f = await fixture(t, args => {
    const command = args.slice(0, 3).join(' ');
    if (command.startsWith('high-code-avatar get')) return response({ CodeArtifactURL: artifact, ...(status ? { Publish: { Status: status, Version: active } } : {}) });
    if (command === 'high-code-avatar publish status') return response({ Publish: { Status: status, Version: active } });
    if (command === 'high-code-avatar publish start') return response({ Version: `v${++published}`, Publish: { Status: 'DEPLOYING' } });
    throw new Error('unexpected');
  });
  const request = { action: 'high-code-avatar.publish.start', input: { codeArtifactUrl: original } };
  const first = await f.service.prepare(request); await f.service.confirm({ confirmationId: first.confirmationId, confirmed: true }); await f.service.waitForIdle();
  status = 'DEPLOYING'; active = 'v1'; await assert.rejects(f.service.prepare(request), { code: 'DEPLOYMENT_IN_PROGRESS' });
  status = 'DEPLOYED'; await assert.rejects(f.service.prepare(request), { code: 'DUPLICATE_OPERATION' });
  active = 'v2'; artifact = 'https://example.test/v2.zip';
  const rollback = await f.service.prepare(request); assert.ok(rollback.confirmationId); assert.equal(published, 1);
});

test('an empty Publish object never proves that a deployment was accepted', async t => {
  const f = await fixture(t, args => args.join(' ').startsWith('high-code-avatar get') ? response({ CodeArtifactURL: 'https://example.test/code.zip' }) : response({ Publish: {} }));
  const plan = await f.service.prepare({ action: 'high-code-avatar.publish.start', input: { codeArtifactUrl: 'https://example.test/code.zip' } });
  await f.service.confirm({ confirmationId: plan.confirmationId, confirmed: true }); await f.service.waitForIdle();
  assert.equal((await f.service.history()).receipts[0].status, 'uncertain');
});

test('documented CLI readback confirms only the requested avatar effect, including Changed false', async t => {
  let result;
  const f = await fixture(t, () => response(result));
  for (const [request, data] of [
    [{ action: 'avatar.biz.activate', input: { bizId: 'format', runtime: 'internal' } }, { BizId: 'format', Active: true }],
    [{ action: 'avatar.biz.close', input: { bizId: 'format' } }, { BizId: 'format', Active: false }],
    [{ action: 'avatar.biz.runtime.update', input: { bizId: 'format', runtime: 'internal' } }, { BizId: 'format', IsDouyinCLIExternalBizId: false, Changed: false }],
    [{ action: 'avatar.profile.update', input: { profile: '完整人设\n第二行' } }, { OnlineProfile: '完整人设\n第二行' }],
  ]) {
    result = data;
    const plan = await f.service.prepare(request); await f.service.confirm({ confirmationId: plan.confirmationId, confirmed: true }); await f.service.waitForIdle();
    assert.equal((await f.service.history()).receipts[0].status, 'success');
  }
  result = { BizId: 'other', Active: false };
  const mismatch = await f.service.prepare({ action: 'avatar.biz.close', input: { bizId: 'format' } });
  await f.service.confirm({ confirmationId: mismatch.confirmationId, confirmed: true }); await f.service.waitForIdle();
  assert.equal((await f.service.history()).receipts[0].status, 'uncertain');
});

test('voice replacement waits for terminal state and permits restoring a recording after another voice', async t => {
  let state = { generate_status: 0, has_avatar_voice: false };
  const f = await fixture(t, args => args.join(' ').startsWith('avatar voice query') ? response(state) : response({ accepted: true, tos_object_key: 'new-recording' }));
  const request = { action: 'avatar.voice.create', input: { audioFile: await upload(f, 'voice.m4a'), audioFormat: 'm4a' } };
  const initial = await f.service.prepare(request); await f.service.confirm({ confirmationId: initial.confirmationId, confirmed: true }); await f.service.waitForIdle();
  state = { generate_status: 1, has_avatar_voice: false }; await assert.rejects(f.service.prepare(request), { code: 'VOICE_GENERATING' });
  state = { generate_status: 2, has_avatar_voice: true, resource_path: 'new-recording' }; await assert.rejects(f.service.prepare(request), { code: 'DUPLICATE_OPERATION' });
  state.resource_path = 'a-different-recording'; assert.ok((await f.service.prepare(request)).confirmationId);
});

test('known official argument errors retain a safe actionable code and never persist raw diagnostics', async t => {
  const raw = { exitCode: 1, stdout: JSON.stringify({ ok: false, error: { code: 'INVALID_ARGUMENT', message: 'count must be 1-30; access_token=DO_NOT_LEAK; D:\\private\\account.json', retryable: false, details: { device: 'PRIVATE_DEVICE' } } }) };
  const f = await fixture(t, () => raw);
  const result = await f.service.run({ action: 'video.list' });
  assert.equal(result.receipt.status, 'failed'); assert.equal(result.receipt.code, 'INVALID_ARGUMENT');
  assert.match(result.receipt.summary, /1–30/); assert.match(result.receipt.summary, /开始时间.*结束时间/);
  assert.doesNotMatch(JSON.stringify(result), /DO_NOT_LEAK|PRIVATE_DEVICE|account\.json|count must/);
  const disk = await readFile(join(f.service.directory, 'receipts.json'), 'utf8'); assert.doesNotMatch(disk, /DO_NOT_LEAK|PRIVATE_DEVICE|account\.json|retryable/);
});

test('local parameter rejection is definite but explicit uncertainty and unknown write errors stay protected', async t => {
  let code = 'INVALID_ARGUMENT', details = {};
  const f = await fixture(t, () => rejected(code, details));
  async function execute(text) { const plan = await f.service.prepare(comment(text)); await f.service.confirm({ confirmationId: plan.confirmationId, confirmed: true }); await f.service.waitForIdle(); return (await f.service.history()).receipts[0]; }
  assert.equal((await execute('locally rejected')).status, 'failed');
  assert.ok((await f.service.prepare(comment('locally rejected'))).confirmationId);
  details = { outcome: 'unknown' }; const uncertain = await execute('outcome unknown'); assert.equal(uncertain.status, 'uncertain'); assert.equal(uncertain.code, 'INVALID_ARGUMENT');
  await assert.rejects(f.service.prepare(comment('outcome unknown')), { code: 'DUPLICATE_OPERATION' });
  details = {}; code = 'UNRECOGNIZED_SERVER_CODE_WITH_SECRET';
  const unknown = await execute('unrecognized'); assert.equal(unknown.status, 'uncertain'); assert.equal(unknown.code, 'CLI_REQUEST_FAILED'); assert.doesNotMatch(JSON.stringify(unknown), /UNRECOGNIZED_SERVER_CODE_WITH_SECRET|DO_NOT_LEAK/);
});

test('official auth, API and response errors have useful safe hints without claiming a write was rejected', async t => {
  let code = 'AUTH_REFRESH_FAILED'; const f = await fixture(t, () => rejected(code));
  const refresh = await f.service.run({ action: 'user.profile' }); assert.equal(refresh.receipt.code, code); assert.match(refresh.receipt.summary, /续期未完成/);
  code = 'AUTH_DEVICE_UNAVAILABLE'; const device = await f.service.run({ action: 'user.profile' }); assert.equal(device.receipt.code, code); assert.match(device.receipt.summary, /设备/);
  code = 'INVALID_RESPONSE'; const empty = await f.service.run({ action: 'high-code-avatar.publish.status' }); assert.equal(empty.receipt.code, code); assert.match(empty.receipt.summary, /没有取得完整.*部署状态/);
  for (const error of ['INVALID_RESPONSE', 'API_ERROR', 'AUTH_REFRESH_FAILED', 'REQUEST_TIMEOUT']) {
    code = error; const plan = await f.service.prepare(comment(error)); await f.service.confirm({ confirmationId: plan.confirmationId, confirmed: true }); await f.service.waitForIdle();
    const receipt = (await f.service.history()).receipts[0]; assert.equal(receipt.code, error); assert.equal(receipt.status, 'uncertain'); assert.match(receipt.summary, /不能直接重复提交/);
  }
});

test('publication and comments with empty or unknown business results remain uncertain and cannot be repeated', async t => {
  let data;
  const f = await fixture(t, () => response(data));
  const actions = [
    suffix => ({ action: 'video.publish', input: { videoId: 'uploaded-media', title: suffix } }),
    suffix => comment(suffix),
    suffix => ({ action: 'comment.reply', input: { videoId: '1', commentId: '2', text: suffix } }),
  ];
  for (const build of actions) {
    for (const [index, payload] of [{}, { future_field: 'unknown' }, { err_no: 0, data: {} }, { meta: { status_code: 0 } }, { success: true }].entries()) {
      data = payload; const request = build(`unknown-${index}`);
      const plan = await f.service.prepare(request); await f.service.confirm({ confirmationId: plan.confirmationId, confirmed: true }); await f.service.waitForIdle();
      const receipt = (await f.service.history()).receipts[0]; assert.equal(receipt.status, 'uncertain'); assert.equal(receipt.code, 'WRITE_OUTCOME_UNKNOWN');
      await assert.rejects(f.service.prepare(request), { code: 'DUPLICATE_OPERATION' });
    }
  }
});

test('explicit successful business status permits legitimate publication and comments without invented IDs', async t => {
  let data;
  const f = await fixture(t, () => response(data));
  for (const [index, payload] of [{ status_code: 0 }, { data: { error_code: 0 } }, { err_no: 0, data: { BaseResp: { StatusCode: 0 } } }].entries()) {
    data = payload;
    for (const request of [{ action: 'video.publish', input: { videoId: 'media', title: `no-id-${index}` } }, comment(`no-id-${index}`), { action: 'comment.reply', input: { videoId: '1', commentId: '2', text: `no-id-${index}` } }]) {
      const plan = await f.service.prepare(request); await f.service.confirm({ confirmationId: plan.confirmationId, confirmed: true }); await f.service.waitForIdle();
      const receipt = (await f.service.history()).receipts[0]; assert.equal(receipt.status, 'success'); assert.match(receipt.summary, /已提交.*审核.*公开可见/);
      assert.doesNotMatch(JSON.stringify(receipt.data), /comment_id|item_id|aweme_id/);
    }
  }
});

test('actual post and comment results are recognized while upload-only and contradictory stage results are not', async t => {
  let data;
  const f = await fixture(t, () => response(data));
  const cases = [
    [{ action: 'video.publish', input: { videoId: 'media', title: 'post-result' } }, { publish: { data: { item_id: '9223372036854775807' } } }, 'success'],
    [comment('comment-result'), { comment: { cid: '9223372036854775807' } }, 'success'],
    [{ action: 'video.publish', input: { videoId: 'media', title: 'upload-only' } }, { video_id: 'uploaded-media', upload: { error_code: 0 } }, 'uncertain'],
    [{ action: 'video.publish', input: { videoId: 'media', title: 'conflicting' } }, { status_code: 0, publish: { error_code: 99 } }, 'failed'],
  ];
  for (const [request, payload, status] of cases) {
    data = payload; const plan = await f.service.prepare(request); await f.service.confirm({ confirmationId: plan.confirmationId, confirmed: true }); await f.service.waitForIdle();
    assert.equal((await f.service.history()).receipts[0].status, status);
  }
});
