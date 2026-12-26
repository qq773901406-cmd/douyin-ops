import test from 'node:test';
import assert from 'node:assert/strict';
import { bilibiliPanel, createBilibiliTracking } from '../public/bilibili-tracking.js';

const row = { jobId: 'demo', bvid: 'BV1234567890', title: '<一条稿件>', accountName: '测试账号',
  submission: 'submitted', url: 'https://www.bilibili.com/video/BV1234567890/', reviewState: 'published',
  observedAt: '2026-10-24T16:15:00Z', metrics: { plays: 123, likes: 0 } };

test('原投稿和审核观察独立显示，缺失读数不填零，标题和网址均受约束', () => {
  const render = patch => bilibiliPanel({ entries: [{ ...row, ...patch }] });
  assert.equal(bilibiliPanel({ entries: [] }), '');
  const markup = render({});
  assert.match(markup, /原投稿 · 已提交/);
  assert.match(markup, /最近观察 · 已发布/);
  assert.match(markup, /2026\/10\/25 00:15/);
  assert.match(markup, /点赞<\/dt><dd>0/);
  assert.match(markup, /投币<\/dt><dd>—/);
  assert.match(markup, /href="https:\/\/www.bilibili.com\/video\/BV1234567890\/"/);
  assert.match(markup, /data-bilibili-job="demo"/);
  assert.doesNotMatch(markup, /<一条稿件>/);
  assert.doesNotMatch(render({ url: 'https://www.bilibili.com/video/BV9999999999/' }), /href=/);
  assert.doesNotMatch(render({ url: 'javascript:alert(1)' }), /href=|javascript/);
  const conflict = render({ pending: true, issue: '请核对 <冲突>' });
  assert.match(conflict, /请核对 &lt;冲突&gt;/);
  assert.doesNotMatch(conflict, /<冲突>|最近观察 · 已发布|<dd>|href=|data-operation-kind=|data-bili-action="sync"/);
  assert.doesNotMatch(render({ observedAt: null }), /最近观察 · 已发布|<dd>/);
});

test('分页保留所有作品并优先显示需要核对和补写的记录', () => {
  const entries = Array.from({ length: 9 }, (_, i) => ({ ...row, title: '作品-' + i, jobId: 'job-' + i }));
  entries[7].pending = true;
  entries[8].issue = '信息有变';
  const a = bilibiliPanel({ entries, detachedCount: 2 });
  const b = bilibiliPanel({ entries }, { index: 1 });
  assert.match(a, /另有 2 条记录/);
  assert.match(a, /作品-8[\s\S]*作品-7[\s\S]*作品-0/);
  assert.match(a, /data-bili-job="job-7"/);
  assert.doesNotMatch(a, /作品-4/);
  assert.match(b, /作品-4/);
  assert.doesNotMatch(b, /作品-8|作品-7/);
});

test('单条补写只提交原 ID 和版本，忙碌期间不重复发送，不发起浏览器或投稿请求', async t => {
  const old = globalThis.document;
  const host = {}, calls = [], notices = [];
  let done, refreshed = 0;
  const pending = new Promise(resolve => { done = resolve; });
  globalThis.document = { getElementById: () => host };
  t.after(() => { if (old) globalThis.document = old; else delete globalThis.document; });
  t.mock.method(globalThis, 'fetch', async (path, opts) => {
    const writing = opts.method === 'POST';
    calls.push([path, opts.method || 'GET', opts.body, opts.headers['If-Match']]);
    if (writing) await pending;
    return { ok: true, json: async () => ({ revision: writing ? 'after' : 'before',
      entries: [{ ...row, pending: !writing }] }) };
  });
  const ui = createBilibiliTracking({ notify: text => notices.push(text), refreshWorkspace: async () => { refreshed++; } });
  await ui.mount();
  const sync = id => host.onclick({ target: { closest: () => ({ dataset: { biliAction: 'sync', biliJob: id } }) } });
  await sync('');
  await sync('other');
  assert.equal(calls.length, 1);
  const action = sync(row.jobId);
  await sync(row.jobId);
  assert.equal(calls.length, 2);
  done(); await action;
  await sync(row.jobId);
  assert.deepEqual(calls, [
    ['/api/bilibili-tracking', 'GET', undefined, undefined],
    ['/api/bilibili-tracking/sync-saved', 'POST', JSON.stringify({ jobId: row.jobId }), 'before']
  ]);
  assert.equal(refreshed, 1);
  assert.equal(notices.length, 1);
  assert.doesNotMatch(host.innerHTML, /同步本地回执/);
});
