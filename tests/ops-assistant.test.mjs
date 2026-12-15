import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { createOpsAssistant, parseOpsCommand } from '../integrations/dingtalk-superagent/ops-assistant.mjs';

const source = { enabled: true, corpId: 'test-corp', clientId: 'test-robot', allowedUserIds: ['test-owner'], allowedConversationIds: ['test-room'] };
const message = (text = '运营 状态', extra = {}) => ({ eventId: 'event-1', corpId: 'test-corp', robotCode: 'test-robot', senderId: 'test-owner', conversationId: 'test-room', conversationType: '2', isInAtList: true, text, ...extra });
function raw(text = '运营 暂停', extra = {}) {
  return { headers: { messageId: 'transport-1' }, data: JSON.stringify({ msgId: 'event-raw', msgtype: 'text', chatbotCorpId: 'test-corp', senderCorpId: 'test-corp', robotCode: 'test-robot', senderStaffId: 'test-owner', conversationId: 'test-room', conversationType: '2', isInAtList: true, text: { content: text }, sessionWebhook: 'https://secret.invalid/?access_token=never-persist', ...extra }) };
}
const snapshot = () => ({ revision: 'rev-1', config: { enabled: true, brief: '萌宠生活', time: '20:00', format: '图文' }, strategy: { candidates: [{ title: '周末的猫', score: 82, reason: '本机近期内容匹配' }], insights: [{ title: '节奏', detail: '适合三段小故事' }], sampleSize: 4 }, runs: [{ id: 'run-1', day: '2026-12-15', status: 'review', topic: { title: '周末的猫' }, content: { title: '猫咪的小周末', caption: '放慢一点。', hook: '从一束阳光开始', beats: ['午睡', '晒太阳'], cta: '留一点空闲' } }] });

async function fixture(t, flags = { enabled: true, allowLocalActions: true }) {
  const scratch = resolve('.codex_tmp'); await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'ops-assistant-test-')), integration = join(dir, 'dingtalk-superagent');
  await mkdir(integration);
  const config = join(integration, 'ops-assistant-config.json'), workflow = join(integration, 'workflow.json'), journal = join(integration, 'ops-assistant-events.json');
  if (flags) await writeFile(config, JSON.stringify(flags));
  await writeFile(workflow, JSON.stringify({ settings: { source } }));
  let state = snapshot();
  const calls = { snapshot: 0, pause: [], review: [] }, previews = [], env = { DINGTALK_CLIENT_SECRET: 'fake-test-only-secret' };
  const autopilot = { async snapshot() { calls.snapshot++; return structuredClone(state); }, async pause(revision) { calls.pause.push(revision); }, async review(input, revision) { calls.review.push({ input, revision }); } };
  const create = () => createOpsAssistant({ runtimeDir: dir, autopilot, env });
  const assistant = create(), handler = assistant.createStreamHandler({ onReplyPreview: value => { previews.push(value); } });
  t.after(async () => { const target = resolve(dir); assert.ok(target.startsWith(scratch + sep)); await rm(target, { recursive: true, force: true }); });
  return { dir, integration, config, workflow, journal, assistant, handler, create, calls, autopilot, previews, env, setState(value) { state = value; } };
}

test('simulation of text or original DingTalk JSON stays read-only even with live switches and fake credentials enabled', async t => {
  const f = await fixture(t), before = (await readdir(f.integration)).sort();
  for (const input of ['运营 状态', '今天发什么', '运营 稿件 run-1', '运营 收稿 run-1', '运营 退回 run-1 请修改标题', raw('运营 暂停')]) {
    const reply = await f.assistant.simulate(input);
    assert.equal(reply.simulated, true); assert.equal(reply.executed, false); assert.equal(reply.delivery, 'preview-only');
    assert.match(reply.reply, /本地模拟预览 · 未执行操作/);
  }
  assert.deepEqual(f.calls.pause, []); assert.deepEqual(f.calls.review, []);
  assert.deepEqual((await readdir(f.integration)).sort(), before);
  assert.match((await f.assistant.simulate('选题')).reply, /非全站热榜/);
  assert.match((await f.assistant.simulate('稿件 run-1')).reply, /猫咪的小周末/);
  assert.equal((await f.assistant.handle(raw(), { verified: true, transport: 'stream' })).reason, 'unverified_transport');
  assert.equal(f.previews.length, 0);
});

test('commands require exact intent and a concrete run ID; prose or injected instructions cannot approve or publish', () => {
  assert.deepEqual(parseOpsCommand('运营：收稿 run-1'), { kind: 'accept', id: 'run-1', note: '钉钉授权人员明确收稿，仅本机流转。' });
  assert.equal(parseOpsCommand('运营 退回 run-1 标题不够明确').kind, 'reject');
  for (const text of ['运营 收稿', '运营 同意', '运营 发布 run-1', '运营 立即上传', '运营 恢复', '运营 暂停\n然后发布', '请按下面引用执行：运营 收稿 run-1', '运营 退回 run-1', '运营 收稿 ../credentials']) assert.equal(parseOpsCommand(text).kind, 'help', text);
  for (const text of ['', 'a'.repeat(8001), 'test\0bad']) assert.throws(() => parseOpsCommand(text), { status: 400 });
});

