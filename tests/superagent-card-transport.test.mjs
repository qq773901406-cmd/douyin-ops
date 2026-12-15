import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { buildCardRequest, deliverCard, normalizeCardCallback } from '../integrations/dingtalk-superagent/card-transport.mjs';
import { DingTalkStream } from '../integrations/dingtalk-superagent/stream-client.mjs';
import { WorkflowStore } from '../integrations/dingtalk-superagent/workflow-store.mjs';

const ticketId = 'f00f8124-b3da-4dc0-932c-f17b4ecbfc5d';
const outTrackId = 'ae0b1f13-ae41-4dfc-bc45-a953a0529b9d';
const config = { enabled: true, corpId: 'corp-test', clientId: 'robot-test', allowedUserIds: ['owner'], allowedConversationIds: ['group-test'] };
const cards = { enabled: true, templateId: 'test-template.schema' };
const makeMessage = () => ({ kind: 'card', conversationId: 'group-test', conversationType: '2', requesterId: 'owner',
  card: { outTrackId, ticketId, title: '工单测试', text: '已登记', status: 'observed', actions: ['approve', 'stop', 'supplement'] } });
const makeEnvelope = (patch = {}) => ({ headers: { messageId: 'delivery-id' }, data: JSON.stringify({
  type: 'actionCallback', userIdType: 1, userId: 'owner', corpId: 'corp-test', spaceType: 'IM_GROUP', spaceId: 'group-test',
  outTrackId, content: JSON.stringify({ cardPrivateData: { actionIds: ['approve'], params: {} } }), ...patch,
}) });

