import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createOperations } from '../public/operations.js';
import { operationActions, scheduleFeedback } from '../public/operations-form.js';

const task = { id: 'one', name: '测试排期', kind: 'workflow.news', schedule: { type: 'daily' },
  enabled: true, readOnly: true, nextRunAt: '2026-12-27T16:10:00.000Z', status: 'scheduled' };
const snapshot = (row = task, revision = 'original') => ({
  tasks: [row], revision, runs: [], catalog: [{ kind: task.kind, label: task.name, recurring: true, fields: [] }],
  scheduler: { running: true, busy: false }
});

function gate() {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  return { wait, release };
}

async function pageFixture(t, respond, { connected = false, initial = snapshot(), hidden = false, refreshWorkspace, storage = new Map() } = {}) {
  const controls = [{ disabled: false }], nodes = new Map(['status', 'list', 'editor'].map(key =>
    ['[data-ops-' + key + ']', { textContent: '', innerHTML: '' }]));
  const root = { isConnected: connected, querySelector: name => nodes.get(name), querySelectorAll: () => controls };
  const alert = { textContent: '' };
  const form = { id: 'operations-form', querySelector: () => alert };
  const calls = [], messages = [], timers = new Set();
  const listeners = new Map();
  const originalFormData = globalThis.FormData;
  const globals = {
    document: { hidden, getElementById: id => ({ 'operations-root': root, 'operations-form': form })[id],
      addEventListener(name, listener) { listeners.set(name, listener); },
      removeEventListener(name, listener) { if (listeners.get(name) === listener) listeners.delete(name); } },
    sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    FormData: class extends originalFormData {
      constructor() {
        super();
        for (const [name, value] of Object.entries({ kind: task.kind, name: task.name, repeat: 'daily', at: '2026-12-28T00:10' }))
          this.set(name, value);
      }
    }
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => { if (previous) Object.defineProperty(globalThis, name, previous); else delete globalThis[name]; });
  }
  t.mock.method(globalThis, 'setTimeout', callback => { timers.add(callback); return callback; });
  t.mock.method(globalThis, 'clearTimeout', callback => { timers.delete(callback); });
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    const call = { path, method: options.method || 'GET', revision: options.headers['If-Match'], headers: options.headers,
      body: options.body && JSON.parse(options.body) };
    calls.push(call);
    const data = calls.length === 1 ? initial : await respond(call);
    return { ok: true, json: async () => data };
  });
  const panel = createOperations({ notify: message => messages.push(message), go() {}, refreshWorkspace });
  await panel.mount();
  const click = ops => panel.handleClick({ target: { closest: selector =>
    selector === '[data-ops]' ? { dataset: { ops, id: task.id } } : null } });
  const submit = intent => panel.handleSubmit({ target: form, submitter: { value: intent }, preventDefault() {} });
  return { panel, click, submit, calls, messages, storage, alert, controls, timers, listeners,
    visible(value) { document.hidden = !value; listeners.get('visibilitychange')?.(); },
    list: nodes.get('[data-ops-list]'), status: nodes.get('[data-ops-status]'), editor: nodes.get('[data-ops-editor]') };
}

test('任务按钮只开放后台支持的动作，单次已执行和结果未知不能恢复', () => {
  const inactive = { ...task, enabled: false };
  for (const status of ['interrupted', 'cancelled']) {
    assert.deepEqual(operationActions({ ...inactive, status }, true), { run: false, cancel: false, resume: true });
    assert.equal(operationActions({ ...inactive, status, readOnly: false }, true).resume, false);
  }
  for (const row of [{ ...inactive, status: 'unknown' }, { ...inactive, status: 'completed', schedule: { type: 'once' } }])
    assert.deepEqual(operationActions(row, true), { run: false, cancel: false, resume: false });
  assert.equal(operationActions({ ...task, status: 'running' }, false).cancel, true);
  assert.match(scheduleFeedback(task, { running: true }), /2026-12-28 00:10/);
  assert.match(scheduleFeedback(task, { running: false }), /尚未就绪/);
  assert.match(scheduleFeedback(task, { running: true, error: 'lost' }), /尚未就绪/);
});