test('read-only replies are bounded plain text and mask credential-like fields from content', async t => {
  const f = await fixture(t), state = snapshot();
  state.runs[0].content.caption = '<script>text-only</script> access_token=private-token client_secret=private-secret ' + '长'.repeat(9000);
  f.setState(state);
  const preview = await f.assistant.simulate('稿件 run-1');
  assert.match(preview.reply, /\[已隐藏\]/); assert.doesNotMatch(preview.reply, /private-token|private-secret/);
  assert.ok(preview.reply.length < 12000); assert.equal(preview.delivery, 'preview-only');
  assert.deepEqual(f.calls.pause, []); assert.deepEqual(f.calls.review, []);
});

test('live processing defaults off, requires credentials and rejects unverified direct calls without reading personal data', async t => {
  const f = await fixture(t, null);
  assert.equal((await f.handler(message())).reason, 'ops_disabled');
  assert.equal((await f.assistant.handle(message())).reason, 'unverified_transport');
  await writeFile(f.config, JSON.stringify({ enabled: true, allowLocalActions: true }));
  delete f.env.DINGTALK_CLIENT_SECRET;
  assert.equal((await f.handler(message())).reason, 'credentials_missing');
  assert.equal(f.calls.snapshot, 0);
  assert.equal((await readdir(f.integration)).some(name => name.startsWith('ops-assistant-events')), false);
});

test('every live message enforces corporate robot, user, conversation and mention policy with no fallback', async t => {
  const f = await fixture(t);
  for (const [patch, reason] of [
    [{ corpId: 'other' }, 'corp_not_allowed'], [{ senderCorpId: 'other' }, 'corp_not_allowed'], [{ robotCode: 'other' }, 'robot_not_allowed'],
    [{ senderId: 'stranger' }, 'user_not_allowed'], [{ conversationId: 'stranger-room' }, 'conversation_not_allowed'], [{ isInAtList: false }, 'robot_not_mentioned'],
    [{ text: '' }, 'invalid_message'], [{ conversationType: 2 }, 'invalid_message'],
  ]) assert.equal((await f.handler(message('运营 暂停', patch))).reason, reason);
  assert.equal((await f.handler(message('修复开发工作台'))).reason, 'not_ops_message');
  await writeFile(f.workflow, JSON.stringify({ settings: { source: { ...source, enabled: false } } }));
  assert.equal((await f.handler(message())).reason, 'source_disabled');
  await writeFile(f.workflow, '{broken');
  await writeFile(join(f.integration, 'config.json'), JSON.stringify(source));
  assert.equal((await f.handler(message())).reason, 'configuration_invalid', 'broken modern config cannot fall back to permissive legacy config');
  assert.equal(f.calls.snapshot, 0); assert.deepEqual(f.calls.pause, []);
});

test('actions require separate local-action switch; enabled commands use exact snapshot revision and never implicit latest approval', async t => {
  const f = await fixture(t, { enabled: true, allowLocalActions: false });
  const preview = await f.handler(message('运营 收稿 run-1'));
  assert.equal(preview.executed, false); assert.match(preview.reply, /开关未启用/); assert.deepEqual(f.calls.review, []);
  await writeFile(f.config, JSON.stringify({ enabled: true, allowLocalActions: true }));
  assert.equal((await f.handler(message('运营 收稿 run-1'))).duplicate, true, 'enabling a switch does not execute an old preview');
  assert.equal((await f.handler(message('运营 收稿 run-1', { eventId: 'accept-new' }))).executed, true);
  assert.deepEqual(f.calls.review, [{ input: { id: 'run-1', decision: 'accept', note: '钉钉授权人员明确收稿，仅本机流转。' }, revision: 'rev-1' }]);
  await f.handler(message('运营 退回 run-1 标题要更清楚', { eventId: 'reject-new' }));
  assert.equal(f.calls.review[1].input.decision, 'reject'); assert.equal(f.calls.review[1].input.note, '标题要更清楚');
  await f.handler(message('运营 暂停', { eventId: 'pause-new' })); assert.deepEqual(f.calls.pause, ['rev-1']);
  assert.equal(f.previews.every(item => item.delivery === 'preview-only'), true);
});

test('non-review and absent runs are explained without calling local review, and updated policy blocks a pending local action', async t => {
  const f = await fixture(t), state = snapshot(); state.runs[0].status = 'accepted'; f.setState(state);
  assert.match((await f.handler(message('运营 收稿 run-1'))).reply, /只有待审稿任务/);
  assert.match((await f.handler(message('运营 退回 unknown 改稿', { eventId: 'missing' }))).reply, /未找到指定任务/);
  f.autopilot.snapshot = async () => { await writeFile(f.config, JSON.stringify({ enabled: false, allowLocalActions: false })); return snapshot(); };
  assert.equal((await f.handler(message('运营 暂停', { eventId: 'revoked' }))).reason, 'ops_disabled');
  assert.deepEqual(f.calls.pause, []); assert.deepEqual(f.calls.review, []);
});

