import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DouyinPublisher } from '../server/douyin-publisher.mjs';

const home = 'https://creator.douyin.com/creator-micro/home';
const editor = 'https://creator.douyin.com/creator-micro/content/post/video';
const opt = (args, name) => args[args.indexOf(name) + 1];
const inspection = session => ['evaluate', '({url:location.href})', '--session', session];

async function fixture(t, { target = false, syncPatch = () => ({}), savedPatch = () => ({}), evaluate, evaluateFailure, waitReply, actionFailure } = {}) {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'doufeng-cooperation-test-'));
  const calls = [], used = new Set(), counts = new Map();
  const urls = new Map(), titles = new Map(), captions = new Map(), submitted = new Set();
  let serial = 0;
  const tabs = new Map([['1', { tab_id: 1, scope: 'agent', active: true, url: home }], ['2', { tab_id: 2, scope: 'agent', active: false, url: 'https://www.douyin.com/user/self' }]]);
  const ok = value => ({ ok: true, stdout: JSON.stringify(value) });
  const run = async args => {
    calls.push([...args]);
    const session = args.includes('--session') ? opt(args, '--session') : args[0] === 'session' && args[1] === 'stop' ? args[2] : null;
    const context = args.includes('--context') ? opt(args, '--context') : null;
    if (context) {
      assert.ok(context.startsWith(`${session}-`), 'contexts must not cross sessions');
      assert.equal(args.includes('--observation'), target);
      const token = target ? opt(args, '--observation') : context;
      if (target) {
        assert.equal(context, `${session}-control`);
        assert.equal(token, `${session}-observation-${counts.get(session)}`);
      }
      assert.ok(!used.has(token), 'control must never be reused');
      used.add(token);
    }
    if (args[0] === 'session') {
      if (args[1] === 'start') return ok({ session_id: 'owned', browser_instance_id: 'browser' });
      if (args.includes('--claim')) return ok({ state: 'active', session: { session_id: 'owned' } });
      return ok({});
    }
    if (args[0] === 'cooperate' && args[1] === 'wait') return ok(waitReply || { ready: true });
    if (args[0] === 'cooperate') {
      const n = (counts.get(session) || 0) + 1; counts.set(session, n);
      const baselineFile = args.includes('--baseline') ? opt(args, '--baseline') : null;
      const previous = baselineFile ? JSON.parse(await readFile(baselineFile, 'utf8')) : null;
      if (baselineFile) assert.equal(previous.observation_origin.session_id, session);
      const result = {
        context_id: `${session}-${++serial}`, tab_id: args.includes('--tab-id') ? Number(opt(args, '--tab-id')) : previous?.tab_id || 1,
        state: { mode: 'ready', editing: false }, activity: [],
        kind: previous ? 'unchanged' : 'baseline', previous_context_id: previous?.context_id,
        history_complete: !!previous, changes: [],
        observation_origin: { session_id: session }, observation: { text: 'fixture visible DOM' },
        ...(target && {
          control_policy: 'target', context_id: `${session}-control`,
          observation_id: `${session}-observation-${n}`, previous_observation_id: previous?.observation_id,
          observation: { observation_id: 'cached-dom', text: 'unchanged' },
        }),
        ...syncPatch({ n, session, previous }),
      };
      await writeFile(opt(args, '--save-full'), JSON.stringify({ ...result, ...savedPatch({ n, session, previous }) }));
      return ok(result);
    }
    if (args[0] === 'evaluate') {
      const readFailure = typeof evaluateFailure === 'function' ? evaluateFailure({ args, session, calls }) : evaluateFailure;
      if (readFailure) return { ok: false, stdout: JSON.stringify(readFailure) };
      if (evaluate) return ok({ value: await evaluate({ args, session, calls }) });
      const url = urls.get(session) || home;
      return ok({ value: { url, accountIds: ['account'], upload: '#upload', uploaded: true, uploading: false,
        title: { selector: '#title', value: titles.get(session) || '' }, caption: { selector: '#caption', value: captions.get(session) || '' },
        publish: '#publish', publicVisible: true, immediateVisible: true, success: submitted.has(session) ? '提交成功' : '',
        settings: { covers: { vertical: { saved: true }, horizontal: { saved: true } }, noCrosspost: true, declaration: { open: false } },
      } });
    }
    if (args[0] === 'tab') {
      if (args[1] === 'list') return ok({ tabs: [...tabs.values()].map(tab => ({ ...tab })) });
      assert.equal(args.includes('--context'), target);
      assert.equal(args.includes('--tab-id'), false);
      if (args[1] === 'select') for (const tab of tabs.values()) tab.active = String(tab.tab_id) === args[2];
      if (args[1] === 'close') tabs.delete(args[2]);
      return ok({});
    }
    const failure = actionFailure?.(args);
    if (failure) return { ok: false, stdout: JSON.stringify(failure), stderr: 'private command line' };
    if (args[0] === 'navigate') urls.set(session, args[1]);
    if (args[0] === 'upload') urls.set(session, editor);
    if (args[0] === 'fill') (opt(args, '--selector') === '#title' ? titles : captions).set(session, opt(args, '--value'));
    if (args[0] === 'click' && opt(args, '--selector') === '#publish') submitted.add(session);
    return ok({});
  };
  const publisher = new DouyinPublisher({ run, cooperationOptions: { tempRoot } });
  const open = async session => { await publisher.cooperation.open(session); return session; };
  t.after(async () => {
    for (const session of [...publisher.cooperation.sessions.keys()]) await publisher.cooperation.close(session);
    assert.deepEqual(await readdir(tempRoot), []);
    await rm(tempRoot, { recursive: true, force: true });
  });
  return { publisher, open, calls, counts, tabs, tempRoot };
}

