import { esc, csv } from './workspace-ui.js';
import { shopPlatforms } from '../workbuddy/connector/lib/shop-products.mjs';
import { metricValue } from '../workbuddy/connector/lib/workspace-actions.mjs';
import {
  measurements, measurementLabels, metricPlatformOf, observationTime, observationLabel, measuredInteractions
} from '../workbuddy/connector/lib/metric-observation.mjs';

const pageSize = 12;
const names = { 'douyin-tracking': '抖音回采', 'bilibili-tracking': 'B 站回采', manual: '手动补录', workbuddy: 'WorkBuddy', legacy: '历史记录' };
const fields = Object.keys(measurementLabels);
const percentages = new Set(['completion', 'retention', 'conversion']);
const display = (row, key) => {
  const value = metricValue(row[key], key);
  return value == null ? '—' : value + (percentages.has(key) ? '%' : '');
};
const platformName = key => Object.hasOwn(shopPlatforms, key) ? shopPlatforms[key] :
  key === 'conflict' ? '平台待核对' : key ? '其他平台' : '平台未标注';
const time = entry => entry.at || '时间未记录';

export function metricHistory(state) {
  const platformOf = metricPlatformOf(state.drafts);
  const drafts = new Map(state.drafts?.map(draft => [draft.id, draft]));
  const ids = new Set(), duplicates = new Set();
  for (const row of state.metrics) {
    if (ids.has(row.id)) duplicates.add(row.id);
    ids.add(row.id);
  }
  const stamp = entry => Number.isFinite(entry.instant) ? entry.instant : -Infinity;
  return state.metrics.map((row, order) => {
    const draft = drafts.get(row.draftId);
    const platform = platformName(platformOf(row));
    const source = Object.hasOwn(names, row.source) ? row.source : 'legacy';
    const title = row.mTitle || row.title || draft?.pubTitle || draft?.title || '未命名作品';
    const at = observationLabel(row);
    const search = [title, draft?.pubTitle, draft?.title, row.platformWorkId, row.reflection, at, platform, names[source]]
      .filter(Boolean).join(' ').toLowerCase();
    const instant = observationTime(row);
    const measured = measurements.some(key => metricValue(row[key], key) != null);
    const removable = typeof row.id === 'string' && row.id.length > 0 && !duplicates.has(row.id);
    return { row, title, platform, source, at, instant, order, measured, search, removable };
  }).sort((a, b) => stamp(b) - stamp(a) || b.order - a.order);
}

export function matchingHistory(entries, { search = '', source = '', platform = '' } = {}) {
  const query = search.trim().toLowerCase();
  return entries.filter(entry => (!source || source === entry.source) && (!platform || platform === entry.platform) &&
    (!query || entry.search.includes(query)));
}

export function historyExport(entries) {
  const label = key => measurementLabels[key] + (percentages.has(key) ? '（%）' : '');
  return [['观察时间（北京时间）', '平台', '来源', '作品', '平台作品编号', '发布日期',
    ...fields.map(label), '互动量（赞评分享）', '复盘', ...measurements.map(key => measurementLabels[key] + '观察时间（北京时间）')],
  ...entries.map(({ row, title, at, source, platform }) => [at, platform, names[source], title, row.platformWorkId || '',
    row.mPublished || '', ...fields.map(key => metricValue(row[key], key)), measuredInteractions(row), row.reflection || '',
    ...measurements.map(key => metricValue(row[key], key) == null ? '' : observationLabel(row, key))])];
}

function hasPreviousReading(row) {
  const t = observationTime(row);
  return !!row.metricObservedAt && measurements.some(key => metricValue(row[key], key) != null && observationTime(row, key) !== t);
}

