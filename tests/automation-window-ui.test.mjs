import test from 'node:test';
import assert from 'node:assert/strict';
import { createAutomationWorkspace } from '../public/automation.js';

test('旧审批与回执冲突时清晰标记并能直接查看本期和历史记录', async t => {
  const stale = { ...video('原排期',first,'approved'),approval:{accountId:'fixture'},submittedAt:first };
  const older = { ...video('历史异常',before,'cancelled'),platformWorkId:'123456' };
  const normal = video('正常审核',first,'submitted');
  const ui = await setup(t,[stale,older,normal]);
  assert.match(ui.render(),/已批准 0 条 \/ 待审批 0 条 \/ 待核实 1 条/);
  assert.match(ui.render(),/请先核实 2 条上传或投稿记录（含历史记录）/);
  assert.match(ui.render(),/data-auto="toggle" disabled/);
  assert.match(ui.render(),/pill orange">投稿结果待核实/);
  assert.doesNotMatch(ui.render(),/撤销批准|历史异常/);
  assert.doesNotMatch(ui.choose('approved'),/原排期/);
  await ui.click('show-verify');
  assert.match(ui.render(),/历史异常/);
  assert.match(ui.render(),/原排期/);
  assert.doesNotMatch(ui.render(),/正常审核|撤销批准/);
  assert.match(ui.choose('review'),/正常审核/);
  assert.deepEqual(ui.writes,[]);
});

test('a failed upload does not look like another approval, including a previous review period', async t => {
  const draft = { ...video('草稿中断', first, 'failed'), approval: { accountId: 'test' }, browserUpload: { uploadedAt: first } };
  const older = { ...video('旧上传', before, 'failed'), approval: { accountId: 'test' }, message: '浏览器步骤 upload 未完成。（effectState=unknown）' };
  const ui = await setup(t, [draft, older]);
  assert.match(ui.render(), /待审批 0 条 \/ 待核实 1 条/);
  assert.match(ui.render(), /已上传 · 待核对草稿/);
  assert.doesNotMatch(ui.render(), /预览 \/ 编辑 \/ 审批|旧上传/);
  assert.match(ui.choose('review'), /上传结果待核实/);
  await ui.click('reconcile', draft.id);
  assert.match(ui.dialogs.at(-1).innerHTML, /没有本条草稿/);
  await ui.submit('', { confirmed: 'on', draftCleared: 'on', result: 'not-published' });
  assert.deepEqual(ui.writes[0].body, { confirmed: true, draftCleared: true, result: 'not-published' });
});

const before = '2026-12-14T15:59:59.999Z', first = '2026-12-14T16:00:00Z';
const video = (id, createdAt, status = 'pending') => ({
  id, createdAt, status, title: id, caption: '测试', sourceSize: 1024, fileName: id + '.mp4'
});

async function setup(t, items, { scoped = true, record = '', config = {}, openApi, browserConnected } = {}) {
  const saved = { document: globalThis.document, fetch: globalThis.fetch, setInterval: globalThis.setInterval, FormData: globalThis.FormData };
  t.after(() => Object.assign(globalThis, saved));
  const listeners = {}, list = {}, writes = [], dialogs = [];
  let tick;
  const snapshot = {
    items, events: [{ at: before, message: '旧执行记录' }, { at: first, message: '本期执行记录' }],
    revision: 'v1', suggestedAt: '2026-12-16T12:00:00Z', scheduler: { running: true },
    openApi, browserConnected,
    config: { enabled: false, accountId: 'test', browserId: 'browser', dailyTime: '20:00',
      ...(scoped ? { reviewSince: '2026-12-15', reviewWorkspace: '测试账号' } : {}), ...config }
  };
  globalThis.document = {
    addEventListener(key, fn) { listeners[key] = fn; },
    querySelector(key) { return key === '#automation-items' ? list : null; },
    body: { append(el) { dialogs.push(el); } },
    createElement() {
      const form = {}, preview = {};
      return { showModal() {}, close() {}, addEventListener() {}, querySelectorAll: () => [],
        querySelector: key => key === 'form' ? form : key === '.automation-final-text' ? preview : { addEventListener() {} } };
    }
  };
  globalThis.setInterval = fn => { tick = fn; return 1; };
  globalThis.FormData = class { constructor(values) { return Object.entries(values); } };
  globalThis.fetch = async (path, options) => {
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      writes.push({ path, body });
      if (path.endsWith('/openapi')) Object.assign(snapshot.config, { publishChannel: 'openapi', openApiAccountKey: body.accountKey, accountId: body.accountId, browserId: '' });
      if (path.endsWith('/toggle')) snapshot.config.enabled = body.enabled;
      if (path.endsWith('/approve')) Object.assign(items[0], { status: 'approved', scheduledAt: body.scheduledAt });
    }
    return { ok: true, json: async () => structuredClone(snapshot) };
  };
  const ui = createAutomationWorkspace({ notify() {} });
  await ui.mount(record);
  return {
    render: ui.render, writes, dialogs, tick, listeners, snapshot,
    choose(value) {
      listeners.change({ target: { id: 'auto-filter', value, closest: () => null } });
      return list.innerHTML;
    },
    click(auto, id) { return listeners.click({ target: { closest: () => ({ dataset: { auto, id } }) } }); },
    settings(target) {
      return listeners.submit({ target: { id: 'automation-settings', ...target }, submitter: {}, preventDefault() {}, stopImmediatePropagation() {} });
    },
    submit(value, target) {
      return dialogs.at(-1).querySelector('form').onsubmit({ target, submitter: { value }, preventDefault() {}, stopPropagation() {} });
    }
  };
}