test('等待写入时手动刷新和连点不会解锁，旧查询成功或失败均不能覆盖新回执', async t => {
  for (const failed of [true, false]) await t.test(failed ? 'failed' : 'stale', async sub => {
    const read = gate(), write = gate();
    const f = await pageFixture(sub, async call => {
      if (call.method === 'GET') {
        await read.wait;
        if (failed) throw new Error('此前读取失败');
        return snapshot();
      }
      await write.wait;
      return snapshot({ ...task, enabled: false, status: 'cancelled', nextRunAt: '' }, 'saved');
    });
    const earlier = f.click('refresh'), cancelling = f.click('cancel');
    await f.click('refresh'); await f.click('run'); await f.click('cancel');
    assert.equal(f.controls[0].disabled, true);
    assert.deepEqual(f.calls.map(c => c.method), ['GET', 'GET', 'POST']);
    assert.equal(f.calls[2].revision, 'original');
    write.release(); await cancelling; read.release(); await earlier;
    assert.equal(f.controls[0].disabled, false);
    assert.match(f.list.innerHTML, /data-ops="resume"/);
    assert.doesNotMatch(f.list.innerHTML, /data-ops="run"/);
    assert.doesNotMatch(f.status.textContent, /此前读取失败/);
  });
});

test('复用已停用的任务只显示原状态，重复点击不再创建或启用其他任务', async t => {
  const f = await pageFixture(t, ({ body }) => snapshot({ ...task, enabled: false, status: 'cancelled',
    nextRunAt: '', idempotencyKey: body.idempotencyKey }));
  f.submit('schedule'); f.submit('schedule'); await nextTurn();
  assert.deepEqual(f.calls.map(c => c.method), ['GET', 'POST']);
  assert.match(f.messages[0], /原任务已停用/);
  assert.doesNotMatch(f.messages[0], /排期已启用/);
  f.submit('schedule'); await nextTurn();
  assert.equal(f.calls[2].body.idempotencyKey, f.calls[1].body.idempotencyKey);
  assert.ok(f.calls.every(call => !call.path.endsWith('/resume')));
});

test('保存、开始执行、状态核实任一阶段丢失响应时只回查，不自动重试写入', async t => {
  for (const stage of ['save', 'run', 'reload']) await t.test(stage, async sub => {
    let saved;
    const f = await pageFixture(sub, call => {
      if (call.method === 'GET') {
        if (stage === 'reload') throw new Error('offline');
        return snapshot(saved);
      }
      if (call.path === '/api/operations/tasks') {
        saved = { ...task, enabled: false, status: 'paused', idempotencyKey: call.body.idempotencyKey };
        if (stage === 'save') throw new Error('lost create response');
        return snapshot(saved, 'saved');
      }
      assert.equal(call.path, '/api/operations/tasks/one/run');
      saved = { ...saved, attempted: true, status: 'unknown' };
      throw new Error('lost run response');
    });
    f.submit('run'); await nextTurn();
    assert.deepEqual(f.calls.map(c => c.method), stage === 'save' ? ['GET','POST','GET'] : ['GET','POST','POST','GET']);
    const attempt = JSON.parse(f.storage.get('doufeng.operations.pending.v1'));
    assert.equal(attempt.key, saved.idempotencyKey);
    assert.equal(attempt.confirmedId, stage === 'reload' ? undefined : task.id);
    assert.match(f.alert.textContent, stage === 'save' ? /找到原任务.*待执行/ : stage === 'run' ? /找到原任务.*结果待核实/ : /提交结果待核实.*未自动重试/);
    assert.doesNotMatch(f.alert.textContent, /任务已开始/);
    assert.equal(f.controls[0].disabled, false);
  });
});

test('刷新后只恢复待核实的请求，已确认任务不覆盖新表单，不重新启动', async t => {
  for (const phase of ['confirmed', 'recovered', 'unknown']) await t.test(phase, async sub => {
    const original = { kind: task.kind, input: {}, name: '旧表单的标题', schedule: { type: 'once', at: '2026-11-01T00:00:00Z' }, enabled: false };
    const entry = { fingerprint: JSON.stringify(original), key: 'prior' };
    if (phase === 'confirmed') entry.confirmedId = 'one';
    const storage = new Map([['doufeng.operations.pending.v1', JSON.stringify(entry)]]);
    const initial = snapshot(phase === 'unknown' ? task : { ...task, idempotencyKey: 'prior' });
    const f = await pageFixture(sub, () => assert.fail(), { storage, initial });
    assert.equal(f.editor.innerHTML.includes('旧表单的标题'), phase !== 'confirmed');
    assert.equal(f.calls.length, 1);
    if (phase === 'confirmed') assert.deepEqual(f.messages, []);
    if (phase === 'recovered') {
      assert.match(f.messages[0], /找到上次保存的任务/);
      assert.match(f.list.innerHTML, /df-located/);
    }
    if (phase === 'unknown') assert.match(f.messages[0], /未确认/);
  });
});

