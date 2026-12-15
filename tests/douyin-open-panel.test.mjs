import test from 'node:test';
import assert from 'node:assert/strict';
import { createDouyinOpenPanel, safeDouyinOpenUrl, douyinOpenVideoMarkup } from '../public/douyin-open-panel.js';

const state = (loggedIn = false) => ({ installed: true, version: '1.0', busy: false, auth: { loggedIn, openId: loggedIn ? 'account-one' : null, tokenExpired: false, reauthorizationRequired: false }, login: { status: 'idle' } });
const pending = (retryAfterSeconds = 0) => ({ status: 'pending', expiresAt: new Date(Date.now() + 60000).toISOString(), qrAvailable: true, retryAfterSeconds });

function fixture(t) {
  const previous = { document: globalThis.document, fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const elements = new Map(), listeners = new Map(), requests = [], notifications = [], timers = new Map();
  let snapshot = state(), handler, nextTimer = 1, present = true;
  const root = {
    querySelector(selector) { if (!elements.has(selector)) elements.set(selector, { innerHTML: '', textContent: '' }); return elements.get(selector); },
    addEventListener(name, callback) { listeners.set(name, callback); }, removeEventListener(name) { listeners.delete(name); },
    contains: control => control.inRoot === true,
  };
  globalThis.document = { getElementById: id => id === 'douyin-open-root' && present ? root : null };
  globalThis.setTimeout = callback => { const id = nextTimer++; timers.set(id, callback); return id; };
  globalThis.clearTimeout = id => timers.delete(id);
  globalThis.fetch = async (url, options) => {
    const call = { url, options, body: options.body ? JSON.parse(options.body) : undefined }; requests.push(call);
    const result = handler ? await handler(call) : undefined;
    return result || Response.json({ ok: true, ...snapshot });
  };
  const panel = createDouyinOpenPanel({ notify: value => notifications.push(value) });
  t.after(() => { panel.unmount(); Object.assign(globalThis, previous); });
  return {
    panel, requests, notifications, elements, timers, setState(value) { snapshot = value; }, setHandler(value) { handler = value; },
    click(action) { return panel.handleClick({ target: { closest: () => ({ inRoot: true, dataset: { douyinOpen: action } }) } }); },
    consent(value) { listeners.get('change')({ target: { matches: selector => selector === '[data-douyin-open-consent]', checked: value } }); },
    toggleAuth(open) { listeners.get('toggle')({ target: { matches: selector => selector === '[data-douyin-open-auth-details]', inRoot: true, open } }); },
    detach() { present = false; panel.unmount(); },
  };
}

test('only approved HTTPS Douyin links and image hosts are rendered', () => {
  assert.equal(safeDouyinOpenUrl('https://www.douyin.com/video/123'), 'https://www.douyin.com/video/123');
  assert.equal(safeDouyinOpenUrl('https://www.iesdouyin.com/share/video/123'), 'https://www.iesdouyin.com/share/video/123');
  for (const url of ['http://www.iesdouyin.com/share/video/123', 'https://www.iesdouyin.com.evil.test/123', 'https://other.iesdouyin.com/123', 'https://user:pass@www.iesdouyin.com/123']) assert.equal(safeDouyinOpenUrl(url), null);
  assert.equal(safeDouyinOpenUrl('https://p3.douyinpic.com/avatar.png', 'image'), 'https://p3.douyinpic.com/avatar.png');
  for (const url of ['javascript:alert(1)', 'data:text/html,hello', 'http://www.douyin.com/video/1', 'https://douyin.com.evil.test/video/1', 'https://user:pass@www.douyin.com/video/1', 'https://localhost/avatar', 'https://www.douyin.com:8443/video/1', 'https://unknown.douyin.com/video/1']) assert.equal(safeDouyinOpenUrl(url), null);
  for (const url of ['https://evil.test/x.png', 'https://douyinpic.com.evil.test/x', 'file:///secret', 'data:image/svg+xml,hi']) assert.equal(safeDouyinOpenUrl(url, 'image'), null);
  const markup = douyinOpenVideoMarkup({ title: '<img src=x onerror=alert(1)>', url: 'javascript:alert(1)', coverUrl: 'https://evil.test/tracker', metrics: { views: '9007199254740993123', likes: null } });
  assert.match(markup, /&lt;img/); assert.doesNotMatch(markup, /<img|javascript:|evil\.test/); assert.match(markup, /9007199254740993123/); assert.doesNotMatch(markup, /点赞 0/);
});

test('QR generation requires explicit default-permission consent and login completion stays manual', async t => {
  const f = fixture(t);
  f.setState({ ...state(), auth: { ...state().auth, credentialStatus: 'missing', reauthorizationRequired: true } });
  await f.panel.mount();
  const auth = () => f.elements.get('[data-douyin-open-auth]').innerHTML;
  assert.match(auth(), /尚未登录/); assert.doesNotMatch(auth(), /可先尝试查询/);
  assert.match(auth(), /microapp\/86028a46-aa98-44d8-96eb-7b6add11cbe9\.html/);
  assert.match(auth(), /视频发布、评论写入及 AI 分身/);
  assert.match(auth(), /data-douyin-open="begin"[^>]+disabled/);
  await f.click('begin'); assert.equal(f.requests.length, 1);
  f.consent(true);
  const login = pending();
  f.setHandler(call => call.url.endsWith('/auth/begin') ? Response.json({ ok: true, ...login }) : call.url.endsWith('/auth/complete') ? Response.json({ ok: true, ...pending(20) }) : undefined);
  await f.click('begin');
  assert.deepEqual(f.requests.at(-1).body, { acceptDefaultPermissions: true });
  assert.match(auth(), /src="\/api\/douyin-open\/auth\/qr"/); assert.doesNotMatch(auth(), /auth\/qr\?/);
  for (const callback of [...f.timers.values()]) callback();
  assert.equal(f.requests.filter(call => call.url.endsWith('/auth/complete')).length, 0);
  await f.click('complete'); assert.equal(f.requests.filter(call => call.url.endsWith('/auth/complete')).length, 1);
  assert.match(f.elements.get('[data-douyin-open-notice]').textContent, /尚未完成授权/);
  await f.click('complete'); assert.equal(f.requests.filter(call => call.url.endsWith('/auth/complete')).length, 1);
  assert.match(auth(), /data-douyin-open="complete"[^>]+disabled/);
});

test('expired QR is hidden and stale completion cannot run', async t => {
  const f = fixture(t); f.setState({ ...state(), login: { ...pending(), expiresAt: '2000-01-01T00:00:00Z' } });
  await f.panel.mount();
  const markup = f.elements.get('[data-douyin-open-auth]').innerHTML;
  assert.match(markup, /二维码已过期/); assert.doesNotMatch(markup, /data-douyin-open-qr/);
  await f.click('complete'); assert.equal(f.requests.length, 1);
});

test('profile and video requests are manual, paginate with intact cursors, and stop repeated cursors', async t => {
  const f = fixture(t); f.setState(state(true)); await f.panel.mount();
  assert.deepEqual(f.requests.map(call => call.url), ['/api/douyin-open/status']);
  const cursor = '9007199254740993123';
  f.setHandler(call => {
    if (call.url.endsWith('/profile')) return Response.json({ ok: true, profile: { nickname: '<script>bad</script>', signature: '<b>intro</b>', avatarUrl: 'javascript:bad', displayId: 'public-handle', id: 'internal-account-one', openId: 'internal-open-id' } });
    if (call.url.endsWith('/videos')) return Response.json({ ok: true, videos: [{ id: call.body.maxTime ? 'v2' : 'v1', title: '作品', metrics: { views: '12' } }], hasMore: true, cursor, checkedAt: '2026-12-04T02:00:00Z' });
  });
  await f.click('profile');
  const profile = f.elements.get('[data-douyin-open-profile]').innerHTML;
  assert.match(profile, /&lt;script&gt;/); assert.doesNotMatch(profile, /javascript:|<script>/);
  assert.match(profile, /抖音号<\/dt><dd>public-handle/); assert.doesNotMatch(profile, /internal-account-one|internal-open-id/);
  await f.click('videos'); assert.deepEqual(f.requests.at(-1).body, { count: 10 });
  assert.equal(f.requests.filter(call => call.url.endsWith('/videos')).length, 1);
  await f.click('next'); assert.deepEqual(f.requests.at(-1).body, { count: 10, maxTime: cursor });
  const videos = f.elements.get('[data-douyin-open-videos]').innerHTML;
  assert.match(videos, /2 条/); assert.match(videos, /已停止翻页/); assert.doesNotMatch(videos, /data-douyin-open="next"/);
  await f.click('next'); assert.equal(f.requests.filter(call => call.url.endsWith('/videos')).length, 2);
  f.setState({ ...state(true), auth: { ...state(true).auth, openId: 'another-account' } }); await f.click('status');
  assert.doesNotMatch(f.elements.get('[data-douyin-open-profile]').innerHTML, /&lt;script&gt;/);
  assert.doesNotMatch(f.elements.get('[data-douyin-open-videos]').innerHTML, /2 条/);
});

test('status failure remains recoverable and a detached view ignores in-flight results', async t => {
  const f = fixture(t); f.setHandler(() => Response.json({ ok: false, message: '服务暂不可用' }, { status: 503 }));
  await f.panel.mount();
  assert.match(f.elements.get('[data-douyin-open-auth]').innerHTML, /暂时无法读取/);
  assert.match(f.elements.get('[data-douyin-open-auth]').innerHTML, /data-douyin-open="status"/);
  let release;
  f.setHandler(() => new Promise(resolve => { release = resolve; }));
  const pendingRequest = f.click('status');
  const before = f.elements.get('[data-douyin-open-auth]').innerHTML;
  f.detach(); release(Response.json({ ok: true, ...state(true) })); await pendingRequest;
  assert.equal(f.elements.get('[data-douyin-open-auth]').innerHTML, before);
  assert.equal(f.notifications.length, 0); assert.equal(f.timers.size, 0);
});

test('expired stored credentials may attempt CLI renewal and numeric timestamp strings display correctly', async t => {
  const f = fixture(t);
  f.setState({ ...state(true), auth: { ...state(true).auth, loggedIn: false, tokenExpired: true, reauthorizationRequired: true, credentialStatus: 'expired', missingScopes: ['unrelated-write-scope'] } });
  await f.panel.mount();
  assert.doesNotMatch(f.elements.get('[data-douyin-open-profile]').innerHTML, /data-douyin-open="profile"[^>]+disabled/);
  f.setHandler(call => call.url.endsWith('/profile') ? Response.json({ ok: true, profile: { nickname: '续期后资料' } }) : undefined);
  await f.click('profile'); assert.equal(f.requests.at(-1).url, '/api/douyin-open/profile');
  const markup = douyinOpenVideoMarkup({ createdAt: '1730000000', metrics: {} });
  assert.match(markup, /2024/); assert.doesNotMatch(markup, /时间未提供/);
});

test('filtered videos are described per returned page without claiming a complete history', async t => {
  const f = fixture(t); f.setState(state(true)); await f.panel.mount();
  f.setHandler(call => call.url.endsWith('/videos') ? Response.json({
    ok: true, videos: [{ id: call.body.maxTime ? 'v2' : 'v1', title: '可查询作品', url: 'https://www.iesdouyin.com/share/video/123' }],
    hasMore: !call.body.maxTime, cursor: call.body.maxTime ? '' : '123', filteredCount: call.body.maxTime ? 1 : 2,
  }) : undefined);
  await f.click('videos');
  assert.match(f.elements.get('[data-douyin-open-videos]').innerHTML, /本次返回页有 2 条作品/);
  await f.click('next');
  const markup = f.elements.get('[data-douyin-open-videos]').innerHTML;
  assert.match(markup, /本次返回页有 1 条作品受平台权限或隐私限制/);
  assert.doesNotMatch(markup, /本次返回页有 3 条|已读到末页|全部历史/);
  assert.match(markup, /仅展示当前授权可查询的作品/); assert.match(markup, /平台未提供下一页/);
  assert.match(markup, /href="https:\/\/www\.iesdouyin\.com\/share\/video\/123"/);
  assert.equal(f.requests.filter(call => call.url.endsWith('/videos')).length, 2);
});

test('authorized account settings start compact and manual expansion survives repaint without reading profile or works', async t => {
  const f = fixture(t); f.setState(state(true)); await f.panel.mount();
  const auth = () => f.elements.get('[data-douyin-open-auth]').innerHTML;
  assert.match(auth(), /data-douyin-open-auth-details ><summary>管理扫码授权/);
  assert.doesNotMatch(f.panel.render(), /class="dy-open-data" open/);
  assert.match(f.panel.render(), /按需读取，不自动查询/);
  f.toggleAuth(true); f.consent(true);
  assert.match(auth(), /data-douyin-open-auth-details open/);
  assert.match(auth(), /data-douyin-open-consent checked/);
  f.toggleAuth(false); await f.click('status');
  assert.doesNotMatch(auth(), /data-douyin-open-auth-details open/);
  assert.ok(f.requests.every(call => call.url.endsWith('/status')));
});

test('unconnected and pending accounts expand the required login instructions', async t => {
  const f = fixture(t); await f.panel.mount();
  const auth = () => f.elements.get('[data-douyin-open-auth]').innerHTML;
  assert.match(auth(), /data-douyin-open-auth-details open/);
  assert.match(auth(), /连接抖音账号/);
  assert.match(f.elements.get('[data-douyin-open-profile]').innerHTML, /授权后查看账号资料/);
  f.toggleAuth(false); f.setState({ ...state(), login: pending() }); await f.click('status');
  assert.match(auth(), /data-douyin-open-auth-details open/);
  assert.match(auth(), /我已扫码，完成登录/);
  assert.equal(f.requests.filter(call => call.url.endsWith('/auth/complete')).length, 0);
});