test('content navigation accepts the exact last observed page without weakening default navigation', async t => {
  const f = await fixture(t, { target: true });
  await f.open('batch');
  const first = 'https://www.ithome.com/0/120/345.htm#section';
  const second = 'https://www.ithome.com/0/120/543.htm';
  const go = (url, options) => f.publisher.command(['navigate', url, '--session', 'batch'], 30000, options);
  await go(first);
  await assert.rejects(go(second), { code: 'cooperation_location_changed' });
  await assert.rejects(go(second, { previousContentUrl: first.split('#')[0] }), { code: 'cooperation_location_changed' });
  await go(second, { previousContentUrl: first });
  await go(home, { previousContentUrl: second });
  await assert.rejects(go(first, { previousContentUrl: second }), { code: 'cooperation_location_changed' });
  const navigations = f.calls.filter(args => args[0] === 'navigate');
  assert.deepEqual(navigations.map(args => args[1]), [first, second, home]);
  assert.ok(navigations.slice(1).every(args => args.includes('--observation') && args.includes('--tab-id')));
});

test('0.4 inspection uses exact saved predecessor; every action consumes one context', async t => {
  const f = await fixture(t); await f.open('a');
  await f.publisher.command(['navigate', home, '--session', 'a']);
  await f.publisher.page('a');
  await f.publisher.command(['fill', '--selector', '#title', '--value', 'title', '--session', 'a']);
  await assert.rejects(f.publisher.command(['click', '--selector', '#publish', '--session', 'a']), error => error.code === 'cooperation_fresh_inspection_required');
  assert.equal(f.calls.filter(args => args[0] === 'click').length, 0);
  const commands = f.calls.filter(args => args[0] === 'fill' || args[0] === 'evaluate');
  assert.ok(commands.every(args => args.includes('--context') && args.includes('--tab-id')));
  const syncs = f.calls.filter(args => args[0] === 'cooperate');
  assert.ok(syncs.slice(1).every(args => args.includes('--baseline')));
  assert.equal(opt(syncs[2], '--baseline'), opt(syncs[1], '--save-full'));
});

test('DOM delta discards stale selectors and repeats only the fixed read, never a mutation', async t => {
  let reads = 0;
  const f = await fixture(t, {
    syncPatch: ({ n }) => n === 2 ? { kind: 'delta', changes: [{ type: 'changed' }] } : {},
    evaluate: () => ({ url: home, publish: ++reads === 1 ? '#old' : '#new' }),
  });
  await f.open('a');
  const result = await f.publisher.inspectDOM(inspection('a'));
  assert.equal(result.value.publish, '#new');
  await f.publisher.command(['click', '--selector', result.value.publish, '--session', 'a']);
  assert.equal(reads, 2);
  assert.deepEqual(f.calls.filter(args => args[0] === 'click').map(args => opt(args, '--selector')), ['#new']);
});

test('arbitrary evaluate is dispatched once; changed post-state cannot authorize an old action', async t => {
  const f = await fixture(t, { syncPatch: ({ n }) => n === 2 ? { kind: 'delta', changes: ['change'] } : {} });
  await f.open('a');
  await assert.rejects(f.publisher.command(inspection('a')), error => error.code === 'cooperation_page_changed');
  await assert.rejects(f.publisher.command(['click', '--selector', '#old', '--session', 'a']), error => error.code === 'cooperation_fresh_inspection_required');
  assert.equal(f.calls.filter(args => args[0] === 'evaluate').length, 1);
  assert.equal(f.calls.filter(args => args[0] === 'click').length, 0);
});

for (const bad of [
  { history_complete: false }, { previous_context_id: 'wrong' },
  { kind: 'baseline' }, { changes: ['changed'] },
]) test(`unproven post-inspection state fails closed: ${JSON.stringify(bad)}`, async t => {
  const f = await fixture(t, { syncPatch: ({ n }) => n % 2 === 0 ? bad : {} });
  await f.open('a');
  await assert.rejects(f.publisher.page('a'), error => error.code === 'cooperation_page_changed');
  assert.equal(f.calls.filter(args => args[0] === 'evaluate').length, 3);
  await assert.rejects(f.publisher.command(['click', '--selector', '#old', '--session', 'a']));
  assert.equal(f.calls.filter(args => args[0] === 'click').length, 0);
});

