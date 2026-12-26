import { dialog, download, esc } from './workspace-ui.js';
import { metric, pagedTable, turnPage, openTablePaste } from './amazon-results.js';
import { maxBytes, maxOffers, parseAssessment, decodeAssessmentFile } from '../shared/amazon-assessment.mjs';
import { maxComparisons } from '../shared/amazon-portfolio.mjs';
import { recheckIdsTable } from '../shared/amazon-offer-table.mjs';
import { analyzeDemandTable, demandView, demandMarkdown, demandHeader, topTermsScope, pricingScope } from '../shared/amazon-demand.mjs';
import { maxQueryBytes, decodeQueryReportFile, parseQueryReport } from '../shared/amazon-query-report.mjs';
import { readTopTerms } from '../shared/amazon-top-terms.mjs';
import { maxReportBytes } from '../shared/amazon-report-reader.mjs';
import { pricingBatchSize, pricingRequest, parsePricingReport, maxPricingBytes, decodePricingFile } from '../shared/amazon-pricing-report.mjs';

const limit = '请选择 512 KB 以内的 UTF-8 文件。';
async function readLocal(file) {
  if (file.size > maxBytes) throw new Error(limit);
  return decodeAssessmentFile(await file.arrayBuffer());
}

export function openAmazonDemand(initial = [], plan = '') {
  let assessments = initial;
  let input = plan;
  let model = input ? analyzeDemandTable(input, assessments) : null;
  let reading = false;
  let view = null;
  const el = dialog('美国站搜索需求核查', `<div class="us-report-reading" hidden>
    <span role="status"></span><button class="button button-light" data-demand-cancel>取消读取</button>
  </div>
  <section class="us-lab us-portfolio us-demand">
    <div class="us-tools">
      <div class="us-line">
        <button class="button button-green" data-demand-load="terms">打开需求表</button>
        <button class="button button-light" data-demand-paste>粘贴需求表</button>
        <input type="file" data-demand-file="terms" hidden accept=".tsv,.csv,text/csv,text/tab-separated-values">
        <button class="button button-light" data-demand-template>${plan ? '下载待查词表' : '下载空表头'} TSV</button>
        <button class="button button-light" data-demand-load="assessments">重选对照 JSON</button>
        <input type="file" data-demand-file="assessments" hidden multiple accept=".json,application/json">
        <button class="button button-light" data-demand-back hidden>返回需求表</button>
      </div>
      <p class="us-help" data-demand-count></p>
      <p class="us-help" data-demand-explain>按模板整理美国站商机探测器的搜索词数据，百分数保留 %。没有读数的词留空。与现有测算核对编号只查看子 ASIN，原报价不会修改。</p>
      <div class="us-line us-query-load">
        <button class="text-link" data-demand-load="pricing">打开报价响应 JSON</button>
        <input type="file" data-demand-file="pricing" hidden accept=".json,application/json">
        <select aria-label="选择报价请求批次" data-demand-price-batch hidden></select>
        <button class="text-link" data-demand-request hidden>下载报价请求</button>
        <span data-demand-price-note></span>
      </div>
      <div class="us-line us-query-load">
        <button class="text-link" data-demand-load="top">打开热门搜索词报告</button>
        <input type="file" data-demand-file="top" hidden accept=".json,.gz,application/json,application/gzip">
        <span data-demand-scope></span>
      </div>
      <div class="us-line us-query-load">
        <button class="text-link" data-demand-load="sqp">打开品牌搜索查询报告 JSON</button>
        <input type="file" data-demand-file="sqp" hidden accept=".json,application/json">
        <span>仅适用已授权的美国站 SP-API 报告，最多 32 MB。独立分析，不与选品数据合并。</span>
      </div>
      <p class="us-feedback" role="alert" data-demand-error></p>
    </div>
    <div data-demand-results></div>
    <div class="us-footer us-line">
      <span data-demand-status role="status"></span>
      <select aria-label="选择新编号核价范围" data-demand-batch hidden></select>
      <button class="button button-light" data-demand-check hidden>导出新编号核价表</button>
      <button class="button button-green" data-demand-save disabled>导出 Markdown</button>
    </div>
  </section>`, { wide: true, guard: () => !reading });
  el.classList.add('us-dialog', 'us-comparison-dialog', 'us-demand-dialog');
  el.setAttribute('aria-label', '美国站搜索需求核查');
  const root = el.querySelector('.us-demand');
  const find = selector => root.querySelector(selector);
  const message = text => { find('[data-demand-status]').textContent = text; };
  const problem = find('[data-demand-error]');
  const check = find('[data-demand-check]');
  const batch = find('[data-demand-batch]');
  const priceBatch = find('[data-demand-price-batch]');
  const request = find('[data-demand-request]');
  const progress = el.querySelector('.us-report-reading');
  const cancel = progress.querySelector('button');
  let active;
  cancel.addEventListener('click', () => active?.abort());
  el.addEventListener('close', () => active?.abort(), { once: true });
  const status = () => '仅本地处理。' + (model?.additional?.length
    ? '新编号请分型号核实，含旧记录每份最多 ' + maxOffers + ' 条。' : '导出前请核对内部资料。');
  function batchChoices(count) {
    batch.hidden = count <= maxOffers;
    batch.replaceChildren();
    if (batch.hidden) return;
    batch.add(new Option('全部 ' + count + ' 条（需拆分）', ''));
    for (let i = 0; i < count; i += maxOffers) {
      const n = i / maxOffers + 1;
      batch.add(new Option('第 ' + n + ' 批 · ' + (i + 1) + '–' + Math.min(i + maxOffers, count) + ' 条', String(n)));
    }
  }
  function render() {
    view = model ? demandView(model) : null;
    problem.textContent = '';
    const brand = !!model && model.type !== 'poe';
    const scope = topTermsScope(input, assessments);
    const count = scope.known.size;
    request.hidden = !count;
    priceBatch.hidden = count <= pricingBatchSize;
    priceBatch.replaceChildren();
    if (!priceBatch.hidden) {
      for (let i = 0; i < count; i += pricingBatchSize) {
        const n = 1 + i / pricingBatchSize;
        priceBatch.add(new Option('第 ' + n + ' 批 · ' + (i + 1) + '–' + Math.min(i + pricingBatchSize, count), String(n)));
      }
    }
    find('[data-demand-price-note]').textContent = '美国站 getCompetitiveSummary，最多 4 MB。' +
      (count ? '共 ' + count + ' 个候选编号，仅生成请求文件，不联网。' : '选入含 ASIN 的测算后可生成请求文件。');
    const labels = [scope.queries.length && scope.queries.length + ' 条搜索词记录', scope.known.size && scope.known.size + ' 个候选子 ASIN'].filter(Boolean);
    find('[data-demand-scope]').textContent = '美国站 SP-API JSON 或 GZIP，' +
      (labels.length ? '按' + labels.join('或') + '筛选。' : '当前未筛选，可先打开需求表或对照测算。') + '最多保留 10,000 组。';
    for (const name of ['[data-demand-template]', '[data-demand-load="assessments"]', '[data-demand-explain]']) find(name).hidden = brand;
    find('[data-demand-back]').hidden = !brand;
    find('[data-demand-load="terms"]').hidden = brand;
    find('[data-demand-paste]').hidden = brand;
    find('[data-demand-count]').textContent = brand ? view.title : assessments.length
      ? '当前对照 ' + assessments.length + ' 份测算，可用自选文件整组替换。'
      : '未指定对照商品。可选择最多 ' + maxComparisons + ' 份测算 JSON 核对编号。';
    find('[data-demand-save]').disabled = !model;
    check.hidden = !model?.additional?.length;
    batchChoices(model?.additional?.length || 0);
    find('[data-demand-results]').innerHTML = view ? `
      <div class="us-results"><div class="us-metrics">
        ${view.metrics.map(([label, value]) => metric(label, value)).join('')}
      </div>${view.notes.map(note => '<p>' + esc(note) + '</p>').join('')}</div>
      ${view.sections.map((block, index) => `<details class="us-compare-panel" data-demand-index="${index}" ${index === 0 ? 'open' : ''}>
        <summary>${esc(block.title)} · ${block.rows.length}</summary>
        <p class="us-help">${esc(block.note)}</p>
        <div data-demand-page="0">${pagedTable(block, 0, 'demand')}</div>
      </details>`).join('')}` :
      '<p class="us-compare-empty">选择按模板填写的 CSV 或 TSV 后，可查看各词的需求读数和高点击商品。</p>';
    message(status());
  }
  root.addEventListener('change', async event => {
    const type = event.target.dataset.demandFile;
    if (!type || reading) return;
    const files = [...event.target.files];
    event.target.value = '';
    if (!files.length) return;
    reading = true;
    root.inert = true;
    message('正在核对文件…');
    try {
      if (type === 'top') {
        const [file] = files;
        if (!/\.(json|gz)$/i.test(file.name) || !file.size || file.size > maxReportBytes) {
          throw new Error('请选择 8 GiB 以内的非空热门搜索词 JSON 或 GZIP。');
        }
        active = new AbortController();
        const { signal } = active;
        const note = progress.querySelector('span');
        progress.hidden = false;
        note.textContent = '正在读取本地报告…';
        el.scrollTop = 0;
        cancel.focus({ preventScroll: true });
        const next = await readTopTerms(() => file.stream(), topTermsScope(input, assessments), {
          signal, gzip: /\.gz$/i.test(file.name),
          async onProgress({ count, pass }) {
            note.textContent = (pass === 1 ? '筛选搜索词' : '补齐同组名次') + ' · 已核对 ' + count.toLocaleString('en-US') + ' 条';
            await new Promise(resolve => setTimeout(resolve, 0));
          }
        });
        if (signal.aborted || !el.open) return;
        model = next;
        render();
        return;
      }
      if (type === 'pricing') {
        const [file] = files;
        if (!/\.json$/i.test(file.name) || file.size > maxPricingBytes) throw new Error('请选择 4 MB 以内的报价 JSON。');
        const result = parsePricingReport(decodePricingFile(await file.arrayBuffer()), pricingScope(assessments));
        model = result;
        render();
        el.scrollTop = 0;
        return;
      }
      if (type === 'sqp') {
        const [file] = files;
        if (!/\.json$/i.test(file.name) || file.size > maxQueryBytes) throw new Error('请选择 32 MB 以内的品牌查询 JSON。');
        model = parseQueryReport(decodeQueryReportFile(await file.arrayBuffer()));
        render();
        el.scrollTop = 0;
        return;
      }
      let next = input, records = assessments;
      if (type === 'terms') {
        if (!/\.(tsv|csv)$/i.test(files[0].name)) throw new Error('需求表请选择 CSV 或 TSV。');
        next = await readLocal(files[0]);
        if (!next.trim()) throw new Error('需求表为空。');
      } else {
        if (files.length > maxComparisons) throw new Error('最多对照 ' + maxComparisons + ' 份测算。');
        records = [];
        for (const f of files) {
          if (!/\.json$/i.test(f.name)) throw new Error('对照文件请选择测算 JSON。');
          try { records.push(parseAssessment(await readLocal(f))); }
          catch (error) { throw new Error('第 ' + (records.length + 1) + ' 份测算有误。' + error.message); }
        }
      }
      const result = next ? analyzeDemandTable(next, records) : null;
      model = result;
      input = next;
      assessments = records;
      render();
      el.scrollTop = 0;
    } catch (error) {
      problem.textContent = '本次文件未应用。' + error.message + (model ? '下方仍是原结果。' : '');
      problem.scrollIntoView({ block: 'nearest' });
      message('原数据已保留');
    } finally {
      reading = false;
      root.inert = false;
      progress.hidden = true;
      if (active && el.open) find('[data-demand-load="top"]').focus({ preventScroll: true });
      active = null;
    }
  });
  root.addEventListener('click', event => {
    const target = event.target.closest('button');
    if (!target || target.disabled || reading) return;
    try {
      if (target.dataset.demandLoad) {
        find('[data-demand-file="' + target.dataset.demandLoad + '"]').click();
      } else if (target === request) {
        const n = priceBatch.value ? Number(priceBatch.value) : 1;
        const data = pricingRequest(topTermsScope('', assessments), n);
        download(data, '美国站报价请求-第' + n + '批.json', 'application/json;charset=utf-8');
        message('已请求下载第 ' + n + ' 批请求体。未发送查询，请在已有授权的系统中使用。');
      } else if (target.hasAttribute('data-demand-paste')) {
        openTablePaste({
          name:'需求表', span:'A 到 M', instructions:'保留所有列。观察日期用 YYYY-MM-DD，百分数保留 %。',
          inspect(text) {
            const result = analyzeDemandTable(text, assessments);
            return { model:result, note:`共 ${result.rows.length} 条，已录入读数 ${result.metrics.recorded} 条，待查 ${result.metrics.planned} 条，合并重复 ${result.duplicates} 条。` };
          },
          commit({ text, model: result }) {
            model = result;
            input = text;
            render();
            message('已应用粘贴的需求表。' + status());
            el.scrollTop = 0;
          }
        });
      } else if (target.hasAttribute('data-demand-back')) {
        model = input ? analyzeDemandTable(input, assessments) : null;
        render();
        el.scrollTop = 0;
        find('[data-demand-load="terms"]').focus({ preventScroll: true });
      } else if (target.hasAttribute('data-demand-template')) {
        download('\uFEFF' + (plan || demandHeader + '\r\n'), '美国站需求核查表.tsv', 'text/tab-separated-values;charset=utf-8');
        message('已请求下载 TSV。只含待查词或空表头。');
      } else if (target === check && model?.additional?.length) {
        const n = batch.value ? Number(batch.value) : undefined;
        const label = n ? '第' + n + '批' : '';
        download('\uFEFF' + recheckIdsTable(model.additional, n), '美国站新编号核价' + label + '.tsv', 'text/tab-separated-values;charset=utf-8');
        message('已请求下载' + (label || '全部编号') + '。按型号核查后导入，含旧记录最多 ' + maxOffers + ' 条。');
      } else if (target.hasAttribute('data-demand-save') && model) {
        const file = model.type === 'pricing' ? '美国站推荐报价与竞价核验'
          : model.type === 'sqp' ? '美国站品牌查询表现-' + model.start + '-' + model.end
          : model.type === 'topTerms' ? '美国站热门搜索词-' + model.start + '-' + model.end : '美国站搜索需求核查';
        download(demandMarkdown(model), file + '.md', 'text/markdown;charset=utf-8');
        message('已请求下载完整报告。导出包含所有页。');
      } else if (target.dataset.demandStep && view) {
        turnPage(target, view.sections, 'demand');
      }
    } catch (error) { problem.textContent = '操作失败。' + error.message; }
  });
  render();
  return el;
}
