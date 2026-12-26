import { esc } from './workspace-ui.js';
import { activeQueueCount, activeQueueLimit, archiveBatchLimit, inReviewWindow, needsPublicationReview, needsManualReview, canArchivePublication, automationStatuses } from '../shared/automation-model.mjs';
import { reviewDraft } from './automation-draft.js';

function normalize(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase();
}

// Never spread the previous snapshot: omitted live fields (e.g. a resolved
// schedule problem) must disappear even while the persisted rows stay equal.
export function mergeQueueRows(previous, response) {
  if (!response?.reuseQueueRows) return response;
  if (!previous?.revision || previous.revision !== response.revision ||
      !Array.isArray(previous.items) || !Array.isArray(previous.events)) {
    throw new Error('发布队列版本已变化，请刷新完整记录。');
  }
  const { reuseQueueRows, sourceIssues, ...live } = response;
  // The workbench can bind (or correct) a platform work independently of
  // the queue revision. Keep previous snapshots immutable when it does.
  let items = previous.items;
  for (const [i, row] of previous.items.entries()) {
    const issue = sourceIssues?.[row.id];
    if (issue === row.sourceIssue) continue;
    if (items === previous.items) items = items.slice();
    const { sourceIssue, ...rest } = row;
    items[i] = issue ? { ...rest, sourceIssue: issue } : rest;
  }
  return { ...live, items, events: previous.events };
}

// Correlate the exact approval after losing its HTTP response. This is a
// queue acknowledgement only and says nothing about a platform submission.
export function confirmedApproval(snapshot, item, input, config) {
  if (!input.requestId || !input.expectedSha256 || !Array.isArray(snapshot?.items)) return false;
  const rows = snapshot.items.filter(row => row.id === item.id || row.approval?.requestId === input.requestId);
  if (rows.length !== 1 || rows[0].id !== item.id || rows[0].status !== 'approved' || needsPublicationReview(rows[0])) return false;
  const { approval: saved } = rows[0];
  return saved?.requestId === input.requestId && saved.sha256 === input.expectedSha256 &&
    saved.accountId === input.accountId && saved.scheduledAt === input.scheduledAt &&
    saved.title === input.title.trim() && saved.caption === input.caption.trim() &&
    (saved.contentDeclaration || '') === (item.contentDeclaration || input.contentDeclaration || '') &&
    saved.publishChannel === input.publishChannel && saved.accountKey === input.accountKey &&
    saved.browserId === config.browserId && saved.reviewWorkspace === config.reviewWorkspace &&
    saved.openApiWorkspace === config.openApiWorkspace &&
    saved.reviewSince === config.reviewSince && saved.scheduleMode === 'daily-time';
}

export function queueItems(items, config, filter, search, added) {
  const terms = normalize(search).trim().split(/\s+/).filter(Boolean);
  return items.filter(item => {
    const current = inReviewWindow(item, config);
    if (filter === 'archived') {
      if (!item.queueArchivedAt) return false;
    } else if (item.queueArchivedAt) return false;
    else if (filter === 'verify') {
      if (!needsManualReview(item)) return false;
    } else if (filter === 'review') {
      if (!needsPublicationReview(item) && !item.sourceIssue) return false;
    } else if (filter === 'history') {
      if (current && !['submitted', 'published'].includes(item.status)) return false;
    } else {
      if (!current) return false;
      if (filter === 'added' && !added?.has(item.id)) return false;
      if (filter === 'approved' && (item.status !== 'approved' || needsPublicationReview(item))) return false;
      if (filter === 'active' && ['submitted', 'published', 'cancelled'].includes(item.status)) return false;
    }
    if (!terms.length) return true;
    const text = normalize([item.fileName, item.title, item.caption, item.approval?.accountId, item.publishedUrl].join('\n'));
    return terms.every(term => text.includes(term));
  });
}

