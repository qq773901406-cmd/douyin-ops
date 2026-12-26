import { dialog, download, esc } from './workspace-ui.js';
import { metric, pagedTable, turnPage, openTablePaste } from './amazon-results.js';
import { decodeAssessmentFile, maxBytes } from '../shared/amazon-assessment.mjs';
import {
  analyzeCatalog, catalogCaveat, catalogHeader, catalogMarkdown, catalogOptions, maxCatalogRows
} from '../shared/amazon-catalog.mjs';

export function openAmazonCatalog(plan = '') {
  const original = plan ? analyzeCatalog(plan) : null;
  let model = original, blocks = [], reading = false;
  const el = dialog('美国站商品建档核查', `<section class="us-lab us-portfolio us-demand us-catalog">
    <div class="us-tools">
      <div class="us-line">
        <button class="button button-green" data-catalog-open>打开建档表</button>
        <button class="button button-light" data-catalog-paste>粘贴建档表</button>
        <input type="file" data-catalog-file hidden accept=".tsv,.csv,text/csv,text/tab-separated-values">
        <button class="button button-light" data-catalog-template>下载${plan ? '待核配置' : '空表头'} TSV</button>
        <button class="text-link" data-catalog-reset hidden>返回待核配置</button>
      </div>
      <p class="us-help">每行一种独立销售配置。将编码列按文本导入，保留前导零。运输外箱仅填多件运输箱的 GTIN，别填运单号。最多 ${maxCatalogRows} 行、512 KB。</p>
      <details><summary>填写选项与证据</summary>
        <p class="us-help">${esc(catalogOptions)} 同款请填实际可购的美国站 ASIN。核查日期按 YYYY-MM-DD 填写，证据只填内部编号。已核指已在当前店铺确认相应销售或建档权限。</p>
      </details>
      <p class="us-feedback" role="alert" data-catalog-error></p>
    </div>
    <div class="us-line us-catalog-filter">
      <span data-catalog-label role="status"></span>
      <label>查看 <select data-catalog-filter>
        <option value="">全部配置</option><option>先纠错</option><option>待补证</option><option>交人工复核</option>
      </select></label>
    </div>
    <div data-catalog-results></div>
    <div class="us-footer us-line">
      <span>只在本机处理。导出含全部配置及内部记录。</span>
      <button class="button button-green" data-catalog-save>导出完整核查 Markdown</button>
    </div>
  </section>`, { wide: true, guard: () => !reading });
  el.classList.add('us-dialog', 'us-comparison-dialog');
  el.setAttribute('aria-label', '美国站商品建档核查');
  const find = key => el.querySelector('[data-catalog-' + key + ']');
  const file = find('file'), filter = find('filter'), save = find('save');
  const message = message => { find('label').textContent = message; };
  const problem = find('error');
  function render() {
    save.disabled = !model;
    filter.disabled = !model;
    find('reset').hidden = !original || model === original;
    if (!model) {
      blocks = [];
      find('results').innerHTML = '<div class="us-compare-empty">下载表头，填入一种或多种配置，再打开 UTF-8 TSV 或 CSV。</div>';
      return;
    }
    const { rows, counts } = model;
    const subset = filter.value ? rows.filter(r => r.status === filter.value) : rows;
    blocks = [
      { title: '逐行处理建议', headers: ['原表行', '核查编号', '实物对应', '结论', '处理建议'],
        rows: subset.map(r => [r.line, r.id, [r.brand, r.spec, r.unit].filter(Boolean).join(' · ') || '—', r.status, r.action]) },
      { title: '订货号和包装', headers: ['原表行', '核查编号', '完整订货号', '销售 GTIN', '多件运输外箱 GTIN', '编码核查'],
        rows: subset.map(r => [r.line, r.id, r.mpn || '—', r.gtin || '—', r.carton || '—', r.identity || '未查']) },
      { title: '目录与权限', headers: ['原表行', '核查编号', '目录核查', '可购 ASIN', '账号权限', '核查日期', '证据索引'],
        rows: subset.map(r => [r.line, r.id, r.match || '未查', r.asin || '—', r.access || '未查', r.date || '—', r.evidence || '—']) }
    ];
    find('results').innerHTML = `<div class="us-results"><div class="us-metrics">
      ${metric('全部配置', rows.length)}${metric('先纠错', counts.conflict)}${metric('待补证', counts.missing)}${metric('交人工复核', counts.review)}
      </div><p>${esc(catalogCaveat)}</p></div>
      ${!subset.length ? '<div class="us-compare-empty">当前筛选没有记录。</div>' :
        blocks.map((block, index) => `<details class="us-compare-panel" data-catalog-index="${index}" ${index ? '' : 'open'}>
          <summary>${esc(block.title)} · ${block.rows.length}</summary>
          <div data-catalog-page="0">${pagedTable(block, 0, 'catalog')}</div></details>`).join('')}`;
  }
  function show(data, title) {
    model = data;
    filter.value = '';
    problem.textContent = '';
    message(title);
    render();
  }
  const reset = () => show(original, original ? '待核配置 · 未填后台结果' : '选择建档表');
  filter.onchange = render;
  find('open').onclick = () => file.click();
  const paste = find('paste');
  paste.onclick = () => openTablePaste({
    name:'建档表', span:'A 到 N', instructions:'请保留条码前导零、空单元格和未填写的列。',
    inspect(text) {
      const model = analyzeCatalog(text);
      const { conflict, missing, review } = model.counts;
      return { model, note:`共 ${model.rows.length} 个配置，先纠错 ${conflict} 个，待补证 ${missing} 个，交人工复核 ${review} 个。` };
    },
    commit: ({ model }) => show(model, '粘贴的建档表')
  });
  find('reset').onclick = reset;
  el.addEventListener('click', event => {
    const step = event.target.closest('[data-catalog-step]');
    if (step) turnPage(step, blocks, 'catalog');
  });
  file.onchange = async () => {
    const input = file.files[0];
    if (!input || reading) return;
    file.value = '';
    reading = true;
    find('reset').disabled = find('open').disabled = paste.disabled = true;
    show(null, '正在读取…');
    try {
      if (input.size > maxBytes) throw new Error('请选择 512 KB 以内的 UTF-8 文件。');
      show(analyzeCatalog(decodeAssessmentFile(await input.arrayBuffer())), input.name);
    } catch (error) {
      show(null, '读取失败，已清空上次结果');
      problem.textContent = error.message;
    } finally {
      reading = false;
      find('reset').disabled = find('open').disabled = paste.disabled = false;
    }
  };
  find('template').onclick = () => download('\uFEFF' + (plan || catalogHeader + '\r\n'),
    '美国站商品建档核查表.tsv', 'text/tab-separated-values;charset=utf-8');
  save.onclick = () => {
    if (model) download(catalogMarkdown(model), '美国站商品建档核查.md', 'text/markdown;charset=utf-8');
  };
  reset();
  return el;
}
