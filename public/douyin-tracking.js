import { esc, request } from './workspace-ui.js';

const beijing = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: 'numeric', day: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const when = value => value && Number.isFinite(Date.parse(value)) ? beijing.format(new Date(value)) : '尚未回采';
const reviewLabels = { pending: '审核中', published: '已发布', rejected: '审核未通过', unknown: '状态待核实' };
const measured = value => Number.isFinite(value) && value >= 0;
const metric = (value, suffix = '') => measured(value) ? `${value}${suffix}` : '—';
const labels = { plays: '播放', likes: '点赞', mComments: '评论', shares: '分享', saves: '收藏', followers: '作品吸粉',
  completion: '完播率', retention: '留存率', conversion: '转化率' };
const percentages = new Set(['completion', 'retention', 'conversion']);
const panel = (path, options = {}) => request('/api/douyin-tracking' + path, { ...options,
  headers: { ...options.headers, 'X-Doufeng-Tracking-View': 'panel' } });

function sampleHistory(record, setting = {}) {
  const samples = (record?.samples || []).slice().sort((a, b) => b.day.localeCompare(a.day)).slice(0, 7);
  const keys = Object.keys(labels).filter(key => samples.some(sample => measured(sample.metrics?.[key])));
  if (!keys.length) return '';
  const key = keys.includes(setting.key) ? setting.key : keys[0];
  const ratio = percentages.has(key);
  const peak = ratio ? 100 : Math.max(1, ...samples.map(sample => measured(sample.metrics?.[key]) ? sample.metrics[key] : 0));
  return `<details class="tracking-history" ${setting.open ? 'open' : ''}>
    <summary>最近 ${samples.length} 个采样日</summary>
    <label>指标<select data-tracking-metric>${keys.map(k => `<option value="${k}" ${k === key ? 'selected' : ''}>${labels[k]}</option>`).join('')}</select></label>
    <ol aria-label="${labels[key]}，按采样日倒序">${samples.map(sample => {
      const value = sample.metrics?.[key], time = sample.metricObservedAt?.[key];
      const width = measured(value) ? Math.min(100, 100 * (value / peak)) : 0;
      return `<li><span>${esc(sample.day)}${time && measured(value) ? ` <small>${esc(when(time).split(' ').at(-1))}</small>` : ''}</span>
        <i aria-hidden="true"><b style="width:${width}%"></b></i><strong>${metric(value, ratio ? '%' : '')}</strong></li>`;
    }).join('')}</ol>
    <p class="form-hint">北京时间，每日取该项最后一次可见读数。${ratio ? '条形按百分比显示。' : '条形按以上采样日的最大值显示。'}</p>
  </details>`;
}
function workLink(value, workId) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !['www.douyin.com', 'douyin.com'].includes(url.hostname)) return '';
    const id = /^\/video\/(\d{1,32})$/.exec(url.pathname)?.[1];
    const modal = url.searchParams.getAll('modal_id');
    if (modal.length > 1 || modal.length === 1 && modal[0] !== id) return '';
    return id && (!workId || id === workId) ? 'https://www.douyin.com/video/' + id : '';
  } catch { return ''; }
}

function batchStatus(snapshot) {
  const scheduler = snapshot.scheduler;
  const latest = (snapshot.automaticRuns || []).reduce((prior, row) => !prior || prior.day < row.day ? row : prior, null);
  const reasonToWait = scheduler.windowWait ? '正在等待窗口。' + scheduler.windowWait : scheduler.executionWait;
  const waiting = reasonToWait ? `<p role="status" class="form-hint">${esc(reasonToWait)}系统会在排期后 ${esc(scheduler.lateMinutes)} 分钟内再次检查。超时将跳过当天回采。</p>` : '';
  if (!latest) return waiting;
  const state = latest.status === 'running'
    ? scheduler.activeDay === latest.day ? '正在回采' : '未收到完成回执，当天不再自动开窗'
    : ({ completed: '已完成', failed: '有项目未完成', skipped: '已跳过' })[latest.status] || '结果待核实';
  const count = Number.isSafeInteger(latest.targetCount) ? ' · ' + latest.targetCount + ' 条记录' : '';
  const reason = ['failed', 'skipped'].includes(latest.status) && latest.message && latest.message !== scheduler.error
    ? `<p class="form-hint">${esc(latest.message)}</p>` : '';
  return `${waiting}<p class="form-hint">最近一次定时回采 · ${when(latest.startedAt)} · ${state}${count}</p>${reason}`;
}