for (const state of [
  { state: { mode: 'manual_hold' }, ready: false },
  { state: { mode: 'ready', editing: true } },
  { state: { mode: 'user_aborted' }, stopped: true },
  { activity: [{ type: 'human_input' }] },
]) test(`human control stops this session before any script/action: ${JSON.stringify(state)}`, async t => {
  const f = await fixture(t, { syncPatch: () => state }); await f.open('a');
  await assert.rejects(f.publisher.page('a'));
  await assert.rejects(f.publisher.page('a'));
  assert.ok(f.calls.every(args => args[0] === 'cooperate'), 'only read-only coordination; no automatic page resume');
  if (state.stopped) assert.equal(f.calls.length, 1);
});

test('human activity between DOM read and post-sync rejects the observed value', async t => {
  const f = await fixture(t, { syncPatch: ({ n }) => n === 2 ? { activity: [{ type: 'human_input' }] } : {} }); await f.open('a');
  await assert.rejects(f.publisher.page('a'), error => error.code === 'cooperation_human_activity');
  await assert.rejects(f.publisher.command(['click', '--selector', '#publish', '--session', 'a']));
  assert.equal(f.calls.filter(args => args[0] === 'evaluate').length, 1);
  assert.equal(f.calls.filter(args => args[0] === 'click').length, 0);
});

for (const reason of ['cooperation_sync_required', 'user_aborted']) test(`${reason} from dispatched action is not retried with a new context`, async t => {
  const f = await fixture(t, { actionFailure: args => args[0] === 'click' ? { code: 'permission_denied', data: { reason, effect_state: 'unknown' }, message: 'private caption' } : null });
  await f.open('a'); await f.publisher.page('a');
  await assert.rejects(f.publisher.command(['click', '--selector', '#publish', '--session', 'a']), error => error.code === 'permission_denied' && error.reason === reason && error.effectState === 'unknown' && !JSON.stringify(error).includes('private'));
  await assert.rejects(f.publisher.page('a'));
  assert.equal(f.calls.filter(args => args[0] === 'click').length, 1);
});

const interruptedFill = (effect = 'unknown') => ({
  code: 'permission_denied', data: { reason: 'cooperation_sync_required', effect_state: effect }
});
const visibleEditor = (caption, patch = {}) => ({
  url: editor, accountIds: ['account'], uploaded: true, uploading: false,
  title: { selector: '#title', value: '标题' }, caption: { selector: '#caption', value: caption }, ...patch
});

for (const target of [false, true]) test(`fill recovery on ${target ? 'target' : 'strict'} control waits for a fresh verified field, never writes twice`, async t => {
  const f = await fixture(t, {
    target,
    evaluate: () => visibleEditor('第一行\u200b\n第二行'),
    actionFailure: args => args[0] === 'fill' ? interruptedFill(target ? 'committed' : 'unknown') : null
  });
  await f.open('a');
  await f.publisher.page('a');
  const checked = await f.publisher.fill('a', 'caption', '#caption', '第一行\n\n第二行', { accountId: 'account' });
  assert.equal(checked.caption.value, '第一行\u200b\n第二行');
  const actions = f.calls.filter(args => args[0] === 'fill' || args[0] === 'click');
  assert.equal(actions.length, 1);
  const recovery = f.calls.slice(f.calls.indexOf(actions[0]) + 1);
  assert.equal(recovery[0][1], 'wait');
  assert.equal(recovery[1][1], 'sync');
  assert.equal(recovery.filter(args => args[0] === 'evaluate').length, 1);
  assert.ok(recovery.every(args => opt(args, '--tab-id') === '1'));
});