test('a stale refresh cannot visually reverse a more recent queue mutation', async t => {
  for (const asError of [false, true]) {
    const ui = await setup(t, [video('作品', first)]);
    const fetch = globalThis.fetch, old = structuredClone(ui.snapshot);
    let release;
    globalThis.fetch = (path, options) => options.method === 'GET'
      ? new Promise(resolve => { release = () => resolve({ ok: !asError, status: 500,
        json: async () => asError ? { message: '过期的错误' } : old }); })
      : fetch(path, options);
    const refresh = ui.click('refresh');
    await ui.click('toggle');
    release();
    await refresh;
    assert.equal(ui.writes.length, 1);
    assert.match(ui.render(), /自动发布已开启 · 待命/);
    assert.doesNotMatch(ui.render(), /过期的错误/);
  }
});

test('后台更新保留原队列但重新判断排期冲突，手动刷新仍请求完整记录', async t => {
  const ui = await setup(t, [video('原记录', first)]);
  const root = { innerHTML: '', querySelector: () => null };
  document.querySelector = key => key === '#automation-root' ? root : null;
  const sent = [];
  globalThis.fetch = async (path, { headers }) => {
    sent.push(headers);
    const { items, events, ...live } = ui.snapshot;
    const value = headers['X-Doufeng-Queue-Revision'] === 'v1' ?
      { ...live, reuseQueueRows: true, dailyConflict: true, scheduleProblem: '排期异常' } : ui.snapshot;
    return { ok: true, json: async () => value };
  };
  ui.tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(root.innerHTML, /排期异常/);
  assert.match(root.innerHTML, /原记录/);
  await ui.click('refresh');
  assert.doesNotMatch(root.innerHTML, /排期异常/);
  assert.deepEqual(sent, [{ 'X-Doufeng-Queue-Revision': 'v1' }, {}]);
});

test('background refresh avoids hidden tabs, updates on return and keeps identical DOM intact', async t => {
  const ui = await setup(t, []);
  const root = { innerHTML: 'untouched', querySelector: () => null };
  document.querySelector = key => key === '#automation-root' ? root : null;
  const fetch = globalThis.fetch;
  let reads = 0;
  globalThis.fetch = (...args) => { reads++; return fetch(...args); };
  document.hidden = true;
  ui.tick();
  assert.equal(reads, 0);
  document.hidden = false;
  ui.listeners.visibilitychange();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1);
  assert.equal(root.innerHTML, 'untouched');
  ui.snapshot.scheduler.error = '受控测试状态';
  ui.tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 2);
  assert.match(root.innerHTML, /受控测试状态/);
});

test('the configured review period enables standby without sending an approval', async t => {
  const ui = await setup(t, [video('归档待审', before), video('本期待审', first)]);
  assert.match(ui.render(), /已批准 0 条 \/ 待审批 1 条/);
  assert.match(ui.render(), /data-auto="toggle"\s*>开启自动发布/);
  assert.match(ui.render(), /只发布你在豆蜂手动批准并排期的作品/);
  assert.match(ui.render(), /本期执行记录/);
  assert.doesNotMatch(ui.render(), /归档待审|旧执行记录/);
  assert.doesNotMatch(ui.choose('all'), /归档待审/);
  assert.equal(ui.writes.length, 0);
  await ui.click('toggle');
  assert.deepEqual(ui.writes, [{ path: '/api/automation/toggle', body: { enabled: true } }]);
  assert.match(ui.render(), /自动发布已开启 · 待命/);
});

