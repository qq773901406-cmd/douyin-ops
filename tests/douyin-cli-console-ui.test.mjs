import test from 'node:test';
import assert from 'node:assert/strict';
import { createDouyinCliConsole, douyinConsoleInput, douyinConsoleResultMarkup, filterDouyinConsoleActions, redactDouyinConsoleData, safeDouyinConsoleUrl } from '../public/douyin-cli-console.js';
import { DOUYIN_CLI_ACTIONS, DOUYIN_CLI_CATEGORIES } from '../shared/douyin-cli-catalog.mjs';

const directory = () => ({ actions: structuredClone(DOUYIN_CLI_ACTIONS), categories: structuredClone(DOUYIN_CLI_CATEGORIES), capabilities: { platform: 'win32' } });
const receipt = (status = 'success', extra = {}) => ({ id: 'receipt-1', action: 'comment.create', label: '发表评论', status, summary: '平台已返回结果', createdAt: '2026-12-04T00:00:00Z', data: { message: '<script>not HTML</script>' }, ...extra });

function fixture(t) {
  const previous = { document: globalThis.document, fetch: globalThis.fetch };
  const elements = new Map(), listeners = new Map(), requests = [], notifications = [], accountChanges = [];
  let handler, present = true;
  const root = {
    querySelector(selector) { if (selector === '[data-dyc-form]') return elements.get(selector) || null; if (!elements.has(selector)) elements.set(selector, { innerHTML: '', textContent: '' }); return elements.get(selector); },
    contains: control => control.inRoot === true,
    addEventListener(name, callback) { listeners.set(name, callback); }, removeEventListener(name) { listeners.delete(name); },
  };
  globalThis.document = { getElementById: id => id === 'douyin-cli-console-root' && present ? root : null };
  globalThis.fetch = async (url, options) => {
    const call = { url, options, body: options.body ? JSON.parse(options.body) : undefined }; requests.push(call);
    const result = handler ? await handler(call) : undefined;
    return result || Response.json({ ok: true, ...(url.endsWith('/catalog') ? directory() : { receipt: receipt() }) });
  };
  const panel = createDouyinCliConsole({ notify: value => notifications.push(value), onAccountChanged: () => { accountChanges.push('changed'); } });
  t.after(() => { panel.unmount(); Object.assign(globalThis, previous); });
  return {
    panel, elements, requests, notifications, accountChanges, setHandler(value) { handler = value; },
    click(op, id) { return panel.handleClick({ target: { closest: () => ({ inRoot: true, dataset: { dyc: op, id } }) } }); },
    input(name, value) { listeners.get('input')({ target: { name, value, type: 'text' } }); },
    search(value) { listeners.get('input')({ target: { value, matches: selector => selector === '[data-dyc-search]' } }); },
    check(name, checked) { listeners.get('change')({ target: { name, checked, type: 'checkbox', matches: () => false } }); },
    approve(checked) { listeners.get('change')({ target: { checked, matches: selector => selector === '[data-dyc-approve]' } }); },
    html(selector) { return elements.get(selector)?.innerHTML || ''; },
    detach() { present = false; panel.unmount(); },
  };
}

test('catalog renders all official leaf entries without fetching personal data', async t => {
  const f = fixture(t); await f.panel.mount();
  assert.deepEqual(f.requests.map(call => call.url), ['/api/douyin-console/catalog']);
  for (const category of DOUYIN_CLI_CATEGORIES) {
    await f.click('category', category.id);
    const markup = f.html('[data-dyc-actions]');
    for (const action of DOUYIN_CLI_ACTIONS.filter(action => action.category === category.id)) assert.ok(markup.includes(`data-id="${action.id}"`), `missing ${action.id}`);
  }
  assert.equal(f.requests.length, 1);
  await f.click('action', 'auth.login'); assert.match(f.html('[data-dyc-editor]'), /前往账号接入/);
  await f.click('run'); assert.equal(f.requests.length, 1);
});