test('unverified fill, different account, changed tab or user activity never permit another input', async t => {
  for (const [name, options, expected] of [
    ['wrong text', { evaluate: () => visibleEditor('旧稿') }, /fill 未完成/],
    ['different field', { evaluate: () => visibleEditor('新稿', { caption: { selector: '#other', value: '新稿' } }) }, /fill 未完成/],
    ['account changed', { evaluate: () => visibleEditor('新稿', { accountIds: ['changed'] }) }, /账号/],
    ['manually held', { waitReply: { ready: false } }, { code: 'cooperation_requires_reconcile' }],
    ['user typed', { waitReply: { ready: true, activity: [{ type: 'key' }] } }, { code: 'cooperation_requires_reconcile' }],
    ['aborted', { waitReply: { ready: true, stopped: true } }, { code: 'user_aborted' }],
    ['page changed tabs', { syncPatch: ({ n }) => n === 3 ? { tab_id: 2 } : {} }, { code: 'cooperation_tab_changed' }],
    ['different origin context', { syncPatch: ({ n }) => n === 3 ? { previous_context_id: 'other' } : {} }, { code: 'cooperation_requires_reconcile' }],
    ['a different observation', { target: true, syncPatch: ({ n }) => n === 3 ? { previous_observation_id: 'other' } : {} }, { code: 'cooperation_requires_reconcile' }],
  ]) await t.test(name, async sub => {
    const f = await fixture(sub, { actionFailure: args => args[0] === 'fill' ? interruptedFill() : null, ...options });
    await f.open('a'); await f.publisher.page('a');
    await assert.rejects(f.publisher.fill('a', 'caption', '#caption', '新稿', { accountId: 'account' }), expected);
    assert.equal(f.calls.filter(args => ['click', 'fill', 'upload'].includes(args[0])).length, 1);
  });
});

test('a structured refusal with no transfer effect cannot be mistaken for a completed fill', async t => {
  const f = await fixture(t, { actionFailure: () => interruptedFill('none'), evaluate: () => visibleEditor('新稿') });
  await f.open('a'); await f.publisher.page('a');
  await assert.rejects(f.publisher.fill('a', 'caption', '#caption', '新稿', { accountId: 'account' }), { effectState: 'none' });
  assert.equal(f.calls.filter(args => args[0] === 'evaluate').length, 1);
  assert.equal(f.calls.filter(args => args[1] === 'wait').length, 0);
});

test('concurrent open reserves the session before creating its private directory', async t => {
  const f = await fixture(t);
  const opening = f.open('one');
  await assert.rejects(f.open('one'), { code: 'cooperation_session_conflict' });
  await opening;
  assert.equal((await readdir(f.tempRoot)).length, 1);
});

test('stop holds the session until its acknowledgement and coalesces repeated closes', async t => {
  const f = await fixture(t, { target: true });
  const client = f.publisher.cooperation;
  await f.open('one');
  await f.publisher.page('one');
  let dispatched = 0, markStarted, acknowledge;
  const started = new Promise(resolve => { markStarted = resolve; });
  const pending = new Promise(resolve => { acknowledge = resolve; });
  const stop = () => client.stop('one', 5000, args => {
    dispatched++;
    markStarted(args);
    return pending;
  });
  const first = stop();
  const args = await started;
  assert.ok(args.includes('--context') && args.includes('--observation'));
  const second = stop();
  await assert.rejects(f.publisher.page('one'), { code: 'cooperation_session_closing' });
  await assert.rejects(client.close('one'), { code: 'cooperation_session_busy' });
  acknowledge({ stopped: ['one'] });
  await Promise.all([first, second, stop()]);
  assert.equal(dispatched, 1);
  await assert.rejects(f.publisher.page('one'), { code: 'cooperation_session_closing' });
  await client.close('one');
  assert.deepEqual(await readdir(f.tempRoot), []);
});

test('an unconfirmed close cannot be replayed and stale controls cannot leave the session', async t => {
  const f = await fixture(t);
  await f.open('one');
  let dispatched = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(f.publisher.cooperation.stop('one', 5000, async () => {
      dispatched++;
      return { stopped: ['other'] };
    }), { code: 'cooperation_stop_failed' });
  }
  assert.equal(dispatched, 1);
  await assert.rejects(f.publisher.page('one'), { code: 'cooperation_session_closing' });
});

test('only the latest accepted DOM remains after many successful observations', async t => {
  const f = await fixture(t, { target: true });
  await f.open('one');
  for (let i = 0; i < 12; i++) await f.publisher.page('one');
  const directory = f.publisher.cooperation.sessions.get('one').directory;
  const latest = f.calls.filter(args => args[1] === 'sync').at(-1);
  assert.deepEqual(await readdir(directory), [path.basename(opt(latest, '--save-full'))]);
});

test('separate sessions keep isolated contexts/baselines; concurrent same-session dispatch is refused', async t => {
  let release, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { evaluate: async ({ session }) => { if (session === 'a') { entered(); await gate; } return { url: home }; } });
  await f.open('a'); await f.open('b');
  const pending = f.publisher.page('a'); await ready;
  await assert.rejects(f.publisher.page('a'), error => error.code === 'cooperation_session_busy');
  await f.publisher.page('b');
  release(); await pending;
  await f.publisher.command(['click', '--selector', '#b', '--session', 'b']);
  await f.publisher.command(['click', '--selector', '#a', '--session', 'a']);
  const files = f.calls.filter(args => args[0] === 'cooperate').map(args => [opt(args, '--session'), path.dirname(opt(args, '--save-full'))]);
  assert.notEqual(files.find(([id]) => id === 'a')[1], files.find(([id]) => id === 'b')[1]);
});