test('工作区无法核对时只显示原记录，允许暂停但不能重启或修改', async t => {
  const ui = await setup(t, [video('文案', first), video('旧记录', first, 'uncertain')], { config: { enabled: true } });
  ui.snapshot.workspaceMismatch = true;
  await ui.click('refresh');
  assert.match(ui.render(), /请切回「测试账号」后刷新/);
  assert.match(ui.render(), /暂停自动发布/);
  assert.doesNotMatch(ui.render(), /查看浏览器|保存设置|核实发布结果|预览 \/ 编辑/);
  await ui.click('review', '文案');
  assert.doesNotMatch(ui.dialogs.at(-1).innerHTML, /批准此视频|仅保存文案/);
  await ui.click('reconcile', '旧记录');
  await ui.click('scan');
  await ui.click('toggle');
  await ui.click('toggle');
  assert.deepEqual(ui.writes, [{ path: '/api/automation/toggle', body: { enabled: false } }]);
});

test('a linked work cannot be cleared as unpublished in the queue dialog', async t => {
  const items = [{platformTrackingRef:'queue:0'}, {boundWorkId:'123'}, {openApiReview:{videoStatus:5}},
    {platformReview:{state:'published'}}].map((row, index) => ({...video(String(index),first,'submitted'), ...row}));
  const ui = await setup(t, items);
  for (const item of items) {
    await ui.click('reconcile', item.id);
    const markup = ui.dialogs.at(-1).innerHTML;
    assert.match(markup, /已关联平台作品/);
    assert.match(markup, /value="not-published" disabled/);
    assert.match(markup, /value="published">/);
  }
  assert.deepEqual(ui.writes, []);
});

test('an old link opens history, where only receipt reconciliation can write', async t => {
  const ui = await setup(t, [video('旧稿', before), video('旧回执', before, 'uncertain'), video('新稿', first)], { record: '旧稿' });
  assert.match(ui.render(), /value="history" selected/);
  assert.match(ui.render(), /历史记录 · 不再排期/);
  assert.match(ui.render(), /核实发布结果/);
  assert.doesNotMatch(ui.render(), /预览 \/ 编辑 \/ 审批|新稿/);
  await ui.click('review', '旧稿');
  assert.doesNotMatch(ui.dialogs.at(-1).innerHTML, /批准此视频|仅保存文案/);
  await ui.submit('approve', { reviewed: 'on' });
  await ui.click('cancel', '旧稿');
  assert.equal(ui.writes.length, 0);
  await ui.click('reconcile', '旧回执');
  assert.match(ui.dialogs.at(-1).innerHTML, /已确认完全未发布，保留历史记录/);
  await ui.submit('', { confirmed: 'on', result: 'not-published' });
  assert.deepEqual(ui.writes, [{ path: '/api/automation/items/旧回执/reconcile', body: { confirmed: true, result: 'not-published' } }]);
});

test('only confirmed approval carries the workbench source and displayed schedule', async t => {
  const ui = await setup(t, [video('current', first)]);
  await ui.click('toggle');
  await ui.click('review', 'current');
  const content = { title: '标题', caption: '正文' };
  await ui.submit('approve', content);
  assert.equal(ui.writes.length, 1);
  await ui.submit('save', content);
  assert.equal(ui.writes[1].body.approvalSource, undefined);
  await ui.click('review', 'current');
  await ui.submit('approve', { ...content, reviewed: 'on' });
  assert.deepEqual(ui.writes[2], { path: '/api/automation/items/current/approve', body: {
    ...content, reviewed: true, approvalSource: 'workbench', accountId: 'test', scheduledAt: '2026-12-16T12:00:00Z'
  } });
  assert.match(ui.render(), /自动发布已开启 · 已排期/);
});

