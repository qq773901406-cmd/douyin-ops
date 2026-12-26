import test from 'node:test';
import assert from 'node:assert/strict';
import { createDailyProduction } from '../public/daily-production.js';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(t) {
  const globals = { document: globalThis.document, fetch: globalThis.fetch, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };
  t.after(() => Object.assign(globalThis, globals));
  const listeners = {}, intervals = new Map(), calls = [], notices = [];
  let writes = 0, workspaceReads = 0, playing = false;
  const root = {
    contains: target => !!target,
    querySelectorAll: selector => selector === 'video' && playing ? [{ paused: false }] : [],
    set innerHTML(_) { ++writes; }
  };
  const doc = globalThis.document = {
    addEventListener(name, fn) { listeners[name] = fn; }, hidden: false, activeElement: null,
    querySelector: selector => selector === '#daily-production-root' ? root : null, querySelectorAll: () => []
  };
  globalThis.setInterval = (callback, ms) => { assert.equal(ms, 5000); intervals.set(callback, callback); return callback; };
  globalThis.clearInterval = token => intervals.delete(token);
  const state = {
    config: { productionMode: 'cards', enabled: false, sourceMode: 'news', startTime: '06:00', executionMode: 'daily', accountId: 'local', browserId: 'fixture' },
    eligible: 1, busy: false, runs: [], readiness: { checks: [], canEnable: false },
    panelRevision: 'panel-1', workspaceRevision: 'ws-1', revision: 'ledger-1'
  };
  const hooks = {};
  globalThis.fetch = async (path, options) => {
    const { method, headers, body } = options;
    const endpoint = path.slice('/api/daily-production'.length);
    const request = { endpoint, method, headers, body: body ? JSON.parse(body) : undefined };
    calls.push(request);
    const result = await hooks.request?.(request);
    const response = result ?? (headers['X-Doufeng-Daily-Revision'] === state.panelRevision
      ? { unchanged: true, panelRevision: state.panelRevision, workspaceRevision: state.workspaceRevision } : state);
    return { ok: !response.error, json: async () => structuredClone(response) };
  };
  const ui = createDailyProduction({
    notify: message => notices.push(message),
    refreshWorkspace: async () => { ++workspaceReads; return hooks.workspace?.(); }
  });
  const click = (daily, extra = {}) => listeners.click({ target: { closest: selector =>
    selector === '[data-daily]' ? { disabled: false, dataset: { daily, ...extra } } : null } });
  const check = () => listeners.change({ target: { matches: selector => selector === '[data-daily-consent]', checked: true } });
  const input = (id, value) => listeners.input({ target: { id, value } });
  const focus = () => { doc.activeElement = { matches: () => true }; };
  const poll = () => [...intervals.keys()][0]?.();
  const revise = version => Object.assign(state, { revision: 'ledger-' + version, panelRevision: 'panel-' + version });
  return { ui, hooks, intervals, state, revise, calls, notices, doc, click, input, focus, check, poll, listeners,
    video: value => { playing = value; }, stats: () => ({ writes, workspaceReads }) };
}

test('面板未变化不重建表单也不重拉工作区，后台、播放和输入框获得焦点时暂停，离开清理定时器', async t => {
  const f = fixture(t);
  await f.ui.mount();
  assert.deepEqual(f.stats(), { writes: 1, workspaceReads: 1 });
  assert.equal(f.calls[0].headers['X-Doufeng-Daily-View'], 'panel');
  await f.poll();
  assert.deepEqual(f.stats(), { writes: 1, workspaceReads: 1 });
  assert.equal(f.calls.at(-1).headers['X-Doufeng-Daily-Revision'], 'panel-1');
  f.doc.hidden = true; await f.poll();
  f.doc.hidden = false; f.focus(); await f.poll();
  f.doc.activeElement = null; f.video(true); await f.poll();
  assert.equal(f.calls.length, 2);
  f.video(false);
  f.state.workspaceRevision = 'ws-2';
  f.hooks.workspace = () => false;
  await f.poll();
  assert.deepEqual(f.stats(), { writes: 1, workspaceReads: 2 });
  f.hooks.workspace = () => true;
  await f.poll(); await f.poll();
  assert.deepEqual(f.stats(), { writes: 2, workspaceReads: 3 });
  await f.click('refresh');
  assert.equal(f.calls.at(-1).headers['X-Doufeng-Daily-Revision'], undefined);
  assert.deepEqual(f.stats(), { writes: 3, workspaceReads: 4 });
  f.ui.unmount();
  assert.equal(f.intervals.size, 0);
  await f.ui.mount(); await f.ui.mount();
  assert.equal(f.intervals.size, 1);
});

