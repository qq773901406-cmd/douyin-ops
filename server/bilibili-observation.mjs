import { bilibiliWorkURL } from '../lib/bilibili-work-url.mjs';
import { parseZonedTime } from '../workbuddy/connector/lib/task-time.mjs';
import { isDeepStrictEqual } from 'node:util';

export const managementURL = 'https://member.bilibili.com/platform/upload-manager/article';
export const failure = message => Object.assign(new Error(message), { code: 'requires_action', status: 400 });
const normalized = text => typeof text === 'string' ? text.trim().normalize('NFC').replace(/\s+/gu, ' ') : '';
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const metricKeys = ['plays', 'danmaku', 'likes', 'coins', 'saves', 'shares', 'mComments'];
export function onManagementPage(url) {
  return url?.origin === 'https://member.bilibili.com' && !url.username && !url.password
    && url.pathname.replace(/\/$/, '') === '/platform/upload-manager/article';
}

// Serialized into BrowserSkill evaluate. Check the destination before reading
// any DOM and keep unrelated captions, account names and links off the wire.
export function readBilibiliDOM(bvid) {
  const page = new URL(location.href);
  if (['passport.bilibili.com', 'account.bilibili.com'].includes(page.hostname)) return { needsHuman: true };
  const url = page.href;
  const work = page.origin === 'https://www.bilibili.com' && page.pathname.replace(/\/$/, '') === '/video/' + bvid;
  const manager = page.origin === 'https://member.bilibili.com' && page.pathname.replace(/\/$/, '') === '/platform/upload-manager/article';
  const query = page.searchParams.getAll('bvid');
  if (page.username || page.password || !(work || manager) || query.length > 1 || query.length && query[0] !== bvid)
    return { url: '' };
  const visible = el => !!el?.getClientRects().length && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
  const text = el => String(el?.innerText || el?.textContent || '').trim();
  const elements = selector => [...document.querySelectorAll(selector)].filter(visible);
  const dialogs = elements('[role="dialog"],dialog,[class*="captcha"],[id*="captcha"],[class*="login-panel"]');
  if (dialogs.some(el => /登录|验证码|滑块|安全验证|扫码/.test(text(el)) ||
    el.matches('[class*="captcha"],[id*="captcha"],[class*="login-panel"]'))) return { needsHuman: true };
  const links = elements('a[href]');
  if (manager) {
    function id(anchor) {
      let link;
      try { link = new URL(anchor.href); } catch { return; }
      if (link.username || link.password) return;
      const values = link.searchParams.getAll('bvid');
      if (values.length > 1) return;
      if (link.origin === 'https://member.bilibili.com') return /^(BV[A-Za-z0-9]{10})$/.test(values[0]) ? values[0] : undefined;
      const video = link.origin === 'https://www.bilibili.com' && link.pathname.match(/^\/video\/(BV[A-Za-z0-9]{10})\/?$/)?.[1];
      if (video && (!values.length || values[0] === video)) return video;
    }
    const cards = [], seen = new Set();
    for (const link of links.filter(a => id(a) === bvid)) {
      let node = link.parentElement;
      for (let n = 0; n < 5 && node; n++, node = node.parentElement) {
        if (seen.has(node)) break;
        const value = text(node);
        if (value.length > 3500) break;
        if (!/已发布|审核中|审核不通过|审核未通过|稿件审核|进行中/.test(value)) continue;
        const ids = new Set([...node.querySelectorAll('a[href]')].filter(visible).map(id).filter(Boolean));
        if (ids.size !== 1 || !ids.has(bvid)) break;
        seen.add(node);
        cards.push({ text: value, link: link.href });
        break;
      }
    }
    return { url, cards };
  }
  const authors = links.filter(a => /^https:\/\/space\.bilibili\.com\/[1-9]\d*\/?(?:[?#]|$)/.test(a.href) &&
    (a.matches('.up-name,[class*="up-name"]') || a.closest('[class*="up-info"],[class*="upinfo"],[class*="video-owner"]')))
    .map(a => ({ uid: new URL(a.href).pathname.match(/\d+/)?.[0], name: text(a) }));
  const titles = elements('h1').map(text).filter(Boolean);
  const metrics = {};
  for (const [label, selector] of Object.entries({
    plays: '.view-text,.video-view .view-text', danmaku: '.dm-text', likes: '.video-like .video-like-info,.video-like-info',
    coins: '.video-coin .video-coin-info,.video-coin-info', saves: '.video-fav .video-fav-info,.video-fav-info',
    shares: '.video-share .video-share-info,.video-share-info', mComments: '.reply-header .total-reply,.reply-header .total-reply-count'
  })) {
    const values = [...new Set(elements(selector).map(text).filter(Boolean))];
    if (values.length === 1 && values[0].length <= 80) metrics[label] = values[0];
  }
  const unavailable = elements('[class*="error"],[class*="not-found"],[class*="video-error"],[class*="notice"],[class*="tip"]')
    .map(text).some(t => t.length < 1000 && /不存在|审核中|失效|删除|无法观看|不见了|不可见|仅自己可见|私密视频/.test(t));
  return { url, titles, authors, metrics, videoVisible: elements('video').length > 0, unavailable };
}

export function parseBilibiliMetrics(raw = {}) {
  const metrics = {};
  for (const key of metricKeys) {
    const value = typeof raw?.[key] === 'string' ? raw[key].trim() : '';
    if (!/^(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)$/.test(value)) continue;
    const number = Number(value.replaceAll(',', ''));
    if (Number.isSafeInteger(number)) metrics[key] = number;
  }
  return metrics;
}

function visibleAuthor(authors, account) {
  if (!Array.isArray(authors) || !authors.length) return;
  const ids = new Set(), names = new Set();
  for (const author of authors) {
    if (!object(author) || typeof author.uid !== 'string' || !/^[1-9]\d{0,19}$/.test(author.uid)) return;
    if (author.url !== undefined) {
      let url;
      try { url = new URL(author.url); } catch { return; }
      if (url.origin !== 'https://space.bilibili.com' || url.username || url.password ||
          url.pathname.replace(/\/$/, '') !== '/' + author.uid) return;
    }
    ids.add(author.uid);
    const name = normalized(author.name);
    if (name) names.add(name);
  }
  if (ids.size !== 1 || names.size > 1 || account.uid && !ids.has(account.uid) ||
      (names.size || !account.uid) && !names.has(normalized(account.name))) return;
  return { uid: [...ids][0], name: [...names][0] || '' };
}

function cardMatches(card, bvid) {
  let link;
  try { link = new URL(card?.link); } catch { return false; }
  if (bilibiliWorkURL(link.href)?.bvid === bvid) return true;
  return link.origin === 'https://member.bilibili.com' && !link.username && !link.password &&
    link.searchParams.getAll('bvid').length === 1 && link.searchParams.get('bvid') === bvid;
}

const statusNames = new Map([
  ['已发布', 'published'], ['审核不通过', 'rejected'], ['审核未通过', 'rejected'],
  ['审核中', 'pending'], ['稿件审核中', 'pending'], ['稿件审核', 'pending'], ['进行中', 'pending'],
]);

// Require a complete title on its own line or followed only by status tags.
// Ignore words inside the title when determining review status.
function cardReview(text, title) {
  if (typeof text !== 'string' || !text.trim() || text.length > 3500) throw failure('审核记录格式无效。');
  const statuses = new Set();
  let matched = false;
  for (const line of text.split(/\r?\n/).map(normalized)) {
    if (line === title) { matched = true; continue; }
    const prefixed = line.startsWith(title + ' ');
    const tokens = (prefixed ? line.slice(title.length + 1) : line).split(' ');
    if (!tokens.every(token => statusNames.has(token))) continue;
    if (prefixed) matched = true;
    for (const token of tokens) statuses.add(statusNames.get(token));
  }
  if (!matched) throw failure('未取得与 BV 编号唯一匹配的完整投稿标题。');
  if (statuses.size !== 1) throw failure('本条审核状态不明确，保留原发布回执。');
  return [...statuses][0];
}

export function observationFromBilibiliDOM(page, target, observedAt = new Date().toISOString()) {
  if (page?.needsHuman) throw failure('B 站需要登录或验证，请在浏览器中完成后重试只读回采。');
  const title = normalized(target?.title);
  const work = bilibiliWorkURL(target?.url);
  if (!work || work.bvid !== target.bvid || !title || !normalized(target.account?.name) || !Number.isFinite(parseZonedTime(observedAt)))
    throw failure('B 站回采目标、账号或观察时间无效。');
  let location;
  try { location = new URL(page?.url); } catch { throw failure('未取得 B 站页面地址。'); }
  const identity = bilibiliWorkURL(page.url);
  if (identity?.bvid === target.bvid) {
    const titles = new Set(Array.isArray(page.titles) ? page.titles.map(normalized) : []);
    const author = visibleAuthor(page.authors, target.account);
    if (page.unavailable || page.videoVisible !== true || titles.size !== 1 || !titles.has(title) || !author)
      throw failure('尚不能确认本条作品已公开，请核对标题、唯一作者和可见视频。');
    const rawMetrics = {};
    for (const key of metricKeys) {
      const value = page.metrics?.[key];
      if (typeof value === 'string' && value.trim() && value.length <= 80) rawMetrics[key] = value;
    }
    return { ...work, reviewState: 'published', observedAt, metrics: parseBilibiliMetrics(rawMetrics), rawMetrics,
      evidence: { kind: 'visible-dom', pageURL: work.url, title, author, videoVisible: true } };
  }
  const query = location.searchParams.getAll('bvid');
  if (!onManagementPage(location) || query.length > 1 || query.length && query[0] !== target.bvid)
    throw failure('页面与指定作品或投稿管理页不符，停止回采。');
  const matches = Array.isArray(page.cards) ? page.cards.filter(card => cardMatches(card, target.bvid)) : [];
  if (matches.length !== 1) throw failure('创作中心没有唯一匹配本条 BV 编号和标题的审核记录。');
  const text = matches[0].text;
  const reviewState = cardReview(text, title);
  return { ...work, reviewState, observedAt, metrics: {}, rawMetrics: {},
    evidence: { kind: 'visible-dom', pageURL: managementURL, bvid: target.bvid, text } };
}

// Recheck the evidence when replaying a local receipt, including receipts
// written by the original version without the extra management-card BV tag.
export function validateBilibiliObservation(target, observation) {
  const evidence = observation?.evidence;
  let url;
  try { url = new URL(evidence?.pageURL); } catch {}
  const invalid = () => failure('B 站回采证据与作品、审核结果或指标不一致，请核对原始记录。');
  if (!url || evidence.kind !== 'visible-dom' || observation.bvid !== target.bvid || observation.url !== target.url ||
      !Number.isFinite(parseZonedTime(observation.observedAt)) || !object(observation.rawMetrics) || !object(observation.metrics))
    throw invalid();
  if (onManagementPage(url)) {
    const query = url.searchParams.getAll('bvid');
    if (query.length > 1 || query.length && query[0] !== target.bvid ||
        evidence.bvid !== undefined && evidence.bvid !== target.bvid ||
        cardReview(evidence.text, normalized(target.title)) !== observation.reviewState ||
        Object.keys(observation.rawMetrics).length || Object.keys(observation.metrics).length) throw invalid();
    return;
  }
  const verified = observationFromBilibiliDOM({
    url: evidence.pageURL, titles: [evidence.title], authors: [evidence.author],
    videoVisible: evidence.videoVisible, metrics: observation.rawMetrics,
  }, target, observation.observedAt);
  if (verified.reviewState !== observation.reviewState || !isDeepStrictEqual(verified.rawMetrics, observation.rawMetrics) ||
    !isDeepStrictEqual(verified.metrics, observation.metrics)) throw invalid();
}