test('forms preserve drafts across categories and catalog refresh; int64 inputs stay exact strings', async t => {
  const f = fixture(t); await f.panel.mount(); await f.click('action', 'comment.create');
  f.input('videoId', '9007199254740993123'); f.input('text', '第一段\n<script>只是正文</script>');
  await f.click('category', 'search'); await f.click('action', 'comment.create');
  assert.match(f.html('[data-dyc-editor]'), /9007199254740993123/); assert.match(f.html('[data-dyc-editor]'), /&lt;script&gt;只是正文/);
  await f.click('catalog'); assert.match(f.html('[data-dyc-editor]'), /第一段/);
  const action = DOUYIN_CLI_ACTIONS.find(action => action.id === 'video.get');
  assert.deepEqual(douyinConsoleInput(action, { videoId: '9007199254740993123' }), { videoId: '9007199254740993123' });
  assert.throws(() => douyinConsoleInput(action, { videoId: '9223372036854775808' }), /超出/);
  assert.throws(() => douyinConsoleInput(action, { videoId: '1e10' }), /完整/);
});

test('write requires a concrete preview and a second explicit checkbox, submits once, and unlocks after terminal receipt', async t => {
  const f = fixture(t); await f.panel.mount(); await f.click('action', 'comment.create');
  f.input('videoId', '123'); f.input('text', '这是一条具体评论');
  f.setHandler(call => {
    if (call.url.endsWith('/prepare')) return Response.json({ ok: true, confirmationId: 'confirm-1', expiresAt: new Date(Date.now() + 60000).toISOString(), review: { title: '发表评论', account: '公开抖音号 example', fields: [{ name: 'videoId', label: '目标作品', value: '123' }, { name: 'text', label: '完整正文', value: '这是一条具体评论' }] } });
    if (call.url.endsWith('/confirm')) return Response.json({ ok: true, receipt: receipt('pending') });
    if (call.url.endsWith('/history')) return Response.json({ ok: true, receipts: [receipt('success')] });
  });
  await f.click('prepare');
  assert.match(f.html('[data-dyc-review]'), /公开抖音号 example/); assert.match(f.html('[data-dyc-review]'), /这是一条具体评论/);
  await f.click('confirm'); assert.equal(f.requests.filter(call => call.url.endsWith('/confirm')).length, 0);
  f.approve(true); await f.click('confirm'); await f.click('confirm');
  const confirms = f.requests.filter(call => call.url.endsWith('/confirm'));
  assert.equal(confirms.length, 1); assert.deepEqual(confirms[0].body, { confirmationId: 'confirm-1', confirmed: true });
  assert.match(f.html('[data-dyc-result]'), /处理中/);
  assert.equal(f.requests.filter(call => call.url.endsWith('/history')).length, 0);
  await f.click('prepare'); assert.equal(f.requests.filter(call => call.url.endsWith('/prepare')).length, 1);
  await f.click('receipt');
  assert.doesNotMatch(f.html('[data-dyc-editor]'), /data-dyc="prepare"[^>]*disabled/);
  f.input('text', '另一条新的评论'); await f.click('prepare');
  assert.equal(f.requests.filter(call => call.url.endsWith('/prepare')).length, 2);
});

test('editing a preview invalidates approval; image search uses upload confirmation and Windows update cannot run', async t => {
  const f = fixture(t); await f.panel.mount();
  f.setHandler(call => call.url.endsWith('/prepare') ? Response.json({ ok: true, confirmationId: 'c1', expiresAt: new Date(Date.now() + 60000).toISOString(), review: { account: '测试账号', fields: [] } }) : undefined);
  await f.click('action', 'comment.create'); f.input('videoId', '123'); f.input('text', '初稿'); await f.click('prepare'); f.approve(true); f.input('text', '修改稿');
  assert.equal(f.html('[data-dyc-review]'), ''); await f.click('confirm'); assert.equal(f.requests.filter(call => call.url.endsWith('/confirm')).length, 0);
  await f.click('action', 'search.vision');
  assert.match(f.html('[data-dyc-editor]'), /data-dyc="prepare"/); assert.doesNotMatch(f.html('[data-dyc-editor]'), /data-dyc="run"/);
  f.input('image', 'D:\\素材\\示例.png'); f.input('deviceContext', '{"device":"real-input"}');
  await f.click('run'); assert.equal(f.requests.filter(call => call.url.endsWith('/run')).length, 0);
  await f.click('prepare'); assert.equal(f.requests.at(-1).body.action, 'search.vision');
  await f.click('action', 'self.update'); assert.match(f.html('[data-dyc-editor]'), /Windows/);
  const before = f.requests.length; await f.click('prepare'); assert.equal(f.requests.length, before);
});

