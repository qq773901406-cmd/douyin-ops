import { esc } from './workspace-ui.js';

const API = '/api/douyin-open';
const OFFICIAL_GUIDE = 'https://lf3-cdn-tos.draftstatic.com/obj/ies-hotsoon-draft/microapp/86028a46-aa98-44d8-96eb-7b6add11cbe9.html';
const imageDomains = ['douyinpic.com', 'douyincdn.com', 'byteimg.com', 'ibytedtos.com'];

export function safeDouyinOpenUrl(value, kind = 'link') {
  if (typeof value !== 'string' || value.length > 8192) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    if (kind === 'image' ? !imageDomains.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain)) : !['douyin.com', 'www.douyin.com', 'v.douyin.com', 'www.iesdouyin.com'].includes(url.hostname)) return null;
    return url.href;
  } catch { return null; }
}

function instant(value) {
  if (value === undefined || value === null || value === '') return NaN;
  if (typeof value === 'string' && /^\d{1,13}$/.test(value)) value = Number(value);
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
  return Date.parse(value);
}
const when = value => Number.isFinite(instant(value)) ? new Date(instant(value)).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '未提供';
const field = (label, value) => `<dt>${label}</dt><dd>${esc(value || '未提供')}</dd>`;
const image = (url, alt, size) => url ? `<img src="${esc(url)}" alt="${alt}" width="${size}" height="${size}" loading="lazy" referrerpolicy="no-referrer" style="object-fit:cover;border-radius:10px;flex-shrink:0">` : '';
const metricNames = [
  ['播放', ['views', 'playCount', 'play_count', 'plays']], ['点赞', ['likes', 'diggCount', 'digg_count']],
  ['评论', ['commentCount', 'comment_count', 'comments']], ['分享', ['shareCount', 'share_count', 'shares']],
];

export function douyinOpenVideoMarkup(video) {
  const url = safeDouyinOpenUrl(video.url), cover = safeDouyinOpenUrl(video.coverUrl, 'image');
  const metrics = metricNames.flatMap(([label, keys]) => {
    const value = keys.map(key => video.metrics?.[key]).find(item => item !== null && item !== undefined && item !== '');
    return value !== undefined && Number.isFinite(Number(value)) && Number(value) >= 0 ? [`${label} ${esc(value)}`] : [];
  });
  return `<article class="task-row" style="align-items:flex-start">${image(cover, '作品封面', 64)}<div style="min-width:0;flex:1"><b style="overflow-wrap:anywhere">${esc(video.title || '未命名作品')}</b><p class="form-hint">${esc(when(video.createdAt))}</p><p class="form-hint">${metrics.join(' · ') || '官方未返回互动数据'}</p>${url ? `<a class="text-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">在抖音查看作品 ↗</a>` : '<span class="form-hint">暂无可打开的作品链接</span>'}</div></article>`;
}

