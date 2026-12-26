import test from 'node:test';
import assert from 'node:assert/strict';
import { createDouyinTracking } from '../public/douyin-tracking.js';
import { trackingPanel } from '../server/douyin-tracking-panel.mjs';

function panel(t) {
  const old = { document: globalThis.document, fetch: globalThis.fetch };
  t.after(() => { globalThis.fetch = old.fetch; if (old.document) globalThis.document = old.document; else delete globalThis.document; });
  const root = { innerHTML: '' }, requests = [], handlers = {}, messages = [], writes = [];
  let refreshed = 0;
  const snapshot = {
    scheduler: { running: true, busy: false, lateMinutes: 10 },
    config: { enabled: true, dailyTime: '06:30' },
    targets: [], records: [], automaticRuns: [],
  };
  globalThis.document = {
    addEventListener: (name, handler) => { handlers[name] = handler; },
    querySelector: selector => selector === '#douyin-tracking-root' ? root : null,
  };
  globalThis.fetch = async (url, init) => {
    requests.push([url, init?.method || 'GET']);
    if (init?.method === 'POST') writes.push(init);
    return { ok: true, json: async () => structuredClone(snapshot) };
  };
  const ui = createDouyinTracking({ notify: message => messages.push(message), refreshWorkspace: async () => { refreshed++; } });
  const click = action => handlers.click({ target: { closest: () => ({ dataset: { douyinTracking: action }, closest: () => null }) } });
  return { snapshot, root, requests, refresh: () => click('refresh'), ui, click, input: target => handlers.input({ target }),
    change: target => handlers.change({ target }), messages, writes, refreshed: () => refreshed };
}

test('额外开窗默认不勾选，关闭每日回采也清除该选项，保存不触发立即回采', async t => {
  const f = panel(t), enabled = { id: 'tracking-enabled', checked: true }, extra = { checked: false };
  const controls = { '#tracking-enabled': enabled, '#tracking-review-windows': extra, '#tracking-daily-time': { value: '06:30' } };
  f.root.querySelector = selector => controls[selector];
  f.snapshot.revision = 'revision';
  await f.ui.mount();
  assert.match(f.root.innerHTML, /允许涨粉复盘额外打开创作者中心/);
  assert.doesNotMatch(f.root.innerHTML, /id="tracking-review-windows"[^>]*checked/);
  extra.checked = true;
  f.snapshot.config.allowReviewWindows = true;
  await f.click('settings');
  assert.match(f.root.innerHTML, /id="tracking-review-windows" checked/);
  assert.deepEqual(JSON.parse(f.writes[0].body), { enabled: true, dailyTime: '06:30', allowReviewWindows: true });
  enabled.checked = false; f.input(enabled);
  assert.equal(extra.disabled, true); assert.equal(extra.checked, false);
  enabled.checked = true; f.input(enabled);
  assert.equal(extra.disabled, false); assert.equal(extra.checked, false);
  await f.click('settings');
  assert.equal(JSON.parse(f.writes[1].body).allowReviewWindows, false);
  assert.deepEqual(f.requests.map(([path]) => path), ['/api/douyin-tracking', '/api/douyin-tracking/settings', '/api/douyin-tracking/settings']);
});

test('回采草稿跨刷新保留，外部排期更改后不会以新版本覆盖，放弃只重绘本地表单', async t => {
  const f = panel(t);
  const time = { id: 'tracking-daily-time', value: '07:30' }, enabled = { checked: true }, extra = { checked: true };
  const controls = { '#tracking-enabled': enabled, '#tracking-review-windows': extra, '#tracking-daily-time': time };
  f.root.querySelector = selector => controls[selector];
  await f.ui.mount();
  f.input(time);
  f.snapshot.revision = 'new-observations';
  await f.refresh();
  assert.match(f.root.innerHTML, /value="07:30"/);
  assert.match(f.root.innerHTML, /id="tracking-review-windows" checked/);
  assert.doesNotMatch(f.root.innerHTML, /class="tracking-edits" hidden/);
  Object.assign(f.snapshot.config, { dailyTime: '09:30', enabled: false });
  await f.refresh();
  assert.match(f.root.innerHTML, /data-douyin-tracking="settings" disabled/);
  assert.match(f.root.innerHTML, /其他页面已更改/);
  await f.click('settings');
  assert.equal(f.writes.length, 0);
  assert.match(f.messages.at(-1), /先载入/);
  await f.click('discard');
  assert.match(f.root.innerHTML, /value="09:30"/);
  assert.match(f.root.innerHTML, /class="tracking-edits" hidden/);
  assert.doesNotMatch(f.root.innerHTML, /id="tracking-review-windows" checked/);
  assert.equal(f.requests.length, 3);
});