function confirmationStatus({ confirmations }) {
  if (!confirmations?.count) return '';
  const { count, manual, nextEligibleAt } = confirmations;
  const retry = nextEligibleAt ? `其中 ${count - manual} 份将在 ${when(nextEligibleAt)} 起的空闲检查中补写。` : '';
  const check = manual ? `还有 ${manual} 份需要手动同步。` : '';
  return `<p class="form-hint" role="status">有 ${count} 份本地同步结果尚未写回。暂时不用重新回采。${retry}${check}</p>`;
}

const settingsKey = config => JSON.stringify([config.enabled, config.dailyTime, !!config.allowReviewWindows, config.firstDay]);
function trackingSettings({ config: saved, scheduler }, disabled, draft) {
  const config = draft?.value || saved;
  const locked = disabled ? 'disabled' : '';
  const conflict = draft && draft.base !== settingsKey(saved);
  const extra = config.enabled && config.allowReviewWindows === true;
  return `<div class="tracking-plan">
    <div class="tracking-rule">
      <label class="tracking-choice"><input type="checkbox" id="tracking-enabled" ${config.enabled ? 'checked' : ''} ${locked}>每天自动回采</label>
      <label class="tracking-time" for="tracking-daily-time">北京时间
        <input type="time" id="tracking-daily-time" value="${esc(config.dailyTime)}" ${locked}></label>
      <button type="button" class="button button-light" data-douyin-tracking="settings" ${conflict ? 'disabled' : locked}>保存回采安排</button>
    </div>
    <div class="tracking-extra">
      <label class="tracking-choice"><input type="checkbox" id="tracking-review-windows" ${extra ? 'checked' : ''} ${disabled || !config.enabled ? 'disabled' : ''} aria-describedby="tracking-extra-note">允许涨粉复盘额外打开创作者中心</label>
      <p id="tracking-extra-note" class="form-hint">默认只在每日排期开窗。勾选后，复盘可在发布后第 24、72 小时的采样时段内多次开窗。</p>
    </div>
    <div class="tracking-edits" ${draft ? '' : 'hidden'}>
      <span role="status">${conflict ? '其他页面已更改回采安排。请先载入新安排，再重新选择。' : '修改尚未保存，当前排期仍按已保存的安排执行。'}</span>
      <button type="button" class="button button-light" data-douyin-tracking="discard" ${locked}>${conflict ? '载入新安排' : '放弃修改'}</button>
    </div>
  </div>
  <p class="form-hint tracking-next">下次集中回采 · ${scheduler.nextRunAt ? when(scheduler.nextRunAt) : '未安排'}</p>`;
}

