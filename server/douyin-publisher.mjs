import { withBskSession } from '../lib/bsk-session.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { runBsk, parseBskJson, BSK_TIMEOUTS, isBskId } from '../lib/bsk-client.mjs';
import { BskCooperation, isControlledBskAction } from '../lib/bsk-cooperation.mjs';
import { BskWindowGuard } from '../lib/bsk-window-guard.mjs';
import { BskWindowJournal } from '../lib/bsk-window-journal.mjs';
import { browserListComplete } from '../lib/bsk-status.mjs';
import { inspectPublishSettingsDOM, preparePublicationSettings, validatePublicationSettings } from './douyin-publish-settings.mjs';

const creatorHome = 'https://creator.douyin.com/creator-micro/home';
const videoUpload = 'https://creator.douyin.com/creator-micro/content/upload';
const cleanText = text => String(text || '').replace(/\r\n?/g, '\n').replace(/\u200b/g, '').replace(/\u00a0/g, ' ')
  .split('\n').filter(line => line.trim()).join('\n').trim();
const isVideoEditor = url => /^https:\/\/creator\.douyin\.com\/creator-micro\/content\/(?:post\/video|publish)(?:[/?#]|$)/.test(url);
function checkAccount(page, accountId) {
  if (page.accountIds?.length && (page.accountIds.length !== 1 || page.accountIds[0] !== accountId))
    throw new Error('发布页面账号与审批记录不符。');
}

// Fixed, read-only DOM inspection. It never reads cookies, storage or page JS state.
export function inspectCreatorDOM() {
  const visible = el => !!el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
  const text = el => String(el.innerText || el.textContent || '').trim();
  const selector = el => {
    const parts = [];
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      const siblings = node.parentElement ? [...node.parentElement.children].filter(s => s.tagName === node.tagName) : [node];
      parts.unshift(`${node.tagName.toLowerCase()}:nth-of-type(${siblings.indexOf(node) + 1})`);
      if (node.tagName === 'BODY') break;
    }
    return parts.join(' > ');
  };
  // A caption can itself contain "上传成功", "发布失败" or an account number.
  // Never infer platform state or a clickable control from editable content.
  const editor = '[contenteditable]:not([contenteditable="false"]),textarea,input:not([type="file"]),[role="textbox"]';
  const control = el => visible(el) && !el.closest(editor) && !el.querySelector(editor);
  const leafTexts = [...document.querySelectorAll('span,p,div,label,button,[role="button"]')].filter(el =>
    control(el) && text(el).length < 140 && ![...el.children].some(child => visible(child) && text(child) === text(el)));
  const accounts = [...new Set(leafTexts.map(el => text(el).match(/^抖音号\s*[：:]?\s*([A-Za-z0-9_.-]+)$/)?.[1]).filter(Boolean))];
  const bodyText = document.body?.innerText || '';
  const alerts = [...document.querySelectorAll('[role="alert"],[role="status"],[class*="toast"],[class*="message-content"]')].filter(control).map(text).filter(t => t.length < 180);
  const transfer = [...leafTexts.map(text), ...alerts];
  const dialogs = [...document.querySelectorAll('[role="dialog"],dialog,[class*="captcha"],[id*="captcha"]')].filter(visible).map(text);
  const needsHuman = dialogs.some(t => /验证|扫码|登录|滑块|安全|授权/.test(t)) || /\/login(?:[/?#]|$)/.test(location.href) || (!!document.querySelector('input[type="password"]') && /登录/.test(bodyText));
  const uploads = leafTexts.filter(el => /^(上传视频|选择视频|点击上传)$/.test(text(el)) && !el.closest('[disabled],[aria-disabled="true"]'));
  const titles = [...document.querySelectorAll('input,textarea')].filter(el => visible(el) && !el.disabled && /作品标题|添加.*标题|填写.*标题/.test(el.getAttribute('placeholder') || el.getAttribute('aria-label') || ''));
  const captions = [...document.querySelectorAll('[contenteditable="true"],textarea')].filter(el => visible(el) && !el.disabled && !titles.includes(el));
  const publish = [...document.querySelectorAll('button,[role="button"]')].filter(el => control(el) && text(el) === '发布' && !el.disabled && el.getAttribute('aria-disabled') !== 'true');
  const choices = [...document.querySelectorAll('input[type="radio"]:checked,input[type="checkbox"]:checked,[role="radio"][aria-checked="true"],label:has(input[type="radio"]:checked),label:has(input[type="checkbox"]:checked),[class*="radio"][class*="checked"],[role="combobox"],[class*="select-selection"],[class*="selectSelection"],select')].filter(visible).map(el => el.tagName === 'INPUT' ? [...(el.labels || [])].filter(visible).map(text).join(' ') : el.tagName === 'SELECT' ? text(el.selectedOptions[0] || el) : text(el));
  return {
    url: location.href, accountIds: accounts, needsHuman,
    upload: uploads.length === 1 ? selector(uploads[0]) : null,
    title: titles.length === 1 ? { selector: selector(titles[0]), value: titles[0].value } : null,
    caption: captions.length === 1 ? { selector: selector(captions[0]), value: captions[0].value ?? captions[0].innerText } : null,
    publish: publish.length === 1 ? selector(publish[0]) : null,
    publicVisible: choices.some(t => /^(公开|所有人可见)(?:\s*[·：:]?\s*(?:所有人可见|任何人可见))?$/.test(t)) &&
      !choices.some(t => /^(?:私密|仅自己可见|好友可见|部分可见|仅好友可见|互关朋友可见)/.test(t)),
    immediateVisible: choices.some(t => /^立即发布$/.test(t)) && !choices.some(t => /^定时发布/.test(t)),
    uploaded: transfer.some(t => /^(?:视频)?(?:已上传成功|上传成功|上传完成|重新上传|更换视频)(?:$|[\s，。！!])/.test(t)),
    uploading: transfer.some(t => /^(?:视频)?(?:上传中|上传失败|正在上传|正在转码|转码中)/.test(t)),
    success: alerts.map(t => t.match(/^(?:作品|视频)?(?:已)?(发布成功|提交成功|发布完成)(?:$|[\s，,。！!])/)?.[1]).find(Boolean) || '',
    validationError: alerts.some(t => /失败|请.{0,15}(封面|标题|声明|分类)|违规|限制/.test(t)) ? '页面提示发布受阻，请检查作品内容、封面和声明。' : ''
  };
}

export class DouyinPublisher {
  constructor({ run = runBsk, cooperationOptions, windows, runtimeDir } = {}) {
    this.run = run;
    this.windows = windows || new BskWindowGuard(runtimeDir ? new BskWindowJournal(runtimeDir,
      () => this.execute(['status'], BSK_TIMEOUTS.STATUS_MS)) : undefined);
    this.cooperation = new BskCooperation((args, timeout) => this.execute(args, timeout), cooperationOptions);
  }
  // Keep structured coordination information without exposing command lines,
  // source scripts, captions, files, or arbitrary CLI error text.
  async execute(args, timeout = BSK_TIMEOUTS.DEFAULT_MS) {
    let result;
    try { result = await this.run(args, { timeout }); }
    catch { throw new Error('浏览器连接未完成，未自动重试。'); }
    const parsed = parseBskJson(result.stdout);
    if (!result.ok || !parsed || parsed.ok === false || parsed.error || parsed.success === false) {
      if (result.code === 'BSK_NOT_FOUND') throw Object.assign(new Error('未找到 BrowserSkill，请在应用接入中完成安装和浏览器扩展连接。'), { code: 'BSK_NOT_FOUND' });
      const knownCodes = new Set(['permission_denied', 'user_aborted', 'cancelled', 'timeout', 'cdp_failed', 'not_found', 'unsupported', 'invalid_params', 'protocol_error']);
      const knownReasons = new Set(['cooperation_sync_required', 'user_aborted', 'cancelled', 'timeout', 'not_found', 'fill_value_mismatch', 'human_active', 'manual_hold', 'context_stale', 'context_consumed', 'tab_closed', 'session_not_found', 'file_input_probe_failed', 'file_input_not_activated', 'set_file_input_failed', 'upload_mechanism_unsupported', 'file_drop_target_unavailable', 'file_drop_failed', 'transfer_outcome_unknown', 'transfer_timeout', 'cleanup_failed']);
      const safe = (value, allowed) => allowed.has(value) ? value : undefined;
      const reason = safe(parsed?.data?.reason || parsed?.reason || parsed?.error?.data?.reason, knownReasons);
      const rawCode = safe(parsed?.code || parsed?.error?.code, knownCodes);
      const effectState = safe(parsed?.data?.effect_state || parsed?.error?.data?.effect_state, new Set(['none', 'committed', 'unknown']));
      const phase = safe(parsed?.data?.phase || parsed?.error?.data?.phase, new Set(['arm_interception', 'arm_input_probe', 'trigger', 'resolve_input', 'set_files', 'cleanup']));
      const cleanupState = safe(parsed?.data?.cleanup_state || parsed?.error?.data?.cleanup_state, new Set(['complete', 'failed']));
      const mismatch = args[0] === 'fill' && reason === 'fill_value_mismatch';
      const details = {
        code: mismatch ? 'fill_value_mismatch' : rawCode || 'BSK_COMMAND_FAILED',
        ...(reason ? { reason } : {}), ...(effectState ? { effectState } : {}),
        ...(phase ? { phase } : {}), ...(cleanupState ? { cleanupState } : {}),
      };
      const step = safe(args[0], new Set(['browsers', 'session', 'cooperate', 'tab', 'navigate', 'evaluate', 'click', 'fill', 'press', 'upload', 'download', 'hover', 'select', 'drag', 'scroll-to', 'wheel'])) || 'unknown';
      const message = mismatch ? '浏览器填写结果需要重新读取页面核对。' : `浏览器步骤 ${step} 未完成。请检查扩展、登录状态和页面；系统不会盲目重试。`;
      // The queue already persists error.message. Retain only fixed diagnostic
      // enums there; never include raw errors, command arguments or page content.
      const diagnostic = Object.entries(details).map(([key, value]) => `${key}=${value}`).join('; ');
      throw Object.assign(new Error(`${message}（${diagnostic}）`), details, step === 'unknown' ? {} : { step });
    }
    return parsed;
  }
  async command(args, timeout = BSK_TIMEOUTS.DEFAULT_MS, options) {
    if (args[0] === 'evaluate') return this.cooperation.inspect(args, timeout);
    if (isControlledBskAction(args)) return this.cooperation.action(args, timeout, value => {
      try {
        const url = new URL(value);
        if (url.protocol !== 'https:' || url.username || url.password || url.port || /\/login(?:[/?#]|$)/i.test(url.pathname)) return false;
        // A content batch may leave only the page just verified by its fixed
        // reader. A switch to any other page, even a creator page, stops it.
        if (args[0] === 'navigate' && options?.previousContentUrl !== undefined) return value === options.previousContentUrl;
        return url.hostname === 'creator.douyin.com' || url.hostname === 'www.douyin.com';
      } catch { return false; }
    }, options);
    if (args[0] === 'tab') return this.cooperation.tabs(args, timeout);
    if (args.length === 1 && args[0] === 'status') return this.execute(args, timeout);
    if (!['browsers', 'session'].includes(args[0])) throw new Error('发布流程未启用该浏览器命令。');
    return this.execute(args, timeout);
  }
  // Only callers with fixed, audited DOM readers use bounded re-inspection.
  async inspectDOM(args, timeout = BSK_TIMEOUTS.EVALUATE_MS) {
    return this.cooperation.inspect(args, timeout, { readOnly: true });
  }
  async browsers() {
    const result = await this.command(['browsers'], BSK_TIMEOUTS.SESSION_REQUEST_MS);
    if (!browserListComplete(result)) throw new Error('无法核实浏览器列表，请检查 BrowserSkill 版本和扩展连接。');
    return result.filter(item => isBskId(item?.instance_id) && !item.unresponsive).map(item => ({ id: item.instance_id, name: [item.label, item.browser_name, item.instance_id].filter(Boolean).join(' · ') }));
  }
  async session(browserId, action, reservation) {
    return withBskSession({ windows: this.windows, browserId, name: '豆蜂已审批视频发布', reservation,
      command: this.command.bind(this), cooperation: this.cooperation }, action);
  }
  async page(session) {
    const result = await this.inspectDOM(['evaluate', `({...(${inspectCreatorDOM.toString()})(),settings:(${inspectPublishSettingsDOM.toString()})()})`, '--session', session, '--timeout', '10s'], BSK_TIMEOUTS.EVALUATE_MS);
    const value = result.value;
    if (!value || typeof value.url !== 'string') throw new Error('无法观察抖音页面，请检查浏览器连接。');
    let url; try { url = new URL(value.url); } catch {}
    if (!url || url.protocol !== 'https:' || url.hostname !== 'creator.douyin.com' || url.username || url.password || url.port) throw new Error('页面已离开抖音创作者中心，任务已暂停。');
    if (value.needsHuman) throw new Error('抖音需要登录、验证码或额外确认，请在浏览器中完成后重新检查。');
    return value;
  }
  async waitPage(session, condition, guard = async () => {}, timeout = BSK_TIMEOUTS.WAIT_PAGE_MS) {
    const deadline = Date.now() + timeout;
    do {
      await guard(); const page = await this.page(session);
      if (page.validationError) throw new Error(`抖音提示：${page.validationError}`);
      if (condition(page)) return page;
      await delay(1500);
    } while (Date.now() < deadline);
    throw new Error('抖音页面未在预期时间内就绪，请检查页面或素材要求。');
  }
  async accountInSession(session) {
    await this.command(['navigate', creatorHome, '--session', session, '--timeout', '60s'], BSK_TIMEOUTS.NAVIGATE_PUBLISHER_MS);
    const page = await this.waitPage(session, value => value.accountIds.length === 1);
    return { accountId: page.accountIds[0] };
  }
  async inspectAccount(browserId) {
    return this.session(browserId, async session => {
      const account = await this.accountInSession(session);
      await this.command(['navigate', videoUpload, '--session', session, '--timeout', '60s'], BSK_TIMEOUTS.NAVIGATE_PUBLISHER_MS);
      await this.waitPage(session, page => !!page.upload);
      return account;
    });
  }
  async fill(session, field, selector, value, approval) {
    try {
      await this.command(['fill', '--selector', selector, '--value', value, '--session', session], BSK_TIMEOUTS.DEFAULT_MS, { verifyFill: true });
      return null;
    } catch (error) {
      if (error.code !== 'fill_value_mismatch' && !error.reinspectFill) throw error;
      // Some Slate editors normalize blank paragraphs and insert U+200B. Do not
      // retry a write: inspect the same visible field immediately and compare it.
      const page = await this.page(session);
      if (approval) checkAccount(page, approval.accountId);
      if (!isVideoEditor(page.url) || page.validationError || page.success || page[field]?.selector !== selector ||
          cleanText(page[field]?.value) !== cleanText(value) || (error.reinspectFill && (!page.uploaded || page.uploading ||
          !page.title || !page.caption || page.settings?.unexpectedDialogs || page.settings?.ambiguous))) {
        if (error.reinspectFill) throw error;
        throw new Error('页面填写结果与审批内容不一致，已停止。');
      }
      return page;
    }
  }
  async preparePublicationSettings(session, approval, guard) {
    return preparePublicationSettings(this, session, approval, guard);
  }
  async publish(item, { guard, beforeUpload, uploaded, beforeSubmit, windowReservation }) {
    const approval = item.approval;
    return this.session(approval.browserId, async session => {
      await guard();
      const account = await this.accountInSession(session);
      if (account.accountId !== approval.accountId) throw new Error('当前登录抖音号与审批账号不同，已停止。');
      await this.command(['navigate', videoUpload, '--session', session, '--timeout', '60s'], BSK_TIMEOUTS.NAVIGATE_PUBLISHER_MS);
      const uploadPage = await this.waitPage(session, page => !!page.upload, guard);
      checkAccount(uploadPage, approval.accountId);
      await guard();
      await beforeUpload?.();
      await this.command(['upload', '--selector', uploadPage.upload, '--file', approval.asset, '--session', session, '--timeout', '10m'], BSK_TIMEOUTS.UPLOAD_MS);
      let page = await this.waitPage(session, page => isVideoEditor(page.url) && page.uploaded && !page.uploading && page.title && page.caption, guard, BSK_TIMEOUTS.WAIT_UPLOAD_MS);
      await uploaded?.();
      checkAccount(page, approval.accountId);
      await guard();
      page = await this.fill(session, 'title', page.title.selector, approval.title, approval) || await this.page(session);
      checkAccount(page, approval.accountId);
      if (!isVideoEditor(page.url) || !page.uploaded || page.uploading || page.validationError || page.success ||
          cleanText(page.title?.value) !== cleanText(approval.title)) throw new Error('无法核实已填写的作品标题，已停止。');
      if (!page.caption) throw new Error('无法唯一识别视频文案输入框，已停止。');
      await guard();
      await this.fill(session, 'caption', page.caption.selector, approval.caption, approval);
      const preparedSettings = await this.preparePublicationSettings(session, approval, guard);
      // The whole publish flow runs in this single persistent session, so the
      // logged-in account cannot switch without a re-login — which page() already
      // catches via needsHuman / login redirection. Re-checking the account in a
      // second controlled session (as before) risked stealing this session's upload
      // form, so we validate the account on the current editor page instead.
      page = await this.waitPage(session, page => !!page.publish && page.uploaded && !page.uploading, guard, BSK_TIMEOUTS.WAIT_PAGE_MS);
      const validateSubmission = page => {
        if (!isVideoEditor(page.url) || !page.publish || !page.uploaded || page.uploading || !page.title || !page.caption || cleanText(page.title.value) !== cleanText(approval.title) || cleanText(page.caption.value) !== cleanText(approval.caption)) throw new Error('页面视频标题、文案或上传状态与审批内容不一致，已停止。');
        checkAccount(page, approval.accountId);
        if (page.success || page.validationError) throw new Error('页面已有提交或错误提示，无法确认本次投稿，已停止。');
        if (!page.publicVisible) throw new Error('无法确认页面已选择公开可见，已停止。请检查抖音发布页的可见范围。');
        if (!page.immediateVisible) throw new Error('无法确认抖音页面已选择立即发布，已停止。豆蜂已负责排期，请检查平台发布方式。');
        validatePublicationSettings(page, approval, preparedSettings);
      };
      validateSubmission(page);
      await beforeSubmit();
      page = await this.page(session); validateSubmission(page); await guard();
      // One submission only. Any failure from here is reconciled by the user.
      await this.command(['click', '--selector', page.publish, '--session', session], BSK_TIMEOUTS.CLICK_MS);
      const result = await this.waitPage(session, page => !!page.success, async () => {}, BSK_TIMEOUTS.SUCCESS_MS);
      checkAccount(result, approval.accountId);
      const url = new URL(result.url);
      return { message: '抖音页面已显示提交成功，仍需等待平台审核。', evidence: { kind: 'platform-message', text: result.success,
        url: url.origin + url.pathname, checkedAt: new Date().toISOString(), publicationSettings: preparedSettings } };
    }, windowReservation);
  }
}