test('单次操作丢失响应后只读本地记录，提示待确认数量及手动补写，无重复开窗请求', async t => {
  const f = panel(t);
  f.snapshot.targets = [{ ref: 'daily:1', status: 'submitted' }];
  await f.ui.mount();
  f.snapshot.records.push({ target: { ref: 'daily:1' }, sequence: 2, projectedSequence: 1 });
  f.snapshot.scheduler.confirmations = { count: 1, manual: 0, nextEligibleAt: '2026-11-02T22:30:00Z' };
  const fetch = globalThis.fetch;
  let failed = 0;
  globalThis.fetch = async (path, options) => {
    if (options.method === 'POST') { failed++; throw new Error('未收到响应'); }
    return fetch(path, options);
  };
  await f.click('check');
  assert.equal(failed, 1);
  assert.equal(f.requests.length, 2);
  assert.match(f.root.innerHTML, /1 份本地同步结果尚未写回/);
  assert.match(f.root.innerHTML, /2026\/11\/3 06:30:00/);
  f.snapshot.scheduler.confirmations = { count: 1, manual: 1, nextEligibleAt: '' };
  await f.refresh();
  assert.match(f.root.innerHTML, /1 份需要手动同步/);
  assert.doesNotMatch(f.root.innerHTML, /空闲检查|未收到响应/);
});

test('回采状态区分窗口等待、真实执行中与没有结尾回执，刷新只读取本地状态', async t => {
  const { snapshot, root, requests, refresh, ui } = panel(t);
  snapshot.scheduler.windowWait = '窗口 <preview> 尚未关闭。';
  await ui.mount();
  assert.match(root.innerHTML, /正在等待窗口。窗口 &lt;preview&gt; 尚未关闭。/);
  assert.match(root.innerHTML, /排期后 10 分钟/);
  delete snapshot.scheduler.windowWait;
  const day = '2026-10-24';
  snapshot.automaticRuns = [{ day, status: 'running', startedAt: '2026-10-23T22:30:00Z' }];
  Object.assign(snapshot.scheduler, { busy: true, activeDay: day });
  await refresh();
  assert.match(root.innerHTML, /正在回采/);
  assert.doesNotMatch(root.innerHTML, /data-douyin-tracking="refresh" disabled/);
  assert.match(root.innerHTML, /data-douyin-tracking="check" disabled/);
  delete snapshot.scheduler.activeDay;
  await refresh();
  assert.match(root.innerHTML, /未收到完成回执/);
  assert.doesNotMatch(root.innerHTML, /正在回采/);
  snapshot.automaticRuns.push({ day: '2026-10-25', status: 'skipped', startedAt: '2026-10-24T22:41:00Z', message: '超时 <skip>' });
  await refresh();
  assert.match(root.innerHTML, /已跳过/);
  assert.match(root.innerHTML, /超时 &lt;skip&gt;/);
  assert.deepEqual(requests, Array.from({ length: 4 }, () => ['/api/douyin-tracking', 'GET']));
});

test('作品链接、账号与编号需对应，缺失指标保留空值，真实零值按零展示', async t => {
  const { snapshot, root, ui } = panel(t);
  const target = { ref: 'queue:1', title: '已绑定作品', boundWorkId: '123', boundUrl: 'https://www.douyin.com/video/456', accountId: 'a' };
  const observation = { workId: '456', accountId: 'a', metrics: { plays: 555 }, reviewState: 'published' };
  snapshot.targets = [target];
  snapshot.records = [{ target, observation }];
  await ui.mount();
  assert.doesNotMatch(root.innerHTML, /href=|播放 555|已发布/);
  target.boundUrl = 'https://douyin.com/video/123?share=hidden-query';
  Object.assign(observation, { workId: '123', accountId: 'b' });
  await ui.mount();
  assert.doesNotMatch(root.innerHTML, /播放 555|已发布|hidden-query|share=/);
  assert.match(root.innerHTML, /href="https:\/\/www.douyin.com\/video\/123"/);
  observation.accountId = 'a';
  delete observation.metrics;
  await ui.mount();
  assert.match(root.innerHTML, /已发布/);
  assert.match(root.innerHTML, /播放 —/);
  observation.metrics = { plays: 0, completion: 0 };
  await ui.mount();
  assert.match(root.innerHTML, /播放 0 · 点赞 — · 评论 — · 完播 0%/);
  target.boundUrl = 'https://www.douyin.com/video/123?modal_id=another';
  await ui.mount();
  assert.doesNotMatch(root.innerHTML, /href=/);
});

test('归属冲突时只提示核对，隐藏链接与指标，并禁用立即回采', async t => {
  const f = panel(t);
  const target = { ref: 'queue:1', status: 'submitted', accountId: 'a', bindingIssue: '请核对 <视频>',
    boundWorkId: '123', boundUrl: 'https://www.douyin.com/video/123' };
  f.snapshot.targets = [target];
  f.snapshot.records = [{ target, observation: { workId: '123', accountId: 'a', metrics: { plays: 77 } } }];
  await f.ui.mount();
  assert.match(f.root.innerHTML, /请核对 &lt;视频&gt;/);
  assert.match(f.root.innerHTML, /data-douyin-tracking="check" disabled/);
  assert.doesNotMatch(f.root.innerHTML, /播放 77|href=|回采这条作品|核实并绑定作品/);
  assert.equal(trackingPanel(f.snapshot, [target]).records[0].observation, undefined);
});