test('旧页面请求或已聚焦的编辑框不能被迟到的轮询覆盖，也不能悄悄替换 If-Match', async t => {
  const f = fixture(t);
  await f.ui.mount();
  const gate = deferred(), started = deferred();
  f.hooks.request = async () => { started.resolve(); return gate.promise; };
  const pending = f.poll();
  await started.promise;
  f.focus(); f.input('daily-start-time', '07:45');
  gate.resolve({ ...f.state, revision: 'elsewhere', panelRevision: 'new', config: { ...f.state.config, startTime: '22:15' } });
  await pending;
  assert.equal(f.stats().writes, 1);
  f.doc.activeElement = null;
  f.hooks.request = ({ body }) => { if (body) f.state.config.startTime = body.startTime; };
  await f.click('schedule');
  assert.equal(f.calls.at(-1).headers['If-Match'], 'ledger-1');
  assert.equal(f.calls.at(-1).body.startTime, '07:45');
  const pending2 = deferred();
  f.hooks.request = () => pending2.promise;
  const old = f.poll();
  f.ui.unmount();
  f.hooks.request = null;
  f.state.config.startTime = '09:30';
  await f.ui.mount();
  pending2.resolve({ ...f.state, config: { ...f.state.config, startTime: '16:45' } });
  await old;
  assert.match(f.ui.render(), /value="09:30"/);
  assert.doesNotMatch(f.ui.render(), /value="16:45"/);
});

test('导出只请求一次完整数据，跨版本和不完整响应都不下载', async t => {
  const f = fixture(t);
  await f.ui.mount();
  const gate = deferred();
  f.hooks.request = req => {
    if (!req.headers['X-Doufeng-Daily-View']) return gate.promise;
  };
  const first = f.click('export');
  await f.click('export');
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls.at(-1).method, 'GET');
  assert.deepEqual(f.calls.at(-1).headers, {});
  f.revise(2);
  await f.poll();
  gate.resolve({ revision: 'ledger-1', runs: [] });
  await first;
  assert.match(f.notices.at(-1), /刷新后重新导出/);
  f.hooks.request = () => ({ ...f.state });
  await f.click('export');
  assert.match(f.notices.at(-1), /未取得完整记录/);
  assert.equal(f.calls.length, 4);
});

test('另一页更改同一项时保留草稿，需本页核对后才能保存，未冲突的其他项仍可保存', async t => {
  const f = fixture(t);
  await f.ui.mount();
  f.input('daily-start-time', '07:45');
  f.input('daily-news-keywords', '旧稿');
  f.revise(2); f.state.config.startTime = '10:05';
  await f.poll();
  assert.match(f.ui.render(), /执行计划或绑定账号已在别处修改/);
  assert.match(f.ui.render(), /data-daily="schedule" disabled/);
  await f.click('schedule');
  assert.equal(f.calls.length, 2, '不能绕过禁用的按钮');
  f.hooks.request = req => {
    if (req.endpoint === '/content-source') { f.state.config.newsKeywords = req.body.keywords; f.revise(3); }
    if (req.endpoint === '/schedule') { f.state.config.startTime = req.body.startTime; f.revise(4); }
  };
  await f.click('content-source');
  assert.equal(f.calls.at(-1).headers['If-Match'], 'ledger-2');
  assert.match(f.ui.render(), /执行计划或绑定账号已在别处修改/);
  await f.click('keep-draft', { group: 'schedule' });
  assert.equal(f.calls.length, 3);
  await f.click('schedule');
  assert.equal(f.calls.at(-1).headers['If-Match'], 'ledger-3');
  assert.equal(f.calls.at(-1).body.startTime, '07:45');
  assert.doesNotMatch(f.ui.render(), /daily-conflict/);
  f.input('daily-news-keywords', '将丢弃');
  f.state.config.newsKeywords = '<img onerror=1>';
  f.revise(5);
  await f.poll();
  assert.doesNotMatch(f.ui.render(), /<img onerror=1>/);
  await f.click('discard-draft', { group: 'content-source' });
  assert.doesNotMatch(f.ui.render(), /将丢弃|daily-conflict/);
  assert.match(f.ui.render(), /&lt;img onerror=1&gt;/);
});