export function recentMetric(entries) {
  const entry = entries.find(item => item.measured && Number.isFinite(item.instant));
  if (!entry) return '<p class="muted">还没有带观察日期的指标。可以补录真实读数，也可以等待平台回采。</p>';
  const { row, title, source, platform } = entry;
  const plays = metricValue(row.plays, 'plays'), baseline = metricValue(row.baseline, 'baseline');
  const comparison = plays == null || baseline == null ? '' :
    `<div class="notice ${plays >= baseline ? 'green' : ''}">对比基线 ${baseline} 次 · ${plays >= baseline ? '达到或超过' : '低于'}当前基线</div>`;
  const items = [['完播率', display(row, 'completion')], ['互动量', measuredInteractions(row) ?? '—'], ['粉丝转化', display(row, 'conversion')]];
  return `<p class="mh-lead">${esc(title)}</p><p class="mh-caption">${esc(platform)} · ${names[source]} · ${esc(time(entry))}（北京）</p>
    <div class="metric-value">${display(row, 'plays')}<span class="mh-caption"> 次播放</span></div>
    <div class="mh-numbers">${items.map(([name, value]) => `<div><span>${name}</span><strong>${value}</strong></div>`).join('')}</div>
    <p class="mh-caption">互动量为点赞、评论和分享之和，缺项时显示“—”。${hasPreviousReading(row) ? '含此前读数，各项观察时间见历史详情。' : ''}</p>${comparison}`;
}

function historyItem({ row, title, platform, source, at, removable }, index) {
  const readings = fields.filter(key => metricValue(row[key], key) != null).map(key =>
    `<div><dt>${measurementLabels[key]}</dt><dd>${display(row, key)}</dd><dd class="mh-caption">${key === 'baseline' ? '参考值' : esc(observationLabel(row, key) || '时间未记录')}</dd></div>`).join('');
  const more = hasPreviousReading(row) ? '<span class="mh-older">含此前读数</span>' : '';
  return `<details class="mh-item" data-history-index="${index}">
    <summary><span class="mh-primary"><strong>${esc(title)}</strong><span class="mh-caption">${esc(at || '时间未记录')} · ${esc(platform)} · ${names[source]}${more}</span></span>
    <span class="mh-figures">${['plays', 'completion', 'likes', 'mComments'].map(key =>
      `<span><small>${measurementLabels[key]}</small><b>${display(row, key)}</b></span>`).join('')}</span></summary>
    <div class="mh-detail">${row.platformWorkId ? `<p>作品编号 · ${esc(row.platformWorkId)}</p>` : ''}
    ${row.mPublished ? `<p>发布日期 · ${esc(row.mPublished)}</p>` : ''}
    ${readings ? `<dl>${readings}</dl>` : '<p class="mh-caption">暂无实测读数</p>'}
    <div class="mh-reflection"><p>${esc(row.reflection || '尚未填写复盘。')}</p>${removable ?
      `<button type="button" class="text-link" data-history-edit="${index}">${['douyin-tracking', 'bilibili-tracking'].includes(source) ? '编辑复盘' : '编辑记录'}</button>
      <button type="button" class="text-link" data-history-delete="${index}">移入回收站</button>` : '<small>记录编号待核对</small>'}</div></div>
  </details>`;
}

