import { dialog, download, esc } from './workspace-ui.js';
import { decodeAssessmentFile, maxBytes, parseAssessment } from '../shared/amazon-assessment.mjs';
import {
  compareAssessments, portfolioMarkdown, portfolioMetrics, portfolioSections, maxComparisons, portfolioNote, portfolioPrivacy
} from '../shared/amazon-portfolio.mjs';

export const metric = (title, value, style = '') => `<div class="us-metric ${style}"><span>${esc(title)}</span><strong>${esc(value)}</strong></div>`;
export function table(title, headers, rows, asinColumn) {
  const pairs = headers.length === 2;
  const cells = row => row.map((value, index) => {
    const label = pairs ? '' : `<span class="us-cell-label" aria-hidden="true">${esc(headers[index])}</span>`;
    const content = index === asinColumn && typeof value === 'string' && /^[A-Z0-9]{10}$/.test(value)
      ? `<a href="https://www.amazon.com/dp/${value}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer"
          aria-label="在新标签页打开 Amazon.com 商品 ${value}">${value}</a>` : esc(value);
    const negative = /^−\$\d/.test(value) ? ' class="us-negative"' : '';
    return `<td role="cell">${label}<span${negative}>${content}</span></td>`;
  }).join('');
  return `<div class="us-table ${pairs ? 'us-pairs' : 'us-responsive'}" role="region" aria-label="${esc(title)}" tabindex="0"><table role="table">
    <thead role="rowgroup"><tr role="row">${headers.map(label => '<th role="columnheader" scope="col">' + esc(label) + '</th>').join('')}</tr></thead>
    <tbody role="rowgroup">${rows.map(row => '<tr role="row">' + cells(row) + '</tr>').join('')}</tbody>
  </table></div>`;
}

const pageSize = 24;
export function pagedTable(block, page, kind) {
  const total = block.rows.length;
  const pages = Math.ceil(total / pageSize);
  const start = page * pageSize;
  const pager = pages < 2 ? '' : `<div class="us-line us-pager">
    <button type="button" class="text-link" data-${kind}-step="-1" ${page ? '' : 'disabled'}>上一页</button>
    <span role="status">第 ${page + 1} / ${pages} 页，共 ${total} 条</span>
    <button type="button" class="text-link" data-${kind}-step="1" ${page + 1 === pages ? 'disabled' : ''}>下一页</button>
  </div>`;
  return pager + table(block.title, block.headers, block.rows.slice(start, start + pageSize), block.asinColumn);
}

export function turnPage(target, blocks, kind) {
  const prefix = 'data-' + kind;
  const box = target.closest('[' + prefix + '-page]');
  const index = Number(box.closest('[' + prefix + '-index]').getAttribute(prefix + '-index'));
  const step = Number(target.getAttribute(prefix + '-step'));
  const next = Number(box.getAttribute(prefix + '-page')) + step;
  if (!blocks[index] || !Number.isInteger(next) || next < 0 || next * pageSize >= blocks[index].rows.length) return;
  box.innerHTML = pagedTable(blocks[index], next, kind);
  box.setAttribute(prefix + '-page', String(next));
  const action = box.querySelector('[' + prefix + '-step="' + step + '"]:enabled') || box.querySelector('button:enabled');
  action?.focus({ preventScroll: true });
  box.querySelector('.us-pager')?.scrollIntoView({ block: 'nearest' });
}

function comparisonView(model, blocks) {
  const summary = portfolioMetrics(model).map(([name, value]) => metric(name, value)).join('');
  const warnings = model.notes.map(note => `<p>${esc(note)}</p>`).join('');
  const sections = blocks.map((block, index) =>
    `<details class="us-compare-panel" data-compare-index="${index}" ${index === 0 ? 'open' : ''}>
      <summary>${esc(block.title)}</summary>
      <p class="us-help">${esc(block.note)}</p>
      <div data-compare-page="0">${pagedTable(block, 0, 'compare')}</div>
    </details>`).join('');
  return `<div class="us-results"><div class="us-metrics">${summary}</div>${warnings}</div>${sections}`;
}

