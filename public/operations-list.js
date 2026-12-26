import { recoveredWanSource } from '../shared/desk-activity.mjs';

const filters = {
  all: '全部', attention: '需处理', active: '运行与排期', paused: '待执行', done: '已结束'
};
const pageSize = 12;
export const operationStatuses = { paused: '待执行', scheduled: '已排期', running: '执行中', completed: '已完成',
  requires_action: '需要处理', failed: '失败', unknown: '结果待核实', interrupted: '执行中断', cancelled: '已取消' };

function groupFor(task, recovered) {
  if (recovered || task.status === 'completed' || task.status === 'cancelled') return 'done';
  if (task.status === 'paused') return 'paused';
  if (task.status === 'running' || task.status === 'scheduled') return 'active';
  return 'attention';
}

export function operationSummary(task, run, recovered) {
  if (recovered) return '已有视频已由恢复任务下载并完成核验，原中断回执保留在详情中。';
  if (task.kind === 'media.wan' && task.status === 'unknown')
    return '生成结果尚未完成本地核验。可查看回执，或恢复下载已返回的视频。';
  if (!run) return '可在详情中查看执行回执。';
  if (run.status === 'running') return run.progress?.message || '已记录执行意图，正在处理。';
  if (run.status === 'completed') return run.output?.summary || '已完成';
  if (run.error) return String(run.error).slice(0, 160) + (run.error.length > 160 ? '…（完整原因见回执）' : '');
  return operationStatuses[run.status] || '请查看本次执行回执。';
}

// Search only the panel's local summary. No extra requests or inspection of
// private inputs. The linked task selects its actual page exactly once.
export function operationPage(snapshot, { query = '', group = 'all', page = 1, locate = '' } = {}) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const labels = new Map(snapshot.catalog.map(item => [item.kind, item.label]));
  const runs = new Map(), attempted = new Set(), downloads = new Set();
  const identifiers = new Set();
  if (terms.length) for (const task of snapshot.tasks) {
    identifiers.add(task.id.toLowerCase());
    if (task.lastRunId) identifiers.add(task.lastRunId.toLowerCase());
  }
  for (const row of snapshot.runs) {
    runs.set(row.id, row); attempted.add(row.taskId);
    const original = recoveredWanSource(row);
    if (original) downloads.add(original);
  }
  const matching = [], counts = Object.fromEntries(Object.keys(filters).map(key => [key, 0]));
  if (!Object.hasOwn(filters, group)) group = 'all';
  for (let i = snapshot.tasks.length - 1; i >= 0; i--) {
    const task = snapshot.tasks[i], run = runs.get(task.lastRunId);
    const original = task.kind === 'media.wan' ? task.id
      : task.kind === 'media.wanRecover' && task.status !== 'completed' ? task.input?.taskId : '';
    const recovered = !task.enabled && task.status !== 'running' && !!original &&
      (task.recovered === true || downloads.has(original));
    const label = labels.get(task.kind) || (task.kind === 'media.studio' ? '制作台 · 分镜合成' : task.kind);
    const status = recovered ? '已恢复下载' : operationStatuses[task.status] || task.status;
    if (terms.length) {
      const text = [task.id, task.name, task.kind, label, status, run?.id, run?.error, run?.output?.summary].join(' ').toLowerCase();
      // A pasted complete ID must not bring up similarly prefixed receipts.
      if (!terms.every(term => identifiers.has(term)
        ? task.id.toLowerCase() === term || task.lastRunId?.toLowerCase() === term
        : text.includes(term))) continue;
    }
    const key = groupFor(task, recovered);
    counts.all++; counts[key]++;
    if (group === 'all' || group === key) matching.push({ task, run, label, status, recovered,
      attempted: task.attempted || attempted.has(task.id) });
  }
  const total = matching.length, pages = Math.max(1, Math.ceil(total / pageSize));
  const position = locate ? matching.findIndex(row => row.task.id === locate) : -1;
  page = position >= 0 ? Math.floor(position / pageSize) + 1 : Math.min(pages, Math.max(1, Math.trunc(page) || 1));
  const start = (page - 1) * pageSize;
  return { rows: matching.slice(start, start + pageSize), counts, group, total, pages, page,
    from: total ? start + 1 : 0, to: Math.min(total, start + pageSize) };
}

export function operationNavigation() {
  return `<section class="ops-results" aria-labelledby="ops-list-title">
    <div class="section-row"><h2 id="ops-list-title" tabindex="-1">任务与执行结果</h2>
      <div class="ops-position"><span data-ops-range role="status" aria-live="polite"></span>
        <select id="ops-jump" aria-label="跳转到任务列表页" hidden></select></div></div>
    <div class="ops-tools" data-ops-tools hidden>
      <div class="ops-filters" role="group" aria-label="按任务状态筛选">${Object.entries(filters).map(([key, label]) =>
        `<button type="button" data-ops="filter" data-filter="${key}" aria-pressed="${key === 'all'}">${label} <span data-ops-count="${key}">0</span></button>`).join('')}</div>
      <div class="ops-search"><input type="search" id="ops-search" maxlength="160" autocomplete="off" aria-label="搜索任务名称、功能、编号或错误" placeholder="搜索名称、功能、编号或错误">
        <button type="button" data-ops="reset" hidden>重置</button></div>
    </div>
    <div class="grid grid-2" data-ops-list></div>
    <nav class="ops-pages" aria-label="运营任务分页" data-ops-pages hidden>
      <button type="button" class="button button-light" data-ops="prev">上一页</button>
      <span data-ops-page></span>
      <button type="button" class="button button-light" data-ops="next">下一页</button>
    </nav></section>`;
}

export function updateNavigation(root, view, query, total) {
  const tools = root.querySelector('[data-ops-tools]');
  if (!tools) return;
  const { group, counts, page, pages, from, to } = view;
  tools.hidden = !total && !query && group === 'all';
  const search = tools.querySelector('#ops-search');
  if (search.value !== query) search.value = query;
  tools.querySelector('[data-ops="reset"]').hidden = !query && group === 'all';
  for (const button of tools.querySelectorAll('[data-filter]')) {
    const key = button.dataset.filter;
    button.setAttribute('aria-pressed', String(key === group));
    button.querySelector('[data-ops-count]').textContent = counts[key];
  }
  const range = root.querySelector('[data-ops-range]');
  const text = view.total ? `${from}–${to} / ${view.total} 条` : total ? '没有匹配的任务' : '';
  if (range.textContent !== text) range.textContent = text;
  const jump = root.querySelector('#ops-jump');
  jump.hidden = pages <= 1;
  if (jump.options.length !== pages)
    jump.innerHTML = Array.from({ length: pages }, (_, i) => `<option value="${i + 1}">第 ${i + 1} 页</option>`).join('');
  jump.value = String(page);
  const nav = root.querySelector('[data-ops-pages]');
  nav.hidden = pages <= 1;
  nav.querySelector('[data-ops="prev"]').disabled = page <= 1;
  nav.querySelector('[data-ops="next"]').disabled = page >= pages;
  nav.querySelector('[data-ops-page]').textContent = `第 ${page} / ${pages} 页`;
}