test('浏览器存储无法留存防重复编号时不向服务器提交或提示超时', async t => {
  const f = await pageFixture(t, () => assert.fail());
  sessionStorage.setItem = () => { throw new Error('quota'); };
  f.submit('run'); await nextTurn();
  assert.equal(f.calls.length, 1);
  assert.match(f.alert.textContent, /本地存储.*尚未发送/);
  assert.doesNotMatch(f.alert.textContent, /超时/);
});

test('后台标签页不启动轮询，恢复时只检查一次，未变化不重画列表或编辑器', async t => {
  const gateRead = gate(), initial = { ...snapshot(), panelRevision: 'shown' };
  const f = await pageFixture(t, () => gateRead.wait, { connected: true, initial, hidden: true });
  assert.equal(f.timers.size, 0);
  assert.equal(f.calls.length, 0);
  f.visible(true); await nextTurn();
  assert.equal(f.calls.length, 1); assert.equal(f.timers.size, 1);
  assert.equal(f.calls[0].headers['X-Doufeng-Operations-View'], 'panel');
  f.list.innerHTML = '保留焦点'; f.editor.innerHTML = '尚未保存';
  f.visible(false); assert.equal(f.timers.size, 0);
  f.visible(true); f.visible(false); f.visible(true);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].headers['X-Doufeng-Operations-Revision'], 'shown');
  gateRead.release({ unchanged: true, panelRevision: 'shown' });
  await nextTurn();
  assert.equal(f.list.innerHTML, '保留焦点'); assert.equal(f.editor.innerHTML, '尚未保存');
  assert.equal(f.timers.size, 1);
  f.panel.unmount(); assert.equal(f.timers.size, 0);
  assert.equal(f.listeners.has('visibilitychange'), false);
  f.visible(true); assert.equal(f.calls.length, 2);
});

test('任务在写入响应中已完成，下一次版本确认仍须同步工作区且只同步一次', async t => {
  let refreshed = 0;
  const f = await pageFixture(t, call => call.method === 'POST'
    ? { ...snapshot(), panelRevision: 'fast', completionVersion: 'done' }
    : { unchanged: true, panelRevision: 'fast' }, {
    initial: { ...snapshot(), panelRevision: 'pending', completionVersion: 'empty' },
    connected: true,
    refreshWorkspace() { refreshed++; }
  });
  await f.click('run');
  await [...f.timers][0](); await f.click('refresh');
  assert.equal(refreshed, 1);
  assert.ok(f.calls.every(call => call.headers['X-Doufeng-Operations-View'] === 'panel'));
  assert.equal(f.calls[2].headers['X-Doufeng-Operations-Revision'], 'fast');
  assert.equal(f.calls[3].headers['X-Doufeng-Operations-Revision'], undefined);
});

test('工作区刷新失败或本地编辑未完成时，下一次轮询继续确认，成功后不重复同步', async t => {
  let attempts = 0;
  const initial = { ...snapshot(), panelRevision: 'initial', completionVersion: 'empty' };
  const f = await pageFixture(t, call => call.headers['X-Doufeng-Operations-Revision'] === 'new'
    ? { unchanged: true, panelRevision: 'new' }
    : { ...snapshot(), panelRevision: 'new', completionVersion: 'done' },
    { connected: true, initial, refreshWorkspace: async () => {
      if (++attempts === 1) throw new Error('工作区读取中断');
      return attempts !== 2;
    } });
  const poll = () => [...f.timers][0]();
  await poll();
  assert.match(f.status.textContent, /工作区读取中断/);
  await poll(); await poll(); await poll();
  assert.equal(attempts, 3);
  assert.doesNotMatch(f.status.textContent, /工作区读取中断/);
  assert.ok(f.calls.slice(2).every(call => call.headers['X-Doufeng-Operations-Revision'] === 'new'));
});