test('subsequent navigation checks current location and uses the new inspection once', async t => {
  const f = await fixture(t, { evaluate: () => ({ url: 'https://example.com/unrelated' }) }); await f.open('a');
  await f.publisher.command(['navigate', home, '--session', 'a']);
  await assert.rejects(f.publisher.command(['navigate', home, '--session', 'a']), error => error.code === 'cooperation_location_changed');
  assert.equal(f.calls.filter(args => args[0] === 'navigate').length, 1);
});

test('标签列表不完整、ID 重复或会话变化必须清除之前的操作依据', async t => {
  for (const variant of ['duplicate', 'partial', 'session', 'scope', 'active', 'failed']) await t.test(variant, async sub => {
    const f = await fixture(sub); await f.open('a');
    const command = args => f.publisher.command(['tab', ...args, '--session', 'a']);
    await command(['list', '--scope', 'agent']);
    const cooperation = f.publisher.cooperation, invoke = cooperation.invoke.bind(cooperation);
    cooperation.invoke = async (...args) => {
      const result = await invoke(...args);
      if (args[0][0] !== 'tab' || args[0][1] !== 'list') return result;
      if (variant === 'failed') throw new Error('读取断开');
      if (variant === 'duplicate') result.tabs.push({ ...result.tabs[1], scope: 'user' });
      if (variant === 'partial') result.truncated = true;
      if (variant === 'session') result.tabs[1].session_id = 'b';
      if (variant === 'scope') result.tabs[1].scope = null;
      if (variant === 'active') result.tabs[1].active = true;
      return result;
    };
    await assert.rejects(command(['list', '--scope', 'agent']), /读取断开|归属/);
    cooperation.invoke = invoke;
    await assert.rejects(command(['close', '2']), { code: 'cooperation_unobserved_tab' });
    assert.ok(f.tabs.has('2'));
    assert.ok(!f.calls.some(row => row[0] === 'tab' && row[1] === 'close'));
  });
});

test('标签列表读取失败或焦点变化会消耗之前的点击权限', async t => {
  for (const variant of ['failed', 'changed', 'partial']) await t.test(variant, async sub => {
    const f = await fixture(sub); await f.open('a');
    await f.publisher.page('a');
    const c = f.publisher.cooperation, invoke = c.invoke.bind(c);
    c.invoke = async (...args) => {
      const result = await invoke(...args);
      if (args[0][0] !== 'tab' || args[0][1] !== 'list') return result;
      if (variant === 'failed') throw new Error('offline');
      if (variant === 'changed') for (const tab of result.tabs) tab.active = tab.tab_id === 2;
      if (variant === 'partial') result.truncated = true;
      return result;
    };
    const listing = f.publisher.command(['tab', 'list', '--scope', 'agent', '--session', 'a']);
    if (variant === 'changed') await listing;
    else await assert.rejects(listing);
    c.invoke = invoke;
    await assert.rejects(f.publisher.command(['click', '--selector', '#old', '--session', 'a']), { code: 'cooperation_fresh_inspection_required' });
    assert.equal(f.calls.filter(row => row[0] === 'click').length, 0);
  });
});

test('选择前核对失败或关闭后标签转归用户，均停止后续操作', async t => {
  for (const variant of ['live failed', 'live ambiguous', 'user scope']) await t.test(variant, async sub => {
    const f = await fixture(sub); await f.open('a');
    const command = args => f.publisher.command(['tab', ...args, '--session', 'a']);
    await command(['list', '--scope', 'agent']);
    const c = f.publisher.cooperation, invoke = c.invoke.bind(c);
    let closed = 0;
    c.invoke = async (...args) => {
      if (args[0][0] === 'tab' && args[0][1] === 'close') {
        closed++;
        f.tabs.get('2').scope = 'user';
        return {};
      }
      const result = await invoke(...args);
      if (args[0][0] === 'tab' && args[0][1] === 'list') {
        if (variant === 'live failed') throw new Error('offline');
        if (variant === 'live ambiguous') result.complete = false;
      }
      return result;
    };
    await assert.rejects(command(['close', '2']));
    c.invoke = invoke;
    await assert.rejects(f.publisher.page('a'));
    assert.equal(closed, variant === 'user scope' ? 1 : 0);
    assert.equal(f.calls.filter(row => row[0] === 'evaluate').length, 0);
  });
});

test('相同编号标签移动到另一窗口或动作后未关闭，均停止且不重复发出关闭', async t => {
  for (const variant of ['moved', 'not-closed']) await t.test(variant, async sub => {
    const f = await fixture(sub); await f.open('a');
    const command = args => f.publisher.command(['tab', ...args, '--session', 'a']);
    f.tabs.get('2').window_id = 42;
    await command(['list', '--scope', 'agent']);
    const cooperation = f.publisher.cooperation, invoke = cooperation.invoke.bind(cooperation);
    let closed = 0;
    cooperation.invoke = async (...args) => {
      if (args[0][0] === 'tab' && args[0][1] === 'close') { closed++; return {}; }
      return invoke(...args);
    };
    if (variant === 'moved') f.tabs.get('2').window_id = 43;
    await assert.rejects(command(['close', '2']), { code: 'cooperation_tab_changed' });
    await assert.rejects(command(['close', '2']));
    assert.equal(closed, variant === 'moved' ? 0 : 1);
  });
});

