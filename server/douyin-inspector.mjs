import { setTimeout as delay } from 'node:timers/promises';
import { DouyinPublisher } from './douyin-publisher.mjs';
import { BSK_TIMEOUTS, isBskId } from '../lib/bsk-client.mjs';
import { InspectionTabs, managePageURL, selfProfileURL, stopInspection } from './douyin-inspection-tabs.mjs';

const manageUrl = 'https://creator.douyin.com/creator-micro/content/manage';
const compact = value => String(value || '').replace(/\s+/g, '');
const workIdPattern = /^\d{1,32}$/;
const metricNames = { 播放: 'plays', 点赞: 'likes', 评论: 'mComments', 分享: 'shares', 收藏: 'saves', 吸粉量: 'followers', 完播率: 'completion' };

// This function is serialized into evaluate. Only rendered DOM is inspected.
export function readDouyinManageDOM() {
  const visible = node => !!node?.getClientRects().length && getComputedStyle(node).visibility !== 'hidden' && getComputedStyle(node).display !== 'none';
  const text = node => String(node?.innerText || node?.textContent || '').trim();
  const selector = node => {
    const parts = [];
    for (let element = node; element && element.nodeType === 1; element = element.parentElement) {
      const siblings = element.parentElement ? [...element.parentElement.children].filter(item => item.tagName === element.tagName) : [element];
      parts.unshift(`${element.tagName.toLowerCase()}:nth-of-type(${siblings.indexOf(element) + 1})`);
      if (element.tagName === 'BODY') break;
    }
    return parts.join(' > ');
  };
  const leafTexts = [...document.querySelectorAll('span,p,div,label')]
    .filter(node => visible(node) && text(node).length < 140 && ![...node.children].some(child => visible(child) && text(child) === text(node)));
  const accountIds = [...new Set(leafTexts.map(node => text(node).match(/^抖音号\s*[：:]?\s*([A-Za-z0-9_.-]+)$/)?.[1]).filter(Boolean))];
  const cards = [...document.querySelectorAll('div[class*="video-card-content-"]')].filter(visible).map(card => {
    const fields = {};
    for (const [name, className] of Object.entries({ title: 'info-title-text-', time: 'info-time-', status: 'info-status-', cover: 'video-card-cover-' })) {
      const matches = [...card.querySelectorAll(`div[class*="${className}"]`)].filter(visible);
      if (matches.length !== 1) return null;
      fields[name] = name === 'cover' ? selector(matches[0]) : text(matches[0]);
    }
    const metrics = {};
    for (const node of card.querySelectorAll('div[class*="metric-item-"]')) {
      if (!visible(node) || /(?:^|\s)metric-item-container(?:[-\s]|$)/.test(String(node.className || ''))) continue;
      const labels = [...node.querySelectorAll('[class*="metric-label-"]')].filter(visible);
      const values = [...node.querySelectorAll('[class*="metric-value-"]')].filter(visible);
      if (labels.length !== 1 || values.length !== 1) continue;
      const label = text(labels[0]);
      // Repeated labels are ambiguous; do not let a later value overwrite one.
      metrics[label] = Object.hasOwn(metrics, label) ? null : text(values[0]);
    }
    return { ...fields, metrics, text: text(card).slice(0, 5000) };
  }).filter(Boolean);
  const password = [...document.querySelectorAll('input[type="password"]')].some(visible);
  const dialogs = [...document.querySelectorAll('[role="dialog"],dialog,[class*="captcha"],[id*="captcha"]')].filter(visible).map(text);
  const searches = [...document.querySelectorAll('input[placeholder="搜索作品"]')].filter(node => visible(node) && !node.disabled);
  return {
    url: location.href, accountIds, cards, search: searches.length === 1 ? selector(searches[0]) : null,
    searchValue: searches.length === 1 ? searches[0].value : null,
    needsHuman: password || /\/login(?:[/?#]|$)/.test(location.href) || dialogs.some(value => /验证|扫码|登录|滑块|安全|授权/.test(value)),
  };
}

// The preview may autoplay to someone else's modal_id. Identity comes from
// the visible original work link in the signed-in profile's observed list.
export function readDouyinProfileDOM() {
  const visible = node => !!node?.getClientRects().length && getComputedStyle(node).visibility !== 'hidden' && getComputedStyle(node).display !== 'none';
  const text = node => String(node?.innerText || '').trim();
  const bodyText = String(document.body?.innerText || '');
  const accountIds = [...new Set([...bodyText.matchAll(/(?:^|\n)\s*抖音号\s*[：:]?\s*([A-Za-z0-9_.-]+)(?=\s|$)/g)].map(match => match[1]))];
  const items = [...document.querySelectorAll('ul[data-e2e="scroll-list"] a[href]')].filter(visible).map(anchor => {
    const titles = [...new Set([...anchor.querySelectorAll('p')].filter(visible).map(text).filter(Boolean))];
    return titles.length === 1 ? { title: titles[0], url: anchor.href } : null;
  }).filter(Boolean);
  const needsHuman = /\/login(?:[/?#]|$)/.test(location.href) ||
    [...document.querySelectorAll('input[type="password"],[role="dialog"],dialog,[class*="captcha"],[id*="captcha"]')]
      .some(node => visible(node) && (node.type === 'password' || /验证|扫码|登录|滑块|安全|授权/.test(text(node))));
  return { url: location.href, accountIds, items, needsHuman };
}

export function parseDouyinMetrics(raw = {}) {
  const result = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
  for (const [label, name] of Object.entries(metricNames)) {
    const text = typeof raw[label] === 'string' ? raw[label].trim() : '';
    if (name === 'completion') {
      if (!/^\d+(?:\.\d+)?%$/.test(text)) continue;
      const value = Number(text.slice(0, -1));
      if (Number.isFinite(value) && value >= 0 && value <= 100) result[name] = value;
    } else {
      if (!/^(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)$/.test(text)) continue;
      const value = Number(text.replaceAll(',', ''));
      if (Number.isSafeInteger(value) && value >= 0) result[name] = value;
    }
  }
  // No observed DOM field supplies retention or conversion. In particular,
  // 2-second bounce rate is not silently relabeled as retention.
  return result;
}

export function parseDouyinCardTime(value) {
  const match = String(value || '').match(/^(\d{4})年(\d{1,2})月(\d{1,2})日\s+(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const [, year, month, day, hour, minute] = match;
  const iso = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}T${hour.padStart(2, '0')}:${minute}:00+08:00`;
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return null;
  const local = new Date(time + 8 * 3600000);
  if (local.getUTCFullYear() !== Number(year) || local.getUTCMonth() + 1 !== Number(month) || local.getUTCDate() !== Number(day) || local.getUTCHours() !== Number(hour) || local.getUTCMinutes() !== Number(minute)) return null;
  return new Date(time).toISOString();
}

export function douyinWorkIdFromUrl(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !['www.douyin.com', 'douyin.com'].includes(url.hostname)) return null;
  const video = url.pathname.match(/^\/video\/(\d{1,32})\/?$/)?.[1];
  const modal = url.searchParams.getAll('modal_id');
  if (modal.length > 1 || modal.length && !workIdPattern.test(modal[0])) return null;
  if (video && modal.length && video !== modal[0]) return null;
  return video || (/^\/user\/[^/]+\/?$/.test(url.pathname) && modal.length === 1 ? modal[0] : null);
}

function matchingDouyinCards(cards, target, windowMs) {
  const expected = new Set([compact(target.title), compact(String(target.title || '') + String(target.caption || ''))].filter(Boolean));
  const submitted = Date.parse(target.submitStartedAt);
  if (!expected.size || !Number.isFinite(submitted)) return [];
  return cards.filter(card => {
    const time = parseDouyinCardTime(card.time);
    return expected.has(compact(card.title)) && time && Math.abs(Date.parse(time) - submitted) <= windowMs;
  });
}

export function selectDouyinCard(cards, target, windowMs = 15 * 60000) {
  const matches = matchingDouyinCards(cards, target, windowMs);
  return matches.length === 1 ? matches[0] : null;
}

function reviewState(text) {
  if (text === '已发布') return 'published';
  if (['审核中', '待审核', '审核未完成'].includes(text)) return 'pending';
  if (['审核不通过', '未通过审核', '审核未通过'].includes(text)) return 'rejected';
  return 'unknown';
}

export function selectDouyinProfileWork(page, title, accountId) {
  if (!selfProfileURL(page?.url) || page.needsHuman) return null;
  if (!Array.isArray(page.accountIds) || page.accountIds.length !== 1 || page.accountIds[0] !== accountId || !Array.isArray(page.items)) return null;
  const matches = page.items.filter(item => {
    let url;
    try { url = new URL(item?.url); } catch {}
    return url && /^\/video\/\d{1,32}\/?$/.test(url.pathname) && douyinWorkIdFromUrl(item.url) && compact(item.title) === compact(title);
  });
  if (matches.length !== 1) return null;
  return { title: matches[0].title, url: matches[0].url, profileUrl: page.url, workId: douyinWorkIdFromUrl(matches[0].url) };
}

export class DouyinInspector {
  constructor({ publisher = new DouyinPublisher(), previewReader, pause = delay, now = () => Date.now(), manageTimeoutMs = 30000, stableSamples = 3, sampleDelayMs = 1000, pageAttempts = 5, matchWindowMs = 15 * 60000 } = {}) {
    if (typeof now !== 'function' || !Number.isSafeInteger(manageTimeoutMs) || manageTimeoutMs < 1) throw new Error('作品管理页等待配置无效。');
    this.publisher = publisher;
    this.previewReader = previewReader || (async session => {
      const result = await this.publisher.inspectDOM(['evaluate', `(${readDouyinProfileDOM.toString()})()`, '--session', session, '--timeout', '10s'], BSK_TIMEOUTS.EVALUATE_MS);
      return result.value;
    });
    this.pause = pause;
    this.now = now;
    this.manageTimeoutMs = manageTimeoutMs;
    this.stableSamples = Math.max(2, stableSamples);
    this.sampleDelayMs = sampleDelayMs;
    this.pageAttempts = pageAttempts;
    this.matchWindowMs = matchWindowMs;
  }
  async managePage(session, remainingMs = BSK_TIMEOUTS.EVALUATE_MS) {
    const timeout = Math.max(1, Math.min(10000, Math.ceil(remainingMs)));
    const result = await this.publisher.inspectDOM(['evaluate', `(${readDouyinManageDOM.toString()})()`, '--session', session, '--timeout', `${timeout}ms`], Math.max(1, Math.min(BSK_TIMEOUTS.EVALUATE_MS, Math.ceil(remainingMs))));
    const page = result.value;
    if (page?.needsHuman) throw stopInspection('抖音需要登录或人工验证，请完成后再检查作品。');
    if (!managePageURL(page?.url)) throw stopInspection('页面未停留在抖音作品管理页。');
    if (!Array.isArray(page.cards) || !Array.isArray(page.accountIds)) throw new Error('作品管理页结构无法确认。');
    return page;
  }
  async findManageCard(session, target) {
    // Loading the controls and waiting for the search response are separate
    // phases, bounded by one wall-clock deadline instead of five shared reads.
    const deadline = this.now() + this.manageTimeoutMs;
    let stage = '作品管理页加载';
    const timedOut = () => new Error(`抖音${stage}超时，尚未唯一核实目标作品；保留原绑定和数据，下次检查会重试。`);
    const read = async () => {
      const remaining = deadline - this.now();
      if (remaining <= 0) throw timedOut();
      let page;
      try { page = await this.managePage(session, remaining); }
      catch (error) { if (!error.stopBatch && !error.requiresReconcile && this.now() >= deadline) throw timedOut(); throw error; }
      if (this.now() >= deadline) throw timedOut();
      if (page.accountIds.length && (page.accountIds.length !== 1 || page.accountIds[0] !== target.accountId)) throw stopInspection('作品管理页显示的抖音账号与绑定不一致。');
      return page;
    };
    const pause = async () => {
      const remaining = deadline - this.now();
      if (remaining <= 0) throw timedOut();
      await this.pause(Math.min(Math.max(1, this.sampleDelayMs), remaining));
    };
    let page;
    while (true) {
      page = await read();
      if (page.search) break;
      const matches = matchingDouyinCards(page.cards, target, this.matchWindowMs);
      if (matches.length > 1) return null;
      if (matches.length === 1) return matches[0];
      await pause();
    }
    stage = '作品搜索结果等待';
    const searchCommand = async args => {
      const remaining = deadline - this.now();
      if (remaining <= 0) throw timedOut();
      try { await this.publisher.command([...args, '--session', session, '--timeout', `${Math.ceil(remaining)}ms`], Math.ceil(remaining)); }
      catch (error) { if (this.now() >= deadline) throw timedOut(); throw error; }
    };
    await searchCommand(['fill', '--selector', page.search, '--value', target.title]);
    page = await read();
    if (!page.search || page.searchValue !== target.title) throw new Error('搜索输入与目标标题不一致，已停止，未重复填写。');
    await searchCommand(['press', 'Enter', '--selector', page.search]);
    while (true) {
      await pause();
      page = await read();
      const matches = matchingDouyinCards(page.cards, target, this.matchWindowMs);
      if (matches.length > 1) return null;
      if (matches.length === 1) return matches[0];
      // A nonempty render can still contain pre-search cards. Continue waiting
      // without widening title/content or submission-time matching rules.
    }
  }
  async stablePreview(session, card, accountId) {
    let previous = null;
    let consecutive = 0;
    for (let attempt = 0; attempt < this.pageAttempts + this.stableSamples; attempt++) {
      const page = await this.previewReader(session, this.publisher);
      if (page?.needsHuman) throw stopInspection('抖音预览需要登录或人工验证，本轮已停止。');
      if (Array.isArray(page?.accountIds) && page.accountIds.length &&
          (page.accountIds.length !== 1 || page.accountIds[0] !== accountId)) throw stopInspection('抖音预览账号与绑定不一致。');
      const sample = selectDouyinProfileWork(page, card.title, accountId);
      if (sample) {
        const key = `${sample.workId}\n${sample.url}\n${compact(sample.title)}`;
        consecutive = previous === key ? consecutive + 1 : 1;
        previous = key;
        if (consecutive >= this.stableSamples) return sample;
      } else {
        previous = null;
        consecutive = 0;
      }
      if (attempt + 1 < this.pageAttempts + this.stableSamples) await this.pause(this.sampleDelayMs);
    }
    return null;
  }
  async collect(target, discovery) {
    if (!this.canCollect(target, discovery)) return null;
    return this.publisher.session(target.browserId, session => this.collectInSession(target, discovery, session));
  }
  canCollect(target, discovery) {
    if (!isBskId(target?.browserId) || typeof target.accountId !== 'string' || !target.accountId || /[\s\x00-\x1f\x7f]/.test(target.accountId))
      throw new Error('检查作品需要已确认的浏览器和抖音账号。');
    if (!discovery && !workIdPattern.test(String(target.boundWorkId || ''))) return false;
    if (!discovery && target.boundUrl && douyinWorkIdFromUrl(target.boundUrl) !== target.boundWorkId) return false;
    if (!target.title || !Number.isFinite(Date.parse(target.submitStartedAt))) return false;
    return typeof this.previewReader === 'function';
  }
  async collectInSession(target, discovery, session, tabs = new InspectionTabs(this.publisher, session)) {
    if (!this.canCollect(target, discovery)) return null;
    let account;
    try { account = await this.publisher.accountInSession(session); }
    catch (error) { throw stopInspection(error.message || '无法核对当前登录抖音账号。'); }
    if (account?.accountId !== target.accountId) throw stopInspection('当前登录抖音账号与目标作品绑定不一致。');
    await this.publisher.command(['navigate', manageUrl, '--session', session, '--timeout', '60s'], BSK_TIMEOUTS.NAVIGATE_PUBLISHER_MS);
    const card = await this.findManageCard(session, target);
    if (!card?.cover) return null;
    if (!await tabs.beforeClick()) throw stopInspection('点击前无法确认作品管理页，本轮已停止。');
    await this.publisher.command(['click', '--selector', card.cover, '--session', session], BSK_TIMEOUTS.CLICK_MS);
    let opened;
    for (let attempt = 0; attempt < this.pageAttempts; attempt++) {
      opened = await tabs.previewAfterClick();
      if (opened === false) break;
      if (opened) break;
      if (attempt + 1 < this.pageAttempts) await this.pause(this.sampleDelayMs);
    }
    // A delayed tab from this click must never be reused by the next work.
    if (!opened && tabs.home) throw stopInspection('无法确认本次点击打开的预览标签，本轮已停止。');
    if (!opened) return null;
    await this.publisher.command(['tab', 'select', String(opened.tab_id), '--session', session]);
    const preview = await this.stablePreview(session, card, target.accountId);
    if (!preview || !discovery && preview.workId !== target.boundWorkId) return null;
    // Re-read the card after resolving its actual work ID. Never mix metrics
    // from an earlier card render with a different or newly reordered item.
    await this.publisher.command(['tab', 'select', String(tabs.manage.tab_id), '--session', session]);
    const freshPage = await this.managePage(session);
    if (freshPage.accountIds.length && (freshPage.accountIds.length !== 1 || freshPage.accountIds[0] !== target.accountId))
      throw stopInspection('返回作品管理页时账号已变化，本轮已停止。');
    const fresh = selectDouyinCard(freshPage.cards, target, this.matchWindowMs);
    if (!fresh || compact(fresh.title) !== compact(card.title) || fresh.time !== card.time) return null;
    const observedAt = new Date().toISOString();
    // This proposal is not itself a binding. The tracker independently checks
    // the complete content and submission identity before automatic linking.
    const bindingProof = {
      kind: 'douyin-rendered-dom-v1', targetRef: target.ref, browserId: target.browserId,
      assetSha256: target.sha256, submittedAt: target.submitStartedAt,
      accountId: account.accountId, workId: preview.workId,
      cardTitle: fresh.title, cardTime: parseDouyinCardTime(fresh.time),
      previewTitle: preview.title, previewUrl: preview.url, profileUrl: preview.profileUrl,
      cardMatches: 1, profileMatches: 1, stableSamples: this.stableSamples,
    };
    const evidence = {
      url: preview.url,
      text: JSON.stringify({
        accountId: target.accountId, cardTitle: fresh.title, cardTime: fresh.time,
        cardStatus: fresh.status, previewTitle: preview.title,
        previewUrl: preview.url, profileUrl: preview.profileUrl,
        stableSamples: this.stableSamples, rawMetrics: fresh.metrics, bindingProof,
      }),
    };
    const observation = {
      accountId: target.accountId, workId: preview.workId,
      url: `https://www.douyin.com/video/${preview.workId}`,
      reviewState: reviewState(fresh.status), observedAt, evidence,
      metrics: parseDouyinMetrics(fresh.metrics),
      ...(reviewState(fresh.status) === 'published' ? { publishedAt: parseDouyinCardTime(fresh.time) } : {}),
    };
    return discovery ? {
      requiresExplicitBinding: true, candidate: observation,
      metadata: { cardTitle: fresh.title, cardTime: fresh.time, previewTitle: preview.title },
      bindingProof,
    } : observation;
  }
  async collectBatch(targets, windowReservation) {
    if (!Array.isArray(targets)) throw new Error('集中回采需要作品列表。');
    if (!targets.length) return [];
    const first = targets[0], refs = new Set();
    // Validate the complete batch before creating any browser window. A batch
    // cannot silently switch to another browser or another signed-in account.
    const eligible = targets.map(target => {
      const valid = this.canCollect(target, !target?.boundWorkId);
      if (typeof target.ref !== 'string' || !target.ref || target.ref.trim() !== target.ref ||
          /[\x00-\x1f\x7f]/.test(target.ref) || refs.has(target.ref)) throw new Error('集中回采作品编号无效或重复。');
      refs.add(target.ref);
      if (target.browserId !== first.browserId || target.accountId !== first.accountId) throw new Error('一次集中回采只能检查同一浏览器和抖音账号。');
      return valid;
    });
    const results = targets.map(target => ({ ref: target.ref, [target.boundWorkId ? 'observation' : 'proposal']: null }));
    if (!eligible.some(Boolean)) return results;
    return this.publisher.session(first.browserId, async session => {
      const stopRemaining = (from, reason) => {
        for (let i = from; i < targets.length; i++) {
          if (eligible[i]) results[i] = { ref: targets[i].ref, error: reason + '，剩余作品本轮未检查。' };
        }
      };
      let priorTab;
      for (let index = 0; index < targets.length; index++) {
        if (!eligible[index]) continue;
        const target = targets[index];
        const tabs = new InspectionTabs(this.publisher, session);
        try { await tabs.start(priorTab); }
        catch { stopRemaining(index, '无法确认集中回采会话'); break; }
        try {
          const value = await this.collectInSession(target, !target.boundWorkId, session, tabs);
          results[index] = { ref: target.ref, [target.boundWorkId ? 'observation' : 'proposal']: value };
        } catch (error) {
          results[index] = { ref: target.ref, error: error?.message || '作品回采失败。' };
          if (error?.stopBatch || error?.requiresReconcile || error?.code === 'cancelled') {
            stopRemaining(index + 1, '集中回采环境已变化');
            break;
          }
        }
        try {
          priorTab = await tabs.clearPreview();
        } catch {
          // The session owner handles final cleanup. Never target an extra
          // tab or start a replacement session to finish the rest of a batch.
          stopRemaining(index + 1, '集中回采会话清理失败');
          const row = results[index];
          row.error ||= '集中回采标签页清理失败。';
          if (row.observation || row.proposal) row.cleanupError = row.error;
          break;
        }
      }
      return results;
    }, windowReservation);
  }
  async inspect(target) { return this.collect(target, false); }
  async discover(target) { return this.collect(target, true); }
}