// This view holds read-only snapshots. Closing it never changes a source file
// or the assessment editor underneath. Replace the set only after every new
// file has passed decoding, schema validation and calculation.
export function openAmazonPortfolio(initial = []) {
  let reading = false;
  let blocks = [];
  let model = initial.length ? compareAssessments(initial) : null;
  const title = '美国站多款测算对照';
  const el = dialog(title, `<section class="us-lab us-portfolio">
    <div class="us-line us-tools">
      <p>选 2 至 ${maxComparisons} 份测算 JSON，核对不同型号或同一款的多档报价。同一商品跨日核价时，保持商品名、规格、邮编和批次名称一致。文件只在本机读取。</p>
      <button type="button" class="button button-light" data-compare-load="replace">选择 JSON</button>
      <button type="button" class="button button-light" data-compare-load="append">追加 JSON</button>
      <input type="file" multiple accept=".json,application/json" hidden data-compare-file="replace">
      <input type="file" multiple accept=".json,application/json" hidden data-compare-file="append">
    </div>
    <div class="us-feedback" role="alert" data-compare-error></div>
    <p class="us-help" data-compare-note>${portfolioNote}</p>
    <details class="us-compare-entries"><summary>对照清单 <span data-compare-count></span></summary>
      <div data-compare-list></div>
    </details>
    <div data-compare-results></div>
    <div class="us-line us-footer">
      <span role="status" data-compare-status></span>
      <button type="button" class="button button-green" data-compare-save>导出对照 Markdown</button>
    </div>
  </section>`, { wide: true, guard: () => !reading });
  el.classList.add('us-dialog', 'us-comparison-dialog');
  el.setAttribute('aria-label', title);
  const root = el.querySelector('.us-portfolio');
  const find = selector => root.querySelector(selector);
  const tell = msg => { find('[data-compare-status]').textContent = msg; };
  const problem = find('[data-compare-error]');
  const save = find('[data-compare-save]');
  const results = find('[data-compare-results]');
  const entries = () => model?.entries || [];
  function render() {
    const rows = entries();
    const count = rows.length;
    find('[data-compare-count]').textContent = ' · ' + count + ' 份';
    find('[data-compare-list]').innerHTML = rows.map(({ data, name }, i) =>
      `<div class="us-compare-row"><span>${esc(name)} · ${esc(data.variant || '规格待补充')} · ${data.asOf}</span>
        <button type="button" class="text-link" data-compare-remove="${i}" aria-label="移除第 ${i + 1} 份测算">移除</button></div>`
    ).join('');
    find('.us-compare-entries').hidden = !count;
    find('[data-compare-load="append"]').hidden = !count;
    find('[data-compare-load="append"]').disabled = count === maxComparisons;
    find('[data-compare-load="replace"]').textContent = count ? '重选 JSON' : '选择 JSON';
    save.disabled = count < 2;
    blocks = count >= 2 ? portfolioSections(model) : [];
    results.innerHTML = count >= 2 ? comparisonView(model, blocks) :
      `<p class="us-compare-empty">${count ? '已保留 1 份测算，请追加要对照的 JSON。' : '可同时选择多款产品的测算文件。'}</p>`;
    problem.textContent = '';
    tell(portfolioPrivacy);
  }
  root.addEventListener('change', async event => {
    if (!event.target.matches('[data-compare-file]') || reading) return;
    const files = [...event.target.files];
    event.target.value = '';
    if (!files.length) return;
    const list = event.target.dataset.compareFile === 'append' ? entries().map(e => e.data) : [];
    reading = true;
    root.inert = true;
    tell('正在核对本地文件…');
    try {
      if (files.length + list.length > maxComparisons) throw new Error('最多对照 ' + maxComparisons + ' 份测算。');
      for (const [i, file] of files.entries()) {
        try {
          if (!/\.json$/i.test(file.name) || file.size > maxBytes) throw new Error('请选择 512 KB 以内的 JSON 文件。');
          list.push(parseAssessment(decodeAssessmentFile(await file.arrayBuffer())));
        } catch (error) { throw new Error('本次第 ' + (i + 1) + ' 份文件读取失败。' + error.message); }
      }
      const next = compareAssessments(list);
      model = next;
      render();
      tell('已读取 ' + files.length + ' 份。' + portfolioPrivacy);
    } catch (error) {
      problem.textContent = error.message + ' 这次选择的文件均未加入。';
      tell(entries().length ? '仍保留原清单中的 ' + entries().length + ' 份。' : '请重新选择文件。');
      problem.scrollIntoView({ block: 'nearest' });
    } finally {
      root.inert = false;
      reading = false;
    }
  });
  root.addEventListener('click', event => {
    if (reading) return;
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    if (button.dataset.compareStep) {
      turnPage(button, blocks, 'compare');
    } else if (button.dataset.compareLoad) {
      find('[data-compare-file="' + button.dataset.compareLoad + '"]').click();
    } else if (button.hasAttribute('data-compare-remove')) {
      const i = Number(button.dataset.compareRemove);
      const rest = entries().filter((_, index) => index !== i).map(e => e.data);
      model = rest.length ? compareAssessments(rest) : null;
      render();
      (find('[data-compare-remove="' + Math.min(i, rest.length - 1) + '"]') || find('[data-compare-load="replace"]')).focus();
    } else if (button === save && entries().length >= 2) {
      try {
        download(portfolioMarkdown(model), '美国站多款测算对照-内部.md', 'text/markdown;charset=utf-8');
        tell('已请求下载对照表，包含所有页。' + portfolioPrivacy);
      } catch (error) { tell('下载失败。' + error.message); }
    }
  });
  render();
  return el;
}