test('tab interface checks observed Agent target and human state; never appends unsupported context', async t => {
  const f = await fixture(t); await f.open('a');
  await assert.rejects(f.publisher.command(['tab', 'select', '900', '--session', 'a']));
  await f.publisher.command(['tab', 'list', '--scope', 'agent', '--session', 'a']);
  await f.publisher.command(['tab', 'select', '2', '--session', 'a']);
  assert.equal(f.tabs.get('2').active, true);
  await f.publisher.command(['tab', 'close', '2', '--session', 'a']);
  assert.equal(f.tabs.has('2'), false);
  assert.ok(f.calls.filter(args => args[0] === 'tab').every(args => !args.includes('--context')));
});

test('full publication preserves beforeSubmit and dispatches exactly one final click on unknown outcome', async t => {
  const f = await fixture(t, { actionFailure: args => args[0] === 'click' ? { code: 'timeout', data: { effect_state: 'unknown' } } : null });
  let beforeSubmit = 0;
  const approval = { browserId: 'browser', accountId: 'account', asset: 'test.mp4', title: 'approved title', caption: 'approved caption' };
  await assert.rejects(f.publisher.publish({ approval }, { guard: async () => {}, beforeSubmit: async () => { beforeSubmit++; } }), error => error.code === 'timeout');
  assert.equal(beforeSubmit, 1);
  assert.equal(f.calls.filter(args => args[0] === 'upload').length, 1);
  assert.equal(f.calls.filter(args => args[0] === 'click').length, 1);
  assert.equal(f.calls.filter(args => args[0] === 'session' && args[1] === 'stop').length, 1);
  assert.equal(f.publisher.cooperation.sessions.size, 0);
  assert.deepEqual(await readdir(f.tempRoot), []);
});


test('tab change during inspection never silently follows a different task tab', async t => {
  const f = await fixture(t, { syncPatch: ({ n }) => n === 2 ? { tab_id: 99 } : {} }); await f.open('a');
  await assert.rejects(f.publisher.page('a'), error => error.code === 'cooperation_tab_changed');
  assert.equal(f.calls.filter(args => args[0] === 'evaluate').length, 1);
  await assert.rejects(f.publisher.page('a'));
});

test('an aborted read stops the session, including later batch cleanup actions', async t => {
  const f = await fixture(t, { evaluate: () => { throw new Error('untrusted private CLI text'); } }); await f.open('a');
  await assert.rejects(f.publisher.page('a'), error => !error.message.includes('private'));
  const count = f.calls.length;
  await assert.rejects(f.publisher.command(['tab', 'list', '--session', 'a', '--scope', 'agent']));
  assert.equal(f.calls.length, count);
});


test('hold release collects a fresh sync but requires reconciliation, not automatic page continuation', async t => {
  const f = await fixture(t, { syncPatch: ({ n }) => n === 1 ? { ready: false, state: { mode: 'manual_hold' } } : {} }); await f.open('a');
  await assert.rejects(f.publisher.page('a'), error => error.code === 'cooperation_requires_reconcile' && error.requiresReconcile);
  assert.deepEqual(f.calls.map(args => args.slice(0, 2)), [['cooperate', 'sync'], ['cooperate', 'wait'], ['cooperate', 'sync']]);
  const count = f.calls.length;
  await assert.rejects(f.publisher.page('a'));
  assert.equal(f.calls.length, count);
});

test('structured user_aborted during evaluate halts even if a later sync could be ready', async t => {
  const f = await fixture(t, { evaluateFailure: { code: 'permission_denied', data: { reason: 'user_aborted', effect_state: 'none' } } }); await f.open('a');
  await assert.rejects(f.publisher.page('a'), error => error.reason === 'user_aborted');
  const count = f.calls.length;
  await assert.rejects(f.publisher.page('a'), error => error.reason === 'user_aborted');
  assert.equal(f.calls.length, count);
});

test('one inspection deadline includes both synchronizations and evaluation', async t => {
  let clock = 1000;
  t.mock.method(Date, 'now', () => clock);
  const f = await fixture(t, { syncPatch: () => { clock += 15; return {}; } }); await f.open('a');
  await assert.rejects(f.publisher.inspectDOM(inspection('a'), 25), error => error.code === 'cooperation_deadline');
  await assert.rejects(f.publisher.command(['click', '--selector', '#stale', '--session', 'a']));
  assert.equal(f.calls.filter(args => args[0] === 'click').length, 0);
});