test('另一个窗口已保存相同内容就自动消除草稿，账号变化仍使旧授权失效', async t => {
  const f = fixture(t);
  await f.ui.mount();
  f.input('daily-start-time', '07:45');
  f.state.config.startTime = '09:15';
  f.revise(2);
  await f.poll();
  const comparison = f.ui.render().split('data-daily-detail="diff-schedule"')[1].split('</details>')[0];
  assert.match(comparison, /1 处不同/);
  assert.match(comparison, /开始时间（北京时间）/);
  assert.match(comparison, /已保存.*09:15/);
  assert.match(comparison, /本页草稿.*07:45/);
  assert.doesNotMatch(comparison, /startTime|executionMode|fixture|local/);
  f.state.config.startTime = '07:45';
  f.state.config.accountId = 'changed';
  f.revise(3);
  await f.poll();
  assert.doesNotMatch(f.ui.render(), /daily-conflict/);
  assert.match(f.ui.render(), /data-daily="schedule" disabled/);
  assert.match(f.ui.render(), /data-daily="toggle" disabled/);
  assert.match(f.ui.render(), /data-daily="preview" >/);
  assert.equal(f.calls.filter(row => row.method === 'POST').length, 0);
});

test('开启前同步不能反转开关或把授权移交给变更后的发布账号', async t => {
  const f = fixture(t);
  f.state.eligible = 0;
  await f.ui.mount();
  await f.click('toggle');
  assert.equal(f.calls.length, 1);
  f.check();
  f.hooks.request = ({ endpoint }) => {
    if (endpoint === '/sync') { f.state.config.accountId = 'local-2'; f.revise(2); }
  };
  await f.click('toggle');
  assert.deepEqual(f.calls.map(req => req.endpoint), ['', '/sync', '']);
  assert.match(f.ui.render(), /未发送开启请求/);
  assert.doesNotMatch(f.ui.render(), /data-daily-consent checked/);
  f.check();
  f.hooks.request = ({ endpoint }) => {
    if (endpoint === '/sync') { f.state.config.enabled = true; f.state.busy = true; f.revise(3); }
  };
  await f.click('toggle');
  assert.ok(f.calls.every(req => req.endpoint !== '/toggle'));
  f.hooks.request = ({ endpoint }) => {
    if (endpoint === '/toggle') { f.state.config.enabled = false; f.revise(4); }
  };
  await f.click('toggle');
  assert.deepEqual(f.calls.at(-1).body, { enabled: false, authorized: false }, '后台生产中仍可暂停');
});

test('同一配置只同步一次再开启，重新进入页面、账号变化和修改目录都清除勾选', async t => {
  const f = fixture(t);
  f.state.eligible = 0;
  await f.ui.mount();
  f.check(); f.ui.unmount(); await f.ui.mount();
  await f.click('toggle');
  assert.ok(f.calls.every(req => req.method === 'GET'));
  f.check();
  f.hooks.request = ({ endpoint }) => {
    if (endpoint === '/sync') { f.state.eligible = 3; f.revise(2); }
    if (endpoint === '/toggle') { f.state.config.enabled = true; f.revise(3); }
  };
  await Promise.all([f.click('toggle'), f.click('toggle')]);
  assert.deepEqual(f.calls.filter(req => req.method === 'POST').map(req => req.endpoint), ['/sync', '/toggle']);
  assert.deepEqual(f.calls.at(-1).body, { enabled: true, authorized: true });
  assert.equal(f.calls.at(-1).headers['If-Match'], 'ledger-2');
  Object.assign(f.state.config, { enabled: false, sourceMode: 'products', sourceFolder: 'inbox' });
  f.revise(4); await f.poll();
  f.check();
  f.input('daily-source-folder', 'another');
  f.input('daily-source-folder', 'inbox');
  assert.doesNotMatch(f.ui.render(), /data-daily-consent checked/);
  f.check();
  f.revise(5); f.state.config.accountId = 'local-2';
  await f.poll();
  assert.doesNotMatch(f.ui.render(), /data-daily-consent checked/);
});