test('an unconfigured workspace still needs an approved video to enable publishing', async t => {
  const ui = await setup(t, [video('旧稿', before)], { scoped: false });
  assert.match(ui.render(), /data-auto="toggle" disabled/);
  assert.match(ui.render(), /旧稿/);
  assert.match(ui.render(), /预览 \/ 编辑 \/ 审批/);
  assert.match(ui.render(), /旧执行记录/);
  assert.doesNotMatch(ui.render(), /开启调度待命/);
});

const accountKey = '1'.repeat(64);
const openApi = { ready: true, accountId: 'test', accountKey, expiresAt: '2099-12-31T00:00:00Z' };
const config = { publishChannel: 'openapi', enabled: true, browserId: '', openApiAccountKey: accountKey };
const checked = { title: '山城', caption: '下一站', reviewed: 'on' };

test('official standby without authorization has no browser fallback and cannot approve', async t => {
  const ui = await setup(t, [video('latest', first)], {
    config: { ...config, browserId: 'old', openApiAccountKey: '' },
    openApi: { ready: false, message: '等待本机配置' }, browserConnected: false
  });
  assert.match(ui.render(), /调度待命 · 等待授权/);
  assert.match(ui.render(), /等待本机配置/);
  assert.match(ui.render(), /href="\/api\/automation\/openapi\/guide" target="_blank"/);
  assert.doesNotMatch(ui.render(), /BrowserSkill|浏览器|data-auto="connect"|auto-browser|name="(?:token|secret)"|pill green/);
  await ui.click('connect');
  await ui.click('openapi');
  assert.equal(ui.dialogs.length, 0);
  await ui.click('review', 'latest');
  assert.match(ui.dialogs[0].innerHTML, /value="approve"[^>]*disabled/);
  await ui.submit('approve', checked);
  assert.equal(ui.writes.length, 0);
  await ui.settings({ dailyTime: '19:30', folder: 'fixture', browserId: 'changed' });
  assert.equal(ui.writes[0].path, '/api/automation/settings');
  assert.equal(ui.writes[0].body.browserId, 'old');
});

test('official binding explicitly confirms the account and fingerprint without approving a video', async t => {
  const ui = await setup(t, [], { openApi });
  assert.match(ui.render(), /切换到官方通道/);
  assert.match(ui.render(), /检查浏览器与账号/);
  await ui.click('openapi');
  const html = ui.dialogs[0].innerHTML;
  assert.match(html, /目标抖音号 <strong>test/);
  assert.ok(html.includes(accountKey));
  await ui.submit('', {});
  assert.equal(ui.writes.length, 0);
  await ui.submit('', { confirmed: 'on', accountId: 'other', accountKey: 'other' });
  assert.deepEqual(ui.writes, [{ path: '/api/automation/openapi', body: { accountKey, accountId: 'test', confirmed: true } }]);
  assert.match(ui.render(), /已绑定/);
  assert.doesNotMatch(ui.render(), /检查浏览器与账号/);
});

for (const status of ['approved', 'running', 'uncertain']) {
  test('existing ' + status + ' item blocks switching even when archived', async t => {
    const ui = await setup(t, [video('archive', before, status)], { openApi });
    assert.match(ui.render(), /data-auto="openapi" disabled/);
    await ui.click('openapi');
    assert.equal(ui.dialogs.length, 0);
    assert.equal(ui.writes.length, 0);
  });
}
for (const [label, patch] of [
  ['账号不符', { accountId: 'other' }], ['等待授权', { expiresAt: '2020-01-01T00:00:00Z' }], ['待绑定', { accountKey: '2'.repeat(64) }]
]) {
  test('official approval stays blocked for ' + label, async t => {
    const ui = await setup(t, [video('pending', first)], { config, openApi: { ...openApi, ...patch } });
    assert.ok(ui.render().includes('调度待命 · ' + label));
    if (patch.accountId) {
      await ui.click('openapi');
      assert.equal(ui.dialogs.length, 0);
    }
    await ui.click('review', 'pending');
    await ui.submit('approve', checked);
    assert.equal(ui.writes.length, 0);
  });
}