test('all sync calls opt into the official read-only settle policy', async t => {
  const f = await fixture(t); await f.open('a');
  await f.publisher.page('a');
  assert.ok(f.calls.filter(args => args[0] === 'cooperate' && args[1] === 'sync').every(args => args.includes('--settle')));
});

test('fixed read refused with explicit none waits and recomputes on the original tab', async t => {
  let reads = 0;
  const f = await fixture(t, {
    evaluateFailure: () => ++reads === 1 ? { code: 'permission_denied', data: { reason: 'cooperation_sync_required', effect_state: 'none' } } : null,
    evaluate: () => ({ url: home, publish: '#current' }),
  }); await f.open('a');
  const page = await f.publisher.page('a');
  assert.equal(page.publish, '#current');
  await f.publisher.command(['click', '--selector', page.publish, '--session', 'a']);
  assert.equal(reads, 2);
  assert.equal(f.calls.filter(args => args[0] === 'cooperate' && args[1] === 'wait').length, 1);
  assert.ok(f.calls.filter(args => args[0] === 'evaluate').every(args => opt(args, '--tab-id') === '1'));
  assert.equal(f.calls.filter(args => args[0] === 'click').length, 1);
});

for (const effect of ['unknown', undefined]) test(`read refusal with ${effect} effects never retries`, async t => {
  const f = await fixture(t, { evaluateFailure: { code: 'permission_denied', data: { reason: 'cooperation_sync_required', effect_state: effect } } }); await f.open('a');
  await assert.rejects(f.publisher.page('a'));
  assert.equal(f.calls.filter(args => args[0] === 'evaluate').length, 1);
  assert.equal(f.calls.some(args => args[0] === 'cooperate' && args[1] === 'wait'), false);
});

test('arbitrary evaluate has no stale-read retry even with explicit no effects', async t => {
  const f = await fixture(t, { evaluateFailure: { code: 'permission_denied', data: { reason: 'cooperation_sync_required', effect_state: 'none' } } }); await f.open('a');
  await assert.rejects(f.publisher.command(inspection('a')));
  assert.equal(f.calls.filter(args => args[0] === 'evaluate').length, 1);
  assert.equal(f.calls.some(args => args[0] === 'cooperate' && args[1] === 'wait'), false);
});

test('fixed read stale recovery is bounded to three attempts and two waits', async t => {
  const f = await fixture(t, { evaluateFailure: { code: 'permission_denied', data: { reason: 'cooperation_sync_required', effect_state: 'none' } } }); await f.open('a');
  await assert.rejects(f.publisher.page('a'));
  assert.equal(f.calls.filter(args => args[0] === 'evaluate').length, 3);
  assert.equal(f.calls.filter(args => args[0] === 'cooperate' && args[1] === 'wait').length, 2);
  await assert.rejects(f.publisher.page('a'));
  assert.equal(f.calls.filter(args => args[0] === 'evaluate').length, 3);
});

for (const waitReply of [{ ready: false }, { ready: true, stopped: true }, { ready: true, activity: ['human'] }]) test(`read recovery yields to human ownership: ${JSON.stringify(waitReply)}`, async t => {
  const f = await fixture(t, { waitReply, evaluateFailure: { code: 'permission_denied', data: { reason: 'cooperation_sync_required', effect_state: 'none' } } }); await f.open('a');
  await assert.rejects(f.publisher.page('a'));
  await assert.rejects(f.publisher.command(['click', '--selector', '#old', '--session', 'a']));
  assert.equal(f.calls.filter(args => args[0] === 'evaluate').length, 1);
  assert.equal(f.calls.filter(args => args[0] === 'click').length, 0);
});

test('successful submit is never repeated when its post-sync is not ready', async t => {
  let f;
  f = await fixture(t, { syncPatch: () => f.calls.some(args => args[0] === 'click') ? { ready: false, state: { mode: 'manual_hold' } } : {} });
  let submits = 0;
  const approval = { browserId: 'browser', accountId: 'account', asset: 'test.mp4', title: 'approved', caption: 'approved' };
  await assert.rejects(f.publisher.publish({ approval }, { guard: async () => {}, beforeSubmit: async () => { submits++; } }));
  assert.equal(submits, 1);
  assert.equal(f.calls.filter(args => args[0] === 'click').length, 1);
  assert.equal(f.calls.filter(args => args[0] === 'upload').length, 1);
});