test('补写按钮只发送已加载的版本，缺失单条编号不会扩大到全部作品', async t => {
  const f = panel(t);
  f.snapshot.revision = 'loaded-revision';
  f.snapshot.records.push({ target: { ref: 'daily:1' }, sequence: 2, projectedSequence: 1 });
  await f.ui.mount();
  assert.match(f.root.innerHTML, /同步本地回执（1）/);
  await f.click('check-one');
  assert.match(f.messages.at(-1), /未找到/);
  assert.equal(f.writes.length, 0);
  f.snapshot.revision = 'new-revision';
  f.snapshot.records[0].projectedSequence = 2;
  f.snapshot.result = { projections: [{ ref: 'daily:1', applied: true }] };
  await f.click('sync-saved');
  assert.deepEqual(f.requests, [['/api/douyin-tracking', 'GET'], ['/api/douyin-tracking/sync-saved', 'POST']]);
  assert.equal(f.writes[0].headers['If-Match'], 'loaded-revision');
  assert.equal(f.writes[0].headers['X-Doufeng-Tracking-View'], 'panel');
  assert.equal(f.writes[0].body, '{}');
  assert.equal(f.refreshed(), 1);
  assert.equal(f.messages.at(-1), '本地回执已同步');
  assert.doesNotMatch(f.root.innerHTML, /同步本地回执（/);
});

test('页面仅取最近七个采样日，切换指标保留真实零值、空缺和各自的观察时间', async t => {
  const f = panel(t);
  const target = { ref: 'queue:1', kind: 'queue', title: '作品', accountId: 'a', browserId: 'hidden-browser',
    caption: 'hidden-caption', boundWorkId: '123', boundUrl: 'https://www.douyin.com/video/123' };
  const observation = { workId: '123', accountId: 'a', observedAt: '2026-10-11T02:00:00Z', reviewState: 'published',
    metrics: { shares: 7, followers: 0 }, evidence: { text: 'hidden-evidence' } };
  const samples = Array.from({ length: 11 }, (_, i) => {
    const day = '2026-10-' + String(i + 1).padStart(2, '0');
    return { day, observedAt: day + 'T02:00:00Z', metrics: { plays: i + 1, ...(i !== 7 && { completion: i ? 25 : 0 }) },
      metricObservedAt: { plays: day + 'T02:00:00Z', ...(i !== 7 && { completion: day + 'T00:30:00Z' }) }, evidence: { text: 'hidden-sample' } };
  });
  const record = { target, samples: samples.slice().reverse(), observation, sequence: 11, projectedSequence: 11,
    binding: { source: 'automatic', proof: 'hidden-proof' } };
  const snapshot = { ...f.snapshot, records: [record], revision: 'current', automaticRuns: [
    { day: '2026-10-11', status: 'completed' }, { day: '2026-10-02', status: 'failed' }] };
  const summary = trackingPanel(snapshot, [target]);
  assert.equal(summary.records[0].samples.length, 7);
  assert.equal(summary.records[0].samples.at(-1).day, '2026-10-05');
  assert.equal(summary.automaticRuns.length, 1);
  assert.equal(summary.automaticRuns[0].day, '2026-10-11');
  assert.equal(summary.revision, 'current');
  assert.equal(snapshot.records[0].samples.length, 11);
  assert.doesNotMatch(JSON.stringify(summary), /hidden-|evidence|browserId|caption|proof/);
  Object.assign(f.snapshot, summary);
  await f.ui.mount();
  assert.match(f.root.innerHTML, /分享 7 · 收藏 — · 作品吸粉 0/);
  assert.match(f.root.innerHTML, /最近 7 个采样日/);
  assert.match(f.root.innerHTML, /2026-10-11 <small>10:00:00/);
  let focused = false;
  const details = {}, container = { dataset: { trackingTarget: target.ref },
    querySelector: () => ({ focus() { focused = true; } }) };
  f.change({ value: 'completion', matches: () => true, closest: selector => selector === 'details' ? details : container });
  assert.match(details.outerHTML, /2026-10-11 <small>08:30:00/);
  assert.match(details.outerHTML, /<strong>25%<\/strong>/);
  assert.match(details.outerHTML, /width:25%/);
  assert.match(details.outerHTML, /<strong>—<\/strong>/);
  assert.doesNotMatch(details.outerHTML, /width:NaN|0%<\/strong>/);
  assert.equal(focused, true);
  assert.equal(f.requests.length, 1);
  await f.refresh();
  assert.match(f.root.innerHTML, /value="completion" selected/);
  assert.equal(trackingPanel(snapshot, [{ ...target, boundWorkId: '456' }]).records[0].samples, undefined);
});
