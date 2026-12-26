import { esc, request, dialog, download } from './workspace-ui.js';
import { backupDialog } from './backup-check.js';
import { attachCaptureForm } from './capture-form.js';
import { shopPlatforms } from '../workbuddy/connector/lib/shop-products.mjs';
import { beijingTaskInput, operationSelection, restorePendingForm, operationRequestBody, operationActions, scheduleFeedback } from './operations-form.js';

import { operationPage, operationNavigation, updateNavigation, operationSummary, operationStatuses as statuses } from './operations-list.js';
const when = value => value ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '—';
const panelHeaders = { 'X-Doufeng-Operations-View': 'panel' };
export function createOperations({ notify, go, refreshWorkspace }) {
  let snapshot, kind = 'workflow.news', timer, busy = false, error = '', formDraft = {}, generation = 0, lastCompleted = null;
  let recordId = '', mountVersion = 0, detailVersion = 0, detachVisibility;
  const pendingKey = 'doufeng.operations.pending.v1';
  let pendingAttempt = null, restorePending = true;
  try { pendingAttempt = JSON.parse(sessionStorage.getItem(pendingKey) || 'null'); } catch {}
  function acknowledge(task) {
    if (!pendingAttempt || task.idempotencyKey !== pendingAttempt.key) return;
    // Retain the original key for an immediate repeat (including Save → Run),
    // but do not restore an already confirmed submission as a pending edit.
    pendingAttempt = { ...pendingAttempt, confirmedId: task.id };
    try { sessionStorage.setItem(pendingKey, JSON.stringify(pendingAttempt)); } catch { /* The unconfirmed key remains recoverable. */ }
  }
  const root = () => document.getElementById('operations-root');
  const spec = () => snapshot?.catalog.find(row => row.kind === kind);
  const kindOptions = () => snapshot.catalog.map(row => `<option value="${esc(row.kind)}" ${row.kind === kind ? 'selected' : ''}>${esc(row.group)} · ${esc(row.label)}</option>`).join('');
  const fieldValue = field => formDraft[field.name] ?? field.value ?? '';
  const selection = field => operationSelection(field, fieldValue(field), snapshot, shopPlatforms, statuses);
  function optionsMarkup({ choices, selected, placeholder, absent, missing }) {
    return (placeholder ? '<option value="">' + esc(placeholder) + '</option>' : '') +
      (absent ? '<option value="' + esc(selected) + '" selected>' + esc(missing) + '</option>' : '') +
      choices.map(([id, label]) => '<option value="' + esc(id) + '"' + (selected === id ? ' selected' : '') + '>' + esc(label) + '</option>').join('');
  }
  function fieldMarkup(field) {
    const value = fieldValue(field), attrs = `name="${esc(field.name)}" id="ops-${esc(field.name)}" ${field.required ? 'required' : ''}`;
    if (field.type === 'checkbox') return `<label class="check-row full"><input type="checkbox" ${attrs} ${value === true || value === 'on' ? 'checked' : ''}>${esc(field.label)}</label>`;
    if (field.type === 'platforms') return `<fieldset class="full"><legend>${esc(field.label)}</legend>${Object.entries(shopPlatforms).map(([id, label]) => `<label class="check-row"><input type="checkbox" name="platforms" value="${id}" ${(formDraft.platforms || ['douyin']).includes(id) ? 'checked' : ''}>${esc(label)}</label>`).join('')}</fieldset>`;
    const options = selection(field);
    let input;
    if (['lines', 'textarea'].includes(field.type)) input = `<textarea ${attrs} maxlength="10000" rows="3">${esc(Array.isArray(value) ? value.join('\n') : value)}</textarea>`;
    else if (options) {
      const description = 'ops-choice-' + esc(field.name);
      input = '<select ' + attrs + ' aria-describedby="' + description + '">' + optionsMarkup(options) + '</select>' +
        '<p id="' + description + '" role="alert" class="form-error" ' + (options.problem ? '' : 'hidden') + '>' + esc(options.problem) + '</p>';
    } else input = `<input ${attrs} type="${field.type === 'number' ? 'number' : field.type === 'url' ? 'url' : 'text'}" value="${esc(value)}" maxlength="6000" ${field.min !== undefined ? `min="${field.min}"` : ''} ${field.max !== undefined ? `max="${field.max}"` : ''} ${field.step !== undefined ? `step="${field.step}"` : ''}>`;
    return `<div class="field ${['lines', 'textarea'].includes(field.type) ? 'full' : ''}"><label for="ops-${esc(field.name)}">${esc(field.label)}</label>${input}</div>`;
  }
  function editor() {
    const definition = spec();
    if (!definition) return `<div class="field"><label for="ops-kind">自动执行的功能</label><select id="ops-kind"><option value="" selected disabled>请选择其他功能</option>${kindOptions()}</select><p class="form-error" role="alert">当前服务未提供所选功能，请核对服务版本。</p></div>`;
    return `<form id="operations-form"><div class="form-grid"><div class="field full"><label for="ops-kind">自动执行的功能</label><select id="ops-kind" name="kind">${kindOptions()}</select></div><p class="form-hint full">${esc(definition.description)}</p><div class="field full"><label for="ops-name">任务名称</label><input id="ops-name" name="name" value="${esc(formDraft.name ?? definition.label)}" maxlength="160" required></div>${definition.fields.map(fieldMarkup).join('')}
      <div class="field"><label for="ops-repeat">执行频率</label><select id="ops-repeat" name="repeat"><option value="once">仅一次</option>${definition.recurring ? `<option value="daily" ${formDraft.repeat === 'daily' ? 'selected' : ''}>每天</option><option value="weekly" ${formDraft.repeat === 'weekly' ? 'selected' : ''}>每周</option>` : ''}</select></div>
      <div class="field"><label for="ops-at">首次执行时间（北京时间）</label><input id="ops-at" name="at" type="datetime-local" value="${esc(formDraft.at ?? beijingTaskInput(Date.now() + 5 * 60000))}" required></div></div>
      <p class="form-hint">执行结果保留来源、时间和回执。单次任务结束后停止；外部生成结果不明时不会重试。成片只进入草稿或待审批队列，发布沿用原账号与逐条审批。</p>
      <p class="form-error" role="alert" data-ops-form-error></p><div class="form-actions"><button class="button button-green" type="submit" name="intent" value="run" ${busy ? 'disabled' : ''}>保存并立即执行</button><button class="button button-light" type="submit" name="intent" value="schedule" ${busy ? 'disabled' : ''}>保存并启用排期</button><button class="button button-light" type="submit" name="intent" value="save" ${busy ? 'disabled' : ''}>仅保存</button></div></form>`;
  }
  function captureForm() {
    const form = document.getElementById('operations-form'); if (!form) return;
    const data = new FormData(form); formDraft = Object.fromEntries(data);
    formDraft.platforms = data.getAll('platforms');
    for (const field of spec()?.fields || []) if (field.type === 'checkbox') formDraft[field.name] = data.has(field.name);
  }
  function paintEditor() {
    const el = root()?.querySelector('[data-ops-editor]');
    if (!el) return;
    el.innerHTML = editor();
    if (kind === 'content.capture') attachCaptureForm(document.getElementById('operations-form'));
  }
  function updateChoices(changedCatalog) {
    const form = document.getElementById('operations-form');
    if (changedCatalog || !form?.elements || !spec()) { paintEditor(); return; }
    // Update only the affected controls. Replacing the form here discards
    // caret positions, IME input, validation messages and focused buttons.
    for (const field of spec().fields) {
      const options = selection(field);
      if (!options) continue;
      const control = form.elements.namedItem(field.name);
      const hint = document.getElementById('ops-choice-' + field.name);
      if (!control || !hint) { paintEditor(); return; }
      const markup = optionsMarkup(options);
      if (control.innerHTML !== markup) control.innerHTML = markup;
      if (hint.textContent !== options.problem) hint.textContent = options.problem;
      hint.hidden = !options.problem;
    }
  }
  function editorChoices(state) {
    const fields = state.catalog.find(row => row.kind === kind)?.fields || [];
    const options = fields.map(({ type }) => {
      if (type === 'bilibiliJob') return state.bilibili;
      if (type === 'product') return state.products;
      if (type === 'draft') return state.drafts;
      if (type === 'wanTask') return state.tasks.filter(row => row.kind === 'media.wan').map(row => [row.id, row.name, row.status]);
      return null;
    });
    return JSON.stringify(options);
  }
  function setBusy(value) {
    busy = value;
    if (busy) ++generation;
    for (const control of root()?.querySelectorAll?.('#operations-form button[type="submit"],[data-ops="run"],[data-ops="cancel"],[data-ops="resume"]') || [])
      control.disabled = busy;
  }
  function paintStatus() {
    const el = root(); if (!el || !snapshot) return;
    const { scheduler, legacy } = snapshot;
    const lines = [`调度${scheduler.running ? '运行中' : '未启动'}`, `${snapshot.tasks.filter(t => t.enabled).length} 个已启用任务`,
      scheduler.busy ? '正在执行' : '空闲', scheduler.error, legacy?.error && '回采计划同步异常，' + legacy.error];
    const status = el.querySelector('[data-ops-status]');
    const text = error || lines.filter(Boolean).join(' · ');
    if (status.textContent !== text) status.textContent = text;
  }
  function paint() {
    const el = root(); if (!el || !snapshot) return;
    paintStatus();
    paintList();
  }
  let listing = {}, locate = '', renderedList, lastMarkup;
  function showTask(id) {
    recordId = id; locate = id;
    if (id) listing = {};
  }
  function paintList() {
    const el = root(); if (!el || !snapshot) return;
    const view = operationPage(snapshot, { ...listing, locate });
    locate = '';
    listing.group = view.group;
    listing.page = view.page;
    updateNavigation(el, view, listing.query || '', snapshot.tasks.length);
    const markup = view.rows.length ? view.rows.map(({ task, run, attempted, label, status, recovered }) => {
      const actions = operationActions(task, attempted);
      const output = run?.output, media = output?.asset;
      const summary = operationSummary(task, run, recovered);
      const recovery = task.kind === 'media.wan' && task.status === 'unknown' && !recovered ? `<button class="button button-light" data-operation-kind="media.wanRecover" data-source-task-id="${esc(task.id)}">恢复已有视频下载</button>` : '';
      return `<article class="card${recordId&&task.id===recordId?' df-located':''}"><div class="card-title"><h3>${esc(task.name)}</h3><span class="pill ${recovered || task.status === 'completed' ? 'green' : ['failed', 'unknown', 'requires_action', 'interrupted'].includes(task.status) ? 'orange' : ''}">${esc(status)}</span></div>
        <p class="muted">${esc(label)} · ${task.schedule.type === 'once' ? '单次' : task.schedule.type === 'daily' ? '每天' : '每周'}${task.nextRunAt ? ' · 下次 ' + esc(when(task.nextRunAt)) : ''}</p>${run ? `<p>${esc(summary)}</p><p class="form-hint">开始 ${esc(when(run.startedAt))} · 结束 ${esc(when(run.finishedAt))}</p>` : ''}
        <div class="form-actions">
          ${actions.run ? `<button class="button button-light" data-ops="run" data-id="${esc(task.id)}" ${busy ? 'disabled' : ''}>立即执行</button>` : ''}
          ${actions.cancel ? `<button class="button button-light" data-ops="cancel" ${busy ? 'disabled' : ''} data-id="${esc(task.id)}">${task.status === 'running' ? '取消执行' : '暂停'}</button>` : actions.resume ? `<button class="button button-light" data-ops="resume" ${busy ? 'disabled' : ''} data-id="${esc(task.id)}">启用排期</button>` : ''}
          <button class="button button-light" data-ops="details" data-id="${esc(task.id)}">参数与回执</button>${recovery}${media ? `<a class="button button-light" href="/api/media?path=${encodeURIComponent(media)}" target="_blank" rel="noopener">预览成片</a>` : ''}</div></article>`;
    }).join('') : snapshot.tasks.length
      ? '<div class="card empty">没有匹配的任务。<button type="button" class="text-link" data-ops="reset">查看全部任务</button></div>'
      : '<div class="card empty">还没有运营任务。选择功能后，可先执行一次验证，再设置周期。</div>';
    const list = el.querySelector('[data-ops-list]');
    if (list === renderedList && markup === lastMarkup) return;
    const focused = list.contains?.(document.activeElement) ? document.activeElement.dataset : null;
    list.innerHTML = markup;
    renderedList = list; lastMarkup = markup;
    if (focused?.id && focused.ops) {
      const replacement = [...list.querySelectorAll('[data-id][data-ops]')].find(button =>
        button.dataset.id === focused.id && button.dataset.ops === focused.ops);
      replacement?.focus({ preventScroll: true });
    }
  }
  function focusResults() {
    const title = root()?.querySelector('#ops-list-title');
    title?.focus({ preventScroll: true });
    title?.scrollIntoView({ block: 'start' });
  }
  function changeList(patch, jump = false) {
    recordId = ''; locate = '';
    listing = { ...listing, page: 1, ...patch };
    paintList();
    if (jump) focusResults();
  }
  let workspaceFlight;
  async function refreshCompleted() {
    const finished = snapshot.completionVersion ?? snapshot.runs.filter(run => run.status === 'completed').map(run => run.id).join(',');
    if (lastCompleted === null) { lastCompleted = finished; return; }
    if (lastCompleted === finished || !root()) return;
    if (workspaceFlight) return workspaceFlight;
    captureForm();
    // A local edit or a failed read can defer the merge. Acknowledge only the
    // version actually read. Later completions will be picked up by the next poll.
    workspaceFlight = Promise.resolve().then(() => refreshWorkspace?.()).then(applied => {
      if (applied !== false) lastCompleted = finished;
    }).finally(() => { workspaceFlight = null; });
    return workspaceFlight;
  }
  async function load({ editor: refreshEditor = false, recover = false, force = false } = {}) {
    if (busy && !recover && !refreshEditor) return;
    const current = ++generation;
    try {
      const headers = { ...panelHeaders };
      if (!refreshEditor && !recover && !force && snapshot?.panelRevision)
        headers['X-Doufeng-Operations-Revision'] = snapshot.panelRevision;
      const next = await request('/api/operations', { headers }); if (current !== generation) return;
      if (next.unchanged) {
        if (!snapshot?.panelRevision || next.panelRevision !== snapshot.panelRevision) throw new Error('任务版本未能核对，请刷新页面。');
        if (error) { error = ''; paintStatus(); }
        // A quick local job may have already finished in the POST response.
        await refreshCompleted();
        return;
      }
      const changedCatalog = !snapshot || JSON.stringify(snapshot.catalog) !== JSON.stringify(next.catalog);
      const refreshChoices = !changedCatalog && editorChoices(snapshot) !== editorChoices(next);
      if (snapshot && !refreshEditor && (refreshChoices || changedCatalog)) captureForm();
      snapshot = next;
      if (restorePending) {
        restorePending = false;
        const restored = restorePendingForm(pendingAttempt, next.catalog);
        if (!restored) pendingAttempt = null;
        else {
          const matched = next.tasks.find(row => row.idempotencyKey === pendingAttempt.key && row.kind === restored.kind);
          if (!pendingAttempt.confirmedId || matched?.id !== pendingAttempt.confirmedId) {
            kind = restored.kind; formDraft = restored.formDraft;
            if (matched) {
              showTask(matched.id);
              acknowledge(matched);
              notify('已找到上次保存的任务，请查看原状态和回执。未自动执行。');
            } else notify('已恢复上次未确认的表单，请先核对任务列表。');
          }
        }
      }
      error = ''; paint();
      if (changedCatalog || refreshEditor) paintEditor();
      else if (refreshChoices) updateChoices(false);
      await refreshCompleted();
    } catch (e) {
      if (current !== generation) return;
      error = e.message;
      if (root()) root().querySelector('[data-ops-status]').textContent = error;
    }
  }
  async function mutate(route, body = {}, revision = snapshot?.revision) {
    if (!snapshot) throw new Error('请等待任务状态加载。');
    const result = await request('/api/operations' + route, { method: 'POST', headers: { ...panelHeaders, 'If-Match': revision }, body: JSON.stringify(body), signal: AbortSignal.timeout(45000) });
    const changedCatalog = JSON.stringify(snapshot.catalog) !== JSON.stringify(result.catalog);
    const changed = changedCatalog || editorChoices(snapshot) !== editorChoices(result);
    if (changed) captureForm();
    ++generation; error = ''; snapshot = result; paint();
    if (changed) updateChoices(changedCatalog);
    return result;
  }
  async function submit(event) {
    if (event.target.id !== 'operations-form') return false;
    event.preventDefault(); if (busy) return true;
    captureForm(); setBusy(true); const form = event.target;
    let submittedKey;
    try {
      const alert = form.querySelector('[data-ops-form-error]');
      if (alert) alert.textContent = '';
      const intent = event.submitter?.value || 'save';
      if (!spec() || formDraft.kind !== kind) throw new Error('所选功能已变化，请重新核对任务类型。');
      for (const field of spec().fields) {
        const options = selection(field);
        if (options?.problem) {
          form.elements?.namedItem(field.name)?.focus();
          notify(options.problem);
          return true;
        }
        if (options && !options.selected && (field.required || field.type === 'select')) throw new Error('请选择' + field.label + '。');
        if (field.type === 'platforms' && field.required && !formDraft.platforms.length) throw new Error('请至少选择一个目标平台。');
      }
      const body = operationRequestBody(spec(), kind, formDraft, intent), fingerprint = JSON.stringify(body);
      const key = pendingAttempt?.fingerprint === fingerprint ? pendingAttempt.key : crypto.randomUUID();
      const attempt = { key, fingerprint };
      try { sessionStorage.setItem(pendingKey, JSON.stringify(attempt)); }
      catch { throw new Error('浏览器无法保留本次任务编号，请检查本地存储。任务尚未发送。'); }
      pendingAttempt = attempt;
      submittedKey = key;
      const result = await mutate('/tasks', { ...body, idempotencyKey: key });
      const task = result.tasks.find(row => row.idempotencyKey === key && row.kind === body.kind);
      if (!task) throw new Error('任务已保存但未能定位，请刷新列表核实。');
      showTask(task.id);
      if (intent !== 'run' || task.attempted || result.runs.some(run => run.taskId === task.id) || !operationActions(task, false).run) acknowledge(task);
      if (intent === 'run' && (task.attempted || result.runs.some(run => run.taskId === task.id))) { notify('这份任务已经执行过，请查看原回执。'); return true; }
      if (intent === 'run') {
        if (!operationActions(task, false).run) { notify('原任务当前无法执行，请查看任务状态和回执。'); return true; }
        await mutate('/tasks/' + encodeURIComponent(task.id) + '/run');
        acknowledge(task);
        notify('任务已开始，执行结果会自动更新');
      } else notify(intent === 'schedule' ? scheduleFeedback(task, result.scheduler) : '任务已保存');
    } catch (e) {
      let message = e.message;
      if (submittedKey) {
        await load({ recover: true });
        const found = snapshot?.tasks.find(row => row.idempotencyKey === submittedKey);
        if (found) showTask(found.id);
        if (!e.status || e.status >= 500) {
          if (found && !error) {
            acknowledge(found);
            message = '请求未收到完整回执，已找到原任务。当前状态为“' + (statuses[found.status] || found.status) + '”，请查看任务与执行结果。';
          } else message = '提交结果待核实，请先刷新查看任务与回执。未自动重试。';
        }
      }
      const target = form.querySelector('[data-ops-form-error]');
      if (target) target.textContent = message;
      notify(message);
    } finally { setBusy(false); paint(); }
    return true;
  }
  async function handleClick(event) {
    const entry = event.target.closest('[data-operation-kind]');
    if (entry) {
      restorePending = false; kind = entry.dataset.operationKind;
      formDraft = kind === 'media.wanRecover' && entry.dataset.sourceTaskId ? { taskId: entry.dataset.sourceTaskId }
        : kind === 'bilibili.track' && entry.dataset.bilibiliJob ? { jobId: entry.dataset.bilibiliJob } : {};
      go('operations'); return true;
    }
    const button = event.target.closest('[data-ops]'); if (!button) return false;
    const op = button.dataset.ops;
    if (op === 'results') { focusResults(); return true; }
    if (op === 'filter') { changeList({ group: button.dataset.filter }); return true; }
    if (op === 'reset') {
      changeList({ group: 'all', query: '' });
      root()?.querySelector('#ops-search')?.focus({ preventScroll: true });
      return true;
    }
    if (op === 'prev' || op === 'next') {
      changeList({ page: (listing.page || 1) + (op === 'next' ? 1 : -1) }, true);
      return true;
    }
    let writing = false, readVersion;
    const originalMount = mountVersion;
    try {
      if (button.dataset.ops === 'refresh') { await load({ force: true }); return true; }
      if (button.dataset.ops === 'environment') {
        const version = mountVersion;
        const data = await request('/api/operations/environment', { signal: AbortSignal.timeout(60000) });
        if (version !== mountVersion || !root()) return true;
        if (!snapshot) throw new Error('请等待任务状态加载。');
        const settingsRevision = snapshot.settingsRevision;
        const environment = data.environment, media = environment.media, text = environment.text;
        const modal = dialog('制作环境', `<p>本机依赖检查不会提交图片或消耗远端生成额度。</p><ul><li>本地视频制作：${media.local ? '已就绪' : '需要安装制作依赖'}</li><li>免费 Wan 图生视频：${media.wan ? '依赖已就绪，实际可用额度以执行时为准' : '需要配置已有依赖目录'}</li><li>本地 AI 脚本：${text.ready ? '已就绪，可用模型：' + esc((text.models || []).map(model => typeof model === 'string' ? model : model.name).join('、')) : '尚未就绪，请先启动本机 Ollama 并安装文本模型'}</li></ul><div class="field"><label for="wan-deps">已有 Wan Python 依赖目录</label><input id="wan-deps" value="${esc(snapshot.settings?.wanDepsDir || '')}" placeholder="留空使用 Python 默认环境"></div><details><summary>查看检测详情</summary><pre style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(JSON.stringify(environment, null, 2))}</pre></details><p role="alert" data-env-error></p><button type="button" class="button button-green" data-env-save>保存依赖目录</button>`, { wide: true });
        const save = modal.querySelector('[data-env-save]');
        save.onclick = async () => {
          if (busy || save.disabled) return;
          save.disabled = true; setBusy(true);
          try {
            await mutate('/settings', { wanDepsDir: modal.querySelector('#wan-deps').value }, settingsRevision);
            notify('制作环境设置已保存'); modal.close();
          }
          catch (e) { modal.querySelector('[data-env-error]').textContent = e.message; }
          finally { save.disabled = false; setBusy(false); paint(); }
        }; return true;
      }
      if (button.dataset.ops === 'details') {
        const id = button.dataset.id, version = ++detailVersion;
        readVersion = version;
        const { task, runs } = snapshot.panelRevision
          ? await request('/api/operations/tasks/' + encodeURIComponent(id))
          : { task: snapshot.tasks.find(t => t.id === id), runs: snapshot.runs.filter(r => r.taskId === id) };
        if (version !== detailVersion || !root()) return true;
        if (task?.id !== id || !Array.isArray(runs) || runs.some(run => run?.taskId !== id))
          throw new Error('回执与所选任务不一致，请刷新后核对。');
        if (task.kind === 'backup.full') { backupDialog(task, runs); return true; }
        const modal = dialog(task.name, `<pre style="white-space:pre-wrap;overflow-wrap:anywhere;max-height:60vh;overflow:auto">${esc(JSON.stringify({ task, runs }, null, 2))}</pre><button class="button button-light" data-export>导出回执</button>`, { wide: true });
        modal.querySelector('[data-export]').onclick = () => download({ task, runs }, `task-${task.id}.json`); return true;
      }
      if (busy) return true;
      writing = true; setBusy(true);
      await mutate('/tasks/' + encodeURIComponent(button.dataset.id) + '/' + op); notify('任务状态已更新');
    } catch (e) {
      if (!writing && (originalMount !== mountVersion || !root() || readVersion !== undefined && readVersion !== detailVersion)) return true;
      notify(e.message);
      if (writing) await load({ recover: true });
    }
    finally { if (writing) { setBusy(false); paint(); } }
    return true;
  }
  document.addEventListener('change', event => {
    if (event.target.id === 'ops-jump') { changeList({ page: Number(event.target.value) }); return; }
    if (event.target.id === 'ops-kind') { restorePending = false; kind = event.target.value; formDraft = {}; paintEditor(); return; }
    if (event.target.form?.id === 'operations-form' && event.target.tagName === 'SELECT' && event.target.id !== 'ops-repeat') {
      captureForm(); updateChoices(false);
    }
  });
  document.addEventListener('input', event => {
    if (event.target.id === 'ops-search') { changeList({ query: event.target.value }); return; }
    if (event.target.form?.id === 'operations-form' && event.target.id !== 'ops-kind') captureForm();
  });
  return { handleClick, handleSubmit(event) { if (event.target.id !== 'operations-form') return false; void submit(event); return true; },
    render() { return `<section id="operations-root"><div class="page-head"><div><p class="eyebrow">AUTOMATION</p><h1>运营任务中心</h1><p>采集、研究、制作、回采和备份的执行记录放在一起。</p></div><div class="form-actions"><button class="button button-light" data-ops="results">查看任务</button><button class="button button-light" data-ops="environment">制作环境</button><button class="button button-light" data-ops="refresh">刷新</button></div></div><p role="status" data-ops-status>正在连接任务调度器…</p><section class="card" data-ops-editor>${snapshot ? editor() : '正在加载…'}</section>${operationNavigation()}</section>`; },
    unmount() { renderedList = null; lastMarkup = null; clearTimeout(timer); detachVisibility?.(); ++mountVersion; ++generation; ++detailVersion; },
    async mount(id='') {
      clearTimeout(timer); detachVisibility?.();
      const host=root(), version = ++mountVersion;
      const mounted = () => host?.isConnected && version === mountVersion && root() === host;
      showTask(id);
      let polling = false, initial = true;
      const poll = async () => {
        if (polling || document.hidden || (!initial && !mounted())) return;
        clearTimeout(timer); polling = true;
        try { await load({ editor: initial }); initial = false; }
        finally {
          polling = false;
          if (mounted() && !document.hidden) timer = setTimeout(poll, 3000);
        }
      };
      const visibility = () => {
        if (!mounted()) return;
        clearTimeout(timer);
        if (!document.hidden) void poll();
      };
      document.addEventListener('visibilitychange', visibility);
      detachVisibility = () => document.removeEventListener?.('visibilitychange', visibility);
      await poll();
    },
  };
}