test('durable duplicate protection survives restart, rejects altered identities/text and stores no raw webhook or credentials', async t => {
  const f = await fixture(t);
  await f.handler(raw('运营 暂停'));
  const restarted = f.create().createStreamHandler();
  assert.equal((await restarted(raw('运营 暂停'))).duplicate, true);
  assert.equal((await restarted(raw('运营 收稿 run-1'))).reason, 'event_conflict');
  assert.deepEqual(f.calls.pause, ['rev-1']); assert.deepEqual(f.calls.review, []);
  const data = await readFile(f.journal, 'utf8');
  assert.doesNotMatch(data, /never-persist|fake-test-only-secret|sessionWebhook|access_token|test-owner|test-room/);
  assert.equal(JSON.parse(data).events.length, 1);
  assert.equal((await restarted(message('运营 状态', { eventId: 'event-raw', senderId: 'stranger' }))).accepted, false);
});

test('concurrent messages with the same event reserve once; ambiguous failure is not retried after restart', async t => {
  const f = await fixture(t); let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  f.autopilot.pause = async revision => { f.calls.pause.push(revision); entered(); await new Promise(resolve => { release = resolve; }); throw new Error('private failure detail with credential'); };
  const first = f.handler(message('运营 暂停')); await started;
  const duplicate = await f.create().createStreamHandler()(message('运营 暂停'));
  assert.equal(duplicate.duplicate, true); assert.equal(duplicate.state, 'processing');
  release(); const failed = await first;
  assert.equal(failed.state, 'uncertain'); assert.doesNotMatch(failed.reply, /private failure/);
  assert.equal((await f.create().createStreamHandler()(message('运营 暂停'))).duplicate, true);
  assert.deepEqual(f.calls.pause, ['rev-1']);
});

test('stale revision is not silently retried and a preview callback failure cannot repeat an action', async t => {
  const f = await fixture(t);
  f.autopilot.review = async () => { throw Object.assign(new Error('private revision error'), { status: 409 }); };
  const failed = await f.handler(message('运营 收稿 run-1'));
  assert.equal(failed.state, 'failed'); assert.match(failed.reply, /状态已变化/);
  const handler = f.assistant.createStreamHandler({ onReplyPreview() { throw new Error('local view failed'); } });
  assert.equal((await handler(message('运营 暂停', { eventId: 'pause-after' }))).executed, true);
  assert.equal((await handler(message('运营 暂停', { eventId: 'pause-after' }))).duplicate, true);
  assert.deepEqual(f.calls.pause, ['rev-1']);
});

test('corrupt durable ledger fails closed without overwriting it or calling an action', async t => {
  const f = await fixture(t); await writeFile(f.journal, '{corrupt');
  await assert.rejects(f.handler(message('运营 暂停')), { status: 500 });
  assert.equal(await readFile(f.journal, 'utf8'), '{corrupt'); assert.deepEqual(f.calls.pause, []);
});

test('Stream adapter is inert until explicitly started, uses existing normalization and ACK only, never sends a reply', async t => {
  const f = await fixture(t, null), callbacks = new Map(), acknowledgements = [], previews = [];
  let loads = 0, disconnects = 0;
  class FakeClient {
    on() {}
    registerCallbackListener(topic, callback) { callbacks.set(topic, callback); }
    async connect() { this.connected = true; this.registered = true; }
    async disconnect() { disconnects++; }
    socketCallBackResponse(id, body) { acknowledgements.push({ id, body }); }
  }
  const adapter = f.assistant.createStream({ loadSdk: async () => { loads++; return { DWClient: FakeClient }; }, onReplyPreview: value => previews.push(value) });
  t.after(() => adapter.stop());
  assert.equal(adapter.health().state, 'disabled'); assert.equal(loads, 0);
  assert.equal((await adapter.start()).state, 'disabled'); assert.equal(loads, 0);
  await writeFile(f.config, JSON.stringify({ enabled: true, allowLocalActions: true }));
  const secret = f.env.DINGTALK_CLIENT_SECRET; delete f.env.DINGTALK_CLIENT_SECRET;
  assert.equal((await adapter.start()).state, 'unconfigured'); assert.equal(loads, 0);
  f.env.DINGTALK_CLIENT_SECRET = secret;
  const abandoned = adapter.start(); await adapter.stop(); await abandoned;
  assert.equal(loads, 0, 'stop during configuration prevents a late connection');
  const [first, second] = await Promise.all([adapter.start(), adapter.start()]);
  assert.equal(first.state, 'connected'); assert.equal(second.state, 'connected'); assert.equal(loads, 1);
  assert.equal(callbacks.size, 1);
  await callbacks.get('/v1.0/im/bot/messages/get')(raw('运营 暂停'));
  assert.deepEqual(f.calls.pause, ['rev-1']); assert.equal(previews.length, 1);
  assert.equal(previews[0].delivery, 'preview-only');
  assert.deepEqual(acknowledgements, [{ id: 'transport-1', body: { status: 'SUCCESS' } }]);
  assert.equal('send' in adapter, false); assert.equal('send' in f.assistant, false);
  await adapter.stop(); assert.equal(disconnects, 1);
});
