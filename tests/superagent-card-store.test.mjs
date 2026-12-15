import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { WorkflowStore } from '../integrations/dingtalk-superagent/workflow-store.mjs';
import { defaultSettings } from '../integrations/dingtalk-superagent/workflow-settings.mjs';

const owner = 'owner', group = 'cid$test', robot = 'robot-test', corp = 'corp-test';
const ready = { workerReady: true };
function settings() {
  return { ...defaultSettings(), mode: 'manual',
    source: { enabled: true, corpId: corp, clientId: robot, allowedUserIds: [owner, 'colleague'], allowedConversationIds: [group] },
    worker: { enabled: true, isolated: true, endpoint: 'http://127.0.0.1:9101' },
    cards: { enabled: true, templateId: 'test-card' } };
}
async function input(store, ticketId, changes = {}) {
  const origin = { eventId: randomUUID(), corpId: corp, robotCode: robot, text: '修复设置页面',
    conversationId: group, senderId: owner, conversationType: '2', isInAtList: true, ...changes };
  return store.ingest({ source: 'dingtalk', ticketId, eventId: origin.eventId, text: origin.text, senderId: origin.senderId, conversationId: origin.conversationId, origin });
}
async function fixture(t, changes = {}, origin = {}) {
  const root = resolve('.codex_tmp');
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'card-store-'));
  t.after(async () => {
    assert.ok(resolve(dir).startsWith(root + sep));
    await rm(dir, { recursive: true, force: true });
  });
  const store = new WorkflowStore(dir);
  await store.saveSettings({ ...settings(), ...changes }, (await store.snapshot()).settingsRevision);
  const { ticketId } = await input(store, undefined, origin);
  return { store, ticketId, dir };
}
async function nextCard(store, { markSent = true } = {}) {
  for (let i = 0; i < 12; i++) {
    const row = await store.claimOutbound('test-process');
    if (!row) return null;
    if (row.kind === 'card') {
      await store.assertCardDelivery(row.id);
      if (markSent) await store.finishOutbound(row.id, { ok: true });
      return row;
    }
    await store.finishOutbound(row.id, { ok: true });
  }
  throw new Error('未找到预期的卡片。');
}
const click = (card, action, extra = {}) => ({
  eventId: randomUUID(), outTrackId: card.card.outTrackId, action, senderId: owner, corpId: corp, robotCode: robot,
  spaceType: 'IM_GROUP', spaceId: group, ...extra,
});

test('only original requester in bound app/tenant/space can act on a delivered card', async t => {
  const { store, ticketId } = await fixture(t);
  const pending = await nextCard(store, { markSent: false });
  assert.equal(pending.card.ticketId, ticketId);
  assert.equal(pending.card.scope, '修复设置页面');
  assert.equal(pending.card.allowPush, false);
  await assert.rejects(store.applyCardAction(click(pending, 'approve')), { status: 503 });
  await store.finishOutbound(pending.id, { ok: true });
  for (const patch of [{ senderId: 'colleague' }, { corpId: 'another' }, { robotCode: 'another' },
    { spaceId: 'another-group' }, { spaceType: 'IM_ROBOT' }, { conversationId: 'another-group' }]) {
    await assert.rejects(store.applyCardAction(click(pending, 'approve', patch)), { status: 403 });
  }
  await assert.rejects(input(store, ticketId, { senderId: 'colleague' }), { status: 403 });
  assert.equal((await store.snapshot()).tickets[0].status, 'observed');
  await assert.rejects(store.applyCardAction(click(pending, 'approve', { outTrackId: randomUUID() })), { status: 409 });
});

test('approval and retry are atomic; original card can stop its own running assignment once', async t => {
  const { store, dir, ticketId } = await fixture(t, { github: { enabled: true, baseBranch: 'main' } });
  const row = await nextCard(store), approval = click(row, 'approve'), offlineClick = click(row, 'approve');
  await assert.rejects(store.applyCardAction({ ...offlineClick, workerReady: true }), { status: 503, code: 'worker_unavailable' });
  await assert.rejects(new WorkflowStore(dir).applyCardAction(offlineClick, ready), { status: 503, code: 'worker_unavailable' });
  assert.equal((await store.snapshot()).tickets[0].status, 'observed');
  const results = await Promise.all([store.applyCardAction(approval, ready), new WorkflowStore(dir).applyCardAction(approval, ready)]);
  assert.equal(results.filter(result => !result.duplicate).length, 1);
  assert.equal((await store.applyCardAction(approval)).duplicate, true);
  assert.equal(row.card.allowPush, true);
  const queued = (await store.snapshot()).tickets[0];
  assert.equal(queued.executionApprovedBy, 'dingtalk:owner');
  assert.deepEqual(queued.mandate.allowed, { execute: true, push: true, merge: false });
  assert.equal(queued.grants.length, 2);
  await assert.rejects(store.applyCardAction(click(row, 'approve')), { status: 409 });
  await assert.rejects(store.applyCardAction({ ...approval, action: 'stop' }), { status: 409 });
  const claim = await store.claim('worker');
  const working = await nextCard(store);
  assert.deepEqual(working.card.actions, ['stop', 'supplement']);
  const stop = click(row, 'stop');
  assert.deepEqual(await store.applyCardAction(stop), { accepted: true, duplicate: false, action: 'stop', ticketId, assignmentId: claim.assignmentId });
  const replay = await new WorkflowStore(dir).applyCardAction(stop);
  assert.equal(replay.duplicate, true); assert.equal(replay.assignmentId, undefined);
  assert.equal((await store.snapshot()).tickets[0].status, 'cancelled');
  await assert.rejects(store.assertDelivery(ticketId, claim.assignmentId, claim.ticket.mandate.policyVersion), { status: 409 });
});