export function createDouyinTracking({ notify, refreshWorkspace }) {
  let snapshot, problem = '', loading = false, busy = false, planDraft;
  const drafts = new Map();
  const histories = new Map();
  const root = () => document.querySelector('#douyin-tracking-root');
  function readSettings() {
    const element = root();
    const enabled = element.querySelector('#tracking-enabled').checked;
    return { enabled, dailyTime: element.querySelector('#tracking-daily-time').value,
      allowReviewWindows: enabled && element.querySelector('#tracking-review-windows').checked };
  }
  function editSettings(value) {
    const base = planDraft?.base ?? settingsKey(snapshot.config);
    planDraft = base === settingsKey(snapshot.config) && settingsKey({ ...snapshot.config, ...value }) === base
      ? undefined : { value, base };
    const edits = root()?.querySelector('.tracking-edits');
    if (edits) edits.hidden = !planDraft;
  }
  function markup() {
    const disabled = busy || loading || snapshot?.scheduler.busy;
    const unsynced = snapshot?.records.filter(row => row.projectedSequence < row.sequence).length || 0;
    const header = `<div class="card-title"><h3>抖音审核与自动回采</h3><span class="pill">${snapshot?.scheduler.running ? snapshot.config?.enabled ? `每天 ${esc(snapshot.config.dailyTime)} 集中检查` : '自动回采已暂停' : '服务未运行'}</span></div>
      <p class="form-hint">每轮共用一个临时窗口，完成后关闭。立即回采会开窗，刷新状态只读本地记录。请保持电脑、本地服务和浏览器扩展运行。</p>
      ${snapshot?.config ? trackingSettings(snapshot, disabled, planDraft) : ''}
      ${snapshot ? batchStatus(snapshot) : ''}
      ${snapshot ? confirmationStatus(snapshot.scheduler) : ''}
      ${unsynced ? `<div class="form-actions"><button type="button" class="button button-light" data-douyin-tracking="sync-saved" ${disabled ? 'disabled' : ''}>同步本地回执（${unsynced}）</button><span class="form-hint">只用已保存的审核和效果数据补写工作区，不打开浏览器。</span></div>` : ''}
      <div class="form-actions"><button type="button" class="button button-green" data-douyin-tracking="check" ${disabled || !snapshot?.targets?.some(target => !target.bindingIssue && (target.boundWorkId || ['submitted', 'published'].includes(target.status))) ? 'disabled' : ''}>立即识别并回采作品</button><button type="button" class="button button-light" data-douyin-tracking="refresh" ${busy || loading ? 'disabled' : ''}>刷新状态</button></div>`;
    const warning = problem || snapshot?.scheduler.error;
    if (!snapshot) return `<section class="card">${header}<p role="status">${esc(problem || '正在读取回采状态…')}</p></section>`;
    const targets = snapshot.targets || [];
    const byRef = new Map(snapshot.records.map(row => [row.target.ref, row]));
    const rows = targets.map(target => {
      const match = byRef.get(target.ref);
      const record = match && target.boundWorkId && match.observation?.workId === target.boundWorkId &&
        match.observation.accountId === target.accountId ? match : null;
      const observation = record?.observation;
      const link = workLink(target.boundUrl, target.boundWorkId);
      const pending = record && record.projectedSequence < record.sequence;
      return `<article class="card" data-tracking-target="${esc(target.ref)}">
        <h4>${esc(target.title || '未命名作品')}</h4><p class="form-hint">${target.kind === 'daily' ? '每日生产' : '发布队列'} · 抖音号 ${esc(target.accountId)} · 提交 ${when(target.submitStartedAt)}</p>
        ${target.bindingIssue ? `<p class="form-error" role="status">${esc(target.bindingIssue)}</p>` : target.boundWorkId
          ? `<p>${link ? `<a href="${esc(link)}" target="_blank" rel="noopener noreferrer">查看已绑定作品 ${esc(target.boundWorkId)}</a>` : `作品 ${esc(target.boundWorkId)}`} · <b>${esc(reviewLabels[observation?.reviewState] || '等待回采')}</b></p>
             <p>播放 ${metric(observation?.metrics?.plays)} · 点赞 ${metric(observation?.metrics?.likes)} · 评论 ${metric(observation?.metrics?.mComments)} · 完播 ${metric(observation?.metrics?.completion, '%')}</p>
             <p>分享 ${metric(observation?.metrics?.shares)} · 收藏 ${metric(observation?.metrics?.saves)} · 作品吸粉 ${metric(observation?.metrics?.followers)}</p>
             <p class="form-hint">${record?.binding?.source === 'automatic' ? '自动核实绑定 · ' : record?.binding?.source === 'manual' ? '通过提供的链接核实绑定 · ' : ''}最近观察 ${when(observation?.observedAt)}${pending ? ' · 效果记录待同步' : ''}</p>
             ${sampleHistory(record, histories.get(target.ref))}
             <button type="button" class="button button-light" data-douyin-tracking="check-one" ${disabled ? 'disabled' : ''}>回采这条作品</button>`
          : `<p class="form-hint">${target.status === 'uncertain' ? '提交结果不确定，请先核实作品。提供完整链接后可继续回采。' : '等待自动识别。作品尚不可见或存在多个匹配时会保留未绑定状态；也可提供链接辅助核实。'}</p>
             ${target.status === 'uncertain' ? '' : `<button type="button" class="button button-light" data-douyin-tracking="check-one" ${disabled ? 'disabled' : ''}>立即识别这条作品</button>`}
             <div class="field"><label for="work-url-${esc(target.ref)}">手动核实作品链接</label><input type="url" data-tracking-url id="work-url-${esc(target.ref)}" placeholder="https://www.douyin.com/video/…" value="${esc(drafts.get(target.ref) || '')}" ${disabled ? 'disabled' : ''}></div>
             <button type="button" class="button button-green" data-douyin-tracking="bind" ${disabled ? 'disabled' : ''}>核实并绑定作品</button>`}
        ${record?.projectionError ? `<p class="form-error">${esc(record.projectionError)}</p>` : ''}
      </article>`;
    }).join('');
    return `<section class="card">${header}${warning ? `<p class="form-error" role="status">${esc(warning)}</p>` : ''}<p class="form-hint">“—”表示平台未提供该指标。提交成功与审核通过分别记录。</p></section>
      ${targets.length ? `<div class="grid grid-2">${rows}</div>` : '<section class="card"><p>还没有可核实的提交记录。已提交且保留账号与提交凭据的作品会显示在这里。</p></section>'}`;
  }
  function paint() { const element = root(); if (element) element.innerHTML = markup(); }
  async function load() {
    if (!root() || loading || busy) { paint(); return; }
    loading = true; paint();
    try { snapshot = await panel(''); problem = ''; }
    catch (error) { problem = error.message; }
    finally { loading = false; paint(); }
  }
  document.addEventListener('toggle', event => {
    const details = event.target;
    if (!details.isConnected || !details.matches?.('details.tracking-history')) return;
    const ref = details.closest('[data-tracking-target]')?.dataset.trackingTarget;
    if (ref) histories.set(ref, { key: details.querySelector('select')?.value, open: details.open });
  }, true);
  document.addEventListener('change', event => {
    const select = event.target;
    if (!select.matches?.('[data-tracking-metric]') || !Object.hasOwn(labels, select.value)) return;
    const container = select.closest('[data-tracking-target]'), ref = container?.dataset.trackingTarget;
    const record = ref && snapshot?.records.find(row => row.target.ref === ref);
    const target = ref && snapshot?.targets.find(row => row.ref === ref);
    if (!record?.observation || record.observation.workId !== target?.boundWorkId || record.observation.accountId !== target?.accountId) return;
    const setting = { open: true, key: select.value };
    histories.set(ref, setting);
    select.closest('details').outerHTML = sampleHistory(record, setting);
    container.querySelector('[data-tracking-metric]')?.focus({ preventScroll: true });
  });
  document.addEventListener('input', event => {
    if (busy || loading || !snapshot) return;
    if (event.target.id === 'tracking-enabled') {
      const extra = root()?.querySelector('#tracking-review-windows');
      if (extra) {
        extra.disabled = !event.target.checked;
        if (extra.disabled) extra.checked = false;
      }
    }
    if (['tracking-enabled', 'tracking-review-windows', 'tracking-daily-time'].includes(event.target.id)) {
      editSettings(readSettings());
      return;
    }
    if (!event.target.matches('[data-tracking-url]')) return;
    const ref = event.target.closest('[data-tracking-target]')?.dataset.trackingTarget;
    if (ref) drafts.set(ref, event.target.value);
  });
  document.addEventListener('click', async event => {
    const button = event.target.closest('[data-douyin-tracking]');
    if (!button || button.disabled || busy || loading) return;
    const action = button.dataset.douyinTracking;
    if (action === 'refresh') { await load(); return; }
    if (action === 'discard') { planDraft = undefined; paint(); return; }
    const targetRef = button.closest('[data-tracking-target]')?.dataset.trackingTarget;
    if (!snapshot || snapshot.scheduler.busy || !['check', 'check-one', 'bind', 'settings', 'sync-saved'].includes(action)) return;
    if (['check-one', 'bind'].includes(action) && !targetRef) { notify('未找到这条提交记录，请先刷新状态。'); return; }
    if (targetRef && snapshot.targets.find(row => row.ref === targetRef)?.bindingIssue) { notify('请先核对原始作品回执。'); return; }
    if (action === 'settings' && planDraft && planDraft.base !== settingsKey(snapshot.config)) {
      notify('回采安排已变化，请先载入新安排。'); return;
    }
    const settings = action === 'settings' ? readSettings() : null;
    if (settings) {
      editSettings(settings);
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(settings.dailyTime)) { notify('请先填写有效的回采时间。'); return; }
    }
    const workURL = action === 'bind' ? workLink(drafts.get(targetRef)) : '';
    if (action === 'bind' && !workURL) { notify('请填写包含作品编号的抖音完整链接。'); return; }
    busy = true; problem = ''; paint();
    try {
      if (action === 'sync-saved') {
        snapshot = await panel('/sync-saved', {
          method: 'POST', headers: { 'If-Match': snapshot.revision }, body: '{}', signal: AbortSignal.timeout(60000),
        });
        const rows = snapshot.result.projections;
        problem = rows.filter(row => row.error).map(row => row.error).join('。');
        if (rows.some(row => row.applied)) await refreshWorkspace();
        const left = snapshot.records.filter(row => row.projectedSequence < row.sequence).length;
        notify(left ? `还有 ${left} 份回执待同步，请核对记录。` : '本地回执已同步');
        return;
      }
      if (action === 'settings') {
        snapshot = await panel('/settings', { method: 'POST', headers: { 'If-Match': snapshot.revision }, body: JSON.stringify(settings) });
        planDraft = undefined;
        notify('每日集中回采安排已保存');
        return;
      }
      snapshot = await panel('/' + (action === 'bind' ? 'bind' : 'check'), {
        method: 'POST', body: JSON.stringify(action === 'bind' ? { targetRef, workURL } : targetRef ? { targetRef } : {}),
        signal: AbortSignal.timeout(300000),
      });
      if (action === 'bind') drafts.delete(targetRef);
      await refreshWorkspace();
      const errors = [...(snapshot.result?.results || []), ...(snapshot.result?.projections || [])].filter(item => item.error);
      problem = errors.map(item => item.error).join('；') || snapshot.scheduler.error || '';
      const unresolved = (snapshot.result?.results || []).some(item => item.unresolved);
      const automaticallyBound = (snapshot.result?.results || []).some(item => item.automaticallyBound);
      notify(unresolved ? '部分作品暂未核实，已保留原状态和数据' : problem ? '检查已完成，部分作品需要处理' : action === 'bind' || automaticallyBound ? '作品已核实绑定，后续自动回采' : '回采检查完成');
    } catch (error) {
      problem = error.message; notify(problem);
      // A write may have succeeded before the connection was lost. Refresh
      // from the local ledger only, without repeating the original action.
      try { snapshot = await panel(''); } catch {}
    }
    finally { busy = false; paint(); }
  });
  return { mount: load };
}