const selections = () => ({ search: '', platform: '', source: '' });
export function createMetricHistory({ getState, removeMetric, editMetric, exportRows = csv }) {
  let entries = [], filtered = [], page = 1, filter = selections(), account;
  const host = () => document.getElementById('metric-history');
  const control = key => host().querySelector('[data-history-' + key + ']');
  const opened = new Set();

  function displayPage() {
    const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
    page = Math.min(Math.max(1, page), pages);
    const first = (page - 1) * pageSize;
    const items = filtered.slice(first, first + pageSize);
    control('range').textContent = filtered.length
      ? `第 ${first + 1}–${first + items.length} 条，共 ${filtered.length} 条` : '共 0 条';
    control('export').disabled = !filtered.length;
    control('clear').hidden = !Object.values(filter).some(Boolean);
    control('list').innerHTML = items.map((item, i) => historyItem(item, first + i)).join('') ||
      `<div class="mh-empty">${entries.length ? '没有符合筛选条件的记录。' : '保存首条效果记录后，可以在这里查看和导出。'}</div>`;
    for (const detail of control('list').querySelectorAll('details')) {
      const item = filtered[Number(detail.dataset.historyIndex)];
      if (item.removable && opened.has(item.row.id)) detail.open = true;
    }
    control('pages').hidden = pages <= 1;
    control('page').textContent = page + ' / ' + pages;
    control('prev').disabled = page <= 1;
    control('next').disabled = page === pages;
  }

  function applyFilters() {
    filtered = matchingHistory(entries, filter);
    displayPage();
  }

  function refresh() {
    const root = host();
    if (!root || !control('list')) return;
    const state = getState();
    if (account !== state.account) {
      account = state.account;
      filter = selections(); page = 1; opened.clear();
    }
    entries = metricHistory(state);
    const latest = document.getElementById('metric-latest');
    if (latest) latest.innerHTML = recentMetric(entries);
    const platforms = [...new Set(entries.map(entry => entry.platform))];
    if (filter.platform && !platforms.includes(filter.platform)) platforms.push(filter.platform);
    const options = '<option value="">全部平台</option>' + platforms.map(value =>
      `<option value="${esc(value)}">${esc(value)}</option>`).join('');
    if (control('platform').innerHTML !== options) control('platform').innerHTML = options;
    for (const [key, value] of Object.entries(filter)) {
      if (control(key).value !== value) control(key).value = value;
    }
    applyFilters();
  }

  function mount() {
    const root = host();
    if (!root) return;
    if (control('list')) return refresh();
    root.innerHTML = `<div class="section-row"><h2>历史表现</h2>
      <button class="button button-light" type="button" data-history-export>导出筛选结果 CSV</button></div>
      <div class="card"><div class="mh-filters">
      <input type="search" data-history-search aria-label="搜索效果记录" placeholder="搜索作品、编号、日期或复盘">
      <select data-history-platform aria-label="按平台筛选"></select>
      <select data-history-source aria-label="按记录来源筛选"><option value="">全部来源</option>
      ${Object.entries(names).map(([key, label]) => `<option value="${key}">${label}</option>`).join('')}</select></div>
      <div class="mh-meta"><span data-history-range role="status"></span>
      <span>按观察时间倒序 · 北京时间</span><button type="button" class="text-link" data-history-clear>清空筛选</button></div>
      <div data-history-list></div>
      <div class="mh-pages" data-history-pages><button type="button" class="button button-light" data-history-prev>上一页</button>
        <span data-history-page></span><button type="button" class="button button-light" data-history-next>下一页</button></div></div>`;
    for (const key of Object.keys(filter)) control(key).addEventListener(key === 'search' ? 'input' : 'change', event => {
      filter[key] = event.target.value;
      page = 1; applyFilters();
    });
    control('export').addEventListener('click', () => {
      if (filtered.length) exportRows(historyExport(filtered), '历史表现.csv');
    });
    control('clear').addEventListener('click', () => {
      filter = selections(); page = 1; refresh(); control('search').focus();
    });
    for (const key of ['prev', 'next']) control(key).addEventListener('click', () => {
      page += key === 'next' ? 1 : -1;
      displayPage();
      const first = control('list').querySelector('summary');
      first?.focus({ preventScroll: true });
      root.scrollIntoView({ block: 'start' });
    });
    root.addEventListener('toggle', event => {
      if (!root.contains(event.target) || !event.target.matches('details[data-history-index]')) return;
      const item = filtered[Number(event.target.dataset.historyIndex)];
      if (item?.removable) event.target.open ? opened.add(item.row.id) : opened.delete(item.row.id);
    }, true);
    root.addEventListener('click', event => {
      const button = event.target.closest('[data-history-delete], [data-history-edit]');
      if (!button) return;
      const item = filtered[Number(button.dataset.historyDelete ?? button.dataset.historyEdit)];
      if (!item?.removable || !getState().metrics.includes(item.row)) return refresh();
      if (button.hasAttribute('data-history-edit')) return editMetric(item.row.id);
      if (removeMetric(item.row.id)) opened.delete(item.row.id);
    });
    refresh();
  }
  return { mount, refresh };
}