test('card approval observes manual queue gates and old policy epochs never revive', async t => {
  const { store } = await fixture(t, { mode: 'observe' });
  const observed = await nextCard(store);
  assert.ok(!observed.card.actions.includes('approve'));
  await assert.rejects(store.applyCardAction(click(observed, 'approve')), { status: 403 });
  let state = await store.snapshot();
  await store.saveSettings({ ...state.settings, mode: 'manual' }, state.settingsRevision);
  const manual = await nextCard(store);
  state = await store.snapshot();
  await store.saveSettings({ ...state.settings, paused: true }, state.settingsRevision);
  const paused = await nextCard(store);
  await assert.rejects(store.applyCardAction(click(paused, 'approve')), { status: 403 });
  state = await store.snapshot();
  await store.saveSettings({ ...state.settings, paused: false }, state.settingsRevision);
  await assert.rejects(store.applyCardAction(click(manual, 'approve')), { status: 409 });
  const restored = await nextCard(store);
  assert.notEqual(restored.card.outTrackId, manual.card.outTrackId);
  await store.applyCardAction(click(restored, 'approve'), ready);
});

test('card delivery rechecks current scope and generates a replacement after new input', async t => {
  const { store, ticketId } = await fixture(t);
  const pending = await nextCard(store, { markSent: false });
  await input(store, ticketId, { text: '还需保留原按钮' });
  await assert.rejects(store.assertCardDelivery(pending.id), { status: 409 });
  await store.finishOutbound(pending.id, { ok: false });
  const next = await nextCard(store);
  assert.notEqual(next.card.outTrackId, pending.card.outTrackId);
  assert.equal(next.card.text, '还需保留原按钮');
  await store.applyCardAction(click(next, 'approve'), ready);
  await input(store, ticketId, { text: '排队后新增输入' });
  const other = await store.ingest({ source: 'local', text: '另一项已授权任务', eventId: 'local-other' });
  await store.action(other.ticketId, 'queue', other.revision);
  assert.equal((await store.claim('worker')).ticket.id, other.ticketId);
  assert.equal((await store.snapshot()).tickets.find(ticket => ticket.id === ticketId).status, 'blocked');
  await assert.rejects(store.applyCardAction(click(next, 'stop')), { status: 409 });
  assert.ok((await nextCard(store)).card.actions.includes('approve'));
});

test('revocation and disabling cards block even a known instance; local requests never receive cards', async t => {
  const { store } = await fixture(t);
  const row = await nextCard(store);
  let state = await store.snapshot();
  await store.saveSettings({ ...state.settings, source: { ...state.settings.source, allowedUserIds: ['colleague'] } }, state.settingsRevision);
  await assert.rejects(store.applyCardAction(click(row, 'supplement')), { status: 403 });
  state = await store.snapshot();
  await store.saveSettings({ ...settings(), cards: { enabled: false, templateId: 'test-card' } }, state.settingsRevision);
  await assert.rejects(store.applyCardAction(click(row, 'stop')), { status: 403 });
  await store.ingest({ source: 'local', text: '独立本机任务', eventId: 'local' });
  assert.equal(await nextCard(store), null);
});

test('supplement prompts for original ticket without granting execution or trusting button payload', async t => {
  const { store, ticketId } = await fixture(t, {}, { conversationType: '1', conversationId: 'single-conversation', isInAtList: false });
  const row = await nextCard(store);
  const dm = click(row, 'supplement', { spaceType: 'IM_ROBOT', spaceId: 'dtv1.card//IM_ROBOT.owner', text: 'untrusted form text' });
  await assert.rejects(store.applyCardAction({ ...dm, spaceId: 'colleague' }), { status: 403 });
  await store.applyCardAction(dm);
  await assert.rejects(store.applyCardAction({ ...dm, eventId: randomUUID() }), { status: 409 });
  const state = await store.snapshot();
  assert.equal(state.tickets[0].inputs.length, 1);
  assert.equal(state.tickets[0].mandate.allowed.execute, false);
  assert.ok(state.outbox.some(item => item.kind === 'attention' && item.text.includes('任务 ' + ticketId) && item.conversationId === 'single-conversation'));
  assert.doesNotMatch(JSON.stringify(state), /untrusted form text/);
});

test('view_pr only returns a persisted PR from the authorized repository', async t => {
  const { store, ticketId } = await fixture(t);
  const first = await nextCard(store);
  await assert.rejects(store.applyCardAction(click(first, 'view_pr', { prUrl: 'https://evil.example/' })), { status: 403 });
  await store.applyCardAction(click(first, 'approve'), ready);
  const claim = await store.claim('worker'), prUrl = 'https://github.com/qq773901406-cmd/douyin-ops/pull/31';
  await assert.rejects(store.report(ticketId, claim.assignmentId, { status: 'ready', prUrl: 'https://github.com/other/repo/pull/1' }), { status: 400 });
  await store.report(ticketId, claim.assignmentId, { status: 'ready', prUrl, summary: '等待审核' });
  const review = await nextCard(store);
  assert.equal(review.card.prUrl, prUrl); assert.ok(review.card.actions.includes('view_pr'));
  assert.equal((await store.applyCardAction(click(review, 'view_pr', { prUrl: 'https://evil.example/' }))).prUrl, prUrl);
  await assert.rejects(store.applyCardAction(click(first, 'stop')), { status: 409 });
});