export function queueToolbar({ config, settingsDirty, filter, search, scan, readOnly, items = [], organize = false }) {
  const count = activeQueueCount(items), archived = items.length - count;
  const options = [
    ['active', '待处理'], ...(scan?.newIds.size ? [['added', scan.repaired ? '本次导入与恢复' : '本次新增']] : []),
    ...(filter === 'verify' || items.some(needsManualReview) ? [['verify', '需人工核实']] : []),
    ['review', '待核实与待审核'], ['approved', '已批准'],
    ['history', config.reviewSince ? '历史与回执' : '提交与发布记录'], ['all', config.reviewSince ? '本期全部' : '全部'],
    ...(organize || archived ? [['archived', '已归档（' + archived + '）']] : [])
  ];
  return `<div class="automation-toolbar">
    <button class="button button-light" data-auto="scan" ${readOnly || !config.folder || settingsDirty ? 'disabled' : ''}>扫描视频文件夹</button>
    <button class="button button-light" data-auto="export">导出发布记录</button>
    ${organize && !readOnly && items.length ? `<button class="button button-light" data-auto="organize">${filter === 'archived' ? '批量恢复' : '批量归档'}</button>` : ''}
  </div>
  ${organize && (archived || count >= activeQueueLimit * 0.9)
    ? `<p class="automation-capacity">队列占用 ${count} / ${activeQueueLimit} 条 · 已归档 ${archived} 条。归档保留文件和回执，重复扫描不会重新入队。</p>` : ''}
  ${scan && !scan.imported ? scanReport(scan) : ''}
  <div class="automation-lookup">
    <select id="auto-filter" aria-label="筛选发布队列">${options.map(([key, label]) =>
      `<option value="${key}" ${filter === key ? 'selected' : ''}>${label}</option>`).join('')}</select>
    <input id="auto-search" type="search" maxlength="120" aria-label="搜索当前列表的标题、文案、文件名、账号或作品链接" placeholder="搜索标题、文案、文件名或抖音号" autocomplete="off" value="${esc(search)}" aria-controls="automation-items">
  </div>`;
}

function scanReport({ found, added, existing, skipped, alreadyArchived }) {
  return `<div class="automation-scan">
    <div role="status">${found ?
      `找到 ${found} 条视频，新增 <b>${added}</b> 条，已有 ${existing} 条${alreadyArchived ? '（其中已归档 ' + alreadyArchived + ' 条）' : ''}，跳过 ${skipped.length} 条。` :
      '没有找到视频。只扫描当前文件夹的 MP4、MOV 和 WebM 文件。'}</div>
    ${skipped.length ? `<details id="auto-skipped"><summary>查看跳过原因（${skipped.length}）</summary><ul>
      ${skipped.map(({ fileName, reason }) => `<li><b>${esc(fileName)}</b> · ${esc(reason)}</li>`).join('')}
    </ul></details>` : ''}
  </div>`;
}

export function organizeOptions(snapshot, rows, restoring) {
  const candidates = rows.filter(item => !!item.queueArchivedAt === restoring && canArchivePublication(item) &&
    (restoring || !reviewDraft(item, snapshot.config).read()));
  const available = Math.max(0, activeQueueLimit - activeQueueCount(snapshot.items));
  const limit = restoring ? Math.min(archiveBatchLimit, available) : archiveBatchLimit;
  return { candidates, limit };
}

export function organizeMarkup(candidates, restoring, limit, single) {
  const action = restoring ? '恢复' : '归档';
  return `<form id="automation-organize">
    <p>${restoring ? '恢复到原来的队列分组。历史记录仍不可审批。' : '所选记录将移入「已归档」，可随时恢复。原文件和回执继续保留，查重仍然有效。'}</p>
    <p class="form-hint">不会更改排期、启用计划或投稿。${single ? '' : '仅列出当前筛选中可整理的记录，包含其他分页。已跳过未保存的编辑和需要核实的任务。'}</p>
    ${single ? '' : `<div class="auto-organize-tools"><button type="button" class="text-link" data-select-batch>选中${candidates.length > limit ? '前 ' + limit + ' 条' : '全部'}</button>
    <button type="button" class="text-link" data-clear-batch>清空选择</button></div>`}
    <div class="auto-organize-list">${candidates.map(item => `<label>
      <input type="checkbox" name="ids" value="${esc(item.id)}" ${single ? 'checked' : ''}>
      <span><b>${esc(item.title)}</b><small>${esc(automationStatuses[item.status])} · ${esc(item.fileName)}</small></span>
    </label>`).join('')}</div>
    <p class="form-hint" role="status" data-selection></p>
    <p class="form-error" role="alert"></p>
    <div class="form-actions"><button type="submit" class="button button-green" disabled>确认${action}</button></div>
  </form>`;
}