export function createDouyinOpenPanel({ notify = () => {} } = {}) {
  let mountedRoot, generation = 0, busy = false, snapshot, login = { status: 'idle' }, accepted = false;
  let error = '', notice = '', profile, profileCheckedAt, videos = [], videosLoaded = false, videosCheckedAt;
  let cursor, hasMore = false, lastPageFilteredCount = 0, paginationWarning = '', retryAt = 0, timer, qrError = false, authExpanded;
  const seenCursors = new Set(), controllers = new Set(), markupCache = new WeakMap();
  const root = () => document.getElementById('douyin-open-root');
  const current = () => mountedRoot && root() === mountedRoot;
  const expired = () => login.status === 'expired' || login.status === 'pending' && Number.isFinite(instant(login.expiresAt)) && instant(login.expiresAt) <= Date.now();
  const waitSeconds = () => Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
  const authorized = () => snapshot?.auth?.loggedIn === true && !snapshot.auth.tokenExpired && !snapshot.auth.reauthorizationRequired;
  const hasCredentials = auth => auth?.loggedIn === true || typeof auth?.openId === 'string' && auth.openId.length > 0;
  // The official CLI may renew an expired token for a business request. Missing
  // scopes for unrelated features must not block these two read operations.
  const canQuery = () => snapshot?.installed === true && hasCredentials(snapshot.auth) && login.status !== 'pending';
  const button = (action, label, enabled = true, green = false) => `<button type="button" class="button ${green ? 'button-green' : 'button-light'}" data-douyin-open="${action}" ${!enabled || busy ? 'disabled' : ''}>${label}</button>`;
  function write(selector, markup) {
    const el = mountedRoot?.querySelector(selector);
    if (el && markupCache.get(el) !== markup) { el.innerHTML = markup; markupCache.set(el, markup); }
  }
  function clearAccount() {
    profile = undefined; profileCheckedAt = undefined; videos = []; videosLoaded = false; videosCheckedAt = undefined;
    cursor = undefined; hasMore = false; lastPageFilteredCount = 0; seenCursors.clear(); paginationWarning = '';
  }
  function acceptLogin(value) {
    login = value || { status: 'idle' }; qrError = false;
    if (login.status === 'pending' || login.status === 'expired') authExpanded = true;
    const retry = Number(login.retryAfterSeconds);
    retryAt = Number.isFinite(retry) && retry > 0 ? Date.now() + retry * 1000 : 0;
  }
  function armClock() {
    clearTimeout(timer);
    if (current() && (login.status === 'pending' && !expired() || waitSeconds())) timer = setTimeout(() => { paint(); armClock(); }, 1000);
  }

  function authMarkup() {
    if (!snapshot) return `<div class="card-title"><h3>抖音官方账号接入</h3>${button('status', '刷新状态')}</div><p class="form-hint">${error ? '暂时无法读取授权状态，请刷新后重试。' : '正在检查官方 CLI 与授权状态…'}</p>`;
    const needsAuth = hasCredentials(snapshot.auth) && (snapshot.auth?.tokenExpired || snapshot.auth?.reauthorizationRequired);
    const status = !snapshot.installed ? 'CLI 尚未安装' : snapshot.auth?.tokenExpired ? '授权待续期' : needsAuth ? '授权需检查' : authorized() ? '账号已授权' : '尚未登录';
    let flow = '';
    if (expired()) flow = '<p class="notice orange">本次二维码已过期，请重新生成二维码并扫码。</p>';
    else if (login.status === 'pending') {
      flow = `<div style="display:flex;align-items:center;gap:18px;flex-wrap:wrap;margin:16px 0">${login.qrAvailable && !qrError ? `<img src="${API}/auth/qr" data-douyin-open-qr alt="请用抖音扫描登录二维码" width="216" height="216" referrerpolicy="no-referrer" style="max-width:100%;height:auto;border:1px solid var(--line);border-radius:10px">` : `<div class="notice orange">${qrError ? '二维码图片加载失败，请刷新图片。' : '二维码暂不可用，请刷新状态后查看。'}</div>`}<div><p>使用抖音扫码，并在手机上确认授权。</p><p class="form-hint">有效期至 ${esc(when(login.expiresAt))}（北京时间）</p><p class="form-hint">确认授权后，手动点击下方按钮完成登录。</p><div class="form-actions">${button('complete', '我已扫码，完成登录', !waitSeconds(), true)}${qrError ? button('qr-refresh', '刷新二维码图片') : ''}</div><p class="form-hint" data-douyin-open-retry></p></div></div>`;
    } else if (login.status === 'success') flow = '<p class="notice green">扫码授权已完成，可以读取账号资料和最近作品。</p>';
    return `<div class="dy-open-account-bar"><div><div class="dy-open-account-title"><h3>抖音账号</h3><span class="pill ${authorized() ? 'green' : 'orange'}">${status}</span></div><p class="form-hint">${snapshot.installed ? `官方 CLI ${esc(snapshot.version || '')}` : '请先完成本机官方 CLI 安装，再刷新状态。'}${authorized() ? ` · 授权有效期 ${esc(when(snapshot.auth.expiresAt))}` : ''}</p></div>${button('status', '刷新状态')}</div>
      ${needsAuth ? '<p class="notice orange">当前授权需要续期或补充权限。可先尝试查询；如果官方提示需要重新授权，再扫码处理。</p>' : ''}
      <details class="dy-open-auth-details" data-douyin-open-auth-details ${authExpanded ?? !authorized() ? 'open' : ''}><summary>${authorized() ? '管理扫码授权' : '连接抖音账号'}<span>官方权限与扫码登录</span></summary><div class="dy-open-auth-content">
      <p class="form-hint">扫码前请阅读 <a href="${OFFICIAL_GUIDE}" target="_blank" rel="noopener noreferrer">抖音开放平台官方使用说明 ↗</a>。官方 CLI 默认授权包含账号与作品查询、视频发布、评论写入及 AI 分身能力。</p>
      <label class="check-row"><input type="checkbox" data-douyin-open-consent ${accepted ? 'checked' : ''} ${busy ? 'disabled' : ''}><span>我已了解并同意上述官方默认权限。账号接入区提供资料和作品查询；投稿等操作需在对应功能中单独确认。</span></label>
      <div class="form-actions">${button('begin', expired() ? '重新生成二维码' : authorized() ? '重新扫码授权' : '生成登录二维码', snapshot.installed && accepted && (login.status !== 'pending' || expired()), true)}</div>${flow}</div></details>`;
  }
  function profileMarkup() {
    const avatar = safeDouyinOpenUrl(profile?.avatarUrl, 'image');
    return `<div class="card-title"><h3>当前账号资料</h3>${button('profile', profile ? '刷新资料' : '读取账号资料', canQuery())}</div>${profile ? `<div class="dy-open-profile">${image(avatar, '抖音账号头像', 48)}<div><b>${esc(profile.nickname || '未提供昵称')}</b><p>${esc(profile.signature || '未填写简介')}</p></div></div><dl class="system-details">${field('抖音号', profile.displayId)}</dl><p class="form-hint">查询时间 ${esc(when(profileCheckedAt))}</p>` : `<div class="dy-open-empty"><b>${canQuery() ? '尚未读取账号资料' : '授权后查看账号资料'}</b><p>昵称、抖音号与简介将在手动读取后显示。</p></div>`}`;
  }
  function videosMarkup() {
    return `<div class="card-title"><h3>最近作品${videosLoaded ? ` · ${videos.length} 条` : ''}</h3>${button('videos', videosLoaded ? '重新读取最近作品' : '读取最近作品', canQuery())}</div>${videosLoaded ? videos.length ? `<div class="task-list">${videos.map(douyinOpenVideoMarkup).join('')}</div>` : '<div class="dy-open-empty"><b>本次没有可展示的作品</b><p>官方未返回授权范围内的作品，可稍后手动重新读取。</p></div>' : '<div class="dy-open-empty"><b>按需查看最近作品</b><p>每次最多读取 10 条，下一页由你手动加载。</p></div>'}
      ${videosLoaded ? `<p class="form-hint">仅展示当前授权可查询的作品。查询时间 ${esc(when(videosCheckedAt))}${!hasMore && !paginationWarning ? ' · 平台未提供下一页' : ''}</p>` : ''}${lastPageFilteredCount ? `<p class="notice orange">本次返回页有 ${lastPageFilteredCount} 条作品受平台权限或隐私限制，未返回详情。</p>` : ''}${paginationWarning ? `<p class="notice orange">${esc(paginationWarning)}</p>` : ''}${hasMore ? `<div class="form-actions">${button('next', '加载下一页', canQuery())}</div>` : ''}`;
  }
  function paint() {
    if (!current()) return;
    write('[data-douyin-open-auth]', authMarkup());
    write('[data-douyin-open-profile]', profileMarkup());
    write('[data-douyin-open-videos]', videosMarkup());
    const retry = mountedRoot.querySelector('[data-douyin-open-retry]');
    if (retry) retry.textContent = waitSeconds() ? `请等待 ${waitSeconds()} 秒后再次确认。` : '';
    mountedRoot.querySelector('[data-douyin-open-error]').textContent = error;
    mountedRoot.querySelector('[data-douyin-open-notice]').textContent = busy ? '正在处理，请稍候…' : notice;
  }

  async function api(route, body, expectedGeneration) {
    const controller = new AbortController(); controllers.add(controller);
    try {
      const response = await fetch(API + route, {
        method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(route.startsWith('/auth/') ? 100000 : 45000)]),
        ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      });
      let data; try { data = await response.json(); } catch { throw new Error('服务返回了无法读取的响应，请刷新状态后重试。'); }
      if (expectedGeneration !== generation || !current()) throw Object.assign(new Error('视图已关闭'), { name: 'AbortError' });
      if (!response.ok || data.ok === false) throw Object.assign(new Error(data.message || '查询未完成，请稍后重试。'), { status: response.status, retryAfterSeconds: data.retryAfterSeconds });
      return data;
    } finally { controllers.delete(controller); }
  }
  async function readStatus(version) {
    const next = await api('/status', undefined, version);
    if (snapshot?.auth?.openId !== next.auth?.openId || !hasCredentials(next.auth)) clearAccount();
    snapshot = next; acceptLogin(next.login);
  }
  async function readVideos(version, nextPage) {
    const requestedCursor = nextPage ? cursor : undefined;
    const result = await api('/videos', { count: 10, ...(nextPage ? { maxTime: requestedCursor } : {}) }, version);
    if (!Array.isArray(result.videos)) throw new Error('作品响应不完整，请重新查询。');
    if (!nextPage) { videos = []; seenCursors.clear(); }
    const byId = new Map(videos.map(video => [video.id, video]));
    for (const video of result.videos) if (typeof video.id === 'string' && video.id) byId.set(video.id, video);
    videos = [...byId.values()]; videosLoaded = true; videosCheckedAt = result.checkedAt;
    lastPageFilteredCount = Number.isSafeInteger(result.filteredCount) && result.filteredCount >= 0 ? result.filteredCount : 0;
    if (requestedCursor) seenCursors.add(requestedCursor);
    cursor = typeof result.cursor === 'string' && result.cursor ? result.cursor : undefined;
    hasMore = result.hasMore === true && !!cursor && !seenCursors.has(cursor);
    paginationWarning = result.hasMore === true && !hasMore ? '平台未提供新的分页位置，已停止翻页。可重新读取最近作品。' : '';
  }

  async function handleClick(event) {
    const control = event.target.closest('[data-douyin-open]');
    if (!control || !current() || !mountedRoot.contains(control)) return false;
    const action = control.dataset.douyinOpen;
    if (busy || control.disabled) return true;
    if (action === 'qr-refresh') { qrError = false; paint(); return true; }
    const version = generation; busy = true; error = ''; notice = ''; paint();
    try {
      if (action === 'status') await readStatus(version);
      else if (action === 'begin') {
        if (!accepted) throw new Error('请先勾选同意官方默认权限，再生成二维码。');
        if (!snapshot?.installed) throw new Error('请先安装官方 CLI。');
        if (login.status === 'pending' && !expired()) throw new Error('当前二维码仍有效，请扫码后手动完成登录。');
        const result = await api('/auth/begin', { acceptDefaultPermissions: true }, version);
        clearAccount(); acceptLogin(result);
        if (result.status === 'success') await readStatus(version);
      } else if (action === 'complete') {
        if (login.status !== 'pending' || expired()) throw new Error('请先生成有效二维码并扫码。');
        if (waitSeconds()) throw new Error(`请等待 ${waitSeconds()} 秒后再次确认。`);
        const result = await api('/auth/complete', {}, version); acceptLogin(result);
        if (result.status === 'success') { await readStatus(version); notify('抖音账号授权已完成'); }
        else if (result.status === 'pending') notice = '尚未完成授权。请在抖音内确认，再手动点击“我已扫码，完成登录”。';
        else if (result.status === 'expired') notice = '二维码已过期，请重新生成。';
      } else if (action === 'profile') {
        if (!canQuery()) throw new Error('请先完成有效授权。');
        const result = await api('/profile', {}, version); profile = result.profile; profileCheckedAt = result.checkedAt;
      } else if (action === 'videos' || action === 'next') {
        if (!canQuery()) throw new Error('请先完成有效授权。');
        if (action === 'next' && !hasMore) throw new Error('当前没有可读取的下一页。');
        await readVideos(version, action === 'next');
      }
    } catch (e) {
      if (version !== generation || e.name === 'AbortError') return true;
      error = e.name === 'TimeoutError' ? '请求超时，请先刷新状态确认结果，再决定是否重试。' : e.message;
      if (Number.isFinite(Number(e.retryAfterSeconds)) && Number(e.retryAfterSeconds) > 0) retryAt = Date.now() + Number(e.retryAfterSeconds) * 1000;
    } finally { if (version === generation) { busy = false; paint(); armClock(); } }
    return true;
  }
  function onChange(event) {
    if (event.target.matches('[data-douyin-open-consent]')) { accepted = event.target.checked === true; paint(); }
  }
  function onImageError(event) {
    if (event.target.matches('[data-douyin-open-qr]')) { qrError = true; paint(); }
  }
  function onToggle(event) { if (event.target.matches('[data-douyin-open-auth-details]') && mountedRoot?.contains(event.target)) authExpanded = event.target.open; }
  function unmount() {
    generation++; clearTimeout(timer);
    for (const controller of controllers) controller.abort(); controllers.clear();
    mountedRoot?.removeEventListener('change', onChange); mountedRoot?.removeEventListener('error', onImageError, true);
    mountedRoot?.removeEventListener('toggle', onToggle, true);
    mountedRoot = undefined; busy = false; snapshot = undefined; login = { status: 'idle' }; accepted = false; retryAt = 0;
    error = ''; notice = ''; authExpanded = undefined; clearAccount();
  }
  return {
    render() { return `<section id="douyin-open-root" aria-label="抖音官方账号与作品"><section class="card" data-douyin-open-auth><h3>抖音账号</h3><p class="form-hint">正在读取授权状态…</p></section><p class="form-error" role="alert" data-douyin-open-error></p><p class="form-hint" role="status" aria-live="polite" data-douyin-open-notice></p><details class="dy-open-data"><summary>账号资料与最近作品<span>按需读取，不自动查询</span></summary><div class="dy-open-data-grid"><section class="card" data-douyin-open-profile></section><section class="card" data-douyin-open-videos></section></div></details></section>`; },
    async mount() {
      unmount(); mountedRoot = root(); if (!mountedRoot) return;
      mountedRoot.addEventListener('change', onChange); mountedRoot.addEventListener('error', onImageError, true);
      mountedRoot.addEventListener('toggle', onToggle, true);
      const version = generation; busy = true; paint();
      try { await readStatus(version); }
      catch (e) { if (version === generation && e.name !== 'AbortError') error = e.message; }
      finally { if (version === generation) { busy = false; paint(); armClock(); } }
    },
    unmount, handleClick,
  };
}