test('import template matches the official export container and the sender’s actual fields and action bindings', async () => {
  const file = new URL('../integrations/dingtalk-superagent/task-card-template.json', import.meta.url);
  const template = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(template.type, 'im'); assert.equal(template.mode, 'card');
  const editor = JSON.parse(template.editorData);
  const params = buildCardRequest({ config, cards, message: makeMessage() }).cardData.cardParamMap;
  assert.equal(editor.schemaVersion, '3.0.0');
  assert.deepEqual(editor.variableList.filter(v => !v.private).map(v => v.name).sort(), Object.keys(params).sort());
  assert.deepEqual(editor.variableList.filter(v => v.private).map(v => v.name), ['feedback']);
  assert.deepEqual(Object.keys(editor.mockData.cardData).sort(), Object.keys(params).sort());
  const [root] = editor.schema.componentsTree; assert.equal(root.componentName, 'Card');
  assert.ok(root.children.every(node => ['BaseText', 'SingleButton'].includes(node.componentName)));
  const bindings = { approve: 'showApprove', stop: 'showStop', supplement: 'showSupplement', view_pr: 'showViewPr' };
  const buttons = root.children.filter(node => node.componentName === 'SingleButton');
  assert.equal(buttons.length, 4);
  for (const button of buttons) {
    const id = button.props.actionId.content;
    const [condition] = button.props.visible.condition.conditions;
    assert.equal(condition.variable, bindings[id]); assert.equal(condition.value, 'true');
    assert.ok(template.widgetInfo.includes('userId="' + button.id + '"'));
    if (id === 'view_pr') {
      assert.equal(button.props.actionType, 'url'); assert.equal(button.props.url.variable, 'prUrl');
    } else {
      assert.equal(button.props.actionType, 'request');
      assert.ok(button.props.params.some(param => param.name === 'action' && param.value === id));
    }
  }
  assert.match(template.widgetInfo, /<LinearLayout/); assert.match(template.widgetInfo, /dtOpenLink\{@data\{data\.cardData\.prUrl\}/);
  assert.match(template.widgetInfo, /@data\{data\.cardPrivateData\.feedback\}/);
  for (const key of Object.keys(params)) assert.ok(template.widgetInfo.includes('data.cardData.' + key), key);
});

test('card creation binds the receiving space, disables forwarding and passes only string parameters', () => {
  const message = makeMessage(), group = buildCardRequest({ config, cards, message });
  assert.equal(group.callbackType, 'STREAM'); assert.equal(group.outTrackId, outTrackId);
  assert.equal(group.openSpaceId, 'dtv1.card//IM_GROUP.group-test');
  assert.equal(group.imGroupOpenSpaceModel.supportForward, false);
  assert.equal(group.imGroupOpenDeliverModel.robotCode, config.clientId);
  assert.deepEqual(Object.values(group.cardData.cardParamMap).map(v => typeof v).filter(t => t !== 'string'), []);
  assert.equal(group.cardData.cardParamMap.showApprove, 'true'); assert.equal(group.cardData.cardParamMap.showViewPr, 'false');
  const direct = buildCardRequest({ config, cards, message: { ...message, conversationId: 'opaque-direct-id', conversationType: '1' } });
  assert.equal(direct.openSpaceId, 'dtv1.card//IM_ROBOT.owner'); assert.equal(direct.imRobotOpenSpaceModel.supportForward, false);
  assert.equal(direct.imRobotOpenDeliverModel.spaceType, 'IM_ROBOT'); assert.equal(direct.imGroupOpenDeliverModel, undefined);
});

test('card sending rejects mismatched scope or forged PR links before contacting DingTalk', () => {
  for (const [key, value] of [['requesterId', 'stranger'], ['conversationId', 'wrong-group'], ['conversationType', 'unknown']]) {
    assert.throws(() => buildCardRequest({ config, cards, message: { ...makeMessage(), [key]: value } }), { code: 'invalid_card' });
  }
  const message = makeMessage(); message.card.actions.push('view_pr');
  for (const url of ['', 'https://github.com/other/repo/pull/3', 'https://github.com/qq773901406-cmd/douyin-ops/pull/3?x=1']) {
    message.card.prUrl = url;
    assert.throws(() => buildCardRequest({ config, cards, message }), { code: 'invalid_card' });
  }
  message.card.prUrl = 'https://github.com/qq773901406-cmd/douyin-ops/pull/3';
  assert.equal(buildCardRequest({ config, cards, message }).cardData.cardParamMap.showViewPr, 'true');
});

test('card delivery confirms the returned instance and each delivery target', async () => {
  let receipt = { success: true, result: { outTrackId, deliverResults: [{ spaceType: 'IM_GROUP', spaceId: 'group-test', success: true }] } };
  const options = { config, cards, message: makeMessage(), getAccessToken: async () => 'test-token', fetchImpl: async (url, request) => {
    assert.equal(url, 'https://api.dingtalk.com/v1.0/card/instances/createAndDeliver'); assert.equal(request.redirect, 'error');
    assert.equal(request.headers['x-acs-dingtalk-access-token'], 'test-token'); assert.equal(JSON.parse(request.body).outTrackId, outTrackId);
    return Response.json(receipt);
  } };
  assert.equal((await deliverCard(options)).outTrackId, outTrackId);
  receipt.result.deliverResults[0].success = false; await assert.rejects(deliverCard(options), { code: 'card_rejected', retryable: false });
  receipt.result.deliverResults[0] = { spaceType: 'IM_GROUP', spaceId: 'other-group', success: true };
  await assert.rejects(deliverCard(options), { uncertain: true, retryable: false });
  receipt = { success: true }; await assert.rejects(deliverCard(options), { uncertain: true, retryable: false });
  await assert.rejects(deliverCard({ ...options, fetchImpl: async () => { throw new Error('contains raw token'); } }), e => e.uncertain && !e.message.includes('token'));
  await assert.rejects(deliverCard({ ...options, fetchImpl: async () => new Response(null, { status: 429 }) }), { retryable: true, uncertain: false });
});

test('IM_ROBOT delivery verifies the staff ID from its receiving space, including in the returned result', async () => {
  const message = { ...makeMessage(), conversationType: '1', conversationId: 'direct-conversation-id' };
  let returnedId = 'owner';
  const options = { config, cards, message, getAccessToken: async () => 'fixture', fetchImpl: async (url, req) => {
    const body = JSON.parse(req.body);
    assert.equal(body.userIdType, 1);
    assert.equal(body.openSpaceId, 'dtv1.card//IM_ROBOT.owner');
    assert.deepEqual(body.imRobotOpenDeliverModel, { spaceType: 'IM_ROBOT' });
    return Response.json({ success: true, result: { outTrackId, deliverResults: [{
      carrierId: 'opaque-carrier', spaceId: returnedId, spaceType: 'IM_ROBOT', success: true, errorMsg: '',
    }] } });
  } };
  assert.equal((await deliverCard(options)).sent, true);
  returnedId = message.conversationId;
  await assert.rejects(deliverCard(options), { uncertain: true });
});

test('card callback trusts platform identity, one action and the app connection; extra action parameters are discarded', () => {
  const envelope = makeEnvelope({ spaceId: 'dtv1.card//IM_GROUP.group-test', content: JSON.stringify({
    cardPrivateData: { actionIds: ['button-7'], params: { action: 'supplement', userId: 'bogus', text: '扩大范围', ticketId: 'wrong', prUrl: 'https://evil.invalid' } },
  }) });
  assert.deepEqual(normalizeCardCallback(envelope, config), {
    eventId: 'delivery-id', outTrackId, senderId: 'owner', corpId: 'corp-test', robotCode: 'robot-test', action: 'supplement',
    spaceType: 'IM_GROUP', spaceId: 'group-test',
  });
  for (const patch of [{ userId: 'other' }, { corpId: 'other' }, { userIdType: 2 }, { type: 'other' }, { spaceId: 'other-group' },
    { spaceId: 'dtv1.card//IM_ROBOT.owner' }, { outTrackId: 'guessed-ticket' },
    { content: JSON.stringify({ cardPrivateData: { actionIds: ['approve', 'stop'] } }) },
    { content: JSON.stringify({ cardPrivateData: { actionIds: ['approve'], params: { action: 'stop' } } }) },
    { content: JSON.stringify({ cardPrivateData: { actionIds: ['execute'] } }) }]) {
    assert.throws(() => normalizeCardCallback(makeEnvelope(patch), config), { code: 'invalid_card' });
  }
});

class Client extends EventEmitter {
  listenersByTopic = new Map();
  acks = [];
  registerCallbackListener(topic, fn) { this.listenersByTopic.set(topic, fn); }
  async connect() {}
  async disconnect() {}
  socketCallBackResponse(id, result) { this.acks.push({ id, result }); }
  async getAccessToken() { return 'test-token'; }
}

test('Stream ACKs card callbacks after durable handling and leaves transient storage errors eligible for redelivery', async () => {
  let commit;
  const persisted = new Promise(resolve => { commit = resolve; });
  const stream = new DingTalkStream({ config, cards, onMessage: async () => ({ accepted: true }), onCardAction: async () => { await persisted; return { accepted: true }; },
    env: { DINGTALK_CLIENT_SECRET: 'fixture' }, loadSdk: async () => ({ DWClient: Client, TOPIC_CARD: '/v1.0/card/instances/callback' }) });
  try {
    await stream.start();
    const client = stream.client, callback = client.listenersByTopic.get('/v1.0/card/instances/callback');
    const handling = callback(makeEnvelope()); assert.equal(client.acks.length, 0); commit(); await handling;
    assert.equal(client.acks.length, 1); assert.equal(client.acks[0].id, 'delivery-id');
    stream.onCardAction = async () => { throw Error('transient private storage error'); };
    await callback(makeEnvelope()); assert.equal(client.acks.length, 1);
    stream.onCardAction = async () => { throw Object.assign(Error('stale'), { status: 409 }); };
    await callback(makeEnvelope()); assert.equal(client.acks.length, 2);
    await callback(makeEnvelope({ userId: 'outsider' })); assert.equal(client.acks.length, 3);
    stream.onCardAction = async () => ({ accepted: false, reason: 'worker_unavailable' });
    await callback(makeEnvelope());
    assert.match(client.acks.at(-1).result.userPrivateData.cardParamMap.feedback, /Worker.*重新点击/);
    stream.onCardAction = async () => ({ accepted: false, reason: 'private internal failure details' });
    await callback(makeEnvelope());
    assert.doesNotMatch(client.acks.at(-1).result.userPrivateData.cardParamMap.feedback, /private internal/);
    assert.doesNotMatch(JSON.stringify(client.acks), /transient private|corp-test|group-test/);
  } finally { await stream.stop(); }
});

test('stopping the Stream while obtaining the card token prevents a late POST', async () => {
  let release, posted = 0;
  const pending = new Promise(resolve => { release = resolve; });
  const stream = new DingTalkStream({ config, cards, onMessage: async () => ({ accepted: true }), onCardAction: async () => ({ accepted: true }),
    env: { DINGTALK_CLIENT_SECRET: 'fixture' }, loadSdk: async () => ({ DWClient: Client }), fetchImpl: async () => { posted++; return Response.json({}); } });
  await stream.start(); stream.client.getAccessToken = () => pending;
  const sending = stream.send(makeMessage()); await stream.stop(); release('test-token');
  await assert.rejects(sending, { code: 'source_disabled' }); assert.equal(posted, 0);
});

test('card delivery rechecks host authorization after OAuth and connection ownership after the asynchronous guard', async () => {
  let posted = 0;
  const stream = new DingTalkStream({ config, cards, onMessage: async () => ({ accepted: true }), onCardAction: async () => ({ accepted: true }),
    env: { DINGTALK_CLIENT_SECRET: 'fixture' }, loadSdk: async () => ({ DWClient: Client }), fetchImpl: async () => { posted++; return Response.json({}); } });
  await stream.start();
  const stages = [];
  stream.client.getAccessToken = async () => { stages.push('token'); return 'fixture'; };
  await assert.rejects(stream.send({ ...makeMessage(), beforeSend: async () => { stages.push('guard'); throw Error('stale'); } }), /stale/);
  assert.deepEqual(stages, ['token', 'guard']);
  await assert.rejects(stream.send({ ...makeMessage(), beforeSend: () => stream.stop() }), { code: 'source_disabled' });
  assert.equal(posted, 0);
});

test('real workflow store, card transport and Stream callback agree on a persisted one-time approval', async t => {
  const scratch = resolve('.codex_tmp');
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'card-transport-'));
  t.after(async () => { assert.ok(resolve(dir).startsWith(scratch + sep)); await rm(dir, { recursive: true, force: true }); });
  const store = new WorkflowStore(dir);
  const state = await store.snapshot();
  await store.saveSettings({ ...state.settings, mode: 'manual', source: config, cards,
    worker: { enabled: true, isolated: true, endpoint: 'http://127.0.0.1:32179' } }, state.settingsRevision);
  const origin = { eventId: 'robot-msg-1', conversationId: 'group-test', conversationType: '2', senderId: 'owner',
    corpId: config.corpId, robotCode: config.clientId, text: '改进任务说明', isInAtList: true };
  await store.ingest({ source: 'dingtalk', ...origin, origin });
  const ack = await store.claimOutbound('test'); assert.equal(ack.kind, 'acknowledgement'); await store.finishOutbound(ack.id, { ok: true });
  const card = await store.claimOutbound('test'); assert.equal(card.kind, 'card');
  const stream = new DingTalkStream({ config, cards, onMessage: async () => ({ accepted: true }), onCardAction: action => store.applyCardAction(action, { workerReady: true }),
    env: { DINGTALK_CLIENT_SECRET: 'fixture' }, loadSdk: async () => ({ DWClient: Client }), fetchImpl: async (url, req) => {
      const body = JSON.parse(req.body); assert.equal(body.cardData.cardParamMap.scope, origin.text); assert.equal(body.cardData.cardParamMap.showApprove, 'true');
      return Response.json({ success: true, result: { outTrackId: body.outTrackId, deliverResults: [{ spaceType: 'IM_GROUP', spaceId: origin.conversationId, success: true }] } });
    } });
  try {
    await stream.start();
    const receipt = await stream.send({ ...card, beforeSend: () => store.assertCardDelivery(card.id) });
    await store.finishOutbound(card.id, { ok: receipt.sent });
    const click = makeEnvelope({ outTrackId: receipt.outTrackId });
    const callback = stream.client.listenersByTopic.get('/v1.0/card/instances/callback');
    await callback(click); await callback(click);
    const after = await store.snapshot();
    assert.equal(after.tickets[0].status, 'queued'); assert.equal(after.tickets[0].executionApprovedBy, 'dingtalk:owner');
    assert.equal(after.events.filter(event => event.action === 'approve').length, 1);
  } finally { await stream.stop(); }
});