test('target control keeps one context, uses fresh top-level observations through submit and cleanup', async t => {
  const f = await fixture(t, { target: true });
  let submits = 0;
  const approval = { browserId: 'browser', accountId: 'account', asset: 'test.mp4', title: 'approved', caption: 'approved' };
  const result = await f.publisher.publish({ approval }, { guard: async () => {}, beforeSubmit: async () => { submits++; } });
  assert.equal(result.evidence.kind, 'platform-message');
  assert.equal(submits, 1);
  assert.equal(f.calls.filter(args => args[0] === 'click').length, 1);
  const controlled = f.calls.filter(args => args.includes('--context'));
  assert.ok(controlled.some(args => args[0] === 'navigate'));
  for (const action of ['evaluate', 'fill', 'upload', 'click']) {
    assert.ok(f.calls.filter(args => args[0] === action).every(args => args.includes('--observation') && args.includes('--tab-id')));
  }
  const stop = f.calls.at(-1);
  assert.deepEqual(stop.slice(0, 3), ['session', 'stop', 'owned']);
  assert.ok(stop.includes('--observation') && !stop.includes('--tab-id'));
  assert.equal(new Set(controlled.map(args => opt(args, '--observation'))).size, controlled.length);
  assert.deepEqual(await readdir(f.tempRoot), []);
});

test('target control verifies owned tabs and consumes a separate observation for each tab command', async t => {
  const f = await fixture(t, { target: true }); await f.open('a');
  await f.publisher.command(['tab', 'list', '--scope', 'agent', '--session', 'a']);
  await f.publisher.command(['tab', 'select', '2', '--session', 'a']);
  await f.publisher.command(['tab', 'close', '2', '--session', 'a']);
  assert.ok(!f.tabs.has('2'));
  const changes = f.calls.filter(args => args[0] === 'tab' && args[1] !== 'list');
  assert.ok(changes.every(args => args.includes('--observation') && !args.includes('--tab-id')));
  assert.notEqual(opt(changes[0], '--observation'), opt(changes[1], '--observation'));
});

for (const [reason, patch] of [
  ['recycled', { observation_id: 'a-observation-1' }],
  ['missing', { observation_id: undefined }],
  ['invalid flag', { observation_id: '--all' }],
  ['changed control policy', { control_policy: 'strict', context_id: 'a-new' }],
  ['other session', { observation_origin: { session_id: 'b' } }],
]) test(`target control refuses ${reason} on post-sync before any click`, async t => {
  const f = await fixture(t, { target: true, syncPatch: ({ n }) => n === 2 ? patch : {} });
  await f.open('a');
  await assert.rejects(f.publisher.page('a'), { code: 'cooperation_invalid_context' });
  await assert.rejects(f.publisher.command(['click', '--selector', '#publish', '--session', 'a']));
  assert.equal(f.calls.filter(args => args[0] === 'click').length, 0);
});

test('a shared context alone cannot prove an unchanged page when the previous observation differs', async t => {
  const f = await fixture(t, { target: true, syncPatch: ({ n }) => n % 2 === 0 ? { previous_observation_id: 'other' } : {} });
  await f.open('a');
  await assert.rejects(f.publisher.page('a'), { code: 'cooperation_page_changed' });
  assert.equal(f.calls.filter(args => args[0] === 'evaluate').length, 3);
  await assert.rejects(f.publisher.command(['click', '--selector', '#old', '--session', 'a']), { code: 'cooperation_fresh_inspection_required' });
});

test('the saved full observation must match the response and session before evaluation', async t => {
  const f = await fixture(t, { target: true, savedPatch: () => ({ observation_id: 'wrong' }) });
  await f.open('a');
  await assert.rejects(f.publisher.page('a'), { code: 'cooperation_baseline_invalid' });
  assert.equal(f.calls.filter(args => args[0] === 'evaluate').length, 0);
});

test('a caller cannot override observation or context flags, including equals syntax', async t => {
  const f = await fixture(t, { target: true }); await f.open('a');
  for (const flags of [['--observation', 'old'], ['--context=old'], ['--observation=old'], ['--tab-id=9']]) {
    await assert.rejects(f.publisher.command([...inspection('a'), ...flags]), { code: 'cooperation_invalid_inspection' });
    await assert.rejects(f.publisher.command(['navigate', home, '--session', 'a', ...flags]), { code: 'cooperation_external_context' });
  }
  assert.equal(f.calls.length, 0);
});

test('target control never repeats a publish click after a lost reply', async t => {
  const f = await fixture(t, { target: true, actionFailure: args => args[0] === 'click' ? { code: 'timeout', data: { effect_state: 'unknown' } } : null });
  let submits = 0;
  const approval = { browserId: 'browser', accountId: 'account', asset: 'test.mp4', title: 'approved', caption: 'approved' };
  await assert.rejects(f.publisher.publish({ approval }, { guard: async () => {}, beforeSubmit: async () => { submits++; } }), { code: 'timeout', effectState: 'unknown' });
  assert.equal(submits, 1);
  assert.equal(f.calls.filter(args => args[0] === 'click').length, 1);
  assert.equal(f.calls.filter(args => args[0] === 'session' && args[1] === 'start').length, 1);
});