test('unknown write outcomes stay blocked and history is only requested by a click', async t => {
  const f = fixture(t); await f.panel.mount(); await f.click('action', 'auth.logout');
  f.setHandler(call => {
    if (call.url.endsWith('/prepare')) return Response.json({ ok: true, confirmationId: 'logout-1', expiresAt: new Date(Date.now() + 60000).toISOString(), review: { account: 'example', fields: [] } });
    if (call.url.endsWith('/confirm')) throw new Error('连接中断');
    if (call.url.endsWith('/history')) return Response.json({ ok: true, receipts: [] });
  });
  await f.click('prepare'); f.approve(true); await f.click('confirm');
  assert.match(f.html('[data-dyc-result]'), /结果待核实/);
  await f.click('prepare'); assert.equal(f.requests.filter(call => call.url.endsWith('/prepare')).length, 1);
  assert.equal(f.requests.filter(call => call.url.endsWith('/history')).length, 0);
  await f.click('receipt'); assert.equal(f.requests.filter(call => call.url.endsWith('/history')).length, 1);
});

test('results escape markup, redact tokens and voice IDs, offer safe manual audio, and distinguish remote pending', () => {
  const data = { title: '<img src=x onerror=alert(1)>', access_token: 'secret-value', nested: { voice_id: 'private-voice', clientSecret: 'private-secret', audio_url: 'https://lf3-cdn-tos.bytescm.com/sample.mp3' }, unsafe: 'javascript:alert(1)' };
  const markup = douyinConsoleResultMarkup(receipt('success', { remotePending: true, data }));
  assert.match(markup, /平台处理中/); assert.match(markup, /尚未完成远端处理/);
  assert.match(markup, /&lt;img/); assert.doesNotMatch(markup, /<img|secret-value|private-voice|private-secret/);
  assert.match(markup, /<audio controls preload="none"/); assert.doesNotMatch(markup, /autoplay|href="javascript:/);
  assert.equal(safeDouyinConsoleUrl('https://www.douyin.com/video/1'), 'https://www.douyin.com/video/1');
  for (const url of ['javascript:alert(1)', 'https://127.0.0.1/a', 'https://www.douyin.com.evil.test/a', 'https://user:pass@www.douyin.com/a', 'http://www.douyin.com/a', 'https://www.douyin.com/a?access_token=secret']) assert.equal(safeDouyinConsoleUrl(url), null);
  assert.equal(redactDouyinConsoleData({ text: 'https://example.test/?access_token=secret' }).text.includes('secret'), false);
});

test('common official response fields have readable Chinese labels in result cards', () => {
  const markup = douyinConsoleResultMarkup(receipt('success', { data: {
    UserInfo: { Nickname: '示例', Signature: '简介正文', UniqueId: 'public-id', FollowerCount: '2', FollowingCount: '3', AwemeCount: '4' },
    AwemeList: [], ItemInfo: {}, BaseInfo: { CreateTime: '1730000000', Desc: '文案正文' },
    StatisticsInfo: { DiggCountI64: '5', CommentCountI64: '6', ShareCountI64: '7' },
    Cursor: '0', HasMore: false, Publish: {}, OnlineProfile: '人设正文', record_text: '录音正文', preview_text: '试听正文',
  } }));
  const cards = markup.split('<details class="dy-console-details">')[0];
  for (const label of ['账号资料', '昵称', '简介', '抖音号', '粉丝', '关注', '作品数', '作品列表', '基础信息', '发布时间', '文案', '互动数据', '点赞', '评论', '分享', '分页位置', '还有下一页', '部署进度', '人设', '录音文案', '试听文案']) assert.ok(cards.includes(`<dt>${label}</dt>`), label);
  assert.doesNotMatch(cards, /<dt>(?:UserInfo|Nickname|AwemeList|DiggCountI64)<\/dt>/);
});

test('returning to the page does not leave an interrupted query stuck and persisted receipts remain manually accessible', async t => {
  const f = fixture(t); await f.panel.mount(); await f.click('action', 'user.profile');
  let release;
  f.setHandler(call => call.url.endsWith('/run') ? new Promise(resolve => { release = resolve; }) : call.url.endsWith('/history') ? Response.json({ ok: true, receipts: [receipt('success', { action: 'user.profile', label: '已保存的资料查询' })] }) : undefined);
  const request = f.click('run'); f.panel.unmount(); await f.panel.mount();
  release(Response.json({ ok: true, receipt: receipt('success') })); await request;
  assert.doesNotMatch(f.html('[data-dyc-editor]'), /data-dyc="run"[^>]*disabled/);
  assert.match(f.html('[data-dyc-editor]'), /查看此功能操作记录/);
  assert.equal(f.requests.filter(call => call.url.endsWith('/history')).length, 0);
  await f.click('receipt'); assert.match(f.html('[data-dyc-result]'), /已保存的资料查询/);
});

test('confirmed logout completion refreshes the account panel once, including completion found in history', async t => {
  const f = fixture(t); await f.panel.mount(); await f.click('action', 'auth.logout');
  f.setHandler(call => {
    if (call.url.endsWith('/prepare')) return Response.json({ ok: true, confirmationId: 'logout-confirm', expiresAt: new Date(Date.now() + 60000).toISOString(), review: { account: 'example', fields: [] } });
    if (call.url.endsWith('/confirm')) return Response.json({ ok: true, receipt: receipt('pending', { action: 'auth.logout' }) });
    if (call.url.endsWith('/history')) return Response.json({ ok: true, receipts: [receipt('success', { action: 'auth.logout' })] });
  });
  await f.click('prepare'); f.approve(true); await f.click('confirm'); assert.equal(f.accountChanges.length, 0);
  await f.click('receipt'); assert.equal(f.accountChanges.length, 1);
  await f.click('receipt'); assert.equal(f.accountChanges.length, 1);
});

test('only confirmed pre-write 4xx rejections allow a new preview; consumed confirmations stay unusable', async t => {
  for (const [code, status, canPrepare, extra] of [
    ['ACCOUNT_CHANGED', 409, true], ['FILE_CHANGED', 409, true], ['CONFIRMATION_EXPIRED', 409, true], ['DEPLOYMENT_NOT_READY', 409, true],
    ['DUPLICATE_OPERATION', 409, false], ['CLI_BUSY', 409, false], ['UNKNOWN_ERROR', 400, false], ['ACCOUNT_CHANGED', 503, false],
    ['ACCOUNT_CHANGED', 409, false, { receipt: receipt('pending') }],
  ]) await t.test(`${code} HTTP ${status}${extra ? ' with pending receipt' : ''}`, async sub => {
    const f = fixture(sub); await f.panel.mount(); await f.click('action', 'auth.logout');
    let plans = 0;
    f.setHandler(call => {
      if (call.url.endsWith('/prepare')) return Response.json({ ok: true, confirmationId: `plan-${++plans}`, expiresAt: new Date(Date.now() + 60000).toISOString(), review: { account: 'example', fields: [] } });
      if (call.url.endsWith('/confirm')) return Response.json({ ok: false, code, message: '请检查当前账号或素材。', ...extra }, { status });
    });
    await f.click('prepare'); f.approve(true); await f.click('confirm'); await f.click('confirm');
    assert.equal(f.requests.filter(call => call.url.endsWith('/confirm')).length, 1);
    assert.match(f.html('[data-dyc-result]'), canPrepare ? /本次操作未执行/ : /结果待核实/);
    await f.click('prepare'); assert.equal(plans, canPrepare ? 2 : 1);
  });
});

test('profile uses a compact account summary while ancillary fields and avatar variants remain folded', () => {
  const data = { UserInfo: {
    Nickname: '示例账号', UniqueId: 'public-handle', Signature: '这是简介', FollowingCount: '12', FollowerCount: '9007199254740993123', AwemeCount: '2', TotalFavorited: '35',
    Gender: '0', BirthdayHideLevel: '3', FollowStatus: '1',
    AvatarThumb: { UrlList: ['https://p3.douyinpic.com/a.jpg', 'https://p9.douyinpic.com/a.jpg'] },
    AvatarMedium: { UrlList: ['https://p3.douyinpic.com/b.jpg', 'https://p9.douyinpic.com/b.jpg'] },
    AvatarLarger: { UrlList: ['https://p3.douyinpic.com/c.jpg'] },
  } };
  const markup = douyinConsoleResultMarkup(receipt('success', { action: 'user.profile', data }));
  const cards = markup.split('<details class="dy-console-details" data-dyc-technical>')[0];
  for (const text of ['示例账号', 'public-handle', '这是简介', '关注', '粉丝', '作品', '获赞', '9007199254740993123']) assert.ok(cards.includes(text));
  assert.doesNotMatch(cards, /Gender|BirthdayHideLevel|FollowStatus|AvatarThumb|AvatarMedium|UrlList|<img/);
  assert.equal((cards.match(/<a /g) || []).length, 1);
  assert.match(markup, /BirthdayHideLevel/); assert.match(markup, /脱敏技术响应/);
  const lowerCase = douyinConsoleResultMarkup(receipt('success', { action: 'user.profile', data: { UserInfo: { Nickname: '示例', AvatarThumb: { url_list: ['https://p3.douyinpic.com/lower.jpg'] } } } })).split('<details class="dy-console-details" data-dyc-technical>')[0];
  assert.match(lowerCase, /href="https:\/\/p3\.douyinpic\.com\/lower\.jpg"/); assert.doesNotMatch(lowerCase, /<img/);
});

test('works show readable summaries, exact copyable IDs/cursors and real pagination without media payloads', () => {
  const item = { BaseInfo: { Id: '9223372036854775801', CreateTime: '1796371200', ItemTitle: '', Desc: '作品正文' }, ShareInfo: { Url: 'https://www.iesdouyin.com/share/video/9223372036854775801/' }, StatisticsInfo: { DiggCountI64: '9007199254740997', CommentCountI64: '0', ShareCountI64: '2' }, VideoInfo: { Cover: { UrlList: ['https://p3.douyinpic.com/large.jpg'] }, ExtraMediaPayload: 'do-not-expand' } };
  const markup = douyinConsoleResultMarkup(receipt('success', { action: 'video.list', data: { AwemeList: [{ ItemInfo: item }], Cursor: '9007199254740993', HasMore: true, FilterReason: { 'private-filtered-id': 'blocked' } } }));
  const cards = markup.split('<details class="dy-console-details" data-dyc-technical>')[0];
  assert.match(cards, /作品正文/); assert.match(cards, /2026/); assert.match(cards, /还有下一页/); assert.match(cards, /本页另有 1 条/);
  assert.match(cards, /data-copy-value="9223372036854775801"/); assert.match(cards, /data-copy-value="9007199254740993"/); assert.match(cards, /9007199254740997/);
  assert.match(cards, /查看抖音作品/); assert.doesNotMatch(cards, /UrlList|ExtraMediaPayload|do-not-expand|private-filtered-id|<img/);
  const single = douyinConsoleResultMarkup(receipt('success', { action: 'video.get', data: { ItemInfo: item } })).split('<details class="dy-console-details" data-dyc-technical>')[0];
  assert.match(single, /作品正文/); assert.doesNotMatch(single, /分页游标|还有下一页/);
});

test('unknown deeply nested results are collapsed at their own parent instead of rendering open JSON', () => {
  const markup = douyinConsoleResultMarkup(receipt('success', { data: { outer: { middle: { deep: { hiddenNestedValue: 'nested-payload' } } } } }));
  assert.match(markup, /<details class="dy-console-details"><summary>查看详细数据<\/summary><pre class="dy-console-technical">/);
  const nested = markup.split('<details class="dy-console-details"><summary>查看详细数据</summary>')[1].split('</details>')[0];
  assert.match(nested, /hiddenNestedValue/); assert.doesNotMatch(nested, /&quot;outer&quot;|&quot;middle&quot;/);
});

test('local search matches names, descriptions and parameters while operation filters distinguish uploads and account settings', () => {
  const items = [
    { id: 'video.read', category: 'video', label: '作品查询', description: '返回作品信息', fields: [{ label: '作品编号' }] },
    { id: 'search.vision', category: 'search', label: '图片搜索', transmitsFile: true },
    { id: 'comment.create', category: 'comment', label: '发表评论', write: true },
    { id: 'auth.login', category: 'user', label: '扫码授权', existingPanel: true },
  ];
  assert.deepEqual(filterDouyinConsoleActions(items, { query: '  VIDEO 编号 ' }).map(x => x.id), ['video.read']);
  assert.deepEqual(filterDouyinConsoleActions(items, { query: '返回' }).map(x => x.id), ['video.read']);
  assert.deepEqual(filterDouyinConsoleActions(items, { mode: 'read' }).map(x => x.id), ['video.read']);
  assert.deepEqual(filterDouyinConsoleActions(items, { mode: 'confirm' }).map(x => x.id), ['search.vision', 'comment.create']);
  assert.deepEqual(filterDouyinConsoleActions(items, { mode: 'confirm', category: 'comment' }).map(x => x.id), ['comment.create']);
});

test('search and filters keep the active draft and preview intact without fetching or selecting another operation', async t => {
  const f = fixture(t); await f.panel.mount(); await f.click('action', 'comment.create');
  f.input('videoId', '123'); f.input('text', '保留输入内容');
  f.setHandler(call => call.url.endsWith('/prepare') ? Response.json({ ok: true, confirmationId: 'retained-preview', expiresAt: new Date(Date.now() + 60000).toISOString(), review: { account: '示例账号', fields: [{ label: '正文', value: '保留输入内容' }] } }) : undefined);
  await f.click('prepare');
  const editor = f.html('[data-dyc-editor]'), review = f.html('[data-dyc-review]'), before = f.requests.length;
  f.search('图片'); await f.click('mode', 'confirm');
  assert.match(f.html('[data-dyc-actions]'), /data-id="search.vision"/);
  assert.equal(f.html('[data-dyc-editor]'), editor); assert.equal(f.html('[data-dyc-review]'), review);
  f.search('<script>no-match</script>');
  assert.match(f.html('[data-dyc-actions]'), /没有匹配的功能/); assert.doesNotMatch(f.panel.render(), /<script>/);
  await f.click('clear-filters');
  assert.equal(f.elements.get('[data-dyc-search]').value, '');
  for (const item of DOUYIN_CLI_ACTIONS) assert.ok(f.html('[data-dyc-actions]').includes(`data-id="${item.id}"`));
  assert.equal(f.requests.length, before);
  await f.click('action', 'video.list'); await f.click('action', 'comment.create');
  assert.match(f.html('[data-dyc-editor]'), /保留输入内容/);
  assert.match(f.html('[data-dyc-review]'), /retained-preview|保留输入内容/);
});

test('recent entries reflect explicit openings only, remain bounded and survive remount with local filter state', async t => {
  const f = fixture(t); await f.panel.mount();
  assert.match(f.html('[data-dyc-shortcuts]'), /常用入口/); assert.doesNotMatch(f.html('[data-dyc-shortcuts]'), /最近打开/);
  assert.match(f.html('[data-dyc-editor]'), /选择一个功能开始/);
  const ids = DOUYIN_CLI_ACTIONS.slice(0, 6).map(x => x.id);
  for (const id of ids) await f.click('action', id);
  await f.click('action', ids[3]);
  const shortcuts = f.html('[data-dyc-shortcuts]');
  const recent = shortcuts.split('最近打开</span>')[1].split('</div>')[0];
  assert.equal((recent.match(/data-dyc="action"/g) || []).length, 5);
  assert.ok(recent.startsWith(`<button type="button" data-dyc="action" data-id="${ids[3]}"`));
  assert.doesNotMatch(recent, new RegExp(`data-id="${ids[0].replace(/\./g, '\\.')}"`));
  f.search('评论'); await f.click('mode', 'read');
  await f.panel.mount();
  assert.equal(f.elements.get('[data-dyc-search]').value, '评论');
  assert.match(f.html('[data-dyc-modes]'), /data-id="read" aria-pressed="true"/);
  assert.match(f.html('[data-dyc-shortcuts]'), /最近打开/);
  assert.ok(f.requests.every(call => call.url.endsWith('/catalog')));
});

test('catalog failure offers an explicit recovery without triggering any operation', async t => {
  const f = fixture(t); f.setHandler(() => Response.json({ ok: false, message: '本地服务暂不可用' }, { status: 503 }));
  await f.panel.mount();
  assert.match(f.html('[data-dyc-actions]'), /目录暂不可用/); assert.match(f.html('[data-dyc-actions]'), /重新加载目录/);
  assert.match(f.html('[data-dyc-recovery]'), /未执行任何功能操作/);
  f.setHandler(undefined); await f.click('catalog');
  assert.match(f.html('[data-dyc-actions]'), /data-id="video.list"/);
  assert.equal(f.elements.get('[data-dyc-error]').textContent, '');
  assert.deepEqual(f.requests.map(call => call.url), ['/api/douyin-console/catalog', '/api/douyin-console/catalog']);
});