test('official preview reflects edited text, requires fresh consent and submits only the bound channel', async t => {
  const ui = await setup(t, [{ ...video('preview', first), title: '<海岸>', caption: '出发' }], { config, openApi });
  await ui.click('review', 'preview');
  const el = ui.dialogs[0], form = el.querySelector('form');
  assert.ok(el.innerHTML.includes('&lt;海岸&gt;\n出发'));
  assert.match(el.innerHTML, /公开发布 · 封面由平台默认选取/);
  assert.match(el.innerHTML, /建议时间 .*批准后生效/);
  assert.doesNotMatch(el.innerHTML, /创作者中心|BrowserSkill/);
  form.elements = { title: { value: checked.title }, caption: { value: checked.caption }, reviewed: { checked: true } };
  form.oninput({ target: { name: 'caption' } });
  assert.equal(form.elements.reviewed.checked, false);
  assert.equal(el.querySelector('.automation-final-text').textContent, '山城\n下一站');
  await ui.submit('approve', { ...checked, caption: '文'.repeat(998) });
  assert.equal(ui.writes.length, 0, 'the combined limit includes the newline');
  await ui.submit('approve', checked);
  assert.deepEqual(ui.writes, [{ path: '/api/automation/items/preview/approve', body: {
    title: '山城', caption: '下一站', reviewed: true, approvalSource: 'workbench', scheduledAt: '2026-12-16T12:00:00Z',
    accountId: 'test', accountKey, publishChannel: 'openapi'
  } }]);
});

test('a still-refreshable grant remains bound until the server can refresh it', async t => {
  const ui = await setup(t, [], { config, openApi: {
    ...openApi, needsRefresh: true, expiresAt: '2020-01-01T00:00:00Z', refreshExpiresAt: '2099-01-01T00:00:00Z'
  } });
  assert.match(ui.render(), /已绑定/);
  assert.match(ui.render(), /执行前将自动刷新授权/);
  assert.equal(ui.writes.length, 0);
});

test('official mode allows empty standby independently of the review period', async t => {
  const ui = await setup(t, [], { config: { ...config, enabled: false }, openApi, scoped: false });
  assert.match(ui.render(), /data-auto="toggle"\s*>开启自动发布/);
  await ui.click('toggle');
  assert.match(ui.render(), /自动发布已开启 · 待命/);
  assert.deepEqual(ui.writes, [{ path: '/api/automation/toggle', body: { enabled: true } }]);
});

for (const contentDeclaration of ['ai-generated', 'external-source']) {
  test('未标记视频可补充声明，官方通道只允许本机保存 ' + contentDeclaration, async t => {
    const ui = await setup(t, [video('scanned', first)], { config, openApi });
    await ui.click('review', 'scanned');
    const el = ui.dialogs[0], form = el.querySelector('form');
    assert.match(el.innerHTML, /name="contentDeclaration"/);
    form.elements = { title: { value: checked.title }, caption: { value: checked.caption },
      contentDeclaration: { value: contentDeclaration }, reviewed: { checked: true } };
    form.oninput({ target: { name: 'contentDeclaration' } });
    assert.equal(form.elements.reviewed.checked, false);
    assert.equal(form.elements.reviewed.disabled, true);
    await ui.submit('approve', { ...checked, contentDeclaration });
    assert.equal(ui.writes.length, 0);
    await ui.submit('save', { ...checked, contentDeclaration });
    assert.equal(ui.writes[0].body.contentDeclaration, contentDeclaration);
    assert.match(ui.writes[0].path, /\/edit$/);
  });
  test('official channel preserves and blocks ' + contentDeclaration + ' without losing preview', async t => {
    const ui = await setup(t, [{ ...video('marked', first), contentDeclaration }], { config, openApi });
    await ui.click('review', 'marked');
    const html = ui.dialogs[0].innerHTML;
    assert.match(html, /<video /);
    assert.match(html, /必须保留.*声明/);
    assert.match(html, /仅保存在本机[\s\S]*未排期/);
    assert.doesNotMatch(html, /公开发布|建议时间|最终发布文案/);
    assert.match(html, /value="approve"[^>]*disabled/);
    assert.doesNotMatch(html, /name="contentDeclaration"|name="reviewed"/);
    await ui.submit('approve', checked);
    assert.equal(ui.writes.length, 0);
  });
}

test('historical browser submissions still have a reconciliation entry in official mode', async t => {
  const ui = await setup(t, [{ ...video('old', before, 'submitted'), approval: { accountId: 'test', browserId: 'browser' } }],
    { openApi, config, record: 'old' });
  assert.match(ui.render(), /核实发布结果/);
  await ui.click('review', 'old');
  assert.doesNotMatch(ui.dialogs[0].innerHTML, /官方 OpenAPI|批准此视频/);
  assert.equal(ui.writes.length, 0);
});
