import { esc, dialog, download } from './workspace-ui.js';
import { reviewCopyPanel, localCopyPanel } from './review-draft-copy.js';
import { automationStatuses, browserUploadReview, canEditPublication, canArchivePublication, needsPublicationReview, needsManualReview, blocksQueuePublication, hasWorkBinding, inReviewWindow, openApiText, creatorPackageRun, validatePublishText } from '../shared/automation-model.mjs';
import { openApiState as bindingState, declarationName } from './editorial-model.js';
import { attachPackageNotes, downloadCreatorPackage } from './post-pack.js';
import { videoIntake, chooseVideos } from './automation-import.js';
import { confirmedApproval, mergeQueueRows, queueItems, queueToolbar, organizeOptions, organizeMarkup } from './automation-queue.js';
import { reviewDraft, settingsDraft, readSettingsDraft, saveSettingsDraft, settingsImpact } from './automation-draft.js';

const when = value => value ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '尚未排期';
const size = bytes => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const previewText = (title, caption) => [title.trim(), caption.trim()].filter(Boolean).join('\n');
const guide = '<a class="text-link" href="/api/automation/openapi/guide" target="_blank" rel="noopener noreferrer">查看接入指南 ↗</a>';

// Stream the original through a local checksum while the browser reads its
// metadata. No file contents or paths are included in this request.
async function verifyVideo(id, revision, signal) {
  const response = await fetch(`/api/automation/items/${id}/review-asset`, {
    headers: { 'If-Match': revision }, signal, cache: 'no-store'
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message || '无法核对本地视频，请刷新后重试。');
  if (!/^[a-f0-9]{64}$/.test(result.sha256) || typeof result.duplicate !== 'boolean' ||
    result.requiredDeclaration !== undefined && !['ai-generated','external-source'].includes(result.requiredDeclaration))
    throw new Error('本地视频校验结果无效，请刷新后重试。');
  return result;
}

export function createAutomationWorkspace({ notify }) {
  let snapshot = null, browsers = [], loading = false, operation = false, problem = '', filter = 'active', page = 1, settingsDirty = false;
  let settingsCache = null, settingsStored = true, scan = null, search = '', change = 0;
  async function api(path = '', body, revision = snapshot?.revision, reuseRows = false) {
    // A read started before a mutation must not overwrite the newer response,
    // even if the mutation failed and only an error is currently displayed.
    if (body !== undefined) change++;
    const headers = body !== undefined ? { 'Content-Type': 'application/json', 'If-Match': revision || 'missing' }
      : reuseRows && revision ? { 'X-Doufeng-Queue-Revision': revision } : {};
    const response = await fetch('/api/automation' + path, {
      method: body === undefined ? 'GET' : 'POST', headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(path === '/connect' ? 150000 : path.includes('/approve') ? 15 * 60000 : 60000)
    });
    const result = await response.json(); if (!response.ok) throw Object.assign(new Error(result.message || '操作未完成'), { status: response.status }); return result;
  }
  const current = item => inReviewWindow(item, snapshot.config);
  const canEdit = item => !snapshot.workspaceMismatch && current(item) && canEditPublication(item);
  const official = () => snapshot.config.publishChannel === 'openapi';
  const connectionWarning = () => !official() && snapshot.config.reviewSince && snapshot.config.browserId && snapshot.browserConnected === false
    ? '<p class="form-hint" role="status"><b>发布浏览器未连接。</b>请在原浏览器启用 BrowserSkill 本机连接，再点“刷新浏览器列表”。</p>' : '';
  const openApiState = () => bindingState(snapshot, {dirty: settingsDirty});
  function channelMarkup() {
    const { config: c, openApi: auth } = snapshot;
    if (!official() && !auth) return '';
    const { label, ready, bound, reason } = openApiState();
    return `<div class="automation-account automation-channel">
      <div class="card-title"><h3>抖音官方 OpenAPI</h3><span class="pill ${bound ? 'green' : 'orange'}">${label}</span></div>
      ${c.accountId ? `<p>目标抖音号 <strong>${esc(c.accountId)}</strong></p>` : ''}
      ${auth?.accountId && c.accountId !== auth.accountId ? `<p>授权抖音号 <strong>${esc(auth.accountId)}</strong></p>` : ''}
      ${auth?.accountKey ? `<p>账号指纹 <code>${esc(auth.accountKey)}</code></p>` : ''}
      ${bound ? `<p class="form-hint">${auth.canQuery ? '已授权查询作品状态。缺少公开回执时需要手动核实。' : '未授权查询作品状态，投稿后请在抖音核实是否公开。'}</p>` : ''}
      ${ready && auth.needsRefresh ? '<p>执行前将自动刷新授权。</p>' : auth?.expiresAt && Number.isFinite(Date.parse(auth.expiresAt)) ? `<p>授权到期 ${when(auth.expiresAt)}</p>` : ''}
      ${reason ? `<p class="form-hint" role="status">${esc(reason)}</p>` : ''}
      <div class="row-actions">
        ${ready && !bound ? `<button type="button" class="button button-green" data-auto="openapi" ${reason ? 'disabled' : ''}>${official() ? '核对并绑定' : '切换到官方通道'}</button>` : ''}
        ${guide}
      </div></div>`;
  }
  function confirmOpenApi() {
    const { ready, bound, reason } = openApiState();
    if (!ready || bound || reason) return;
    const { revision, openApi: { accountId, accountKey } } = snapshot;
    const el = dialog('绑定抖音官方发布通道', `<div class="automation-review-details">
      <p>目标抖音号 <strong>${esc(accountId)}</strong></p>
      <p>账号指纹 <code>${esc(accountKey)}</code></p></div>
      <p>绑定后只通过官方接口投稿。这里只绑定账号，作品仍需逐条批准和排期。</p>
      <form><label class="check-row"><input type="checkbox" name="confirmed" required>我已核对目标抖音号和账号指纹，确认绑定。</label>
      <p class="form-error" role="alert"></p><button type="submit" class="button button-green">确认绑定</button></form>`);
    const error = el.querySelector('.form-error');
    el.querySelector('form').onsubmit = async event => {
      event.preventDefault(); event.stopPropagation();
      if (operation || event.submitter?.disabled) return;
      if (!Object.fromEntries(new FormData(event.target)).confirmed) { error.textContent = '请先核对抖音号和指纹。'; return; }
      const auth = snapshot.openApi;
      if (snapshot.revision !== revision || auth?.accountKey !== accountKey || auth?.accountId !== accountId || openApiState().reason) {
        error.textContent = '授权信息已变化，请关闭后刷新状态。'; return;
      }
      operation = true;
      if (event.submitter) event.submitter.disabled = true;
      try {
        snapshot = await api('/openapi', { accountKey, accountId, confirmed: true }, revision);
        problem = ''; el.close(); update(); notify('已绑定官方发布通道，尚未批准作品');
      } catch (err) { error.textContent = err.message; }
      finally { operation = false; if (event.submitter) event.submitter.disabled = false; }
    };
  }
  function publishingStatus() {
    if (!snapshot.config.enabled) return '自动发布已暂停';
    if (snapshot.workspaceMismatch) return '请核对发布工作区';
    if (snapshot.items.some(row => blocksQueuePublication(row, snapshot.config))) return '需核实上传或投稿记录';
    if (snapshot.scheduleProblem) return '排期检查异常';
    if (snapshot.dailyConflict) return '每日生产占用中';
    if (official() && !openApiState().bound) return '调度待命 · ' + openApiState().label;
    if (!snapshot.config.reviewSince && !official()) return '每日自动发布已开启';
    if (!snapshot.scheduler.running) return '调度未就绪';
    if (snapshot.items.some(i => current(i) && i.status === 'running')) return '正在发布';
    return snapshot.items.some(i => current(i) && i.status === 'approved') ? '自动发布已开启 · 已排期' : '自动发布已开启 · 待命';
  }
  const view = () => `<div class="page-head"><div><p class="eyebrow">DAILY PUBLISH</p><h1>每日自动发布</h1><p>本地视频提前审好，到点发布到指定抖音账号。</p></div><button class="button button-light" data-auto="refresh">刷新状态</button></div><div id="automation-root">${markup()}</div>`;
  function markup() {
    if (!snapshot) return `<div class="card empty" role="status">${esc(problem || '正在读取自动发布设置…')}</div>`;
    const c = snapshot.config, settings = settingsCache?.data || c;
    if (scan && (scan.folder !== c.folder || scan.since !== c.reviewSince || scan.account !== c.accountId)) {
      scan = null;
      if (filter === 'added') { filter = 'active'; page = 1; }
    }
    const items = snapshot.items.filter(item => !item.queueArchivedAt && current(item));
    const approved = items.filter(i => i.status === 'approved' && !needsManualReview(i)).length;
    const review = items.filter(needsManualReview).length, unresolved = snapshot.items.filter(row => blocksQueuePublication(row, c)).length;
    const scoped = !!c.reviewSince, viaApi = official();
    const active = c.enabled && !unresolved && !snapshot.workspaceMismatch && !snapshot.dailyConflict && ((!scoped && !viaApi) || snapshot.scheduler.running) && (!viaApi || openApiState().bound);
    if (locatePage && snapshot.items.some(i => i.id === recordId && i.queueArchivedAt)) filter = 'archived';
    else if (locatePage && scoped && snapshot.items.some(i => i.id === recordId && !current(i))) filter = 'history';
    const events = scoped ? snapshot.events.filter(e => current({ createdAt: e.at })) : snapshot.events;
    const steps = viaApi || snapshot.workspaceMismatch ? '' : scoped
      ? '<span>① 选择视频并识别账号</span><span>→</span><span>② 开启调度待命</span><span>→</span><span>③ 预览并批准作品和排期</span><span>→</span><span>④ 到点发布</span>'
      : '<span>① 选择视频或扫描文件夹</span><span>→</span><span>② 识别抖音账号</span><span>→</span><span>③ 预览并批准内容</span><span>→</span><span>④ 开启每日发布</span>';
    const choices = browsers.some(b => b.id === settings.browserId) || !settings.browserId ? browsers : [{ id: settings.browserId, name: '已保存的浏览器 · ' + settings.browserId }, ...browsers];
    return `${steps ? `<div class="automation-steps">${steps}</div>` : ''}${problem ? `<div class="notice orange automation-status" role="alert">${esc(problem)}</div>` : ''}${snapshot.scheduler.error ? `<div class="notice orange automation-status">${esc(snapshot.scheduler.error)}</div>` : ''}
      ${snapshot.scheduler.windowWait ? `<div class="notice orange automation-status" role="status">${esc(snapshot.scheduler.windowWait)} 排期仍在等待，超过原定时间 ${esc(snapshot.scheduler.lateMinutes)} 分钟会跳过。</div>` : ''}
      ${snapshot.scheduler.executionWait ? `<div class="notice orange automation-status" role="status">${esc(snapshot.scheduler.executionWait)} 系统会在原排期后 ${esc(snapshot.scheduler.lateMinutes)} 分钟内再次检查，超时跳过。</div>` : ''}
      <div class="card automation-intro"><div>
        <span class="pill ${active ? 'green' : 'orange'}">${publishingStatus()}</span>${connectionWarning()}
        ${snapshot.workspaceMismatch ? `<p class="form-hint" role="alert">当前工作区与发布队列的绑定无法匹配。请切回「${esc(c.openApiWorkspace || c.reviewWorkspace)}」后刷新。现在仍可查看记录和暂停队列。</p>` :
          snapshot.scheduleProblem ? `<p class="form-hint" role="alert">${esc(snapshot.scheduleProblem)} 仍可查看历史、编辑文案和暂停队列。请保留原记录，在<a href="#production">每日生产</a>中检查，恢复后刷新。</p>` :
          snapshot.dailyConflict ? '<p class="form-hint" role="status">每日生产正在启用或有待核实记录。仍可编辑文案，请先在每日生产中处理后再批准排期。</p>' : ''}
        <p>每天 <b>${esc(c.dailyTime)}</b> · 北京时间 · 最多 1 条 · 已批准 ${approved} 条 / 待审批 ${items.filter(canEditPublication).length} 条${review ? ` / 待核实 ${review} 条` : ''}</p>
        ${unresolved ? `<p class="form-hint" role="status">请先核实 ${unresolved} 条上传或投稿记录${unresolved > review ? '（含历史记录）' : ''}，再开启发布。<button type="button" class="text-link" data-auto="show-verify">查看待核实记录</button></p>` : ''}
        ${scoped || viaApi ? '<p>只发布你在豆蜂手动批准并排期的作品。未批准时保持待命。</p>' : ''}
        ${scoped ? `<p class="form-hint">从 ${esc(c.reviewSince)} 起接收新任务，之前的记录可在“历史与回执”查看。</p>` : ''}
        <p class="form-hint">${viaApi ? '仅通过官方接口投稿，请保持电脑和豆蜂服务运行。' : '请保持电脑、豆蜂服务和已登录的浏览器运行。'}错过 10 分钟不补发，结果不明确时暂停并等待核实。</p>
      </div><button class="button ${c.enabled ? 'button-light automation-pause' : 'button-green'}" data-auto="toggle" ${!c.enabled && (unresolved || snapshot.workspaceMismatch || settingsDirty || snapshot.dailyConflict || !scoped && !viaApi && !approved) ? 'disabled' : ''}>${c.enabled ? '暂停自动发布' : '开启自动发布'}</button></div>
      <div class="automation-layout"><section class="card automation-settings">
        ${snapshot.workspaceMismatch ? `<h3>发布设置 · 只读</h3><p class="form-hint">绑定工作区 ${esc(c.openApiWorkspace || c.reviewWorkspace)}</p><p>目标抖音号 ${esc(c.accountId || '待核对')}</p>` : `
        ${viaApi ? channelMarkup() : ''}
        <div class="card-title"><h3>日常设置</h3><span class="pill">本机保存</span></div>
        <form id="automation-settings">
          <div class="field"><label for="auto-folder">扫描文件夹${snapshot.capabilities?.importVideo ? '（选填）' : ''}</label><input id="auto-folder" name="folder" value="${esc(settings.folder)}" placeholder="例如 D:\\视频待发布" maxlength="2000"><small>${snapshot.capabilities?.importVideo ? '直接选择视频无需填路径。' : ''}只扫描当前目录，不移动原文件。</small></div>
          <div class="field"><label for="auto-time">每天发布时间（北京时间）</label><input id="auto-time" name="dailyTime" type="time" value="${esc(settings.dailyTime)}" required></div>
          ${viaApi ? '' : `<div class="field"><label for="auto-browser">用于发布的浏览器</label><select id="auto-browser" name="browserId"><option value="">请连接并选择浏览器</option>${choices.map(b => `<option value="${esc(b.id)}" ${settings.browserId === b.id ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select></div>`}
          <div class="row-actions">${viaApi ? '' : '<button type="button" class="button button-light" data-auto="browsers">刷新浏览器列表</button>'}<button type="submit" class="button button-green">保存设置</button></div>
          <div class="auto-settings-note${settingsDirty ? ' changed' : ''}">
            <p class="form-hint" role="status">${settingsImpact(snapshot, settingsCache, settingsStored)}</p>
            <button type="button" data-auto="discard-settings" class="text-link" ${settingsDirty ? '' : 'hidden'}>恢复已保存的设置</button>
          </div>
        </form>
        ${viaApi ? '' : `<div class="automation-account"><b>${c.accountId ? `目标抖音号：${esc(c.accountId)}` : '尚未识别抖音账号'}</b><small>${c.verifiedAt ? `上次检查：${when(c.verifiedAt)}` : '先在 Chrome / Edge 登录抖音创作者中心并连接 BrowserSkill。'}</small></div>
          <button class="button button-light" data-auto="connect" ${!c.browserId || settingsDirty || unresolved ? 'disabled' : ''}>检查浏览器与账号</button>
          <p class="form-hint">只读取账号并检查上传入口。登录、扫码和验证码由你在浏览器中完成。</p>${channelMarkup()}`}`}
      </section>
      <section class="card"><div class="card-title"><h3>视频发布队列</h3><span class="pill">${scoped ? '本期 ' : ''}${items.length} 条</span></div>
        ${snapshot.capabilities?.importVideo && !snapshot.workspaceMismatch ? videoIntake() : ''}
        ${queueToolbar({ config: c, settingsDirty, filter, search, scan, readOnly: snapshot.workspaceMismatch,
          items: snapshot.items, organize: snapshot.capabilities?.organizeQueue })}
        <div id="automation-items">${itemsMarkup()}</div></section></div>
      <section class="card automation-log"><div class="card-title"><h3>最近执行记录</h3><small>每 15 秒检查到期任务</small></div>${events.slice(-10).reverse().map(e => `<article><small>${when(e.at)}</small><p>${esc(e.message)}</p></article>`).join('') || '<p class="muted">设置、审批和执行结果会记录在这里。</p>'}<p class="form-hint">审批时会保存视频副本。迁移时请复制整个 runtime 目录；“数据管理”的工作区 JSON 不包含此队列和视频文件。</p></section>`;
  }
  let recordId='', locatePage=false;
  function itemsMarkup() {
    const items = queueItems(snapshot.items, snapshot.config, filter, search, scan?.newIds);
    if(locatePage){
      const at=items.findIndex(i=>i.id===recordId);
      if(at>=0){page=Math.floor(at/10)+1;locatePage=false;}
    }
    const pages = Math.max(1, Math.ceil(items.length / 10)); page = Math.min(page, pages);
    if (!items.length && search.trim()) return '<div class="automation-empty" role="status">当前列表没有匹配的记录。<button type="button" class="text-link" data-auto="clear-search">清除搜索</button></div>';
    if (!items.length && filter === 'verify') return '<div class="automation-empty">没有需要人工核实的记录</div>';
    if (!items.length && filter === 'review') return '<div class="automation-empty">没有待核实或待审核的记录</div>';
    if (!items.length && filter === 'archived') return '<div class="automation-empty">没有已归档的记录。归档仅整理列表，不删除文件。</div>';
    if (!items.length && snapshot.config.reviewSince && ['history', 'approved'].includes(filter)) {
      return `<div class="automation-empty">${filter === 'history' ? '暂无历史记录或提交回执' : '暂无已批准的排期'}</div>`;
    }
    if (!items.length) return '<div class="automation-empty"><b>这里暂时没有视频</b><p>选择本机视频，或保存文件夹后扫描。预览和编辑不会直接发布。</p></div>';
    const resultCount = search.trim() ? `<p class="automation-count" role="status">找到 ${items.length} 条记录</p>` : '';
    return resultCount + items.slice((page - 1) * 10, page * 10).map(itemMarkup).join('') + `<div class="pagination"><button class="button button-light" data-auto="previous" ${page <= 1 ? 'disabled' : ''}>上一页</button><span>${page} / ${pages}</span><button class="button button-light" data-auto="next" ${page >= pages ? 'disabled' : ''}>下一页</button></div>`;
  }
  function itemMarkup(item) {
    const review = needsPublicationReview(item), upload = browserUploadReview(item);
    const label = item.sourceIssue ? '需核对原稿' : upload === 'draft' ? '已上传 · 待核对草稿' : upload ? '上传结果待核实'
      : review && item.status !== 'submitted' && item.status !== 'uncertain' ? '投稿结果待核实' : automationStatuses[item.status];
    const tone = item.sourceIssue || needsManualReview(item) ? 'orange' : ['approved', 'published', 'submitted'].includes(item.status) ? 'green'
      : ['failed', 'uncertain', 'missed'].includes(item.status) ? 'orange' : '';
    const editable = canEdit(item), declaration = official() && editable && declarationName(item);
    const draftOpen = editable && reviewDraft(item, snapshot.config).read();
    const action = !editable ? '查看内容' : snapshot.dailyConflict || official() && (declaration || !openApiState().bound) ? '预览 / 编辑' : '预览 / 编辑 / 审批';
    return `<article class="automation-item${recordId && item.id === recordId ? ' df-located' : ''}">
      <div class="chip-list"><span class="pill ${tone}">${label}</span>
        ${current(item) ? '' : '<span class="pill">历史记录 · 不再排期</span>'}
        <span class="pill">${size(item.sourceSize)}</span>
        ${draftOpen ? '<span class="pill orange">文案未保存</span>' : ''}
        ${item.queueArchivedAt ? `<span class="pill">已归档 · ${esc(when(item.queueArchivedAt))}</span>` : ''}
        ${declaration ? `<span class="pill orange">${declaration}声明 · 官方通道暂不支持</span>` : ''}</div>
      <h3>${esc(item.title)}</h3><small>${esc(item.fileName)}</small>
      <p>计划：${when(item.scheduledAt)}${item.approval ? ` · 抖音号 ${esc(item.approval.accountId)}` : ''}</p>
      ${item.sourceIssue || item.message ? `<p>${esc(item.sourceIssue || item.message)}</p>` : ''}
      ${upload ? '<p>请先查看抖音草稿箱和作品管理，系统不会重复上传。</p>' : ''}
      ${review && item.observedSubmission ? '<p>已有续交记录，请使用原提交意图核对回执。</p>' : ''}
      <div class="row-actions"><button class="button button-light" data-auto="review" data-id="${item.id}">${action}</button>
        ${!snapshot.workspaceMismatch && snapshot.capabilities?.organizeQueue && !draftOpen && canArchivePublication(item) ?
          `<button type="button" class="text-link" data-auto="organize" data-id="${item.id}">${item.queueArchivedAt ? '恢复到队列' : '归档'}</button>` : ''}
        ${!snapshot.workspaceMismatch && current(item) && !review && item.status === 'approved' ? `<button class="text-link" data-auto="cancel" data-id="${item.id}">撤销批准</button>` : ''}
        ${!snapshot.workspaceMismatch && review && !item.observedSubmission ? `<button class="button button-light" data-auto="reconcile" data-id="${item.id}">${upload ? '核实草稿与投稿' : '核实发布结果'}</button>` : ''}
        ${item.status === 'published' && /^https:\/\/(?:www\.|v\.)?douyin\.com\//.test(item.publishedUrl || '') ? `<a class="text-link" href="${esc(item.publishedUrl)}" target="_blank" rel="noopener noreferrer">查看作品 ↗</a>` : ''}
      </div></article>`;
  }
  function update() {
    const root = document.querySelector('#automation-root');
    if (!root) return;
    const details = root.querySelector('#auto-skipped');
    const showSkipped = details?.open, offset = details?.querySelector('ul')?.scrollTop;
    const focus = document.activeElement?.id;
    const selection = focus === 'auto-search' ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
    root.innerHTML = markup();
    if (showSkipped) {
      const list = root.querySelector('#auto-skipped');
      if (list) { list.open = true; list.querySelector('ul').scrollTop = offset; }
    }
    if (focus === 'auto-search' || focus === 'auto-filter') {
      const field = root.querySelector('#' + focus);
      field?.focus({ preventScroll: true });
      if (selection) field?.setSelectionRange(...selection);
    }
  }
  function filterItems() {
    page = 1;
    locatePage = false;
    document.querySelector('#automation-items').innerHTML = itemsMarkup();
  }
  function organize(item) {
    if (!snapshot.capabilities?.organizeQueue || snapshot.workspaceMismatch || document.querySelector('dialog[open]')) return;
    const revision = snapshot.revision;
    const restoring = item ? !!item.queueArchivedAt : filter === 'archived';
    const rows = item ? [item] : queueItems(snapshot.items, snapshot.config, filter, search, scan?.newIds);
    const { candidates, limit } = organizeOptions(snapshot, rows, restoring);
    if (!limit) { notify('队列已满，请先归档其他条目。'); return; }
    if (!candidates.length) { notify('当前列表没有可整理的记录，请检查筛选或尚未保存的编辑。'); return; }
    let busy = false;
    const el = dialog(restoring ? '恢复队列记录' : '归档队列记录',
      organizeMarkup(candidates, restoring, limit, !!item), { guard: () => !busy });
    const form = el.querySelector('form');
    const boxes = [...form.querySelectorAll('input[name=ids]')];
    const submit = form.querySelector('[type=submit]');
    const selected = () => boxes.filter(box => box.checked).map(box => box.value);
    function count() {
      const amount = selected().length;
      form.querySelector('[data-selection]').textContent = '已选 ' + amount + ' / ' + boxes.length + ' 条' +
        (limit < boxes.length ? '，本次最多 ' + limit + ' 条' : '');
      submit.disabled = busy || !amount || amount > limit;
    }
    form.onchange = count;
    if (!item) {
      form.querySelector('[data-select-batch]').onclick = () => { boxes.forEach((box, i) => { box.checked = i < limit; }); count(); };
      form.querySelector('[data-clear-batch]').onclick = () => { boxes.forEach(box => { box.checked = false; }); count(); };
    }
    count();
    form.onsubmit = async event => {
      event.preventDefault(); event.stopPropagation();
      const ids = selected();
      if (busy || operation || !ids.length || ids.length > limit) return;
      busy = operation = true;
      form.querySelectorAll('input,button').forEach(control => { control.disabled = true; });
      try {
        snapshot = await api('/organize', { action: restoring ? 'restore' : 'archive', ids, confirmed: true }, revision);
        problem = ''; recordId = ''; locatePage = false;
        el.close(); update();
        notify((restoring ? '已恢复 ' : '已归档 ') + ids.length + ' 条，发布状态未改变。');
      } catch (error) {
        form.querySelector('.form-error').textContent = error.message + ' 请关闭弹窗、刷新后核对当前记录。';
      } finally { busy = operation = false; }
    };
  }
  const refreshBlocked = () => document.hidden || !document.querySelector('#automation-root') ||
    document.querySelector('dialog[open], #automation-root :is(input, select, details):focus-within') ||
    settingsDirty || operation;
  const displayVersion = state => state && JSON.stringify([
    state.revision, state.scheduler, state.browserConnected, state.openApi, state.dailyConflict,
    state.suggestedAt, state.scheduleProblem, state.workspaceMismatch, state.capabilities,
    state.items?.filter(row => row.sourceIssue).map(row => [row.id, row.sourceIssue])
  ]);
  async function load(background = false) {
    if (loading || operation) return;
    loading = true;
    const started = change;
    const obsolete = () => started !== change || (background && refreshBlocked());
    try {
      const response = await api('', undefined, snapshot?.revision, background && !problem);
      if (obsolete()) return;
      const latest = mergeQueueRows(snapshot, response);
      if (latest.workspaceMismatch) {
        settingsCache = null; settingsDirty = false;
      } else if (!snapshot || snapshot.workspaceMismatch) {
        settingsCache = readSettingsDraft(latest.config);
        settingsDirty = !!settingsCache;
      } else if (settingsCache && settingsDraft(latest.config, settingsCache.data)?.base !== settingsCache.base) {
        clearSettings();
        notify('日常设置已在其他页面更新，已载入当前设置。');
      }
      const unchanged = background && !problem && displayVersion(latest) === displayVersion(snapshot);
      snapshot = latest;
      problem = '';
      if (!unchanged) update();
    } catch (error) {
      if (!obsolete()) { problem = error.message; update(); }
    } finally { loading = false; }
  }
  function clearSettings() {
    settingsCache = null; settingsDirty = false;
    settingsStored = saveSettingsDraft(null);
  }
  function captureSettings(form) {
    const values = Object.fromEntries(new FormData(form));
    change++;
    settingsCache = settingsDraft(snapshot.config, values);
    settingsDirty = !!settingsCache;
    settingsStored = saveSettingsDraft(settingsCache);
    const root = document.querySelector('#automation-root');
    if (!root) return;
    const c = snapshot.config;
    const hint = root.querySelector('.auto-settings-note');
    hint.classList.toggle('changed', settingsDirty);
    hint.querySelector('p').textContent = settingsImpact(snapshot, settingsCache, settingsStored);
    hint.querySelector('button').hidden = !settingsDirty;
    const disable = (action, disabled) => {
      const button = root.querySelector('[data-auto="' + action + '"]');
      if (button) button.disabled = disabled;
    };
    disable('scan', settingsDirty || !c.folder);
    const unresolved = snapshot.items.some(row => blocksQueuePublication(row, c));
    disable('connect', settingsDirty || !c.browserId || unresolved);
    disable('openapi', !!openApiState().reason);
    disable('toggle', !c.enabled && (unresolved || snapshot.workspaceMismatch || settingsDirty || snapshot.dailyConflict ||
      (!c.reviewSince && !official() && !snapshot.items.some(item => item.status === 'approved'))));
  }
  async function previewEdition(link,activeAccount,refresh) {
    if (link.disabled || operation || loading) return;
    const id=link.dataset.record,expected=link.dataset.previewRevision;
    link.disabled=true;
    try {
      const current=await api();
      if (!link.isConnected || document.querySelector('dialog[open]')) return;
      const item=current.items.find(entry=>entry.id===id);
      if (!expected || current.workspaceMismatch || current.revision!==expected || !current.capabilities?.creatorPackage ||
          current.config.openApiWorkspace!==activeAccount() || !creatorPackageRun(item,current.config)) {
        notify('这条送审稿或工作区有变化，已重新读取。');
        return refresh();
      }
      snapshot=current;
      const el=review(item);
      el.addEventListener('close',()=>{
        if (link.isConnected && snapshot?.revision!==expected) refresh();
      },{once:true});
    } catch (error) {
      if (link.isConnected) notify(error.message||'暂时无法读取本集，请刷新后重试。');
    } finally { link.disabled=false; }
  }
  function review(item) {
    const editable = canEdit(item), revision = snapshot.revision, scheduledAt = editable ? snapshot.suggestedAt : item.scheduledAt, accountId = editable ? snapshot.config.accountId : item.approval?.accountId;
    const viaApi = editable ? official() : item.approval?.publishChannel === 'openapi';
    const accountKey = editable ? snapshot.config.openApiAccountKey : item.approval?.accountKey;
    const declaration = declarationName(item);
    const mayDeclare = editable && !declaration;
    const draft = reviewDraft(item, snapshot.config);
    const restored = editable && draft.read();
    const originalConfig = snapshot.config;
    let refreshDraftCopy;
    let unconfirmed = null, requiredDeclaration = '';
    const declarationConflict = selection => requiredDeclaration && selection !== requiredDeclaration
      ? '本机相同视频已有声明，请选择原来的' + (requiredDeclaration === 'ai-generated' ? ' AI 生成' : '站外来源') + '声明。' : '';
    const blocked = proposed => {
      if (unconfirmed) return '上次审批结果尚未核实，请先查看原记录。';
      if (declarationConflict(proposed)) return declarationConflict(proposed);
      if (settingsDirty) return '日常设置尚未保存。请先保存或放弃更改，再核对账号和排期。';
      if (snapshot.scheduleProblem) return snapshot.scheduleProblem + ' 当前仍可保存文案。';
      if (snapshot.dailyConflict) return '请先暂停每日生产并核实原任务。当前仍可保存文案。';
      if (viaApi && declaration) return `必须保留“${declaration}”声明。官方通道暂不支持该声明，无法批准发布。`;
      if (viaApi && proposed) return '官方通道暂不支持所选声明，只能保存在本机，无法批准发布。';
      if (viaApi && item.sourceSize > 4 * 1024 ** 3) return '视频超过官方通道的 4 GB 上限，无法批准发布。';
      if (viaApi && (!official() || !openApiState().bound || accountKey !== snapshot.config.openApiAccountKey)) {
        return '请先在官方发布通道完成授权并核对绑定账号，再批准作品。';
      }
      if (!accountId) return '请先核对目标账号。';
      if (!scheduledAt || !Number.isFinite(Date.parse(scheduledAt))) return '当前没有可确认的排期，请刷新后核对。';
      return '';
    };
    const reason = item.sourceIssue || (editable ? blocked() : '');
    const verify = editable && snapshot.capabilities?.reviewAsset === true;
    const direct = verify && !item.sourceDraftId && !item.sourceProductionId && !item.sourceEditionId && !item.sourceProductId;
    let expectedSha256 = '', mediaError = '', metadata = '';
    const hasKit = editable && snapshot.capabilities?.creatorPackage && creatorPackageRun(item,snapshot.config);
    const preview = viaApi ? previewText(item.title, item.caption) : '';
    let tooLong = [...preview].length > 1000;
    const title = !editable ? current(item) ? '查看投稿记录' : '查看历史记录' : reason ? '预览视频和文案' : '预览并审批这条视频';
    const timing = reason && !item.sourceIssue ? '未排期' : editable ? '建议时间 '+when(scheduledAt)+'（北京时间）· 批准后生效'
      : scheduledAt ? '原排期 '+when(scheduledAt)+'（北京时间）' : '无排期记录';
    const summary = item.sourceIssue ? '需核对原稿' : editable ? reason ? '仅保存在本机' : '等待你确认' : automationStatuses[item.status] || '请核对记录';
    const context = `<div class="automation-review-status${reason?' is-held':''}" role="status">
      <strong>${esc(summary)}</strong> <span>${esc(timing)}</span>
      ${reason?`<p>${esc(reason)}</p>`:''}
    </div>`;
    const el = dialog(title, `
      ${context}
      <div class="automation-review-media">
      <video class="automation-review-video" controls playsinline preload="metadata" ${hasKit?`poster="/api/autopilot/media/${hasKit}/poster"`:''} src="/api/automation/media?id=${item.id}"></video>
      ${verify ? '<p class="automation-asset-check" role="status">正在核对视频版本和重复记录…</p><a hidden class="automation-match" target="_blank" rel="noopener noreferrer">查看原记录 ↗</a>' : ''}
      ${hasKit?`<div class="automation-kit">
        <button type="button" class="button button-light" data-creator-package>下载本地素材包</button>
        ${snapshot.capabilities.phonePickup?'<button type="button" class="button button-light" data-phone-pickup>手机取件</button>':''}
        <small role="status" data-kit-status>成片、封面、已保存文案和声明提醒。下载不会投稿。</small>
      </div>`:''}
      ${hasKit&&snapshot.capabilities.packageNotes?`<details class="automation-kit-notes" data-package-notes>
        <summary>核对并复制已保存文案</summary>
        <div data-saved-copy></div>
        <small role="status"></small>
      </details>`:''}
      <details class="automation-file"><summary>文件信息 · ${size(item.sourceSize)}</summary>
        <p>${esc(item.fileName)}</p>
        ${viaApi&&accountKey?`<p>账号指纹 <code>${esc(accountKey)}</code></p>`:''}
      </details>
      ${current(item)?'':'<p class="form-hint">历史记录仅供查看和核实，不能重新排期。</p>'}
      </div>
      <form id="automation-review">
        ${verify && item.sourceDraftId ? '<div class="auto-review-copy" hidden></div>' : ''}
        ${editable ? '<div class="auto-copy-note" hidden><span role="status"></span><button type="button" data-restore-copy>还原已保存内容</button></div>' : ''}
        ${verify ? '<div class="auto-recheck" hidden><p role="alert"></p><button type="button" class="button button-light" data-check-approval>重新核对审批记录</button></div>' : ''}
        <div class="field"><label for="auto-title">作品标题（最多 30 字）</label><input id="auto-title" name="title" value="${esc(item.title)}" maxlength="60" required ${editable ? '' : 'readonly'}></div>
        <div class="field"><label for="auto-caption">发布文案与话题（最多 1000 字）</label><textarea id="auto-caption" name="caption" maxlength="2000" rows="5" ${editable ? '' : 'readonly'}>${esc(item.caption)}</textarea></div>
        ${direct ? '<div class="auto-copy-suggestion" hidden></div>' : ''}
        ${mayDeclare ? `<div class="field auto-declaration">
          <label for="auto-declaration">内容声明</label>
          <select id="auto-declaration" name="contentDeclaration" aria-describedby="auto-declaration-note" autocomplete="off">
            <option value="">无需额外声明</option><option value="ai-generated">AI 生成</option>
            <option value="external-source">转载信息（站外来源）</option>
          </select>
          <small id="auto-declaration-note" role="status">按视频实际来源选择，保存后将保留所选声明。</small>
        </div>` : declaration ? `<p class="auto-locked-declaration">已保留内容声明 · ${esc(declaration)}</p>` : ''}
        <div class="automation-review-details">
          <p><b>目标抖音号 ${esc(accountId || '尚未识别')}</b>${viaApi ? ' · 官方 OpenAPI' : ''}</p>
          ${viaApi ? `${reason?'':'<p>公开发布 · 封面由平台默认选取 · 提交后由平台审核</p>'}
            <details${reason?'':' open'}><summary><b>${reason?'合并文案预览':'最终发布文案'}</b> <small class="automation-text-count">${[...preview].length} / 1000 字（含换行）</small></summary><p class="automation-final-text">${esc(preview)}</p></details>`
            : `<p>内容可见范围为公开发布。平台仍会审核。</p>
            ${declaration === 'AI 生成' ? '<p>通过创作者中心发布，提交前检查“内容由 AI 生成”声明。</p>' : ''}${connectionWarning()}`}
        </div>
        ${editable && !reason ? `<label class="check-row"><input type="checkbox" name="reviewed">我已看过视频，确认素材权利和文案，允许向抖音号 ${esc(accountId)} 于 ${esc(when(scheduledAt))}（北京时间）自动发布此条内容。</label>` : ''}
        <p class="form-error" role="alert"></p>
        <div class="form-actions">${editable ? `<button type="submit" value="save" class="button button-light">仅保存文案</button><button type="submit" value="approve" class="button button-green" ${reason || tooLong || verify ? 'disabled' : ''}>批准此视频和排期</button>` : ''}</div>
      </form>`, { wide: true, guard: () => {
        if (busy) return false;
        if (unconfirmed || !editable || !edited()) return true;
        if (!confirm('放弃这条视频尚未保存的文案和声明？')) return false;
        draft.clear();
        return true;
      } });
    const form = el.querySelector('form');
    const proposed = () => mayDeclare && form.elements?.contentDeclaration?.value || '';
    const kit = hasKit && el.querySelector('[data-creator-package]');
    let busy = false;
    const mediaBlock = () => mediaError || (verify && (!expectedSha256 || !metadata) ? '正在核对本地视频，请稍候。' : '');
    const refreshApproval = () => {
      if (!editable) return;
      const selection = proposed(), unsupported = viaApi && !!selection;
      const locked = !!blocked(selection) || !!mediaBlock() || tooLong;
      el.querySelector('[value=approve]').disabled = busy || locked;
      const saveButton = el.querySelector('[value=save]');
      const mismatch = declarationConflict(selection);
      saveButton.disabled = busy || !!unconfirmed || !!mismatch || !!(verify && selection && !expectedSha256 && !mediaError);
      saveButton.textContent = selection ? '保存文案和声明' : '仅保存文案';
      if (mayDeclare && form.elements?.contentDeclaration) {
        form.elements.contentDeclaration.disabled = busy || !!unconfirmed;
        const note = el.querySelector('#auto-declaration-note');
        const hint = requiredDeclaration ? '已按本机相同视频保留原声明。' : '';
        note.textContent = mismatch || hint + (!selection ? '按视频实际来源选择，保存后将保留所选声明。' :
          unsupported ? '官方通道暂不支持所选声明。保存后将保留该声明，只能在本机查看和编辑。' :
          '保存后不能移除或改选，投稿前将核对' + (selection === 'ai-generated' ? ' AI 生成声明。' : '转载信息和站外来源。'));
        note.classList?.toggle('is-held', unsupported || !!mismatch);
      }
      const consent = form.elements?.reviewed;
      if (consent) {
        consent.disabled = busy || locked;
        if (locked) consent.checked = false;
      }
      if (verify) {
        const progress = el.querySelector('.automation-asset-check');
        const status = el.querySelector('.automation-review-status');
        status.classList.toggle('is-held', !!(unconfirmed || mediaError || unsupported || mismatch || reason));
        status.querySelector('strong').textContent = unconfirmed ? '审批结果待核实' : unsupported ? '仅保存在本机' : mediaError ? '暂时无法批准' : metadata && expectedSha256 ? summary : '正在核对视频';
        status.querySelector('span').textContent = unconfirmed ? '请先查看原记录' : unsupported ? '声明暂不支持 · 未排期' : mediaError ? '仍可在本机保存文案' : timing;
        progress.textContent = mediaError || (metadata && expectedSha256
          ? `${metadata} · 视频版本已核对，未发现重复`
          : expectedSha256 ? '已核对文件，正在读取视频信息…' : '正在核对视频版本和重复记录…');
        progress.classList.toggle('is-held', !!mediaError);
      }
    };
    const video = el.querySelector('video');
    const layoutVideo = () => el.querySelector('.automation-review-media').classList.toggle(
      'is-portrait', video.videoHeight > video.videoWidth && video.videoWidth > 0);
    video.addEventListener('loadedmetadata', layoutVideo);
    if (video.readyState >= 1) layoutVideo();
    if (verify) {
      const controller = new AbortController();
      el.addEventListener('close', () => controller.abort(), { once: true });
      const readMetadata = () => {
        if (!(video.videoWidth && video.videoHeight && Number.isFinite(video.duration) && video.duration > 0))
          mediaError = '无法读取画面或时长，请检查本地视频。';
        else if (viaApi && video.duration > 900) mediaError = '视频超过官方通道的 15 分钟限制，请缩短后再送审。';
        else metadata = `${video.videoWidth} × ${video.videoHeight} · ${Number(video.duration.toFixed(2))} 秒`;
        refreshApproval();
      };
      video.addEventListener('loadedmetadata', readMetadata);
      if (video.readyState >= 1) readMetadata();
      refreshApproval();
      verifyVideo(item.id, revision, controller.signal).then(result => {
        if (controller.signal.aborted) return;
        if (mayDeclare && result.requiredDeclaration) {
          requiredDeclaration = result.requiredDeclaration;
          const field = form.elements.contentDeclaration;
          // Keep an explicit unsaved choice visible if it conflicts with the
          // original. Only the original declaration can be saved or approved.
          if (!field.value) field.value = requiredDeclaration;
          for (const option of field.options) option.disabled = option.value !== requiredDeclaration;
          if (form.elements.reviewed) form.elements.reviewed.checked = false;
        }
        if (!result.duplicate) {
          expectedSha256 = result.sha256;
          const context={base:draft.base,form,viaApi,changed:copyChanged,
            valid:()=>!busy && !unconfirmed && !controller.signal.aborted && el.open && snapshot.revision===revision};
          if (direct) refreshDraftCopy=localCopyPanel(el.querySelector('.auto-copy-suggestion'),context);
          else if (item.sourceDraftId && result.draftReview)
            refreshDraftCopy=reviewCopyPanel(el.querySelector('.auto-review-copy'),result.draftReview,context);
          return;
        }
        mediaError = '这个账号已有相同视频的审批、上传或投稿记录，请查看原记录。';
        if (['automation','production'].includes(result.page) && /^[a-f\d-]{36}$/i.test(result.record)) {
          const link = el.querySelector('.automation-match');
          link.href = '#' + result.page + '?record=' + encodeURIComponent(result.record);
          link.textContent = (result.page === 'production' ? '查看每日生产原记录' : '查看原审批记录') + ' ↗';
          link.hidden = false;
        }
      }).catch(error => {
        if (!controller.signal.aborted) mediaError = error.message || '无法核对视频版本。';
      }).finally(() => { if (!controller.signal.aborted) refreshApproval(); });
    }
    const wording = () => ({ title: form.elements.title.value, caption: form.elements.caption.value, contentDeclaration: proposed() });
    const edited = () => {
      const copy = wording();
      if (copy.contentDeclaration === requiredDeclaration) copy.contentDeclaration = '';
      return draft.changed(copy);
    };
    const pickup = kit && snapshot.capabilities.phonePickup && el.querySelector('[data-phone-pickup]');
    if(pickup)pickup.onclick=async()=>{
      if(busy || edited() || unconfirmed || pickup.disabled)return;
      pickup.disabled=true;
      try{
        const {openPair}=await import('./phone-pair.js');
        if(!el.open||busy||edited()||unconfirmed||document.querySelector('dialog[open] .pp'))return;
        video.pause();
        openPair({id:item.id,title:item.title,revision});
      }catch{
        el.querySelector('[data-kit-status]').textContent='暂时无法打开手机取件，请刷新工作台后重试。';
      }finally{pickup.disabled=busy || edited() || !!unconfirmed;}
    };
    const updateNotes = kit && snapshot.capabilities.packageNotes
      ? attachPackageNotes(el,item,revision,()=>busy || edited() || !!unconfirmed) : null;
    const updateKit = message => {
      if (!kit) return;
      kit.disabled = busy || edited();
      if(pickup)pickup.disabled=kit.disabled || !!unconfirmed;
      updateNotes?.();
      el.querySelector('[data-kit-status]').textContent = message || (edited()
        ? '文案有改动。仅保存文案后重新打开，即可下载新版。'
        : '成片、封面、已保存文案和声明提醒。下载不会投稿。');
    };
    if (kit) kit.onclick = async () => {
      if (busy || edited()) return updateKit();
      const controller = new AbortController();
      const close = () => controller.abort();
      el.addEventListener('close',close,{once:true});
      const controls = [...el.querySelectorAll('form button:enabled,form input:enabled,form textarea:enabled')];
      controls.forEach(button=>button.disabled=true);
      busy = true;
      updateKit('正在核对原稿、成片和本机队列…');
      let result = '已交给浏览器下载。仍未批准、未排期、未投稿。';
      try { await downloadCreatorPackage(item, revision, controller.signal); }
      catch (error) { result = error.message || '整理失败，请重新核对送审稿。'; }
      finally {
        busy = false;
        el.removeEventListener('close',close);
        controls.forEach(button=>button.disabled=false);
        if (el.isConnected) { refreshApproval(); updateKit(result); }
      }
    };
    function copyChanged(recovered = false) {
      const fields = form.elements;
      const saved = draft.save(wording());
      const note = el.querySelector('.auto-copy-note');
      note.hidden = !edited();
      el.querySelector('.auto-copy-note span').textContent = !saved ? '当前标签页无法暂存，离开前请保存文案。' :
        recovered ? '已恢复未保存的内容，请重新核对。' : '暂存在当前标签页，尚未保存到队列。';
      const text = previewText(fields.title.value, fields.caption.value), count = [...text].length;
      let message = viaApi && count > 1000 ? '标题和文案合计超过 1000 字，请缩短后再批准。' : '';
      try { validatePublishText(fields.title.value, fields.caption.value); }
      catch (error) { message = error.message; }
      tooLong = !!message;
      if (viaApi) {
        el.querySelector('.automation-final-text').textContent = text;
        el.querySelector('.automation-text-count').textContent = count + ' / 1000 字（含换行）';
      }
      el.querySelector('.form-error').textContent = message;
      refreshApproval();
      refreshDraftCopy?.();
      updateKit();
      if (fields.reviewed) fields.reviewed.checked = false;
    }
    if (editable) {
      const setWording = (copy, recovered) => {
        form.elements.title.value = copy.title;
        form.elements.caption.value = copy.caption;
        if (form.elements.contentDeclaration) form.elements.contentDeclaration.value = requiredDeclaration || copy.contentDeclaration || '';
        copyChanged(recovered);
      };
      form.oninput = event => {
        if (['title', 'caption', 'contentDeclaration'].includes(event.target.name)) copyChanged();
      };
      el.querySelector('[data-restore-copy]').onclick = () => {
        if (!busy && !unconfirmed && confirm('放弃本次改动，恢复队列中已保存的文案和声明？')) setWording(draft.base, false);
      };
      if (restored) setWording(restored, true);
      el.addEventListener('close', () => {
        if (unconfirmed) { void load(); return; }
        if (document.querySelector('#automation-root')) update();
      }, { once: true });
    }
    el.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
    video.addEventListener('error', () => {
      mediaError = editable && item.localImport && !item.approval ?
        '视频无法预览。副本丢失时，请关闭预览并重新选择相同的原视频，可保留已保存的文案。' :
        '视频暂时无法预览，请检查文件是否移动或编码是否受支持。';
      if (!verify) el.querySelector('.form-error').textContent = mediaError;
      refreshApproval();
    });
    const recheck = verify && el.querySelector('.auto-recheck');
    async function checkApproval() {
      const message = recheck.querySelector('p');
      message.textContent = '没有收到完整响应，正在读取本机审批记录…';
      recheck.hidden = false;
      el.querySelector('.form-error').textContent = '';
      form.elements.title.readOnly = form.elements.caption.readOnly = true;
      form.querySelector('[data-restore-copy]').disabled = true;
      refreshApproval();
      try {
        const latest = await api();
        if (!confirmedApproval(latest, item, unconfirmed, originalConfig)) {
          message.textContent = '尚未找到完全匹配的批准记录。请稍后再核对，或关闭后刷新队列查看实际状态。不会重复提交。';
          return;
        }
        snapshot = latest;
        unconfirmed = null;
        draft.clear();
        problem = ''; el.close(); update();
        notify('已在本机核对到原审批，未重复提交。' + (snapshot.config.enabled ? '排期为 ' + when(scheduledAt) : '自动发布已暂停。'));
      } catch {
        message.textContent = '暂时无法读取队列。请恢复本机服务后再核对，原审批不会重复提交。';
      }
    }
    if (recheck) recheck.querySelector('button').onclick = async event => {
      if (busy || !unconfirmed) return;
      const button = event.currentTarget;
      busy = true; button.disabled = true;
      try { await checkApproval(); }
      finally { busy = false; button.disabled = false; if (el.isConnected) refreshApproval(); }
    };
    el.querySelector('form').onsubmit = async event => {
      event.preventDefault(); event.stopPropagation(); if (busy || !editable || unconfirmed) return;
      const data = Object.fromEntries(new FormData(event.target)), approve = event.submitter?.value === 'approve';
      const selected = mayDeclare ? data.contentDeclaration || '' : '';
      if (declarationConflict(selected)) { el.querySelector('.form-error').textContent = declarationConflict(selected); return; }
      if (approve && (blocked(selected) || mediaBlock())) { el.querySelector('.form-error').textContent = blocked(selected) || mediaBlock(); return; }
      try { validatePublishText(data.title, data.caption); }
      catch (error) { el.querySelector('.form-error').textContent = error.message; return; }
      if (approve && viaApi) {
        try { openApiText({ ...item, title: data.title.trim(), caption: data.caption.trim() }); }
        catch (error) { el.querySelector('.form-error').textContent = error.message; return; }
      }
      if (approve && !data.reviewed) { el.querySelector('.form-error').textContent = '请先勾选内容与定时发布确认。'; return; }
      if (approve && verify && typeof globalThis.crypto?.randomUUID !== 'function') {
        el.querySelector('.form-error').textContent = '当前浏览器无法生成审批编号，请使用新版浏览器打开本机工作台。'; return;
      }
      const controls = [...el.querySelectorAll('button:enabled,input:enabled,textarea:enabled,select:enabled')];
      busy = true;
      updateNotes?.();
      controls.forEach(control => { control.disabled = true; });
      el.querySelector('.form-error').textContent = approve ? '正在保存批准的视频副本，请稍候…' : '正在保存…';
      const approval = approve ? { approvalSource: 'workbench', ...(verify ? { expectedSha256, requestId: crypto.randomUUID() } : {}), ...(viaApi ? { publishChannel: 'openapi', accountKey } : {}) } : {};
      const input = { title: data.title, caption: data.caption, reviewed: !!data.reviewed, scheduledAt, accountId,
        ...(selected ? { contentDeclaration: selected, ...(expectedSha256 ? { expectedSha256 } : {}) } : {}), ...approval };
      try {
        const latest = await api(`/items/${item.id}/${approve ? 'approve' : 'edit'}`, input, revision);
        if (approval.requestId && !confirmedApproval(latest, item, input, originalConfig)) throw new Error('审批响应不完整。');
        snapshot = latest;
        draft.clear();
        problem = ''; el.close(); update(); notify(!approve ? '文案已保存，尚未批准发布' : snapshot.config.enabled ? `已批准，计划于 ${when(scheduledAt)} 发布。` : '已批准。开启自动发布后，会在指定时间执行。');
      } catch (error) {
        if (approval.requestId && (!error.status || error.status >= 500)) {
          unconfirmed = input; await checkApproval();
        } else {
          if (form.elements?.reviewed) form.elements.reviewed.checked = false;
          el.querySelector('.form-error').textContent = error.message + (error.status === 409 ? ' 请关闭弹窗、刷新队列后再审批。' : '');
        }
      }
      finally {
        busy = false;
        if (el.isConnected) {
          controls.forEach(control => { control.disabled = false; });
          if (unconfirmed) form.querySelector('[data-restore-copy]').disabled = true;
          refreshApproval(); updateKit();
        }
      }
    };
    return el;
  }
  function reconcile(item) {
    const revision = snapshot.revision;
    if (!needsPublicationReview(item) || item.observedSubmission) return;
    const bound = hasWorkBinding(item, 'queue');
    const upload = !bound && browserUploadReview(item);
    const el = dialog(upload ? '核实草稿与投稿' : '核实实际发布结果', `
      <p>请在抖音创作者中心核对“${esc(item.title)}”${item.approval?.accountId ? `（抖音号 ${esc(item.approval.accountId)}）` : ''}。审核中、已定时或仍有草稿时，请保留当前记录，避免重复上传。</p>
      ${bound ? '<p>此记录已关联平台作品，只能核实对应的公开链接。</p>' : ''}
      <form id="automation-reconcile">
        <div class="field"><label for="auto-result">实际结果</label><select id="auto-result" name="result" required>
          <option value="">请选择核实结果</option><option value="published">已找到公开作品</option>
          <option value="not-published" ${bound ? 'disabled' : ''}>${current(item) ? '已确认完全未发布，重新准备审批' : '已确认完全未发布，保留历史记录'}</option></select></div>
        <div class="field" id="auto-link-field" hidden><label for="auto-url">抖音视频链接</label>
          <input type="url" id="auto-url" name="url" placeholder="https://www.douyin.com/video/…"></div>
        ${upload ? '<div id="auto-clear-field" hidden><label class="check-row"><input type="checkbox" name="draftCleared">我已确认没有本条草稿、定时作品或审核中的投稿</label></div>' : ''}
        <label class="check-row"><input type="checkbox" name="confirmed" required>我已在抖音核实以上结果</label>
        <p class="form-error" role="alert"></p><button class="button button-green" type="submit">记录核实结果</button>
      </form>`);
    const result = el.querySelector('#auto-result');
    result.addEventListener('change', () => {
      const published = result.value === 'published', clearing = result.value === 'not-published';
      el.querySelector('#auto-link-field').hidden = !published;
      const url = el.querySelector('#auto-url');
      url.disabled = !published;
      url.required = published;
      el.querySelector('[name="confirmed"]').checked = false;
      if (upload) {
        el.querySelector('#auto-clear-field').hidden = !clearing;
        const cleared = el.querySelector('[name="draftCleared"]');
        cleared.required = clearing;
        cleared.checked = false;
      }
    });
    el.querySelector('form').onsubmit = async event => {
      event.preventDefault(); event.stopPropagation(); const data = Object.fromEntries(new FormData(event.target)); event.submitter.disabled = true;
      if (upload) data.draftCleared = !!data.draftCleared;
      try { snapshot = await api(`/items/${item.id}/reconcile`, { ...data, confirmed: !!data.confirmed }, revision); el.close(); update(); notify('结果已记录'); }
      catch (error) { el.querySelector('.form-error').textContent = error.message; }
      finally { if (el.isConnected) event.submitter.disabled = false; }
    };
  }
  function importSelection(files) {
    if (operation || !snapshot?.capabilities?.importVideo || snapshot.workspaceMismatch ||
        document.querySelector('dialog[open]')) return;
    chooseVideos(files, snapshot, {
      read: () => api(), notify,
      begin: () => {
        if (operation) return false;
        change++; operation = true; return true;
      },
      finish: result => {
        operation = false;
        if (!result) { problem = '请刷新核对视频导入记录。'; update(); return; }
        snapshot = result.snapshot;
        if (result.added.length || result.repaired.length) {
          search = ''; filter = 'added'; page = 1; recordId = ''; locatePage = false;
          scan = { folder: snapshot.config.folder, since: snapshot.config.reviewSince, account: snapshot.config.accountId,
            imported: true, repaired: result.repaired.length > 0, newIds: new Set([...result.added, ...result.repaired]) };
        }
        problem = result.problem; update();
      }
    });
  }
  for (const type of ['dragover', 'dragleave', 'drop']) document.addEventListener(type, event => {
    const zone = event.target.closest?.('[data-video-drop]');
    if (!zone) return;
    event.preventDefault();
    zone.classList.toggle('is-dragging', type === 'dragover');
    if (type === 'drop') importSelection(event.dataTransfer?.files);
  });
  document.addEventListener('input', event => {
    if (event.target.closest('#automation-settings')) captureSettings(event.target.closest('form'));
    if (event.target.id === 'auto-search') { search = event.target.value; filterItems(); }
  });
  document.addEventListener('change', event => {
    if (event.target.id === 'auto-video-files') {
      importSelection(event.target.files); event.target.value = ''; return;
    }
    if (event.target.closest('#automation-settings')) captureSettings(event.target.closest('form'));
    if (event.target.id === 'auto-filter') { filter = event.target.value; filterItems(); }
  });
  document.addEventListener('submit', async event => {
    if (event.target.id !== 'automation-settings') return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (event.submitter?.disabled || operation || snapshot?.workspaceMismatch) return;
    captureSettings(event.target);
    if (!settingsCache) { notify('当前设置已保存'); return; }
    const controls = [...(event.target.elements || [])].filter(element => !element.disabled);
    operation = true;
    controls.forEach(element => { element.disabled = true; });
    try {
      snapshot = await api('/settings', settingsCache.data);
      clearSettings();
      problem = ''; update(); notify('设置已保存');
    }
    catch (error) { problem = error.message; update(); }
    finally { operation = false; controls.forEach(element => { element.disabled = false; }); }
  });
  document.addEventListener('click', async event => {
    const button = event.target.closest('[data-auto]'); if (!button || button.disabled || operation) return;
    const action = button.dataset.auto, item = snapshot?.items.find(i => i.id === button.dataset.id);
    if (snapshot?.workspaceMismatch && !['review', 'refresh', 'previous', 'next', 'export', 'clear-search', 'show-verify'].includes(action) &&
        !(action === 'toggle' && snapshot.config.enabled)) {
      notify('请切回发布队列绑定的工作区后刷新。'); return;
    }
    if (action === 'discard-settings') {
      clearSettings(); problem = ''; update(); notify('已恢复本机保存的设置'); return;
    }
    if (action === 'toggle' && !snapshot.config.enabled && settingsDirty) {
      notify('请先保存设置，或恢复当前设置。'); return;
    }
    if (action === 'show-verify') {
      filter = 'verify'; page = 1; locatePage = false; search = ''; recordId = '';
      update(); document.querySelector('#auto-filter')?.focus(); return;
    }
    if (action === 'clear-search') {
      const input = document.querySelector('#auto-search');
      search = input.value = ''; filterItems(); input.focus(); return;
    }
    if (action === 'openapi') { confirmOpenApi(); return; }
    if (action === 'pick-files') { document.querySelector('#auto-video-files')?.click(); return; }
    if (action === 'organize') { if (!button.dataset.id || item) organize(item); return; }
    if (snapshot && official() && ['browsers', 'connect'].includes(action)) return;
    if (action === 'review' && item) { review(item); return; }
    if (action === 'reconcile' && item) { reconcile(item); return; }
    if (['previous','next'].includes(action)) { page += action === 'next' ? 1 : -1; document.querySelector('#automation-items').innerHTML = itemsMarkup(); return; }
    if (action === 'refresh') { await load(); return; }
    operation = true; button.disabled = true;
    try {
      if (action === 'browsers') { const data = await api('/browsers'); browsers = data.browsers; snapshot.browserConnected = browsers.some(b => b.id === snapshot.config.browserId); if (!browsers.length) throw new Error('没有已连接的浏览器，请在 Chrome / Edge 的 BrowserSkill 扩展中启用连接。'); }
      if (action === 'connect') { if (settingsDirty) throw new Error('请先保存设置。'); button.textContent = '正在识别账号…'; snapshot = await api('/connect', {}); notify('已识别抖音号，审批时请核对'); }
      if (action === 'scan') {
        if (settingsDirty) throw new Error('请先保存设置。');
        button.textContent = '正在扫描…';
        snapshot = await api('/scan', {});
        const { config, result } = snapshot;
        scan = { folder: config.folder, since: config.reviewSince, account: config.accountId,
          existing: result.found - result.added, skipped: [], ...result, newIds: new Set(result.newIds || []) };
        if (scan.newIds.size) {
          search = ''; filter = 'added'; page = 1; recordId = ''; locatePage = false;
        } else if (filter === 'added') { filter = 'active'; page = 1; }
        notify(result.added ? `已新增 ${result.added} 条待审批视频` : '扫描完成，没有新增视频');
      }
      if (action === 'cancel' && item && current(item)) { snapshot = await api(`/items/${item.id}/cancel`, {}); notify('已撤销批准'); }
      if (action === 'toggle') { snapshot = await api('/toggle', { enabled: !snapshot.config.enabled }); notify(publishingStatus()); }
      if (action === 'export') download({ version: 1, exportedAt: new Date().toISOString(), config: snapshot.config, items: snapshot.items, events: snapshot.events }, 'doufeng-auto-publish-records.json');
      problem = ''; update();
    } catch (error) { problem = error.message; update(); }
    finally { operation = false; button.disabled = false; }
  });
  // The background poll is for fresh status, not for replacing a live form.
  const refreshVisible = () => { if (!refreshBlocked()) void load(true); };
  setInterval(refreshVisible, 15000);
  document.addEventListener('visibilitychange', refreshVisible);
  return { render: view, previewEdition, mount(id=''){
    recordId=id;locatePage=!!id;
    if(id) { search = ''; filter = 'all'; }
    return load();
  } };
}