// Excel places a TSV rectangle on the clipboard. Keep the last tabs intact:
// the rightmost columns may intentionally be blank. Previewing never changes
// the caller's view, even if the pasted data are malformed.
export function openTablePaste({ name, span, instructions, inspect, commit }) {
  const title = '粘贴' + name;
  const el = dialog(title, `<section class="us-lab us-paste">
    <p class="us-help">从 Excel 复制 ${esc(span)} 列，包含第 1 行表头和数据行。${esc(instructions)}</p>
    <label class="us-field">粘贴表格内容
      <textarea rows="7" spellcheck="false" wrap="off" autocomplete="off" autocapitalize="off"
        data-table-text placeholder="在这里粘贴完整选区，最大 512 KB"></textarea>
    </label>
    <p class="us-feedback" data-table-error role="alert"></p>
    <p class="us-help" data-table-note role="status"></p>
    <div class="us-line">
      <button class="button button-light" type="button" data-table-preview>检查内容</button>
      <button class="button button-green" type="button" data-table-apply disabled>应用整表</button>
    </div>
  </section>`, { wide:true });
  el.classList.add('us-dialog','us-paste-dialog');
  el.setAttribute('aria-label', title);
  const find = id => el.querySelector('[data-table-' + id + ']');
  const field = find('text'), error = find('error'), note = find('note'), apply = find('apply');
  let preview = null;
  function reset() {
    preview = null;
    apply.disabled = true;
    error.textContent = '';
    note.textContent = '只在本机核查。确认应用后替换当前视图，原文件保持不变。';
  }
  field.addEventListener('input', reset);
  el.addEventListener('close', () => { preview = null; field.value = ''; }, { once:true });
  find('preview').onclick = () => {
    reset();
    try {
      const text = field.value;
      if (!text.trim()) throw new Error('请先粘贴含表头的数据。');
      if (text.length > maxBytes || new TextEncoder().encode(text).length > maxBytes) {
        throw new Error('内容超过 512 KB，请缩小选区后重试。');
      }
      const result = inspect(text);
      preview = { text, model:result.model };
      field.scrollTop = field.scrollLeft = 0;
      note.textContent = result.note + ' 确认后将替换当前视图。';
      apply.disabled = false;
      apply.focus();
    } catch (problem) {
      error.textContent = problem.message;
      const line = Number(problem.message.match(/第\s*(\d+)\s*行/)?.[1]);
      if (line > 0) {
        const lines = field.value.split('\n');
        if (line > lines.length) return;
        const start = lines.slice(0,line-1).reduce((n,s) => n + s.length + 1,0);
        field.focus();
        field.setSelectionRange(start, start + lines[line-1].length);
      }
      error.scrollIntoView({block:'nearest'});
    }
  };
  apply.onclick = () => {
    if (!preview || preview.text !== field.value) {
      reset();
      error.textContent = '粘贴内容已改变，请重新检查。';
      return;
    }
    commit(preview);
    el.close();
  };
  reset();
  field.focus();
  return el;
}