test('手动刷新与轮询共用一次工作区读取，更新期间新增的完成记录仍会继续同步', async t => {
  let reads = 0, version = 'v1';
  const release = gate();
  const f = await pageFixture(t, () => ({ ...snapshot(), completionVersion: version }), {
    connected: true, initial: { ...snapshot(), completionVersion: 'v0' },
    refreshWorkspace: async () => { if (++reads === 1) await release.wait; }
  });
  const poll = [...f.timers][0]();
  await nextTurn();
  version = 'v2';
  const refresh = f.click('refresh');
  await nextTurn();
  assert.equal(reads, 1);
  release.release(); await Promise.all([refresh, poll]);
  await f.click('refresh'); await f.click('refresh');
  assert.equal(reads, 2);
});

test('离开运营页或选择另一条详情后，晚到的读取错误不干扰新页面', async t => {
  const release = gate();
  let count = 0;
  const f = await pageFixture(t, async () => {
    const id = ++count;
    if (id !== 2) await release.wait;
    throw new Error('detail-' + id);
  }, { initial: { ...snapshot(), panelRevision: 'v1' } });
  const first = f.click('details');
  await f.click('details');
  const last = f.click('details');
  f.panel.unmount(); release.release(); await Promise.all([first, last]);
  assert.deepEqual(f.messages, ['detail-2']);
});

test('详情只请求当前任务，回执归属混淆或离开页面均不打开导出窗口', async t => {
  const release = gate();
  let attempts = 0;
  const f = await pageFixture(t, () => ++attempts === 1 ? { task, runs: [{ taskId: 'different' }] } : release.wait,
    { initial: { ...snapshot(), panelRevision: 'v1' } });
  await f.click('details');
  assert.equal(f.calls[1].path, '/api/operations/tasks/one');
  assert.match(f.messages[0], /所选任务不一致/);
  const later = f.click('details');
  f.panel.unmount();
  release.release({ task, runs: [] }); await later;
  assert.equal(f.messages.length, 1); assert.equal(f.calls.length, 3);
});

test('环境弹窗保存时使用打开时的配置版本，两次点击不会交错写入', async t => {
  const settings = gate();
  const f = await pageFixture(t, call => {
    if (call.path.endsWith('environment')) return { environment: { media: {}, text: {} } };
    if (call.method === 'POST') return settings.wait;
    return { ...snapshot(), settingsRevision: 'new' };
  }, { initial: { ...snapshot(), settingsRevision: 'old' } });
  const button = {}, modal = { querySelector: name => name === '[data-env-save]' ? button : { value: 'local' },
    addEventListener() {}, showModal() {}, close() {} };
  document.createElement = () => modal; document.body = { append() {} };
  await f.click('environment'); await f.click('refresh');
  const first = button.onclick(); await button.onclick();
  assert.equal(f.calls.length, 4);
  assert.equal(f.calls[3].revision, 'old');
  assert.equal(f.calls[3].path, '/api/operations/settings');
  assert.equal(button.disabled, true);
  settings.release(snapshot()); await first;
  assert.equal(button.disabled, false);
});

test('服务未提供所选快捷功能时不会自动改成列表第一个任务', async t => {
  const f = await pageFixture(t, () => snapshot());
  await f.panel.handleClick({ target: { closest: selector => selector === '[data-operation-kind]'
    ? { dataset: { operationKind: 'missing.kind' } } : null } });
  const html = f.panel.render();
  assert.match(html, /未提供所选功能/);
  assert.doesNotMatch(html, /保存并立即执行/);
  f.submit('run'); await nextTurn();
  assert.ok(f.calls.every(call => call.method === 'GET'));
  assert.match(f.messages[0], /任务类型/);
});

test('离开页面后挂起的轮询不会重新安装计时器或改写界面', async t => {
  const pending = gate();
  const f = await pageFixture(t, () => pending.wait, { connected: true });
  assert.equal(f.timers.size, 1);
  const poll = [...f.timers][0]();
  f.panel.unmount();
  pending.release(snapshot({ ...task, name: '旧页面响应' }));
  await poll;
  assert.equal(f.timers.size, 0);
  assert.doesNotMatch(f.list.innerHTML, /旧页面响应/);
});
